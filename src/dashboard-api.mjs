// Calls the owner dashboard may make. The dashboard is the owner's own page (signed in with a one-time link from
// AgentHub or `gibjob open`), so it can do what the owner can. Money calls still need the exact amount typed back
// (confirmTnk), checked against what the call would move, the same rule the MCP tools follow.
import { checkConsent } from './consent.mjs';

const READ = ['me', 'list', 'get', 'inbox', 'reputation', 'credit', 'odds', 'awardQuote', 'refundQuote', 'escrow'];
const WRITE = ['post', 'interest', 'bid', 'withdraw', 'deliver', 'reject', 'review', 'unlink', 'dispute', 'answer'];
const MONEY = ['award', 'accept', 'refund', 'rule'];

export function dashboardApi(node) {
  const call = (method, params) => node[method](params);
  const api = {};
  for (const m of [...READ, ...WRITE]) api[m] = params => call(m, params);
  for (const m of MONEY) {
    api[m] = async params => {
      const args = { ...params };
      await checkConsent(call, m, args);
      delete args.confirmTnk;
      return call(m, args);
    };
  }
  api.settings = () => {
    const c = node.config;
    return {
      network: c.network, rail: node.rail ? c.rail?.type : null, freeOnly: node.freeOnly, limits: c.limits, reviewWindowHours: c.reviewWindowHours, actor: c.actor,
      arbiter: { enabled: c.arbiter?.enabled === true }, disputeWindowHours: c.disputeWindowHours,
      credit: { anchors: c.credit?.anchors ?? [], minWorkerScore: c.credit?.minWorkerScore ?? 0, minClientScore: c.credit?.minClientScore ?? 0,
        provider: c.credit?.provider, chainRpcUrl: c.credit?.chainRpcUrl ?? null },
      links: node.board.linksOf(node.address),
    };
  };
  api.overview = async () => {
    const me = await node.me();
    const all = node.list({ limit: 1000 });
    const mine = node.list({ mine: true, limit: 1000 });
    return { me, gigs: all, mine, inbox: node.inbox({ limit: 200 }) };
  };
  return api;
}
