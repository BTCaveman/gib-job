// Credit score for a Trac address on the board, 0 to 1000, seen from one node's point of view.
//
// Board history is public but identities are free, so a score computed the same way for everyone could be
// gamed by a group of wallets doing fake gigs with each other. This score is personal instead:
//   - Trust starts at anchors: this node's own address plus any addresses the user chose in credit.anchors.
//   - It flows along completed gigs ("I paid you" or "you paid me"), halving at every hop, up to 4 hops.
//   - A gig counts fully only when its payment was verified on the settlement rail (claimed by the worker,
//     for the gig, for the awarded amount). Unverified completions count a little. A payment proven false on chain
//     (escrow refunded, mismatched, or missing for a day) counts for nothing and against the client, and a gig paid
//     on a practice rail (test coins, no real money) counts for nothing: both would otherwise be free to fake.
//     A free gig (budget 0, nothing locked) counts a little, like an unverified one but less: real work may have
//     changed hands, yet no payment backs it.
//   - An address with no trusted counterparty is capped at 549 ("new"), however good its record looks.
//   - Chain standing, read from the Trac network: an address Trac has whitelisted (directly or through a wallet it
//     proved it controls) gets a bonus, is not capped, and passes on half trust like an anchor, because Trac's
//     whitelisting is a vetting step that fake wallets cannot get for free. Staked TNK adds a little.
//   - Repeat business with one counterparty has diminishing weight: the nth completed gig with the same address
//     counts 1/sqrt(n). Real repeat clients still add up, but a pair of wallets cannot farm a score by trading back
//     and forth, and a broad record from many counterparties outweighs a deep one with a few.
// Nobody can vouch for themselves: when scoring an address, trust that only flows through it is ignored.
import { units } from './board.mjs';

const DAY = 86_400_000;
const HOP = 0.5;              // share of trust kept per hop
const MAX_HOPS = 4;
const BASE_WEIGHT = 0.1;      // how much a gig counts when the counterparty is not trusted at all
const UNVERIFIED = 0.3;       // weight of a completed gig whose payment is not verified on chain
const FREE = 0.1;             // weight of a completed free gig (no payment to verify)
const HOUR = 3_600_000;
// How much a completed gig counts, by what the chain says about its payment (see paymentClass).
const PAYMENT_WEIGHT = Object.freeze({ verified: 1, unverified: UNVERIFIED, disproved: 0, practice: 0, free: FREE });
// An escrow that is still missing this long after the first check never existed: an RPC that is behind catches up
// in minutes, not a day.
export const MISSING_DISPROVED_MS = 24 * HOUR;

/**
 * What a settlement record (from either app's payment check) says about a completed gig's payment:
 * "verified", "disproved" (refunded, mismatched, or missing for MISSING_DISPROVED_MS), "practice" (paid on a rail
 * this node does not treat as real money) or "unverified" (not checked yet, pending, error, or paid without the fee).
 */
export function paymentClass(record, now = Date.now()) {
  switch (record?.status) {
    case 'verified': return 'verified';
    case 'failed': return 'disproved';
    case 'missing': return Number.isFinite(record.missingSince) && now - record.missingSince >= MISSING_DISPROVED_MS ? 'disproved' : 'unverified';
    case 'other-rail': case 'unverifiable': return 'practice';
    default: return 'unverified';
  }
}
const REJECTED_UNPAID = 0.5;  // a refused delivery is disputed, so it counts half against the client
const HALF_LIFE_DAYS = 365;
const repeatWeight = n => 1 / Math.sqrt(n); // the nth completed gig with the same counterparty
const VOLUME_FULL_TNK = 100;
const TENURE_FULL_DAYS = 180;
const RATING_PRIOR = { value: 0.6, weight: 2 };
export const UNCONNECTED_CAP = 549;
export const STANDING = Object.freeze({ whitelisted: 40, validator: 40, stakeMax: 20, stakeFullTnk: 10, seedTrust: 0.5 });
export const WEIGHTS = Object.freeze({ reliability: 0.35, quality: 0.15, volume: 0.15, tenure: 0.10, network: 0.25 });
// Names match what people see in both dashboards. Before v0.7 they were risky, unproven and established.
export const TIERS = Object.freeze([[850, 'excellent'], [700, 'good'], [550, 'fair'], [250, 'new'], [0, 'caution']]);

