import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { formatUnits, parseUnits } from 'viem';
import { TOKENS, type Guardrails } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import type { GuardrailChangeInput } from '@azeth/sdk';
import { createKit, resolveOptions } from '../utils/config.js';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';
import { formatUsdLimit, parseUsdFlag } from '../utils/limits.js';

const NATIVE = '0x0000000000000000000000000000000000000000' as const;
const isAddress = (a: string): a is `0x${string}` => /^0x[0-9a-fA-F]{40}$/.test(a);
const iso = (s: bigint): string => new Date(Number(s) * 1000).toISOString();

/** Build the change request from the CLI flags (unspecified fields keep their value).
 *  @throws Error when no flag is given or a value is malformed */
export function changesFromFlags(opts: { maxTx?: string; daily?: string; guardianMaxTx?: string; guardianDaily?: string; guardian?: string; emergency?: string }): GuardrailChangeInput {
  const out: GuardrailChangeInput = {};
  if (opts.maxTx !== undefined) out.maxTxAmountUSD = parseUsdFlag(opts.maxTx, '--max-tx');
  if (opts.daily !== undefined) out.dailySpendLimitUSD = parseUsdFlag(opts.daily, '--daily');
  if (opts.guardianMaxTx !== undefined) out.guardianMaxTxAmountUSD = parseUsdFlag(opts.guardianMaxTx, '--guardian-max-tx');
  if (opts.guardianDaily !== undefined) out.guardianDailySpendLimitUSD = parseUsdFlag(opts.guardianDaily, '--guardian-daily');
  if (opts.guardian !== undefined) { if (!isAddress(opts.guardian)) throw new Error('--guardian must be a 0x address'); out.guardian = opts.guardian; }
  if (opts.emergency !== undefined) { if (!isAddress(opts.emergency)) throw new Error('--emergency must be a 0x address'); out.emergencyWithdrawTo = opts.emergency; }
  if (Object.keys(out).length === 0) throw new Error('Nothing to change: give at least one of --max-tx, --daily, --guardian-max-tx, --guardian-daily, --guardian, --emergency.');
  return out;
}

function printRails(title: string, g: Guardrails): void {
  printField(`${title} per payment`, formatUsdLimit(g.maxTxAmountUSD));
  printField(`${title} per 24 hours`, formatUsdLimit(g.dailySpendLimitUSD));
  printField(`${title} guardian tier`, `${formatUsdLimit(g.guardianMaxTxAmountUSD)} per payment, ${formatUsdLimit(g.guardianDailySpendLimitUSD)} per 24 hours`);
  printField(`${title} guardian`, g.guardian);
  printField(`${title} emergency`, g.emergencyWithdrawTo);
}

