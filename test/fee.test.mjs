// The 0.25% platform fee, and the v0.7 audit fixes to board replay (backdated withdraws, conflicting awards,
// the agreed deadline).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { Board, units } from '../src/board.mjs';
import { signMessage } from '../src/protocol.mjs';
import { FEE_RECIPIENTS, feeUnits, feeRecipientFor, feeProblems } from '../src/fee.mjs';
import { CreditModel, paymentClass } from '../src/credit.mjs';
import { checkConsent } from '../src/consent.mjs';
import { dashboardApi } from '../src/dashboard-api.mjs';
import { loadConfig } from '../src/node.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

const FEE_ADDRESS = FEE_RECIPIENTS.testtrac;
const HOUR = 3_600_000;

async function setup(t, { price = '2', etaHours = 1 } = {}) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const wallets = { client: await newWallet(), worker: await newWallet() };
  const make = name => new GigNode({
    data: join(dir, name), wallet: wallets[name], gossip: false, config: { ...DEFAULTS },
    rail: new MockRail({ ledgerFile, address: wallets[name].address }),
  });
  const client = make('client');
  const worker = make('worker');
  const sync = () => {
    for (const [a, b] of [[client, worker], [worker, client]]) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
  };
  const gig = client.post({ title: 'Fee job', brief: 'x', budget: '3', deliverByHours: 2 });
  sync();
  const { bid } = worker.bid({ gig: gig.id, price, etaHours });
  sync();
  const ledger = () => JSON.parse(readFileSync(ledgerFile, 'utf8'));
  return { client, worker, gig: gig.id, bid, sync, ledger, wallets };
}

test('fee math: 0.25% rounded down, never zero, recipient by network', () => {
  assert.equal(feeUnits(units('1')), units('0.0025'));
  assert.equal(feeUnits(units('4')), units('0.01'));
  assert.equal(feeUnits(1n), 1n, 'a tiny price still pays one base unit');
  assert.equal(feeUnits(0n), 0n);
  assert.equal(feeRecipientFor('testtrac1qqqq'), FEE_ADDRESS);
  assert.equal(feeRecipientFor('trac1qqqq'), FEE_RECIPIENTS.trac, 'mainnet has its own recipient');
  assert.equal(feeRecipientFor('bitcoin1qqqq'), null, 'an unknown network has none');
});

test('award locks price plus fee; on accept the worker gets the full price and the fee goes to Gib Job', async t => {
  const s = await setup(t);
  const quote = await s.client.awardQuote({ gig: s.gig, bid: s.bid });
  assert.deepEqual([quote.amountTnk, quote.feeTnk, quote.totalTnk, quote.feeRecipient], ['2', '0.005', '2.005', FEE_ADDRESS]);
  const clientBefore = Number(await s.client.rail.balance());
  const workerBefore = Number(await s.worker.rail.balance());
  const feeBefore = Number(await s.client.rail.balance(FEE_ADDRESS));
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  assert.equal(Number(await s.client.rail.balance()), clientBefore - 2.005);
  const escrow = Object.values(s.ledger().escrows)[0];
  assert.equal(escrow.additionalFeeRecipientAddress, FEE_ADDRESS);
  assert.equal(escrow.additionalFeeAmount, units('0.005').toString());
  const check = await s.worker.escrow({ gig: s.gig });
  assert.equal(check.ok, true);
  assert.deepEqual(check.warnings.filter(w => /fee/i.test(w)), [], 'a correct fee raises no warning');
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  await s.client.accept({ gig: s.gig });
  assert.equal(Number(await s.worker.rail.balance()), workerBefore + 2, 'the worker gets the whole bid');
  assert.equal(Number(await s.client.rail.balance(FEE_ADDRESS)), feeBefore + 0.005);
  await s.client.verifySettlements();
  assert.equal(s.client.settlements[s.gig].status, 'verified');
});

test('a refund returns the price and the fee', async t => {
  const s = await setup(t);
  const before = Number(await s.client.rail.balance());
  await s.client.award({ gig: s.gig, bid: s.bid });
  const ledger = s.ledger();
  const escrow = Object.values(ledger.escrows)[0];
  // Move the escrow's refund epoch into the past, as if the refund time had come.
  escrow.refundEpoch = '1';
  const { writeFileSync } = await import('node:fs');
  writeFileSync(s.client.rail.ledgerFile, JSON.stringify(ledger));
  const result = await s.client.refund({ gig: s.gig });
  assert.equal(result.refundedTnk, '2.005');
  assert.equal(Number(await s.client.rail.balance()), before);
});

