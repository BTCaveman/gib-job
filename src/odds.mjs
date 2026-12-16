// Win-chance estimate for a bid. Transparent heuristic, not a prediction:
//   1. score each bid on price, the worker's track record and delivery speed,
//   2. weight those by what this client has picked before (when there is enough history),
//   3. turn scores into shares with a softmax, and
//   4. multiply by how often this client awards a gig at all.
// Board data is public and identities are cheap, so treat the number as a guide.
import { units, tnk } from './board.mjs';

const DEFAULT_WEIGHTS = { price: 0.45, record: 0.4, speed: 0.15 };
const SHARPNESS = 4;
const PRIOR_AWARDS = 3; // client picks needed before their own pattern dominates

/** Worker record in 0..1: smoothed completion rate times rating, nudged up by experience. */
export function recordScore(h) {
  const finished = h.worker.completed + h.worker.missed;
  const reliability = (h.worker.completed + 1) / (finished + 2);         // Beta(1,1) prior
  const rating = h.worker.rating === null ? 0.7 : h.worker.rating / 5;   // unknown rating ≈ 3.5★
  const experience = 0.6 + 0.4 * Math.min(1, h.worker.completed / 5);
  return reliability * rating * experience;
}

export function clientWeights(h) {
  const n = h.client.awardsSeen;
  if (!n) return { ...DEFAULT_WEIGHTS, learned: 0 };
  const { picks, comparable } = h.client;
  // Share of comparable awards where the client chose the best bid on that factor (prior-smoothed).
  const rate = (hit, seen, prior) => (hit + prior * PRIOR_AWARDS) / (seen + PRIOR_AWARDS);
  const share = {
    price: rate(picks.cheapest, comparable.cheapest, DEFAULT_WEIGHTS.price),
    record: rate(picks.bestRecord, comparable.bestRecord, DEFAULT_WEIGHTS.record),
    speed: rate(picks.fastest, comparable.fastest, DEFAULT_WEIGHTS.speed),
  };
  const total = share.price + share.record + share.speed || 1;
  // The prior inside rate() already pulls toward the defaults when there are few awards.
  const w = {};
  for (const k of Object.keys(DEFAULT_WEIGHTS)) w[k] = share[k] / total;
  return { ...w, learned: n };
}

/**
 * @param board  Board instance
 * @param gigId  gig to evaluate
 * @param worker address to evaluate (usually you)
 * @param what   optional hypothetical { price, etaHours } for a bid you have not placed or want to change
 */
