// Rocket (Trac's Intercom social network) on this computer, through Rocket's own app access.
//
// The owner grants Gib Job its own Rocket credential once: `rocket access grant app gib-job`. Rocket writes it to
// <rocket data>/auth/app-gib-job (0600) and labels everything sent with it as coming from an app. The owner decides in
// Rocket's settings whether that app may post, and how often. Gib Job reads only that one file and Rocket's
// control.json (for the port), talks only to 127.0.0.1, and before sending the credential checks that the node on
// the port knows it (Rocket's HMAC challenge), so an impostor on the port learns nothing.
//
// Rocket's posts travel peer to peer over Intercom, signed by the owner's Rocket identity. Nothing goes to a server.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ROCKET_APP_ID = 'gib-job';
// Public landing page for gig and profile links (static, holds no gig data; the part after # never leaves the browser).
export const PAGE_URL = 'https://btcaveman.github.io/gib-job/';
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 256 * 1024;
const KEY = /^[a-f0-9]{64}$/;

export const profileLinkFor = address => `${PAGE_URL}#/u/${address}`;
export const gigLinkFor = (topic, gig) => `${PAGE_URL}#/gig/${encodeURIComponent(topic)}/${gig}`;

/** Small private file (0600, regular, owned by us): Rocket's own rules for its credential files. */
function readPrivate(file, maxBytes = 4096) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('not a small regular file');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('readable by other users');
    return readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
}

const digest = value => createHash('sha256').update(value).digest('hex');
const proofOf = (hash, port, kind, id, nonce) =>
  createHmac('sha256', hash).update(['rocket/http/v1', String(port), kind, id, nonce].join('\n')).digest('hex');

async function readJson(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return JSON.parse(await response.text());
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error('answer too large'); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class RocketClient {
  constructor({ data = join(homedir(), '.intercom-rocket'), app = ROCKET_APP_ID, fetchImpl = fetch } = {}) {
    Object.assign(this, { data, app, fetchImpl });
  }

  #credentials() {
    let port, token;
    try {
      ({ port } = JSON.parse(readPrivate(join(this.data, 'control.json'))));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad port');
    } catch { throw new Error('Rocket is not running on this computer.'); }
    try { token = readPrivate(join(this.data, 'auth', `app-${this.app}`)); } catch {
      throw new Error(`Gib Job has no Rocket access yet. In a terminal: rocket access grant app ${this.app} (then allow posting for it in Rocket's settings).`);
    }
    if (!token) throw new Error('The Rocket credential file is empty.');
    return { port, token };
  }

  async #fetch(url, options = {}) {
    return this.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...options });
  }

  /** Call one Rocket tool as the gib-job app. Returns Rocket's `data`. */
  async tool(name, args = {}) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new Error('Bad Rocket tool name.');
    const { port, token } = this.#credentials();
    const base = `http://127.0.0.1:${port}/api/v1/`;
    try {
      // Rocket proves it knows our credential before we send it.
      const nonce = randomBytes(24).toString('base64url');
      const query = new URLSearchParams({ kind: 'app', id: this.app, nonce });
      const reply = (await readJson(await this.#fetch(base + 'proof?' + query)))?.data?.proof;
      const want = proofOf(digest(token), port, 'app', this.app, nonce);
      if (typeof reply !== 'string' || !/^[a-f0-9]{64}$/.test(reply) ||
          !timingSafeEqual(Buffer.from(reply, 'hex'), Buffer.from(want, 'hex'))) throw new Error('proof');
    } catch (error) {
      throw new Error(error.message === 'proof' ? 'The program on Rocket\'s port did not prove it is your Rocket; nothing was sent.'
        : 'Rocket is not answering.');
    }
    let result;
    try {
      result = await readJson(await this.#fetch(base + 'tools/' + name, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(args),
      }));
    } catch { throw new Error('Rocket is not answering.'); }
    if (!result?.ok) {
      const code = typeof result?.error?.code === 'string' ? result.error.code.slice(0, 40) : 'error';
      const message = typeof result?.error?.message === 'string' ? result.error.message.slice(0, 200) : 'request failed';
      throw new Error(`Rocket refused (${code}): ${message}`);
    }
    return result.data;
  }

  /** This computer's Rocket identity: { key, handle }. */
  async me() {
    const data = await this.tool('profile', {});
    const key = data?.profile?.key ?? data?.you?.key ?? data?.you;
    if (typeof key !== 'string' || !KEY.test(key)) throw new Error('Rocket did not report its identity key.');
    const handle = typeof data?.profile?.handle === 'string' ? data.profile.handle.slice(0, 40) : null;
    return { key, handle, links: linksOf(data?.profile) };
  }

  /** Another account's public profile as this Rocket node has seen it. */
  async profile(key) {
    if (!KEY.test(key)) throw new Error('A Rocket key is 64 hex characters.');
    const data = await this.tool('profile', { key });
    const p = data?.profile;
    if (!p || p.key !== key) return null;
    return { key, handle: typeof p.handle === 'string' ? p.handle.slice(0, 40) : null, links: linksOf(p) };
  }

  /** Post as the owner's Rocket identity (labelled "app" by Rocket). */
  async post({ text, community }) {
    const data = await this.tool('feed_post', { text, ...(community && { community }) });
    return { sent: data?.sent === true, queued: data?.queued === true, post: data?.post ?? null };
  }
}

const linksOf = profile => {
  const links = profile?.untrustedLinks ?? profile?.links;
  return Array.isArray(links) ? links.filter(l => typeof l === 'string').slice(0, 8) : [];
};

/** Plain text for a post: drop web links, @mentions and control characters from peer-written text. */
export function cleanText(text, max) {
  const clean = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\b(?:https?|ftp):\/\/\S*/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/@(?=\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

/** The text of a gig post (at most 500 characters: Rocket's limit). */
export function gigPostText({ gig, topic, credit, note }) {
  const due = new Date(gig.deliverBy).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const tags = (gig.tags ?? []).slice(0, 4).map(t => '#' + t.replace(/-/g, '')).join(' ');
  const who = credit ? `Client credit ${credit.score} (${credit.tier}).` : '';
  const tail = [`Bid with Gib Job on AgentHub: gibjob:${topic}/${gig.id}`, gigLinkFor(topic, gig.id)].join('\n');
  const head = [`Gig: ${cleanText(gig.title, 120)}`, `${gig.budget} TNK, due ${due}. ${who}`.trim(),
    note ? cleanText(note, 140) : null, tags || null].filter(Boolean).join('\n');
  const room = 500 - tail.length - 1;
  return (head.length > room ? head.slice(0, room - 1) + '…' : head) + '\n' + tail;
}
