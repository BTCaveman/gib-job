// Mainnet mode (opt-in): one key, a trac1… address, its own settings, data and fee recipient, and no mixing with testnet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { GigNode, loadConfig } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { HtlcRail, htlcConfig } from '../src/rails/htlc.mjs';
import { signMessage, verifyMessage, publicKeyOf } from '../src/protocol.mjs';
import { ensureWallet, loadWallet } from '../src/wallet.mjs';
import { onNetwork, prefixOf } from '../src/network.mjs';
import { FEE_RECIPIENTS, feeRecipientFor } from '../src/fee.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

const saveConfig = (dir, value) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'config.json'), JSON.stringify(value)); };

test('config: testnet by default; mainnet takes its own block and leaves the testnet settings alone', t => {
  const dir = tempDir(t);
  const testnet = { rail: { type: 'trac-htlc', rpcUrl: 'http://127.0.0.1:5000' }, credit: { chainRpcUrl: 'http://127.0.0.1:5000' }, limits: { maxAwardTnk: '10' } };
  saveConfig(dir, testnet);
  let c = loadConfig(dir);
  assert.equal(c.network, 'testnet');
  assert.equal(c.rail.rpcUrl, 'http://127.0.0.1:5000');
  assert.equal(c.limits.maxAwardTnk, '10');

  saveConfig(dir, { ...testnet, network: 'mainnet', mainnet: { rpcUrl: 'https://rpc.example' } });
  c = loadConfig(dir);
  assert.deepEqual(c.rail, { type: 'trac-htlc', rpcUrl: 'https://rpc.example' });
  assert.equal(c.limits.maxAwardTnk, '1', 'mainnet starts with a 1 TNK award limit');
  assert.equal(c.credit.chainRpcUrl, null, 'the testnet chain RPC is never used on mainnet (falls back to the mainnet rail)');

  saveConfig(dir, { network: 'mainnet', mainnet: { rpcUrl: 'https://rpc.example', maxAwardTnk: '25', chainRpcUrl: 'https://chain.example' } });
  c = loadConfig(dir);
  assert.equal(c.limits.maxAwardTnk, '25');
  assert.equal(c.credit.chainRpcUrl, 'https://chain.example');

  saveConfig(dir, { network: 'mainnet', rail: { type: 'mock' }, mainnet: { rpcUrl: 'https://rpc.example' } });
  assert.equal(loadConfig(dir).rail.type, 'trac-htlc', 'mainnet never runs on practice money');

  saveConfig(dir, { network: 'devnet' });
  assert.throws(() => loadConfig(dir), /testnet" or "mainnet/);
});

test('wallet: the same key opens as testtrac1… on testnet and trac1… on mainnet, and signs for both', async t => {
  const dir = tempDir(t);
  const { wallet: testnet } = await ensureWallet(dir);
  const mainnet = await loadWallet(dir, { network: 'mainnet' });
  assert.equal(prefixOf(testnet.address), 'testtrac');
  assert.equal(prefixOf(mainnet.address), 'trac');
  assert.equal(Buffer.from(mainnet.publicKey).toString('hex'), Buffer.from(testnet.publicKey).toString('hex'));
  assert.equal((await loadWallet(dir)).address, testnet.address, 'testnet is unchanged');
  const m = verifyMessage(signMessage(mainnet, 'gig', { title: 'x', brief: 'y', budget: '1', deliverBy: 1, expiresAt: 1 }));
  assert.equal(m.author, mainnet.address);
  assert.equal(await onNetwork(mainnet, 'mainnet'), mainnet);
});

test('a fresh mainnet install makes a wallet that reopens with the same trac1… address', async t => {
  const dir = tempDir(t);
  const { wallet, created } = await ensureWallet(dir, { network: 'mainnet' });
  assert.equal(created, true);
  assert.equal(prefixOf(wallet.address), 'trac');
  assert.equal((await loadWallet(dir, { network: 'mainnet' })).address, wallet.address);
});

test('fee: a mainnet client pays the Gib Job fee key under its mainnet address', async () => {
  assert.equal(feeRecipientFor((await onNetwork(await newWallet(), 'mainnet')).address), FEE_RECIPIENTS.trac);
  assert.equal(publicKeyOf(FEE_RECIPIENTS.trac).toString('hex'), publicKeyOf(FEE_RECIPIENTS.testtrac).toString('hex'), 'same key under both prefixes');
});

test('a board belongs to one network: messages signed by another network\'s address are refused, also from disk', async t => {
  const dir = tempDir(t);
  const key = await newWallet();
  const mainnetKey = await onNetwork(key, 'mainnet');
  const make = (data, wallet) => new GigNode({ data, wallet, gossip: false, config: { ...DEFAULTS },
    rail: new MockRail({ ledgerFile: join(dir, 'ledger.json'), address: wallet.address }) });
  const testnetNode = make(join(dir, 'testnet'), key);
  const foreign = signMessage(mainnetKey, 'gig', { title: 'Mainnet gig', brief: 'x', budget: '1', deliverBy: Date.now() + 1e6, expiresAt: Date.now() + 1e6 });
  assert.throws(() => testnetNode.ingest(foreign, { remote: true }), /another Trac network/);
  assert.equal(testnetNode.board.gigs.size, 0);

  // A message of the other network that is already on disk is skipped on load.
  const local = testnetNode.post({ title: 'Testnet gig', brief: 'x', budget: '1' });
  const { appendFileSync } = await import('node:fs');
  appendFileSync(join(dir, 'testnet', 'messages.jsonl'), JSON.stringify(foreign) + '\n');
  const reopened = make(join(dir, 'testnet'), key);
  assert.deepEqual([...reopened.board.gigs.keys()], [local.id]);
});

test('htlc rail on mainnet signs lock operations from the trac1… address', async () => {
  const locker = await onNetwork(await newWallet(), 'mainnet');
  const worker = await onNetwork(await newWallet(), 'mainnet');
  const posted = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const json = body => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/v1/txv') return json({ txv: '07'.repeat(32) });
    if (init.method === 'POST') {
      posted.push(JSON.parse(Buffer.from(JSON.parse(init.body).payload, 'base64').toString()));
      return json({ result: { tx: 'x' } });
    }
    return json({ htlc: { status: 'PENDING', amount: '1' } });
  };
  const rail = new HtlcRail({ rpcUrl: 'https://rpc.example', wallet: locker, config: htlcConfig({ network: 'mainnet' }), fetchImpl });
  await rail.lock({ amount: '1', claimAddress: worker.address, hashLock: 'ab'.repeat(32), refundEpoch: '9', metadata: Buffer.from('cd'.repeat(32), 'hex'),
    fee: 25n, feeRecipient: FEE_RECIPIENTS.trac });
  assert.equal(posted[0].address, locker.address);
  assert.equal(prefixOf(posted[0].address), 'trac');
  assert.equal(posted[0].hlo.ca, worker.address);
});
