// Protocol compatibility: messages signed by released versions must still verify and replay the same way.
// Each release adds test/fixtures/protocol-vX.Y.Z.jsonl, signed by that release's own code (see PROTOCOL.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyMessage, TYPES } from '../src/protocol.mjs';
import { Board } from '../src/board.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixtures = readdirSync(dir).filter(f => /^protocol-v[\d.]+\.jsonl$/.test(f));

test('there is a fixture from an earlier release', () => assert.ok(fixtures.length >= 1));

for (const file of fixtures) {
  test(`messages signed by ${file.slice(9, -6)} still verify and replay`, () => {
    const lines = readFileSync(join(dir, file), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const board = new Board();
    for (const raw of lines) {
      assert.ok(TYPES.includes(raw.type), `type ${raw.type} is still known`);
      const m = verifyMessage(raw);
      assert.equal(m.id, raw.id, 'same message id');
      board.add(m, { seenAt: m.at });
    }
    const gigs = lines.filter(m => m.type === 'gig');
    const now = Math.max(...lines.map(m => m.at));
    const paid = board.view(board.gigs.get(gigs[0].id), now);
    assert.equal(paid.award.worker, lines.find(m => m.type === 'award').body.worker);
    assert.equal(paid.state, 'completed', 'the arbiter ruled for the worker, which releases the payment');
    assert.equal(paid.reviews.length, 2);
    const free = board.view(board.gigs.get(gigs[1].id), now);
    assert.ok(free.accept, 'the free gig was accepted');
    const tips = lines.filter(m => m.type === 'tip');
    assert.equal(paid.tips.length + free.tips.length, tips.length, 'every tip is recorded on its gig');
    const licenses = lines.filter(m => m.type === 'license');
    for (const l of licenses) assert.ok(board.licensesOf(l.body.taker).some(x => x.attempt === l.body.attempt), 'every licence is recorded for its taker');
  });
}
