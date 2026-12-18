// trac-kit 1.1.0 src/p2p.mjs sha256:a1e79b1b2eb7a4b8 (shared code: edit it in trac-kit, then run its sync.mjs)
// Gib Job over Intercom (Trac-Systems/intercom).
//
// - Live messages travel on an Intercom sidechannel, one per board network: `gib-job/v1/<network>`. Intercom's
//   managed sidechannel (vendored in vendor/intercom/) signs every frame with this node's Intercom key, asks a small
//   proof of work, drops repeats, rate-limits each connection and relays a frame a few hops so peers that are not
//   directly connected still hear it. The channel is open: no owner, welcome or invite.
// - Intercom channels keep no history, so a peer that just connected would see an empty board. On every connection
//   both sides also open `gib-job/sync/v1` on the same Protomux stream and send each other their recent board
//   history once, in batches that wait for the stream to drain. Inbound history is capped per connection.
// - Board messages inside both are still signed by their author's Trac wallet and checked by `ingest`; the Intercom
//   envelope only says which node sent the frame. That node key is separate from any Trac wallet and holds no money.
import Hyperswarm from 'hyperswarm';
import Protomux from 'protomux';
import c from 'compact-encoding';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManagedSidechannel } from './vendor/intercom/managed.js';
import { PROTOCOL } from './protocol.mjs';

export const SYNC_PROTOCOL = 'gib-job/sync/v1';
export const CHANNEL_POLICY = Object.freeze({ verifySignature: true, maxReceiveBytes: 64 * 1024, powDifficulty: 10, welcomeRequired: false });
const RELAY_TTL = 3;
const SEEN_HOURS = 3;
const HISTORY_LIMIT = 2000;          // most recent messages sent to a peer that connects
const BATCH_BYTES = 128 * 1024;      // history batch size (one Protomux message)
const MAX_BATCH_BYTES = 256 * 1024;  // a larger inbound batch closes the sync stream
const MAX_SYNC_MESSAGES = HISTORY_LIMIT + 500; // inbound history per connection before the sync stream is closed

/** The Intercom sidechannel a board network lives on. */
export const channelFor = network => `gib-job/v1/${network}`;
/** The Hyperswarm topic Intercom derives for a channel name (sha256 of "sidechannel:<name>"). */
export const topicFor = network => createHash('sha256').update(`sidechannel:${channelFor(network)}`).digest();

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch {}
  return path;
}

const RAW_ED25519 = { pkcs8: Buffer.from('302e020100300506032b657004220420', 'hex') };

/**
 * This node's Intercom key: an ed25519 key pair that signs sidechannel envelopes. Kept in `<dir>/intercom-key.json`
 * (0600) so the node keeps one Intercom identity across restarts; a fresh one per run without a directory.
 */
