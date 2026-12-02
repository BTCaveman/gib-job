// Money consent: the caller must pass the exact TNK amount the user approved (confirmTnk), checked against what the
// call would really move. Shared by the MCP tools and the owner dashboard.
import { units } from './board.mjs';

const sameAmount = (a, b) => {
  try { return units(String(a)) === units(String(b)); } catch { return false; }
};

/** Check confirmTnk against the amount the tool would actually move. */
export async function checkConsent(call, method, args) {
  if (!['award', 'accept', 'refund'].includes(method)) return;
  if (args.confirmTnk === undefined) throw new Error('This tool moves TNK. Show the amount to the user and pass the approved amount as confirmTnk.');
  const expected = method === 'award'
    ? (await call('awardQuote', { gig: args.gig, bid: args.bid })).amountTnk
    : (await call('get', { gig: args.gig })).award?.amount;
  if (!expected) throw new Error('Nothing to move for this gig.');
  if (!sameAmount(args.confirmTnk, expected)) {
    throw new Error(`confirmTnk ${args.confirmTnk} does not match the ${expected} TNK this would move. Ask the user again.`);
  }
}
