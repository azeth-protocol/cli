import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import type { Command } from 'commander';
import { createPublicClient, createWalletClient, http, isAddress, isAddressEqual, type Account, type Chain, type PublicClient, type Transport, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AzethError, SUPPORTED_CHAINS, isTestnetChain, isValidChainName, isValidPrivateKey, resolveViemChain, type SupportedChainName } from '@azeth/common';
import { resolveAddresses, type GuardianContext } from '@azeth/sdk';
import { fromEnv, parseChain, resolveOptions } from './config.js';
import { readNamedContracts } from './contracts.js';
import { printField, printHeader } from './display.js';
import { accountFlag, invalid } from './run.js';

// The device of the guardian: which account it looks at, through which endpoint, with which key. Nothing here comes from the agent's machine.

type Address = `0x${string}`;

/** One account on one chain. A profile never changes to another one. */
interface Profile { version: 1; chain: SupportedChainName; account: Address }

const profileFolder = (): string => join(homedir(), '.azeth', 'guardian');
const profileFile = (name: string): string => (
  /^[A-Za-z0-9_-]{1,40}$/.test(name) ? join(profileFolder(), `${name}.json`) : invalid('--profile', 'a name has up to 40 letters, digits, "-" and "_".')
);

function readProfile(name: string): Profile | undefined {
  const file = profileFile(name);
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new AzethError(`The profile ${file} cannot be read.`, 'INVALID_INPUT');
  }
  try {
    const { version, chain, account } = JSON.parse(text) as Record<string, unknown>;
    if (version === 1 && typeof chain === 'string' && isValidChainName(chain) && typeof account === 'string' && isAddress(account)) return { version, chain, account };
  } catch { /* said below */ }
  throw new AzethError(`The profile ${file} cannot be read. It says which account you guard, so nothing takes its place by itself. Look at it, or use another --profile.`, 'INVALID_INPUT');
}

/** The guardian's device for one command. */
export interface Device {
  profile: string;
  chain: SupportedChainName;
  /** The account of the profile, or of `--account` before the first use. */
  account?: Address;
  /** Reads through the guardian's own endpoint. */
  ctx: Omit<GuardianContext, 'wallet'>;
  /** The key, if the command signs. */
  wallet?: GuardianContext['wallet'];
  /** Keep the account in the profile. Only after it was read from the chain or computed here. */
  pin: (account: Address) => void;
}

/** The guardian's key.
 *  @throws AzethError UNAUTHORIZED without one. No other key stands in for it */
function guardianKey(): `0x${string}` {
  const key = fromEnv('AZETH_GUARDIAN_KEY');
  if (!key) {
    throw new AzethError('Set AZETH_GUARDIAN_KEY to the key of the guardian, on the guardian\'s own device. No other key is used in its place. For a guardian that is a contract, use --print.', 'UNAUTHORIZED');
  }
  if (!isValidPrivateKey(key)) throw new AzethError('AZETH_GUARDIAN_KEY must be 0x followed by 64 hex characters.', 'INVALID_INPUT');
  return key as `0x${string}`;
}

/** Open the device: account and chain from the profile, the endpoint, the contracts and, if the command signs, the key.
 *  @throws AzethError if a flag names another account or chain than the profile, if the endpoint is of another chain, or without an endpoint of its own on a mainnet */
