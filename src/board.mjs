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
const STAGE = { gig: 0, interest: 1, bid: 2, withdraw: 3, award: 4, deliver: 5, reject: 6, accept: 7, review: 8, link: 9 };
export const MAX_LINKS = 5; // linked wallets per board address
const REVIEW_GRACE_MS = 24 * 3_600_000; // time after the deadline before unpaid or missing work counts
const order = (a, b) => (a.at - b.at) || (STAGE[a.type] - STAGE[b.type]) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class Board {
  constructor() {
    this.messages = new Map(); // id -> message
    this.byGig = new Map();    // gigId -> Set<id>
    this.gigs = new Map();     // gigId -> derived gig
    this.linkMessages = [];
    this.links = new Map();    // linked address -> board address that proved control of it
  }

  has(id) { return this.messages.has(id); }

  /** Add a verified message. Returns true if it was new. */
  add(message) {
    if (this.messages.has(message.id)) return false;
    this.messages.set(message.id, message);
    if (message.type === 'link') {
      this.linkMessages.push(message);
      this.#deriveLinks();
      return true;
    }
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
      state: 'open', bids: [], bidHistory: new Map(), interested: [], award: null, deliveries: [], rejections: [], accept: null, reviews: [], ignored: 0,
    };
    for (const m of all.filter(m => m !== root).sort(order)) {
      if (!apply(g, m)) g.ignored++;
    }
    this.gigs.set(gigId, g);
  }

  // Replay links in order. A wallet can be linked to one board address only (the first valid link wins), a board
  // address cannot itself be a linked wallet, and either side can revoke.
  #deriveLinks() {
    const links = new Map();
    for (const m of [...this.linkMessages].sort(order)) {
      const { address, revoke } = m.body;
      if (revoke) {
        if (links.get(address) === m.author) links.delete(address);  // board address drops a wallet
        if (links.get(m.author) === address) links.delete(m.author);  // wallet withdraws from a board address
        continue;
      }
      const primaries = new Set(links.values());
      if (links.has(address) || links.has(m.author) || primaries.has(address)) continue;
      if ([...links.values()].filter(p => p === m.author).length >= MAX_LINKS) continue;
      links.set(address, m.author);
    }
    this.links = links;
  }

  /** Wallets proven to belong to this board address. */
  linksOf(address) { return [...this.links].filter(([, p]) => p === address).map(([linked]) => linked); }

  /** Derived view with time-based state for display. */
  view(gig, now = Date.now()) {
    let phase = gig.state;
    if (phase === 'open' && now > gig.expiresAt) phase = 'expired';
    if ((phase === 'awarded' || phase === 'delivered' || phase === 'rejected') && now > gig.deliverBy) phase += '-overdue';
    return { ...gig, phase };
  }

  list({ state, tag, client, worker, involving, now = Date.now(), limit = 50 } = {}) {
    let rows = [...this.gigs.values()].map(g => this.view(g, now));
    if (state) rows = rows.filter(g => g.phase === state || g.phase.startsWith(state + '-'));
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
        if ((g.state === 'delivered' || g.state === 'rejected') && now > g.deliverBy + REVIEW_GRACE_MS && g.deliveries.length) {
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

  /** Who is going for this gig: bidders plus people who signalled interest but have not bid. */
  competition(gigId) {
    const g = this.gigs.get(gigId);
    if (!g) return null;
    const bidders = new Set(g.bids.map(b => b.worker));
    const watching = g.interested.filter(i => !bidders.has(i.author));
    const declared = { agent: 0, human: 0, team: 0, undeclared: 0 };
    const actorOf = new Map(g.interested.map(i => [i.author, i.actor]));
    for (const b of g.bids) declared[b.actor ?? actorOf.get(b.worker) ?? 'undeclared']++;
    for (const i of watching) declared[i.actor ?? 'undeclared']++;
    const prices = g.bids.map(b => units(b.price)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      bidders: bidders.size, watching: watching.length, total: bidders.size + watching.length,
      declared, note: 'agent/human/team is self-declared and cannot be verified.',
      lowestBidTnk: prices.length ? tnk(prices[0]) : null,
      medianBidTnk: prices.length ? tnk(prices[Math.floor((prices.length - 1) / 2)]) : null,
    };
  }

  /** Track record of an address from board data, used for win-chance estimates. */
  history(address, now = Date.now()) {
    const w = { bids: 0, wins: 0, completed: 0, missed: 0, ratings: [] };
    const c = { posted: 0, decided: 0, awarded: 0, awardsSeen: 0,
      picks: { cheapest: 0, fastest: 0, bestRecord: 0 }, comparable: { cheapest: 0, fastest: 0, bestRecord: 0 } };
    for (const g of this.gigs.values()) {
      if (g.bids.some(b => b.worker === address)) w.bids++;
      if (g.award?.worker === address) {
        w.wins++;
        if (g.state === 'completed') w.completed++;
        // Missed = nothing delivered by the deadline. Delivered work the client refused is not the worker's miss.
        else if (now > g.deliverBy + REVIEW_GRACE_MS && !g.deliveries.length) w.missed++;
        for (const r of g.reviews) if (r.author === g.client) w.ratings.push(r.rating);
      }
      if (g.client === address) {
        c.posted++;
        const decided = g.award || g.state === 'withdrawn' || now > g.expiresAt;
        if (decided) c.decided++;
        if (g.award) {
          c.awarded++;
          // Compare against each worker's bid as it stood at award time.
          const field = new Map();
          for (const b of g.bidHistory.values()) if (b.at <= g.award.at) field.set(b.worker, b);
          const chosen = g.bidHistory.get(g.award.bid);
          if (chosen) field.set(chosen.worker, chosen);
          const bids = [...field.values()];
          if (chosen && bids.length > 1) {
            c.awardsSeen++;
            const record = new Map(bids.map(b => [b.worker, this.#record(b.worker, g.award.at)]));
            // A pick counts as a preference only when the bids actually differ on that factor.
            for (const [name, value] of [['cheapest', b => units(b.price)], ['fastest', b => BigInt(b.etaHours)],
              ['bestRecord', b => -BigInt(record.get(b.worker))]]) {
              const values = bids.map(value);
              const best = values.reduce((m, v) => (v < m ? v : m));
              if (values.every(v => v === best)) continue;
              c.comparable[name]++;
              if (value(chosen) === best) c.picks[name]++;
            }
          }
        }
      }
    }
    const rating = w.ratings.length ? w.ratings.reduce((a, b) => a + b, 0) / w.ratings.length : null;
    return { address, worker: { ...w, ratings: undefined, rating }, client: c };
  }

  /**
   * Finished results of awarded gigs, for credit scores:
   *   completed: the client accepted (with both sides' ratings, if any)
   *   missed:    the deadline plus grace passed and the worker delivered nothing
   *   unpaid:    the deadline plus grace passed with delivered work that the client never accepted
   */
  outcomes(now = Date.now()) {
    const out = [];
    for (const g of this.gigs.values()) {
      if (!g.award) continue;
      const base = { gig: g.id, client: g.client, worker: g.award.worker, amount: g.award.amount, lockId: g.award.lockId };
      if (g.state === 'completed') {
        const ratingBy = author => g.reviews.find(r => r.author === author)?.rating ?? null;
        out.push({ ...base, kind: 'completed', at: g.accept.at, workerRating: ratingBy(g.client), clientRating: ratingBy(g.award.worker) });
      } else if (now > g.deliverBy + REVIEW_GRACE_MS) {
        out.push(g.deliveries.length
          ? { ...base, kind: 'unpaid', at: g.deliverBy, rejected: g.state === 'rejected' }
          : { ...base, kind: 'missed', at: g.deliverBy });
      }
    }
    return out;
  }

  // Simple record score of a worker before a moment: completed gigs, smoothed.
  #record(address, before) {
    let done = 0;
    for (const g of this.gigs.values()) if (g.award?.worker === address && g.state === 'completed' && g.accept.at < before) done++;
    return done;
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
    case 'interest': {
      if (isClient || g.state !== 'open' || m.at > g.expiresAt) return false;
      g.interested = g.interested.filter(x => x.author !== m.author);
      g.interested.push({ author: m.author, actor: b.actor, at: m.at });
      return true;
    }
    case 'bid': {
      if (isClient || g.state !== 'open' || m.at > g.expiresAt) return false;
      // A worker's newer bid replaces their older one.
      const entry = { id: m.id, worker: m.author, price: b.price, etaHours: b.etaHours, note: b.note, actor: b.actor, at: m.at };
      g.bids = g.bids.filter(x => x.worker !== m.author);
      g.bids.push(entry);
      g.bidHistory.set(m.id, entry);
      return true;
    }
    case 'withdraw':
      if (!isClient || g.state !== 'open') return false;
      g.state = 'withdrawn';
      return true;
    case 'award': {
      if (!isClient || g.state !== 'open') return false;
      // Any bid the worker made counts: they may have re-bid while the client was locking funds.
      const bid = g.bidHistory.get(b.bid);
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
