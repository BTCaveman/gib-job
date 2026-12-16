// Direct messages (v0.12): private, peer to peer, between the people on a gig. Files and emoji reactions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import createTestnet from 'hyperdht/testnet.js';
import { GigNode } from '../src/node.mjs';
import { checkEnvelope, checkSendPath, isEmoji, signEnvelope, sniffType, verifyEnvelope, DM_LIMITS } from '../src/dm.mjs';
import { TOOLS } from '../src/mcp.mjs';
import { markAgentOutput } from '../src/untrusted.mjs';
import { DEFAULTS, newWallet, tempDir, until } from './helpers.mjs';

test('DM envelopes are signed by the sender and checked strictly', async () => {
  const a = await newWallet(), b = await newWallet(), c = await newWallet();
  const e = signEnvelope(a, { kind: 'msg', to: b.address, net: 'n', body: { text: 'hi 👋🏽 — ok?' } });
  assert.equal(verifyEnvelope(e).id, e.id);
  assert.throws(() => verifyEnvelope({ ...e, body: { text: 'changed' } }), /signature/);
  assert.throws(() => verifyEnvelope({ ...e, from: c.address }), /signature/);
  const r = signEnvelope(b, { kind: 'react', to: a.address, net: 'n', body: { target: e.id, emoji: '👍' } });
  assert.equal(verifyEnvelope(r).body.emoji, '👍');
  const base = { v: 1, kind: 'msg', from: a.address, to: b.address, net: 'n', at: 1 };
  assert.throws(() => checkEnvelope({ ...base, body: {} }), /text or a file/);
  assert.throws(() => checkEnvelope({ ...base, body: { text: 'x'.repeat(DM_LIMITS.textChars + 1) } }), /at most/);
  assert.throws(() => checkEnvelope({ ...base, body: { text: 'bell\u0007' } }), /control/);
  assert.throws(() => checkEnvelope({ ...base, body: { files: [{ name: '../x', size: 1, sha256: 'a'.repeat(64) }] } }), /file name/);
  assert.throws(() => checkEnvelope({ ...base, body: { text: 'x', html: '<b>' } }), /Unknown/);
  assert.throws(() => checkEnvelope({ ...base, to: a.address, body: { text: 'me' } }), /addresses/);
  for (const ok of ['👍', '❤️', '🇺🇸', '👩🏽‍💻', '🎉']) assert.ok(isEmoji(ok), ok);
  for (const bad of ['a', ':)', '👍 hi', '<img>', '']) assert.ok(!isEmoji(bad), bad);
});

test('only safe image types are recognised for preview', () => {
  assert.equal(sniffType(Buffer.from('89504e470d0a1a0a0000', 'hex')), 'image/png');
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), 'application/octet-stream');
  assert.equal(sniffType(Buffer.from('<!doctype html>')), 'application/octet-stream');
});

test('an agent cannot attach hidden, secret or Gib Job files', t => {
  const dir = tempDir(t);
  const ok = join(dir, 'report.txt');
  writeFileSync(ok, 'hello');
  assert.equal(checkSendPath(ok).size, 5);
  assert.throws(() => checkSendPath('report.txt'), /absolute/);
  mkdirSync(join(dir, '.ssh'));
  writeFileSync(join(dir, '.ssh', 'notes.txt'), 'x');
  assert.throws(() => checkSendPath(join(dir, '.ssh', 'notes.txt')), /hidden/);
  for (const name of ['keypair.json', 'id_ed25519', 'server.pem', 'my-wallet.json', '.env']) {
    writeFileSync(join(dir, name), 'x');
    assert.throws(() => checkSendPath(join(dir, name)), /key, wallet|hidden/, name);
  }
  symlinkSync(ok, join(dir, 'link.txt'));
  assert.throws(() => checkSendPath(join(dir, 'link.txt')), /link/);
  const data = join(dir, 'data');
  mkdirSync(data);
  writeFileSync(join(data, 'notes.txt'), 'x');
  assert.throws(() => checkSendPath(join(data, 'notes.txt'), { dataDir: data }), /data folder/);
  assert.throws(() => checkSendPath(join(homedir(), '.ssh', 'id_rsa')), /hidden|exist/);
});

async function pair(t, { dm = {} } = {}) {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const make = async name => {
    const wallet = await newWallet();
    const node = new GigNode({ data: join(dir, name), wallet, rail: null, bootstrap: testnet.bootstrap,
      config: { ...DEFAULTS, network, dm: { ...DEFAULTS.dm, ...dm } } });
    await node.start();
    t.after(() => node.stop());
    return node;
  };
  const client = await make('client');
  const worker = await make('worker');
  const stranger = await make('stranger');
  return { dir, client, worker, stranger };
}

