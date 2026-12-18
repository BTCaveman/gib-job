// Calls the owner dashboard may make. The dashboard is the owner's own page (signed in with a one-time link from
// AgentHub or `gibjob open`), so it can do what the owner can. Money calls still need the exact amount typed back
// (confirmTnk), checked against what the call would move, the same rule the MCP tools follow.
import { checkConsent } from './consent.mjs';
import { spendLimits } from './spend.mjs';

const READ = ['me', 'list', 'get', 'inbox', 'reputation', 'credit', 'odds', 'awardQuote', 'refundQuote', 'escrow', 'tipQuote', 'tips', 'usdPrice', 'usdToTnk', 'agentSpend'];
const WRITE = ['post', 'interest', 'bid', 'withdraw', 'deliver', 'reject', 'review', 'unlink', 'dispute', 'answer'];
// Direct messages. dmSend from the page attaches files it uploaded (staged), never paths on disk.
const DM = ['dmList', 'dmReact', 'dmRead', 'dmFile'];
const MONEY = ['award', 'accept', 'refund', 'rule', 'tip'];
// The Sealed Brief exam: the human's side lives here (start with the browser's card key and passkey, reply, approve).
const EXAM = ['examHuman', 'examStart', 'examReply', 'examDecide', 'examPaper', 'licenses'];

/** Attachments for direct messages: the owner picks files in the page; received files download as attachments. */
export function dashboardFiles(node) {
  if (!node.dm) return null;
  return {
    maxBytes: node.dm.maxFileBytes,
    upload: (name, bytes) => node.dmStage({ name, bytes }),
    download: ({ sha256 }) => {
      const { bytes, type, name } = node.dm.readFile(sha256);
      return { bytes, type, name };
    },
  };
}

export function dashboardApi(node) {
  const call = (method, params) => node[method](params);
  const api = {};
  for (const m of [...READ, ...WRITE, ...DM, ...EXAM]) api[m] = params => call(m, params);
  api.dmSend = ({ to, text, staged, reply }) => node.dmSend({ to, text, staged, reply });
  for (const m of MONEY) {
    api[m] = async params => {
      const args = { ...params };
      await checkConsent(call, m, args);
      if (m !== 'tip') delete args.confirmTnk; // a tip checks the total again itself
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
      usd: { source: c.usd?.source ?? 'gator' },
      agentSpend: spendLimits(c.agentSpend, String(c.network).split(':')[0]),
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