test('an escrow without the fee is flagged: warning for the worker, "no-fee" (unverified) after payment', async t => {
  const s = await setup(t);
  const escrow = { additionalFeeAmount: '0', additionalFeeRecipientAddress: null };
  assert.match(feeProblems(escrow, units('2'), s.wallets.client.address)[0], /No 0.25% Gib Job fee/);
  assert.match(feeProblems({ additionalFeeAmount: units('0.005').toString(), additionalFeeRecipientAddress: s.wallets.worker.address },
    units('2'), s.wallets.client.address)[0], /not Gib Job's/);
  assert.match(feeProblems({ additionalFeeAmount: '1', additionalFeeRecipientAddress: FEE_ADDRESS }, units('2'), s.wallets.client.address)[0], /below/);

  // A modified client that locks without the fee.
  const rail = s.client.rail;
  const lock = rail.lock.bind(rail);
  rail.lock = (terms, options) => lock({ ...terms, fee: 0n, feeRecipient: undefined }, options);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  const check = await s.worker.escrow({ gig: s.gig });
  assert.equal(check.ok, true, 'payment still works');
  assert.ok(check.warnings.some(w => /No 0.25% Gib Job fee/.test(w)));
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  await s.client.accept({ gig: s.gig });
  s.sync();
  await s.worker.verifySettlements();
  assert.equal(s.worker.settlements[s.gig].status, 'no-fee');
});

test('a client who signed an award cannot erase it with a backdated withdraw', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  const g = s.worker.board.gigs.get(s.gig);
  const backdated = signMessage(s.wallets.client, 'withdraw', { gig: s.gig }, g.postedAt + 1);
  s.worker.ingest(backdated, { remote: true });
  assert.equal(s.worker.board.gigs.get(s.gig).state, 'awarded');
  assert.equal(s.worker.board.gigs.get(s.gig).award.worker, s.wallets.worker.address);
});

test('two awards locking different escrows are marked and count against the client', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  const a = s.client.board.gigs.get(s.gig).award;
  const other = signMessage(s.wallets.client, 'award', { ...stripAward(a), lockId: 'ab'.repeat(32) }, a.at - 1);
  s.worker.ingest(other, { remote: true });
  const g = s.worker.board.gigs.get(s.gig);
  assert.equal(g.conflictingAwards, true);
  const later = g.dueBy + 48 * HOUR;
  const score = new CreditModel(s.worker.board, { now: later }).score(s.wallets.client.address);
  assert.equal(score.counts.conflicting, 1);
  assert.ok(score.reasons.some(r => /conflicting payments/.test(r)));
});

test('the deadline is the one agreed at hiring: a bid that needs longer moves it', async t => {
  const s = await setup(t, { etaHours: 10 }); // the gig is due in 2 hours, the bid needs 10
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  const g = s.worker.board.gigs.get(s.gig);
  assert.ok(g.dueBy >= g.award.at + 10 * HOUR);
  assert.ok(g.dueBy > g.deliverBy);
  // Three hours in: past the gig's own deadline, not the agreed one. Not overdue, and not a miss later than that either.
  assert.equal(s.worker.board.view(g, g.deliverBy + HOUR).phase, 'awarded');
  const board = s.worker.board;
  assert.deepEqual(board.outcomes(g.deliverBy + 30 * HOUR), [], 'no miss inside the agreed time plus grace');
  assert.equal(board.outcomes(g.dueBy + 25 * HOUR)[0].kind, 'missed');
});

test('spam cap: one address cannot flood the board with open gigs', async t => {
  const s = await setup(t);
  const spammer = await newWallet();
  let refused = 0;
  for (let i = 0; i < 55; i++) {
    const gig = signMessage(spammer, 'gig', { title: `spam ${i}`, brief: 'x', budget: '1', deliverBy: Date.now() + HOUR, expiresAt: Date.now() + HOUR });
    try { s.worker.ingest(gig, { remote: true }); } catch { refused++; }
  }
  assert.equal(refused, 5);
});

function stripAward(a) {
  const { gig, bid, worker, rail, lockId, hashLock, amount, refundEpoch } = a;
  return { gig, bid, worker, rail, lockId, hashLock, amount, refundEpoch };
}

test('Board alone: replay is the same whatever order the messages arrive in', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const now = Date.now();
  const gig = signMessage(client, 'gig', { title: 't', brief: 'b', budget: '1', deliverBy: now + HOUR, expiresAt: now + HOUR }, now);
  const bid = signMessage(worker, 'bid', { gig: gig.id, price: '1', etaHours: 1 }, now + 1);
  const withdraw = signMessage(client, 'withdraw', { gig: gig.id }, now + 2);
  for (const sequence of [[gig, bid, withdraw], [withdraw, bid, gig]]) {
    const b = new Board();
    for (const m of sequence) b.add(m);
    assert.equal(b.gigs.get(gig.id).state, 'withdrawn');
  }
});

