// Money consent: the caller must pass the exact TNK amount the user approved (confirmTnk), checked against what the
// call would really move, shown as the full cost. Shared by the MCP tools and the owner dashboard.
import { units, tnk } from './board.mjs';
import { feeUnits, feeRecipientFor } from './fee.mjs';

const sameAmount = (a, b) => {
  try { return units(String(a)) === units(String(b)); } catch { return false; }
};

/** Check confirmTnk against the full amount the tool would actually move. */
export async function checkConsent(call, method, args) {
  if (!['award', 'accept', 'refund', 'rule'].includes(method)) return;
  if (method === 'rule' && args.decision !== 'worker') return; // a ruling for the client moves nothing
  if (args.confirmTnk === undefined) throw new Error('This tool moves TNK. Show the full cost to the user and pass the approved amount as confirmTnk.');
  let expected;
  if (method === 'award') {
    // The full cost: the escrow (price + platform fee) plus the network fee to send the lock.
    const quote = await call('awardQuote', { gig: args.gig, bid: args.bid, ...(args.arbiter !== undefined && { arbiter: args.arbiter }) });
    expected = quote.grandTotalTnk ?? quote.totalTnk;
  } else {
    const gig = await call('get', { gig: args.gig });
    const amount = gig.award?.amount;
    if (method === 'refund' && amount) {
      // A refund returns the principal and the platform fee that rode in the escrow with it.
      const fee = feeRecipientFor(gig.client) ? feeUnits(units(amount)) : 0n;
      expected = tnk(units(amount) + fee);
    } else {
      expected = amount; // accept, or rule for the worker: the worker is paid the awarded price
    }
  }
  if (!expected) throw new Error('Nothing to move for this gig.');
  if (!sameAmount(args.confirmTnk, expected)) {
    throw new Error(`confirmTnk ${args.confirmTnk} does not match the ${expected} TNK this would move. Ask the user again.`);
  }
}
