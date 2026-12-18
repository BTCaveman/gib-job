// trac-kit 1.1.0 src/board.mjs sha256:9ac1722234c86d31 (shared code: edit it in trac-kit, then run its sync.mjs)
// Board state: derived deterministically by replaying every verified message of a gig.
// Messages may arrive in any order over gossip; a gig's state is recomputed whenever
// one of its messages arrives, so a bid seen before its gig simply waits.
import { createHash } from 'node:crypto';
import { decimalStringToBigInt, bigIntToDecimalString } from 'trac-msb/src/utils/amountSerialization.js';
import { FREE_RAIL, isFree } from './protocol.mjs';

export const units = value => decimalStringToBigInt(value, 18);
export const tnk = value => {
  const text = bigIntToDecimalString(value, 18);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};
export const hashOf = preimageHex => createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');

// Replay order: time, then lifecycle stage (so same-millisecond messages replay causally), then id.
const STAGE = { gig: 0, interest: 1, bid: 2, withdraw: 3, award: 4, seal: 5, deliver: 6, reject: 7, dispute: 8, answer: 9,
  ruling: 10, accept: 11, review: 12, link: 13, social: 14, tip: 15, license: 16 };
const MAX_TIPS = 50; // tip records per gig
export const MAX_LINKS = 5; // linked wallets per board address
const HOUR = 3_600_000;
export const REVIEW_GRACE_MS = 24 * HOUR; // time after the deadline before unpaid or missing work counts
export const LATE_TOLERANCE_MS = HOUR;    // a delivery this soon after the deadline still counts as on time
export const LATE_SEEN_MS = 2 * HOUR;     // a delivery first seen this long after its date, by a node online the whole time, was backdated
const OPEN_WORK = ['awarded', 'delivered', 'rejected', 'disputed'];
const order = (a, b) => (a.at - b.at) || (STAGE[a.type] - STAGE[b.type]) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const msgBytes = m => Buffer.byteLength(JSON.stringify(m));

export class Board {
  constructor() {
    this.messages = new Map(); // id -> message
    this.bytes = 0;            // total JSON bytes of stored messages, for the global storage cap
    this.byGig = new Map();    // gigId -> Set<id>
    this.gigs = new Map();     // gigId -> derived gig
    this.linkMessages = [];
    this.links = new Map();    // linked address -> board address that proved control of it
    this.socialMessages = [];
    this.socials = new Map();  // board address -> { rocket, at }: its newest social claim
    this.licenseMessages = [];
    this.licenses = new Map(); // taker -> [{ examiner, attempt, badges, passkey, at, expiresAt, id }], newest first
    this.seenAt = new Map();   // id -> when this node first received the message (when known)
    // (from, to) => true when this node was online with peers for that whole span. Set by the app; without it,
    // message dates are taken as given.
    this.witness = null;
  }

  has(id) { return this.messages.has(id); }

