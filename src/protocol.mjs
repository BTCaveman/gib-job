// Gig Board wire protocol: signed, content-addressed messages.
// Every message is signed by the author's Trac wallet (ed25519). The author's Trac
// address is their identity on the board, so reputation follows the address that gets paid.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { createRequire } from 'node:module';

const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));
const tracAddress = fromMsb('trac-crypto-api').address;

export const PROTOCOL = 'gig-board/v1';
export const MAX_MESSAGE_BYTES = 8 * 1024;
export const TYPES = ['gig', 'interest', 'bid', 'withdraw', 'award', 'deliver', 'accept', 'reject', 'review', 'link'];
// A link says "the author also controls body.address". It carries a proof signed by that address's key,
// so nobody can claim someone else's standing (for example a Trac-whitelisted validator wallet).
// Self-declared: who will do the work. Unverifiable on an open network; shown as declared.
export const ACTORS = ['agent', 'human', 'team'];

const HEX64 = /^[a-f0-9]{64}$/;
const AMOUNT = /^(0|[1-9]\d{0,11})(\.\d{1,18})?$/;
const ADDRESS = /^[a-z]{1,16}1[02-9ac-hj-np-z]{20,100}$/;
export const isAddress = value => typeof value === 'string' && ADDRESS.test(value);

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export const sha256 = data => createHash('sha256').update(data).digest('hex');

function unsigned(message) {
  const { sig, id, ...rest } = message;
  return rest;
}

function signingBytes(message) {
  return Buffer.from(PROTOCOL + '\n' + canonical(unsigned(message)));
}

export function messageId(message) {
  return sha256(canonical(unsigned(message)));
}

// Raw ed25519 public key -> KeyObject (SPKI DER prefix for ed25519).
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
function publicKeyFromAddress(address) {
  const raw = Buffer.from(tracAddress.decode(address));
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' });
}

const linkProofBytes = (primary, linked) => Buffer.from(`${PROTOCOL}/link\n${primary}\n${linked}`);

/** Signed by the linked wallet: proves its owner agrees to be linked to `primary` (the Gig Board address). */
export function signLinkProof(linkedWallet, primary) {
  address(primary, 'primary');
  return Buffer.from(linkedWallet.sign(linkProofBytes(primary, linkedWallet.address))).toString('hex');
}

export function verifyLinkProof(primary, linked, proof) {
  try {
    return edVerify(null, linkProofBytes(primary, linked), publicKeyFromAddress(linked), Buffer.from(proof, 'hex'));
  } catch { return false; }
}

/** Sign a new message with a trac-wallet instance. */
export function signMessage(wallet, type, body, at = Date.now()) {
  const message = { v: 1, type, author: wallet.address, at, body };
  validateShape(message);
  message.sig = Buffer.from(wallet.sign(signingBytes(message))).toString('hex');
  message.id = messageId(message);
  return message;
}

/** Verify signature, id and body shape. Returns the message with a recomputed id, or throws. */
export function verifyMessage(input) {
  if (!input || typeof input !== 'object') throw new Error('Not a message.');
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_MESSAGE_BYTES) throw new Error('Message too large.');
  const message = { v: input.v, type: input.type, author: input.author, at: input.at, body: input.body, sig: input.sig };
  validateShape(message);
  if (typeof message.sig !== 'string' || !/^[a-f0-9]{128}$/.test(message.sig)) throw new Error('Bad signature format.');
  let ok = false;
  try {
    ok = edVerify(null, signingBytes(message), publicKeyFromAddress(message.author), Buffer.from(message.sig, 'hex'));
  } catch { ok = false; }
  if (!ok) throw new Error('Signature does not match the author.');
  if (message.type === 'link' && !message.body.revoke && !verifyLinkProof(message.author, message.body.address, message.body.proof)) {
    throw new Error('Link proof is not signed by the linked address.');
  }
  message.id = messageId(message);
  if (input.id !== undefined && input.id !== message.id) throw new Error('Message id mismatch.');
  return message;
}

