#!/usr/bin/env node
// Copy Intercom's sidechannel feature into src/vendor/intercom/ from a checkout of Trac-Systems/intercom.
//   node scripts/vendor-intercom.mjs <intercom checkout> <tag>
// The files stay byte-identical to upstream except for the import rewrites in REWRITES, which point upstream's
// app-relative imports at this package. VENDOR.json records both SHA-256 digests of every file, and
// test/intercom-vendor.test.mjs reverses the rewrites and checks the upstream digest.
// Keep this script identical in gib-job and agent-credit.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILES = ['index.js', 'managed.js', 'channel-options.js', 'pow.js', 'seen.js'];
// [upstream text, vendored text]: every occurrence is replaced, in both directions.
export const REWRITES = [
  ["import Feature from 'trac-peer/src/artifacts/feature.js';", "import Feature from './feature.js';"],
  ["import PeerWallet from 'trac-wallet';", "import PeerWallet from './peer-wallet.js';"],
  ["from '../../node_modules/compact-encoding/index.js';", "from 'compact-encoding';"],
];
export const sha256 = text => createHash('sha256').update(text).digest('hex');
export const vendorText = text => REWRITES.reduce((t, [from, to]) => t.split(from).join(to), text);
export const upstreamText = text => REWRITES.reduce((t, [from, to]) => t.split(to).join(from), text);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [checkout, tag] = process.argv.slice(2);
  if (!checkout || !tag) throw new Error('Usage: node scripts/vendor-intercom.mjs <intercom checkout> <tag>');
  const commit = execFileSync('git', ['-C', checkout, 'rev-parse', `${tag}^{commit}`], { encoding: 'utf8' }).trim();
  const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'vendor', 'intercom');
  mkdirSync(out, { recursive: true });
  const files = {};
  for (const file of FILES) {
    const upstream = execFileSync('git', ['-C', checkout, 'show', `${commit}:features/sidechannel/${file}`], { encoding: 'utf8' });
    const vendored = vendorText(upstream);
    if (upstreamText(vendored) !== upstream) throw new Error(`${file}: the rewrites do not reverse cleanly`);
    writeFileSync(join(out, file), vendored);
    files[file] = { upstreamSha256: sha256(upstream), vendoredSha256: sha256(vendored) };
  }
  writeFileSync(join(out, 'VENDOR.json'), JSON.stringify({ source: 'https://github.com/Trac-Systems/intercom.git', tag, commit,
    path: 'features/sidechannel', rewrites: REWRITES, files }, null, 2) + '\n');
  console.log(`Vendored Intercom ${tag} (${commit.slice(0, 7)}) into ${out}`);
}
