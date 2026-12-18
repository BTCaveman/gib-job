// Loopback control API between the running node and its CLI / MCP server.
// Bound to 127.0.0.1 with a random bearer token stored in the data folder (0600).
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const controlFile = data => join(data, 'control.json');

export const METHODS = {
  read: ['me', 'list', 'get', 'inbox', 'reputation', 'credit', 'awardQuote', 'refundQuote', 'escrow', 'panel', 'odds', 'social',
    'dmList', 'dmFile', 'tipQuote', 'tips', 'usdPrice', 'usdToTnk', 'agentSpend', 'examPaper', 'licenses'],
  write: ['post', 'interest', 'bid', 'withdraw', 'deliver', 'reject', 'review', 'link', 'unlink', 'dispute', 'answer',
    'share', 'rocketLink', 'rocketUnlink', 'dmSend', 'dmReact', 'dmRead',
    // The agent's side of the Sealed Brief exam. The human's side (start, reply, approve) is only on the owner's page.
    'examAsk', 'examPay', 'examSubmit'],
  money: ['award', 'accept', 'refund', 'rule', 'tip'],
};
const ALLOWED = new Set(Object.values(METHODS).flat());

export async function serveControl(node, { data, onShutdown, extra = {} }) {
  const token = randomBytes(32).toString('base64url');
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, running: true });
    const auth = Buffer.from(req.headers.authorization ?? '');
    const want = Buffer.from('Bearer ' + token);
    if (auth.length !== want.length || !timingSafeEqual(auth, want)) return reply(401, { error: 'Unauthorized.' });
    // Join raw bytes before decoding, so a multi-byte character split across chunks stays intact.
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) return reply(413, { error: 'Request too large.' });
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    let request;
    try { request = JSON.parse(body); } catch { return reply(400, { error: 'Invalid JSON.' }); }
    if (request.method === 'shutdown') {
      reply(200, { stopping: true });
      return onShutdown?.();
    }
    const own = Object.hasOwn(extra, request.method) ? extra[request.method] : null;
    if (!own && !ALLOWED.has(request.method)) return reply(404, { error: 'Unknown method.' });
    // Everything here comes from an agent (MCP tools) or the CLI, so money calls run within the agent spending limits.
    // _agent names the caller; it is only used for those limits.
    const raw = request.params && typeof request.params === 'object' && !Array.isArray(request.params) ? request.params : {};
    const { _agent, ...params } = raw;
    const money = METHODS.money.includes(request.method) && typeof node.agentMoney === 'function';
    try {
      reply(200, { result: await (own ? own(params) : money ? node.agentMoney(request.method, { ...params, _agent }) : node[request.method](params)) });
    } catch (error) {
      reply(400, { error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  writeFileSync(controlFile(data), JSON.stringify({ pid: process.pid, port, token }), { mode: 0o600 });
  return {
    port,
    close: () => new Promise(resolve => {
      try { rmSync(controlFile(data)); } catch {}
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

export function readControl(data) {
  if (!existsSync(controlFile(data))) return null;
  try { return JSON.parse(readFileSync(controlFile(data), 'utf8')); } catch { return null; }
}

export async function callControl(data, method, params = {}, { timeoutMs = 240_000 } = {}) {
  const control = readControl(data);
  if (!control) throw new Error('Gib Job is not running. Start it from AgentHub or run: gibjob start');
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${control.port}/`, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error(`Gib Job did not answer ${method} in time; it may still be working. Check gig_inbox.`);
    throw new Error(`Gib Job is not reachable (${error.cause?.code ?? error.message}). Start it from AgentHub or run: gibjob start`);
  }
  const json = await response.json();
  if (!response.ok) throw new Error(json.error ?? `Control error ${response.status}`);
  return json.result ?? json;
}
