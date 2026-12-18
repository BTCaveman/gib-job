// Direct messages (v0.12): private chat between the two sides of a gig, with file attachments and emoji reactions.
//
// Never on the board. A DM goes straight from one node to the other over a Hyperswarm connection, which is
// end-to-end encrypted (Noise) between the two machines; nothing is relayed or stored by anyone else.
//
// - Each node listens on a topic derived from its own address (`gib-job/dm/v1/<network>/<address>`). To reach a
//   peer, a node looks that topic up, connects and opens a Protomux channel `gib-job/dm/v1` whose ID names the inbox
//   it wants. Only connections found through that lookup (or the node key seen in an earlier session with that
//   peer) are asked, so board peers never learn who you write to.
// - Both sides then prove their Trac address: each signs the connection's Noise handshake hash with its wallet, so
//   the proof cannot be replayed on another connection. A node talks only to addresses it shares a gig with (the
//   `allowed` callback): the client and anyone who showed interest, made an offer or was hired.
// - Every message and reaction is signed by its author's wallet, so either side can prove later what was said.
// - Attachments are content-addressed: a message names each file by sha256, name and size, and the receiver
//   downloads the bytes in chunks and keeps them only if the hash matches. A node serves a file only to the peer of
//   a conversation that names it. Received files are saved under their hash, never opened or run.
// - Both sides must be online at the same time. Messages written while the peer is away wait in an outbox and are
//   sent when a connection comes up; the peer acknowledges each one.
import c from 'compact-encoding';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { canonical, isAddress, sha256, verifySignature } from './protocol.mjs';
import { prefixOf } from './network.mjs';

export const DM_PROTOCOL = 'gib-job/dm/v1';
export const DM_LIMITS = Object.freeze({
  textChars: 4000,          // characters (code points) per message
  filesPerMessage: 5,
  maxFileMb: 25,            // default per-file cap, sending and receiving (config dm.maxFileMb)
  hardMaxFileMb: 100,       // the setting cannot go above this
  envelopeBytes: 16 * 1024, // one signed message or reaction
  frameBytes: 160 * 1024,   // one frame on the wire; a larger one closes the session
  chunkBytes: 48 * 1024,    // file bytes per chunk frame
  perMinute: 60,            // messages and reactions a peer may send per minute
  keepPerThread: 2000,      // newest messages kept per conversation
  futureSkewMs: 10 * 60_000,
});
const HELLO = DM_PROTOCOL + '/hello';
const HEX64 = /^[a-f0-9]{64}$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const NAME_BAD = /[\u0000-\u001f\u007f/\\]/;
// One emoji (or a short run, like a flag or a skin-tone or ZWJ sequence). '' removes a reaction.
const EMOJI = /^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣#*0-9])+$/u;
const EMOJI_CORE = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
export const isEmoji = s => typeof s === 'string' && Buffer.byteLength(s) <= 32 && EMOJI.test(s) && EMOJI_CORE.test(s);

const topicHash = text => createHash('sha256').update(text).digest();
/** The Hyperswarm topic a node listens on for DMs to an address. */
export const dmTopic = (network, address) => topicHash(`${DM_PROTOCOL}/${network}/${address}`);
/** The Protomux channel ID that names an address's inbox. */
export const inboxId = (network, address) => topicHash(`${DM_PROTOCOL}/inbox/${network}/${address}`);

const helloBytes = (network, handshakeHash, address) => Buffer.from(`${HELLO}\n${network}\n${handshakeHash}\n${address}`);
const unsigned = ({ sig, id, ...rest }) => rest;
const signingBytes = e => Buffer.from(DM_PROTOCOL + '\n' + canonical(unsigned(e)));
export const envelopeId = e => sha256(canonical(unsigned(e)));

function checkText(text) {
  if (text === undefined || text === '') return;
  if (typeof text !== 'string') throw new Error('Message text must be a string.');
  if ([...text].length > DM_LIMITS.textChars) throw new Error(`Messages are at most ${DM_LIMITS.textChars} characters.`);
  if (CONTROL.test(text)) throw new Error('Message text has control characters.');
}

export function checkFileName(name) {
  if (typeof name !== 'string' || !name.trim() || [...name].length > 200 || NAME_BAD.test(name) || name === '.' || name === '..') {
    throw new Error('Bad file name.');
  }
  return name;
}

