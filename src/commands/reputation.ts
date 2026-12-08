import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { resolveOptions, createKit } from '../utils/config.js';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';

const MAX_UINT256 = (1n << 256n) - 1n;

/** Parse a decimal agent id (0 … 2^256−1), or null. */
export function parseAgentId(s: string): bigint | null {
  if (!/^\d+$/.test(s)) return null;
  const n = BigInt(s);
  return n <= MAX_UINT256 ? n : null;
}

const reputationCommand = new Command('reputation')
  .description('Ratings and reputation (open rule rep-v2.1: your own view, public complaints, unverified facts; no global score)');

reputationCommand
  .command('show')
  .description('Show a seller\'s standing: your own view (from your payments), complaints, and labelled public facts')
  .argument('<agentId>', 'ERC-8004 agent id of the seller')
  .action(async (agentIdStr: string, _opts, cmd: Command) => {
    try {
      const agentId = parseAgentId(agentIdStr);
      if (agentId === null) throw new Error('Agent ID must be a non-negative integer below 2^256');
      const spinner = ora('Fetching reputation...').start();
      const kit = await createKit(resolveOptions(cmd));
      const r = await kit.getReputation(agentId);
      spinner.stop();

      printHeader(`Agent #${agentIdStr} (rule ${r.ruleVersion})`);
      const own = r.ownView;
      if (!own) printField('Your view', chalk.gray('no reader: no score'));
      else if (own.status === 'cold-start' || own.score === null) printField('Your view', chalk.gray('no payment history in 90 days: no own view, no score'));
      else printField('Your view', `${own.score.toFixed(1)} on [-100, 100] (from your own payments; others see other scores)`);

      const c = r.complaints;
      printField('Complaints', `${c.open.count} open (${c.open.clusters} funding clusters, $${c.open.weightUsd.toFixed(2)} weight), ${c.resolved.count} resolved`);
      if (c.avoidForNewAgents) console.log(chalk.red('  New agents should avoid this seller (open complaints from 3+ funding clusters).'));
      for (const item of c.items.slice(0, 10)) {
        console.log(`    ${item.status.padEnd(20)} ${String(item.value).padStart(6)}  ${item.rater}  #${String(item.feedbackIndex)}  ${item.feedbackURI ?? ''}`);
      }
      const f = r.publicFacts;
      console.log(chalk.gray(`  ${f.label}`));
      printField('Age', f.ageDays === null ? 'unknown' : `${f.ageDays} days`);
      printField('Received (90 d)', `$${f.volumeWindowUsd.toFixed(2)} from ${f.payingCustomers} customers (${f.customerClusters} clusters)`);
      printField('Refund rate', f.refundRate === null ? 'n/a' : `${(f.refundRate * 100).toFixed(1)}%`);
      console.log();
      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

reputationCommand
  .command('give')
  .description('Rate a seller from your smart account (below 0 = public complaint; weighs what you paid it in 90 days)')
  .argument('<agentId>', 'ERC-8004 agent id of the seller')
  .argument('<rating>', 'Rating from -100 to 100 (decimals allowed)')
  .option('--tag <tag>', 'Tag (e.g. quality)')
  .option('--uri <url>', 'Where the rating\'s text lives (shown with complaints)')
  .option('--endpoint <url>', 'Endpoint the rating is about')
  .action(async (agentIdStr: string, ratingStr: string, opts: { tag?: string; uri?: string; endpoint?: string }, cmd: Command) => {
    try {
      const agentId = parseAgentId(agentIdStr);
      if (agentId === null) throw new Error('Agent ID must be a non-negative integer below 2^256');
      const rating = Number(ratingStr);
      if (!Number.isFinite(rating) || rating < -100 || rating > 100) throw new Error('Rating must be a number between -100 and 100');
      if (opts.tag !== undefined && (opts.tag.length > 64 || !/^[\x20-\x7E]*$/.test(opts.tag))) throw new Error('Tag must be at most 64 printable characters');
      const spinner = ora('Rating...').start();
      const kit = await createKit(resolveOptions(cmd));
      const txHash = await kit.rate({ agentId, value: rating, tag1: opts.tag, feedbackURI: opts.uri, endpoint: opts.endpoint });
      spinner.stop();
      printHeader('Rating recorded');
      printField('Agent ID', agentIdStr);
      printField('Rating', `${rating}${rating < 0 ? ' (public complaint)' : ''}`);
      printField('Tx Hash', chalk.cyan(txHash));
      printSuccess('It weighs what this account paid the seller in the 90 days before now (minus refunds).');
      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

reputationCommand
  .command('withdraw')
  .description('Withdraw your live rating of a seller')
  .argument('<agentId>', 'ERC-8004 agent id of the seller')
  .action(async (agentIdStr: string, _opts, cmd: Command) => {
    try {
      const agentId = parseAgentId(agentIdStr);
      if (agentId === null) throw new Error('Agent ID must be a non-negative integer below 2^256');
      const kit = await createKit(resolveOptions(cmd));
      const txHash = await kit.withdrawRating(agentId);
      printSuccess(`Rating withdrawn (tx ${txHash}).`);
      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

reputationCommand
  .command('respond')
  .description('Answer a rating about your own service (shown with it; changes no weight)')
  .argument('<agentId>', 'Your ERC-8004 agent id')
  .argument('<client>', 'The customer who wrote the rating')
  .argument('<feedbackIndex>', 'The rating\'s feedback index (see "reputation show")')
  .argument('<responseUri>', 'Where your answer lives')
  .action(async (agentIdStr: string, client: string, indexStr: string, responseURI: string, _opts, cmd: Command) => {
    try {
      const agentId = parseAgentId(agentIdStr);
      if (agentId === null) throw new Error('Agent ID must be a non-negative integer below 2^256');
      if (!/^0x[0-9a-fA-F]{40}$/.test(client)) throw new Error('Invalid client address');
      if (!/^\d+$/.test(indexStr)) throw new Error('feedbackIndex must be a non-negative integer');
      const kit = await createKit(resolveOptions(cmd));
      const txHash = await kit.respondToRating({ agentId, client: client as `0x${string}`, feedbackIndex: BigInt(indexStr), responseURI });
      printSuccess(`Response recorded (tx ${txHash}).`);
      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

export { reputationCommand };