export const tierOf = score => TIERS.find(([min]) => score >= min)[1];

/**
 * @param board     Board instance
 * @param options.anchors   addresses trusted by default (this node's own address and credit.anchors)
 * @param options.verified  gigId -> true when the payment was verified on the rail (used when `payment` is not given)
 * @param options.payment   gigId -> "verified" | "unverified" | "disproved" | "practice" (see paymentClass)
 * @param options.now       time to evaluate missed deadlines and recency at
 * @param options.seeds     address -> starting trust (0..1) for addresses vetted elsewhere (Trac whitelist)
 * @param options.standing  address -> { whitelisted, validator, stakedTnk, via } or null when unknown
 */
export class CreditModel {
  constructor(board, { anchors = [], verified = () => false, payment, now = Date.now(), seeds = new Map(), standing = () => null } = {}) {
    this.now = now;
    this.anchors = [...new Set(anchors)];
    this.seeds = seeds;
    this.standing = standing;
    this.outcomes = board.outcomes(now);
    this.byAddress = new Map(); // address -> outcomes involving it
    this.edges = new Map();     // from -> Map(to -> strongest vouch 0..1)
    this.cache = new Map();
    for (const o of this.outcomes) {
      o.recency = 0.5 ** (Math.max(0, now - o.at) / DAY / HALF_LIFE_DAYS);
      if (o.kind === 'completed') {
        const kind = o.free ? 'free' : payment ? payment(o.gig) : (verified(o.gig) === true ? 'verified' : 'unverified');
        o.payment = Object.hasOwn(PAYMENT_WEIGHT, kind) ? kind : 'unverified';
        o.verified = o.payment === 'verified';
        const settled = PAYMENT_WEIGHT[o.payment] * o.recency;
        if (settled > 0) {
          this.#vouch(o.client, o.worker, settled * ratingFactor(o.workerRating));
          this.#vouch(o.worker, o.client, settled * ratingFactor(o.clientRating));
        }
      }
      for (const who of [o.client, o.worker]) {
        if (!this.byAddress.has(who)) this.byAddress.set(who, []);
        this.byAddress.get(who).push(o);
      }
    }
  }