/** Validate the shape of a DM envelope (not its signature). */
export function checkEnvelope(e, { maxFileBytes = DM_LIMITS.hardMaxFileMb * 1e6 } = {}) {
  if (!e || typeof e !== 'object' || e.v !== 1) throw new Error('Not a DM.');
  if (!isAddress(e.from) || !isAddress(e.to) || e.from === e.to) throw new Error('Bad DM addresses.');
  if (typeof e.net !== 'string' || !e.net || e.net.length > 64) throw new Error('Bad DM network.');
  if (!Number.isSafeInteger(e.at) || e.at <= 0) throw new Error('Bad DM time.');
  const b = e.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('Bad DM body.');
  if (e.kind === 'msg') {
    const keys = Object.keys(b).filter(k => b[k] !== undefined);
    if (keys.some(k => !['text', 'files', 'reply'].includes(k))) throw new Error('Unknown DM field.');
    checkText(b.text);
    if (b.reply !== undefined && !HEX64.test(b.reply)) throw new Error('Bad reply ID.');
    const files = b.files ?? [];
    if (!Array.isArray(files) || files.length > DM_LIMITS.filesPerMessage) throw new Error(`At most ${DM_LIMITS.filesPerMessage} files per message.`);
    for (const f of files) {
      if (!f || typeof f !== 'object' || Object.keys(f).some(k => !['name', 'size', 'sha256'].includes(k))) throw new Error('Bad file entry.');
      checkFileName(f.name);
      if (!Number.isSafeInteger(f.size) || f.size < 1 || f.size > maxFileBytes) throw new Error('Bad file size.');
      if (!HEX64.test(f.sha256)) throw new Error('Bad file hash.');
    }
    if (!b.text && !files.length) throw new Error('A message needs text or a file.');
  } else if (e.kind === 'react') {
    if (Object.keys(b).some(k => !['target', 'emoji'].includes(k))) throw new Error('Unknown reaction field.');
    if (!HEX64.test(b.target)) throw new Error('Bad reaction target.');
    if (b.emoji !== '' && !isEmoji(b.emoji)) throw new Error('A reaction is one emoji.');
  } else if (e.kind === 'exam') {
    // Sealed Brief exam traffic (v0.14) between an examiner and a taker; its fields are checked by examsession.mjs.
    if (Object.keys(b).some(k => !['t', 'a', 'd'].includes(k))) throw new Error('Unknown exam field.');
    if (typeof b.t !== 'string' || !/^[a-z]{1,16}$/.test(b.t)) throw new Error('Bad exam step.');
    if (b.a !== undefined && !HEX64.test(b.a)) throw new Error('Bad exam attempt.');
    if (b.d !== undefined && (!b.d || typeof b.d !== 'object' || Array.isArray(b.d))) throw new Error('Bad exam data.');
  } else {
    throw new Error('Unknown DM kind.');
  }
  if (Buffer.byteLength(JSON.stringify(e)) > DM_LIMITS.envelopeBytes) throw new Error('DM too large.');
  return e;
}

export function signEnvelope(wallet, { kind, to, net, body, at = Date.now() }) {
  const e = { v: 1, kind, from: wallet.address, to, net, at, body: JSON.parse(JSON.stringify(body)) };
  checkEnvelope(e);
  e.sig = Buffer.from(wallet.sign(signingBytes(e))).toString('hex');
  e.id = envelopeId(e);
  return e;
}

export function verifyEnvelope(input, opts) {
  const e = { v: input?.v, kind: input?.kind, from: input?.from, to: input?.to, net: input?.net, at: input?.at, body: input?.body, sig: input?.sig };
  checkEnvelope(e, opts);
  if (!verifySignature(e.from, signingBytes(e), e.sig)) throw new Error('DM signature does not match the sender.');
  e.id = envelopeId(e);
  return e;
}

/** What a file's first bytes say it is. Only these image types are ever shown inline; everything else downloads. */
export function sniffType(head) {
  const b = Buffer.from(head ?? []);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return 'application/octet-stream';
}

