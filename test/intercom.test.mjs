// Gib Job over Intercom: vendored files, node key, live sidechannel messages and history sync.
// Keep identical in gib-job and agent-credit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { Gossip, intercomWallet, channelFor, CHANNEL_POLICY } from '../src/p2p.mjs';
import PeerWallet from '../src/vendor/intercom/peer-wallet.js';
import { FILES, sha256, upstreamText } from '../scripts/vendor-intercom.mjs';

const vendorDir = new URL('../src/vendor/intercom/', import.meta.url);

function dir(t) {
  const d = mkdtempSync(join(tmpdir(), 'gibjob-intercom-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function until(check, label, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for ' + label);
}

test('vendored Intercom files are upstream byte for byte, apart from the recorded import rewrites', () => {
  const vendor = JSON.parse(readFileSync(new URL('VENDOR.json', vendorDir), 'utf8'));
  assert.equal(vendor.source, 'https://github.com/Trac-Systems/intercom.git');
  assert.match(vendor.commit, /^[a-f0-9]{40}$/);
  assert.deepEqual(Object.keys(vendor.files).sort(), [...FILES].sort());
  for (const file of FILES) {
    const text = readFileSync(new URL(file, vendorDir), 'utf8');
    assert.equal(sha256(text), vendor.files[file].vendoredSha256, `${file} changed since it was vendored`);
    assert.equal(sha256(upstreamText(text)), vendor.files[file].upstreamSha256, `${file} differs from upstream`);
  }
});

test('the Intercom node key is kept private across restarts and signs what PeerWallet.verify accepts', t => {
  const d = dir(t);
  const a = intercomWallet(join(d, 'intercom'));
  const b = intercomWallet(join(d, 'intercom'));
  assert.equal(a.publicKey.toString('hex'), b.publicKey.toString('hex'));
  assert.equal(statSync(join(d, 'intercom', 'intercom-key.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(d, 'intercom')).mode & 0o777, 0o700);
  const message = Buffer.from('sidechannel_message_v1 test');
  assert.equal(PeerWallet.verify(Buffer.from(a.sign(message)), message, a.publicKey), true);
  assert.equal(PeerWallet.verify(Buffer.from(a.sign(message)), Buffer.from('other'), a.publicKey), false);
  assert.notEqual(intercomWallet().publicKey.toString('hex'), a.publicKey.toString('hex'), 'no folder: a fresh key');
});

test('live messages travel on the Intercom sidechannel; a peer that joins later gets the history', async t => {
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const peer = (name, history = []) => {
    const heard = [];
    const g = new Gossip({ network, bootstrap: testnet.bootstrap, dataDir: join(d, name),
      ingest: m => { if (m?.bad) throw new Error('invalid'); heard.push(m); return { added: true }; }, history: () => history });
    t.after(() => g.stop());
    return { g, heard };
  };
  const d = dir(t);
  const old = Array.from({ length: 300 }, (_, i) => ({ id: 'old' + i, pad: 'x'.repeat(600) })); // ~2 batches
  const a = peer('a', old);
  const b = peer('b');
  // On a local test DHT two swarms that join at the same instant can miss each other until the next refresh, so
  // start them one after the other (as nodes do in practice).
  await a.g.start();
  await a.g.ready;
  await b.g.start();
  await b.g.ready;
  assert.equal(a.g.channel, channelFor(network));
  await until(() => a.g.peerCount > 0 && b.g.peerCount > 0, 'peers');
  await until(() => b.heard.filter(m => m.id?.startsWith('old')).length === old.length, 'history at b');
  assert.deepEqual(b.heard.map(m => m.id), old.map(m => m.id), 'history arrives in order');
  await until(() => a.g.side.channels.get(a.g.channel)?.announced && b.g.side.connections.size > 0, 'sidechannel');
  // A live message reaches the other side through the sidechannel, signed by the sender's Intercom key.
  await until(() => { a.g.broadcast({ id: 'live1' }); return b.heard.some(m => m.id === 'live1'); }, 'live message at b');
  assert.equal(a.heard.some(m => m.id === 'live1'), false, 'a node does not ingest its own echo');
  b.g.broadcast({ bad: true, id: 'bad' }); // dropped by ingest, never stored
  await until(() => { b.g.broadcast({ id: 'live2' }); return a.heard.some(m => m.id === 'live2'); }, 'live message at a');
  assert.equal(a.heard.some(m => m.id === 'bad'), false);
  assert.ok(a.g.side.traffic.ownSent > 0);
  assert.equal(CHANNEL_POLICY.welcomeRequired, false);
});

test('history sync refuses an oversized batch and closes the stream', async t => {
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const d = dir(t);
  const heard = [];
  // A normal message (its own batch), then one message larger than the 256 KiB inbound batch cap.
  const big = [{ id: 'small' }, { id: 'huge', pad: 'y'.repeat(300 * 1024) }];
  const a = new Gossip({ network, bootstrap: testnet.bootstrap, dataDir: join(d, 'a'), ingest: () => ({ added: true }), history: () => big });
  const b = new Gossip({ network, bootstrap: testnet.bootstrap, dataDir: join(d, 'b'), ingest: m => { heard.push(m); return { added: true }; }, history: () => [] });
  t.after(() => a.stop());
  t.after(() => b.stop());
  await a.start();
  await a.ready;
  await b.start();
  await b.ready;
  await until(() => a.peerCount > 0 && b.peerCount > 0, 'peers');
  await until(() => heard.some(m => m.id === 'small'), 'the normal batch');
  await new Promise(r => setTimeout(r, 1500));
  assert.deepEqual(heard.map(m => m.id), ['small']);
});

test('a message broadcast before the board channel is joined still goes out, and later ones do too', async t => {
  const { GigNode } = await import('../src/node.mjs');
  const { DEFAULTS, newWallet, tempDir } = await import('./helpers.mjs');
  const d = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const make = async name => {
    const n = new GigNode({ data: join(d, name), wallet: await newWallet(), rail: null, bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await n.start();
    t.after(() => n.stop());
    return n;
  };
  const a = await make('a');
  const early = a.post({ title: 'Posted while joining', brief: 'x', budget: '0' }); // before the channel is joined
  const b = await make('b');
  await until(() => a.gossip.peerCount > 0 && b.gossip.peerCount > 0, 'peers');
  const late = a.post({ title: 'Posted later', brief: 'x', budget: '0' });
  await until(() => b.board.gigs.has(late.id), 'the later broadcast');
  await until(() => b.board.gigs.has(early.id), 'the early one (broadcast or history)');
});
