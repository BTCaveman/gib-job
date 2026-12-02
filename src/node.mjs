// GigNode: one participant. Owns the wallet, the board, the gossip connection, the
// settlement rail and the vault of escrow preimages (the secrets that release payment).
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Board, hashOf, units, tnk } from './board.mjs';
import { signMessage, verifyMessage, isAddress } from './protocol.mjs';
import { Gossip } from './p2p.mjs';
import { estimateOdds } from './odds.mjs';
import { CreditModel, STANDING } from './credit.mjs';

const HOUR = 3_600_000;
const PENDING_LOCK_MS = 15 * 60_000;   // how long a sent-but-unseen lock blocks a fresh award attempt
const MAX_FUTURE_MS = 10 * 60_000;     // network messages dated further ahead are rejected
const MAX_MESSAGES_PER_GIG = 1000;     // spam cap per gig
const GIG_ID = /^[a-f0-9]{64}$/;
const SETTLEMENT_RECHECK_MS = 6 * HOUR;  // how often to re-check a payment that is not final yet
const SETTLEMENT_FINAL = new Set(['verified', 'failed']);
const CHAIN_TTL_MS = 6 * HOUR;          // how long Trac account data stays fresh
const CHAIN_ERROR_TTL_MS = 30 * 60_000; // retry a failed lookup after this
const CHAIN_TIMEOUT_MS = 10_000;
const SERVICE_TIMEOUT_MS = 5_000;          // Agent Credit answers locally; do not hang on it
const SERVICE_FRESH_MS = 10 * 60_000;      // how long a score from Agent Credit is used before falling back
export const DEFAULTS = Object.freeze({
  network: 'testnet',
  rail: { type: 'mock' },
  limits: { maxAwardTnk: '10' },
  reviewWindowHours: 24,
  actor: 'agent', // self-declared on bids and interest: agent, human or team
  // Credit scores. anchors: addresses you trust besides yourself. The minimums are off (0) by default.
  // chainRpcUrl: a Trac Network RPC (for example the local node the Trac Testnet Challenge app runs) to read
  // whitelist, validator and stake data from. Defaults to rail.rpcUrl on the trac-htlc rail.
  // provider: "auto" uses the Agent Credit app (serviceUrl, local only) when it runs, and the built-in score otherwise;
  // "builtin" never asks Agent Credit.
  credit: { anchors: [], minWorkerScore: 0, minClientScore: 0, chainRpcUrl: null, trustTracWhitelisted: true,
    provider: 'auto', serviceUrl: 'http://127.0.0.1:47320' },
  dashboard: { port: 47311 }, // owner dashboard on 127.0.0.1; "off" disables it, 0 picks a free port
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
  const credit = { ...DEFAULTS.credit, ...saved.credit };
  // The CLI stores values as strings; accept a comma-separated anchor list.
  if (typeof credit.anchors === 'string') credit.anchors = credit.anchors.split(',').map(a => a.trim()).filter(Boolean);
  return { ...DEFAULTS, ...saved, rail: { ...DEFAULTS.rail, ...saved.rail }, limits: { ...DEFAULTS.limits, ...saved.limits }, credit,
    dashboard: { ...DEFAULTS.dashboard, ...saved.dashboard } };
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
    this.settlementsFile = join(data, 'settlements.json');
    this.settlements = existsSync(this.settlementsFile) ? JSON.parse(readFileSync(this.settlementsFile, 'utf8')) : {};
    this.settlementsVersion = 0; // bumps whenever settlements or chain data change, to refresh credit scores
    this.remoteScores = new Map(); // address -> { brief, at } from Agent Credit
    this.service = { ok: null, error: null, checkedAt: null };
    this.chainFile = join(data, 'chain.json');
    this.chain = existsSync(this.chainFile) ? JSON.parse(readFileSync(this.chainFile, 'utf8')) : {};
    this.creditCache = null;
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
    const background = () => {
      this.verifySettlements().catch(() => {});
      this.refreshChain({ addresses: this.#boardAddresses(), limit: 50 }).catch(() => {});
    };
    this.verifyTimer = setInterval(background, 5 * 60_000);
    this.verifyTimer.unref?.();
    background();
    this.serviceTimer = setInterval(() => this.refreshServiceScores().catch(() => {}), 60_000);
    this.serviceTimer.unref?.();
    this.refreshServiceScores().catch(() => {});
    return this;
  }

  async stop() {
    clearInterval(this.sweepTimer);
    clearInterval(this.verifyTimer);
    clearInterval(this.serviceTimer);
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
      if (message.type === 'link') {
        if (this.board.linkMessages.filter(m => m.author === message.author).length >= 20) throw new Error('Too many link messages from this address.');
      } else {
        const gigId = message.type === 'gig' ? message.id : message.body.gig;
        if ((this.board.byGig.get(gigId)?.size ?? 0) >= MAX_MESSAGES_PER_GIG) throw new Error('Too many messages for this gig.');
      }
    }
    const added = this.board.add(message);
    if (added) {
      appendFileSync(this.messagesFile, JSON.stringify(message) + '\n', { mode: 0o600 });
      this.#notice(message);
    }
    return { added, message };
  }

  #publish(type, body) {
    // Gigs replay in timestamp order, so a message must be dated after everything it answers: our own earlier
    // messages, and every message we have seen for this gig (another node's clock may run ahead of ours).
    // Without this, an award from a client whose clock is behind replays before the bid and is dropped.
    let floor = (this.lastAt ?? 0) + 1;
    for (const id of type === 'gig' ? [] : this.board.byGig.get(body.gig) ?? []) floor = Math.max(floor, this.board.messages.get(id).at + 1);
    this.lastAt = Math.max(Date.now(), floor);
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
      credit: this.#creditBrief(this.address),
      creditService: { provider: this.#serviceUrl() ? 'agent-credit (with built-in fallback)' : 'built-in', ...this.service },
    };
  }

  list(filters = {}) {
    const mine = filters.mine ? { involving: this.address } : {};
    let rows = this.board.list({ ...filters, ...mine, limit: filters.minClientCredit ? Infinity : filters.limit })
      .map(g => ({ ...summary(g, this.address), clientCredit: this.#creditBrief(g.client), competition: this.board.competition(g.id) }));
    if (filters.minClientCredit) rows = rows.filter(g => g.clientCredit.score >= filters.minClientCredit).slice(0, filters.limit ?? 50);
    return rows;
  }

  get({ gig }) {
    const g = this.#gig(gig);
    const view = {
      ...g, you: role(g, this.address), competition: this.board.competition(gig),
      clientCredit: this.#creditBrief(g.client),
      bids: g.bids.map(b => ({ ...b, credit: this.#creditBrief(b.worker) })),
      ...(g.state === 'completed' && { payment: this.settlements[gig] ?? { status: 'unchecked' } }),
    };
    delete view.bidHistory;
    if (view.accept) view.accept = { ...view.accept, preimage: undefined, released: true };
    return view;
  }

  inbox({ since = 0, limit = 50 } = {}) {
    return this.events.filter(e => e.at > since).slice(-limit);
  }

  reputation({ address = this.address } = {}) { return this.board.reputation(address); }

  // ---------- credit ----------

  #creditModel(now) {
    const config = this.config.credit ?? DEFAULTS.credit;
    const anchors = [this.address, ...(config.anchors ?? []).filter(isAddress)];
    const minute = Math.floor((now ?? Date.now()) / 60_000);
    const key = `${this.board.messages.size}:${this.settlementsVersion}:${anchors.join(',')}:${config.trustTracWhitelisted !== false}:${minute}`;
    if (now === undefined && this.creditCache?.key === key) return this.creditCache.model;
    // Trac-whitelisted wallets (or board addresses that proved they control one) start with half trust.
    const seeds = new Map();
    if (config.trustTracWhitelisted !== false) {
      for (const [address, account] of Object.entries(this.chain)) {
        if (account.isWhitelisted) seeds.set(this.board.links.get(address) ?? address, STANDING.seedTrust);
      }
    }
    const model = new CreditModel(this.board, {
      anchors, seeds, now: now ?? Date.now(), verified: gig => this.settlements[gig]?.status === 'verified',
      standing: address => this.#standing(address),
    });
    if (now === undefined) this.creditCache = { key, model };
    return model;
  }

  // ---------- Agent Credit (separate app) ----------

  #serviceUrl() {
    const c = this.config.credit ?? DEFAULTS.credit;
    if (c.provider === 'builtin') return null;
    const url = c.serviceUrl ?? DEFAULTS.credit.serviceUrl;
    // Local only: the score service runs on this machine, and Gig Board's permissions allow only localhost.
    return typeof url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(url) ? url.replace(/\/+$/, '') : null;
  }

  async #service(path) {
    const url = this.#serviceUrl();
    if (!url) throw new Error('Agent Credit is not configured (credit.provider is builtin or serviceUrl is not local).');
    try {
      const response = await fetch(url + path, { signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS) });
      const json = await response.json();
      if (!response.ok) throw new Error(json?.error ?? `HTTP ${response.status}`);
      if (json?.source !== 'agent-credit') throw new Error('The service at credit.serviceUrl is not Agent Credit.');
      this.service = { ok: true, error: null, checkedAt: Date.now() };
      return json;
    } catch (error) {
      const message = error.name === 'TimeoutError' ? 'timed out' : error.cause?.code ?? error.message;
      this.service = { ok: false, error: message, checkedAt: Date.now() };
      throw new Error(`Agent Credit unavailable: ${message}`);
    }
  }

  static #validBrief(b) {
    return b && Number.isInteger(b.score) && b.score >= 0 && b.score <= 1000 && typeof b.tier === 'string' && typeof b.capped === 'boolean';
  }

  /** Fetch short scores from Agent Credit for the given addresses (default: everyone on the board). */
  async refreshServiceScores({ addresses = this.#boardAddresses() } = {}) {
    if (!this.#serviceUrl()) return { fetched: 0 };
    const list = [...new Set(addresses)].filter(isAddress);
    let fetched = 0;
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      const { scores } = await this.#service(`/v1/scores?addresses=${chunk.join(',')}&viewer=${this.address}`);
      for (const [address, brief] of Object.entries(scores ?? {})) {
        if (chunk.includes(address) && GigNode.#validBrief(brief)) {
          this.remoteScores.set(address, { brief: { score: brief.score, tier: brief.tier, capped: brief.capped }, at: Date.now() });
          fetched++;
        }
      }
    }
    return { fetched };
  }

  /** Credit score of an address (default: you), with the reasons. From Agent Credit when it runs, else built in. */
  async credit({ address = this.address, now } = {}) {
    if (!isAddress(address)) throw new Error('Pass a Trac address.');
    if (now !== undefined && !Number.isFinite(now)) throw new Error('now must be a time in milliseconds.');
    let fallback = null;
    if (this.#serviceUrl() && now === undefined) {
      try {
        const remote = await this.#service(`/v1/score/${address}?viewer=${this.address}`);
        if (GigNode.#validBrief(remote) && remote.address === address) {
          this.remoteScores.set(address, { brief: { score: remote.score, tier: remote.tier, capped: remote.capped }, at: Date.now() });
          return { ...remote, you: address === this.address, source: 'agent-credit' };
        }
        fallback = 'Agent Credit returned an unexpected answer.';
      } catch (error) {
        fallback = error.message;
      }
    }
    let chainError;
    try { await this.refreshChain({ addresses: [address, ...this.board.linksOf(address)] }); } catch (error) { chainError = error.message; }
    const result = this.#creditModel(now).score(address);
    return {
      ...result, you: address === this.address, linkedWallets: this.board.linksOf(address),
      ...(chainError && { chainError }), source: 'built-in', ...(fallback && { fallback }),
      note: 'Seen from your node: trust flows from you and your credit.anchors along completed, verified gigs. ' +
        'A guide for deciding, not a guarantee.',
    };
  }

  // Short score for lists and gates: Agent Credit's if fetched recently, else the built-in one. Never blocks.
  #creditBrief(address) {
    const remote = this.#serviceUrl() && this.remoteScores.get(address);
    if (remote && Date.now() - remote.at < SERVICE_FRESH_MS) return { ...remote.brief, source: 'agent-credit' };
    return { ...this.#creditModel().brief(address), source: 'built-in' };
  }

  #chainUrl() {
    const url = this.config.credit?.chainRpcUrl ?? (this.rail?.name === 'trac-htlc' ? this.rail.rpcUrl : null);
    return typeof url === 'string' && /^https?:\/\/[^\s]+$/.test(url) ? url.replace(/\/+$/, '') : null;
  }

  // Best standing across the address and the wallets it proved it controls. null when nothing is known.
  #standing(address) {
    let best = null;
    for (const candidate of [address, ...this.board.linksOf(address)]) {
      const a = this.chain[candidate];
      if (!a || a.error) continue;
      const s = { whitelisted: a.isWhitelisted, validator: a.isValidator, indexer: a.isIndexer, stakedTnk: a.stakedTnk,
        ...(candidate !== address && { via: candidate }), checkedAt: new Date(a.checkedAt).toISOString() };
      const rank = x => (x.validator ? 4 : 0) + (x.whitelisted ? 2 : 0) + Math.min(1, x.stakedTnk ?? 0);
      if (!best || rank(s) > rank(best)) best = s;
    }
    return best;
  }

  #boardAddresses() {
    const all = new Set(this.board.links.keys());
    for (const g of this.board.gigs.values()) {
      all.add(g.client);
      for (const b of g.bids) all.add(b.worker);
      if (g.award) all.add(g.award.worker);
    }
    return [...all];
  }

  /**
   * Read whitelist, validator and stake data for addresses from the Trac Network RPC (cached for 6 hours).
   * Read-only: nothing is signed or sent besides the lookups.
   */
  async refreshChain({ addresses = [], limit = 20 } = {}) {
    const url = this.#chainUrl();
    if (!url) throw new Error('No Trac RPC set for chain standing. Set credit.chainRpcUrl (for example the Trac Testnet Challenge node).');
    let fetched = 0;
    for (const address of [...new Set(addresses)].filter(isAddress)) {
      if (fetched >= limit) break;
      const known = this.chain[address];
      if (known && Date.now() - known.checkedAt < (known.error ? CHAIN_ERROR_TTL_MS : CHAIN_TTL_MS)) continue;
      fetched++;
      let entry;
      try {
        const response = await fetch(`${url}/v1/account/${address}?confirmed=true`, { signal: AbortSignal.timeout(CHAIN_TIMEOUT_MS) });
        const json = await response.json();
        if (!response.ok) throw new Error(json?.error ?? `HTTP ${response.status}`);
        if (json.address !== address || typeof json.isWhitelisted !== 'boolean' || typeof json.isValidator !== 'boolean') {
          throw new Error('Unexpected account format.');
        }
        const amount = value => (typeof value === 'string' && /^\d{1,40}$/.test(value) ? Number(tnk(BigInt(value))) : 0);
        entry = { isWhitelisted: json.isWhitelisted, isValidator: json.isValidator, isIndexer: json.isIndexer === true,
          stakedTnk: amount(json.stakedBalance), balanceTnk: amount(json.balance), checkedAt: Date.now() };
      } catch (error) {
        entry = { error: error.name === 'TimeoutError' ? 'timed out' : error.message, checkedAt: Date.now() };
      }
      this.chain[address] = entry;
      this.settlementsVersion++;
    }
    if (fetched) writeJsonPrivate(this.chainFile, this.chain);
    return { fetched };
  }

  /** Publish a proven link to another wallet you control (proof made by `gigboard link`). */
  link({ address, proof }) {
    if (!isAddress(address)) throw new Error('Pass the Trac address of the wallet to link.');
    if (this.board.links.has(address)) throw new Error(this.board.links.get(address) === this.address ? 'That wallet is already linked to you.' : 'That wallet is already linked to another board address.');
    if (this.board.linksOf(this.address).length >= 5) throw new Error('You already have the maximum of 5 linked wallets.');
    this.#publish('link', { address, proof });
    if (this.board.links.get(address) !== this.address) throw new Error('The link was not accepted.');
    return { linked: address, linkedWallets: this.board.linksOf(this.address) };
  }

  /** Remove a linked wallet. */
  unlink({ address }) {
    if (this.board.links.get(address) !== this.address) throw new Error('That wallet is not linked to you.');
    this.#publish('link', { address, revoke: true });
    return { unlinked: address, linkedWallets: this.board.linksOf(this.address) };
  }

  /**
   * Check on the rail that completed gigs were really paid: claimed by the awarded worker, for the gig, for the
   * awarded amount. Results feed the credit score. Runs in the background; safe to call any time.
   */
  async verifySettlements({ limit = 25 } = {}) {
    if (!this.rail || this.verifying) return { checked: 0 };
    this.verifying = true;
    let checked = 0;
    let changed = false;
    try {
      for (const g of this.board.gigs.values()) {
        if (checked >= limit) break;
        if (g.state !== 'completed') continue;
        const previous = this.settlements[g.id];
        if (previous && (SETTLEMENT_FINAL.has(previous.status) || Date.now() - previous.checkedAt < SETTLEMENT_RECHECK_MS)) continue;
        let record;
        if (g.award.rail !== this.rail.name) record = { status: 'other-rail', reason: `Paid on rail "${g.award.rail}"; this node uses "${this.rail.name}".` };
        else {
          checked++;
          try {
            const onChain = await this.rail.get(g.award.lockId);
            const problems = onChain ? escrowMismatches(g, onChain) : [];
            if (!onChain) record = { status: 'missing', reason: 'No escrow with this lock ID on the rail.' };
            else if (problems.length) record = { status: 'failed', reason: problems.join(' ') };
            else if (onChain.status === 'CLAIMED') record = { status: 'verified' };
            else if (onChain.status === 'REFUNDED') record = { status: 'failed', reason: 'The escrow was refunded to the client, not paid.' };
            else record = { status: 'pending', reason: `Escrow is ${onChain.status}; the claim has not landed yet.` };
          } catch (error) {
            record = { status: 'error', reason: error.message };
          }
        }
        this.settlements[g.id] = { ...record, checkedAt: Date.now() };
        this.settlementsVersion++;
        changed = true;
      }
    } finally {
      this.verifying = false;
      if (changed) writeJsonPrivate(this.settlementsFile, this.settlements);
    }
    return { checked };
  }

  /** Payloads shaped for AgentHub panels (see agent-hub page/API.md). */
  async panel({ name }) {
    const columns = [
      { key: 'title', label: 'Gig' }, { key: 'phase', label: 'Phase', format: 'chip' },
      { key: 'budget', label: 'Budget', align: 'end' }, { key: 'credit', label: 'Client credit', align: 'end' },
      { key: 'bids', label: 'Going for it', align: 'end' },
      { key: 'you', label: 'You' }, { key: 'id', label: 'ID', format: 'mono' },
    ];
    const tone = { open: 'ok', completed: 'ok', withdrawn: 'warn', expired: 'warn' };
    const row = g => ({ title: g.title, phase: { text: g.phase, tone: tone[g.phase] ?? (g.phase.endsWith('overdue') ? 'bad' : undefined) },
      budget: (g.amountTnk ?? g.budgetTnk) + ' TNK', credit: `${g.clientCredit.score} ${g.clientCredit.tier}`, bids: crowd(this.board.competition(g.id)), you: g.you, id: g.id.slice(0, 12) });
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
            { label: 'Your credit score', value: `${me.credit.score} · ${me.credit.tier}${me.credit.capped ? ' (needs trusted counterparties)' : ''}` },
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
    const clientCredit = this.#creditBrief(g.client);
    const minClient = Number(this.config.credit?.minClientScore ?? 0);
    if (minClient && clientCredit.score < minClient) {
      throw new Error(`This client's credit score is ${clientCredit.score} (${clientCredit.tier}), below your credit.minClientScore of ${minClient}. ` +
        'See gig_credit for the reasons. Only the user may lower the minimum.');
    }
    const m = this.#publish('bid', { gig, price: String(price), etaHours, note, actor });
    let odds = null;
    try { odds = estimateOdds(this.board, gig, this.address); } catch {}
    return { bid: m.id, gig, price: String(price), etaHours, chance: odds?.chance ?? null, rank: odds?.rank ?? null, clientCredit,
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
    await this.refreshServiceScores({ addresses: [b.worker] }).catch(() => {}); // freshest score before gating
    const workerCredit = this.#creditBrief(b.worker);
    const minWorker = Number(this.config.credit?.minWorkerScore ?? 0);
    if (minWorker && workerCredit.score < minWorker) {
      throw new Error(`This worker's credit score is ${workerCredit.score} (${workerCredit.tier}), below your credit.minWorkerScore of ${minWorker}. ` +
        'See gig_credit for the reasons. Only the user may lower the minimum.');
    }
    const now = Date.now();
    const workUntil = Math.max(g.deliverBy, now + b.etaHours * HOUR);
    const releaseBy = workUntil + this.config.reviewWindowHours * HOUR;
    const epoch = await this.rail.currentEpoch();
    const refundEpoch = epoch + BigInt(Math.ceil((releaseBy - now) / this.rail.epochMs)) + 1n;
    return {
      gig, bid, worker: b.worker, workerCredit, amountTnk: b.price, rail: this.rail.name,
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
      problems.push(...escrowMismatches(g, onChain));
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
    const clientCredit = this.#creditBrief(g.client);
    const clientRecord = this.#creditModel().score(g.client).counts;
    if (clientRecord.unpaid) warnings.push(`This client left delivered work unpaid on ${clientRecord.unpaid} earlier gig(s). Their credit score is ${clientCredit.score} (${clientCredit.tier}).`);
    return {
      gig, ok: problems.length === 0 && onChain?.status === 'LOCKED', status: onChain?.status ?? 'MISSING', clientCredit,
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

/** Ways an on-chain escrow fails to match the gig's award (status not included). */
function escrowMismatches(g, onChain) {
  const a = g.award;
  const problems = [];
  if (onChain.claimRecipientAddress !== a.worker) problems.push('Escrow pays a different address than the awarded worker.');
  if (onChain.lockerAddress && onChain.lockerAddress !== g.client) problems.push('Escrow was locked by someone other than the client.');
  if (units(onChain.amount) < units(a.amount)) problems.push(`Escrow holds ${onChain.amount} TNK, less than the awarded ${a.amount}.`);
  if (onChain.hashLock !== a.hashLock) problems.push('Escrow hash lock differs from the award.');
  if (String(onChain.refundEpoch) !== a.refundEpoch) problems.push('Escrow refund epoch differs from the award.');
  // Without the gig tag, one lock could be presented as payment for several gigs.
  if (onChain.metadata !== g.id) problems.push(onChain.metadata ? 'Escrow is tagged with a different gig.' : 'Escrow carries no gig tag, so it could be reused for another gig.');
  return problems;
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
