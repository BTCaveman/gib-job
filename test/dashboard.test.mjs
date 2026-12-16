// Owner dashboard server: sign-in, session, host and CSP rules. Shared by Gib Job and Agent Credit (keep in sync).
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveDashboard, hubEmbedder } from '../src/dashboard.mjs';

function raw(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function setup(t, api = { echo: async p => ({ got: p }) }, { embedder = null, files } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'dash-test-'));
  const ui = join(data, 'ui');
  mkdirSync(ui);
  writeFileSync(join(ui, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(ui, 'core.js'), 'export {}');
  const dash = await serveDashboard({ data, port: 0, uiDir: ui, api, info: { name: 'Test' }, embedder, files });
  t.after(async () => { await dash.close(); rmSync(data, { recursive: true, force: true }); });
  const signIn = async () => {
    const { url } = dash.ticket();
    const res = await raw(dash.port, new URL(url).pathname + new URL(url).search);
    assert.equal(res.status, 302);
    return res.headers.location.split('#s=')[1];
  };
  const call = (token, name, params = {}, headers = {}) => raw(dash.port, '/api/' + name, {
    method: 'POST', body: JSON.stringify(params),
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }), ...headers },
  });
  return { dash, data, signIn, call };
}

test('a sign-in link works once and starts a session', async t => {
  const { dash, signIn, call } = await setup(t);
  const { url, expiresIn } = dash.ticket();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/auth\?ticket=/);
  assert.equal(expiresIn, 60);
  const path = new URL(url).pathname + new URL(url).search;
  const first = await raw(dash.port, path);
  assert.equal(first.status, 302);
  assert.match(first.headers.location, /^\/#s=[A-Za-z0-9_-]{40,}$/);
  assert.equal(first.headers['set-cookie'], undefined, 'no cookies: nothing for other sites to ride on');
  assert.equal((await raw(dash.port, path)).status, 401, 'a used ticket is refused');
  assert.equal((await raw(dash.port, '/auth?ticket=made-up')).status, 401);
  const token = await signIn();
  const res = await call(token, 'echo', { a: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.result, { got: { a: 1 } });
});

test('api calls need a session, POST and JSON', async t => {
  const { signIn, call, dash } = await setup(t);
  assert.equal((await call(null, 'echo')).status, 401);
  assert.equal((await call('not-a-session-token-at-all-xxxxxxxx', 'echo')).status, 401);
  const token = await signIn();
  assert.equal((await raw(dash.port, '/api/echo', { headers: { authorization: 'Bearer ' + token } })).status, 405);
  assert.equal((await call(token, 'echo', {}, { 'content-type': 'text/plain' })).status, 415, 'no simple cross-site form posts');
  assert.equal((await call(token, 'nope')).status, 404);
  assert.equal((await call(token, 'constructor')).status, 404, 'only own api names');
  assert.equal((await call(token, 'echo', undefined, {})).status, 200);
});

test('requests for another host name are refused (DNS rebinding)', async t => {
  const { dash, signIn } = await setup(t);
  const token = await signIn();
  for (const host of ['evil.example:' + dash.port, '127.0.0.1:1', 'localhost']) {
    assert.equal((await raw(dash.port, '/', { headers: { host } })).status, 403, host);
    assert.equal((await raw(dash.port, '/api/echo', { method: 'POST', body: '{}', headers: { host, authorization: 'Bearer ' + token, 'content-type': 'application/json' } })).status, 403, host);
  }
  assert.equal((await raw(dash.port, '/', { headers: { host: `localhost:${dash.port}` } })).status, 200);
});

test('pages carry a strict content security policy and only listed files are served', async t => {
  const { dash } = await setup(t);
  const page = await raw(dash.port, '/');
  assert.equal(page.status, 200);
  const csp = page.headers['content-security-policy'];
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'$/, 'standalone: no other page may frame it');
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal((await raw(dash.port, '/core.js')).status, 200);
  assert.equal((await raw(dash.port, '/../package.json')).status, 404);
  assert.equal((await raw(dash.port, '/dashboard-prefs.json')).status, 404);
});

test('preferences round-trip, are private and limited in size', async t => {
  const { signIn, call, data } = await setup(t);
  const token = await signIn();
  assert.deepEqual((await call(token, 'prefs.get')).json.result, {});
  const prefs = { theme: 'midnight', aliases: { testtrac1abc: 'Alice' }, layouts: { overview: [{ id: 'x', size: 6 }] } };
  assert.equal((await call(token, 'prefs.set', { prefs })).status, 200);
  assert.deepEqual((await call(token, 'prefs.get')).json.result, prefs);
  assert.equal(statSync(join(data, 'dashboard-prefs.json')).mode & 0o777, 0o600);
  assert.equal((await call(token, 'prefs.set', { prefs: [1, 2] })).status, 400);
  const big = { blob: 'x'.repeat(60_000) };
  assert.equal((await call(token, 'prefs.set', { prefs: big })).status, 200);
  assert.equal((await call(token, 'prefs.set', { prefs: { blob: 'x'.repeat(70_000) } })).status, 413, 'request body cap');
});

test('api errors come back as 400 with the message', async t => {
  const { signIn, call } = await setup(t, { boom: async () => { throw new Error('nope'); } });
  const token = await signIn();
  const res = await call(token, 'boom');
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'nope');
});

