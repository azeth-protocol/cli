import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { resolveOptions } from '../utils/config.js';
import { usd } from '../utils/account-view.js';
import { printHeader, printField, printWarnings, formatAddress } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { accountOption, openKit } from '../utils/run.js';

export const statusCommand = accountOption(new Command('status'))
  .description('Balances of your key and your accounts with USD values, and warnings. Everything else: azeth limits show')
  .action(async (_opts, cmd: Command) => {
    try {
      const cliOpts = resolveOptions(cmd);

      const spinner = ora('Connecting...').start();
      const kit = await openKit(cmd, cliOpts);
      spinner.text = 'Fetching account balances...';

      const allBalances = await kit.getAllBalances();

      spinner.stop();

      printHeader('Azeth Account Status');
      printField('Owner', chalk.cyan(kit.address));
      printField('Chain', cliOpts.chain);

      const warnings: string[] = [];
      for (const [i, account] of allBalances.accounts.entries()) {
        printHeader(`${account.label} (${formatAddress(account.account)})`);
        if (i > 0) { // not the key itself
          const state = await Promise.resolve().then(() => kit.getAccountState(account.account)).catch(() => null);
          printField('Account', account.account);
          printField('Can pay', !state ? chalk.gray('unknown (the account could not be read)') : state.frozen ? chalk.red.bold('NO, it is frozen') : chalk.green('yes'));
          if (state) printField('Used in 24 hours', `${usd(state.usage.spentUSD)} of ${usd(state.limits.dailyUSD)}`);
          warnings.push(...(state?.warnings ?? []).map((warning) => `${account.label}: ${warning}`));
        }
        for (const tb of account.balances) {
          printField(tb.symbol, `${tb.balanceFormatted} ${tb.symbol} (${tb.usdFormatted})`);
        }
        if (account.balances.length > 1) {
          printField('Total', chalk.bold(account.totalUSDFormatted));
        }
      }

      if (allBalances.accounts.length === 1) {
        console.log('\n  No account is listed for this key. The factory lists one under its first owner key only: if this key was given an account later, name it with --account.');
      }
      printHeader('Grand Total');
      console.log(`  ${chalk.bold.green(allBalances.grandTotalUSDFormatted)}`);
      printWarnings(warnings);

      console.log();
      await kit.destroy();
    } catch (err) {
      fail(err);
    }
  });
