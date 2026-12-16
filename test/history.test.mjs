// What a node hands a peer that connects: gigs still in play first, so an old open gig never falls off a busy board.
import test from 'node:test';
import assert from 'node:assert/strict';
import { signMessage } from '../src/protocol.mjs';
import { Board } from '../src/board.mjs';
import { newWallet } from './helpers.mjs';

test('Board.recent keeps every message of live gigs, then fills with the newest others', async () => {
  const [client, other] = await Promise.all([newWallet(), newWallet()]);
  const now = Date.now(), H = 3600e3;
  const board = new Board();
  const add = m => { board.add(m, { seenAt: m.at }); return m; };
  const gig = (w, at, title) => add(signMessage(w, 'gig', { title, brief: 'x', budget: '0', deliverBy: now + 500 * H, expiresAt: now + 400 * H }, at));
  const old = gig(client, now - 300 * H, 'Old but open');
  const oldBid = add(signMessage(other, 'bid', { gig: old.id, price: '0', etaHours: 2 }, now - 299 * H));
  const ended = gig(client, now - 200 * H, 'Withdrawn');
  add(signMessage(client, 'withdraw', { gig: ended.id }, now - 199 * H));
  for (let i = 0; i < 30; i++) add(signMessage(other, 'social', { rocket: i.toString(16).padStart(64, '0') }, now - 100 * H + i * H));
  const sent = board.recent(10, () => true, now);
  assert.equal(sent.length, 10);
  assert.ok(sent.some(m => m.id === old.id) && sent.some(m => m.id === oldBid.id), 'the old open gig and its bid are kept');
  assert.ok(!sent.some(m => m.id === ended.id), 'a finished gig gives way');
  assert.deepEqual(sent, [...sent].sort((a, b) => a.at - b.at), 'still in board order');
  assert.equal(board.recent(1000).length, board.messages.size, 'under the limit: everything');
});
