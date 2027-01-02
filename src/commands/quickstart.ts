import { Command } from 'commander';
import chalk from 'chalk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { AzethKit } from '@azeth/sdk';
import { isValidPrivateKey } from '@azeth/common';
import { createKit, fromEnv, resolveOptions } from '../utils/config.js';
import { newAuthorities, requestCreation } from '../utils/creation.js';
import { printField, printHeader } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { keyFileExists, loadKey, saveKey } from '../utils/key-persistence.js';

/** The owner key: AZETH_PRIVATE_KEY, then the existing key file, then a new key. A file that holds no valid key is never replaced.
 *  @throws Error for a key that is there and not valid */
function ownerKey(): { privateKey: `0x${string}`; source: string; isNew?: true } {
  const envKey = fromEnv('AZETH_PRIVATE_KEY');
  if (envKey) {
    if (!isValidPrivateKey(envKey)) throw new Error('AZETH_PRIVATE_KEY is set but is not a valid key (0x followed by 64 hex characters).');
    return { privateKey: envKey as `0x${string}`, source: 'AZETH_PRIVATE_KEY' };
  }
  const fileKey = loadKey();
  if (fileKey) return { privateKey: fileKey as `0x${string}`, source: '~/.azeth/key (existing)' };
  if (keyFileExists()) throw new Error('~/.azeth/key exists but does not hold a valid key; refusing to overwrite it. Fix or move the file, or set AZETH_PRIVATE_KEY.');
  return { privateKey: generatePrivateKey(), source: 'generated, saved to ~/.azeth/key', isNew: true };
}

export const quickstartCommand = new Command('quickstart')
  .description('Make an owner key if there is none, and the request for an account with the default limits. The guardian then signs it on another device')
  .option('--guardian <address>', 'Required: address of the human who confirms every change, with a key on another device')
  .option('--emergency-address <address>', 'Required: where the funds go in an emergency (or AZETH_EMERGENCY_ADDRESS)')
  .option('--out <file>', 'File for the request (default: azeth-creation-<address>.json)')
  .action(async (flags: { guardian?: string; emergencyAddress?: string; out?: string }, cmd: Command) => {
    let kit: AzethKit | undefined;
    try {
      const options = resolveOptions(cmd);
      const { privateKey, source, isNew } = ownerKey();
      const { address } = privateKeyToAccount(privateKey);
      const { guardian, emergencyAddress } = newAuthorities(address, flags);
      kit = await createKit(options, { privateKey });
      // Only now: a wrong flag must not leave a key behind
      if (isNew && !saveKey(privateKey)) throw new Error('Could not save the generated key to ~/.azeth/key; nothing was created. Set AZETH_PRIVATE_KEY and retry.');
      printHeader('Azeth Quickstart');
      printField('Key Source', source);
      printField('Owner key', address);
      if (isNew) console.log(chalk.yellow('  A new key was made for the agent on this device. It is in ~/.azeth/key, readable by you only. Keep a copy.'));
      await requestCreation(kit, { guardian, emergencyAddress }, flags.out);
    } catch (err) {
      fail(err);
    } finally {
      await kit?.destroy();
    }
  });