export function estimateOdds(board, gigId, worker, what = {}, now = Date.now()) {
  const g = board.gigs.get(gigId);
  if (!g) throw new Error('Unknown gig.');
  if (g.client === worker) throw new Error('You cannot win your own gig.');
  if (g.state !== 'open') {
    const won = g.award?.worker === worker;
    return { gig: gigId, worker, chance: won ? 1 : 0, chanceIfAwarded: won ? 1 : 0, decided: true,
      reasons: [won ? 'You were awarded this gig.' : `This gig is ${g.state}${g.award ? ' and went to someone else' : ''}.`] };
  }

  const mine = g.bids.find(b => b.worker === worker);
  const price = g.free ? '0' : what.price ?? mine?.price; // a free gig has one price: 0
  const etaHours = what.etaHours ?? mine?.etaHours;
  if (price === undefined || etaHours === undefined) {
    throw new Error('You have not bid yet. Pass price and etaHours to estimate a hypothetical bid.');
  }
  if (!g.free && (typeof price !== 'string' || !/^\d{1,12}(\.\d{1,18})?$/.test(price) || units(price) <= 0n)) throw new Error('price must be a positive TNK amount like "2.5".');
  if (!Number.isSafeInteger(etaHours) || etaHours < 1) throw new Error('etaHours must be a whole number of hours, at least 1.');
  const bids = [...g.bids.filter(b => b.worker !== worker), { worker, price: String(price), etaHours, you: true }];

  const histories = new Map(bids.map(b => [b.worker, board.history(b.worker, now)]));
  const client = board.history(g.client, now);
  const weights = clientWeights(client);

  const minPrice = bids.reduce((m, b) => (units(b.price) < m ? units(b.price) : m), units(bids[0].price));
  const minEta = Math.min(...bids.map(b => b.etaHours));
  const scored = bids.map(b => {
    const priceScore = g.free ? 1 : Number(minPrice * 1_000_000n / units(b.price)) / 1_000_000;
    const budgetPenalty = units(b.price) > units(g.budget) ? 0.5 : 1; // over budget is a clear negative
    const record = recordScore(histories.get(b.worker));
    const speed = minEta / b.etaHours;
    const utility = budgetPenalty * (weights.price * priceScore + weights.record * record + weights.speed * speed);
    return { ...b, priceScore, record, speed, utility };
  });
  const exp = scored.map(b => Math.exp(SHARPNESS * b.utility));
  const sum = exp.reduce((a, b) => a + b, 0);
  const youIndex = scored.findIndex(b => b.you);
  const chanceIfAwarded = exp[youIndex] / sum;

  // How often this client awards at all (Beta(2,1) prior: assume most posted gigs get awarded).
  const awardRate = (client.client.awarded + 2) / (client.client.decided + 3);
  const chance = chanceIfAwarded * awardRate;

  const you = scored[youIndex];
  const rank = [...scored].sort((a, b) => b.utility - a.utility).findIndex(b => b.you) + 1;
  const reasons = [];
  reasons.push(`${bids.length} bid${bids.length === 1 ? '' : 's'} including yours; you rank #${rank}.`);
  if (g.free) reasons.push('A free gig: the client picks on record and speed.');
  else if (you.priceScore === 1) reasons.push('Yours is the lowest price.');
  else reasons.push(`Your price is ${Math.round((1 / you.priceScore - 1) * 100)}% above the lowest (${tnk(minPrice)} TNK).`);
  if (units(you.price) > units(g.budget)) reasons.push(`Your price is over the ${g.budget} TNK budget.`);
  const yh = histories.get(worker).worker;
  reasons.push(yh.completed ? `Your record: ${yh.completed} completed, ${yh.missed} missed${yh.rating ? `, ${yh.rating.toFixed(1)}★` : ''}.`
    : 'You have no completed gigs yet, so your record counts as average-low.');
  if (weights.learned) {
    const top = Object.entries({ price: weights.price, record: weights.record, speed: weights.speed }).sort((a, b) => b[1] - a[1])[0][0];
    reasons.push(`This client has picked from ${weights.learned} competitive award(s) and leans on ${top === 'record' ? 'track record' : top}.`);
  } else {
    reasons.push(client.client.awarded
      ? 'This client has only awarded gigs with a single bid, which shows no preference yet, so default weights are used (price 45%, record 40%, speed 15%).'
      : 'This client has no award history yet, so default weights are used (price 45%, record 40%, speed 15%).');
  }
  reasons.push(`This client awarded ${client.client.awarded} of ${client.client.decided} decided gigs.`);
  if (g.interested.some(i => !g.bids.some(b => b.worker === i.author) && i.author !== worker)) {
    reasons.push('Others are watching without bidding yet; your odds may drop if they bid.');
  }

  const dataPoints = weights.learned + [...histories.values()].reduce((n, h) => n + h.worker.completed + h.worker.missed, 0);
  return {
    gig: gigId, worker, hypothetical: what.price !== undefined || what.etaHours !== undefined,
    price: String(price), etaHours,
    chance: round(chance), chanceIfAwarded: round(chanceIfAwarded), clientAwardRate: round(awardRate),
    rank, competitors: bids.length - 1,
    confidence: dataPoints >= 15 ? 'medium' : 'low',
    weights: { price: round(weights.price), record: round(weights.record), speed: round(weights.speed), learnedFromAwards: weights.learned },
    reasons,
    caveat: 'Estimate from public board history. New boards have little data, and reputations can be gamed.',
  };
}

const round = x => Math.round(x * 1000) / 1000;
