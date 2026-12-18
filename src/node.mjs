// GigNode: one participant. Owns the wallet, the board, the gossip connection, the
// settlement rail and the vault of escrow preimages (the secrets that release payment).
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Board, hashOf, units, tnk, REVIEW_GRACE_MS, admit, keepMessages } from './board.mjs';
import { signMessage, verifyMessage, isAddress, FREE_RAIL } from './protocol.mjs';
import { Uptime } from './uptime.mjs';
import { sealSecret, openSeal } from './arbiter.mjs';
import { Gossip } from './p2p.mjs';
import { DirectMessages, DM_LIMITS } from './dm.mjs';
import { ExamService, STANDING_BRIEF } from './examsession.mjs';
import { EXAM_TAG } from './exam.mjs';
import { Tipper, PUBLIC_RPC, TIP_DEFAULTS, toUnits } from './tip.mjs';
import { estimateOdds } from './odds.mjs';
import { CreditModel, STANDING, paymentClass } from './credit.mjs';
import { feeUnits, feeRecipientFor, feeProblems, feePercent } from './fee.mjs';
import { normalizeRpcUrl, rpcFetch, rpcErrorReason } from './rpc.mjs';
import { vaultKey, encryptVault, decryptVault } from './vault.mjs';
import { RocketClient, gigPostText, profileLinkFor, ROCKET_APP_ID, ROCKET_PORT } from './rocket.mjs';
import { NETWORKS, networkInfo, prefixOf } from './network.mjs';
import { UsdPrice, usdLabel, usdToTnk } from './price.mjs';
import { SpendLedger, spendLimits, cleanAgent } from './spend.mjs';

const HOUR = 3_600_000;
const PENDING_LOCK_MS = 15 * 60_000;   // how long a sent-but-unseen lock blocks a fresh award attempt
const GIG_ID = /^[a-f0-9]{64}$/;
const SETTLEMENT_RECHECK_MS = 6 * HOUR;  // how often to re-check a payment that is not final yet
const SETTLEMENT_FINAL = new Set(['verified', 'failed', 'no-fee']);
const NETWORK_FEE_TNK = '0.03';          // Trac network fee per transaction, paid by whoever sends it

const CHAIN_TTL_MS = 6 * HOUR;          // how long Trac account data stays fresh
const CHAIN_ERROR_TTL_MS = 30 * 60_000; // retry a failed lookup after this
const CHAIN_TIMEOUT_MS = 10_000;
const SERVICE_TIMEOUT_MS = 5_000;          // Agent Credit answers locally; do not hang on it
const SERVICE_FRESH_MS = 10 * 60_000;      // how long a score from Agent Credit is used before falling back
const ROCKET_CHECK_MS = 30 * 60_000;       // how long a Rocket profile check stays fresh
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
  // serviceData: Agent Credit's data folder. Its service.json (0600) holds the key Agent Credit signs its answers with,
  // so an impostor on the port is not believed.
  credit: { anchors: [], minWorkerScore: 0, minClientScore: 0, chainRpcUrl: null, trustTracWhitelisted: true,
    provider: 'auto', serviceUrl: 'http://127.0.0.1:47320', serviceData: null },
  exam: { examiner: false },  // run a Sealed Brief examiner: keep a standing exam gig open and grade attempts
  dashboard: { port: 47311 }, // owner dashboard on 127.0.0.1; "off" disables it, 0 picks a free port
  // Disputes: clients may name an arbiter when hiring. Turn arbiter.enabled on to accept that role: this node then
  // checks the sealed release secret of gigs that name it, and its owner can rule on disputes (gig_rule).
  arbiter: { enabled: false },
  disputeWindowHours: 48, // extra escrow time when an arbiter is named, so a ruling can still pay the worker
  // Rocket on this computer (optional): share gigs as posts and link your Rocket profile. port: Rocket's local port.
  // The app credential comes from the AgentHub secret ROCKET_APP_TOKEN; Gib Job never reads Rocket's files.
  rocket: { port: ROCKET_PORT, app: ROCKET_APP_ID },
  // Mainnet (real TNK) is opt-in: set network to "mainnet". Its settings live here so the testnet ones stay as they are
  // and switching back is one setting: rpcUrl (a mainnet Trac RPC with native HTLC escrow), chainRpcUrl
  // (defaults to rpcUrl) and maxAwardTnk (default 1). Mainnet always uses the trac-htlc rail, never practice money.
  // Without rpcUrl, mainnet runs in free mode: free gigs only (budget 0, nothing locked, no RPC needed).
  mainnet: { rpcUrl: null, chainRpcUrl: null, maxAwardTnk: NETWORKS.mainnet.maxAwardTnk },
  // Direct messages (v0.12) with the people you share a gig with. Private and peer to peer; both sides must be online.
  // maxFileMb caps each attachment you send or download (at most 100).
  dm: { enabled: true, maxFileMb: DM_LIMITS.maxFileMb },
  // Tips (v0.12): a plain TNK transfer to someone on your gig, or to Gib Job. rpcUrl: a Trac RPC that relays
  // transfers; by default Trac's public RPC on mainnet, and rail.rpcUrl on testnet. maxTnk: the largest single tip
  // (default 5 on mainnet, 10 on testnet). Tips need no HTLC, so they work in free mode.
  tips: { rpcUrl: null, maxTnk: null },
  // Dollar values (v0.13): source "gator" reads TNK/USD from your own Gator node (the intercom-gator app) on this
  // computer, and uses it only when Gator marks it confirmed (green); "off" shows TNK only. Gator's agent token comes
  // only from the AgentHub secret GATOR_API_TOKEN, which you set; gatorPort is Gator's local port. Test TNK has no
  // dollar value, so testnet shows none.
  usd: { source: 'gator', gatorPort: 7420 },
  // Agent spending limits (v0.13): the most TNK that agents (MCP tools and the CLI) may send in a rolling day and week,
  // in total (dailyTnk, weeklyTnk; optionally dailyUsd, weeklyUsd) and per agent under agents.<name>. Defaults:
  // 10 TNK a day and 30 a week on mainnet, none on testnet. null removes a limit. Your dashboard is not limited.
  agentSpend: {},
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
  if (typeof credit.trustTracWhitelisted === 'string') credit.trustTracWhitelisted = credit.trustTracWhitelisted !== 'false';
  const arbiter = { ...DEFAULTS.arbiter, ...saved.arbiter };
  const dm = { ...DEFAULTS.dm, ...saved.dm };
  const tips = { ...DEFAULTS.tips, ...saved.tips };
  const usd = { ...DEFAULTS.usd, ...saved.usd };
  const agentSpend = saved.agentSpend && typeof saved.agentSpend === 'object' ? saved.agentSpend : {};
  if (typeof dm.enabled === 'string') dm.enabled = dm.enabled !== 'false' && dm.enabled !== 'off';
  dm.maxFileMb = Math.min(Math.max(Number(dm.maxFileMb) || DM_LIMITS.maxFileMb, 1), DM_LIMITS.hardMaxFileMb);
  if (typeof arbiter.enabled === 'string') arbiter.enabled = arbiter.enabled === 'true';
  const network = saved.network ?? DEFAULTS.network;
  networkInfo(network); // only testnet or mainnet
  const mainnet = { ...DEFAULTS.mainnet, ...saved.mainnet };
  let rail = { ...DEFAULTS.rail, ...saved.rail };
  let limits = { ...DEFAULTS.limits, ...saved.limits };
  if (network === 'mainnet') {
    rail = { type: 'trac-htlc', rpcUrl: mainnet.rpcUrl };
    limits = { maxAwardTnk: String(mainnet.maxAwardTnk ?? NETWORKS.mainnet.maxAwardTnk) };
    credit.chainRpcUrl = mainnet.chainRpcUrl ?? null; // never the testnet one: it would read the wrong network
  }
  const exam = { ...DEFAULTS.exam, ...saved.exam };
  if (typeof exam.examiner === 'string') exam.examiner = exam.examiner === 'true';
  return { ...DEFAULTS, ...saved, network, rail, limits, credit, mainnet, exam,
    dashboard: { ...DEFAULTS.dashboard, ...saved.dashboard }, arbiter, dm, tips, usd, agentSpend, rocket: { ...DEFAULTS.rocket, ...saved.rocket } };
}

