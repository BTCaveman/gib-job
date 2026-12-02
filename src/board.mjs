// Board state: derived deterministically by replaying every verified message of a gig.
// Messages may arrive in any order over gossip; a gig's state is recomputed whenever
// one of its messages arrives, so a bid seen before its gig simply waits.
import { createHash } from 'node:crypto';
import { decimalStringToBigInt, bigIntToDecimalString } from 'trac-msb/src/utils/amountSerialization.js';

export const units = value => decimalStringToBigInt(value, 18);
export const tnk = value => {
  const text = bigIntToDecimalString(value, 18);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};
export const hashOf = preimageHex => createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');

// Replay order: time, then lifecycle stage (so same-millisecond messages replay causally), then id.
const STAGE = { gig: 0, bid: 1, withdraw: 2, award: 3, deliver: 4, reject: 5, accept: 6, review: 7 };
const order = (a, b) => (a.at - b.at) || (STAGE[a.type] - STAGE[b.type]) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class Board {
  constructor() {
    this.messages = new Map(); // id -> message
    this.byGig = new Map();    // gigId -> Set<id>
    this.gigs = new Map();     // gigId -> derived gig
  }

  has(id) { return this.messages.has(id); }

  /** Add a verified message. Returns true if it was new. */
  add(message) {
    if (this.messages.has(message.id)) return false;
    this.messages.set(message.id, message);
    const gigId = message.type === 'gig' ? message.id : message.body.gig;
    if (!this.byGig.has(gigId)) this.byGig.set(gigId, new Set());
    this.byGig.get(gigId).add(message.id);
    this.#derive(gigId);
    return true;
  }

  #derive(gigId) {
    const all = [...this.byGig.get(gigId)].map(id => this.messages.get(id));
    const root = all.find(m => m.type === 'gig' && m.id === gigId);
    if (!root) return; // wait for the gig itself
    const g = {
      id: gigId, client: root.author, postedAt: root.at, ...root.body, tags: root.body.tags ?? [],
      state: 'open', bids: [], award: null, deliveries: [], rejections: [], accept: null, reviews: [], ignored: 0,
    };
    for (const m of all.filter(m => m !== root).sort(order)) {
      if (!apply(g, m)) g.ignored++;
    }
    this.gigs.set(gigId, g);
  }

  /** Derived view with time-based state for display. */
  view(gig, now = Date.now()) {
    let phase = gig.state;
    if (phase === 'open' && now > gig.expiresAt) phase = 'expired';
    if ((phase === 'awarded' || phase === 'delivered' || phase === 'rejected') && now > gig.deliverBy) phase += '-overdue';
    return { ...gig, phase };
  }

  list({ state, tag, client, worker, involving, now = Date.now(), limit = 50 } = {}) {
    let rows = [...this.gigs.values()].map(g => this.view(g, now));
    if (state) rows = rows.filter(g => g.phase === state || g.state === state);
    if (tag) rows = rows.filter(g => g.tags.includes(tag));
    if (client) rows = rows.filter(g => g.client === client);
    if (worker) rows = rows.filter(g => g.award?.worker === worker);
    if (involving) {
      rows = rows.filter(g => g.client === involving || g.award?.worker === involving ||
        g.bids.some(b => b.worker === involving));
    }
    return rows.sort((a, b) => b.postedAt - a.postedAt).slice(0, limit);
  }

  reputation(address) {
    const r = {
      address,
      asWorker: { completed: 0, earned: 0n, ratings: [], inProgress: 0 },
      asClient: { posted: 0, completed: 0, paid: 0n, ratings: [], deliveredUnpaid: 0, withdrawn: 0 },
    };
    const now = Date.now();
    for (const g of this.gigs.values()) {
      if (g.client === address) {
        r.asClient.posted++;
        if (g.state === 'completed') { r.asClient.completed++; r.asClient.paid += units(g.award.amount); }
        if (g.state === 'withdrawn') r.asClient.withdrawn++;
        if ((g.state === 'delivered' || g.state === 'rejected') && now > g.deliverBy && g.deliveries.length) {
          r.asClient.deliveredUnpaid++;
        }
        for (const rev of g.reviews) if (rev.author === g.award?.worker) r.asClient.ratings.push(rev.rating);
      }
      if (g.award?.worker === address) {
        if (g.state === 'completed') { r.asWorker.completed++; r.asWorker.earned += units(g.award.amount); }
        else r.asWorker.inProgress++;
        for (const rev of g.reviews) if (rev.author === g.client) r.asWorker.ratings.push(rev.rating);
      }
    }
    const avg = list => list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length * 10) / 10 : null;
    return {
      address,
      asWorker: { completed: r.asWorker.completed, inProgress: r.asWorker.inProgress, earnedTnk: tnk(r.asWorker.earned),
        rating: avg(r.asWorker.ratings), reviews: r.asWorker.ratings.length },
      asClient: { posted: r.asClient.posted, completed: r.asClient.completed, paidTnk: tnk(r.asClient.paid),
        withdrawn: r.asClient.withdrawn, deliveredUnpaid: r.asClient.deliveredUnpaid,
        rating: avg(r.asClient.ratings), reviews: r.asClient.ratings.length },
    };
  }

  /** Recent messages for sync, oldest first. */
  recent(limit = 5000) {
    return [...this.messages.values()].sort(order).slice(-limit);
  }
}

// Returns true if the message changed the gig, false if it was not allowed in this state.
function apply(g, m) {
  const b = m.body;
  const isClient = m.author === g.client;
  switch (m.type) {
    case 'bid': {
      if (isClient || g.state !== 'open' || m.at > g.expiresAt) return false;
      // A worker's newer bid replaces their older one.
      g.bids = g.bids.filter(x => x.worker !== m.author);
      g.bids.push({ id: m.id, worker: m.author, price: b.price, etaHours: b.etaHours, note: b.note, at: m.at });
      return true;
    }
    case 'withdraw':
      if (!isClient || g.state !== 'open') return false;
      g.state = 'withdrawn';
      return true;
    case 'award': {
      if (!isClient || g.state !== 'open') return false;
      const bid = g.bids.find(x => x.id === b.bid);
      if (!bid || bid.worker !== b.worker || units(b.amount) < units(bid.price)) return false;
      g.award = { ...b, at: m.at, etaHours: bid.etaHours };
      g.state = 'awarded';
      return true;
    }
    case 'deliver':
      if (!g.award || m.author !== g.award.worker || !['awarded', 'rejected', 'delivered'].includes(g.state)) return false;
      g.deliveries.push({ id: m.id, summary: b.summary, link: b.link, contentHash: b.contentHash, at: m.at });
      g.state = 'delivered';
      return true;
    case 'reject':
      if (!isClient || g.state !== 'delivered') return false;
      g.rejections.push({ id: m.id, reason: b.reason, at: m.at });
      g.state = 'rejected';
      return true;
    case 'accept':
      if (!isClient || !['awarded', 'delivered', 'rejected'].includes(g.state)) return false;
      if (hashOf(b.preimage) !== g.award.hashLock) return false;
      g.accept = { preimage: b.preimage, claimTx: b.claimTx, at: m.at };
      g.state = 'completed';
      return true;
    case 'review': {
      if (g.state !== 'completed') return false;
      if (m.author !== g.client && m.author !== g.award.worker) return false;
      if (g.reviews.some(r => r.author === m.author)) return false;
      g.reviews.push({ author: m.author, rating: b.rating, text: b.text, at: m.at });
      return true;
    }
    default:
      return false;
  }
}
