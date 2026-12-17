// Gib Job platform fee: 0.25% of every paid gig, added on top of the price by the client.
//
// It rides on Trac's native HTLC escrow: the lock carries a fee amount and a fee recipient next to the worker's
// amount. On claim the worker gets the full price and the fee goes to the recipient in the same transaction; on a
// refund the client gets both back. So the fee is paid only when work is paid.
//
// Gib Job is open source and peer to peer, so nothing can force a modified client to add the fee. Honest nodes flag
// an escrow without it: the worker's escrow check warns, and the payment counts as unverified for credit scores.
// Shared by Gib Job and Agent Credit (keep the copies identical).

export const FEE_BPS = 25n; // basis points: 25 / 10,000 = 0.25%
const BPS = 10_000n;

// Fee recipients per Trac address prefix (one for each network). Both are the same Gib Job fee key: testtrac1… on
// testnet and its trac1… address on mainnet (real TNK, used only when a node runs with network "mainnet").
export const FEE_RECIPIENTS = Object.freeze({
  testtrac: 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt',
  trac: 'trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7',
});

// The fee key used up to 0.13.1. Escrows from clients that have not updated yet still pay it: accepted, not flagged.
export const LEGACY_FEE_RECIPIENTS = Object.freeze({
  testtrac: 'testtrac12807lj04yzqk8sj9p93nheu0me4w4j9g34nzvu9k846kjguunh4qxahenx',
  trac: 'trac12807lj04yzqk8sj9p93nheu0me4w4j9g34nzvu9k846kjguunh4qeaeymn',
});

export const feePercent = () => `${Number(FEE_BPS) / 100}%`;

/** Fee recipient for the network an address belongs to, or null when there is none. */
export function feeRecipientFor(address) {
  const prefix = /^([a-z]{1,16})1/.exec(address ?? '')?.[1];
  return (prefix && FEE_RECIPIENTS[prefix]) ?? null;
}

/** Fee in base units (18 decimals) for a price in base units: 0.25%, rounded down, at least 1 unit. */
export function feeUnits(priceUnits) {
  if (typeof priceUnits !== 'bigint' || priceUnits <= 0n) return 0n;
  const fee = priceUnits * FEE_BPS / BPS;
  return fee > 0n ? fee : 1n;
}

/**
 * Problems with the platform fee of an on-chain escrow, for a price in base units. Empty when the fee is right.
 * `onChain.additionalFeeAmount` is in base units (as the Trac RPC reports it); `client` is the locker's address.
 */
export function feeProblems(onChain, priceUnits, client) {
  const recipient = feeRecipientFor(client);
  if (!recipient) return [];
  const raw = onChain?.additionalFeeAmount;
  const paid = typeof raw === 'string' && /^\d{1,40}$/.test(raw) ? BigInt(raw) : 0n;
  if (paid === 0n) return [`No ${feePercent()} Gib Job fee in this escrow.`];
  const problems = [];
  const to = onChain.additionalFeeRecipientAddress;
  const legacy = LEGACY_FEE_RECIPIENTS[/^([a-z]{1,16})1/.exec(client ?? '')?.[1]];
  if (to !== recipient && to !== legacy) problems.push('The escrow fee goes to an address that is not Gib Job\'s.');
  if (paid < feeUnits(priceUnits)) problems.push(`The escrow fee is below Gib Job's ${feePercent()}.`);
  return problems;
}