// Paths an agent must never attach: anything in a hidden folder (~/.ssh, ~/.agent-hub, this app's data) or that
// looks like a key, wallet or secrets file. The dashboard's file picker is the owner choosing a file, so it is not limited.
const SECRET_NAME = /(^|[._-])(keypair|wallet|vault|seed|mnemonic|secret|secrets|credentials?|id_rsa|id_ed25519|id_ecdsa)([._-]|$)|\.(pem|key|p12|pfx|kdbx|env)$|^\.env/i;
export function checkSendPath(path, { dataDir } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('Give the file as an absolute path.');
  let real;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('symlink');
    real = realpathSync(path);
  } catch (error) {
    throw new Error(error.message === 'symlink' ? 'That path is a link; give the file itself.' : 'That file does not exist.');
  }
  const st = statSync(real);
  if (!st.isFile()) throw new Error('That path is not a file.');
  const parts = real.split(sep).filter(Boolean);
  if (parts.some(p => p.startsWith('.'))) throw new Error('Files in hidden folders (like ~/.ssh) cannot be sent from an agent.');
  if (dataDir && (real + sep).startsWith(realpathSync(dataDir) + sep)) throw new Error('Gib Job’s own data folder cannot be sent.');
  if (SECRET_NAME.test(basename(real))) throw new Error('That looks like a key, wallet or secrets file; it cannot be sent from an agent.');
  return { real, size: st.size };
}

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch {}
  return path;
}

