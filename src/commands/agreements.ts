import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { tokenAmount } from '../utils/account-view.js';
import { printHeader, printField, printSuccess, printError, printWarnings } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { invalid, openKit, withKit } from '../utils/run.js';

const agreementsCommand = new Command('agreements')
  .description('Recurring payment agreements: create, execute')
  .option('--account <address>', 'The account that pays (default: your first)');

agreementsCommand
  .command('create')
  .description('Create a new recurring payment agreement')
  .requiredOption('--payee <address>', 'Payment recipient address')
  .requiredOption('--token <address>', 'Payment token address (e.g., USDC)')
  .requiredOption('--amount <amount>', 'Payment amount per interval (in token smallest unit)')
  .requiredOption('--interval <seconds>', 'Payment interval in seconds (min 3600)')
  .option('--max-executions <n>', 'Most amounts to pay in total (0: 365 amounts)', '0')
  .action(async (_opts, cmd: Command) => {
    try {
      const localOpts = cmd.opts<{
        payee: string;
        token: string;
        amount: string;
        interval: string;
        maxExecutions: string;
      }>();

      // Validate inputs
      if (!/^0x[0-9a-fA-F]{40}$/.test(localOpts.payee)) {
        printError('Invalid payee address');
        process.exit(1);
      }
      if (!/^0x[0-9a-fA-F]{40}$/.test(localOpts.token)) {
        printError('Invalid token address');
        process.exit(1);
      }
      if (!/^\d+$/.test(localOpts.amount) || localOpts.amount === '0') {
        printError('Amount must be a positive integer greater than 0');
        process.exit(1);
      }
      const interval = parseInt(localOpts.interval, 10);
      if (isNaN(interval) || interval < 3600) {
        printError('Interval must be at least 3600 seconds (1 hour)');
        process.exit(1);
      }

      const spinner = ora('Creating payment agreement...').start();
      const kit = await openKit(cmd);

      const result = await kit.createPaymentAgreement({
        payee: localOpts.payee as `0x${string}`,
        token: localOpts.token as `0x${string}`,
        amount: BigInt(localOpts.amount),
        interval,
        maxExecutions: parseInt(localOpts.maxExecutions, 10) || undefined,
      });

      spinner.stop();

      printHeader('Payment Agreement Created');
      printField('Agreement ID', result.agreementId.toString());
      printField('Payee', localOpts.payee);
      printField('Token', localOpts.token);
      printField('Amount', localOpts.amount);
      printField('Interval', `${interval} seconds`);
      printField('Tx Hash', chalk.cyan(result.txHash));
      const { agreement, obstacle } = result;
      if (agreement) printField('At most in total', `${agreement.totalCap} (computed by the contract)`);
      printSuccess(`The agreement exists. Its first payment is due in ${interval} seconds. Anybody can trigger a payment that is due.`);
      printWarnings([
        ...(obstacle ? [`As things are now, its next payment would be refused: ${obstacle}`] : []),
        'A freeze, its end and a new owner key end every agreement for good.',
      ]);

      console.log();
      await kit.destroy();
    } catch (err) {
      fail(err);
    }
  });

agreementsCommand
  .command('execute')
  .description('Trigger the payment of an agreement that is due. Anybody can do this for any account, for example the payee; the account pays, and this key pays the gas')
  .argument('<number>', 'Number of the agreement')
  .option('--regular-only', 'One regular amount at most, whatever is due; the rest stays due. For a payee that takes only its exact price, or a token that moves only so much at once')
  .action(async (raw: string, { regularOnly }: { regularOnly?: true }, cmd: Command) => withKit(cmd, async (kit, account) => {
    if (!/^\d{1,78}$/.test(raw)) invalid('<number>', 'must be the number of an agreement.');
    const agreementId = BigInt(raw);
    const { payee, token } = await kit.getAgreement(agreementId, account);
    const { txHash, amount, fee, moreDue, note } = await kit.executeAgreement(agreementId, account, regularOnly ? { regularOnly } : {});
    printHeader('Agreement Paid');
    printField('Paid', `${tokenAmount(kit.chainName, token, amount)} to ${payee}`);
    if (fee > 0n) printField('Fee', tokenAmount(kit.chainName, token, fee));
    printField('Tx Hash', chalk.cyan(txHash));
    if (note) printWarnings([note]);
    if (moreDue) console.log('  More is due and can be paid now: run this again.');
  }, { anyKey: true }));

export { agreementsCommand };