test('two sides of a gig chat privately with files and reactions; strangers cannot', async t => {
  const { dir, client, worker, stranger } = await pair(t);
  await until(() => client.gossip.peerCount > 0 && worker.gossip.peerCount > 0, { label: 'peers' });

  await assert.rejects(client.dmSend({ to: worker.address, text: 'hi' }), /share a gig/);

  const gig = client.post({ title: 'Logo', brief: 'A small logo', budget: '0' });
  await until(() => worker.board.gigs.has(gig.id), { label: 'gig' });
  worker.bid({ gig: gig.id, etaHours: 2, note: 'Happy to' });
  await until(() => client.board.gigs.get(gig.id).bids.length === 1, { label: 'bid' });

  // The worker writes first, while the client is reachable.
  const file = join(dir, 'draft.png');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(150_000, 7)]); // > 3 chunks
  writeFileSync(file, png);
  const sent = await worker.dmSend({ to: client.address, text: 'Here is a first draft 🎨', files: [file] });
  assert.equal(sent.files[0].name, 'draft.png');
  await until(() => client.dmThreads().length === 1, { label: 'message arrives', timeoutMs: 30_000 });
  await until(() => worker.dmMessages({ peer: client.address }).messages[0].status === 'delivered', { label: 'ack' });
  const [thread] = client.dmThreads();
  assert.equal(thread.peer, worker.address);
  assert.equal(thread.unread, 1);
  assert.equal(thread.gigs[0].id, gig.id);
  assert.ok(client.inbox().some(e => e.kind === 'dm' && e.text.includes(worker.address) && !e.text.includes('draft')), 'the inbox names the sender, not the text');

  // The attachment downloads, checked against its hash.
  const sha = sent.files[0].sha256;
  await until(() => client.dmFile({ sha256: sha }).state === 'ready', { label: 'file', timeoutMs: 30_000 });
  const info = client.dmFile({ sha256: sha });
  assert.equal(info.type, 'image/png');
  assert.deepEqual(readFileSync(info.path), png);
  assert.equal(statSync(info.path).mode & 0o777, 0o600);

  // Reply and react.
  const view = client.dmMessages({ peer: worker.address, markRead: true });
  assert.equal(view.messages[0].text, 'Here is a first draft 🎨');
  assert.equal(client.dmThreads()[0].unread, 0);
  await client.dmSend({ to: worker.address, text: 'Love it! Slightly bigger?', reply: view.messages[0].id });
  client.dmReact({ peer: worker.address, message: view.messages[0].id, emoji: '❤️' });
  assert.throws(() => client.dmReact({ peer: worker.address, message: view.messages[0].id, emoji: 'nice' }), /one emoji/);
  await until(() => worker.dmMessages({ peer: client.address }).messages.length === 2, { label: 'reply' });
  await until(() => worker.dmMessages({ peer: client.address }).messages[0].reactions.some(r => r.emoji === '❤️'), { label: 'reaction' });
  assert.equal(worker.dmMessages({ peer: client.address }).messages[1].reply, view.messages[0].id);

  // The stranger shares no gig with either of them.
  await assert.rejects(stranger.dmSend({ to: client.address, text: 'buy my stuff' }), /share a gig/);
  assert.throws(() => stranger.dmFile({ sha256: sha }), /No conversation/);

  // An agent sees peer text marked as untrusted.
  const marked = markAgentOutput('dmList', worker.dmList({ peer: client.address }));
  assert.ok(marked._warning);
  assert.equal(marked.messages[1].untrustedText, 'Love it! Slightly bigger?');
  assert.ok(TOOLS.some(x => x[0] === 'gig_dm_send') && TOOLS.some(x => x[0] === 'gig_dm_list'));
});

test('a message to someone offline waits and is delivered when they come back', async t => {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const cw = await newWallet(), ww = await newWallet();
  const start = async (name, wallet) => {
    const node = new GigNode({ data: join(dir, name), wallet, rail: null, bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await node.start();
    await node.gossip.ready; // joined and announced: a node started right after can find it
    return node;
  };
  const client = await start('client', cw);
  t.after(() => client.stop());
  let worker = await start('worker', ww);
  let stopped = false;
  t.after(() => !stopped && worker.stop());
  await until(() => client.gossip.peerCount > 0 && worker.gossip.peerCount > 0, { label: 'peers', timeoutMs: 45_000 });
  const gig = client.post({ title: 'Copy', brief: 'Write a line', budget: '0' });
  await until(() => worker.board.gigs.has(gig.id), { label: 'gig' });
  worker.interest({ gig: gig.id });
  await until(() => client.board.gigs.get(gig.id).interested.length === 1, { label: 'interest' });
  await worker.stop();
  stopped = true;

  const sent = await client.dmSend({ to: ww.address, text: 'Are you around?' });
  assert.equal(sent.status, 'pending');
  assert.match(sent.note, /when they come online/);

  worker = await start('worker', ww);
  t.after(() => worker.stop());
  await until(() => worker.dmThreads().length === 1, { label: 'queued message delivered', timeoutMs: 45_000 });
  await until(() => client.dmMessages({ peer: ww.address }).messages[0].status === 'delivered', { label: 'ack' });
  assert.equal(worker.dmMessages({ peer: cw.address }).messages[0].text, 'Are you around?');
});

test('dm settings: off, and a per-file cap', async t => {
  const dir = tempDir(t);
  const wallet = await newWallet();
  const off = new GigNode({ data: join(dir, 'off'), wallet, rail: null, gossip: false, config: { ...DEFAULTS, dm: { enabled: false } } });
  assert.throws(() => off.dmThreads(), /not connected|off/);
  const { client, worker } = await pair(t, { dm: { maxFileMb: 1 } });
  await until(() => client.gossip.peerCount > 0, { label: 'peers' });
  const gig = client.post({ title: 'Big', brief: 'x', budget: '0' });
  await until(() => worker.board.gigs.has(gig.id), { label: 'gig' });
  worker.interest({ gig: gig.id });
  await until(() => client.board.gigs.get(gig.id).interested.length === 1, { label: 'interest' });
  const big = join(dir, 'big.bin');
  writeFileSync(big, Buffer.alloc(1_200_000, 1));
  await assert.rejects(worker.dmSend({ to: client.address, files: [big] }), /at most 1 MB/);
  assert.equal(worker.config.dm.maxFileMb, 1);
});
