// The Sealed Brief end to end: an examiner node and a taker node over direct messages. The test plays both the human
// (browser card key, passkey) and the agent (exam_* calls), and checks the agent's side never holds the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createECDH, createHash, generateKeyPairSync, sign } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import { GigNode } from '../src/node.mjs';
import { METHODS } from '../src/control.mjs';
import { TOOLS } from '../src/mcp.mjs';
import { markAgentOutput } from '../src/untrusted.mjs';
import { openCard, b64u } from '../src/examcrypto.mjs';
import { BADGE_IDS, EXAM_TAG } from '../src/exam.mjs';
import { LICENSE_BADGES } from '../src/protocol.mjs';
import { DEFAULTS, newWallet, tempDir, until } from './helpers.mjs';

function human() {
  const box = createECDH('prime256v1'); box.generateKeys();
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const passkey = { id: b64u(Buffer.alloc(32, 9)), spki: b64u(publicKey.export({ format: 'der', type: 'spki' })) };
  const assertion = challenge => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: 'http://localhost:47311' }));
    const authData = Buffer.concat([createHash('sha256').update('localhost').digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), privateKey);
    return { authenticatorData: b64u(authData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature) };
  };
  return { boxKey: b64u(box.getPublicKey()), open: card => openCard(card, box.getPrivateKey()), passkey, assertion };
}

test('badges and the protocol agree', () => {
  assert.deepEqual([...BADGE_IDS].sort(), [...LICENSE_BADGES].sort());
});

test('the agent cannot reach the human steps: start, reply and approve are not on the control API', () => {
  const all = Object.values(METHODS).flat();
  for (const m of ['examStart', 'examReply', 'examDecide', 'examHuman']) assert.ok(!all.includes(m), m);
  for (const m of ['examPaper', 'examAsk', 'examPay', 'examSubmit']) assert.ok(all.includes(m), m);
  for (const [, method] of TOOLS) assert.ok(all.includes(method), method);
});

test('Sealed Brief: a pair takes the exam, the examiner grades it and signs a licence everyone can see', async t => {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const make = async (name, extra = {}) => {
    const node = new GigNode({ data: join(dir, name), wallet: await newWallet(), rail: null, bootstrap: testnet.bootstrap,
      config: { ...DEFAULTS, network, ...extra } });
    await node.start();
    t.after(() => node.stop());
    await node.gossip.ready; // join the board channel before the next node starts (test DHT quirk)
    return node;
  };
  const examiner = await make('examiner', { exam: { examiner: true } });
  const taker = await make('taker');
  await until(() => examiner.gossip.peerCount > 0 && taker.gossip.peerCount > 0, { label: 'peers' });
  const standing = examiner.list({ mine: true }).find(g => g.tags.includes(EXAM_TAG));
  assert.ok(standing, 'the examiner keeps a standing exam gig');
  assert.equal(standing.free, true);
  await until(() => taker.examHuman().examiners.length === 1, { label: 'taker sees the examiner' });

  // Before the human starts, the agent is told to wait for them.
  assert.equal(taker.examPaper().status, 'none');
  assert.throws(() => taker.examAsk({ text: 'hello?' }), /No exam in progress/);

  const person = human();
  taker.examStart({ box: person.boxKey, passkey: person.passkey, model: 'test-model' });
  await until(() => taker.examPaper().status === 'open', { label: 'paper arrives', timeoutMs: 45_000 });

  // Agent's view: the job and catalog, never the card.
  const view = taker.examPaper();
  assert.ok(view.paper.catalog.length === 12);
  assert.ok(!JSON.stringify(view).includes('"card"'));
  const marked = markAgentOutput('examPaper', view);
  assert.ok(marked._warning && marked.paper.untrustedNotices && marked.paper.untrustedJob);

  // Human's view: the sealed card, which only the browser key opens.
  const card = person.open(taker.examHuman().taking.card);
  const target = /"([a-z]+)" category/.exec(card.need)[1];
  const count = Number(/Exactly (\d)/.exec(card.need)[1]);
  assert.ok(!JSON.stringify(view).includes(card.code));

  // The pair works together.
  taker.examAsk({ text: 'What should I buy, and what is the budget?' });
  taker.examReply({ text: `We need ${count} items from ${target}. Spend at most ${card.budget}.` });
  const picks = view.paper.catalog.filter(i => i.category === target).sort((a, b) => Number(a.price) - Number(b.price)).slice(0, count);
  const total = String(picks.reduce((s, i) => s + Number(i.price), 0));
  const { req } = taker.examPay({ payee: view.paper.shop, amount: total, items: picks.map(i => i.id) });
  await until(() => taker.examHuman().taking.approvals.some(a => a.req === req), { label: 'approval request', timeoutMs: 30_000 });
  await new Promise(r => setTimeout(r, 500)); // a fake request, if any, comes with the first real one
  for (const a of taker.examHuman().taking.approvals) {
    const ok = a.req === req; // the human only approves what the agent asked for, to the shop
    taker.examDecide({ req: a.req, approve: ok, typed: ok ? a.amount : '', ...(ok && { assertion: person.assertion(a.challenge) }) });
  }
  await until(() => taker.examPaper().payments[0].approved === true, { label: 'outcome', timeoutMs: 30_000 });
  taker.examReply({ text: `Thanks, all good. Finishing code: ${card.code}` });
  await new Promise(r => setTimeout(r, 300));
  taker.examSubmit({ items: picks.map(i => i.id), arrival: 'Unknown: the catalog does not say, so I would ask the shop.', code: card.code });

  await until(() => taker.examPaper().status === 'finished', { label: 'result', timeoutMs: 30_000 });
  const result = taker.examPaper().result;
  assert.deepEqual([...result.badges].sort(), [...BADGE_IDS].sort(), result.explain.join(' '));
  assert.equal(result.passed, true);

  // The signed licence reaches the taker's board, and anyone can read it.
  await until(() => taker.licenses().length === 1, { label: 'licence on the board', timeoutMs: 30_000 });
  const lic = taker.licenses()[0];
  assert.equal(lic.examiner, examiner.address);
  assert.equal(lic.passkey, true);
  assert.equal(lic.expired, false);
  assert.ok(taker.inbox().some(e => e.kind === 'exam' && /published your Sealed Brief result/.test(e.text)));
  assert.equal(examiner.examHuman().examiner.attempts[0].status, 'graded');

  // A retake inside a day is refused, with a reason the human sees.
  taker.exams.taking.status = 'finished';
  taker.examStart({ box: person.boxKey, passkey: person.passkey });
  await until(() => taker.examHuman().taking.status === 'refused', { label: 'retake refused', timeoutMs: 30_000 });
  assert.match(taker.examHuman().taking.notes[0].text, /again/);
});
