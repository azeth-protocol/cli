import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createPublicClient, formatUnits, http } from 'viem';
import { AZETH_CONTRACTS, SUPPORTED_CHAINS, TOKENS, resolveViemChain, type SupportedChainName } from '@azeth/common';
import {
  createGuardianContext,
  getPendingGuardrailChanges,
  guardianEvacuate,
  vetoGuardrailChange,
  type PendingGuardrailChange,
} from '@azeth/sdk';
import { resolveOptions } from '../utils/config.js';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';

const NATIVE = '0x0000000000000000000000000000000000000000' as const;
const isAddress = (a: string): a is `0x${string}` => /^0x[0-9a-fA-F]{40}$/.test(a);

/** Guardian clients from AZETH_GUARDIAN_KEY (the guardian's own key; never printed). Refused when the key is the
 *  owner key AZETH_PRIVATE_KEY. */
export function guardianContextFromEnv(chain: SupportedChainName, rpcUrl?: string): ReturnType<typeof createGuardianContext> {
  const key = process.env['AZETH_GUARDIAN_KEY']?.trim();
  if (!key) throw new Error('AZETH_GUARDIAN_KEY is not set. Guardian actions are signed by the guardian\'s own key (not the owner key).');
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('AZETH_GUARDIAN_KEY is malformed (0x followed by 64 hex characters).');
  const owner = process.env['AZETH_PRIVATE_KEY']?.trim();
  return createGuardianContext({
    chain,
    guardianKey: key as `0x${string}`,
    ownerKey: owner && /^0x[0-9a-fA-F]{64}$/.test(owner) ? owner as `0x${string}` : undefined,
    rpcUrl,
  });
}

/** One line per pending change, for the watcher. */
export function formatPendingChange(c: PendingGuardrailChange): string {
  const when = c.status === 'waiting'
    ? `executable in ${Math.ceil(Number(c.secondsUntilExecutable) / 60)} min`
    : c.status === 'executable' ? 'EXECUTABLE NOW' : 'expired';
  const what = c.proposed ? (c.loosens.length ? `loosens: ${c.loosens.join(', ')}` : 'tightening only') : 'proposed values unknown';
  return `${c.account}  ${when}  ${what}  (change ${c.changeHash.slice(0, 10)}…)`;
}

const guardianCommand = new Command('guardian')
  .description('Guardian actions (signed by AZETH_GUARDIAN_KEY, never the owner key): veto, evacuate, watch');

guardianCommand
  .command('veto')
  .description('Veto the pending guardrail change of an account you guard (direct call, guardian pays gas)')
  .argument('<account>', 'Smart account address')
  .action(async (account: string, _opts, cmd: Command) => {
    try {
      if (!isAddress(account)) throw new Error('Invalid account address');
      const cliOpts = resolveOptions(cmd);
      const spinner = ora('Vetoing pending guardrail change...').start();
      const ctx = guardianContextFromEnv(cliOpts.chain, cliOpts.rpcUrl);
      const r = await vetoGuardrailChange(ctx, account);
      spinner.stop();
      printHeader('Guardrail Change Vetoed');
      printField('Account', r.account);
      printField('Guardian', ctx.guardian);
      printField('Change', r.changeHash);
      printField('Tx Hash', chalk.cyan(r.txHash));
      printSuccess('The pending change was deleted.');
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

guardianCommand
  .command('evacuate')
  .description('Move the whole balance of one token to the account\'s registered emergency address, immediately')
  .argument('<account>', 'Smart account address')
  .option('--token <token>', 'ETH (native), USDC, or a token address', 'USDC')
  .action(async (account: string, opts: { token: string }, cmd: Command) => {
    try {
      if (!isAddress(account)) throw new Error('Invalid account address');
      const cliOpts = resolveOptions(cmd);
      const t = opts.token.trim();
      const token = /^(eth|native)$/i.test(t) ? NATIVE : /^usdc$/i.test(t) ? TOKENS[cliOpts.chain].USDC : isAddress(t) ? t : null;
      if (!token) throw new Error(`Unknown token "${opts.token}" (use ETH, USDC, or a token address)`);
      const spinner = ora('Evacuating...').start();
      const ctx = guardianContextFromEnv(cliOpts.chain, cliOpts.rpcUrl);
      const r = await guardianEvacuate(ctx, account, token);
      spinner.stop();
      const decimals = token === NATIVE ? 18 : token.toLowerCase() === TOKENS[cliOpts.chain].USDC.toLowerCase() ? 6 : undefined;
      printHeader('Guardian Evacuation');
      printField('Account', r.account);
      printField('Token', r.token === NATIVE ? 'native' : r.token);
      printField('Moved', decimals !== undefined ? formatUnits(r.amount, decimals) : r.amount.toString());
      printField('To', `${r.to} (registered emergency address)`);
      printField('Tx Hash', chalk.cyan(r.txHash));
      printSuccess(r.amount === 0n ? 'Nothing to move (zero balance); payment slots voided.' : 'Evacuated.');
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

guardianCommand
  .command('watch')
  .description('Report pending guardrail changes of the given accounts (read-only; polls until stopped unless --once)')
  .argument('<accounts...>', 'Smart account addresses')
  .option('--interval <seconds>', 'Polling interval in seconds', '300')
  .option('--once', 'Check once and exit')
  .action(async (accounts: string[], opts: { interval: string; once?: boolean }, cmd: Command) => {
    try {
      const bad = accounts.find((a) => !isAddress(a));
      if (bad) throw new Error(`Invalid account address: ${bad}`);
      const cliOpts = resolveOptions(cmd);
      const publicClient = createPublicClient({
        chain: resolveViemChain(cliOpts.chain),
        transport: http(cliOpts.rpcUrl ?? SUPPORTED_CHAINS[cliOpts.chain].rpcDefault),
      });
      const gm = AZETH_CONTRACTS[cliOpts.chain].guardianModule;
      const intervalMs = Math.max(30, Number.parseInt(opts.interval, 10) || 300) * 1000;
      const seen = new Map<string, string>();
      for (;;) {
        const changes = await getPendingGuardrailChanges(publicClient as never, gm, accounts as `0x${string}`[]);
        const fresh = changes.filter((c) => seen.get(`${c.account}:${c.changeHash}`) !== c.status);
        for (const c of fresh) {
          seen.set(`${c.account}:${c.changeHash}`, c.status);
          console.log(`${new Date().toISOString()}  ${c.status === 'expired' ? chalk.gray(formatPendingChange(c)) : chalk.yellow(formatPendingChange(c))}`);
        }
        if (opts.once) {
          if (changes.length === 0) console.log(chalk.green('No pending guardrail changes.'));
          else console.log(chalk.gray('Veto unwanted changes with: azeth guardian veto <account>'));
          return;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

export { guardianCommand };
