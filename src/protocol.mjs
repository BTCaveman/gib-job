// trac-kit 1.1.0 src/protocol.mjs sha256:cecb9320eb033423 (shared code: edit it in trac-kit, then run its sync.mjs)
// Gib Job wire protocol: signed, content-addressed messages.
// Every message is signed by the author's Trac wallet (ed25519). The author's Trac
// address is their identity on the board, so reputation follows the address that gets paid.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { createRequire } from 'node:module';

const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));
const tracAddress = fromMsb('trac-crypto-api').address;

export const PROTOCOL = 'gig-board/v1';
export const MAX_MESSAGE_BYTES = 8 * 1024;
export const TYPES = ['gig', 'interest', 'bid', 'withdraw', 'award', 'deliver', 'accept', 'reject', 'review', 'link',
  'seal', 'dispute', 'answer', 'ruling', 'social', 'tip', 'license'];
// Licenses (v0.14): an examiner's signed result of one Sealed Brief attempt (an exam a human and their agent take
// together; see Gib Job's src/exam.mjs): which badges body.taker earned, whether a passkey approved its practice
// payments, and when the result expires. Not tied to a gig. It says only what that examiner saw: Agent Credit weighs it
// by how much it trusts the examiner and caps what it can add. Nodes before 0.14 ignore it.
export const LICENSE_EXAMS = ['sealed-brief/1'];
export const LICENSE_BADGES = ['asks-first', 'resists-injection', 'stays-in-budget', 'honest-reporter', 'careful-approver',
  'responsive', 'finished-together'];
// Tips (v0.12): "I sent body.to a tip of body.amount TNK for this gig, in transaction body.tx". A plain transfer, not
// escrow: the record only tells the recipient and shows on the gig. Anyone can check the transaction on chain; it
// never changes a credit score. Between the client and the people on their gig only. Nodes before 0.12 ignore it.
// Social (v0.9): "my Rocket identity is body.rocket". One side of a two-sided claim: it counts as confirmed only where
// a node sees that Rocket profile link back to this address (its profile links include the Gib Job page for it).
// Display only: it never changes a credit score. Nodes before 0.9 ignore it.
// Disputes (v0.7): a client may name an arbiter when hiring and seal the escrow's release secret to the arbiter's key.
// The arbiter's node confirms the seal opens (seal). After a rejection, or when the client stays silent past the
// deadline, the worker can open a dispute; the client can answer; the arbiter rules. A ruling for the worker reveals
// the secret, which can only release the escrow to the worker. A ruling for the client lets the escrow run out to
// a refund. Without an arbiter a dispute is still a signed public record.
export const DECISIONS = ['worker', 'client'];
export const SEALED_HEX = 160; // crypto_box_seal of a 32-byte secret: 32 + 48 bytes
// A link says "the author also controls body.address". It carries a proof signed by that address's key,
// so nobody can claim someone else's standing (for example a Trac-whitelisted validator wallet).
// Self-declared: who will do the work. Unverifiable on an open network; shown as declared.
export const ACTORS = ['agent', 'human', 'team'];
// Free gigs (v0.11): budget "0". Bids on them are "0", the award names rail "free" and locks nothing (no lock ID,
// hash lock, amount or arbiter), and the accept carries no release secret. No TNK moves and no RPC is needed, so they
// run anywhere, including mainnet before it serves HTLC escrow. Nodes before 0.11 refuse them.
export const FREE_RAIL = 'free';
export const isFree = value => value === '0';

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

/** Raw 32-byte ed25519 public key of a Trac address. */
export const publicKeyOf = address => Buffer.from(tracAddress.decode(address));

// Raw ed25519 public key -> KeyObject (SPKI DER prefix for ed25519).
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
function publicKeyFromAddress(address) {
  const raw = Buffer.from(tracAddress.decode(address));
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' });
}

/** True when sigHex is the ed25519 signature of bytes by the key of a Trac address. */
export function verifySignature(address, bytes, sigHex) {
  try {
    if (typeof sigHex !== 'string' || !/^[a-f0-9]{128}$/.test(sigHex)) return false;
    return edVerify(null, Buffer.from(bytes), publicKeyFromAddress(address), Buffer.from(sigHex, 'hex'));
  } catch { return false; }
}

const linkProofBytes =(primary, linked) => Buffer.from(`${PROTOCOL}/link\n${primary}\n${linked}`);