export function intercomWallet(dir) {
  let seed;
  const file = dir && join(privateDir(dir), 'intercom-key.json');
  if (file && existsSync(file)) {
    try { chmodSync(file, 0o600); } catch {}
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof saved?.seed === 'string' && /^[a-f0-9]{64}$/.test(saved.seed)) seed = Buffer.from(saved.seed, 'hex');
  }
  if (!seed) {
    const { privateKey } = generateKeyPairSync('ed25519');
    seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    if (file) {
      writeFileSync(file + '.tmp', JSON.stringify({ seed: seed.toString('hex') }) + '\n', { mode: 0o600 });
      renameSync(file + '.tmp', file);
    }
  }
  const privateKey = createPrivateKey({ key: Buffer.concat([RAW_ED25519.pkcs8, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { publicKey: Buffer.from(publicKey), sign: message => edSign(null, Buffer.from(message), privateKey) };
}

export class Gossip extends EventEmitter {
  /**
   * @param network  board network, e.g. "testnet:trac-htlc"
   * @param ingest   (message) => { added: boolean } | throws
   * @param history  () => message[] (oldest first)
   * @param dataDir  private folder for the Intercom key and the replay cache (omit in tests: fresh key, memory only)
   */
  constructor({ network = 'testnet', bootstrap, ingest, history, dataDir }) {
    super();
    this.network = network;
    this.channel = channelFor(network);
    this.joined = false;
    this.waiting = []; // own messages broadcast before the channel was joined
    this.ingest = ingest;
    this.history = history;
    const wallet = intercomWallet(dataDir);
    this.intercomKey = wallet.publicKey.toString('hex');
    this.peer = { wallet };
    this.swarm = this.peer.swarm = new Hyperswarm({ ...(bootstrap && { bootstrap }) });
    const seenDir = dataDir && privateDir(join(dataDir, 'seen-' + createHash('sha256').update(this.channel).digest('hex').slice(0, 16)));
    this.side = new ManagedSidechannel(this.peer, {
      relayTtl: RELAY_TTL, welcomeRequired: false, allowRemoteOpen: false, autoJoinOnOpen: false,
      maxMessageBytes: CHANNEL_POLICY.maxReceiveBytes, seenTtlMs: SEEN_HOURS * 3_600_000,
      ...(seenDir && { seenPersistence: { directory: seenDir, hours: SEEN_HOURS } }),
      onMessage: (channel, content) => this.#onMessage(channel, content),
    });
    this.swarm.on('connection', stream => {
      stream.userData = Protomux.from(stream);
      this.#openSync(stream);
      this.emit('connection', stream); // other features (Gib Job DMs) open their own channels on the same mux
      stream.once('close', () => this.emit('peers', this.peerCount));
      this.emit('peers', this.peerCount);
    });
  }

  /** Join the board's sidechannel. Discovery continues in the background; await `ready` to wait for it. */
  async start() {
    this.ready = this.side.start()
      .then(() => this.side.addChannel(this.channel, CHANNEL_POLICY))
      .then(joined => {
        if (!joined && !this.stopped) throw new Error(`Could not join Intercom channel ${this.channel}`);
        this.joined = true;
        // Messages written while joining go out now. (Sending earlier would register the channel without its policy,
        // and every later broadcast from this node would then be dropped by its peers.)
        for (const m of this.waiting.splice(0)) this.broadcast(m);
      })
      .catch(error => { if (!this.stopped) this.emit('warning', error); });
    return this;
  }

  get peerCount() { return this.stopped ? 0 : this.swarm.connections.size; }

  /** Send one of our own new board messages to the channel. Intercom relays it on; peers relay nothing else. */
  broadcast(message) {
    if (this.stopped) return false;
    if (!this.joined) {
      if (this.waiting.length < 1000) this.waiting.push(message); // peers that connect later also get it in the history sync
      return true;
    }
    return this.side.broadcast(this.channel, { t: 'msg', m: message });
  }

  #onMessage(channel, content) {
    if (channel !== this.channel || !content?.verified || content.message?.t !== 'msg') return;
    try { this.ingest(content.message.m); } catch {
      // Invalid or unverifiable board message: drop it.
    }
  }

  // History exchange on a connection: each side sends its recent board once, the other ingests within limits.
  #openSync(stream) {
    let received = 0;
    let sending = null;
    const channel = stream.userData.createChannel({
      protocol: SYNC_PROTOCOL, id: topicFor(this.network),
      onopen: () => { sending = this.#sendHistory(channel, message).catch(() => {}); },
      ondrain: () => { const wake = channel.userData?.wake; if (wake) { channel.userData.wake = null; wake(); } },
      onclose: () => { const wake = channel.userData?.wake; if (wake) wake(); },
    });
    if (!channel) return;
    channel.userData = { wake: null };
    const message = channel.addMessage({
      encoding: c.buffer,
      onmessage: bytes => {
        if (!bytes || bytes.byteLength > MAX_BATCH_BYTES) return channel.close();
        let batch;
        try { batch = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return channel.close(); }
        if (batch?.t !== 'hist' || !Array.isArray(batch.m)) return;
        received += batch.m.length;
        if (received > MAX_SYNC_MESSAGES) return channel.close();
        for (const m of batch.m) {
          try { this.ingest(m); } catch {}
        }
      },
    });
    channel.open();
    return sending;
  }

  async #sendHistory(channel, message) {
    const all = this.history(HISTORY_LIMIT); // the app picks which messages matter most (Board.recent)
    const recent = all.length > HISTORY_LIMIT ? all.slice(-HISTORY_LIMIT) : all;
    let batch = [];
    let size = 0;
    const flush = async () => {
      if (!batch.length || channel.closed) return;
      const sent = message.send(Buffer.from(JSON.stringify({ t: 'hist', v: 1, protocol: PROTOCOL, m: batch })));
      batch = [];
      size = 0;
      if (!sent && !channel.closed) await new Promise(resolve => { channel.userData.wake = resolve; });
    };
    for (const m of recent) {
      if (channel.closed || this.stopped) return;
      const bytes = Buffer.byteLength(JSON.stringify(m));
      if (size + bytes > BATCH_BYTES) await flush();
      batch.push(m);
      size += bytes;
    }
    await flush();
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    await this.side.stop().catch(() => {});
    await this.swarm.destroy();
    await this.ready?.catch(() => {});
  }
}