  /** Add a verified message. Returns true if it was new. `seenAt`: when this node first received it. */
  add(message, { seenAt } = {}) {
    if (this.messages.has(message.id)) return false;
    this.messages.set(message.id, message);
    this.bytes += msgBytes(message);
    if (Number.isFinite(seenAt)) this.seenAt.set(message.id, seenAt);
    if (message.type === 'link') {
      this.linkMessages.push(message);
      this.#deriveLinks();
      return true;
    }
    if (message.type === 'social') {
      this.socialMessages.push(message);
      const current = this.socials.get(message.author);
      if (!current || order(current.message, message) < 0) {
        this.socials.set(message.author, { rocket: message.body.rocket ?? null, at: message.at, message });
      }
      return true;
    }
    if (message.type === 'license') {
      this.licenseMessages.push(message);
      const { taker, attempt, badges, passkey, expiresAt } = message.body;
      const list = this.licenses.get(taker) ?? [];
      // One result per examiner and attempt: the first one replayed stands.
      if (!list.some(x => x.examiner === message.author && x.attempt === attempt)) {
        list.push({ examiner: message.author, attempt, badges: [...badges], passkey, at: message.at, expiresAt, id: message.id });
        list.sort((a, b) => b.at - a.at);
        this.licenses.set(taker, list);
      }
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
      state: 'open', bids: [], bidHistory: new Map(), interested: [], award: null, deliveries: [], rejections: [], accept: null, reviews: [], tips: [], ignored: 0,
      dueBy: root.body.deliverBy, seal: null, dispute: null, answer: null, ruling: null, free: isFree(root.body.budget),
    };
    // Timestamps are chosen by authors, so a client could backdate a withdraw to before their own award and erase it
    // (keeping delivered work off their record). A client who signed an award cannot withdraw. Awards that lock
    // different escrows are conflicting promises: the first one replayed stands and the gig is marked.
    const clientAwards = all.filter(m => m.type === 'award' && m.author === g.client);
    g.awardSigned = clientAwards.length > 0;
    // A free award locks nothing, so the hired bid stands in for the escrow it would have named.
    g.conflictingAwards = new Set(clientAwards.map(m => m.body.lockId ?? `${FREE_RAIL}:${m.body.bid}`)).size > 1;
    for (const m of all.filter(m => m !== root).sort(order)) {
      if (!apply(g, m, this.seenAt.get(m.id))) g.ignored++;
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

  /** The Rocket identity this address claims (its newest social message), or null. */
  rocketOf(address) { return this.socials.get(address)?.rocket ?? null; }

  /** Exam results about an address (newest first), from any examiner. Callers decide which examiners to believe. */
  licensesOf(address) { return this.licenses.get(address) ?? []; }

  /** Wallets proven to belong to this board address. */
  linksOf(address) { return [...this.links].filter(([, p]) => p === address).map(([linked]) => linked); }

  /** Derived view with time-based state for display. */
  view(gig, now = Date.now()) {
    let phase = gig.state;
    if (phase === 'open' && now > gig.expiresAt) phase = 'expired';
    if ((phase === 'awarded' || phase === 'delivered' || phase === 'rejected') && now > gig.dueBy) phase += '-overdue';
    return { ...gig, phase, deliveries: gig.deliveries.map(d => ({ ...d, late: this.deliveredAt(d) > gig.dueBy + LATE_TOLERANCE_MS })) };
  }

  /**
   * When a delivery really arrived, as far as this node can tell: its signed date, unless this node was online with
   * peers from that date until it first saw it, more than LATE_SEEN_MS later. Then it was backdated, and the
   * first-seen time counts.
   */
  deliveredAt(d) {
    if (this.witness && Number.isFinite(d.seenAt) && d.seenAt - d.at > LATE_SEEN_MS && this.witness(d.at, d.seenAt)) return d.seenAt;
    return d.at;
  }

  /** Whether the worker delivered by the agreed deadline (with a little tolerance). */
  onTime(g) {
    return g.deliveries.some(d => this.deliveredAt(d) <= g.dueBy + LATE_TOLERANCE_MS);
  }

  /** Open, unexpired gigs posted by an address (for the spam cap). */
  liveGigs(address, now = Date.now()) {
    let n = 0;
    for (const g of this.gigs.values()) if (g.client === address && g.state === 'open' && now <= g.expiresAt) n++;
    return n;
  }

  list({ state, tag, client, worker, involving, now = Date.now(), limit = 50 } = {}) {
    let rows = [...this.gigs.values()].map(g => this.view(g, now));
    if (state) rows = rows.filter(g => g.phase === state || g.phase.startsWith(state + '-'));
    if (tag) rows = rows.filter(g => g.tags.includes(tag));
    if (client) rows = rows.filter(g => g.client === client);
    if (worker) rows = rows.filter(g => g.award?.worker === worker);
    if (involving) {
      rows = rows.filter(g => g.client === involving || g.award?.worker === involving || g.award?.arbiter === involving ||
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
        if (['delivered', 'rejected', 'disputed'].includes(g.state) && now > g.dueBy + REVIEW_GRACE_MS && this.onTime(g)) {
          r.asClient.deliveredUnpaid++;
        }
        for (const rev of g.reviews) if (rev.author === g.award?.worker) r.asClient.ratings.push(rev.rating);
      }
      if (g.award?.worker === address) {
        if (g.state === 'completed') { r.asWorker.completed++; r.asWorker.earned += units(g.award.amount); }
        else if (OPEN_WORK.includes(g.state)) r.asWorker.inProgress++;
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
        else if (now > g.dueBy + REVIEW_GRACE_MS && !this.onTime(g) && g.state !== 'refused') w.missed++;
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
   *   missed:    the deadline plus grace passed and nothing was delivered on time (late work counts as missed)
   *   unpaid:    the deadline plus grace passed with work delivered on time that the client never accepted
   *   conflicting: the client signed awards that lock different escrows for the same gig (counts against the client)
   *   dispute:   an arbiter ruled; `against` is the side that lost ('client' or 'worker')
   */
  outcomes(now = Date.now()) {
    const out = [];
    for (const g of this.gigs.values()) {
      if (!g.award) continue;
      const base = { gig: g.id, client: g.client, worker: g.award.worker, amount: g.award.amount, lockId: g.award.lockId,
        ...(g.free && { free: true }) };
      if (g.conflictingAwards) out.push({ ...base, kind: 'conflicting', at: g.award.at });
      if (g.ruling) out.push({ ...base, kind: 'dispute', against: g.ruling.decision === 'worker' ? 'client' : 'worker', arbiter: g.award.arbiter, at: g.ruling.at });
      if (g.state === 'completed') {
        const ratingBy = author => g.reviews.find(r => r.author === author)?.rating ?? null;
        // seenAt: when this node first saw the completion (unknown for its own and older records). Dates are chosen by
        // authors, so a history can be backdated; age (tenure) counts from the later of the two.
        out.push({ ...base, kind: 'completed', at: g.accept.at, ...(Number.isFinite(g.accept.seenAt) && { seenAt: g.accept.seenAt }),
          workerRating: ratingBy(g.client), clientRating: ratingBy(g.award.worker) });
      } else if (g.state === 'refused') {
        // The arbiter ruled for the client: the dispute outcome above is the whole record.
      } else if (now > g.dueBy + REVIEW_GRACE_MS) {
        out.push(this.onTime(g)
          ? { ...base, kind: 'unpaid', at: g.dueBy, rejected: g.rejections.length > 0 }
          : { ...base, kind: 'missed', at: g.dueBy });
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
  /**
   * Messages to hand a peer that connects, in board order: at most `limit`, those of `keep` only. Gigs still in play
   * (open and not expired, or hired and not finished) come first, whole, so an old open gig never falls off the
   * board a newcomer sees; the rest is filled with the most recent other messages.
   */
  recent(limit = 5000, keep = () => true, now = Date.now()) {
    const all = [...this.messages.values()].filter(keep).sort(order);
    if (all.length <= limit) return all;
    const gigOf = m => (m.type === 'gig' ? m.id : m.body?.gig);
    const live = new Set();
    for (const [id, g] of this.gigs) {
      if (g.state === 'open' ? now <= g.expiresAt : !['completed', 'withdrawn', 'refused'].includes(g.state)) live.add(id);
    }
    const first = all.filter(m => live.has(gigOf(m))).slice(-limit);
    const chosen = new Set(first);
    const room = limit - first.length;
    if (room > 0) for (const m of all.filter(m => !chosen.has(m)).slice(-room)) chosen.add(m);
    return all.filter(m => chosen.has(m));
  }
}

// ---------- limits for messages from the network (shared by Gib Job and Agent Credit) ----------
export const LIMITS = Object.freeze({
  maxFutureMs: 10 * 60_000,         // messages dated further ahead are refused
  maxMessages: 200_000,             // total stored messages across all gigs (a hard ceiling over the per-gig/author caps)
  maxBytes: 128 * 1024 * 1024,      // total stored message bytes
  maxMessagesPerGig: 1000,
  maxLiveGigsPerAuthor: 50,         // open, unexpired gigs one address may have
  maxLinkMessagesPerAuthor: 20,
  maxSocialMessagesPerAuthor: 20,
  maxLicensesPerPair: 60,           // exam results one examiner may sign about one address
  maxLicenseMessagesPerAuthor: 20_000,
  maxOrphans: 2000,                 // messages waiting for a gig this node has not seen
  orphanMs: 24 * HOUR,              // orphans older than this are dropped on start
  keepUnawardedMs: 30 * 24 * HOUR,  // gigs that ended without an award are dropped this long after they closed
});

/**
 * Whether `message.author` could ever hold the role its type needs on a KNOWN gig `g`. False means the message can
 * never apply, so it must not be stored, relayed or counted against the gig's cap (the signer has no role here).
 * Roles that depend on the award (worker, arbiter) are allowed to wait while the award is unseen.
 */
export function roleAllows(g, message) {
  const isClient = message.author === g.client;
  const worker = g.award?.worker;     // undefined until the award is seen
  const arbiter = g.award?.arbiter;
  switch (message.type) {
    case 'interest':
    case 'bid':      return !isClient;                                            // a client cannot bid on their own gig
    case 'withdraw':
    case 'award':
    case 'answer':
    case 'reject':
    case 'accept':   return isClient;                                             // client only
    case 'deliver':
    case 'dispute':  return worker === undefined || message.author === worker;    // the awarded worker only, once known
    case 'seal':
    case 'ruling':   return arbiter === undefined || message.author === arbiter;  // the named arbiter only, once known
    case 'review':   return isClient || worker === undefined || message.author === worker; // either party
    case 'tip':      return isClient || message.body.to === g.client;               // between the client and their gig's people
    default:         return false;
  }
}

/** Throw if a message from the network should not be stored. Call before Board.add. */
export function admit(board, message, now = Date.now()) {
  if (message.at > now + LIMITS.maxFutureMs) throw new Error('Message is dated in the future.');
  // Global ceilings: new keys are free and the per-author/per-gig caps do not bound the total, so cap it directly.
  if (board.messages.size >= LIMITS.maxMessages) throw new Error('The board is at its message limit.');
  if (board.bytes + msgBytes(message) > LIMITS.maxBytes) throw new Error('The board is at its storage limit.');
  if (message.type === 'link') {
    if (board.linkMessages.filter(m => m.author === message.author).length >= LIMITS.maxLinkMessagesPerAuthor) throw new Error('Too many link messages from this address.');
    return;
  }
  if (message.type === 'social') {
    if (board.socialMessages.filter(m => m.author === message.author).length >= LIMITS.maxSocialMessagesPerAuthor) throw new Error('Too many social messages from this address.');
    return;
  }
  if (message.type === 'license') {
    const mine = board.licenseMessages.filter(m => m.author === message.author);
    if (mine.length >= LIMITS.maxLicenseMessagesPerAuthor) throw new Error('Too many exam results from this address.');
    if (mine.filter(m => m.body.taker === message.body.taker).length >= LIMITS.maxLicensesPerPair) throw new Error('Too many exam results for this address.');
    return;
  }
  const gigId = message.type === 'gig' ? message.id : message.body.gig;
  if ((board.byGig.get(gigId)?.size ?? 0) >= LIMITS.maxMessagesPerGig) throw new Error('Too many messages for this gig.');
  if (message.type === 'gig') {
    if (message.body.expiresAt < now - LIMITS.keepUnawardedMs) throw new Error('This gig closed long ago.');
    if (board.liveGigs(message.author, now) >= LIMITS.maxLiveGigsPerAuthor) throw new Error('Too many open gigs from this address.');
    return;
  }
  const g = board.gigs.get(gigId);
  if (g) {
    // Known gig: only store what the signer could actually be party to, so junk cannot fill the gig's cap.
    if (!roleAllows(g, message)) throw new Error('The signer has no role on this gig.');
  } else if (!board.byGig.has(gigId)) {
    let orphans = 0;
    for (const id of board.byGig.keys()) if (!board.gigs.has(id)) orphans++;
    if (orphans >= LIMITS.maxOrphans) throw new Error('Too many messages for unknown gigs.');
  }
}

/**
 * Messages worth keeping on disk: drops gigs that closed without an award more than keepUnawardedMs ago (withdrawn or
 * expired), and messages that waited more than orphanMs for a gig that never came. Awarded gigs are kept: they are
 * the record credit scores are built on.
 */
export function keepMessages(messages, now = Date.now()) {
  const board = new Board();
  for (const m of messages) board.add(m);
  const drop = new Set();
  for (const [gigId, ids] of board.byGig) {
    const g = board.gigs.get(gigId);
    if (!g) {
      for (const id of ids) if (board.messages.get(id).at < now - LIMITS.orphanMs) drop.add(id);
    } else if (!g.award && (g.state === 'withdrawn' || now > g.expiresAt) && g.expiresAt < now - LIMITS.keepUnawardedMs) {
      for (const id of ids) drop.add(id);
    }
  }
  return drop.size ? messages.filter(m => !drop.has(m.id)) : messages;
}

// Returns true if the message changed the gig, false if it was not allowed in this state.
function apply(g, m, seenAt) {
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
      if (isFree(b.price) !== g.free) return false; // a free gig takes only "0" bids, a paid gig only priced ones
      // A worker's newer bid replaces their older one.
      const entry = { id: m.id, worker: m.author, price: b.price, etaHours: b.etaHours, note: b.note, actor: b.actor, at: m.at };
      g.bids = g.bids.filter(x => x.worker !== m.author);
      g.bids.push(entry);
      g.bidHistory.set(m.id, entry);
      return true;
    }
    case 'withdraw':
      if (!isClient || g.state !== 'open' || g.awardSigned) return false;
      g.state = 'withdrawn';
      return true;
    case 'award': {
      if (!isClient || g.state !== 'open') return false;
      // Any bid the worker made counts: they may have re-bid while the client was locking funds.
      const bid = g.bidHistory.get(b.bid);
      if (!bid || bid.worker !== b.worker) return false;
      if (g.free) {
        if (b.rail !== FREE_RAIL) return false;
        g.award = { ...b, amount: '0', free: true, at: m.at, etaHours: bid.etaHours }; // amount "0": nothing is locked
      } else {
        if (b.rail === FREE_RAIL || units(b.amount) < units(bid.price)) return false;
        g.award = { ...b, at: m.at, etaHours: bid.etaHours };
      }
      // The deadline the client agreed to when hiring: the gig's own, or later if the hired bid needed longer.
      g.dueBy = Math.max(g.deliverBy, m.at + bid.etaHours * HOUR);
      g.state = 'awarded';
      return true;
    }
    case 'seal':
      // The arbiter's node says whether the sealed release secret opens and matches the escrow. First word counts.
      if (!g.award?.arbiter || m.author !== g.award.arbiter || b.lockId !== g.award.lockId || g.seal) return false;
      g.seal = { ok: b.ok, at: m.at };
      return true;
    case 'deliver':
      if (!g.award || m.author !== g.award.worker || !['awarded', 'rejected', 'delivered'].includes(g.state)) return false;
      g.deliveries.push({ id: m.id, summary: b.summary, link: b.link, contentHash: b.contentHash, at: m.at,
        ...(Number.isFinite(seenAt) && { seenAt }) });
      g.state = 'delivered';
      return true;
    case 'dispute':
      // After a rejection, or when the client stayed silent a day past the deadline.
      if (!g.award || m.author !== g.award.worker) return false;
      if (!(g.state === 'rejected' || (g.state === 'delivered' && m.at > g.dueBy + REVIEW_GRACE_MS))) return false;
      g.dispute = { statement: b.statement, link: b.link, contentHash: b.contentHash, at: m.at };
      g.state = 'disputed';
      return true;
    case 'answer':
      if (!isClient || g.state !== 'disputed') return false;
      g.answer = { statement: b.statement, at: m.at };
      return true;
    case 'ruling':
      if (!g.award?.arbiter || m.author !== g.award.arbiter || g.state !== 'disputed') return false;
      if (b.decision === 'worker') {
        if (hashOf(b.preimage) !== g.award.hashLock) return false;
        g.accept = { preimage: b.preimage, at: m.at, byRuling: true, ...(Number.isFinite(seenAt) && { seenAt }) };
        g.state = 'completed';
      } else {
        g.state = 'refused';
      }
      g.ruling = { decision: b.decision, note: b.note, at: m.at };
      return true;
    case 'reject':
      if (!isClient || g.state !== 'delivered') return false;
      g.rejections.push({ id: m.id, reason: b.reason, at: m.at });
      g.state = 'rejected';
      return true;
    case 'accept':
      if (!isClient || !OPEN_WORK.includes(g.state)) return false;
      if (g.award.free ? b.preimage !== undefined : (b.preimage === undefined || hashOf(b.preimage) !== g.award.hashLock)) return false;
      g.accept = { preimage: b.preimage, claimTx: b.claimTx, at: m.at, ...(Number.isFinite(seenAt) && { seenAt }) };
      g.state = 'completed';
      return true;
    case 'tip': {
      const parties = new Set([...g.bids.map(x => x.worker), ...g.interested.map(x => x.author),
        ...[...g.bidHistory.values()].map(x => x.worker), g.award?.worker].filter(Boolean));
      if (isClient ? !parties.has(b.to) : (b.to !== g.client || !parties.has(m.author))) return false;
      g.tips ??= [];
      if (g.tips.length >= MAX_TIPS || g.tips.some(t => t.tx === b.tx)) return false;
      g.tips.push({ id: m.id, from: m.author, to: b.to, amount: b.amount, tx: b.tx, at: m.at });
      return true;
    }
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