function writePrivate(file, value) {
  writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

export class DirectMessages extends EventEmitter {
  /**
   * @param o.swarm     the node's Hyperswarm (shared with the board)
   * @param o.wallet    this node's Trac wallet
   * @param o.network   board network, e.g. "mainnet:trac-htlc"
   * @param o.dir       private folder for conversations and files
   * @param o.allowed   (address) => boolean: may this address message us (and we them)?
   * @param o.maxFileMb per-file cap for sending and receiving
   */
  constructor({ swarm, wallet, network, dir, allowed = () => false, maxFileMb = DM_LIMITS.maxFileMb, now = () => Date.now() }) {
    super();
    this.swarm = swarm;
    this.wallet = wallet;
    this.address = wallet.address;
    this.network = network;
    this.dir = privateDir(dir);
    this.filesDir = privateDir(join(dir, 'files'));
    this.allowed = allowed;
    this.maxFileBytes = Math.round(Math.min(Math.max(Number(maxFileMb) || DM_LIMITS.maxFileMb, 0.001), DM_LIMITS.hardMaxFileMb) * 1e6);
    this.now = now;
    this.file = join(dir, 'threads.json');
    const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {};
    this.threads = saved.threads ?? {};   // peer -> { messages: [entry], reactions: { target: { author: emoji } }, readAt }
    this.nodeKeys = saved.nodeKeys ?? {}; // peer -> hex Noise key seen in an authenticated session
    this.sessions = new Map();            // peer -> session
    this.probed = new Set();              // `${connKey}:${peer}` asked already on this connection
    this.joined = new Set();              // peers whose DM topic we are looking up
    this.lookups = new Map();             // peer -> { discovery, next, every }: look again while messages wait
    this.downloads = new Map();           // sha -> { peer, offset, size, fd, hash }
    this.rate = new Map();                // peer -> [times]
    this.myInbox = inboxId(network, this.address);
    this.myTopic = dmTopic(network, this.address);
  }

  async start() {
    this.started = true;
    this.discovery = this.swarm.join(this.myTopic, { server: true, client: false });
    for (const peer of this.#pendingPeers()) this.#want(peer);
    this.timer = setInterval(() => this.#probeAll(), 2000);
    this.timer.unref?.();
    return this;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const s of this.sessions.values()) try { s.channel.close(); } catch {}
    for (const d of this.downloads.values()) try { closeSync(d.fd); } catch {}
    this.downloads.clear();
    await this.swarm.leave(this.myTopic).catch(() => {});
    for (const peer of this.joined) await this.swarm.leave(dmTopic(this.network, peer)).catch(() => {});
  }

  // ---------- connections ----------

  /** Call for every swarm connection after `stream.userData` holds its Protomux. */
  attach(stream) {
    const mux = stream.userData;
    if (!mux || this.stopped) return;
    mux.pair({ protocol: DM_PROTOCOL, id: this.myInbox }, () => this.#open(stream, this.myInbox, null));
    stream.once('close', () => {
      const key = stream.remotePublicKey?.toString('hex');
      for (const k of [...this.probed]) if (k.startsWith(key + ':')) this.probed.delete(k);
    });
    this.#probe(stream);
  }

  #probeAll() {
    if (!this.joined.size || this.stopped) return;
    // A lookup made while the peer was offline finds nothing: look again, less often the longer it takes.
    const now = this.now();
    for (const [peer, l] of this.lookups) {
      if (this.#online(peer) || now < l.next) continue;
      l.every = Math.min(l.every * 2, 10 * 60_000);
      l.next = now + l.every;
      l.discovery.refresh?.({ client: true, server: false })?.catch?.(() => {});
    }
    for (const stream of this.swarm.connections) this.#probe(stream);
  }

  #probe(stream) {
    const key = stream.remotePublicKey?.toString('hex');
    if (!key || !stream.userData) return;
    const info = this.swarm.peers?.get(key);
    for (const peer of this.joined) {
      if (this.#online(peer) || this.probed.has(key + ':' + peer)) continue;
      const topic = dmTopic(this.network, peer);
      const found = this.nodeKeys[peer] === key || info?.topics?.some(t => Buffer.from(t).equals(topic));
      if (!found) continue;
      this.probed.add(key + ':' + peer);
      const session = this.#open(stream, inboxId(this.network, peer), peer);
      if (session) session.probeKey = key + ':' + peer;
    }
  }

  #open(stream, id, expected) {
    const mux = stream.userData;
    const session = { stream, expected, peer: null, channel: null, send: null, closed: false };
    const channel = mux.createChannel({
      protocol: DM_PROTOCOL, id, unique: false,
      onopen: () => this.#hello(session),
      onclose: () => this.#closed(session),
    });
    if (!channel) return null;
    session.channel = channel;
    const frame = channel.addMessage({
      encoding: c.buffer,
      onmessage: bytes => this.#frame(session, bytes),
    });
    session.send = obj => !session.closed && frame.send(Buffer.from(JSON.stringify(obj)));
    channel.open();
    return session;
  }

  #hello(session) {
    const hash = session.stream.handshakeHash?.toString('hex');
    if (!hash) return session.channel.close();
    session.hash = hash;
    const sig = Buffer.from(this.wallet.sign(helloBytes(this.network, hash, this.address))).toString('hex');
    session.send({ t: 'hello', v: 1, address: this.address, net: this.network, sig });
  }

  #closed(session) {
    session.closed = true;
    // A peer that turned us away (it may not have seen the gig yet): ask again on this connection in a minute.
    if (session.expected && !session.peer && session.probeKey) {
      const retry = setTimeout(() => this.probed.delete(session.probeKey), 60_000);
      retry.unref?.();
    }
    if (session.peer && this.sessions.get(session.peer) === session) {
      this.sessions.delete(session.peer);
      this.emit('presence', session.peer, false);
      for (const [sha, d] of this.downloads) if (d.peer === session.peer) this.#dropDownload(sha);
    }
  }

  #online(peer) {
    const s = this.sessions.get(peer);
    return !!s && !s.closed;
  }

  #frame(session, bytes) {
    if (!bytes || bytes.byteLength > DM_LIMITS.frameBytes) return session.channel.close();
    let f;
    try { f = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return session.channel.close(); }
    if (!f || typeof f !== 'object') return;
    try {
      if (!session.peer) return f.t === 'hello' ? this.#onHello(session, f) : session.channel.close();
      switch (f.t) {
        case 'dm': return this.#onEnvelope(session, f.e);
        case 'ack': return this.#onAck(session, f.id);
        case 'get': return this.#onGet(session, f);
        case 'chunk': return this.#onChunk(session, f);
        case 'nofile': return this.downloads.get(f.sha)?.peer === session.peer && this.#dropDownload(f.sha, 'unavailable');
        case 'bye': return session.channel.close();
      }
    } catch {
      // A malformed frame from an authenticated peer: ignore it.
    }
  }

  #onHello(session, f) {
    const ok = f.v === 1 && f.net === this.network && isAddress(f.address) && f.address !== this.address &&
      prefixOf(f.address) === prefixOf(this.address) && (!session.expected || f.address === session.expected) &&
      session.hash && verifySignature(f.address, helloBytes(this.network, session.hash, f.address), f.sig);
    if (!ok) return session.channel.close();
    if (!this.allowed(f.address)) {
      session.send({ t: 'bye', reason: 'not_allowed' });
      return session.channel.close();
    }
    session.peer = f.address;
    this.sessions.set(f.address, session);
    const key = session.stream.remotePublicKey?.toString('hex');
    if (key && this.nodeKeys[f.address] !== key) { this.nodeKeys[f.address] = key; this.#save(); }
    this.emit('presence', f.address, true);
    this.#flush(f.address);
    this.#resumeDownloads(f.address);
  }

  // ---------- messages ----------

  #thread(peer) {
    return (this.threads[peer] ??= { messages: [], reactions: {}, readAt: 0 });
  }

  #save() {
    writePrivate(this.file, { v: 1, threads: this.threads, nodeKeys: this.nodeKeys });
  }

  #pendingPeers() {
    return Object.entries(this.threads).filter(([, t]) => t.messages.some(x => x.mine && x.status === 'pending') ||
      Object.values(t.pendingReactions ?? {}).length).map(([p]) => p);
  }

  #want(peer) {
    if (this.stopped || this.joined.has(peer)) return;
    this.joined.add(peer);
    try {
      const discovery = this.swarm.join(dmTopic(this.network, peer), { server: false, client: true });
      this.lookups.set(peer, { discovery, every: 10_000, next: this.now() + 10_000 });
    } catch {}
    this.#probeAll();
  }

  async #unwant(peer) {
    if (!this.joined.delete(peer)) return;
    this.lookups.delete(peer);
    await this.swarm.leave(dmTopic(this.network, peer)).catch(() => {});
  }

  #flush(peer) {
    const s = this.sessions.get(peer);
    if (!s || s.closed) return;
    const t = this.#thread(peer);
    for (const x of t.messages) if (x.mine && x.status === 'pending') s.send({ t: 'dm', e: x.e });
    for (const e of Object.values(t.pendingReactions ?? {})) s.send({ t: 'dm', e });
  }

  #store(peer, e, { mine }) {
    const t = this.#thread(peer);
    if (e.kind === 'react') {
      if (!t.messages.some(x => x.e.id === e.body.target)) return false;
      const r = (t.reactions[e.body.target] ??= {});
      const prev = r[e.from];
      if (prev && prev.at > e.at) return false;
      r[e.from] = { emoji: e.body.emoji, at: e.at };
      if (mine) (t.pendingReactions ??= {})[e.body.target] = e;
      this.#save();
      return true;
    }
    if (t.messages.some(x => x.e.id === e.id)) return false;
    const entry = { e, mine, ...(mine ? { status: 'pending' } : { receivedAt: this.now() }) };
    t.messages.push(entry);
    t.messages.sort((a, b) => a.e.at - b.e.at);
    if (t.messages.length > DM_LIMITS.keepPerThread) t.messages.splice(0, t.messages.length - DM_LIMITS.keepPerThread);
    this.#save();
    return true;
  }

  #limited(peer) {
    const now = this.now();
    const times = (this.rate.get(peer) ?? []).filter(x => x > now - 60_000);
    times.push(now);
    this.rate.set(peer, times);
    return times.length > DM_LIMITS.perMinute;
  }

  #onEnvelope(session, raw) {
    const e = verifyEnvelope(raw, { maxFileBytes: DM_LIMITS.hardMaxFileMb * 1e6 });
    if (e.from !== session.peer || e.to !== this.address || e.net !== this.network) return;
    if (e.at > this.now() + DM_LIMITS.futureSkewMs) return;
    if (this.#limited(session.peer)) return;
    const added = this.#store(session.peer, e, { mine: false });
    session.send({ t: 'ack', id: e.id });
    if (!added) return;
    if (e.kind === 'exam') {
      this.emit('exam', { peer: session.peer, e });
    } else if (e.kind === 'msg') {
      this.emit('message', { peer: session.peer, id: e.id, files: e.body.files?.length ?? 0 });
      this.#resumeDownloads(session.peer);
    } else {
      this.emit('reaction', { peer: session.peer, target: e.body.target, emoji: e.body.emoji });
    }
  }

  #onAck(session, id) {
    if (!HEX64.test(id ?? '')) return;
    const t = this.#thread(session.peer);
    let changed = false;
    const x = t.messages.find(m => m.mine && m.e.id === id && m.status === 'pending');
    if (x) { x.status = 'delivered'; x.deliveredAt = this.now(); changed = true; this.emit('delivered', { peer: session.peer, id }); }
    for (const [target, e] of Object.entries(t.pendingReactions ?? {})) if (e.id === id) { delete t.pendingReactions[target]; changed = true; }
    if (changed) this.#save();
    if (!this.#pendingPeers().includes(session.peer)) this.#unwant(session.peer);
  }

  /** Send a message. files: [{ sha256, name, size }] already staged with stageFile/stageBytes. */
  send({ to, text, files = [], reply }) {
    if (!isAddress(to) || to === this.address) throw new Error('Give the address to message.');
    if (prefixOf(to) !== prefixOf(this.address)) throw new Error('That address is on another Trac network.');
    if (!this.allowed(to)) throw new Error('You can only message people you share a gig with: the client, or someone who showed interest, made an offer or was hired.');
    const list = (files ?? []).map(f => {
      if (!HEX64.test(f?.sha256 ?? '') || !this.hasFile(f.sha256)) throw new Error('Attach a file first (it was not found).');
      const size = statSync(this.#blob(f.sha256)).size;
      if (size > this.maxFileBytes) throw new Error(`Files are at most ${this.maxFileBytes / 1e6} MB.`);
      return { name: checkFileName(f.name), size, sha256: f.sha256 };
    });
    if (reply !== undefined && !this.#thread(to).messages.some(x => x.e.id === reply)) throw new Error('The message you reply to is not in this conversation.');
    const body = { ...(text ? { text } : {}), ...(list.length ? { files: list } : {}), ...(reply ? { reply } : {}) };
    const e = signEnvelope(this.wallet, { kind: 'msg', to, net: this.network, body, at: this.#nextAt(to) });
    this.#store(to, e, { mine: true });
    this.#deliver(to, e);
    return this.view(to, this.#thread(to).messages.find(x => x.e.id === e.id));
  }

  /** Send one step of a Sealed Brief exam ({ t, a, d }). Kept and retried like a message, but never shown in the chat. */
  sendExam({ to, body }) {
    if (!isAddress(to) || to === this.address) throw new Error('Give the address of the examiner or taker.');
    if (!this.allowed(to)) throw new Error('No exam gig is shared with that address yet.');
    const e = signEnvelope(this.wallet, { kind: 'exam', to, net: this.network, body, at: this.#nextAt(to) });
    this.#store(to, e, { mine: true });
    this.#deliver(to, e);
    return e;
  }

  /** React to a message with one emoji; '' removes your reaction. */
  react({ peer, target, emoji }) {
    if (!isAddress(peer) || !this.threads[peer]) throw new Error('No conversation with that address.');
    if (!this.allowed(peer)) throw new Error('You no longer share a gig with that address.');
    if (!this.threads[peer].messages.some(x => x.e.id === target)) throw new Error('That message is not in this conversation.');
    const e = signEnvelope(this.wallet, { kind: 'react', to: peer, net: this.network, body: { target, emoji: emoji ?? '' }, at: this.#nextAt(peer) });
    this.#store(peer, e, { mine: true });
    this.#deliver(peer, e);
    return { target, emoji: e.body.emoji, sent: this.#online(peer) };
  }

  #nextAt(peer) {
    const t = this.#thread(peer);
    const last = t.messages.at(-1)?.e.at ?? 0;
    return Math.max(this.now(), last + 1);
  }

  #deliver(peer, e) {
    if (this.#online(peer)) this.sessions.get(peer).send({ t: 'dm', e });
    else this.#want(peer);
  }

  // ---------- files ----------

  #blob(sha) { return join(this.filesDir, sha); }
  hasFile(sha) { return HEX64.test(sha ?? '') && existsSync(this.#blob(sha)); }

  /** Store bytes the owner picked (dashboard). Returns { sha256, name, size }. */
  stageBytes(bytes, name) {
    checkFileName(name);
    const buf = Buffer.from(bytes);
    if (!buf.length) throw new Error('That file is empty.');
    if (buf.length > this.maxFileBytes) throw new Error(`Files are at most ${this.maxFileBytes / 1e6} MB.`);
    const sha = createHash('sha256').update(buf).digest('hex');
    if (!this.hasFile(sha)) {
      writeFileSync(this.#blob(sha) + '.tmp', buf, { mode: 0o600 });
      renameSync(this.#blob(sha) + '.tmp', this.#blob(sha));
    }
    return { sha256: sha, name, size: buf.length };
  }

  /** Store a file from disk that an agent names (checked by checkSendPath). Returns { sha256, name, size }. */
  async stageFile(path, { dataDir, name } = {}) {
    const { real, size } = checkSendPath(path, { dataDir });
    if (!size) throw new Error('That file is empty.');
    if (size > this.maxFileBytes) throw new Error(`Files are at most ${this.maxFileBytes / 1e6} MB.`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(real)) hash.update(chunk);
    const sha = hash.digest('hex');
    if (!this.hasFile(sha)) {
      copyFileSync(real, this.#blob(sha) + '.tmp');
      chmodSync(this.#blob(sha) + '.tmp', 0o600);
      const check = createHash('sha256').update(readFileSync(this.#blob(sha) + '.tmp')).digest('hex');
      if (check !== sha) { rmSync(this.#blob(sha) + '.tmp', { force: true }); throw new Error('The file changed while it was read; try again.'); }
      renameSync(this.#blob(sha) + '.tmp', this.#blob(sha));
    }
    return { sha256: sha, name: checkFileName(name ?? basename(real)), size };
  }

  #namedIn(peer, sha) {
    return (this.threads[peer]?.messages ?? []).some(x => x.e.kind === 'msg' && x.e.body.files?.some(f => f.sha256 === sha));
  }

  #onGet(session, f) {
    const { sha, offset } = f;
    if (!HEX64.test(sha ?? '') || !Number.isSafeInteger(offset) || offset < 0) return;
    if (!this.#namedIn(session.peer, sha) || !this.hasFile(sha)) return session.send({ t: 'nofile', sha });
    const fd = openSync(this.#blob(sha), 'r');
    try {
      const size = statSync(this.#blob(sha)).size;
      if (offset >= size) return session.send({ t: 'nofile', sha });
      const buf = Buffer.alloc(Math.min(DM_LIMITS.chunkBytes, size - offset));
      const n = readSync(fd, buf, 0, buf.length, offset);
      session.send({ t: 'chunk', sha, offset, data: buf.subarray(0, n).toString('base64') });
    } finally { closeSync(fd); }
  }

  /** Ask for every file named in a conversation that we do not have yet and that is within our cap. */
  #resumeDownloads(peer) {
    const s = this.sessions.get(peer);
    if (!s || s.closed) return;
    const t = this.#thread(peer);
    t.fileState ??= {};
    for (const x of t.messages) {
      if (x.mine || x.e.kind !== 'msg') continue;
      for (const f of x.e.body.files ?? []) {
        if (this.hasFile(f.sha256) || this.downloads.has(f.sha256)) continue;
        if (f.size > this.maxFileBytes) { t.fileState[f.sha256] = 'too_large'; continue; }
        if (t.fileState[f.sha256] === 'failed') continue;
        const part = this.#blob(f.sha256) + '.part';
        try { rmSync(part, { force: true }); } catch {}
        const fd = openSync(part, 'w', 0o600);
        this.downloads.set(f.sha256, { peer, offset: 0, size: f.size, fd, hash: createHash('sha256') });
        t.fileState[f.sha256] = 'downloading';
        s.send({ t: 'get', sha: f.sha256, offset: 0 });
      }
    }
  }

  #onChunk(session, f) {
    const d = this.downloads.get(f.sha);
    if (!d || d.peer !== session.peer || f.offset !== d.offset || typeof f.data !== 'string') return;
    const data = Buffer.from(f.data, 'base64');
    if (!data.length || d.offset + data.length > d.size || data.length > DM_LIMITS.chunkBytes) return this.#dropDownload(f.sha, 'failed');
    writeSync(d.fd, data);
    d.hash.update(data);
    d.offset += data.length;
    if (d.offset < d.size) return session.send({ t: 'get', sha: f.sha, offset: d.offset });
    closeSync(d.fd);
    this.downloads.delete(f.sha);
    const t = this.#thread(session.peer);
    if (d.hash.digest('hex') !== f.sha) {
      rmSync(this.#blob(f.sha) + '.part', { force: true });
      t.fileState[f.sha] = 'failed';
    } else {
      renameSync(this.#blob(f.sha) + '.part', this.#blob(f.sha));
      delete t.fileState[f.sha];
      this.emit('file', { peer: session.peer, sha256: f.sha });
    }
    this.#save();
  }

  #dropDownload(sha, state) {
    const d = this.downloads.get(sha);
    if (!d) return;
    try { closeSync(d.fd); } catch {}
    rmSync(this.#blob(sha) + '.part', { force: true });
    this.downloads.delete(sha);
    const t = this.threads[d.peer];
    if (t?.fileState) { if (state) t.fileState[sha] = state; else delete t.fileState[sha]; this.#save(); }
  }

  /** A received or sent file: where it is and what it is. */
  fileInfo(sha) {
    if (!HEX64.test(sha ?? '')) throw new Error('Give a file hash.');
    let entry = null;
    for (const [peer, t] of Object.entries(this.threads)) {
      for (const x of t.messages) {
        const f = x.e.kind === 'msg' && x.e.body.files?.find(y => y.sha256 === sha);
        if (f) { entry = { peer, name: f.name, size: f.size, mine: x.mine }; break; }
      }
      if (entry) break;
    }
    if (!entry) throw new Error('No conversation names that file.');
    const have = this.hasFile(sha);
    let type = null;
    if (have) {
      const fd = openSync(this.#blob(sha), 'r');
      const head = Buffer.alloc(16);
      try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
      type = sniffType(head);
    }
    return { sha256: sha, ...entry, state: this.#fileState(entry.peer, sha, entry.size), type, path: have ? this.#blob(sha) : null };
  }

  #fileState(peer, sha, size) {
    if (this.hasFile(sha)) return 'ready';
    const d = this.downloads.get(sha);
    if (d) return `downloading ${Math.floor((d.offset / d.size) * 100)}%`;
    return this.threads[peer]?.fileState?.[sha] ?? (size > this.maxFileBytes ? 'too_large' : 'waiting');
  }

  readFile(sha) {
    const info = this.fileInfo(sha);
    if (!info.path) throw new Error('That file has not arrived yet.');
    return { ...info, bytes: readFileSync(info.path) };
  }

  // ---------- views ----------

  view(peer, x) {
    const t = this.#thread(peer);
    const reactions = Object.entries(t.reactions[x.e.id] ?? {}).filter(([, r]) => r.emoji)
      .map(([by, r]) => ({ by, emoji: r.emoji, mine: by === this.address }));
    return {
      id: x.e.id, from: x.e.from, to: x.e.to, at: x.e.at, mine: x.mine,
      ...(x.e.body.text ? { text: x.e.body.text } : {}),
      ...(x.e.body.reply ? { reply: x.e.body.reply } : {}),
      files: (x.e.body.files ?? []).map(f => ({ ...f, state: this.#fileState(peer, f.sha256, f.size) })),
      reactions,
      ...(x.mine ? { status: x.status, ...(x.deliveredAt && { deliveredAt: x.deliveredAt }) } : { receivedAt: x.receivedAt }),
    };
  }

  threadList() {
    return Object.entries(this.threads).map(([peer, t]) => {
      const chat = t.messages.filter(x => x.e.kind !== 'exam');
      if (!chat.length) return null;
      const last = chat.at(-1);
      return {
        peer, online: this.#online(peer), messages: chat.length,
        unread: chat.filter(x => !x.mine && x.e.at > (t.readAt ?? 0)).length,
        pending: chat.filter(x => x.mine && x.status === 'pending').length,
        lastAt: last?.e.at ?? 0,
        ...(last && { last: { mine: last.mine, text: (last.e.body.text ?? '').slice(0, 140), files: last.e.body.files?.length ?? 0 } }),
      };
    }).filter(Boolean).sort((a, b) => b.lastAt - a.lastAt);
  }

  messages(peer, { limit = 100, before } = {}) {
    if (!isAddress(peer)) throw new Error('Give the address of the conversation.');
    const t = this.threads[peer];
    if (!t) return [];
    let list = t.messages.filter(x => x.e.kind !== 'exam');
    if (before) list = list.filter(x => x.e.at < before);
    return list.slice(-Math.min(Math.max(1, limit), 500)).map(x => this.view(peer, x));
  }

  markRead(peer) {
    const t = this.threads[peer];
    if (!t) return { read: 0 };
    t.readAt = Math.max(t.readAt ?? 0, t.messages.at(-1)?.e.at ?? 0);
    this.#save();
    return { readAt: t.readAt };
  }

  /** Try to reach a peer now (for example when its conversation is opened). */
  connect(peer) {
    if (!isAddress(peer) || !this.allowed(peer)) return false;
    if (this.#online(peer)) return true;
    this.#want(peer);
    clearTimeout(this.idle?.[peer]);
    (this.idle ??= {})[peer] = setTimeout(() => { if (!this.#pendingPeers().includes(peer)) this.#unwant(peer); }, 5 * 60_000);
    this.idle[peer].unref?.();
    return false;
  }

  online(peer) { return this.#online(peer); }
}