export async function openDevice(cmd: Command, { signs }: { signs: boolean }): Promise<Device> {
  const flags = cmd.optsWithGlobals<{ chain?: string; profile: string }>();
  const { profile } = flags;
  const pinned = readProfile(profile);
  const named = accountFlag(cmd);
  const elsewhere = 'For another account or chain use another profile: --profile <name>. Nothing was read or sent.';
  if (pinned && ((named && !isAddressEqual(named, pinned.account)) || (flags.chain !== undefined && parseChain(flags.chain) !== pinned.chain))) {
    throw new AzethError(`The profile "${profile}" is pinned to ${pinned.account} on ${pinned.chain}. ${elsewhere}`, 'INVALID_INPUT', { reason: 'PINNED' });
  }
  const key = signs ? guardianKey() : undefined;
  if (fromEnv('AZETH_PRIVATE_KEY')) {
    console.error(chalk.yellow('  AZETH_PRIVATE_KEY is set here too. The owner key and the key of the guardian belong on two devices: whoever takes over this one has both.'));
  }

  const { chain, rpcUrl } = resolveOptions(cmd, pinned?.chain);
  if (!isTestnetChain(chain) && !rpcUrl) invalid('--rpc-url', `on ${chain} name an endpoint of your own. What it answers is what you judge by.`);
  const contracts = readNamedContracts(chain);
  const viemChain = resolveViemChain(chain);
  const transport = http(rpcUrl ?? SUPPORTED_CHAINS[chain].rpcDefault);
  const publicClient = createPublicClient({ chain: viemChain, transport }) as PublicClient<Transport, Chain>;
  const ctx: Device['ctx'] = {
    publicClient, chain, addresses: resolveAddresses(chain, contracts.contractAddresses),
    ...(contracts.tradeModule ? { tradeModule: contracts.tradeModule } : {}), ...(contracts.feeSchedule ? { feeSchedule: contracts.feeSchedule } : {}),
  };
  // An account can have the same address on several chains, so an endpoint of the wrong one would show another account
  const chainId = await publicClient.getChainId().catch(() => { throw new AzethError('The endpoint did not answer, so nothing was read or sent. Check --rpc-url.', 'NETWORK_ERROR'); });
  if (chainId !== SUPPORTED_CHAINS[chain].id) {
    throw new AzethError(`The endpoint is of chain ${chainId}, but ${chain} is chain ${SUPPORTED_CHAINS[chain].id}. Nothing was read or sent.`, 'INVALID_INPUT', { chainId });
  }

  const account = pinned?.account ?? named;
  printHeader('Azeth Guardian');
  printField('Chain', `${chain} (${chainId}), ${rpcUrl ? 'your endpoint' : 'the public endpoint'}`);
  if (account) printField('Account', `${account} (${pinned ? '' : 'new in '}profile "${profile}")`);
  if (contracts.file) printField('Contracts', chalk.yellow(`from ${contracts.file} (AZETH_CONTRACTS_FILE), not from the record of this package`));
  return {
    profile, chain, ctx, ...(account ? { account } : {}),
    ...(key ? { wallet: createWalletClient({ account: privateKeyToAccount(key), chain: viemChain, transport }) as WalletClient<Transport, Chain, Account> } : {}),
    pin: (pinnedAccount) => {
      if (pinned) return;
      mkdirSync(profileFolder(), { recursive: true, mode: 0o700 });
      const content: Profile = { version: 1, chain, account: pinnedAccount };
      try {
        writeFileSync(profileFile(profile), `${JSON.stringify(content)}\n`, { mode: 0o600, flag: 'wx' });
        chmodSync(profileFile(profile), 0o600);
      } catch {
        console.error(chalk.yellow(`  The profile ${profileFile(profile)} could not be written. Name the account again with --account next time.`));
      }
    },
  };
}

/** The account of the device.
 *  @throws AzethError INVALID_INPUT without one */
export function requireAccount(device: Device): Address {
  return device.account ?? invalid('--account', `name the account you guard. The profile "${device.profile}" keeps it from then on.`);
}

/** Refuse a key that is not the guardian, before the human is asked anything.
 *  @throws AzethError UNAUTHORIZED, with words of its own for the owner key */
export function requireGuardianKey(device: Device, authorities: { account: Address; owner: Address; guardian: Address }): void {
  const signer = device.wallet?.account.address;
  if (!signer || isAddressEqual(signer, authorities.guardian)) return;
  if (isAddressEqual(signer, authorities.owner)) {
    throw new AzethError(
      `This is the owner key of the account (${signer}), not its guardian. The owner key belongs to the agent, and the guardian's key never beside it. Nothing was signed or sent.`,
      'UNAUTHORIZED', { reason: 'OWNER_KEY', signer },
    );
  }
  throw new AzethError(`This key (${signer}) is not the guardian of ${authorities.account}; its guardian is ${authorities.guardian}. Nothing was signed or sent.`, 'UNAUTHORIZED', { signer });
}

/** The context of the guardian's functions that send. */
export function signing(device: Device): GuardianContext {
  if (!device.wallet) throw new AzethError('This command was opened without a key.', 'INTERNAL_ERROR');
  return { ...device.ctx, wallet: device.wallet };
}

