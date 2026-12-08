import chalk from 'chalk';
import { UNPROTECTED_WARNING, type ProtectionClassification } from '@azeth/common';

/** Print a prominent UNPROTECTED warning with its reasons and how to supply a separate guardian/emergency address.
 *  @param classification - classifyProtection result for the account about to be created */
export function printUnprotectedWarning(classification: ProtectionClassification): void {
  const bar = chalk.red.bold('!'.repeat(72));
  console.log(`\n${bar}\n${chalk.red.bold(`  ${UNPROTECTED_WARNING}`)}`);
  for (const reason of classification.reasons) console.log(chalk.red(`    - ${reason}`));
  console.log(chalk.yellow('  Separate guardian:          --guardian <address>  or  AZETH_GUARDIAN_KEY=0x...'));
  console.log(chalk.yellow('  Separate emergency address: --emergency-address <address>  or  AZETH_EMERGENCY_ADDRESS=0x...'));
  console.log(`${bar}\n`);
}
