import { Command } from 'commander';
import chalk from 'chalk';
import { isoTime, usd } from '../utils/account-view.js';
import { printField } from '../utils/display.js';
import { invalid, withKit } from '../utils/run.js';

const slotsCommand = new Command('slots')
  .description('Reserved payment-slot batches: list, release the unused slots of expired ones')
  .option('--account <address>', 'Your account (default: your first)');

slotsCommand
  .command('list')
  .description('List the recent batches with their status (live, void, releasable, released)')
  .action(async (_opts, cmd: Command) => withKit(cmd, async (kit, account) => {
    const list = await kit.listPaymentBatches({ account });
    if (list.batches.length === 0) { console.log(chalk.green('No payment-slot batches.')); return; }
    for (const b of list.batches) printField(`#${b.batchId}`, `${b.status}, ${b.count} slots (${b.released} checked), expires ${isoTime(b.expiry)}`);
  }, { anyKey: true }));

slotsCommand
  .command('release')
  .description('Release the unused slots of expired batches (a batch that has not expired is refused)')
  .option('--batch <id>', 'Only this batch')
  .action(async (opts: { batch?: string }, cmd: Command) => withKit(cmd, async (kit, account) => {
    if (opts.batch !== undefined && !/^\d+$/.test(opts.batch)) invalid('--batch', 'must be a batch number.');
    const r = await kit.releasePaymentBatches({ account, ...(opts.batch !== undefined ? { batchId: BigInt(opts.batch) } : {}) });
    for (const b of r.released) printField(`Released #${b.batchId}`, `${b.unusedSlots} unused slots, ${usd(b.freedUSD)} freed, tx ${b.txHashes.join(', ')}`);
    for (const b of r.notExpired) printField(`Not expired #${b.batchId}`, `${b.status}, expires ${isoTime(b.expiry)}`);
    if (r.released.length === 0) console.log(chalk.gray('Nothing released.'));
  }));

export { slotsCommand };