  #vouch(from, to, strength) {
    if (!this.edges.has(from)) this.edges.set(from, new Map());
    const current = this.edges.get(from).get(to) ?? 0;
    if (strength > current) this.edges.get(from).set(to, strength);
  }

  // Best-path trust from the anchors, never passing through `exclude`.
  #trustWithout(exclude) {
    let trust = new Map([...this.seeds].filter(([a]) => a !== exclude));
    for (const a of this.anchors) if (a !== exclude) trust.set(a, 1);
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const next = new Map(trust);
      let changed = false;
      for (const [from, t] of trust) {
        for (const [to, strength] of this.edges.get(from) ?? []) {
          if (to === exclude) continue;
          const value = t * HOP * strength;
          if (value > (next.get(to) ?? 0)) { next.set(to, value); changed = true; }
        }
      }
      trust = next;
      if (!changed) break;
    }
    return trust;
  }

  score(address) {
    if (this.cache.has(address)) return this.cache.get(address);
    const trust = this.#trustWithout(address);
    const mine = this.byAddress.get(address) ?? [];
    let goods = 0, bads = 0, ratedWeight = 0, ratingSum = 0, volume = 0, firstCompleted = null;
    const counts = { completed: 0, verified: 0, free: 0, missed: 0, unpaid: 0, conflicting: 0, disputesLost: 0, disproved: 0, practice: 0, counterparties: 0, trustedCounterparties: 0, repeat: 0 };
    const counterparties = new Set();
    const withEach = new Map(); // counterparty -> completed gigs so far (oldest first)
    for (const o of [...mine].sort((a, b) => a.at - b.at)) {
      const asWorker = o.worker === address;
      const other = asWorker ? o.client : o.worker;
      if (o.kind === 'completed' && o.payment === 'practice') {
        counts.practice++;
      } else if (o.kind === 'completed' && o.payment === 'disproved') {
        // The record says "paid" but the chain says otherwise. Nothing earned; the client signed the award.
        counts.disproved++;
        if (!asWorker) bads += o.recency;
      } else if (o.kind === 'completed') {
        counts.completed++;
        if (o.verified) counts.verified++;
        if (o.payment === 'free') counts.free++;
        counterparties.add(other);
        const nth = (withEach.get(other) ?? 0) + 1;
        withEach.set(other, nth);
        if (nth > 1) counts.repeat++;
        // How much this gig counts: how trusted the other side is, whether the payment is verified, how recent, and
        // how many gigs this pair already did.
        const weight = (BASE_WEIGHT + (1 - BASE_WEIGHT) * Math.min(1, trust.get(other) ?? 0)) * (o.verified ? 1 : o.payment === 'free' ? FREE : UNVERIFIED) * o.recency * repeatWeight(nth);
        goods += weight;
        volume += weight * Number(units(o.amount) / 10n ** 12n) / 1e6;
        const rating = asWorker ? o.workerRating : o.clientRating;
        if (rating !== null) { ratedWeight += weight; ratingSum += weight * rating / 5; }
        const since = Math.max(o.at, o.seenAt ?? o.at); // a backdated record earns no extra age
        firstCompleted = Math.min(firstCompleted ?? since, since);
      } else if (o.kind === 'missed' && asWorker) {
        counts.missed++;
        bads += o.recency;
      } else if (o.kind === 'unpaid' && !asWorker) {
        counts.unpaid++;
        bads += (o.rejected ? REJECTED_UNPAID : 1) * o.recency;
      } else if (o.kind === 'conflicting' && !asWorker) {
        counts.conflicting++;
        bads += o.recency;
      } else if (o.kind === 'dispute' && o.against === (asWorker ? 'worker' : 'client')) {
        // A ruling counts only as much as you trust the arbiter: the client picks the arbiter, so a made-up one could
        // otherwise be used to mark an honest worker.
        const weight = Math.min(1, trust.get(o.arbiter) ?? 0);
        if (weight > 0) { counts.disputesLost++; bads += weight * o.recency; }
      }
    }
    // Network: chance-style combination of vouches from counterparties that the anchors trust.
    let untrusted = 1;
    for (const other of counterparties) {
      const vouch = (trust.get(other) ?? 0) * HOP * (this.edges.get(other)?.get(address) ?? 0);
      if (vouch > 0) counts.trustedCounterparties++;
      untrusted *= 1 - vouch;
    }
    counts.counterparties = counterparties.size;
    const factors = {
      reliability: (goods + 1) / (goods + bads + 2),
      quality: (ratingSum + RATING_PRIOR.value * RATING_PRIOR.weight) / (ratedWeight + RATING_PRIOR.weight),
      volume: Math.min(1, Math.log1p(volume) / Math.log1p(VOLUME_FULL_TNK)),
      tenure: firstCompleted === null ? 0 : Math.min(1, (this.now - firstCompleted) / DAY / TENURE_FULL_DAYS),
      network: 1 - untrusted,
    };
    let score = Math.round(1000 * Object.entries(WEIGHTS).reduce((sum, [k, w]) => sum + w * factors[k], 0));
    const standing = this.standing(address);
    const bonus = standingBonus(standing);
    const capped = counts.trustedCounterparties === 0 && !standing?.whitelisted && score > UNCONNECTED_CAP;
    if (capped) score = UNCONNECTED_CAP;
    score = Math.min(1000, score + bonus);
    const result = {
      address, score, tier: tierOf(score), capped, isAnchor: this.anchors.includes(address),
      factors: Object.fromEntries(Object.entries(factors).map(([k, v]) => [k, round(v)])), weights: WEIGHTS, counts,
      standing: standing ? { ...standing, bonus } : { unknown: true, bonus: 0 },
      reasons: [...reasons(counts, factors, capped, this.anchors.includes(address)), ...standingReasons(standing, bonus)],
    };
    this.cache.set(address, result);
    return result;
  }

  /** Short form for lists: score, tier and whether it is capped. */
  brief(address) {
    const { score, tier, capped } = this.score(address);
    return { score, tier, capped };
  }
}

