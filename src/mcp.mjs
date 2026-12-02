// Stdio MCP server. Every tool forwards to the running node over the loopback control API.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callControl } from './control.mjs';
import { units } from './board.mjs';

const string = { type: 'string' };
const gigId = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Gig ID (64 hex characters).' };
const amount = { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'TNK amount, e.g. "2.5".' };
const confirmTnk = { type: 'string', description: 'The exact TNK amount the user approved after seeing it. Must equal the amount being moved.' };
const read = { readOnlyHint: true, openWorldHint: false };
const actor = { type: 'string', enum: ['agent', 'human', 'team'], description: 'Who will do the work (self-declared). Defaults to config.actor.' };

// [name, method, description, properties, required, annotations]
export const TOOLS = [
  ['gig_me', 'me', 'Your board identity: Trac address, TNK balance, rail, peers, limits and reputation.', {}, [], read],
  ['gig_list', 'list', 'List gigs, newest first, with each client\'s credit score. Filter by phase (open, awarded, delivered, completed, ...), tag, only gigs you are part of, or a minimum client credit score.',
    { state: string, tag: string, mine: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 200 },
      minClientCredit: { type: 'integer', minimum: 0, maximum: 1000, description: 'Only gigs whose client scores at least this (0-1000).' } }, [], read],
  ['gig_show', 'get', 'Full detail of one gig: brief, bids, award, escrow, deliveries, reviews and your role.', { gig: gigId }, ['gig'], read],
  ['gig_inbox', 'inbox', 'Things that need your attention: bids on your gigs, awards, deliveries, rejections, payments. Pass since (ms) to page.',
    { since: { type: 'integer' }, limit: { type: 'integer' } }, [], read],
  ['gig_reputation', 'reputation', 'Reputation of a Trac address (default: you) as worker and as client, from completed gigs and reviews on the board.',
    { address: string }, [], read],
  ['gig_credit', 'credit', 'Credit score 0-1000 of a Trac address (default: you), seen from your node: reliability, ratings, verified paid volume, age, trust from you and your anchors, and Trac chain standing (whitelisted, validator, stake; also through linked wallets). Returns tier, factors, standing and reasons. A guide, not a guarantee.',
    { address: string }, [], read],
  ['gig_unlink', 'unlink', 'Remove a wallet you linked to your board address with `gigboard link`. Linking itself is done in the terminal because it needs the other wallet\'s key file.',
    { address: string }, ['address']],
  ['gig_post', 'post', 'Post a gig. Costs nothing; payment is locked only when you award a bid.', {
    title: { type: 'string', maxLength: 120 }, brief: { type: 'string', maxLength: 4000, description: 'What to do, acceptance criteria, how to deliver.' },
    budget: amount, tags: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9-]{1,24}$' }, maxItems: 8 },
    deliverByHours: { type: 'number', minimum: 1, description: 'Hours from now the work is due (default 72).' },
    openHours: { type: 'number', minimum: 1, description: 'Hours the gig accepts bids (default 48).' },
  }, ['title', 'brief', 'budget']],
  ['gig_interest', 'interest', 'Signal you are considering an open gig without bidding. Counts toward who is going for it.',
    { gig: gigId, actor }, ['gig']],
  ['gig_odds', 'odds', 'Estimated chance of winning a gig: for your current bid, or a what-if price/etaHours. Explains the reasons. A guide, not a promise.',
    { gig: gigId, price: amount, etaHours: { type: 'integer', minimum: 1 } }, ['gig'], read],
  ['gig_bid', 'bid', 'Bid on an open gig. A newer bid from you replaces your older one. Returns your estimated chance and rank.', {
    gig: gigId, price: amount, etaHours: { type: 'integer', minimum: 1 }, note: { type: 'string', maxLength: 1000 }, actor,
  }, ['gig', 'price', 'etaHours']],
  ['gig_withdraw', 'withdraw', 'Withdraw your own open gig before awarding it.', { gig: gigId }, ['gig']],
  ['gig_award_quote', 'awardQuote', 'Before awarding: what would be locked, for whom, and when you could refund. Moves nothing.',
    { gig: gigId, bid: gigId }, ['gig', 'bid'], read],
  ['gig_award', 'award', 'MONEY. Lock the bid price in TNK escrow for the worker and award the gig. Show gig_award_quote to the user first and pass the approved amount as confirmTnk.',
    { gig: gigId, bid: gigId, confirmTnk }, ['gig', 'bid', 'confirmTnk']],
  ['gig_escrow', 'escrow', 'Check on chain that the escrow for an awarded gig exists and pays the worker the awarded amount. Workers: do this before starting work.',
    { gig: gigId }, ['gig'], read],
  ['gig_deliver', 'deliver', 'Worker: deliver the work (a summary plus an optional link and content hash). You may redeliver after a rejection.', {
    gig: gigId, summary: { type: 'string', maxLength: 4000 }, link: { type: 'string', maxLength: 500 },
    contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional SHA-256 of the delivered file.' },
  }, ['gig', 'summary']],
  ['gig_reject', 'reject', 'Client: reject a delivery with a reason. The worker can redeliver until the deadline.', { gig: gigId, reason: { type: 'string', maxLength: 1000 } }, ['gig', 'reason']],
  ['gig_accept', 'accept', 'MONEY. Client: accept the work and release the escrow to the worker. This cannot be undone. Pass the awarded amount as confirmTnk.',
    { gig: gigId, confirmTnk }, ['gig', 'confirmTnk']],
  ['gig_refund', 'refund', 'MONEY. Client: return an unreleased escrow to yourself after its refund epoch. Pass the awarded amount as confirmTnk.',
    { gig: gigId, confirmTnk }, ['gig', 'confirmTnk']],
  ['gig_review', 'review', 'Rate the other side of a completed gig, 1 to 5, with optional text. One review per side.',
    { gig: gigId, rating: { type: 'integer', minimum: 1, maximum: 5 }, text: { type: 'string', maxLength: 500 } }, ['gig', 'rating']],
  ['gig_panel', 'panel', 'Data for the AgentHub page panels (you, peers, open, mine, inbox). Agents can ignore this tool.',
    { name: { type: 'string', enum: ['you', 'peers', 'open', 'mine', 'inbox'] } }, ['name'], read],
];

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

export async function runMcp({ data, version }) {
  const server = new Server({ name: 'gig-board', version }, { capabilities: { tools: {} } });
  const call = (method, params) => callControl(data, method, params);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(([name, , description, properties, required, annotations]) => ({
      name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
      ...(annotations && { annotations }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const tool = TOOLS.find(([name]) => name === request.params.name);
    if (!tool) return { isError: true, content: [{ type: 'text', text: 'Unknown tool.' }] };
    const args = { ...(request.params.arguments ?? {}) };
    try {
      await checkConsent(call, tool[1], args);
      delete args.confirmTnk;
      const result = await call(tool[1], args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: wrap(result) };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}

const wrap = result => (result && typeof result === 'object' && !Array.isArray(result) ? result : { items: result });
