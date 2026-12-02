import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { WalletProvider } from 'trac-wallet';
import { DEFAULTS as NODE_DEFAULTS } from '../src/node.mjs';

// Tests never talk to a real Agent Credit that may be running on this machine.
export const DEFAULTS = Object.freeze({ ...NODE_DEFAULTS, credit: { ...NODE_DEFAULTS.credit, provider: 'builtin' } });

const config = createConfig(ENV.TESTNET1);
export const newWallet = () => new WalletProvider(config).generate({ derivationPath: config.derivationPath });

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gigboard-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function until(check, { timeoutMs = 15_000, label = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for ' + label);
}
