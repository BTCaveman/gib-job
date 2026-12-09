// Trac networks Gib Job can run on. Testnet is the default; mainnet is opt-in (config `network: "mainnet"`) and moves
// real TNK. Each network has its own address prefix, board topics, data and settings, so the two never mix.
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { WalletProvider } from 'trac-wallet';

export const NETWORKS = Object.freeze({
  testnet: Object.freeze({ env: ENV.TESTNET1, prefix: 'testtrac', maxAwardTnk: '10', label: 'testnet TNK, no cash value' }),
  mainnet: Object.freeze({ env: ENV.MAINNET, prefix: 'trac', maxAwardTnk: '1', label: 'real TNK' }),
});

/** Settings for a network name. Throws for anything but testnet or mainnet. */
export function networkInfo(name = 'testnet') {
  if (!Object.hasOwn(NETWORKS, name)) throw new Error(`network must be "testnet" or "mainnet" (got "${name}").`);
  return NETWORKS[name];
}

/** The Trac signing config (address prefix, network ID) of a network. */
export const tracConfig = name => createConfig(networkInfo(name).env);

/** The address prefix of a Trac address ("trac", "testtrac"), or null. */
export const prefixOf = address => /^([a-z]{1,16})1/.exec(address ?? '')?.[1] ?? null;

/**
 * The same key as a wallet for another network. A keystore keeps the prefix it was made with, so a testnet keypair
 * opens as testtrac1…; on mainnet the same secret key is used under its trac1… address.
 */
export async function onNetwork(wallet, name) {
  const { prefix } = networkInfo(name);
  if (wallet.addressPrefix === prefix || prefixOf(wallet.address) === prefix) return wallet;
  return new WalletProvider({ addressPrefix: prefix }).fromSecretKey(Buffer.from(wallet.secretKey).toString('hex'));
}
