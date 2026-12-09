// The node's Trac wallet: identity on the board and payer/payee in escrow.
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { privateDir } from './node.mjs';
import { tracConfig, onNetwork } from './network.mjs';

export const walletFile = data => join(data, 'wallet', 'keypair.json');
const password = () => Buffer.from(process.env.GIGBOARD_WALLET_PASSWORD ?? '');

/** The node's wallet for a network: the same key on testnet (testtrac1…) and mainnet (trac1…). */
export async function loadWallet(data, { file = walletFile(data), network = 'testnet' } = {}) {
  const { addressPrefix } = tracConfig(network);
  try {
    return await onNetwork(await importFromFile(file, password(), addressPrefix), network);
  } catch {
    throw new Error('Could not open the Gib Job wallet. Check the keypair file and GIGBOARD_WALLET_PASSWORD.');
  }
}

/** Open another Trac wallet file you own (for example the Trac Testnet Challenge wallet), only to sign a link proof. */
export async function loadOtherWallet(file, passwordText = '', { network = 'testnet' } = {}) {
  const { addressPrefix } = tracConfig(network);
  try {
    return await onNetwork(await importFromFile(file, Buffer.from(passwordText), addressPrefix), network);
  } catch {
    throw new Error('Could not open that wallet file. Check the path and the password (GIGBOARD_LINK_PASSWORD).');
  }
}

export async function ensureWallet(data, { network = 'testnet' } = {}) {
  if (existsSync(walletFile(data))) return { wallet: await loadWallet(data, { network }), created: false };
  const walletConfig = tracConfig(network);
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
  return { wallet: await loadWallet(data, { network }), created: true };
}
