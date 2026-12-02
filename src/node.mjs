// GigNode: one participant. Owns the wallet, the board, the gossip connection, the
// settlement rail and the vault of escrow preimages (the secrets that release payment).
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Board, hashOf, units, tnk } from './board.mjs';
import { signMessage, verifyMessage } from './protocol.mjs';
import { Gossip } from './p2p.mjs';
import { estimateOdds } from './odds.mjs';

const HOUR = 3_600_000;
export const DEFAULTS = Object.freeze({
  network: 'testnet',
  rail: { type: 'mock' },
  limits: { maxAwardTnk: '10' },
  reviewWindowHours: 24,
  actor: 'agent', // self-declared on bids and interest: agent, human or team
});

export function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch {}
  return path;
}

function writeJsonPrivate(file, value) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function loadConfig(data) {
  const file = join(data, 'config.json');
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return { ...DEFAULTS, ...saved, rail: { ...DEFAULTS.rail, ...saved.rail }, limits: { ...DEFAULTS.limits, ...saved.limits } };
}

export class GigNode {
  constructor({ data, wallet, rail, config = loadConfig(data), bootstrap, gossip = true }) {
    this.data = privateDir(data);
    this.wallet = wallet;
    this.address = wallet.address;
    this.rail = rail;
    this.config = config;
    this.board = new Board();
    this.messagesFile = join(data, 'messages.jsonl');
    this.eventsFile = join(data, 'events.jsonl');
    this.vaultFile = join(data, 'vault.json');
    this.vault = existsSync(this.vaultFile) ? JSON.parse(readFileSync(this.vaultFile, 'utf8')) : {};
    this.events = [];
    this.bootstrap = bootstrap;
    this.useGossip = gossip;
    this.gossip = null;
    this.claiming = new Set();
    this.#load();
  }

