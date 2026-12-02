// The control channel (CLI and MCP tools -> node) keeps multi-byte text intact when it arrives in pieces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveControl, readControl } from '../src/control.mjs';

/** POST a body in small pieces, cut through the middle of multi-byte characters. */
export function postInPieces(port, path, headers, bytes, piece = 1001) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-length': bytes.length, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    (async () => {
      for (let i = 0; i < bytes.length; i += piece) {
        req.write(bytes.subarray(i, i + piece));
        await new Promise(r => setTimeout(r, 2));
      }
      req.end();
    })();
  });
}

test('control requests keep multi-byte text split across chunks', async t => {
  const data = mkdtempSync(join(tmpdir(), 'control-test-'));
  const node = { post: async p => ({ brief: p.brief }) };
  const control = await serveControl(node, { data });
  t.after(async () => { await control.close(); rmSync(data, { recursive: true, force: true }); });
  const brief = 'Résumé ✓ 🚀 中文 '.repeat(400);
  const { port, token } = readControl(data);
  const res = await postInPieces(port, '/', { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    Buffer.from(JSON.stringify({ method: 'post', params: { brief } })));
  assert.equal(res.status, 200);
  assert.equal(res.json.result.brief, brief);
});
