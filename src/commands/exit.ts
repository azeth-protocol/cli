import { Command, Option } from 'commander';
import chalk from 'chalk';
import type { ExitStatus, OwnerPath } from '@azeth/sdk';
import { isoTime, printMovedFunds, tokenAmount } from '../utils/account-view.js';
import { printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { collect, tokenFlag, withKit } from '../utils/run.js';

const exitCommand = new Command('exit')
  .description('Emergency exit to the registered emergency address, without the guardian: start, status, all, token')
  .option('--account <address>', 'The account (default: your first)');

function printExit({ account, started, open, openFrom, contested, emergencyAddress, possible, frozen }: ExitStatus): void {
  printHeader('Emergency Exit');
  printField('Account', account);
  printField('Goes to', emergencyAddress);
  printField('State', !started ? 'not started' : open ? 'open' : `opens on ${isoTime(openFrom)}`);
  printField('Frozen', frozen ? 'yes' : 'no');
  printWarnings([
    ...(possible ? [] : ['This account has no exit: its guardian is also its emergency address.']),
    ...(contested ? ['The guardian has cancelled an exit before. The next one opens 30 days after its start, and the guardian alone cannot cancel it.'] : []),
  ]);
}

/** Who pays for a call that the owner key may also make from its own address. */
export const viaOption = (): Option => new Option('--via <path>', 'operation: the account pays the gas. direct: the owner key does (default: what the account can pay)').choices(['operation', 'direct']);

exitCommand
  .command('start')
  .description('Freeze the account at once. One hour later anybody can send its funds to the emergency address. This key cannot take it back')
  .addOption(viaOption())
  .action(async ({ via }: { via?: OwnerPath }, cmd: Command) => withKit(cmd, async (kit) => {
    const { txHash, via: path, ...status } = await kit.startExit({ via });
    printExit(status);
    printField('Tx Hash', `${chalk.cyan(txHash)} (${path === 'operation' ? 'paid by the account' : 'paid by the owner key'})`);
    printSuccess('The exit has started and the account is frozen. When it is open: azeth exit all');
    console.log('  Every change that was open has ended. What both keys want to repair now has to be filed again: azeth propose');
  }));

exitCommand
  .command('status')
  .description('Whether an exit has started and when it opens')
  .action(async (_opts, cmd: Command) => withKit(cmd, async (kit, account) => { printExit(await kit.exitStatus(account)); }, { anyKey: true }));

exitCommand
  .command('all')
  .description('Send everything that an account whose exit is open is known to hold to its emergency address, one transaction for each token. Anybody can do this; this key pays the gas')
  .option('--token <token>', 'A further token the account holds: symbol or address. Can be repeated', collect, [])
  .action(async ({ token }: { token: string[] }, cmd: Command) => withKit(cmd, async (kit, account) => {
    const tokens = token.map((raw) => tokenFlag(raw, kit.chainName, '--token'));
    const funds = await kit.exitAll({ ...(account ? { account } : {}), ...(tokens.length > 0 ? { tokens } : {}) });
    printHeader('Emergency Exit');
    printField('To', `${funds.to} (the registered emergency address)`);
    printMovedFunds(kit.chainName, funds);
  }, { anyKey: true }));

exitCommand
  .command('token')
  .description('Send one token of an account whose exit is open to its emergency address. Anybody can do this; this key pays the gas')
  .argument('<token>', 'Symbol or address; "native" for the native currency')
  .action(async (raw: string, _opts, cmd: Command) => withKit(cmd, async (kit, account) => {
    const { token, amount, left, to, txHashes } = await kit.exitToken(tokenFlag(raw, kit.chainName, '<token>'), account);
    printField('Moved', tokenAmount(kit.chainName, token, amount));
    printField('To', `${to} (the registered emergency address)`);
    for (const txHash of txHashes) printField('Tx Hash', chalk.cyan(txHash));
    if (left > 0n) printWarnings([`Still there: ${tokenAmount(kit.chainName, token, left)}. This token moves only in parts: run this again.`]);
  }, { anyKey: true }));

export { exitCommand };
