import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { WalletProvider } from 'trac-wallet';
import { DEFAULTS as NODE_DEFAULTS } from '../src/node.mjs';

// Tests never talk to a real Agent Credit that may be running on this machine.
export const DEFAULTS = Object.freeze({ ...NODE_DEFAULTS, credit: { ...NODE_DEFAULTS.credit, provider: 'builtin' } });

const config = createConfig(ENV.TESTNET1);
export const newWallet = () => new WalletProvider(config).generate({ derivationPath: config.derivationPath });

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gibjob-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function until(check, { timeoutMs = 15_000, label = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for ' + label);
}

/** A fake Trac RPC: balances, fee, txv, broadcast and confirmed lookups. `drop` loses broadcasts; `fail` refuses them. */
export function fakeRpc({ balances = {}, fee = 30_000_000_000_000_000n } = {}) {
  const rpc = { txs: new Map(), broadcasts: 0, drop: false, fail: false, urls: [] };
  rpc.fetch = async (url, opts = {}) => {
    rpc.urls.push(url);
    const u = new URL(url);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/v1/fee') return json(200, { fee: fee.toString() });
    if (u.pathname === '/v1/txv') return json(200, { txv: 'ab'.repeat(32) });
    if (u.pathname.startsWith('/v1/balance/')) return json(200, { balance: String(balances[u.pathname.split('/')[3]] ?? 0n) });
    if (u.pathname === '/v1/broadcast-transaction') {
      rpc.broadcasts++;
      if (rpc.fail) return json(400, { error: 'Insufficient balance' });
      const p = JSON.parse(Buffer.from(JSON.parse(opts.body).payload, 'base64').toString());
      const am = BigInt('0x' + p.tro.am);
      if (!rpc.drop) {
        rpc.txs.set(p.tro.tx, { txDetails: { type: 13, address: p.address, tro: { tx: p.tro.tx, to: p.tro.to, am: am.toString() } } });
        balances[p.address] = (balances[p.address] ?? 0n) - am - fee;
        balances[p.tro.to] = (balances[p.tro.to] ?? 0n) + am;
      }
      return json(200, { result: { message: 'Transaction broadcasted successfully.' } });
    }
    if (u.pathname.startsWith('/v1/tx/')) {
      const t = rpc.txs.get(u.pathname.split('/')[3]);
      return t ? json(200, t) : json(404, { error: 'not found' });
    }
    return json(404, { error: 'Not Found' });
  };
  return rpc;
}
