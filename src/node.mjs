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
const PENDING_LOCK_MS = 15 * 60_000;   // how long a sent-but-unseen lock blocks a fresh award attempt
const MAX_FUTURE_MS = 10 * 60_000;     // network messages dated further ahead are rejected
const MAX_MESSAGES_PER_GIG = 1000;     // spam cap per gig
const GIG_ID = /^[a-f0-9]{64}$/;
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
    this.settled = new Set(); // gigs whose escrow is no longer LOCKED: stop polling them
    this.#load();
  }

  #load() {
    if (existsSync(this.messagesFile)) {
      for (const line of readFileSync(this.messagesFile, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const message = verifyMessage(JSON.parse(line));
          this.board.add(message);
          if (message.author === this.address) this.lastAt = Math.max(this.lastAt ?? 0, message.at);
        } catch {}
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
        ingest: raw => this.ingest(raw, { remote: true }), history: () => this.board.recent(),
      });
      await this.gossip.start();
    }
    await this.recover();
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
      if (g.state === 'completed' && g.award?.worker === this.address && !this.settled.has(g.id)) {
        this.#autoClaim(g).catch(error => this.#event('claim-failed', g.id, `Claim failed: ${error.message}`));
      }
    }
  }

  /** Verify and store a message from anywhere. Returns { added, message }. */
  ingest(raw, { remote = false } = {}) {
    const message = verifyMessage(raw);
    if (remote) {
      if (message.at > Date.now() + MAX_FUTURE_MS) throw new Error('Message is dated in the future.');
      const gigId = message.type === 'gig' ? message.id : message.body.gig;
      if ((this.board.byGig.get(gigId)?.size ?? 0) >= MAX_MESSAGES_PER_GIG) throw new Error('Too many messages for this gig.');
    }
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
      if (escrow && escrow.status !== 'LOCKED') { this.settled.add(g.id); return; }
      if (!escrow) return;
      const { tx } = await this.rail.claim({ lockId: g.award.lockId, preimage: g.accept.preimage });
      this.settled.add(g.id);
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
    for (const [name, hours] of [['deliverByHours', deliverByHours], ['openHours', openHours]]) {
      if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
        throw new Error(`${name} must be a number of hours between 0 and 8760.`);
      }
    }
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
    // A lock from an earlier attempt (timeout or crash) may exist. Never lock twice for one gig.
    const pending = this.vault[gig];
    if (pending?.lockId) {
      const resumed = await this.#resumeAward(gig);
      if (resumed) return resumed;
    }
    const quote = await this.awardQuote({ gig, bid }); // also checks the gig is still open
    if (pending?.lockId) {
      if (Date.now() - (pending.preparedAt ?? 0) < PENDING_LOCK_MS) {
        throw new Error(`An escrow lock for this gig was already sent (lock ${pending.lockId.slice(0, 12)}…) and is not confirmed yet. ` +
          'Check again in a few minutes; do not award again yet.');
      }
      // The earlier lock never landed. Keep its secret anyway, then start fresh.
      (this.vault.stale ??= []).push({ gig, ...pending });
      delete this.vault[gig];
      this.#saveVault();
    }
    const preimage = randomBytes(32).toString('hex');
    const entry = {
      preimage, hashLock: hashOf(preimage), bid, worker: quote.worker, amount: quote.amountTnk,
      refundEpoch: quote.refundEpoch, rail: this.rail.name, savedAt: Date.now(),
    };
    // Save the secret, then the lock ID before broadcast, so no failure can lose track of the escrow.
    this.vault[gig] = entry;
    this.#saveVault();
    await this.rail.lock({
      amount: entry.amount, claimAddress: entry.worker, hashLock: entry.hashLock,
      refundEpoch: entry.refundEpoch, metadata: Buffer.from(gig, 'hex'),
    }, { onPrepared: lockId => { entry.lockId = lockId; entry.preparedAt = Date.now(); this.#saveVault(); } });
    this.#publishAward(gig, entry);
    return { ...summary(this.#gig(gig), this.address), lockId: entry.lockId, refundEpoch: entry.refundEpoch };
  }

  #saveVault() { writeJsonPrivate(this.vaultFile, this.vault); }

  #publishAward(gig, entry) {
    this.#publish('award', {
      gig, bid: entry.bid, worker: entry.worker, rail: entry.rail, lockId: entry.lockId, hashLock: entry.hashLock,
      amount: entry.amount, refundEpoch: entry.refundEpoch,
    });
  }

  // If the vault's lock for this gig is on chain but the award was never announced, announce it now.
  async #resumeAward(gig) {
    const entry = this.vault[gig];
    const g = this.board.gigs.get(gig);
    if (!entry?.lockId || !g || g.client !== this.address) return null;
    if (g.award) return g.award.lockId === entry.lockId ? { ...summary(this.#gig(gig), this.address), lockId: entry.lockId, resumed: true } : null;
    if (g.state !== 'open') return null;
    const escrow = await this.rail.get(entry.lockId);
    if (escrow?.status !== 'LOCKED') return null;
    this.#publishAward(gig, entry);
    this.#event('award-resumed', gig, `Announced the award for "${g.title}" after an interrupted lock (${entry.amount} TNK already locked).`);
    return { ...summary(this.#gig(gig), this.address), lockId: entry.lockId, refundEpoch: entry.refundEpoch, resumed: true };
  }

  /** On start: finish any award whose escrow locked but whose announcement was lost. */
  async recover() {
    for (const gig of Object.keys(this.vault).filter(key => GIG_ID.test(key))) {
      try { await this.#resumeAward(gig); } catch (error) { this.#event('recover-failed', gig, `Could not check a pending lock: ${error.message}`); }
    }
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
      // Without the gig tag, one lock could be presented as payment for several gigs.
      if (onChain.metadata !== gig) problems.push(onChain.metadata ? 'Escrow is tagged with a different gig.' : 'Escrow carries no gig tag, so it could be reused for another gig.');
      if (onChain.status !== 'LOCKED') problems.push(`Escrow is ${onChain.status}, not locked.`);
    }
    const warnings = [];
    let epoch = null;
    let refundableInHours = null;
    try { epoch = await this.rail.currentEpoch(); } catch (error) { warnings.push(`Could not read the current epoch: ${error.message}`); }
    if (epoch !== null) {
      if (epoch >= BigInt(a.refundEpoch)) problems.push('The refund epoch has passed: the client can take the money back at any time.');
      else {
        refundableInHours = Math.round(Number(BigInt(a.refundEpoch) - epoch) * this.rail.epochMs / HOUR * 10) / 10;
        const hoursToDeadline = (g.deliverBy - Date.now()) / HOUR;
        if (refundableInHours < Math.max(hoursToDeadline, a.etaHours ?? 0)) {
          warnings.push(`The client can refund in about ${refundableInHours}h, before the work is due. Deliver early or ask for a longer lock.`);
        }
      }
    }
    return {
      gig, ok: problems.length === 0 && onChain?.status === 'LOCKED', status: onChain?.status ?? 'MISSING',
      amountTnk: onChain?.amount, worker: a.worker, lockId: a.lockId, refundEpoch: a.refundEpoch,
      currentEpoch: epoch === null ? null : epoch.toString(), refundableInHours, problems, warnings,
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
    const escrow = await this.rail.get(g.award.lockId);
    if (!escrow) throw new Error('The escrow for this gig was not found on the rail. Check gig_escrow.');
    if (escrow.status === 'REFUNDED') throw new Error('This escrow was already refunded to you, so it cannot pay the worker.');
    let tx;
    if (escrow.status === 'LOCKED') {
      const epoch = await this.rail.currentEpoch();
      if (epoch >= BigInt(g.award.refundEpoch)) {
        throw new Error('The refund epoch has passed, so this escrow can no longer be released to the worker. ' +
          'Use gig_refund, then pay the worker separately if you still want to.');
      }
      ({ tx } = await this.rail.claim({ lockId: g.award.lockId, preimage: secret.preimage }));
    }
    // CLAIMED already (an earlier attempt paid but did not finish): just announce it.
    this.settled.add(gig);
    this.#publish('accept', { gig, preimage: secret.preimage, ...(tx && { claimTx: tx }) });
    return { ...summary(this.#gig(gig), this.address), paidTnk: g.award.amount, claimTx: tx ?? null, alreadyClaimed: !tx };
  }

  /** MONEY: take the escrow back after the refund epoch. */
  async refund({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can refund.');
    if (!g.award) throw new Error('Nothing was locked for this gig.');
    const { tx } = await this.rail.refund({ lockId: g.award.lockId });
    this.settled.add(gig);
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
