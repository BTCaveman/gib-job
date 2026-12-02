// Gossip over Hyperswarm. Peers on the same topic exchange signed board messages as
// newline-delimited JSON over encrypted streams. A peer that connects receives the
// recent history; every new valid message is relayed once to the other peers.
import Hyperswarm from 'hyperswarm';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PROTOCOL } from './protocol.mjs';

const MAX_LINE = 16 * 1024;
const MAX_PER_MINUTE = 6000;

export function topicFor(network) {
  return createHash('sha256').update(PROTOCOL + '/' + network).digest();
}

export class Gossip extends EventEmitter {
  constructor({ network = 'testnet', bootstrap, seed, ingest, history }) {
    super();
    this.network = network;
    this.ingest = ingest;     // (message) => { added: boolean } | throws
    this.history = history;   // () => message[]
    this.swarm = new Hyperswarm({ ...(bootstrap && { bootstrap }), ...(seed && { seed }) });
    this.peers = new Set();
    this.swarm.on('connection', socket => this.#onConnection(socket));
  }

  /** Join the topic. Announcing on the DHT continues in the background; await `ready` to wait for it. */
  async start() {
    const discovery = this.swarm.join(topicFor(this.network), { server: true, client: true });
    this.ready = discovery.flushed().catch(error => this.emit('warning', error));
    return this;
  }

  get peerCount() { return this.peers.size; }

  broadcast(message, except) {
    const line = JSON.stringify({ t: 'msg', m: message }) + '\n';
    for (const peer of this.peers) if (peer !== except) peer.write(line);
  }

  #onConnection(socket) {
    socket.setKeepAlive?.(5000);
    this.peers.add(socket);
    this.emit('peers', this.peers.size);
    let buffer = '';
    let windowStart = Date.now();
    let count = 0;
    const close = () => {
      if (!this.peers.delete(socket)) return;
      this.emit('peers', this.peers.size);
    };
    socket.on('error', close);
    socket.on('close', close);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_LINE * 4 && !buffer.includes('\n')) return socket.destroy();
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        if (line.length > MAX_LINE) return socket.destroy();
        if (Date.now() - windowStart > 60_000) { windowStart = Date.now(); count = 0; }
        if (++count > MAX_PER_MINUTE) return socket.destroy();
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame?.t !== 'msg') continue;
        try {
          const result = this.ingest(frame.m);
          if (result.added) this.broadcast(result.message, socket);
        } catch {
          // Invalid or unverifiable message: drop it silently.
        }
      }
    });
    socket.write(JSON.stringify({ t: 'hello', v: 1, protocol: PROTOCOL }) + '\n');
    for (const message of this.history()) socket.write(JSON.stringify({ t: 'msg', m: message }) + '\n');
  }

  async stop() {
    for (const peer of this.peers) peer.destroy();
    await this.swarm.destroy();
  }
}
