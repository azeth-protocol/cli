import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createPublicClient, formatUnits, http } from 'viem';
import { AZETH_CONTRACTS, SUPPORTED_CHAINS, TOKENS, formatTokenAmount, resolveViemChain, type SupportedChainName } from '@azeth/common';
import {
  createGuardianContext,
  getPendingGuardrailChanges,
  guardianEvacuate,
  vetoGuardrailChange,
  type GuardianRequestReview,
  type PendingGuardrailChange,
} from '@azeth/sdk';
import { createKit, resolveOptions } from '../utils/config.js';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';

const NATIVE = '0x0000000000000000000000000000000000000000' as const;
const isAddress = (a: string): a is `0x${string}` => /^0x[0-9a-fA-F]{40}$/.test(a);

/** Guardian clients (the key is never printed). Key: AZETH_GUARDIAN_KEY when set, otherwise this process's own key
 *  (AZETH_PRIVATE_KEY) — a guardian that also runs its own identity with one key can guard other accounts with it.
 *  The SDK checks on-chain that the key is the TARGET account's guardian and refuses when it is that account's owner. */
export function guardianContextFromEnv(chain: SupportedChainName, rpcUrl?: string): ReturnType<typeof createGuardianContext> {
  const explicit = process.env['AZETH_GUARDIAN_KEY']?.trim();
  const key = explicit || process.env['AZETH_PRIVATE_KEY']?.trim();
  const source = explicit ? 'AZETH_GUARDIAN_KEY' : 'AZETH_PRIVATE_KEY';
  if (!key) throw new Error('No key: set AZETH_GUARDIAN_KEY (or AZETH_PRIVATE_KEY when this key is the guardian). Guardian actions are signed by the guardian\'s key.');
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${source} is malformed (0x followed by 64 hex characters).`);
  return createGuardianContext({ chain, guardianKey: key as `0x${string}`, rpcUrl });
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
  .description('Guardian actions (signed by the guardian key: AZETH_GUARDIAN_KEY, or your own key when it is the account\'s guardian): veto, evacuate, watch, requests, approve, reject; and complete (owner)');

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

guardianCommand
  .command('requests')
  .description('List co-signature requests in your XMTP inbox, each checked before you sign (action decoded from the operation)')
  .option('--all', 'Include answered and expired requests')
  .action(async (opts: { all?: boolean }, cmd: Command) => {
    try {
      const kit = await createKit(resolveOptions(cmd));
      try {
        const now = BigInt(Math.floor(Date.now() / 1000));
        const list = (await kit.listGuardianRequests())
          .filter((r) => opts.all || (!r.answered && !(r.review.validUntil !== undefined && r.review.validUntil <= now)));
        if (list.length === 0) { console.log(chalk.green('No open guardian requests.')); return; }
        for (const r of list) console.log(formatGuardianRequest(r));
        console.log(chalk.gray('Approve: azeth guardian approve <requestId>   Reject: azeth guardian reject <requestId> --reason "..."'));
      } finally { await kit.destroy(); }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

guardianCommand
  .command('approve')
  .description('Approve one verified co-signature request: signs its operation hash with the guardian key and sends it back')
  .argument('<requestId>', 'Request id (from: azeth guardian requests)')
  .action(async (requestId: string, _opts, cmd: Command) => {
    try {
      const kit = await createKit(resolveOptions(cmd));
      try {
        const r = await kit.approveGuardianRequest(requestId);
        printHeader('Guardian Request Approved');
        console.log(formatGuardianRequest({ request: { requestId }, from: r.sentTo, review: r.review }));
        printSuccess(`Signature sent to ${r.sentTo}; the owner completes it with: azeth guardian complete ${requestId}`);
      } finally { await kit.destroy(); }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

guardianCommand
  .command('reject')
  .description('Reject one co-signature request (nothing is signed)')
  .argument('<requestId>', 'Request id')
  .option('--reason <text>', 'Reason sent to the requester')
  .action(async (requestId: string, opts: { reason?: string }, cmd: Command) => {
    try {
      const kit = await createKit(resolveOptions(cmd));
      try {
        const r = await kit.rejectGuardianRequest(requestId, opts.reason);
        printSuccess(`Rejected ${requestId}; sent to ${r.sentTo}.`);
      } finally { await kit.destroy(); }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

guardianCommand
  .command('complete')
  .description('OWNER: complete a co-signature request — sends the co-signed operation once the guardian approved')
  .argument('<requestId>', 'Request id returned when the request was sent')
  .action(async (requestId: string, _opts, cmd: Command) => {
    try {
      const kit = await createKit(resolveOptions(cmd));
      try {
        const r = await kit.completeGuardianCosignature(requestId);
        printField('Request', requestId);
        printField('Status', r.status);
        if (r.status === 'submitted') { printField('Tx Hash', chalk.cyan(r.txHash)); printSuccess('Approved by the guardian and sent.'); }
        else if (r.status === 'waiting') console.log(chalk.yellow(`The guardian ${r.guardian} has not answered yet (request expires ${r.expiresAt}). Nothing was sent.`));
        else if (r.status === 'rejected') console.log(chalk.red(`Rejected by the guardian${r.reason ? `: ${r.reason}` : ''}. Nothing was sent.`));
        else console.log(chalk.gray(`Expired: ${r.reason}. Nothing was sent.`));
      } finally { await kit.destroy(); }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

/** One block per request for the guardian: the action decoded from the operation, the check result, the expiry. */
export function formatGuardianRequest(r: { request: { requestId: string }; from: string; review: GuardianRequestReview }): string {
  const a = r.review.action;
  const what = !a ? 'unknown action'
    : a.kind === 'token_transfer' || a.kind === 'native_transfer'
      ? `transfer ${a.amountFormatted ?? a.amount?.toString() ?? '?'} to ${a.recipient ?? '?'}`
      : a.kind === 'whitelist_add' ? `allow ${a.token ?? '?'}` : `${a.kind} on ${a.target}`;
  const usd = r.review.usdValue !== undefined ? ` ($${formatTokenAmount(r.review.usdValue, 18, 2)})` : '';
  const status = r.review.verified ? chalk.green('verified') : chalk.red(`NOT verified: ${r.review.problems.join(' ')}`);
  const until = r.review.validUntil !== undefined ? ` valid until ${new Date(Number(r.review.validUntil) * 1000).toISOString()}` : '';
  return `${r.request.requestId}  account ${r.review.account}  ${what}${usd}  from ${r.from}${until}\n  ${status}`;
}

export { guardianCommand };