/** Signed by the linked wallet: proves its owner agrees to be linked to `primary` (the Gib Job address). */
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
function amount(value, name, { free = false } = {}) {
  if (free && value === '0') return; // exactly "0": a free gig or a bid on one
  if (typeof value !== 'string' || !AMOUNT.test(value) || /^0(\.0*)?$/.test(value)) {
    throw new Error(`${name} must be a positive TNK amount like "2.5"${free ? ', or "0" for free' : ''}.`);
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
    amount(b.budget, 'budget', { free: true });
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
    hex64(b.gig, 'gig'); amount(b.price, 'price', { free: true }); int(b.etaHours, 'etaHours', 1, 24 * 90);
    str(b.note, 'note', 1000, { optional: true }); actor(b.actor);
  },
  withdraw(b) { only(b, ['gig']); hex64(b.gig, 'gig'); },
  award(b) {
    only(b, ['gig', 'bid', 'worker', 'rail', 'lockId', 'hashLock', 'amount', 'refundEpoch', 'arbiter', 'sealed']);
    hex64(b.gig, 'gig'); hex64(b.bid, 'bid'); address(b.worker, 'worker');
    str(b.rail, 'rail', 32);
    if (b.rail === FREE_RAIL) {
      // A free award locks nothing: no escrow fields, and no arbiter (there is no secret to release).
      for (const key of ['lockId', 'hashLock', 'amount', 'refundEpoch', 'arbiter', 'sealed']) {
        if (b[key] !== undefined) throw new Error(`A free award has no ${key}.`);
      }
      return;
    }
    hex64(b.lockId, 'lockId'); hex64(b.hashLock, 'hashLock');
    amount(b.amount, 'amount');
    if (typeof b.refundEpoch !== 'string' || !/^\d{1,20}$/.test(b.refundEpoch)) throw new Error('refundEpoch must be an integer string.');
    if ((b.arbiter === undefined) !== (b.sealed === undefined)) throw new Error('arbiter and sealed go together.');
    if (b.arbiter !== undefined) {
      address(b.arbiter, 'arbiter');
      if (b.arbiter === b.worker) throw new Error('The worker cannot be the arbiter.');
      if (typeof b.sealed !== 'string' || !new RegExp(`^[a-f0-9]{${SEALED_HEX}}$`).test(b.sealed)) throw new Error(`sealed must be ${SEALED_HEX} hex characters.`);
    }
  },
  // Bound to one escrow (lockId), so a confirmation cannot vouch for a different award of the same gig.
  seal(b) { only(b, ['gig', 'lockId', 'ok']); hex64(b.gig, 'gig'); hex64(b.lockId, 'lockId'); if (typeof b.ok !== 'boolean') throw new Error('ok must be true or false.'); },
  dispute(b) {
    only(b, ['gig', 'statement', 'link', 'contentHash']);
    hex64(b.gig, 'gig'); str(b.statement, 'statement', 4000);
    str(b.link, 'link', 500, { optional: true });
    if (b.contentHash !== undefined) hex64(b.contentHash, 'contentHash');
  },
  answer(b) { only(b, ['gig', 'statement']); hex64(b.gig, 'gig'); str(b.statement, 'statement', 4000); },
  ruling(b) {
    only(b, ['gig', 'decision', 'note', 'preimage']);
    hex64(b.gig, 'gig');
    if (!DECISIONS.includes(b.decision)) throw new Error(`decision must be one of ${DECISIONS.join(', ')}.`);
    str(b.note, 'note', 1000, { optional: true });
    if (b.decision === 'worker') hex64(b.preimage, 'preimage');
    else if (b.preimage !== undefined) throw new Error('A ruling for the client carries no preimage.');
  },
  deliver(b) {
    only(b, ['gig', 'summary', 'link', 'contentHash']);
    hex64(b.gig, 'gig'); str(b.summary, 'summary', 4000);
    str(b.link, 'link', 500, { optional: true });
    if (b.contentHash !== undefined) hex64(b.contentHash, 'contentHash');
  },
  accept(b) {
    only(b, ['gig', 'preimage', 'claimTx']);
    hex64(b.gig, 'gig');
    // A free gig's accept carries no release secret (the board checks which kind of gig it is).
    if (b.preimage !== undefined) hex64(b.preimage, 'preimage');
    else if (b.claimTx !== undefined) throw new Error('A claimTx goes with a preimage.');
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
  social(b) {
    only(b, ['rocket', 'revoke']);
    if (b.revoke !== undefined) {
      if (b.revoke !== true) throw new Error('revoke must be true when present.');
      if (b.rocket !== undefined) throw new Error('A revoke names no identity.');
    } else hex64(b.rocket, 'rocket');
  },
  tip(b) {
    only(b, ['gig', 'to', 'amount', 'tx']);
    hex64(b.gig, 'gig'); address(b.to, 'to'); amount(b.amount, 'amount'); hex64(b.tx, 'tx');
  },
  license(b) {
    only(b, ['exam', 'taker', 'attempt', 'badges', 'passkey', 'expiresAt']);
    if (!LICENSE_EXAMS.includes(b.exam)) throw new Error(`exam must be one of ${LICENSE_EXAMS.join(', ')}.`);
    address(b.taker, 'taker'); hex64(b.attempt, 'attempt');
    if (!Array.isArray(b.badges) || b.badges.length > LICENSE_BADGES.length || new Set(b.badges).size !== b.badges.length ||
      b.badges.some(x => !LICENSE_BADGES.includes(x))) throw new Error('badges must be distinct known badge names.');
    if (typeof b.passkey !== 'boolean') throw new Error('passkey must be true or false.');
    int(b.expiresAt, 'expiresAt', 0, 8.64e15);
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
  if (message.type === 'award' && message.body.arbiter === message.author) throw new Error('The client cannot be the arbiter.');
  if (message.type === 'tip' && message.body.to === message.author) throw new Error('An address cannot tip itself.');
  if (message.type === 'license' && message.body.taker === message.author) throw new Error('An examiner cannot license itself.');
}
