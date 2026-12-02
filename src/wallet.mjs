// The node's Trac wallet: identity on the board and payer/payee in escrow.
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { privateDir } from './node.mjs';

const walletConfig = createConfig(ENV.TESTNET1);
export const walletFile = data => join(data, 'wallet', 'keypair.json');
const password = () => Buffer.from(process.env.GIGBOARD_WALLET_PASSWORD ?? '');

export async function loadWallet(data, { file = walletFile(data) } = {}) {
  try {
    return await importFromFile(file, password(), walletConfig.addressPrefix);
  } catch {
    throw new Error('Could not open the Gig Board wallet. Check the keypair file and GIGBOARD_WALLET_PASSWORD.');
  }
}

export async function ensureWallet(data) {
  if (existsSync(walletFile(data))) return { wallet: await loadWallet(data), created: false };
  const dir = privateDir(join(data, 'wallet'));
  const wallet = await new WalletProvider(walletConfig).generate({ derivationPath: walletConfig.derivationPath });
  const tmp = mkdtempSync(join(dir, '.new-'));
  try {
    const file = join(tmp, 'keypair.json');
    exportWallet(wallet, file, password());
    chmodSync(file, 0o600);
    linkSync(file, walletFile(data)); // fails rather than overwrite an existing wallet
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { wallet: await loadWallet(data), created: true };
}
