import chalk from 'chalk';
import { getAddress, zeroAddress } from 'viem';
import {
  AzethError, CCTP, REVIEWED_MODULES, decodeProposal, formatTokenAmount, getNativeSymbol, isTestnetChain, type AccountLimits, type AccountState, type ModuleAddresses, type Proposal,
  type ProposalRow, type SupportedChainName,
} from '@azeth/common';
import type { MovedFunds } from '@azeth/sdk';
import { plain, printField, printHeader, printSuccess, printWarnings } from './display.js';
import { knownToken } from './run.js';

/** Dollars with 18 decimals, never rounded. */
export const usd = (amount: bigint): string => `$${formatTokenAmount(amount, 18).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ',')}`;
export const isoTime = (seconds: bigint | number): string => new Date(Number(seconds) * 1000).toISOString().replace('.000Z', ' UTC').replace('T', ' ');
/** The end of a proposal: in words, and in the seconds that name the proposal. */
export const endText = (expiry: bigint): string => `${isoTime(expiry)} (${expiry})`;
const native = (amount: bigint, chain: SupportedChainName): string => `${formatTokenAmount(amount, 18)} ${getNativeSymbol(chain)}`;

/** An amount of a token in whole units, or in its smallest unit if this package does not know the token. */
export function tokenAmount(chain: SupportedChainName, token: `0x${string}`, amount: bigint): string {
  const known = knownToken(chain, token);
  return known ? `${formatTokenAmount(amount, known.decimals)} ${known.symbol}` : `${amount} of the smallest unit of ${token}`;
}

export const tokenName = (chain: SupportedChainName, token: `0x${string}`): string => knownToken(chain, token)?.symbol ?? token;

/** Which tokens an evacuation, an exit and the printed calls look for. */
export const LOOKED_FOR = 'Looked for: the native currency, the tokens this version knows on this chain, those on the list of the account, and those its trade module lists. '
  + 'A token that none of them names stays there: name it with --token.';

/** Lists of tokens that could not be read. */
export const unreadWarning = (unread: readonly string[]): string[] => (
  unread.length === 0 ? [] : [`Not every list of tokens could be read: ${unread.join(', ')}. The account may hold tokens that only they name.`]
);

/** What an evacuation or an exit of all tokens did, and what the account still holds after it.
 *  @throws AzethError CONTRACT_ERROR with the reason `NOT_ALL_LEFT` if anything known is still there or a list could not be read */
export function printMovedFunds(chain: SupportedChainName, { moved, failed, remaining, unread }: MovedFunds): void {
  for (const { token, amount, txHashes } of moved) {
    printField('Moved', tokenAmount(chain, token, amount));
    for (const txHash of txHashes) printField('Tx Hash', chalk.cyan(txHash));
  }
  const gone = failed.filter(({ token }) => !remaining.some((r) => r.token.toLowerCase() === token.toLowerCase()));
  for (const { token, reason } of gone) printField('Not moved by this command', `${tokenName(chain, token)}: ${plain(reason)}`);
  if (remaining.length > 0) printHeader('Still there');
  for (const { token, amount, reason } of remaining) printField(amount === undefined ? tokenName(chain, token) : tokenAmount(chain, token, amount), plain(reason));
  printWarnings(unreadWarning(unread));
  console.log(`\n  ${LOOKED_FOR}`);
  if (gone.length + remaining.length + unread.length > 0) {
    throw new AzethError('It is not certain that everything has left the account. Run this again, and name further tokens with --token.', 'CONTRACT_ERROR', { reason: 'NOT_ALL_LEFT' });
  }
  printSuccess('Everything that is known has left the account.');
}

/** What a change replaces, old and new value. */
export function printRows(rows: readonly ProposalRow[]): void {
  for (const { label, before, after } of rows) printField(plain(label), before === after ? `${plain(after)} (stays)` : `${plain(before)}  ->  ${plain(after)}`);
}