test('multi-byte text survives being split across network chunks', async t => {
  const { signIn, dash } = await setup(t);
  const token = await signIn();
  const text = 'ñé✓🚀中文 '.repeat(400);
  const bytes = Buffer.from(JSON.stringify({ text }));
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: dash.port, path: '/api/echo', method: 'POST', headers: {
      host: `127.0.0.1:${dash.port}`, authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': bytes.length,
    } }, r => { let out = ''; r.setEncoding('utf8'); r.on('data', d => { out += d; }); r.on('end', () => resolve({ status: r.statusCode, json: JSON.parse(out) })); });
    req.on('error', reject);
    (async () => {
      for (let i = 0; i < bytes.length; i += 1001) { req.write(bytes.subarray(i, i + 1001)); await new Promise(r => setTimeout(r, 2)); }
      req.end();
    })();
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.got.text, text);
});

/** AgentHub's own framing check (hub src/page/dashboard.mjs canFrame): HEAD /, every frame-ancestors must name the origin. */
async function hubWouldFrame(port, origin) {
  const res = await raw(port, '/', { method: 'HEAD' });
  const policies = res.headers['content-security-policy']?.split(',') ?? [];
  const ancestors = policies.flatMap(p => p.split(';').map(v => v.trim().split(/\s+/)).filter(parts => parts[0].toLowerCase() === 'frame-ancestors').slice(0, 1));
  return { status: res.status, frameable: ancestors.length ? ancestors.every(parts => parts.includes(origin)) : !res.headers['x-frame-options'] };
}

test('AgentHub can frame the dashboard: its exact origin is named in frame-ancestors', async t => {
  const origin = 'http://127.0.0.1:4317';
  const { dash } = await setup(t, undefined, { embedder: origin });
  assert.deepEqual(await hubWouldFrame(dash.port, origin), { status: 200, frameable: true });
  assert.equal((await hubWouldFrame(dash.port, 'http://127.0.0.1:9999')).frameable, false, 'no other local page');
  const { dash: alone } = await setup(t);
  assert.equal((await hubWouldFrame(alone.port, origin)).frameable, false, 'standalone: not frameable');
});

test('only a loopback http origin is accepted as the AgentHub embedder', () => {
  assert.equal(hubEmbedder('http://127.0.0.1:4317'), 'http://127.0.0.1:4317');
  assert.equal(hubEmbedder('http://localhost:4317'), 'http://localhost:4317');
  for (const bad of [undefined, '', 'https://127.0.0.1:4317', 'http://evil.example:4317', 'http://127.0.0.1:4317/x', "http://127.0.0.1:4317 'unsafe-inline'", 'http://127.0.0.1:99999', '*']) {
    assert.equal(hubEmbedder(bad), null, String(bad));
  }
});

test('file transfer: uploads and downloads need a session; downloads are attachments; only safe images keep their type', async t => {
  const stored = new Map();
  const files = {
    maxBytes: 1000,
    upload: async (name, bytes) => { stored.set(name, bytes); return { name, size: bytes.length }; },
    download: async ({ sha256 }) => sha256 === 'svg' ? { bytes: Buffer.from('<svg onload="x()"/>'), type: 'image/svg+xml', name: 'a.svg' }
      : { bytes: Buffer.from([0x89, 0x50]), type: 'image/png', name: 'pic "1".png' },
  };
  const { dash, signIn } = await setup(t, undefined, { files });
  const up = (token, body, name = 'notes.txt', type = 'application/octet-stream') => raw(dash.port, '/upload', { method: 'POST', body,
    headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name), ...(token && { authorization: 'Bearer ' + token }) } });
  assert.equal((await up(null, 'hi')).status, 401);
  const token = await signIn();
  const ok = await up(token, 'héllo 👋', 'notes 📝.txt');
  assert.equal(ok.status, 200);
  assert.deepEqual(stored.get('notes 📝.txt'), Buffer.from('héllo 👋'));
  assert.equal((await up(token, 'x'.repeat(1001))).status, 413);
  assert.equal((await up(token, 'hi', 'n.txt', 'application/json')).status, 415);
  const down = (token, sha256) => raw(dash.port, '/download', { method: 'POST', body: JSON.stringify({ sha256 }),
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) } });
  assert.equal((await down(null, 'png')).status, 401);
  const png = await down(token, 'png');
  assert.equal(png.headers['content-type'], 'image/png');
  assert.match(png.headers['content-disposition'], /^attachment; filename\*=UTF-8''pic%20%221%22\.png$/);
  assert.match(png.headers['content-security-policy'], /sandbox/);
  const svg = await down(token, 'svg');
  assert.equal(svg.headers['content-type'], 'application/octet-stream', 'SVG is never served as an image');
  assert.equal(svg.headers['x-content-type-options'], 'nosniff');
  const page = await raw(dash.port, '/');
  assert.match(page.headers['content-security-policy'], /img-src 'self' data: blob:/);
});

test('without file transfer the routes do not exist', async t => {
  const { dash, signIn } = await setup(t);
  const token = await signIn();
  const res = await raw(dash.port, '/upload', { method: 'POST', body: 'x', headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer ' + token } });
  assert.equal(res.status, 404);
});