function str(value, name, max, { optional = false, min = 1 } = {}) {
  if (value === undefined && optional) return;
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new Error(`${name} must be text of ${min}-${max} characters.`);
  }
}
function int(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer ${min}-${max}.`);
}
function amount(value, name) {
  if (typeof value !== 'string' || !AMOUNT.test(value) || /^0(\.0*)?$/.test(value)) {
    throw new Error(`${name} must be a positive TNK amount like "2.5".`);
  }
}
function hex64(value, name) {
  if (typeof value !== 'string' || !HEX64.test(value)) throw new Error(`${name} must be 64 lowercase hex characters.`);
}
function address(value, name) {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new Error(`${name} must be a Trac address.`);
  try { tracAddress.decode(value); } catch { throw new Error(`${name} must be a Trac address.`); }
}
function actor(value) {
  if (value !== undefined && !ACTORS.includes(value)) throw new Error(`actor must be one of ${ACTORS.join(', ')}.`);
}
function only(body, keys) {
  for (const key of Object.keys(body)) if (!keys.includes(key)) throw new Error(`Unknown field "${key}".`);
}

const BODY = {
  gig(b) {
    only(b, ['title', 'brief', 'budget', 'tags', 'deliverBy', 'expiresAt']);
    str(b.title, 'title', 120);
    str(b.brief, 'brief', 4000);
    amount(b.budget, 'budget');
    if (b.tags !== undefined) {
      if (!Array.isArray(b.tags) || b.tags.length > 8) throw new Error('tags must be up to 8 items.');
      for (const tag of b.tags) if (typeof tag !== 'string' || !/^[a-z0-9-]{1,24}$/.test(tag)) throw new Error('tags are lowercase words.');
    }
    int(b.deliverBy, 'deliverBy', 0, 8.64e15);
    int(b.expiresAt, 'expiresAt', 0, 8.64e15);
  },
  interest(b) {
    only(b, ['gig', 'actor']);
    hex64(b.gig, 'gig'); actor(b.actor);
  },
  bid(b) {
    only(b, ['gig', 'price', 'etaHours', 'note', 'actor']);
    hex64(b.gig, 'gig'); amount(b.price, 'price'); int(b.etaHours, 'etaHours', 1, 24 * 90);
    str(b.note, 'note', 1000, { optional: true }); actor(b.actor);
  },
  withdraw(b) { only(b, ['gig']); hex64(b.gig, 'gig'); },
  award(b) {
    only(b, ['gig', 'bid', 'worker', 'rail', 'lockId', 'hashLock', 'amount', 'refundEpoch']);
    hex64(b.gig, 'gig'); hex64(b.bid, 'bid'); address(b.worker, 'worker');
    str(b.rail, 'rail', 32); hex64(b.lockId, 'lockId'); hex64(b.hashLock, 'hashLock');
    amount(b.amount, 'amount');
    if (typeof b.refundEpoch !== 'string' || !/^\d{1,20}$/.test(b.refundEpoch)) throw new Error('refundEpoch must be an integer string.');
  },
  deliver(b) {
    only(b, ['gig', 'summary', 'link', 'contentHash']);
    hex64(b.gig, 'gig'); str(b.summary, 'summary', 4000);
    str(b.link, 'link', 500, { optional: true });
    if (b.contentHash !== undefined) hex64(b.contentHash, 'contentHash');
  },
  accept(b) {
    only(b, ['gig', 'preimage', 'claimTx']);
    hex64(b.gig, 'gig'); hex64(b.preimage, 'preimage');
    if (b.claimTx !== undefined) hex64(b.claimTx, 'claimTx');
  },
  reject(b) { only(b, ['gig', 'reason']); hex64(b.gig, 'gig'); str(b.reason, 'reason', 1000); },
  link(b) {
    only(b, ['address', 'proof', 'revoke']);
    address(b.address, 'address');
    if (b.revoke !== undefined) {
      if (b.revoke !== true) throw new Error('revoke must be true when present.');
      if (b.proof !== undefined) throw new Error('A revoke carries no proof.');
    } else if (typeof b.proof !== 'string' || !/^[a-f0-9]{128}$/.test(b.proof)) throw new Error('proof must be a 128-hex signature.');
  },
  review(b) {
    only(b, ['gig', 'rating', 'text']);
    hex64(b.gig, 'gig'); int(b.rating, 'rating', 1, 5); str(b.text, 'text', 500, { optional: true });
  },
};

export function validateShape(message) {
  if (message.v !== 1) throw new Error('Unsupported message version.');
  if (!TYPES.includes(message.type)) throw new Error('Unknown message type.');
  address(message.author, 'author');
  int(message.at, 'at', 0, 8.64e15);
  if (!message.body || typeof message.body !== 'object' || Array.isArray(message.body)) throw new Error('Missing body.');
  BODY[message.type](message.body);
  if (message.type === 'link' && message.body.address === message.author) throw new Error('An address cannot link to itself.');
}
