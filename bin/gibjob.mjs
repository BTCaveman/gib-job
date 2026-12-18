#!/usr/bin/env node
// gibjob start | stop | status | health | open | mcp | key info | config [key value] | link --keyfile FILE | unlink ADDRESS
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { GigNode, loadConfig, privateDir } from '../src/node.mjs';
import { serveControl, callControl, readControl } from '../src/control.mjs';
import { serveDashboard } from '../src/dashboard.mjs';
import { dashboardApi, dashboardFiles } from '../src/dashboard-api.mjs';
import { ensureWallet, loadWallet, loadOtherWallet, walletFile } from '../src/wallet.mjs';
import { signLinkProof } from '../src/protocol.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { HtlcRail, htlcConfig } from '../src/rails/htlc.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const argv = process.argv.slice(2);
const flag = name => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? undefined : argv[i + 1];
};
const has = name => argv.includes('--' + name);
const data = resolve(flag('data') ?? process.env.GIGBOARD_DATA ?? join(homedir(), '.gig-board'));
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');

export function buildRail(config, wallet) {
  const rail = config.rail ?? {};
  if (rail.type === 'mock') {
    return new MockRail({ ledgerFile: rail.ledgerFile ?? join(data, 'mock-ledger.json'), address: wallet.address, epochMs: rail.epochMs });
  }
  if (config.network === 'mainnet' && rail.type !== 'trac-htlc') throw new Error('Mainnet runs only on the trac-htlc rail.');
  if (rail.type === 'trac-htlc') {
    // Mainnet without an RPC runs in free mode: free gigs only, no escrow, nothing to connect to.
    if (config.network === 'mainnet' && !rail.rpcUrl) return null;
    return new HtlcRail({ rpcUrl: rail.rpcUrl, wallet, config: htlcConfig({ network: config.network, networkId: rail.networkId }), epochMs: rail.epochMs });
  }
  throw new Error(`Unknown rail type "${rail.type}". Use "mock" or "trac-htlc".`);
}

/** Where a network's board, vault and records live: the data folder for testnet, data/mainnet for mainnet. */
const nodeData = config => (config.network === 'mainnet' ? join(data, 'mainnet') : data);

async function isRunning() {
  const control = readControl(data);
  if (!control) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${control.port}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch { return false; }
}

async function start() {
  privateDir(data);
  if (await isRunning()) throw new Error('Gib Job is already running for this data folder.');
  const config = loadConfig(data);
  const { wallet, created } = await ensureWallet(data, { network: config.network });
  if (created) console.log(`Created a new Trac wallet: ${wallet.address}`);
  const rail = buildRail(config, wallet);
  // Each network keeps its own board, escrow vault and records; the wallet key is shared (testtrac1… / trac1…).
  // Free mode joins the board mainnet paid gigs use (trac-htlc), so nobody has to move when escrow arrives.
  const node = new GigNode({ data: nodeData(config), wallet, rail, config: { ...config, network: `${config.network}:${rail?.name ?? 'trac-htlc'}` } });
  await node.start();
  let control;
  let dashboard;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping Gib Job…');
    setTimeout(() => process.exit(0), 5000).unref();
    await control?.close().catch(() => {});
    await dashboard?.close().catch(() => {});
    await node.stop().catch(() => {});
    process.exit(0);
  };
  if (config.dashboard.port !== 'off' && config.dashboard.port !== false) {
    const api = dashboardApi(node);
    // Passkeys work only on a page served from "localhost" (not 127.0.0.1, and not inside another site's frame), so the
    // Exam tab can open itself there with a fresh one-time sign-in.
    api.examLocalLink = () => ({ url: dashboard.ticket().url.replace('http://127.0.0.1:', 'http://localhost:') + '&go=exam' });
    try {
      dashboard = await serveDashboard({
        data, port: Number(config.dashboard.port) || 0, uiDir: fileURLToPath(new URL('../ui', import.meta.url)),
        api, info: { name: 'Gib Job', version: VERSION, address: wallet.address },
        files: dashboardFiles(node),
      });
    } catch (error) {
      console.error(`Dashboard not started: ${error.message}`);
    }
  }
  control = await serveControl(node, { data, onShutdown: shutdown, extra: {
    dashboardTicket: () => {
      if (!dashboard) throw new Error('The dashboard is not running.');
      return dashboard.ticket();
    },
  } });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  node.gossip?.on('peers', count => console.log(`peers: ${count}`));
  const railText = !rail ? 'none: free mode, free gigs only (set mainnet.rpcUrl for paid gigs)'
    : rail.name + (rail.name === 'mock' ? ' (practice money, not real TNK)' : '');
  console.log(`Gib Job ${VERSION} running. Address ${wallet.address}. Rail ${railText}. Network ${node.config.network}.` +
    (dashboard ? ` Dashboard on 127.0.0.1:${dashboard.port} (open it with: gibjob open).` : ''));
}