async function run(cmd: Command, fn: (kit: Awaited<ReturnType<typeof createKit>>) => Promise<void>): Promise<void> {
  try {
    const kit = await createKit(resolveOptions(cmd));
    try { await fn(kit); } finally { await kit.destroy(); }
  } catch (err) {
    printError(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const limitsCommand = new Command('limits')
  .description('Your account\'s limits: show, propose (tightening at once; anything else after 24 hours, vetoable by the guardian), apply, cancel')
  .option('--account <address>', 'Smart account (default: your first)');

limitsCommand
  .command('propose')
  .description('Propose new limits; unspecified ones keep their value')
  .option('--max-tx <usd>', 'Per-payment cap in USD')
  .option('--daily <usd>', 'Limit for any 24 hours in USD')
  .option('--guardian-max-tx <usd>', 'Per-payment cap with the guardian\'s co-signature')
  .option('--guardian-daily <usd>', 'Limit for any 24 hours with the guardian\'s co-signature')
  .option('--guardian <address>', 'New guardian (24-hour, vetoable change)')
  .option('--emergency <address>', 'New emergency address (24-hour, vetoable change)')
  .action(async (opts: Parameters<typeof changesFromFlags>[0], cmd: Command) => run(cmd, async (kit) => {
    const changes = changesFromFlags(opts);
    const account = cmd.optsWithGlobals<{ account?: `0x${string}` }>().account;
    const spinner = ora('Proposing...').start();
    const r = await kit.proposeLimits(changes, account);
    spinner.stop();
    printHeader(r.outcome === 'applied' ? 'Limits Changed (applied now)' : 'Limit Change Pending');
    printRails('Before', r.previous);
    printRails('Proposed', r.proposed);
    if (r.executeAfter !== undefined) printField('Takes effect', `when you apply it, from ${iso(r.executeAfter)} (azeth limits apply)`);
    printField('Tx Hash', chalk.cyan(r.txHash));
    printSuccess(r.message);
  }));

limitsCommand
  .command('show')
  .description('Show the limits, the pending change and the recent payment-slot batches')
  .action(async (_opts, cmd: Command) => run(cmd, async (kit) => {
    const account = cmd.optsWithGlobals<{ account?: `0x${string}` }>().account ?? await kit.resolveSmartAccount();
    const [pending, batches] = await Promise.all([kit.getPendingLimitsChange(account), kit.listPaymentBatches({ account, limit: 10 })]);
    printHeader(`Limits of ${account}`);
    if (pending) {
      printRails('Current', pending.current);
      if (pending.proposed) printRails('Pending', pending.proposed);
      printField('Pending status', `${pending.status}, from ${iso(pending.executeAfter)}${pending.loosens.length ? ` (loosens ${pending.loosens.join(', ')})` : ''}`);
    } else {
      console.log(chalk.green('No pending change.'));
    }
    for (const b of batches.batches) {
      printField(`Slot batch #${b.batchId}`, `${b.status}, ${b.count} slots, expires ${iso(b.expiry)}`);
    }
  }));

limitsCommand
  .command('apply')
  .description('Apply the pending change after its 24-hour delay')
  .action(async (_opts, cmd: Command) => run(cmd, async (kit) => {
    const r = await kit.applyLimitsChange(cmd.optsWithGlobals<{ account?: `0x${string}` }>().account);
    printRails('Now', r.applied);
    printField('Tx Hash', chalk.cyan(r.txHash));
    printSuccess('The pending change is in force.');
  }));

limitsCommand
  .command('cancel')
  .description('Cancel the pending change')
  .action(async (_opts, cmd: Command) => run(cmd, async (kit) => {
    const r = await kit.cancelLimitsChange(cmd.optsWithGlobals<{ account?: `0x${string}` }>().account);
    printField('Tx Hash', chalk.cyan(r.txHash));
    printSuccess('Pending change cancelled; the current limits stay in force.');
  }));

/** Resolve "USDC", "ETH"/"native" or an address. */
export function resolveTokenFlag(raw: string, chain: keyof typeof TOKENS): `0x${string}` | null {
  const t = raw.trim();
  if (/^(eth|native)$/i.test(t)) return NATIVE;
  if (/^usdc$/i.test(t)) return TOKENS[chain].USDC;
  return isAddress(t) ? t : null;
}

const emergencyCommand = new Command('emergency')
  .description('Emergency withdrawal to your registered emergency address: start (1-hour delay), execute, cancel')
  .option('--account <address>', 'Smart account (default: your first)');

emergencyCommand
  .command('start')
  .description('Start an emergency withdrawal of one token (executable after one hour, within 24 hours)')
  .option('--token <token>', 'USDC, ETH (native) or a token address', 'USDC')
  .action(async (opts: { token: string }, cmd: Command) => run(cmd, async (kit) => {
    const token = resolveTokenFlag(opts.token, kit.chainName);
    if (!token) throw new Error(`Unknown token "${opts.token}"`);
    const r = await kit.startEmergencyWithdrawal(token, cmd.optsWithGlobals<{ account?: `0x${string}` }>().account);
    printField('Destination', r.destination);
    printField('Executable', `${iso(r.executeAfter)} – ${iso(r.executableUntil)}`);
    printField('Tx Hash', chalk.cyan(r.txHash));
    printSuccess(r.message);
  }));

emergencyCommand
  .command('execute')
  .description('Execute a due emergency withdrawal (default: the whole balance)')
  .option('--amount <amount>', 'Amount in token units (USDC or native)')
  .action(async (opts: { amount?: string }, cmd: Command) => run(cmd, async (kit) => {
    const account = cmd.optsWithGlobals<{ account?: `0x${string}` }>().account;
    let amount: bigint | undefined;
    if (opts.amount !== undefined) {
      const pending = await kit.publicClient.readContract({
        address: kit.addresses.guardianModule, abi: GuardianModuleAbi,
        functionName: 'getPendingEmergency', args: [account ?? await kit.resolveSmartAccount()],
      }) as { token: `0x${string}` };
      const decimals = pending.token === NATIVE ? 18 : pending.token.toLowerCase() === TOKENS[kit.chainName].USDC.toLowerCase() ? 6 : undefined;
      if (decimals === undefined) throw new Error('--amount is supported for USDC and the native currency only; omit it to withdraw the whole balance.');
      amount = parseUnits(opts.amount, decimals);
    }
    const r = await kit.executeEmergencyWithdrawal({ ...(account ? { account } : {}), ...(amount !== undefined ? { amount } : {}) });
    const decimals = r.token === NATIVE ? 18 : r.token.toLowerCase() === TOKENS[kit.chainName].USDC.toLowerCase() ? 6 : undefined;
    printField('Moved', decimals !== undefined ? formatUnits(r.amount, decimals) : r.amount.toString());
    printField('To', `${r.to} (registered emergency address)`);
    printField('Tx Hash', chalk.cyan(r.txHash));
  }));

emergencyCommand
  .command('cancel')
  .description('Cancel a started emergency withdrawal')
  .action(async (_opts, cmd: Command) => run(cmd, async (kit) => {
    const r = await kit.cancelEmergencyWithdrawal(cmd.optsWithGlobals<{ account?: `0x${string}` }>().account);
    printField('Tx Hash', chalk.cyan(r.txHash));
    printSuccess('Emergency withdrawal cancelled; nothing moved.');
  }));

const slotsCommand = new Command('slots')
  .description('Reserved payment-slot batches: list, release the unused slots of expired ones')
  .option('--account <address>', 'Smart account (default: your first)');

slotsCommand
  .command('list')
  .description('List the recent batches with their status (live, void, releasable, released)')
  .action(async (_opts, cmd: Command) => run(cmd, async (kit) => {
    const list = await kit.listPaymentBatches({ account: cmd.optsWithGlobals<{ account?: `0x${string}` }>().account });
    if (list.batches.length === 0) { console.log(chalk.green('No payment-slot batches.')); return; }
    for (const b of list.batches) printField(`#${b.batchId}`, `${b.status}, ${b.count} slots (${b.released} checked), expires ${iso(b.expiry)}`);
  }));

slotsCommand
  .command('release')
  .description('Release the unused slots of expired batches (a batch that has not expired is refused)')
  .option('--batch <id>', 'Only this batch')
  .action(async (opts: { batch?: string }, cmd: Command) => run(cmd, async (kit) => {
    if (opts.batch !== undefined && !/^\d+$/.test(opts.batch)) throw new Error('--batch must be a batch number');
    const r = await kit.releasePaymentBatches({
      account: cmd.optsWithGlobals<{ account?: `0x${string}` }>().account,
      ...(opts.batch !== undefined ? { batchId: BigInt(opts.batch) } : {}),
    });
    for (const b of r.released) printField(`Released #${b.batchId}`, `${b.unusedSlots} unused slots, ${formatUsdLimit(b.freedUSD)} freed, tx ${b.txHashes.join(', ')}`);
    for (const b of r.notExpired) printField(`Not expired #${b.batchId}`, `${b.status}, expires ${iso(b.expiry)}`);
    if (r.released.length === 0) console.log(chalk.gray('Nothing released.'));
  }));

export { limitsCommand, emergencyCommand, slotsCommand };