export function printLimits(limits: AccountLimits, chain: SupportedChainName, usage?: AccountState['usage']): void {
  const used = (amount: string): string => (usage ? ` (${amount} used)` : '');
  printField('Owner key alone', `${usd(limits.maxPaymentUSD)} for one payment, ${usd(limits.dailyUSD)} in any 24 hours${used(usd(usage?.spentUSD ?? 0n))}`);
  printField('Both keys', `${usd(limits.guardianMaxPaymentUSD)} for one payment, ${usd(limits.guardianDailyUSD)} in any 24 hours`);
  printField('Gas fees', `${native(limits.gasBudgetWei, chain)} in any 24 hours${used(native(usage?.gasUsedWei ?? 0n, chain))}`);
}

/** The name and review status of a module. */
export const moduleName = (key: keyof typeof REVIEWED_MODULES | undefined): string => (
  key ? `${REVIEWED_MODULES[key].name}, reviewed internally; no external audit` : chalk.red.bold('NOT REVIEWED')
);

/** An account as it is now, in words. */
export function printAccountState(state: AccountState, chain: SupportedChainName): void {
  const { exit, trading, bridge } = state;
  printHeader('Keys');
  printField('Owner key', state.owner);
  printField('Guardian', state.guardian);
  if (state.namedGuardian !== zeroAddress) printField('Named guardian', `${state.namedGuardian}, has not accepted yet`);
  printField('Emergency address', state.emergencyAddress);
  printField('Frozen', state.frozen ? chalk.red.bold('YES') : 'no');
  if (exit.openFrom !== 0n) printField('Emergency exit', `open from ${isoTime(exit.openFrom)}`);

  printHeader('Limits');
  printLimits(state.limits, chain, state.usage);
  for (const { token, minPriceUSD, maxPriceUSD } of state.tokens) {
    const name = token === zeroAddress ? `${getNativeSymbol(chain)} (native currency)` : `${knownToken(chain, token)?.symbol ?? 'unknown token'} ${token}`;
    printField('May spend', `${name}, while its price is between ${usd(minPriceUSD)} and ${usd(maxPriceUSD)}`);
  }
  for (const spender of state.spenders) printField('May receive allowances', spender);

  printHeader('Modules');
  if (state.modules.length === 0) console.log('  none');
  for (const { address, key } of state.modules) printField(address, moduleName(key));
  if (trading) {
    const { settings, state: use } = trading;
    printField('Trades', settings
      ? `${use.halted ? 'halted; ' : ''}volume ${usd(use.volumeUsedUSD)} of ${usd(settings.volumeLimitUSD)} in 24 hours, loss ${usd(use.lossUSD)} of ${usd(settings.lossLimitUSD)}, until ${isoTime(settings.expiry)}`
      : 'no settings yet');
  }
  for (const { domain, recipient } of bridge?.recipients ?? []) {
    // A testnet and its mainnet have the same number
    const to = (Object.keys(CCTP) as SupportedChainName[]).find((name) => CCTP[name].domain === domain && isTestnetChain(name) === isTestnetChain(chain));
    printField('Bridge recipient', `${to ?? `destination ${domain}`}: ${/^0x0{24}/.test(recipient) ? getAddress(`0x${recipient.slice(26)}`) : recipient}`);
  }
  if (state.identityTokenId !== undefined) printField('Identity registry', `entry ${state.identityTokenId}`);
  printWarnings(state.warnings);
}

/** The proposals that can still be confirmed, each with its title. */
export async function printOpenProposals(proposals: readonly Proposal[], state: AccountState, modules: ModuleAddresses): Promise<void> {
  const open = proposals.filter((p) => p.status === 'open');
  printHeader('Changes that wait for the guardian');
  if (open.length === 0) console.log('  none');
  for (const { id, target, data, expiry } of open) {
    const title = await decodeProposal(target, data, { state, modules }).then((d) => plain(d.title), (err: unknown) => {
      if (err instanceof AzethError) return chalk.red.bold(plain(err.message));
      throw err;
    });
    printField(id, `${title}, until ${isoTime(expiry)}`);
  }
}
