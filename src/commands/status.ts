import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { resolveOptions, createKit } from '../utils/config.js';
import { FEE_BUDGET_ZERO_NOTICE, UNPROTECTED_WARNING } from '@azeth/common';
import { printHeader, printField, printError, formatAddress } from '../utils/display.js';

export const statusCommand = new Command('status')
  .description('Check account balances with USD values')
  .action(async (_opts, cmd: Command) => {
    try {
      const cliOpts = resolveOptions(cmd);

      const spinner = ora('Connecting...').start();
      const kit = await createKit(cliOpts);
      spinner.text = 'Fetching account balances...';

      const allBalances = await kit.getAllBalances();

      spinner.stop();

      printHeader('Azeth Account Status');
      printField('Owner', chalk.cyan(kit.address));
      printField('Chain', cliOpts.chain);

      let anyUnprotected = false;
      for (const [i, account] of allBalances.accounts.entries()) {
        printHeader(`${account.label} (${formatAddress(account.account)})`);
        if (i > 0) { // smart accounts: owner + guardrails read from the chain
          const p = await Promise.resolve().then(() => kit.getAccountProtection(account.account)).catch(() => null);
          anyUnprotected ||= p?.level === 'unprotected';
          printField('Protection', !p ? chalk.gray('unknown (guardrails could not be read)')
            : p.level === 'unprotected' ? chalk.red.bold('UNPROTECTED') : chalk.green('protected'));
          for (const reason of p?.reasons ?? []) console.log(chalk.red(`    - ${reason}`));
          // A fee budget of 0 means no self-paid operation validates; say so and name the call that sets it
          const fb = await Promise.resolve().then(() => kit.getFeeBudget(account.account)).catch(() => null);
          if (fb && fb.budgetWei === 0n) printField('Fee budget', chalk.red.bold(FEE_BUDGET_ZERO_NOTICE));
        }
        for (const tb of account.balances) {
          printField(tb.symbol, `${tb.balanceFormatted} ${tb.symbol} (${tb.usdFormatted})`);
        }
        if (account.balances.length > 1) {
          printField('Total', chalk.bold(account.totalUSDFormatted));
        }
      }

      printHeader('Grand Total');
      console.log(`  ${chalk.bold.green(allBalances.grandTotalUSDFormatted)}`);
      if (anyUnprotected) console.log(`\n${chalk.red.bold(`  ${UNPROTECTED_WARNING}`)}`);

      console.log();
      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });
