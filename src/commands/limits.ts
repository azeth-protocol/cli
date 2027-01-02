import { Command } from 'commander';
import chalk from 'chalk';
import type { AccountLimits, SupportedChainName } from '@azeth/common';
import type { OpenAllowance } from '@azeth/sdk';
import { printAccountState, printLimits, printOpenProposals, tokenAmount } from '../utils/account-view.js';
import { printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { parseAmountFlag, parseWholeFlag } from '../utils/limits.js';
import { addressFlag, invalid, tokenFlag, withKit } from '../utils/run.js';

/** Limits as flags. Dollars in whole units, gas in whole units of the native currency. */
export interface LimitFlags { maxTx?: string; daily?: string; guardianMaxTx?: string; guardianDaily?: string; gasBudget?: string }

export const limitOptions = (cmd: Command): Command => cmd
  .option('--max-tx <usd>', 'Largest single payment the owner key may make alone, in USD')
  .option('--daily <usd>', 'Most spending in any 24 hours with the owner key alone, in USD')
  .option('--guardian-max-tx <usd>', 'Largest single payment both keys may sign together, in USD')
  .option('--guardian-daily <usd>', 'Most spending in any 24 hours with both keys, in USD')
  .option('--gas-budget <amount>', 'Most gas fees in any 24 hours, in the native currency');

/** The limits that the flags name, in the units of the contract. Zero is a limit too.
 *  @throws AzethError INVALID_INPUT without any flag or for a value that is no plain number */
export function limitsFromFlags(flags: LimitFlags): Partial<AccountLimits> {
  const amount = (raw: string, flag: string): bigint => (/^0+(\.0+)?$/.test(raw.trim()) ? 0n : parseAmountFlag(raw, 18, flag));
  const limits: Partial<AccountLimits> = {
    ...(flags.maxTx !== undefined ? { maxPaymentUSD: amount(flags.maxTx, '--max-tx') } : {}),
    ...(flags.daily !== undefined ? { dailyUSD: amount(flags.daily, '--daily') } : {}),
    ...(flags.guardianMaxTx !== undefined ? { guardianMaxPaymentUSD: amount(flags.guardianMaxTx, '--guardian-max-tx') } : {}),
    ...(flags.guardianDaily !== undefined ? { guardianDailyUSD: amount(flags.guardianDaily, '--guardian-daily') } : {}),
    ...(flags.gasBudget !== undefined ? { gasBudgetWei: amount(flags.gasBudget, '--gas-budget') } : {}),
  };
  if (Object.keys(limits).length === 0) invalid('--max-tx, --daily, --guardian-max-tx, --guardian-daily, --gas-budget', 'nothing to change: give at least one of them.');
  return limits;
}

export function printOpenAllowances(allowances: readonly OpenAllowance[], chain: SupportedChainName): void {
  printWarnings(allowances.map(({ token, spender, amount }) => `${spender} can still take ${tokenAmount(chain, token, amount)} (${token}), past every limit. Take it back: azeth limits revoke --token ${token} --spender ${spender}`));
}

const limitsCommand = new Command('limits')
  .description('What your account may do: show it, and make it tighter at once. Looser needs the guardian: "azeth propose"')
  .option('--account <address>', 'Your account (default: your first)');

limitsCommand
  .command('show')
  .description('Keys, limits and their use, tokens, modules, freeze, exit, warnings and the changes that wait for the guardian')
  .action(async (_opts, cmd: Command) => withKit(cmd, async (kit, named) => {
    const account = named ?? await kit.resolveSmartAccount();
    const [state, proposals] = await Promise.all([kit.getAccountState(account), kit.listProposals(account)]);
    printHeader(`Account ${account} on ${kit.chainName}`);
    printAccountState(state, kit.chainName);
    await printOpenProposals(proposals, state, kit.modules);
  }, { anyKey: true }));

limitOptions(limitsCommand.command('tighten'))
  .description('Lower one or more limits, at once and without the guardian. Ends all open payment slots')
  .action(async (flags: LimitFlags, cmd: Command) => withKit(cmd, async (kit) => {
    const { txHash, before, after } = await kit.tighten(limitsFromFlags(flags));
    printHeader('Before');
    printLimits(before, kit.chainName);
    printHeader('Now');
    printLimits(after, kit.chainName);
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The lower limits are in force. A higher one needs the guardian: azeth propose limits');
  }));

limitsCommand
  .command('remove-token')
  .description('Stop spending a token, at once and without the guardian')
  .argument('<token>', 'Symbol or address; "native" for the native currency')
  .action(async (raw: string, _opts, cmd: Command) => withKit(cmd, async (kit) => {
    const { txHash, openAllowances } = await kit.removeToken(tokenFlag(raw, kit.chainName, '<token>'));
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The account cannot spend this token any more.');
    printOpenAllowances(openAllowances, kit.chainName);
  }));

limitsCommand
  .command('remove-spender')
  .description('Stop giving allowances to an address, at once and without the guardian')
  .argument('<address>', 'The spender')
  .action(async (raw: string, _opts, cmd: Command) => withKit(cmd, async (kit) => {
    const { txHash, openAllowances } = await kit.removeSpender(addressFlag(raw, '<address>'));
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('This address gets no further allowance.');
    printOpenAllowances(openAllowances, kit.chainName);
  }));

limitsCommand
  .command('allowances')
  .description('Allowances somebody can still use')
  .option('--spender <address>', 'Ask about this address too, such as a removed module')
  .option('--from-block <n>', 'Read the events since this block too: the only way to find allowances to addresses nobody named')
  .action(async (flags: { spender?: string; fromBlock?: string }, cmd: Command) => withKit(cmd, async (kit, account) => {
    const found = await kit.findOpenAllowances({
      account, ...(flags.spender !== undefined ? { spenders: [addressFlag(flags.spender, '--spender')] } : {}),
      ...(flags.fromBlock !== undefined ? { fromBlock: BigInt(parseWholeFlag(flags.fromBlock, '--from-block')) } : {}),
    });
    if (found.length === 0) console.log(`  No open allowance among the known tokens and spenders${flags.fromBlock === undefined ? '. Others are found only with --from-block' : ''}.`);
    printOpenAllowances(found, kit.chainName);
  }, { anyKey: true }));

limitsCommand
  .command('revoke')
  .description('Take an allowance back, also while the account is frozen')
  .requiredOption('--token <token>', 'Symbol or address')
  .requiredOption('--spender <address>', 'Who has the allowance')
  .action(async (flags: { token: string; spender: string }, cmd: Command) => withKit(cmd, async (kit) => {
    const txHash = await kit.revokeAllowance({ token: tokenFlag(flags.token, kit.chainName, '--token'), spender: addressFlag(flags.spender, '--spender') });
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The allowance is zero.');
  }));

export { limitsCommand };