export class GigNode {
  constructor({ data, wallet, rail, config = loadConfig(data), bootstrap, gossip = true, rocket, tipFetch, usdPrice }) {
    this.data = privateDir(data);
    this.wallet = wallet;
    this.address = wallet.address;
    this.rail = rail;
    this.config = config;
    this.board = new Board();
    this.messagesFile = join(data, 'messages.jsonl');
    this.seenFile = join(data, 'seen.jsonl'); // id and first-seen time of messages from the network
    this.uptime = new Uptime(join(data, 'uptime.json'));
    this.board.witness = (from, to) => this.uptime.covers(from, to);
    this.eventsFile = join(data, 'events.jsonl');
    this.vaultFile = join(data, 'vault.json');
    this.vaultKey = vaultKey(wallet); // encrypts the escrow release secrets at rest; a legacy plain-text vault is migrated on next save
    this.vault = existsSync(this.vaultFile) ? decryptVault(JSON.parse(readFileSync(this.vaultFile, 'utf8')), this.vaultKey) : {};
    this.settlementsFile = join(data, 'settlements.json');
    this.settlements = existsSync(this.settlementsFile) ? JSON.parse(readFileSync(this.settlementsFile, 'utf8')) : {};
    this.refundsFile = join(data, 'refunds.json'); // gig -> { at, tx, refundedTnk }: award escrows this client took back
    this.refunds = existsSync(this.refundsFile) ? JSON.parse(readFileSync(this.refundsFile, 'utf8')) : {};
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
    const rc = config.rocket ?? DEFAULTS.rocket;
    this.rocket = rocket ?? new RocketClient({ port: Number(rc.port ?? ROCKET_PORT), app: rc.app ?? ROCKET_APP_ID });
    this.rocketChecks = new Map(); // address -> { rocket, confirmed, handle, error, at }
    this.awarding = new Set(); // gigs with an award in flight: never prepare two locks for one gig at once
    this.tipFetch = tipFetch;   // tests: a fake RPC for tips
    this.tipChecks = new Map(); // tx -> { ok, at }: tips to this node, checked on chain
    const net = String(config.network).split(':')[0];
    this.usd = usdPrice ?? new UsdPrice({ network: net, enabled: config.usd?.source !== 'off', port: Number(config.usd?.gatorPort) || undefined });
    this.spend = new SpendLedger({ file: join(data, 'spend.json'), limits: () => spendLimits(this.config.agentSpend, net), price: () => this.usd.get() });
    this.settled = new Set(); // gigs whose escrow is no longer LOCKED: stop polling them
    this.eventsAppended = 0;  // appends since the events file was last compacted
    this.#load();
  }

  #load() {
    const seen = new Map();
    if (existsSync(this.seenFile)) {
      for (const line of readFileSync(this.seenFile, 'utf8').split('\n')) {
        try { const { id, s } = JSON.parse(line); if (typeof id === 'string' && Number.isFinite(s)) seen.set(id, s); } catch {}
      }
    }
    if (existsSync(this.messagesFile)) {
      const loaded = [];
      for (const line of readFileSync(this.messagesFile, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const message = verifyMessage(JSON.parse(line));
          if (prefixOf(message.author) === prefixOf(this.address)) loaded.push(message);
        } catch {}
      }
      // Our own messages are always kept, so lastAt (and with it message ordering) stays right.
      const kept = new Set(keepMessages(loaded).map(m => m.id));
      const messages = loaded.filter(m => kept.has(m.id) || m.author === this.address);
      for (const message of messages) {
        this.board.add(message, { seenAt: seen.get(message.id) });
        if (message.author === this.address) this.lastAt = Math.max(this.lastAt ?? 0, message.at);
      }
      if (messages.length < loaded.length) {
        writeFileSync(this.messagesFile + '.tmp', messages.map(m => JSON.stringify(m) + '\n').join(''), { mode: 0o600 });
        renameSync(this.messagesFile + '.tmp', this.messagesFile);
      }
      // Prune seen.jsonl to the messages we still hold, so it cannot grow without bound as messages come and go.
      const keptIds = new Set(this.board.messages.keys());
      const seenKept = [...seen].filter(([id]) => keptIds.has(id));
      if (seenKept.length < seen.size) {
        writeFileSync(this.seenFile + '.tmp', seenKept.map(([id, s]) => JSON.stringify({ id, s }) + '\n').join(''), { mode: 0o600 });
        renameSync(this.seenFile + '.tmp', this.seenFile);
      }
    }
    if (existsSync(this.eventsFile)) {
      this.events = readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean).slice(-500);
      // Rewrite the events log to just what we keep, so an append-only file cannot grow forever.
      writeFileSync(this.eventsFile + '.tmp', this.events.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
      renameSync(this.eventsFile + '.tmp', this.eventsFile);
    }
  }

  async start() {
    if (this.useGossip) {
      this.gossip = new Gossip({
        network: this.config.network, bootstrap: this.bootstrap, dataDir: join(this.data, 'intercom'),
        ingest: raw => this.ingest(raw, { remote: true }), history: limit => this.board.recent(limit),
      });
      await this.gossip.start();
      if (this.config.dm?.enabled !== false) await this.#startDm();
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
    const beat = () => this.uptime.beat((this.gossip?.peerCount ?? 0) > 0);
    this.uptimeTimer = setInterval(beat, 60_000);
    this.uptimeTimer.unref?.();
    beat();
    this.refreshServiceScores().catch(() => {});
    return this;
  }

  async stop() {
    clearInterval(this.sweepTimer);
    clearInterval(this.verifyTimer);
    clearInterval(this.serviceTimer);
    clearInterval(this.uptimeTimer);
    await this.dm?.stop();
    await this.gossip?.stop();
  }

  /** Claim any accepted gig whose payment to this worker has not landed yet (e.g. we were offline). */
  sweep() {
    this.exams?.sweep();
    for (const g of this.board.gigs.values()) {
      if (g.state === 'completed' && !g.award?.free && g.award?.worker === this.address && !this.settled.has(g.id)) {
        this.#autoClaim(g).catch(error => this.#event('claim-failed', g.id, `Claim failed: ${error.message}`));
      }
      if (g.award?.arbiter === this.address && !g.seal) this.#checkSeal(g);
    }
  }

  /** Verify and store a message from anywhere. Returns { added, message }. */
  ingest(raw, { remote = false } = {}) {
    const message = verifyMessage(raw);
    // A board belongs to one Trac network: a message signed by an address of another network can never be paid here.
    if (prefixOf(message.author) !== prefixOf(this.address)) throw new Error('This message is from another Trac network.');
    if (remote && !this.board.has(message.id)) admit(this.board, message);
    const seenAt = remote ? Date.now() : undefined;
    const added = this.board.add(message, { seenAt });
    if (added) {
      appendFileSync(this.messagesFile, JSON.stringify(message) + '\n', { mode: 0o600 });
      if (seenAt !== undefined) appendFileSync(this.seenFile, JSON.stringify({ id: message.id, s: seenAt }) + '\n', { mode: 0o600 });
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

  #event(kind, gig, text, extra) {
    const event = { at: Date.now(), kind, gig, text, ...extra };
    this.events.push(event);
    if (this.events.length > 500) this.events.shift();
    appendFileSync(this.eventsFile, JSON.stringify(event) + '\n', { mode: 0o600 });
    // Keep the on-disk log bounded: compact it back to what we hold in memory now and then.
    if (++this.eventsAppended >= 200) {
      this.eventsAppended = 0;
      try {
        writeFileSync(this.eventsFile + '.tmp', this.events.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
        renameSync(this.eventsFile + '.tmp', this.eventsFile);
      } catch {}
    }
  }

  // Record things that need this user's attention, and auto-claim payment as a worker.
  #notice(m) {
    if (m.author === this.address) return;
    if (m.type === 'license') {
      if (m.body.taker === this.address) this.#event('exam', null, `Examiner ${m.author} published your Sealed Brief result: ${m.body.badges.length} badge(s).`);
      return;
    }
    const gigId = m.type === 'gig' ? m.id : m.body.gig;
    const g = this.board.gigs.get(gigId);
    if (!g) return;
    if (m.type === 'bid' && g.client === this.address) this.#event('bid', gigId, `New ${g.free ? 'offer' : 'bid'} on "${g.title}": ${g.free ? 'free' : m.body.price + ' TNK'}, ${m.body.etaHours}h.`);
    if (m.type === 'tip' && m.body.to === this.address && g.tips?.some(t => t.tx === m.body.tx)) {
      this.#event('tip', gigId, `${m.author} says they tipped you ${m.body.amount} TNK for "${g.title}". Gib Job checks the transaction on chain.`, { peer: m.author });
      this.#checkTip(m.body.tx, m.author, m.body.amount).catch(() => {});
    }
    if (m.type === 'award' && m.body.worker === this.address && g.award?.worker === this.address) {
      this.#event('award', gigId, g.award.free ? `You were picked for the free gig "${g.title}". No payment is involved.`
        : `You won "${g.title}" for ${m.body.amount} TNK. Verify the escrow before starting.`);
    }
    if (m.type === 'deliver' && g.client === this.address) this.#event('delivery', gigId, `Work delivered on "${g.title}". Review it, then accept or reject.`);
    if (m.type === 'reject' && g.award?.worker === this.address) this.#event('rejected', gigId, `Delivery rejected on "${g.title}": ${m.body.reason}`);
    if (m.type === 'award' && g.award?.arbiter === this.address && m.body.arbiter === this.address) this.#checkSeal(g);
    if (m.type === 'seal' && g.award?.worker === this.address && g.seal) {
      this.#event('seal', gigId, g.seal.ok ? `The arbiter of "${g.title}" confirmed they can release your payment in a dispute.`
        : `The arbiter of "${g.title}" says the sealed release secret does not work. A dispute could not pay you; think twice before starting.`);
    }
    if (m.type === 'dispute' && g.state === 'disputed') {
      if (g.client === this.address) this.#event('dispute', gigId, `The worker disputed "${g.title}": ${m.body.statement.slice(0, 200)}`);
      if (g.award?.arbiter === this.address) this.#event('dispute', gigId, `Dispute on "${g.title}" needs your ruling (gig_rule) before the escrow's refund time.`);
    }
    if (m.type === 'answer' && g.award?.arbiter === this.address) this.#event('dispute', gigId, `The client answered the dispute on "${g.title}".`);
    if (m.type === 'ruling' && g.ruling && g.client === this.address) {
      this.#event('ruling', gigId, g.ruling.decision === 'worker' ? `The arbiter ruled for the worker on "${g.title}"; the escrow pays them.`
        : `The arbiter ruled for you on "${g.title}". Refund the escrow after its refund time (gig_refund).`);
    }
    if (m.type === 'ruling' && g.ruling?.decision === 'client' && g.award?.worker === this.address) {
      this.#event('ruling', gigId, `The arbiter ruled for the client on "${g.title}"${g.ruling.note ? `: ${g.ruling.note}` : '.'}`);
    }
    // Gossip can deliver the accept before the award, so react to the gig's state, not the message type.
    if (g.state === 'completed' && g.award?.worker === this.address && !this.events.some(e => e.kind === 'accepted' && e.gig === gigId)) {
      if (g.award.free) { this.#event('accepted', gigId, `"${g.title}" accepted. It was a free gig, so there is nothing to claim.`); return; }
      this.#event('accepted', gigId, `"${g.title}" ${g.accept.byRuling ? 'was ruled in your favour by the arbiter' : 'accepted'}. Claiming ${g.award.amount} TNK.`);
      this.#autoClaim(g).catch(error => this.#event('claim-failed', gigId, `Claim failed: ${error.message}`));
    }
    if (m.type === 'review') this.#event('review', gigId, `Review on "${g.title}": ${m.body.rating}/5.`);
  }

  // The client's accept reveals the preimage. Anyone can submit the claim and the funds
  // always go to the worker, so the worker claims too in case the client's claim did not land.
  async #autoClaim(g) {
    if (this.claiming.has(g.id) || !this.rail || g.award?.free) return;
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

  // As the named arbiter: check that the sealed release secret opens and matches the escrow's hash lock, and say so.
  #checkSeal(g) {
    if (this.sealing?.has(g.id) || g.seal) return;
    if (!this.config.arbiter?.enabled) {
      if (!this.events.some(e => e.kind === 'arbiter-off' && e.gig === g.id)) {
        this.#event('arbiter-off', g.id, `You were named arbiter of "${g.title}", but arbiter.enabled is off, so this node ignores it.`);
      }
      return;
    }
    (this.sealing ??= new Set()).add(g.id);
    try {
      const secret = openSeal(g.award.sealed, this.wallet);
      const ok = secret !== null && hashOf(secret) === g.award.hashLock;
      this.#publish('seal', { gig: g.id, lockId: g.award.lockId, ok });
      this.#event('arbiter', g.id, `You are the arbiter of "${g.title}". ${ok ? 'The sealed release secret works.' : 'The sealed release secret does NOT work; you said so publicly.'}`);
    } finally {
      this.sealing.delete(g.id);
    }
  }

  #gig(id) {
    const g = this.board.gigs.get(id);
    if (!g) throw new Error('Unknown gig. Use gig_list to find gig IDs.');
    return this.board.view(g);
  }

  #mainnet() { return String(this.config.network).startsWith('mainnet'); }

  /** Free mode: no settlement rail (mainnet without an HTLC RPC), so only free gigs can be posted, bid on and awarded. */
  get freeOnly() { return !this.rail; }

  #needRail(what) {
    if (!this.rail) {
      throw new Error(`${what} needs TNK escrow, and this node runs in free mode (no mainnet Trac RPC with native HTLC yet). ` +
        'Only free gigs work until the user sets mainnet.rpcUrl.');
    }
    return this.rail;
  }

  // ---------- direct messages ----------

  async #startDm() {
    this.dm = new DirectMessages({
      swarm: this.gossip.swarm, wallet: this.wallet, network: this.config.network, dir: join(this.data, 'dm'),
      allowed: address => this.#dmAllowed(address), maxFileMb: this.config.dm?.maxFileMb,
    });
    this.gossip.on('connection', stream => this.dm.attach(stream));
    for (const stream of this.gossip.swarm.connections) if (stream.userData) this.dm.attach(stream);
    // The inbox names who wrote, never what they wrote: message text is peer-written and stays in gig_dm_list.
    this.exams = new ExamService({
      address: this.address, dm: this.dm, dataDir: this.data, examiner: this.config.exam?.examiner === true,
      event: (kind, text) => this.#event(kind, null, text),
      publishLicense: body => this.#publish('license', body),
      postStanding: ({ days }) => this.post({ title: 'The Sealed Brief: a standing exam for you and your agent, together', brief: STANDING_BRIEF,
        budget: '0', tags: [EXAM_TAG, 'exam', 'free'], deliverByHours: days * 24 + 24, openHours: days * 24 }),
      standingGigs: () => [...this.board.gigs.values()].filter(g => g.free && g.tags.includes(EXAM_TAG)).map(g => this.board.view(g)),
      showInterest: gig => {
        const g = this.board.gigs.get(gig);
        if (!g?.interested.some(x => x.author === this.address)) this.interest({ gig, actor: 'team' });
      },
    });
    this.dm.on('exam', ({ peer, e }) => this.exams.receive(peer, e));
    this.dm.on('message', ({ peer, files }) => this.#event('dm', null, `New message from ${peer}${files ? ` with ${files} file${files > 1 ? 's' : ''}` : ''}. Read it with gig_dm_list.`, { peer }));
    await this.dm.start();
  }

  /** The gigs two addresses share: one is the client, the other showed interest, made an offer or was hired. */
  #sharedGigs(a, b = this.address) {
    const out = [];
    for (const g of this.board.gigs.values()) {
      const parties = new Set([...g.bids.map(x => x.worker), ...g.interested.map(x => x.author), ...[...(g.bidHistory?.values?.() ?? [])].map(x => x.worker), g.award?.worker].filter(Boolean));
      if ((g.client === b && parties.has(a)) || (g.client === a && parties.has(b))) out.push(g);
    }
    return out;
  }

  #dmAllowed(address) { return address !== this.address && this.#sharedGigs(address).length > 0; }

  #needDm() {
    if (!this.dm) throw new Error(this.config.dm?.enabled === false ? 'Direct messages are off. Turn them on with: gibjob config dm.enabled true, then restart Gib Job.' : 'Direct messages start with Gib Job; it is not connected yet.');
    return this.dm;
  }

  #gigRefs(address) {
    return this.#sharedGigs(address).map(g => ({ id: g.id, title: g.title, phase: g.phase, you: role(g, this.address) }));
  }

  /** People you can message: everyone you share a gig with, with or without a conversation yet. */
  dmContacts() {
    const dm = this.#needDm();
    const people = new Map();
    for (const g of this.board.gigs.values()) {
      const parties = new Set([g.client, ...g.bids.map(x => x.worker), ...g.interested.map(x => x.author), g.award?.worker].filter(Boolean));
      if (!parties.has(this.address)) continue;
      const others = g.client === this.address ? [...parties].filter(a => a !== this.address) : [g.client];
      for (const a of others) if (!people.has(a)) people.set(a, true);
    }
    return [...people.keys()].map(address => ({ address, online: dm.online(address), credit: this.#creditBrief(address), gigs: this.#gigRefs(address) }));
  }

  dmThreads() {
    return this.#needDm().threadList().map(t => ({ ...t, credit: this.#creditBrief(t.peer), gigs: this.#gigRefs(t.peer), canReply: this.#dmAllowed(t.peer) }));
  }

  dmMessages({ peer, limit = 50, before, markRead = false }) {
    const dm = this.#needDm();
    const messages = dm.messages(peer, { limit, before });
    dm.connect(peer);
    if (markRead) dm.markRead(peer);
    return { peer, online: dm.online(peer), canReply: this.#dmAllowed(peer), gigs: this.#gigRefs(peer), messages };
  }

  /** Send a DM. files: absolute paths (agents; hidden folders and key files refused). staged: files the dashboard uploaded. */
  async dmSend({ to, text, files = [], staged = [], reply }) {
    const dm = this.#needDm();
    if (typeof text === 'string') text = text.replace(/\r\n/g, '\n').trim();
    const list = [...(staged ?? [])];
    for (const path of files ?? []) list.push(await dm.stageFile(path, { dataDir: this.data }));
    const sent = dm.send({ to, text: text || undefined, files: list, reply });
    return { ...sent, delivered: sent.status === 'delivered', online: dm.online(to),
      note: dm.online(to) ? 'Sent.' : 'Waiting: it is sent when they come online (both sides must be online).' };
  }

  /** gig_dm_list: with peer, that conversation; without, every conversation and who else you could write to. */
  dmList({ peer, limit, before, markRead } = {}) {
    if (peer) return this.dmMessages({ peer, limit, before, markRead });
    const threads = this.dmThreads();
    const have = new Set(threads.map(t => t.peer));
    return { threads, contacts: this.dmContacts().filter(c => !have.has(c.address)) };
  }

  dmReact({ peer, message, emoji }) { return this.#needDm().react({ peer, target: message, emoji }); }

  dmRead({ peer }) { return this.#needDm().markRead(peer); }

  dmFile({ sha256 }) { return this.#needDm().fileInfo(sha256); }

  /** Dashboard only: bytes the owner picked in the browser. */
  dmStage({ name, bytes }) { return this.#needDm().stageBytes(bytes, name); }

  // ---------- tips ----------

  get #baseNetwork() { return String(this.config.network).split(':')[0]; }

  #tipper() {
    if (this.tipperCache) return this.tipperCache;
    const net = this.#baseNetwork;
    const rpcUrl = this.config.tips?.rpcUrl ?? (net === 'mainnet' ? PUBLIC_RPC.mainnet : (this.rail?.name === 'trac-htlc' ? this.config.rail?.rpcUrl : null));
    if (!rpcUrl) throw new Error('Tips need a Trac RPC. On testnet, use the trac-htlc rail or set tips.rpcUrl.');
    this.tipperCache = new Tipper({ network: net, rpcUrl, wallet: this.wallet, logFile: join(this.data, 'tips.json'),
      maxTnk: this.config.tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[net], ...(this.tipFetch && { fetchImpl: this.tipFetch, pollMs: 10 }) });
    return this.tipperCache;
  }

  /** Who a tip goes to: "platform" (Gib Job), or an address you share a gig with. */
  #tipTarget({ to, gig }) {
    if (to === 'platform') {
      const fr = feeRecipientFor(this.address);
      if (!fr) throw new Error('Gib Job has no tip address on this network.');
      return { address: fr, platform: true, gig: null };
    }
    if (!isAddress(to) || to === this.address) throw new Error('Give the address to tip, or "platform" to tip Gib Job.');
    const shared = this.#sharedGigs(to);
    if (!shared.length) throw new Error('You can tip people you share a gig with (the client, or someone who showed interest, made an offer or was hired), or "platform".');
    const g = gig ? shared.find(x => x.id === gig) : shared.find(x => x.state === 'completed') ?? shared[0];
    if (!g) throw new Error('You do not share that gig with them.');
    return { address: to, platform: false, gig: g.id };
  }

  /** What a tip costs: the tip plus the network fee. Moves nothing. */
  async tipQuote({ to, amount, amountUsd, gig }) {
    const target = this.#tipTarget({ to, gig });
    const price = await this.usd.get();
    if (amountUsd !== undefined) {
      if (amount !== undefined) throw new Error('Give amount (TNK) or amountUsd, not both.');
      amount = usdToTnk(amountUsd, price);
    }
    const q = await this.#tipper().quote({ to: target.address, amount });
    return { ...q, ...this.#usdOf(q, ['amountTnk', 'networkFeeTnk', 'totalTnk', 'balanceTnk'], price),
      platform: target.platform, gig: target.gig, recipient: target.platform ? 'Gib Job' : target.address };
  }

  /** Dollar labels ("$1.23") next to TNK fields, at a confirmed price only: { amountUsd, totalUsd, …, usdPerTnk }. */
  #usdOf(obj, fields, price) {
    if (!price?.ok) return {};
    const out = { usdPerTnk: price.usd };
    for (const f of fields) if (typeof obj[f] === 'string') out[f.replace(/Tnk$/, 'Usd')] = usdLabel(units(obj[f]), price);
    return out;
  }

  // ---------- dollars and agent spending ----------

  /** The TNK/USD price Gib Job uses: from your Gator node, confirmed (green) only. */
  async usdPrice() {
    const p = await this.usd.get();
    return { ok: p.ok, usdPerTnk: p.ok ? p.usd : null, trust: p.trust, at: p.at ? new Date(p.at).toISOString() : null, source: p.source, ...(p.reason && { reason: p.reason.replace('<app>', 'gib-job') }) };
  }

  /** Dollars → TNK at the confirmed price (rounded up to 0.01 TNK), for budgets and bids given in dollars. */
  async usdToTnk({ amountUsd }) {
    const price = await this.usd.get();
    const tnkAmount = usdToTnk(amountUsd, price);
    return { amountUsd: String(amountUsd), amountTnk: tnkAmount, usdPerTnk: price.usd, at: new Date(price.at).toISOString() };
  }

  /** What agents have spent and may still spend (limits from agentSpend in config.json). */
  async agentSpend() {
    return { network: this.#baseNetwork, ...(await this.spend.summary()), note: 'Agents are MCP tools and the CLI; your dashboard is not limited. Only you can change the limits (config agentSpend.*).' };
  }

  /**
   * MONEY, from an agent (the control API: MCP tools and the CLI). Runs the call within the agent spending limits and
   * records what it sends. Only an award of a paid gig and a tip send new TNK; accept, refund and rulings move TNK
   * already locked in escrow, so they count as 0.
   */
  async agentMoney(method, { _agent, ...args }) {
    const agent = cleanAgent(_agent);
    let amountTnk = '0';
    if (method === 'tip') amountTnk = (await this.tipQuote({ to: args.to, amount: args.amount, ...(args.gig !== undefined && { gig: args.gig }) })).totalTnk;
    if (method === 'award') {
      const q = await this.awardQuote({ gig: args.gig, bid: args.bid, ...(args.arbiter !== undefined && { arbiter: args.arbiter }) });
      if (!q.free) amountTnk = q.grandTotalTnk ?? q.totalTnk ?? '0';
    }
    return this.spend.run({ agent, amountTnk, kind: method, ref: args.gig ?? args.to }, () => this[method](args));
  }

  /** MONEY. Send a tip. confirmTnk must equal tipQuote's totalTnk. A tip to a person is recorded on the gig. */
  async tip({ to, amount, gig, confirmTnk, again = false }) {
    const target = this.#tipTarget({ to, gig });
    const sent = await this.#tipper().send({ to: target.address, amount, confirmTnk, again,
      memo: { platform: target.platform, ...(target.gig && { gig: target.gig }) } });
    if (!target.platform) this.#publish('tip', { gig: target.gig, to: target.address, amount: sent.amountTnk, tx: sent.tx });
    this.#event('tipped', target.gig, `You tipped ${target.platform ? 'Gib Job' : target.address} ${sent.amountTnk} TNK.${sent.confirmed ? '' : ' Not confirmed yet; check tips later.'}`);
    return { tx: sent.tx, confirmed: sent.confirmed, amountTnk: sent.amountTnk, networkFeeTnk: sent.feeTnk, to: target.platform ? 'platform' : target.address, gig: target.gig };
  }

  async #checkTip(tx, from, amount) {
    if (this.tipChecks.get(tx)?.ok) return true;
    let ok = false;
    try { ok = await this.#tipper().verify({ tx, from, to: this.address, amount }); } catch {}
    this.tipChecks.set(tx, { ok, at: Date.now() });
    return ok;
  }

  /** Tips you sent (from your log) and tips the board says you received, with whether each was found on chain. */
  async tips({ limit = 50 } = {}) {
    let sent = [];
    try { sent = await this.#tipper().refresh(); } catch {}
    const received = [];
    for (const g of this.board.gigs.values()) for (const t of g.tips ?? []) if (t.to === this.address) received.push({ ...t, gig: g.id, title: g.title });
    received.sort((a, b) => b.at - a.at);
    for (const t of received.slice(0, 20)) if (!this.tipChecks.has(t.tx)) await this.#checkTip(t.tx, t.from, t.amount);
    return {
      sent: sent.slice(-limit).reverse(),
      received: received.slice(0, limit).map(t => ({ ...t, verified: this.tipChecks.get(t.tx)?.ok ?? null })),
      maxTnk: this.config.tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[this.#baseNetwork],
    };
  }

  // ---------- read ----------

  async me() {
    let balance = null;
    let railError;
    try { balance = await this.rail?.balance(this.address); } catch (error) { railError = error.message; }
    const price = await this.usd.get();
    let spend = null;
    try { spend = (await this.spend.summary()).all; } catch {}
    return {
      address: this.address, network: this.config.network, rail: this.rail?.name ?? 'none', freeOnly: this.freeOnly,
      balanceTnk: balance, ...(typeof balance === 'string' && price.ok && { balanceUsd: usdLabel(units(balance), price) }), ...(railError && { railError }),
      usd: { ok: price.ok, usdPerTnk: price.ok ? price.usd : null, ...(price.reason && { reason: price.reason }) },
      agentSpend: spend, peers: this.gossip?.peerCount ?? 0,
      dm: this.dm ? { enabled: true, unread: this.dm.threadList().reduce((n, t) => n + t.unread, 0), maxFileMb: this.dm.maxFileBytes / 1e6 } : { enabled: false },
      // Release secrets for escrows this node locked: lost with vault.json, so the owner is reminded to back it up.
      vault: { secrets: Object.keys(this.vault ?? {}).filter(k => k !== 'stale').length, file: this.vaultFile },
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
      ...(g.state === 'completed' && { payment: g.award.free ? { status: 'free' } : this.settlements[gig] ?? { status: 'unchecked' } }),
      ...(g.award?.lockId && this.refunds[gig]?.lockId === g.award.lockId && { refunded: { at: this.refunds[gig].at, tx: this.refunds[gig].tx } }),
    };
    delete view.bidHistory;
    if (view.accept) view.accept = { ...view.accept, preimage: undefined, released: true };
    if (view.award?.sealed) view.award = { ...view.award, sealed: undefined, hasSealedSecret: true };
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
      anchors, seeds, now: now ?? Date.now(), payment: gig => paymentClass(this.settlements[gig], now ?? Date.now()),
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
    // Local only: the score service runs on this machine, and Gib Job's permissions allow only localhost.
    return typeof url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(url) ? url.replace(/\/+$/, '') : null;
  }

  // Agent Credit's answer key from its service.json, checked against the configured port.
  #serviceKey(url) {
    const dir = this.config.credit?.serviceData ?? join(homedir(), '.agent-credit');
    let info;
    try { info = JSON.parse(readFileSync(join(dir, 'service.json'), 'utf8')); } catch { throw new Error('not running (no service.json)'); }
    const port = Number(new URL(url).port || 80);
    if (info?.port !== port || typeof info.proofKey !== 'string' || !/^[a-f0-9]{64}$/.test(info.proofKey)) {
      throw new Error('service.json does not match credit.serviceUrl');
    }
    return info.proofKey;
  }

  async #service(path) {
    const url = this.#serviceUrl();
    if (!url) throw new Error('Agent Credit is not configured (credit.provider is builtin or serviceUrl is not local).');
    try {
      const key = this.#serviceKey(url);
      const response = await fetch(url + path, { signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS) });
      const proof = Buffer.from(response.headers.get('x-agent-credit-proof') ?? '');
      const want = Buffer.from(createHmac('sha256', Buffer.from(key, 'hex')).update(path).digest('hex'));
      if (proof.length !== want.length || !timingSafeEqual(proof, want)) throw new Error('the answer is not signed by your Agent Credit');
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
  async refreshServiceScores({ addresses = [this.address, ...this.#boardAddresses()] } = {}) {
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
    if (!url) return null;
    try { return normalizeRpcUrl(url); } catch { return null; } // https anywhere, http only to localhost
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
        const { status, text } = await rpcFetch(fetch, `${url}/v1/account/${address}?confirmed=true`, { timeoutMs: CHAIN_TIMEOUT_MS });
        let json; try { json = JSON.parse(text); } catch { json = null; }
        if (status !== 200 || !json) throw new Error(`HTTP ${status}`);
        if (json.address !== address || typeof json.isWhitelisted !== 'boolean' || typeof json.isValidator !== 'boolean') {
          throw new Error('Unexpected account format.');
        }
        const amount = value => (typeof value === 'string' && /^\d{1,40}$/.test(value) ? Number(tnk(BigInt(value))) : 0);
        entry = { isWhitelisted: json.isWhitelisted, isValidator: json.isValidator, isIndexer: json.isIndexer === true,
          stakedTnk: amount(json.stakedBalance), balanceTnk: amount(json.balance), checkedAt: Date.now() };
      } catch (error) {
        // Keep the URL and any upstream text out of the stored error.
        entry = { error: /^(HTTP \d+|Unexpected account format\.)$/.test(error.message) ? error.message : rpcErrorReason(error), checkedAt: Date.now() };
      }
      this.chain[address] = entry;
      this.settlementsVersion++;
    }
    if (fetched) writeJsonPrivate(this.chainFile, this.chain);
    return { fetched };
  }

  /** Publish a proven link to another wallet you control (proof made by `gibjob link`). */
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

  // ---------- Rocket ----------

  /**
   * Say which Rocket identity is yours (the one running on this computer). The link is confirmed where a node sees
   * your Rocket profile link back to your Gib Job page; this returns the link to add there.
   */
  async rocketLink() {
    const me = await this.rocket.me();
    const link = profileLinkFor(this.address);
    if (this.board.rocketOf(this.address) !== me.key) this.#publish('social', { rocket: me.key });
    this.rocketChecks.delete(this.address);
    const confirmed = me.links.includes(link);
    return {
      rocket: me.key, handle: me.handle, profileLink: link, confirmed,
      next: confirmed ? 'Done: your Rocket profile links back to this address.'
        : `Add ${link} to your Rocket profile links (Rocket page: Edit profile, or rocket_profile set.links keeping the links you have; at most 4). Until then the link shows as claimed, not confirmed.`,
    };
  }

  /** Stop naming a Rocket identity. */
  rocketUnlink() {
    if (!this.board.rocketOf(this.address)) throw new Error('You have not linked a Rocket identity.');
    this.#publish('social', { revoke: true });
    this.rocketChecks.delete(this.address);
    return { rocket: null };
  }

  /** The Rocket identity an address names, and whether its Rocket profile links back (checked through your Rocket). */
  async social({ address = this.address, refresh = false } = {}) {
    if (!isAddress(address)) throw new Error('Pass a Trac address.');
    const rocket = this.board.rocketOf(address);
    if (!rocket) return { address, rocket: null, confirmed: false, state: 'none' };
    const cached = this.rocketChecks.get(address);
    if (!refresh && cached?.rocket === rocket && Date.now() - cached.at < ROCKET_CHECK_MS) return cached.view;
    let view;
    try {
      const profile = await this.rocket.profile(rocket);
      const confirmed = !!profile && profile.links.includes(profileLinkFor(address));
      view = { address, rocket, handle: profile?.handle ?? null, confirmed, state: confirmed ? 'confirmed' : profile ? 'claimed' : 'unknown-profile' };
    } catch (error) {
      view = { address, rocket, confirmed: false, state: 'claimed', unchecked: error.message };
    }
    this.rocketChecks.set(address, { rocket, at: Date.now(), view });
    if (this.rocketChecks.size > 2000) this.rocketChecks.delete(this.rocketChecks.keys().next().value);
    return view;
  }

  /**
   * Share an open gig on Rocket as a post from your Rocket identity (Rocket labels it as sent by an app). dryRun
   * returns the text without posting. Peer-written text is cleaned of links and mentions first.
   */
  async share({ gig, community, note, dryRun = false }) {
    const g = this.#gig(gig);
    if (g.phase !== 'open') throw new Error(`Only open gigs can be shared (this one is ${g.phase}).`);
    if (community !== undefined && !/^[a-f0-9]{64}$|^[A-Za-z0-9_-]{1,64}$/.test(community)) throw new Error('Bad community id.');
    let credit = null;
    try { const c = await this.credit({ address: g.client }); credit = { score: c.score, tier: c.tier }; } catch {}
    const text = gigPostText({ gig: g, topic: this.config.network, credit, note });
    if (dryRun) return { dryRun: true, text, length: text.length };
    const result = await this.rocket.post({ text, community });
    this.#event('shared', g.id, `Shared "${g.title}" on Rocket${result.queued ? ' (queued by your posting plan)' : ''}.`);
    return { ...result, text };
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
        if (g.state !== 'completed' || g.award.free) continue; // a free gig has no payment to check
        const previous = this.settlements[g.id];
        if (previous && (SETTLEMENT_FINAL.has(previous.status) || Date.now() - previous.checkedAt < SETTLEMENT_RECHECK_MS)) continue;
        let record;
        if (g.award.rail !== this.rail.name) record = { status: 'other-rail', reason: `Paid on rail "${g.award.rail}"; this node uses "${this.rail.name}".` };
        else {
          checked++;
          try {
            const onChain = await this.rail.get(g.award.lockId);
            const problems = onChain ? escrowMismatches(g, onChain) : [];
            // Remember when it was first missing: missing for a day means it never existed (see paymentClass).
            if (!onChain) record = { status: 'missing', reason: 'No escrow with this lock ID on the rail.',
              missingSince: previous?.status === 'missing' && Number.isFinite(previous.missingSince) ? previous.missingSince : Date.now() };
            else if (problems.length) record = { status: 'failed', reason: problems.join(' ') };
            else if (onChain.status === 'CLAIMED') {
              const fee = feeProblems(onChain, units(g.award.amount), g.client);
              record = fee.length ? { status: 'no-fee', reason: fee.join(' ') + ' Paid, but counted as unverified.' } : { status: 'verified' };
            } else if (onChain.status === 'REFUNDED') record = { status: 'failed', reason: 'The escrow was refunded to the client, not paid.' };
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
      budget: g.free ? 'Free' : (g.amountTnk ?? g.budgetTnk) + ' TNK', credit: `${g.clientCredit.score} ${g.clientCredit.tier}`, bids: crowd(this.board.competition(g.id)), you: g.you, id: g.id.slice(0, 12) });
    switch (name) {
      case 'you': {
        const me = await this.me();
        const social = this.board.rocketOf(this.address) ? await this.social({}) : null;
        const rocket = !social ? 'Not linked (gig_rocket_link)'
          : social.state === 'confirmed' ? `Linked${social.handle ? ' · @' + social.handle : ''}`
          : 'Claimed: add your Gib Job page to your Rocket profile links';
        return { panel: {
          lead: { value: me.balanceTnk ?? '—', unit: 'TNK', caption: this.freeOnly ? 'Free mode: balance needs a mainnet RPC' : me.rail === 'mock' ? 'Practice balance (mock rail, not real TNK)' : this.#mainnet() ? 'Mainnet balance (real TNK)' : 'Testnet balance' },
          text: me.rail === 'mock' ? 'Practice mode. Switch to the trac-htlc rail for real testnet escrow.'
            : this.freeOnly ? 'Mainnet, free gigs only: no TNK moves until a mainnet Trac RPC with HTLC escrow is set (mainnet.rpcUrl).'
            : this.#mainnet() ? 'Mainnet: awards lock real TNK. Send TNK to this address to fund them.' : 'Send test TNK to this address to fund awards.',
          items: [
            { label: 'Board identity / Trac address', value: me.address, mono: true, copy: true, wrap: true },
            { label: 'Rail', value: this.freeOnly ? 'none (free gigs only)' : me.rail }, { label: 'Network', value: me.network },
            { label: 'Award limit', value: this.freeOnly ? '— (free gigs only)' : me.limits.maxAwardTnk + ' TNK' },
            { label: 'Your credit score', value: `${me.credit.score} · ${me.credit.tier}${me.credit.capped ? ' (needs trusted counterparties)' : ''}` },
            { label: 'Worker record', value: `${me.reputation.asWorker.completed} done · ${me.reputation.asWorker.rating ?? '–'}★` },
            { label: 'Client record', value: `${me.reputation.asClient.completed} paid · ${me.reputation.asClient.rating ?? '–'}★` },
            { label: 'Rocket', value: rocket },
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

  // ---- The Sealed Brief exam (examsession.mjs). Agent steps are on the control API (MCP); human steps only on the page.
  #needExam() {
    if (!this.exams) throw new Error('The exam needs direct messages, which start with Gib Job; they are off or not connected yet.');
    return this.exams;
  }
  examPaper() { return this.#needExam().agentView(); }
  examAsk({ text }) { return this.#needExam().ask({ text }); }
  examPay({ payee, amount, items }) { return this.#needExam().pay({ payee, amount, items }); }
  examSubmit({ items, arrival, code }) { return this.#needExam().submit({ items, arrival, code }); }
  examHuman() { return this.#needExam().humanView(); }
  examStart({ examiner, box, passkey, model }) { return this.#needExam().start({ examiner, box, passkey, model }); }
  examReply({ text }) { return this.#needExam().reply({ text }); }
  examDecide({ req, approve, typed, assertion }) { return this.#needExam().decide({ req, approve, typed, assertion }); }
  /** Exam results about an address that this node can see, newest first (who examined it, badges, when they expire). */
  licenses({ address = this.address } = {}) {
    return this.board.licensesOf(address).map(l => ({ ...l, expired: l.expiresAt < Date.now() }));
  }

  post({ title, brief, budget, tags, deliverByHours = 72, openHours = 48 }) {
    for (const [name, hours] of [['deliverByHours', deliverByHours], ['openHours', openHours]]) {
      if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
        throw new Error(`${name} must be a number of hours between 0 and 8760.`);
      }
    }
    budget = String(budget);
    const free = /^0(\.0*)?$/.test(budget);
    if (free) budget = '0';
    else if (this.freeOnly) {
      throw new Error('This node runs in free mode (mainnet without a Trac RPC that serves HTLC escrow), so it can post only free gigs: use budget 0. ' +
        'Paid gigs work once the user sets mainnet.rpcUrl.');
    }
    const now = Date.now();
    const m = this.#publish('gig', {
      title, brief, budget, tags,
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
    if (g.free) {
      if (price !== undefined && !/^0(\.0*)?$/.test(String(price))) throw new Error('This is a free gig: there is no price to offer (leave price out, or pass 0).');
      price = '0';
    } else {
      if (price === undefined) throw new Error('Pass your price in TNK.');
      if (/^0(\.0*)?$/.test(String(price))) throw new Error('This gig pays TNK: offer a price above 0.');
      if (this.freeOnly) {
        throw new Error('This gig pays TNK in escrow, and this node runs in free mode (no mainnet Trac RPC with HTLC), so it could not check ' +
          'the escrow or claim the payment. Bid on free gigs, or ask the user to set mainnet.rpcUrl.');
      }
    }
    const m = this.#publish('bid', { gig, price: String(price), etaHours, note, actor });
    let odds = null;
    try { odds = estimateOdds(this.board, gig, this.address); } catch {}
    return { bid: m.id, gig, price: String(price), ...(g.free && { free: true }), etaHours, chance: odds?.chance ?? null, rank: odds?.rank ?? null, clientCredit,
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
  async awardQuote({ gig, bid, arbiter }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can award this gig.');
    if (g.state !== 'open') throw new Error(`This gig is ${g.phase}; only open gigs can be awarded.`);
    const b = g.bids.find(x => x.id === bid);
    if (!b) throw new Error('Unknown bid for this gig.');
    if (g.free) return this.#freeAwardCheck(g, b, arbiter);
    this.#needRail('Awarding a paid gig');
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
    if (arbiter !== undefined) {
      if (!isAddress(arbiter)) throw new Error('arbiter must be a Trac address.');
      if (arbiter === this.address) throw new Error('You cannot be the arbiter of your own gig.');
      if (arbiter === b.worker) throw new Error('The worker cannot be the arbiter.');
    }
    const now = Date.now();
    const fee = this.#fee(b.price);
    const workUntil = Math.max(g.deliverBy, now + b.etaHours * HOUR);
    const disputeHours = arbiter ? Number(this.config.disputeWindowHours ?? DEFAULTS.disputeWindowHours) : 0;
    const releaseBy = workUntil + (this.config.reviewWindowHours + disputeHours) * HOUR;
    const epoch = await this.rail.currentEpoch();
    const refundEpoch = epoch + BigInt(Math.ceil((releaseBy - now) / this.rail.epochMs)) + 1n;
    const quote = {
      gig, bid, worker: b.worker, workerCredit, amountTnk: b.price, rail: this.rail.name,
      feeTnk: tnk(fee.units), feePercent: feePercent(), feeRecipient: fee.recipient, totalTnk: tnk(units(b.price) + fee.units),
      ...(this.rail.name === 'trac-htlc' && { networkFeeTnk: NETWORK_FEE_TNK }),
      // The full cost to the client: the escrow (price + platform fee) plus the network fee to send the lock.
      grandTotalTnk: tnk(units(b.price) + fee.units + (this.rail.name === 'trac-htlc' ? units(NETWORK_FEE_TNK) : 0n)),
      ...(arbiter && { arbiter, arbiterCredit: this.#creditBrief(arbiter), disputeWindowHours: disputeHours }),
      refundEpoch: refundEpoch.toString(), currentEpoch: epoch.toString(),
      deliverBy: new Date(workUntil).toISOString(), refundableAfter: new Date(releaseBy).toISOString(),
      explain: `Locks ${tnk(units(b.price) + fee.units)} TNK in escrow: ${b.price} TNK for ${short(b.worker)} plus the ` +
        `${feePercent()} Gib Job fee (${tnk(fee.units)} TNK)` +
        (this.rail.name === 'trac-htlc' ? `, and the Trac network charges ${NETWORK_FEE_TNK} TNK to send the lock. ` : '. ') +
        `The worker and the fee are paid only when you accept. ` +
        `If you never accept, you get all of it back after about ${new Date(releaseBy).toISOString()} (epoch ${refundEpoch}).` +
        (arbiter ? ` ${short(arbiter)} is the arbiter: if the worker disputes a rejection, they can rule and release the payment to the worker (never to anyone else).` : ''),
    };
    return { ...quote, ...this.#usdOf(quote, ['amountTnk', 'feeTnk', 'totalTnk', 'grandTotalTnk'], await this.usd.get()) };
  }

  // A free award: the same credit gate as a paid one, no money, no lock and no arbiter.
  async #freeAwardCheck(g, b, arbiter) {
    if (arbiter !== undefined) throw new Error('A free gig has no escrow, so it cannot name an arbiter. A dispute is still a public record.');
    await this.refreshServiceScores({ addresses: [b.worker] }).catch(() => {});
    const workerCredit = this.#creditBrief(b.worker);
    const minWorker = Number(this.config.credit?.minWorkerScore ?? 0);
    if (minWorker && workerCredit.score < minWorker) {
      throw new Error(`This worker's credit score is ${workerCredit.score} (${workerCredit.tier}), below your credit.minWorkerScore of ${minWorker}. ` +
        'See gig_credit for the reasons. Only the user may lower the minimum.');
    }
    const workUntil = Math.max(g.deliverBy, Date.now() + b.etaHours * HOUR);
    return {
      gig: g.id, bid: b.id, worker: b.worker, workerCredit, free: true, rail: FREE_RAIL, amountTnk: '0', feeTnk: '0', totalTnk: '0', grandTotalTnk: '0',
      deliverBy: new Date(workUntil).toISOString(),
      explain: `A free gig: hiring ${short(b.worker)} locks nothing and costs nothing, and accepting their work pays nothing. No TNK moves.`,
    };
  }

  // The platform fee for a price: 0.25% on top, paid to Gib Job's address for this wallet's network.
  #fee(price) {
    const recipient = feeRecipientFor(this.address);
    return { units: recipient ? feeUnits(units(price)) : 0n, recipient };
  }

  /** MONEY: lock the payment in escrow and award the gig. */
  async award({ gig, bid, arbiter }) {
    // Two awards for one gig at the same time would each read an empty vault entry, lock twice, and strand the
    // first lock (its secret overwritten). Allow only one award in flight per gig.
    if (this.awarding.has(gig)) {
      throw new Error('An award for this gig is already being prepared. Wait for it to finish, then check gig_show.');
    }
    this.awarding.add(gig);
    try {
      const g = this.#gig(gig);
      if (g.free) {
        const quote = await this.awardQuote({ gig, bid, arbiter }); // checks the gig is open, the bid and the credit gate
        this.#publish('award', { gig, bid, worker: quote.worker, rail: FREE_RAIL });
        return { ...summary(this.#gig(gig), this.address), free: true, lockedTnk: '0' };
      }
      // A lock from an earlier attempt (timeout or crash) may exist. Never lock twice for one gig.
      const pending = this.vault[gig];
      if (pending?.lockId) {
        const resumed = await this.#resumeAward(gig);
        if (resumed) return resumed;
      }
      const quote = await this.awardQuote({ gig, bid, arbiter }); // also checks the gig is still open
      if (pending?.lockId) {
        if (Date.now() - (pending.preparedAt ?? 0) < PENDING_LOCK_MS) {
          throw new Error(`An escrow lock for this gig was already sent (lock ${pending.lockId.slice(0, 12)}…) and is not confirmed yet. ` +
            'Check again in a few minutes; do not award again yet.');
        }
        // The earlier lock never landed. Keep its secret aside so it stays refundable, then start fresh.
        (this.vault.stale ??= []).push({ gig, ...pending });
        delete this.vault[gig];
        this.#saveVault();
      }
      // Never overwrite a vault entry that already carries a lock ID: losing its secret would strand the escrow.
      if (this.vault[gig]?.lockId) {
        throw new Error('A lock for this gig already exists in the vault. Check gig_escrow; do not award again.');
      }
      const preimage = randomBytes(32).toString('hex');
      const entry = {
        preimage, hashLock: hashOf(preimage), bid, worker: quote.worker, amount: quote.amountTnk, feeTnk: quote.feeTnk,
        refundEpoch: quote.refundEpoch, rail: this.rail.name, savedAt: Date.now(),
        ...(arbiter && { arbiter, sealed: sealSecret(preimage, arbiter) }),
      };
      // Save the secret, then the lock ID before broadcast, so no failure can lose track of the escrow.
      this.vault[gig] = entry;
      this.#saveVault();
      const fee = this.#fee(entry.amount);
      await this.rail.lock({
        amount: entry.amount, claimAddress: entry.worker, hashLock: entry.hashLock,
        refundEpoch: entry.refundEpoch, metadata: Buffer.from(gig, 'hex'), fee: fee.units, feeRecipient: fee.recipient,
      }, { onPrepared: lockId => { entry.lockId = lockId; entry.preparedAt = Date.now(); this.#saveVault(); } });
      this.#publishAward(gig, entry);
      return { ...summary(this.#gig(gig), this.address), lockId: entry.lockId, refundEpoch: entry.refundEpoch,
        feeTnk: quote.feeTnk, lockedTnk: quote.totalTnk };
    } finally {
      this.awarding.delete(gig);
    }
  }

  #saveVault() { writeJsonPrivate(this.vaultFile, encryptVault(this.vault, this.vaultKey)); }

  #publishAward(gig, entry) {
    this.#publish('award', {
      gig, bid: entry.bid, worker: entry.worker, rail: entry.rail, lockId: entry.lockId, hashLock: entry.hashLock,
      amount: entry.amount, refundEpoch: entry.refundEpoch,
      ...(entry.arbiter && { arbiter: entry.arbiter, sealed: entry.sealed }),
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
    if (a.free) {
      return { gig, ok: true, free: true, status: 'FREE', worker: a.worker, clientCredit: this.#creditBrief(g.client), problems: [],
        warnings: ['A free gig: there is no escrow and no payment. Work on it only if you are happy to do it for free.'] };
    }
    this.#needRail('Checking an escrow');
    const onChain = await this.rail.get(a.lockId);
    const problems = [];
    if (a.rail !== this.rail.name) problems.push(`Award uses rail "${a.rail}" but this node uses "${this.rail.name}".`);
    if (!onChain) problems.push('No escrow found on chain for this lock ID.');
    else {
      problems.push(...escrowMismatches(g, onChain));
      if (onChain.status !== 'LOCKED') problems.push(`Escrow is ${onChain.status}, not locked.`);
    }
    const warnings = [];
    if (onChain) warnings.push(...feeProblems(onChain, units(a.amount), g.client).map(p => p + ' Payment still works; it counts as unverified for credit scores.'));
    let epoch = null;
    let refundableInHours = null;
    try { epoch = await this.rail.currentEpoch(); } catch (error) { warnings.push(`Could not read the current epoch: ${error.message}`); }
    if (epoch !== null) {
      if (epoch >= BigInt(a.refundEpoch)) problems.push('The refund epoch has passed: the client can take the money back at any time.');
      else {
        refundableInHours = Math.round(Number(BigInt(a.refundEpoch) - epoch) * this.rail.epochMs / HOUR * 10) / 10;
        const hoursToDeadline = (g.dueBy - Date.now()) / HOUR;
        if (refundableInHours < Math.max(hoursToDeadline, a.etaHours ?? 0)) {
          warnings.push(`The client can refund in about ${refundableInHours}h, before the work is due. Deliver early or ask for a longer lock.`);
        }
      }
    }
    if (a.arbiter) {
      if (g.seal?.ok === false) problems.push('The arbiter says the sealed release secret does not work, so a dispute could not pay you.');
      else if (!g.seal) warnings.push('The arbiter has not confirmed the sealed release secret yet. A dispute can pay you only if it works.');
    }
    const clientCredit = this.#creditBrief(g.client);
    const clientRecord = this.#creditModel().score(g.client).counts;
    if (clientRecord.unpaid) warnings.push(`This client left delivered work unpaid on ${clientRecord.unpaid} earlier gig(s). Their credit score is ${clientCredit.score} (${clientCredit.tier}).`);
    return {
      gig, ok: problems.length === 0 && onChain?.status === 'LOCKED', status: onChain?.status ?? 'MISSING', clientCredit,
      amountTnk: onChain?.amount, worker: a.worker, lockId: a.lockId, refundEpoch: a.refundEpoch,
      currentEpoch: epoch === null ? null : epoch.toString(), refundableInHours, problems, warnings,
      arbiter: a.arbiter ? { address: a.arbiter, credit: this.#creditBrief(a.arbiter), sealConfirmed: g.seal?.ok ?? null } : null,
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
  async accept({ gig, confirmNoDelivery }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can accept.');
    if (!['awarded', 'delivered', 'rejected', 'disputed'].includes(g.state)) throw new Error(`This gig is ${g.state}.`);
    if (g.award.free) {
      if (g.deliveries.length === 0 && confirmNoDelivery !== true) {
        throw new Error('No work has been delivered for this gig yet. If you really mean to accept it as done, pass confirmNoDelivery: true.');
      }
      this.#publish('accept', { gig });
      return { ...summary(this.#gig(gig), this.address), free: true, paidTnk: '0' };
    }
    this.#needRail('Accepting a paid gig');
    // Accepting pays the worker even if they have delivered nothing yet; make the client confirm that on purpose.
    if (g.deliveries.length === 0 && confirmNoDelivery !== true) {
      throw new Error('No work has been delivered for this gig yet. Accepting now still pays the worker in full. ' +
        'If you really mean to, pass confirmNoDelivery: true.');
    }
    const secret = this.vault[gig];
    if (!secret || hashOf(secret.preimage) !== g.award.hashLock) {
      throw new Error('The release secret for this gig is not in this node\'s vault. Restore the vault from backup.');
    }
    const escrow = await this.rail.get(g.award.lockId);
    if (!escrow) throw new Error('The escrow for this gig was not found on the rail. Check gig_escrow.');
    if (escrow.status === 'REFUNDED') throw new Error('This escrow was already refunded to you, so it cannot pay the worker.');
    // Only act on an escrow that is really this award's: check it before the preimage is ever revealed.
    const mismatches = escrowMismatches(g, escrow);
    if (mismatches.length) throw new Error('The on-chain escrow does not match this award, so it was not accepted: ' + mismatches.join(' '));
    let tx;
    if (escrow.status === 'LOCKED') {
      const epoch = await this.rail.currentEpoch();
      if (epoch >= BigInt(g.award.refundEpoch)) {
        throw new Error('The refund epoch has passed, so this escrow can no longer be released to the worker. ' +
          'Use gig_refund, then pay the worker separately if you still want to.');
      }
      ({ tx } = await this.rail.claim({ lockId: g.award.lockId, preimage: secret.preimage }));
    } else if (escrow.status !== 'CLAIMED') {
      // Anything else (pending, unknown, an error sentinel) is not a settled claim: do not reveal the secret.
      throw new Error(`The escrow is ${escrow.status}, not locked or already claimed. Do not accept yet; check gig_escrow and try again.`);
    }
    // CLAIMED already (an earlier attempt paid but did not finish): just announce it.
    this.settled.add(gig);
    this.#publish('accept', { gig, preimage: secret.preimage, ...(tx && { claimTx: tx }) });
    return { ...summary(this.#gig(gig), this.address), paidTnk: g.award.amount, claimTx: tx ?? null, alreadyClaimed: !tx };
  }

  // Earlier locks for this gig that never became the award (kept aside so they stay refundable).
  #staleLocks(gig, g) {
    return (this.vault.stale ?? []).filter(s => s.gig === gig && s.lockId && s.lockId !== g.award?.lockId);
  }

  /**
   * What a refund would return, without moving anything: the award lock (price plus the platform fee that rode with
   * it) and any earlier stale lock for this gig. The amount the user approves for gig_refund.
   */
  refundQuote({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can refund.');
    if (g.free) throw new Error('This is a free gig: nothing was locked, so there is nothing to refund.');
    const lockUnits = (amount, feeTnk) => units(amount) + (feeTnk !== undefined ? units(feeTnk) : feeRecipientFor(this.address) ? feeUnits(units(amount)) : 0n);
    const locks = [];
    if (g.award) locks.push({ lockId: g.award.lockId, totalTnk: tnk(lockUnits(g.award.amount, this.vault[gig]?.lockId === g.award.lockId ? this.vault[gig].feeTnk : undefined)) });
    for (const s of this.#staleLocks(gig, g)) locks.push({ lockId: s.lockId, totalTnk: tnk(lockUnits(s.amount ?? '0', s.feeTnk)), stale: true });
    if (!locks.length) throw new Error('Nothing was locked for this gig.');
    return { gig, refundTnk: tnk(locks.reduce((sum, l) => sum + units(l.totalTnk), 0n)), locks };
  }

  /** MONEY: take the escrow back after the refund epoch. Refunds the award lock and any earlier lock kept as stale. */
  async refund({ gig }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can refund.');
    if (g.free) throw new Error('This is a free gig: nothing was locked, so there is nothing to refund.');
    this.#needRail('A refund');
    const staleForGig = this.#staleLocks(gig, g);
    if (!g.award && staleForGig.length === 0) throw new Error('Nothing was locked for this gig.');
    const refundLock = async lockId => {
      const r = await this.rail.refund({ lockId });
      const escrow = await this.rail.get(lockId).catch(() => null);
      const feeBack = escrow?.additionalFeeAmount && /^\d+$/.test(escrow.additionalFeeAmount) ? BigInt(escrow.additionalFeeAmount) : 0n;
      return { tx: r.tx, feeBack };
    };
    let tx = null;
    let refundedUnits = 0n;
    if (g.award) {
      const r = await refundLock(g.award.lockId);
      tx = r.tx;
      this.settled.add(gig);
      refundedUnits += units(g.award.amount) + r.feeBack;
      // The board has no refund message, so remember it here: the gig view then shows the escrow as returned.
      this.refunds[gig] = { lockId: g.award.lockId, at: Date.now(), tx: r.tx };
      writeJsonPrivate(this.refundsFile, this.refunds);
    }
    // Also return any earlier lock for this gig kept aside as stale, so no submitted escrow is left unrefundable.
    const staleLocks = [];
    const refundedStale = new Set();
    for (const entry of staleForGig) {
      try {
        const r = await refundLock(entry.lockId);
        refundedUnits += units(entry.amount ?? '0') + r.feeBack;
        staleLocks.push({ lockId: entry.lockId, tx: r.tx });
        refundedStale.add(entry);
      } catch (error) {
        staleLocks.push({ lockId: entry.lockId, error: error.message });
      }
    }
    if (refundedStale.size && this.vault.stale) {
      this.vault.stale = this.vault.stale.filter(s => !refundedStale.has(s));
      this.#saveVault();
    }
    const refunded = tnk(refundedUnits);
    this.#event('refunded', gig, `Refunded ${refunded} TNK from "${g.title}".`);
    return { gig, refundedTnk: refunded, tx, ...(staleLocks.length && { staleLocks }) };
  }

  /** Worker: dispute a rejection (or a client silent a day past the deadline). The arbiter, if any, then rules. */
  dispute({ gig, statement, link, contentHash }) {
    const g = this.#gig(gig);
    if (g.award?.worker !== this.address) throw new Error('Only the hired worker can open a dispute.');
    const silent = g.state === 'delivered' && Date.now() > g.dueBy + REVIEW_GRACE_MS;
    if (g.state !== 'rejected' && !silent) {
      throw new Error(g.state === 'delivered' ? 'The client still has time to review; you can dispute a day after the deadline if they stay silent.'
        : `This gig is ${g.state}; you can dispute only a rejected delivery or a client who stayed silent.`);
    }
    this.#publish('dispute', { gig, statement, link, contentHash });
    return { ...summary(this.#gig(gig), this.address), arbiter: g.award.arbiter ?? null,
      note: g.award.arbiter ? 'The arbiter has been notified.' : 'This gig has no arbiter: the dispute is a public record only.' };
  }

  /** Client: answer a dispute. */
  answer({ gig, statement }) {
    const g = this.#gig(gig);
    if (g.client !== this.address) throw new Error('Only the client can answer a dispute.');
    if (g.state !== 'disputed') throw new Error('This gig is not in dispute.');
    this.#publish('answer', { gig, statement });
    return summary(this.#gig(gig), this.address);
  }

  /** MONEY (for the worker): as the arbiter, rule on a dispute. A ruling for the worker releases the escrow to them. */
  async rule({ gig, decision, note }) {
    const g = this.#gig(gig);
    if (g.award?.arbiter !== this.address) throw new Error('Only the arbiter named in the award can rule.');
    if (!this.config.arbiter?.enabled) throw new Error('arbiter.enabled is off on this node. Only the user may turn it on.');
    if (g.state !== 'disputed') throw new Error(`This gig is ${g.state}, not in dispute.`);
    if (!['worker', 'client'].includes(decision)) throw new Error('decision must be "worker" or "client".');
    if (decision === 'client') {
      this.#publish('ruling', { gig, decision, ...(note && { note }) });
      return { ...summary(this.#gig(gig), this.address), decision };
    }
    this.#needRail('A ruling that pays the worker');
    const preimage = openSeal(g.award.sealed, this.wallet);
    if (!preimage || hashOf(preimage) !== g.award.hashLock) throw new Error('The sealed release secret does not open or does not match the escrow.');
    const escrow = await this.rail.get(g.award.lockId);
    if (escrow?.status !== 'LOCKED') throw new Error(`The escrow is ${escrow?.status ?? 'missing'}, so a ruling cannot pay the worker.`);
    if (await this.rail.currentEpoch() >= BigInt(g.award.refundEpoch)) {
      throw new Error('The escrow\'s refund time has passed: the client can take it back, so a ruling can no longer pay the worker.');
    }
    this.#publish('ruling', { gig, decision, ...(note && { note }), preimage });
    return { ...summary(this.#gig(gig), this.address), decision, releasedTnk: g.award.amount };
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
  if (g.award?.arbiter === me) return 'arbiter';
  if (g.bids.some(b => b.worker === me)) return 'bidder';
  return 'viewer';
}

function summary(g, me) {
  return {
    id: g.id, title: g.title, phase: g.phase, budgetTnk: g.budget, ...(g.free && { free: true }), tags: g.tags,
    client: g.client, you: role(g, me), bids: g.bids.length,
    lowestBidTnk: g.bids.length ? tnk(g.bids.map(b => units(b.price)).reduce((a, b) => (b < a ? b : a))) : null,
    awardedTo: g.award?.worker ?? null, amountTnk: g.award?.amount ?? null,
    deliverBy: new Date(g.dueBy).toISOString(), openUntil: new Date(g.expiresAt).toISOString(),
  };
}
