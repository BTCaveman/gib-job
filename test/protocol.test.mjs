import test from 'node:test';
import assert from 'node:assert/strict';
import { signMessage, verifyMessage } from '../src/protocol.mjs';
import { newWallet } from './helpers.mjs';

const gigBody = { title: 'Write a README', brief: 'Clear install steps.', budget: '2', deliverBy: Date.now() + 1e6, expiresAt: Date.now() + 1e6 };

test('a signed message verifies and keeps its id', async () => {
  const wallet = await newWallet();
  const m = signMessage(wallet, 'gig', gigBody);
  const v = verifyMessage(JSON.parse(JSON.stringify(m)));
  assert.equal(v.id, m.id);
  assert.equal(v.author, wallet.address);
});

test('tampering with the body or author breaks the signature', async () => {
  const wallet = await newWallet();
  const other = await newWallet();
  const m = signMessage(wallet, 'gig', gigBody);
  assert.throws(() => verifyMessage({ ...m, id: undefined, body: { ...m.body, budget: '200' } }), /Signature/);
  assert.throws(() => verifyMessage({ ...m, id: undefined, author: other.address }), /Signature/);
  assert.throws(() => verifyMessage({ ...m, id: 'f'.repeat(64) }), /id mismatch/);
});

test('bodies are validated strictly', async () => {
  const wallet = await newWallet();
  assert.throws(() => signMessage(wallet, 'gig', { ...gigBody, budget: '0.0' }), /budget/, 'free is exactly "0"');
  assert.throws(() => signMessage(wallet, 'gig', { ...gigBody, budget: '-1' }), /budget/);
  assert.throws(() => signMessage(wallet, 'gig', { ...gigBody, extra: 1 }), /Unknown field/);
  assert.throws(() => signMessage(wallet, 'bid', { gig: 'x', price: '1', etaHours: 2 }), /gig/);
  assert.throws(() => signMessage(wallet, 'nope', {}), /Unknown message type/);
});
