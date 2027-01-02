import { writeFileSync } from 'node:fs';
import { creationRequestToText, type AzethKit, type ModuleSelection, type PrepareAccountParams, type PreparedAccount } from '@azeth/sdk';
import { AzethError, EMERGENCY_ADDRESS_NOTE, checkAuthorities, type AccountAuthorities, type ProposalWarningCode } from '@azeth/common';
import { isoTime, printLimits } from './account-view.js';
import { fromEnv, parseChain } from './config.js';
import { printField, printHeader, printSuccess, printWarnings } from './display.js';
import { addressFlag, invalid } from './run.js';

/** Codes of warnings that a human has said yes to, separated by commas. */
export function acceptedCodes(raw: string | undefined): ProposalWarningCode[] {
  if (raw === undefined) return [];
  const codes = raw.split(',').map((code) => code.trim());
  if (codes.some((code) => !/^[A-Z_]+$/.test(code))) invalid('--accept', 'names codes of warnings, separated by commas, such as FEED_NOT_KNOWN.');
  return codes as ProposalWarningCode[];
}

/** Recipients of the bridge, each as `<chain>=<address>`. */
export function bridgeRecipients(values: readonly string[], flag: string): NonNullable<ModuleSelection['bridge']>['recipients'] {
  return values.map((value) => {
    const [chain = '', address = '', ...more] = value.split('=');
    if (!chain || !address || more.length > 0) invalid(flag, `"${value}" must be <chain>=<address>.`);
    return { chain: parseChain(chain), recipient: addressFlag(address, flag) };
  });
}

/** The guardian and the emergency address of a new account. Nothing stands in for a missing one.
 *  @throws AzethError INVALID_INPUT that names the flag */
export function newAuthorities(owner: `0x${string}`, flags: { guardian?: string; emergencyAddress?: string }): AccountAuthorities & { warning?: string } {
  const emergencyAddress = flags.emergencyAddress ?? fromEnv('AZETH_EMERGENCY_ADDRESS');
  if (!flags.guardian) invalid('--guardian', 'an account needs a guardian: the address of a human, whose key is on another device than this one.');
  if (!emergencyAddress) invalid('--emergency-address', 'an account needs an address where its funds go in an emergency, best an address that is neither key (or set AZETH_EMERGENCY_ADDRESS).');
  try {
    return checkAuthorities({ owner, guardian: addressFlag(flags.guardian!, '--guardian'), emergencyAddress: addressFlag(emergencyAddress!, flags.emergencyAddress ? '--emergency-address' : 'AZETH_EMERGENCY_ADDRESS') });
  } catch (err) {
    if (err instanceof AzethError) throw new AzethError(`${err.message} Nothing was created.`, err.code, err.details);
    throw err;
  }
}

/** Prepare an account and write the request for its guardian. Nothing is sent. */
export async function requestCreation(kit: AzethKit, params: PrepareAccountParams, out?: string): Promise<void> {
  handOver(kit, await kit.prepareAccount(params), out);
}

/** Write a prepared request to a file and say what the guardian does with it. */
export function handOver(kit: AzethKit, prepared: PreparedAccount, out?: string): void {
  if (prepared.exists) {
    printHeader('This Account Exists Already');
    printField('Account', prepared.account);
    printWarnings(prepared.warnings);
    console.log('  Nothing was signed. For a second account with the same configuration name another --salt.');
    return;
  }
  const { account, request, warnings } = prepared;
  const { config, deadline, kind } = request;
  const file = out ?? `azeth-creation-${account.slice(2, 10)}.json`;
  writeFileSync(file, creationRequestToText(request));
  printHeader(kind === 'empty' ? 'Request for an EMPTY Account' : 'Request for a New Account');
  printField('Account', `${account} (it does not exist yet: send nothing there)`);
  printField('Chain', kit.chainName);
  printField('Owner key', config.owner);
  printField('Guardian', config.guardian);
  printField('Emergency address', config.emergencyAddress);
  if (kind === 'account') printLimits(config.limits, kit.chainName);
  printField('File', file);
  printField('Signatures count until', isoTime(deadline));
  printWarnings(warnings);
  printHeader('Is that so?');
  console.log(`  ${EMERGENCY_ADDRESS_NOTE} If not, make the request again with another address. The guardian is asked too.`);
  printHeader('Next');
  printSuccess('Nothing was sent. The guardian checks and signs this file on another device:');
  console.log('  azeth guardian sign-creation <file>');
  console.log(`  Then, here: azeth init --request ${file} --guardian-signature 0x...`);
}