async function status() {
  const running = await isRunning();
  if (!running) {
    const config = loadConfig(data);
    const address = existsSync(walletFile(data)) ? (await loadWallet(data, { network: config.network }).catch(() => null))?.address : null;
    const freeOnly = config.network === 'mainnet' && !config.rail.rpcUrl;
    return { running: false, version: VERSION, data, network: config.network, address, rail: freeOnly ? 'none' : config.rail.type, freeOnly };
  }
  const me = await callControl(data, 'me');
  return { running: true, version: VERSION, data, ...me };
}

async function main() {
  const [command, sub] = argv;
  switch (command) {
    case 'start': return start();
    case 'stop': {
      if (!(await isRunning())) return out({ stopped: true, wasRunning: false });
      const { pid } = readControl(data);
      await callControl(data, 'shutdown').catch(() => {});
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let i = 0; i < 50 && alive(); i++) await delay(200);
      const stopped = !alive();
      out({ stopped });
      return process.exit(stopped ? 0 : 1);
    }
    case 'status': return out(await status());
    case 'health': {
      const s = await status();
      out({ running: s.running, peers: s.peers ?? 0 });
      return process.exit(s.running ? 0 : 1);
    }
    case 'open': // one-time owner sign-in link for the dashboard (AgentHub runs this: manifest dashboard.ticket)
      return out(await callControl(data, 'dashboardTicket', {}, { timeoutMs: 5000 }));
    case 'mcp': {
      const { runMcp } = await import('../src/mcp.mjs');
      return runMcp({ data, version: VERSION });
    }
    case 'key': {
      if (sub !== 'info') throw new Error('Usage: gibjob key info [--file PATH]');
      const file = flag('file');
      const { network } = loadConfig(data);
      const wallet = await loadWallet(data, { network, ...(file && { file: existsSync(join(file, 'keypair.json')) ? join(file, 'keypair.json') : file }) });
      return out({ address: wallet.address, network, note: `Trac ${network} wallet: your Gib Job identity and escrow payer/payee.` });
    }
    case 'config': {
      privateDir(data);
      const file = join(data, 'config.json');
      const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      if (sub) {
        const value = argv[2];
        if (value === undefined) throw new Error('Usage: gibjob config <key.path> <value>');
        const keys = sub.split('.');
        if (keys.some(k => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(k))) throw new Error('Config keys are letters, digits, _ and - separated by dots.');
        if (keys.some(k => k === '__proto__' || k === 'prototype' || k === 'constructor')) throw new Error('That config key is not allowed.');
        let target = saved;
        // Descend only into own plain-object properties, never an inherited one, so a crafted path cannot reach a prototype.
        for (const key of keys.slice(0, -1)) {
          if (!Object.hasOwn(target, key) || typeof target[key] !== 'object' || target[key] === null) target[key] = {};
          target = target[key];
        }
        const last = keys.at(-1);
        // "none" removes a limit (for example agentSpend.dailyTnk none). Amounts stay strings.
        target[last] = value === 'none' || value === 'null' ? null : /^-?\d+$/.test(value) && !/(Tnk|Usd)$/.test(last) ? Number(value) : value;
        writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
      }
      return out(loadConfig(data));
    }
    case 'link': {
      // Prove you control another Trac wallet so its standing (whitelist, validator, stake) counts for your board
      // address. The other wallet's key is used here only to sign the proof; it is never stored or sent.
      const file = flag('keyfile');
      if (!file) throw new Error('Usage: gibjob link --keyfile PATH/keypair.json   (password in GIGBOARD_LINK_PASSWORD if the file has one)');
      const other = await loadOtherWallet(file, process.env.GIGBOARD_LINK_PASSWORD ?? '', { network: loadConfig(data).network });
      const me = await callControl(data, 'me');
      if (other.address === me.address) throw new Error('That is your Gib Job wallet itself.');
      return out(await callControl(data, 'link', { address: other.address, proof: signLinkProof(other, me.address) }));
    }
    case 'unlink': {
      if (!sub) throw new Error('Usage: gibjob unlink ADDRESS');
      return out(await callControl(data, 'unlink', { address: sub }));
    }
    case 'version': return out({ version: VERSION });
    default:
      console.log('Usage: gibjob start|stop|status|health|open|mcp|key info|config [key value]|link --keyfile FILE|unlink ADDRESS|version [--data DIR]');
      if (command && !has('help')) process.exit(2);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