function standingBonus(s) {
  if (!s) return 0;
  const stake = Math.min(1, Math.log1p(Math.max(0, s.stakedTnk ?? 0)) / Math.log1p(STANDING.stakeFullTnk));
  return Math.round((s.whitelisted ? STANDING.whitelisted : 0) + (s.validator ? STANDING.validator : 0) + STANDING.stakeMax * stake);
}

function standingReasons(s, bonus) {
  if (!s) return ['Chain standing unknown: no Trac network data for this address yet (set credit.chainRpcUrl).'];
  const via = s.via ? ` (through linked wallet ${s.via.slice(0, 14)}…)` : '';
  if (s.validator) return [`Trac validator${via}: +${bonus} points, and trusted as a vetted identity.`];
  if (s.whitelisted) return [`Whitelisted by Trac${via}: +${bonus} points, and trusted as a vetted identity.`];
  if (bonus) return [`Has ${s.stakedTnk} TNK staked on Trac${via}: +${bonus} points.`];
  return ['Not whitelisted on the Trac network and nothing staked.'];
}

const ratingFactor = rating => (rating === null || rating === undefined ? 0.8 : rating / 5);
const round = x => Math.round(x * 1000) / 1000;

function reasons(c, f, capped, isAnchor) {
  const out = [];
  if (!c.completed && !c.missed && !c.unpaid && !c.conflicting && !c.disputesLost && !c.disproved) out.push('No finished gigs yet, so this is the starting score for a new address.');
  if (c.completed) {
    out.push(`${c.completed} completed gig${c.completed === 1 ? '' : 's'}, ${c.verified} with payment verified on chain.`);
    if (c.free) out.push(`${c.free} of them free (no payment): they count only a little.`);
    if (c.verified + c.free < c.completed) out.push('Unverified completions count only a little: the payment could not be confirmed on this node\'s rail.');
  }
  if (c.disproved) out.push(`${c.disproved} gig${c.disproved === 1 ? '' : 's'} marked paid, but the chain shows no such payment (escrow refunded, different, or missing): counted for nothing, and against the client.`);
  if (c.practice) out.push(`${c.practice} practice gig${c.practice === 1 ? '' : 's'} paid with test coins on another rail: not counted, since no real money moved.`);
  if (c.missed) out.push(`Missed ${c.missed} delivery deadline${c.missed === 1 ? '' : 's'} as a worker (nothing delivered on time).`);
  if (c.unpaid) out.push(`Left delivered work unpaid on ${c.unpaid} gig${c.unpaid === 1 ? '' : 's'} as a client.`);
  if (c.conflicting) out.push(`Hired with conflicting payments on ${c.conflicting} gig${c.conflicting === 1 ? '' : 's'} as a client.`);
  if (c.disputesLost) out.push(`Lost ${c.disputesLost} dispute${c.disputesLost === 1 ? '' : 's'} decided by an arbiter you trust.`);
  if (c.repeat) out.push(`${c.repeat} of the completed gigs were repeat work with the same address${c.repeat === 1 ? '' : 'es'}: each repeat counts a little less.`);
  if (c.counterparties) out.push(`Worked with ${c.counterparties} different address${c.counterparties === 1 ? '' : 'es'}, ${c.trustedCounterparties} connected to your trust network.`);
  if (capped) out.push(`Capped at ${UNCONNECTED_CAP}: no counterparty is connected to you or your trust anchors, so this record cannot be corroborated.`);
  if (isAnchor) out.push('This address is one of your trust anchors; its own score still has to come from others.');
  if (f.tenure < 1 && c.completed) out.push(`Track record is ${Math.round(f.tenure * TENURE_FULL_DAYS)} days old; full credit for age takes ${TENURE_FULL_DAYS} days.`);
  return out;
}
