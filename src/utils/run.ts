import { readFileSync, statSync } from 'node:fs';
import type { Command } from 'commander';
import { isAddress, zeroAddress } from 'viem';
import { AzethError, findKnownToken, getNativeSymbol, TOKENS, TRADE_TOKENS, type SupportedChainName } from '@azeth/common';
import type { AzethKit } from '@azeth/sdk';
import { createKit, resolveOptions, type CliOptions } from './config.js';
import { fail } from './errors.js';

type Address = `0x${string}`;

/** @throws AzethError INVALID_INPUT that names the flag */
export function invalid(flag: string, message: string): never {
  throw new AzethError(`${flag}: ${message}`, 'INVALID_INPUT', { flag });
}

/** @throws AzethError INVALID_INPUT unless it is an address whose letter case fits its checksum */
export function addressFlag(raw: string, flag: string): Address {
  return isAddress(raw) ? raw : invalid(flag, `"${raw}" is not an address, or its letter case does not fit its checksum.`);
}

/** The account in `--account`, if there is one. */
export function accountFlag(cmd: Command): Address | undefined {
  const { account } = cmd.optsWithGlobals<{ account?: string }>();
  return account === undefined ? undefined : addressFlag(account, '--account');
}

/** `--account` for a command that acts with the owner key. The factory lists an account under its first owner key only. */
export const accountOption = (cmd: Command): Command => cmd.option('--account <address>', 'Your account (default: your first). Needed if this key was given the account later');

/** The SDK with the owner key of this process, for the account of `--account` if there is one.
 *  @throws AzethError UNAUTHORIZED if this is not the owner key of that account */
export async function openKit(cmd: Command, options: CliOptions = resolveOptions(cmd)): Promise<AzethKit> {
  const account = accountFlag(cmd);
  const kit = await createKit(options);
  if (account) await kit.useAccount(account);
  return kit;
}

/** Do something with the owner key of an account, then clean up. Errors are printed in words and end the process with code 1.
 *  @param options.anyKey - The command works for accounts of others too: then the account of `--account` is handed on as it is. Otherwise this key has to be its owner key */
export async function withKit(cmd: Command, work: (kit: AzethKit, account: Address | undefined) => Promise<void>, options: { anyKey?: boolean } = {}): Promise<void> {
  try {
    const account = accountFlag(cmd);
    const kit = await createKit(resolveOptions(cmd));
    try {
      if (account && !options.anyKey) await kit.useAccount(account);
      await work(kit, account);
    } finally { await kit.destroy(); }
  } catch (err) {
    fail(err);
  }
}

/** A token by its address or by a symbol this package knows on the chain. `ETH`, `native` and the symbol of the native currency are the zero address, but USDC is
 *  always the token.
 *  @throws AzethError INVALID_INPUT for anything else */
export function tokenFlag(raw: string, chain: SupportedChainName, flag: string): Address {
  const wanted = raw.trim().toLowerCase();
  if (wanted.startsWith('0x')) return addressFlag(raw.trim(), flag);
  if (wanted === 'usdc') return TOKENS[chain].USDC;
  if (wanted === 'native' || wanted === getNativeSymbol(chain).toLowerCase()) return zeroAddress;
  return TRADE_TOKENS[chain].find((t) => t.symbol.toLowerCase() === wanted)?.address ?? invalid(flag, `"${raw}" is no token this version knows on ${chain}. Name its address.`);
}

/** Symbol and decimals of a token this package knows on the chain. */
export function knownToken(chain: SupportedChainName, token: Address): { symbol: string; decimals: number } | undefined {
  return findKnownToken(chain, token) ?? TRADE_TOKENS[chain].find((t) => t.address.toLowerCase() === token.toLowerCase());
}

/** For an option that can be repeated. */
export const collect = (value: string, before: string[]): string[] => [...before, value];

const MAX_REQUEST_FILE = 256 * 1024;

/** Text of a request from a file. Errors never repeat what is in the file: it could be the wrong one, for example a key.
 *  @throws AzethError INVALID_INPUT */
export function readRequestFile(path: string): string {
  try {
    if (statSync(path).size <= MAX_REQUEST_FILE) return readFileSync(path, 'utf-8');
  } catch {
    throw new AzethError(`Cannot read the file ${path}.`, 'INVALID_INPUT', { path });
  }
  throw new AzethError(`The file ${path} is too large to be a request.`, 'INVALID_INPUT', { path });
}