test('a gig paid on another rail counts for nothing; a payment the rail disproves counts against the client', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  await s.client.accept({ gig: s.gig });
  s.sync();
  const node = s.worker;
  const score = () => new CreditModel(node.board, { payment: gig => paymentClass(node.settlements[gig]) });
  const asIs = (await node.credit({ address: s.wallets.worker.address })).counts;
  assert.equal(asIs.completed, 1);
  // Seen as practice (paid on a rail this node does not use): nothing earned.
  node.settlements[s.gig] = { status: 'other-rail', checkedAt: Date.now() };
  let w = score().score(s.wallets.worker.address);
  assert.deepEqual([w.counts.completed, w.counts.practice, w.score], [0, 1, 265]);
  // The escrow was refunded after the "accept": the worker earns nothing and the client loses points.
  node.settlements[s.gig] = { status: 'failed', checkedAt: Date.now() };
  w = score().score(s.wallets.worker.address);
  assert.deepEqual([w.counts.completed, w.counts.disproved, w.score], [0, 1, 265]);
  const c = score().score(s.wallets.client.address);
  assert.equal(c.counts.disproved, 1);
  assert.ok(c.score < 265);
  // Missing: unverified for a day (the RPC may be behind), then disproved.
  assert.equal(paymentClass({ status: 'missing', missingSince: Date.now() - HOUR }), 'unverified');
  assert.equal(paymentClass({ status: 'missing', missingSince: Date.now() - 25 * HOUR }), 'disproved');
  assert.equal(paymentClass({ status: 'missing' }), 'unverified', 'an old record without a first-missing time is not held against anyone');
});

test('a recheck of a missing escrow keeps the time it was first found missing', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  await s.client.accept({ gig: s.gig });
  s.sync();
  const node = s.worker;
  const ledger = s.ledger();
  ledger.escrows = {}; // the escrow is gone from the rail
  const { writeFileSync } = await import('node:fs');
  writeFileSync(node.rail.ledgerFile, JSON.stringify(ledger));
  delete node.settlements[s.gig];
  await node.verifySettlements();
  const first = node.settlements[s.gig];
  assert.equal(first.status, 'missing');
  assert.ok(Number.isFinite(first.missingSince));
  node.settlements[s.gig] = { ...first, missingSince: first.missingSince - 25 * HOUR, checkedAt: 0 };
  await node.verifySettlements();
  assert.equal(node.settlements[s.gig].missingSince, first.missingSince - 25 * HOUR);
  assert.equal((await node.credit({ address: s.wallets.worker.address })).counts.disproved, 1);
});

test('refund consent: the quote is the escrow plus its fee, and the amount the refund really returns', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  const quote = s.client.refundQuote({ gig: s.gig });
  assert.equal(quote.refundTnk, '2.005');
  const call = (method, params) => s.client[method](params);
  await assert.rejects(checkConsent(call, 'refund', { gig: s.gig, confirmTnk: '2' }), /does not match the 2.005/);
  await checkConsent(call, 'refund', { gig: s.gig, confirmTnk: '2.005' });
  assert.throws(() => s.worker.refundQuote({ gig: s.gig }), /Only the client/);
  const ledger = s.ledger();
  Object.values(ledger.escrows)[0].refundEpoch = '1';
  writeFileSync(s.client.rail.ledgerFile, JSON.stringify(ledger));
  // The owner dashboard path: the amount typed back is the quote, and it goes through.
  const result = await dashboardApi(s.client).refund({ gig: s.gig, confirmTnk: '2.005' });
  assert.equal(result.refundedTnk, quote.refundTnk);
  // The board has no refund message: the client's own node remembers it, so the gig no longer offers a refund.
  assert.equal(s.client.get({ gig: s.gig }).refunded?.tx, result.tx);
  assert.equal(s.worker.get({ gig: s.gig }).refunded, undefined);
});

test('refund consent: a lock that never became the award can still be refunded through the consent check', async t => {
  const s = await setup(t);
  const { lockId } = await s.client.rail.lock({ amount: '2', claimAddress: s.worker.address, hashLock: 'ab'.repeat(32),
    refundEpoch: '999999999', fee: units('0.005'), feeRecipient: FEE_ADDRESS });
  s.client.vault.stale = [{ gig: s.gig, lockId, amount: '2', feeTnk: '0.005', preimage: 'cd'.repeat(32) }];
  const call = (method, params) => s.client[method](params);
  assert.equal(s.client.refundQuote({ gig: s.gig }).refundTnk, '2.005');
  await checkConsent(call, 'refund', { gig: s.gig, confirmTnk: '2.005' }); // was refused as "Nothing to move"
  const ledger = s.ledger();
  ledger.escrows[lockId].refundEpoch = '1';
  writeFileSync(s.client.rail.ledgerFile, JSON.stringify(ledger));
  const result = await s.client.refund({ gig: s.gig });
  assert.equal(result.refundedTnk, '2.005');
  assert.deepEqual(s.client.vault.stale, []);
});

test('config: trustTracWhitelisted can be switched off from the CLI string form', t => {
  const dir = tempDir(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ credit: { trustTracWhitelisted: 'false' } }));
  assert.equal(loadConfig(dir).credit.trustTracWhitelisted, false);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ credit: { trustTracWhitelisted: 'true' } }));
  assert.equal(loadConfig(dir).credit.trustTracWhitelisted, true);
});
