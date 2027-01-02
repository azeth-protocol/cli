import { homedir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { AzethKit, type AzethKitConfig } from '@azeth/sdk';
import { AzethError, isValidChainName, isValidPrivateKey, resolveChainAlias, RPC_ENV_KEYS } from '@azeth/common';
import type { SupportedChainName } from '@azeth/common';
import type { Command } from 'commander';
import { isAddress } from 'viem';
import { readNamedContracts } from './contracts.js';
import { loadKey } from './key-persistence.js';

export interface CliOptions {
  chain: SupportedChainName;
  rpcUrl?: string;
  serverUrl?: string;
}

/** An environment variable without the spaces around it; a blank one counts as unset. */
export const fromEnv = (name: string): string | undefined => process.env[name]?.trim() || undefined;

/** A chain by its name or an alias such as `base-sepolia`.
 *  @throws Error for anything else */
export function parseChain(raw: string): SupportedChainName {
  const name = resolveChainAlias(raw.trim());
  if (typeof name === 'string' && isValidChainName(name)) return name;
  throw new Error(`Invalid chain "${raw}". Must be one of: base, baseSepolia, ethereumSepolia, ethereum, arcTestnet, arcMainnet`);
}

/** Resolve CLI options: a flag first, then the environment variable, then the default.
 *  @param chain - Chain to use instead of the one in the flags and the environment */
export function resolveOptions(cmd: Command, chain?: SupportedChainName): CliOptions {
  const opts = cmd.optsWithGlobals<{
    chain?: string;
    rpcUrl?: string;
    serverUrl?: string;
  }>();

  const chainName = chain ?? parseChain(opts.chain ?? fromEnv('AZETH_CHAIN') ?? 'baseSepolia');
  const rpcUrl = opts.rpcUrl ?? fromEnv(RPC_ENV_KEYS[chainName]);
  const serverUrl = opts.serverUrl ?? fromEnv('AZETH_SERVER_URL');

  // Validate server URL if provided
  if (serverUrl) {
    try {
      const parsed = new URL(serverUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('Server URL must use HTTP or HTTPS');
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('must use')) throw e;
      throw new Error(`Invalid server URL: "${serverUrl}"`);
    }
  }

  return { chain: chainName, rpcUrl, serverUrl };
}

/** The private key of this process: AZETH_PRIVATE_KEY, otherwise the key at ~/.azeth/key.
 *  NEVER pass private keys via command-line arguments (visible in shell history and process listings).
 *  @throws Error when there is none or it is malformed */
export function resolvePrivateKey(): `0x${string}` {
  // Trimmed, like quickstart: a key pasted with a trailing newline or spaces is accepted; blank = unset.
  let privateKey = process.env['AZETH_PRIVATE_KEY']?.trim() || undefined;
  if (!privateKey) {
    const fileKey = loadKey();
    if (fileKey) {
      privateKey = fileKey;
    }
  }
  if (!privateKey) {
    throw new Error(
      "Private key required. Set AZETH_PRIVATE_KEY or run 'azeth quickstart' to auto-generate one.\n" +
      'Example: export AZETH_PRIVATE_KEY=0x...\n' +
      'WARNING: Never pass private keys via command-line flags — they are visible in shell history.',
    );
  }

  if (!isValidPrivateKey(privateKey)) {
    throw new Error('Invalid AZETH_PRIVATE_KEY format. Must be 0x-prefixed followed by 64 hex characters.');
  }

  return privateKey as `0x${string}`;
}

/** The trade module that AZETH_TRADE_MODULE names.
 *  @throws AzethError INVALID_INPUT if it is no address */
function tradeModuleFromEnv(): `0x${string}` | undefined {
  const address = fromEnv('AZETH_TRADE_MODULE');
  if (address === undefined || isAddress(address)) return address;
  throw new AzethError('AZETH_TRADE_MODULE is no address, or its letter case does not fit its checksum.', 'INVALID_INPUT', { variable: 'AZETH_TRADE_MODULE' });
}

/** Folder with the orders of accounts. The MCP server uses the same one, so both see the same orders. */
export const orderStoreDir = (): string => fromEnv('AZETH_ORDER_DIR') ?? join(homedir(), '.azeth', 'orders');

/** Create an AzethKit instance from resolved CLI options.
 *  @param given.privateKey - Default: {@link resolvePrivateKey}
 *  @param given.tradeModule - Default: AZETH_TRADE_MODULE, then the file of contracts */
export async function createKit(options: CliOptions, given: { privateKey?: `0x${string}`; tradeModule?: `0x${string}` } = {}): Promise<AzethKit> {
  const privateKey = given.privateKey ?? resolvePrivateKey();
  if (fromEnv('AZETH_GUARDIAN_KEY')) {
    console.error(chalk.yellow('  AZETH_GUARDIAN_KEY is set here and ignored. Only "azeth guardian" reads it, on the guardian\'s own device. Remove it where an agent works: with both keys a thief has everything.'));
  }
  const { contractAddresses, tradeModule, feeSchedule } = readNamedContracts(options.chain);

  const config: AzethKitConfig = {
    privateKey,
    chain: options.chain,
    rpcUrl: options.rpcUrl,
    serverUrl: options.serverUrl,
    contractAddresses,
    tradeModule: given.tradeModule ?? tradeModuleFromEnv() ?? tradeModule,
    feeSchedule,
    // Reserved x402 payment slots persist across CLI runs (retry rule, no index handed out twice).
    slotStoreDir: fromEnv('AZETH_SLOT_DIR') ?? join(homedir(), '.azeth', 'slots'),
    orderStoreDir: orderStoreDir(),
    // Requests for the guardian's signature stay listed until they are completed (`azeth cosign complete` in a later run).
    cosignatureDir: fromEnv('AZETH_GUARDIAN_REQUEST_DIR') ?? join(homedir(), '.azeth', 'guardian-requests'),
  };

  return AzethKit.create(config);
}
