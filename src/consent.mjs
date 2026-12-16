// Money consent: the caller must pass the exact TNK amount the user approved (confirmTnk), checked against what the
// call would really move, shown as the full cost. Shared by the MCP tools and the owner dashboard.
import { units } from './board.mjs';

const sameAmount = (a, b) => {
  try { return units(String(a)) === units(String(b)); } catch { return false; }
};

/** Check confirmTnk against the full amount the tool would actually move. */
export async function checkConsent(call, method, args) {
  if (!['award', 'accept', 'refund', 'rule', 'tip'].includes(method)) return;
  if (method === 'rule' && args.decision !== 'worker') return; // a ruling for the client moves nothing
  // A free gig moves no TNK at all (award, accept), so there is nothing to confirm. Refunding one fails on its own.
  if (method === 'award' || method === 'accept') {
    const gig = await call('get', { gig: args.gig });
    if (gig?.free) return;
  }
  if (args.confirmTnk === undefined) throw new Error('This tool moves TNK. Show the full cost to the user and pass the approved amount as confirmTnk.');
  let expected;
  if (method === 'tip') {
    // The tip plus the network fee to send it. A tip cannot be refunded.
    expected = (await call('tipQuote', { to: args.to, amount: args.amount, ...(args.gig !== undefined && { gig: args.gig }) })).totalTnk;
  } else if (method === 'award') {
    // The full cost: the escrow (price + platform fee) plus the network fee to send the lock.
    const quote = await call('awardQuote', { gig: args.gig, bid: args.bid, ...(args.arbiter !== undefined && { arbiter: args.arbiter }) });
    expected = quote.grandTotalTnk ?? quote.totalTnk;
  } else if (method === 'refund') {
    // Everything the refund returns: the award lock with its platform fee, plus any earlier lock kept as stale.
    expected = (await call('refundQuote', { gig: args.gig })).refundTnk;
  } else {
    const gig = await call('get', { gig: args.gig });
    expected = gig.award?.amount; // accept, or rule for the worker: the worker is paid the awarded price
  }
  if (!expected) throw new Error('Nothing to move for this gig.');
  if (!sameAmount(args.confirmTnk, expected)) {
    throw new Error(`confirmTnk ${args.confirmTnk} does not match the ${expected} TNK this would move. Ask the user again.`);
  }
}