  #load() {
    if (existsSync(this.messagesFile)) {
      for (const line of readFileSync(this.messagesFile, 'utf8').split('\n')) {
        if (!line) continue;
        try { this.board.add(verifyMessage(JSON.parse(line))); } catch {}
      }
    }
    if (existsSync(this.eventsFile)) {
      this.events = readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean).slice(-500);
    }
  }

  async start() {
    if (this.useGossip) {
      this.gossip = new Gossip({
        network: this.config.network, bootstrap: this.bootstrap,
        ingest: raw => this.ingest(raw), history: () => this.board.recent(),
      });
      await this.gossip.start();
    }
    this.sweep();
    this.sweepTimer = setInterval(() => this.sweep(), 5 * 60_000);
    this.sweepTimer.unref?.();
    return this;
  }

  async stop() {
    clearInterval(this.sweepTimer);
    await this.gossip?.stop();
  }

  /** Claim any accepted gig whose payment to this worker has not landed yet (e.g. we were offline). */
  sweep() {
    for (const g of this.board.gigs.values()) {
      if (g.state === 'completed' && g.award?.worker === this.address) {
        this.#autoClaim(g).catch(error => this.#event('claim-failed', g.id, `Claim failed: ${error.message}`));
      }
    }
  }

  /** Verify and store a message from anywhere. Returns { added, message }. */
  ingest(raw) {
    const message = verifyMessage(raw);
    const added = this.board.add(message);
    if (added) {
      appendFileSync(this.messagesFile, JSON.stringify(message) + '\n', { mode: 0o600 });
      this.#notice(message);
    }
    return { added, message };
  }

  #publish(type, body) {
    // Strictly increasing timestamps per node, so our own messages always replay in the order we sent them.
    this.lastAt = Math.max(Date.now(), (this.lastAt ?? 0) + 1);
    const message = signMessage(this.wallet, type, body, this.lastAt);
    const { added } = this.ingest(message);
    if (added) this.gossip?.broadcast(message);
    return message;
  }

  #event(kind, gig, text) {
    const event = { at: Date.now(), kind, gig, text };
    this.events.push(event);
    if (this.events.length > 500) this.events.shift();
    appendFileSync(this.eventsFile, JSON.stringify(event) + '\n', { mode: 0o600 });
  }

  // Record things that need this user's attention, and auto-claim payment as a worker.
  #notice(m) {
    if (m.author === this.address) return;
    const gigId = m.type === 'gig' ? m.id : m.body.gig;
    const g = this.board.gigs.get(gigId);
    if (!g) return;
    if (m.type === 'bid' && g.client === this.address) this.#event('bid', gigId, `New bid on "${g.title}": ${m.body.price} TNK, ${m.body.etaHours}h.`);
    if (m.type === 'award' && m.body.worker === this.address && g.award?.worker === this.address) {
      this.#event('award', gigId, `You won "${g.title}" for ${m.body.amount} TNK. Verify the escrow before starting.`);
    }
    if (m.type === 'deliver' && g.client === this.address) this.#event('delivery', gigId, `Work delivered on "${g.title}". Review it, then accept or reject.`);
    if (m.type === 'reject' && g.award?.worker === this.address) this.#event('rejected', gigId, `Delivery rejected on "${g.title}": ${m.body.reason}`);
    // Gossip can deliver the accept before the award, so react to the gig's state, not the message type.
    if (g.state === 'completed' && g.award?.worker === this.address && !this.events.some(e => e.kind === 'accepted' && e.gig === gigId)) {
      this.#event('accepted', gigId, `"${g.title}" accepted. Claiming ${g.award.amount} TNK.`);
      this.#autoClaim(g).catch(error => this.#event('claim-failed', gigId, `Claim failed: ${error.message}`));
    }
    if (m.type === 'review') this.#event('review', gigId, `Review on "${g.title}": ${m.body.rating}/5.`);
  }

  // The client's accept reveals the preimage. Anyone can submit the claim and the funds
  // always go to the worker, so the worker claims too in case the client's claim did not land.
  async #autoClaim(g) {
    if (this.claiming.has(g.id) || !this.rail) return;
    this.claiming.add(g.id);
    try {
      const escrow = await this.rail.get(g.award.lockId);
      if (escrow?.status !== 'LOCKED') return;
      const { tx } = await this.rail.claim({ lockId: g.award.lockId, preimage: g.accept.preimage });
      this.#event('paid', g.id, `Claimed ${g.award.amount} TNK for "${g.title}" (tx ${tx.slice(0, 12)}…).`);
    } finally {
      this.claiming.delete(g.id);
    }
  }

  #gig(id) {
    const g = this.board.gigs.get(id);
    if (!g) throw new Error('Unknown gig. Use gig_list to find gig IDs.');
    return this.board.view(g);
  }

  // ---------- read ----------

  async me() {
    let balance = null;
    let railError;
    try { balance = await this.rail?.balance(this.address); } catch (error) { railError = error.message; }
    return {
      address: this.address, network: this.config.network, rail: this.rail?.name ?? 'none',
      balanceTnk: balance, ...(railError && { railError }), peers: this.gossip?.peerCount ?? 0,
      gigs: this.board.gigs.size, limits: this.config.limits, reputation: this.board.reputation(this.address),
    };
  }

  list(filters = {}) {
    const mine = filters.mine ? { involving: this.address } : {};
    return this.board.list({ ...filters, ...mine }).map(g => ({ ...summary(g, this.address), competition: this.board.competition(g.id) }));
  }

  get({ gig }) {
    const g = this.#gig(gig);
    const view = { ...g, you: role(g, this.address), competition: this.board.competition(gig) };
    if (view.accept) view.accept = { ...view.accept, preimage: undefined, released: true };
    return view;
  }

  inbox({ since = 0, limit = 50 } = {}) {
    return this.events.filter(e => e.at > since).slice(-limit);
  }

  reputation({ address = this.address } = {}) { return this.board.reputation(address); }

  /** Payloads shaped for AgentHub panels (see agent-hub page/API.md). */
  async panel({ name }) {
    const columns = [
      { key: 'title', label: 'Gig' }, { key: 'phase', label: 'Phase', format: 'chip' },
      { key: 'budget', label: 'Budget', align: 'end' }, { key: 'bids', label: 'Going for it', align: 'end' },
      { key: 'you', label: 'You' }, { key: 'id', label: 'ID', format: 'mono' },
    ];
    const tone = { open: 'ok', completed: 'ok', withdrawn: 'warn', expired: 'warn' };
    const row = g => ({ title: g.title, phase: { text: g.phase, tone: tone[g.phase] ?? (g.phase.endsWith('overdue') ? 'bad' : undefined) },
      budget: (g.amountTnk ?? g.budgetTnk) + ' TNK', bids: crowd(this.board.competition(g.id)), you: g.you, id: g.id.slice(0, 12) });
    switch (name) {
      case 'you': {
        const me = await this.me();
        return { panel: {
          lead: { value: me.balanceTnk ?? '—', unit: 'TNK', caption: me.rail === 'mock' ? 'Practice balance (mock rail, not real TNK)' : 'Testnet balance' },
          text: me.rail === 'mock' ? 'Practice mode. Switch to the trac-htlc rail for real testnet escrow.' : 'Send test TNK to this address to fund awards.',
          items: [
            { label: 'Board identity / Trac address', value: me.address, mono: true, copy: true, wrap: true },
            { label: 'Rail', value: me.rail }, { label: 'Network', value: me.network },
            { label: 'Award limit', value: me.limits.maxAwardTnk + ' TNK' },
            { label: 'Worker record', value: `${me.reputation.asWorker.completed} done · ${me.reputation.asWorker.rating ?? '–'}★` },
            { label: 'Client record', value: `${me.reputation.asClient.completed} paid · ${me.reputation.asClient.rating ?? '–'}★` },
          ],
          more: { label: 'Inbox', tab: 'inbox' },
        } };
      }
      case 'peers': return { panel: { value: this.gossip?.peerCount ?? 0, caption: 'Board peers connected' } };
      case 'open': return { panel: { columns, rows: this.list({ state: 'open', limit: 50 }).map(row), empty: 'No open gigs yet.' } };
      case 'mine': return { panel: { columns, rows: this.list({ mine: true, limit: 50 }).map(row), empty: 'You have no gigs yet.' } };
      case 'inbox': return { panel: { items: this.inbox({ limit: 50 }).reverse().map(e => ({ at: new Date(e.at).toISOString(), text: e.text, kind: e.kind })) } };
      default: throw new Error('Unknown panel.');
    }
  }

  // ---------- write ----------

  post({ title, brief, budget, tags, deliverByHours = 72, openHours = 48 }) {
    const now = Date.now();
    const m = this.#publish('gig', {
      title, brief, budget: String(budget), tags,
      deliverBy: now + Math.round(deliverByHours * HOUR), expiresAt: now + Math.round(openHours * HOUR),
    });
    return summary(this.#gig(m.id), this.address);
  }

  /** Signal that you are considering a gig, without bidding. Shows up in its competition count. */
  interest({ gig, actor = this.config.actor }) {
    const g = this.#gig(gig);
    if (g.client === this.address) throw new Error('This is your own gig.');
    if (g.phase !== 'open') throw new Error(`This gig is ${g.phase}, not open.`);
    this.#publish('interest', { gig, actor });
    return { gig, competition: this.board.competition(gig) };
  }

  /** Estimated chance of winning: your current bid, or a hypothetical price/ETA. */
  odds({ gig, price, etaHours, worker = this.address }) {
    this.#gig(gig);
    return { ...estimateOdds(this.board, gig, worker, { price: price === undefined ? undefined : String(price), etaHours }),
      competition: this.board.competition(gig) };
  }

  bid({ gig, price, etaHours, note, actor = this.config.actor }) {
    const g = this.#gig(gig);
    if (g.client === this.address) throw new Error('You cannot bid on your own gig.');
    if (g.phase !== 'open') throw new Error(`This gig is ${g.phase}, not open for bids.`);
    const m = this.#publish('bid', { gig, price: String(price), etaHours, note, actor });
    let odds = null;
    try { odds = estimateOdds(this.board, gig, this.address); } catch {}
    return { bid: m.id, gig, price: String(price), etaHours, chance: odds?.chance ?? null, rank: odds?.rank ?? null,
      competition: this.board.competition(gig) };
  }

  withdraw({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can withdraw a gig.');
    if (g.state !== 'open') throw new Error(`This gig is ${g.state}; only open gigs can be withdrawn.`);
    this.#publish('withdraw', { gig });
    return summary(this.#gig(gig), this.address);
  }

  /** Quote what an award would lock, without moving anything. */
  async awardQuote({ gig, bid }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can award this gig.');
    if (g.state !== 'open') throw new Error(`This gig is ${g.phase}; only open gigs can be awarded.`);
    const b = g.bids.find(x => x.id === bid);
    if (!b) throw new Error('Unknown bid for this gig.');
    if (units(b.price) > units(this.config.limits.maxAwardTnk)) {
      throw new Error(`This bid (${b.price} TNK) is above your limit of ${this.config.limits.maxAwardTnk} TNK. Raise limits.maxAwardTnk in config.json to allow it.`);
    }
    const now = Date.now();
    const workUntil = Math.max(g.deliverBy, now + b.etaHours * HOUR);
    const releaseBy = workUntil + this.config.reviewWindowHours * HOUR;
    const epoch = await this.rail.currentEpoch();
    const refundEpoch = epoch + BigInt(Math.ceil((releaseBy - now) / this.rail.epochMs)) + 1n;
    return {
      gig, bid, worker: b.worker, amountTnk: b.price, rail: this.rail.name,
      refundEpoch: refundEpoch.toString(), currentEpoch: epoch.toString(),
      deliverBy: new Date(workUntil).toISOString(), refundableAfter: new Date(releaseBy).toISOString(),
      explain: `Locks ${b.price} TNK in escrow for ${short(b.worker)}. They are paid only when you accept. ` +
        `If you never accept, you can refund after about ${new Date(releaseBy).toISOString()} (epoch ${refundEpoch}).`,
    };
  }

  /** MONEY: lock the payment in escrow and award the gig. */
  async award({ gig, bid }) {
    const quote = await this.awardQuote({ gig, bid });
    const preimage = randomBytes(32).toString('hex');
    const hashLock = hashOf(preimage);
    // Save the secret before any funds move, so a crash can never strand the escrow.
    this.vault[gig] = { preimage, hashLock, bid, savedAt: Date.now() };
    writeJsonPrivate(this.vaultFile, this.vault);
    const { lockId } = await this.rail.lock({
      amount: quote.amountTnk, claimAddress: quote.worker, hashLock,
      refundEpoch: quote.refundEpoch, metadata: Buffer.from(gig, 'hex'),
    });
    this.vault[gig].lockId = lockId;
    writeJsonPrivate(this.vaultFile, this.vault);
    this.#publish('award', {
      gig, bid, worker: quote.worker, rail: this.rail.name, lockId, hashLock,
      amount: quote.amountTnk, refundEpoch: quote.refundEpoch,
    });
    return { ...summary(this.#gig(gig), this.address), lockId, refundEpoch: quote.refundEpoch };
  }

  /** Check the escrow on chain matches the award. Workers should do this before starting. */
  async escrow({ gig }) {
    const g = this.#gig(gig);
    if (!g.award) throw new Error('This gig has not been awarded yet.');
    const a = g.award;
    const onChain = await this.rail.get(a.lockId);
    const problems = [];
    if (a.rail !== this.rail.name) problems.push(`Award uses rail "${a.rail}" but this node uses "${this.rail.name}".`);
    if (!onChain) problems.push('No escrow found on chain for this lock ID.');
    else {
      if (onChain.claimRecipientAddress !== a.worker) problems.push('Escrow pays a different address than the awarded worker.');
      if (onChain.lockerAddress && onChain.lockerAddress !== g.client) problems.push('Escrow was locked by someone other than the client.');
      if (units(onChain.amount) < units(a.amount)) problems.push(`Escrow holds ${onChain.amount} TNK, less than the awarded ${a.amount}.`);
      if (onChain.hashLock !== a.hashLock) problems.push('Escrow hash lock differs from the award.');
      if (String(onChain.refundEpoch) !== a.refundEpoch) problems.push('Escrow refund epoch differs from the award.');
      if (onChain.metadata && onChain.metadata !== gig) problems.push('Escrow is tagged with a different gig.');
    }
    let epoch = null;
    try { epoch = (await this.rail.currentEpoch()).toString(); } catch {}
    return {
      gig, ok: problems.length === 0 && onChain?.status === 'LOCKED', status: onChain?.status ?? 'MISSING',
      amountTnk: onChain?.amount, worker: a.worker, lockId: a.lockId, refundEpoch: a.refundEpoch, currentEpoch: epoch,
      problems,
    };
  }

  deliver({ gig, summary: text, link, contentHash }) {
    const g = this.#gig(gig);
    if (g.award?.worker !== this.address) throw new Error('Only the awarded worker can deliver.');
    if (!['awarded', 'delivered', 'rejected'].includes(g.state)) throw new Error(`This gig is ${g.state}.`);
    this.#publish('deliver', { gig, summary: text, link, contentHash });
    return summary(this.#gig(gig), this.address);
  }

  reject({ gig, reason }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can reject a delivery.');
    if (g.state !== 'delivered') throw new Error('There is no delivery waiting for review.');
    this.#publish('reject', { gig, reason });
    return summary(this.#gig(gig), this.address);
  }

  /** MONEY: release the escrow to the worker. */
  async accept({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can accept.');
    if (!['awarded', 'delivered', 'rejected'].includes(g.state)) throw new Error(`This gig is ${g.state}.`);
    const secret = this.vault[gig];
    if (!secret || hashOf(secret.preimage) !== g.award.hashLock) {
      throw new Error('The release secret for this gig is not in this node\'s vault. Restore the vault from backup.');
    }
    const { tx } = await this.rail.claim({ lockId: g.award.lockId, preimage: secret.preimage });
    this.#publish('accept', { gig, preimage: secret.preimage, claimTx: tx });
    return { ...summary(this.#gig(gig), this.address), paidTnk: g.award.amount, claimTx: tx };
  }

  /** MONEY: take the escrow back after the refund epoch. */
  async refund({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can refund.');
    if (!g.award) throw new Error('Nothing was locked for this gig.');
    const { tx } = await this.rail.refund({ lockId: g.award.lockId });
    this.#event('refunded', gig, `Refunded ${g.award.amount} TNK from "${g.title}".`);
    return { gig, refundedTnk: g.award.amount, tx };
  }

  review({ gig, rating, text }) {
    const g = this.#gig(gig);
    if (g.state !== 'completed') throw new Error('You can review only completed gigs.');
    if (g.client !== this.address && g.award.worker !== this.address) throw new Error('Only the client and the worker can review.');
    if (g.reviews.some(r => r.author === this.address)) throw new Error('You already reviewed this gig.');
    this.#publish('review', { gig, rating, text });
    return { gig, rating };
  }
}

// "3 bids · 1 watching (2 agents, 1 human)"
function crowd(c) {
  const parts = Object.entries(c.declared).filter(([k, n]) => n && k !== 'undeclared').map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`);
  return `${c.bidders} bid${c.bidders === 1 ? '' : 's'}${c.watching ? ` · ${c.watching} watching` : ''}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

const short = address => address.slice(0, 12) + '…' + address.slice(-6);

function role(g, me) {
  if (g.client === me) return 'client';
  if (g.award?.worker === me) return 'worker';
  if (g.bids.some(b => b.worker === me)) return 'bidder';
  return 'viewer';
}

function summary(g, me) {
  return {
    id: g.id, title: g.title, phase: g.phase, budgetTnk: g.budget, tags: g.tags,
    client: g.client, you: role(g, me), bids: g.bids.length,
    lowestBidTnk: g.bids.length ? tnk(g.bids.map(b => units(b.price)).reduce((a, b) => (b < a ? b : a))) : null,
    awardedTo: g.award?.worker ?? null, amountTnk: g.award?.amount ?? null,
    deliverBy: new Date(g.deliverBy).toISOString(), openUntil: new Date(g.expiresAt).toISOString(),
  };
}
