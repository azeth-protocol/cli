import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { isAddressEqual, isHex, zeroAddress } from 'viem';
import { AzethError, KEEP_OLD_KEYS_NOTE, SINGLE_KEY_WARNING, SUPPORTED_CHAINS, parseProposal, type Proposal } from '@azeth/common';
import { AzethAccountAbi } from '@azeth/common/abis';
import { exitStatus, getAccountState, guardian, listProposals, moduleAddresses, type ProposalReview } from '@azeth/sdk';
import { LOOKED_FOR, isoTime, printAccountState, printMovedFunds, printOpenProposals, tokenAmount, tokenName, unreadWarning } from '../utils/account-view.js';
import { plain, printError, printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { describeError, fail } from '../utils/errors.js';
import { openDevice, requireAccount, requireGuardianKey, signing, type Device } from '../utils/guardian-device.js';
import {
  NO_END_NOTE, accountOfPayment, creationAddresses, letHumanDecide, paymentAddresses, printCallsForContract, printCosignatureReview, printCreationForContract, printCreationReview,
  printProposalReview, refuseProblems,
} from '../utils/guardian-review.js';
import { addressFlag, collect, invalid, readRequestFile, tokenFlag } from '../utils/run.js';

type Address = `0x${string}`;

const guardianCommand = new Command('guardian')
  .description('For the human who guards an account, on a device of their own: judge and confirm what the agent\'s side asks for, or stop the account')
  .configureHelp({ showGlobalOptions: true })
  .option('--account <address>', 'The account you guard. Kept in the profile after the first use')
  .option('--profile <name>', 'One profile for each account you guard', 'default');

/** Open the device, do the work. Errors are printed in words and end the process with code 1. */
async function onDevice(cmd: Command, signs: boolean, work: (device: Device) => Promise<void>): Promise<void> {
  try {
    await work(await openDevice(cmd, { signs }));
  } catch (err) {
    fail(err);
  }
}

async function waiting<T>(text: string, work: Promise<T>): Promise<T> {
  const spinner = ora(text).start();
  return work.finally(() => { spinner.stop(); });
}

/** The three addresses of an account. Asks no price, no module and no list, so nothing the agent did can hold it up. */
async function authoritiesOf({ ctx }: Device, account: Address) {
  // Refuses an account of another factory
  const exit = await exitStatus(ctx, account);
  const read = (functionName: 'owner' | 'guardian' | 'namedGuardian') => ctx.publicClient.readContract({ address: account, abi: AzethAccountAbi, functionName })
    .catch(() => { throw new AzethError('The endpoint did not answer. Nothing was signed or sent.', 'NETWORK_ERROR'); });
  const [owner, present, namedGuardian] = await Promise.all([read('owner'), read('guardian'), read('namedGuardian')]);
  return { account, owner, guardian: present, namedGuardian, exit };
}

/** The account of the device with its keys, for a command of the present guardian. */
async function guarded(device: Device) {
  const authorities = await waiting('Reading the account...', authoritiesOf(device, requireAccount(device)));
  requireGuardianKey(device, authorities);
  device.pin(authorities.account);
  return authorities;
}

// ── looking ──

guardianCommand
  .command('status')
  .description('The account as it is now: keys, limits, modules, warnings, and the changes that wait for you. Needs no key')
  .action(async (_opts, cmd: Command) => onDevice(cmd, false, async (device) => {
    const account = requireAccount(device);
    const [state, proposals] = await waiting('Reading the account...', Promise.all([getAccountState(device.ctx, account), listProposals(device.ctx, account)]));
    device.pin(account);
    printAccountState(state, device.chain);
    await printOpenProposals(proposals, state, moduleAddresses(device.ctx));
    console.log(chalk.gray('\n  To look at a change: azeth guardian review <change>'));
  }));

interface CallFlags { target?: string; data?: string; expiry?: string }

const callOptions = (cmd: Command): Command => cmd
  .option('--target <address>', 'With --data and --expiry, instead of <change>: the call that was filed, for an endpoint that serves no events')
  .option('--data <hex>', 'With --target: its data')
  .option('--expiry <seconds>', 'With --target: until when it can be confirmed, as "azeth propose" printed it. This names one proposal among those for the same call');

type Filed = Pick<Proposal, 'target' | 'data' | 'expiry'>;

const HEX = /^0x[0-9a-f]+$/i;
const isProposalText = (text: string): boolean => /"type"\s*:\s*"azeth:proposal"/.test(text);

/** The change in a file of the owner side. Its identifier is not used: the contract computes it from the rest. */
function filedInText({ chain }: Device, account: Address, text: string): Filed {
  const { target, data, expiry, ...named } = parseProposal(text);
  if (named.chainId !== SUPPORTED_CHAINS[chain].id) {
    throw new AzethError(`This change is for chain ${named.chainId}, but ${chain} is chain ${SUPPORTED_CHAINS[chain].id}. Nothing was signed or sent.`, 'INVALID_INPUT', { reason: 'PINNED' });
  }
  if (!isAddressEqual(named.account, account)) {
    throw new AzethError(`This change is for the account ${named.account}, not for ${account}, the one you guard. Nothing was signed or sent.`, 'INVALID_INPUT', { reason: 'PINNED' });
  }
  return { target, data, expiry };
}

/** What a human named: an identifier, or the text of the file with this name. */
type Named = { id?: string; text?: string };
const namedBy = (what: string | undefined): Named => (what === undefined ? {} : HEX.test(what) ? { id: what } : { text: readRequestFile(what) });

/** The proposals to look at: the one that was named, or every open one. What is named is only a question: the contract knows what was filed. */
async function chosenProposals(device: Device, account: Address, { id, text }: Named, { target, data, expiry }: CallFlags): Promise<Filed[]> {
  if ((target ?? data ?? expiry) !== undefined) {
    if ((id ?? text) !== undefined) invalid('--target', 'name either a change or a call.');
    if (target === undefined || data === undefined || !isHex(data, { strict: true })) return invalid('--data', 'a call needs --target, --data in hex, starting with 0x, and --expiry.');
    // Up to twelve digits: every such time can be shown
    if (expiry === undefined || !/^[1-9]\d{0,11}$/.test(expiry)) return invalid('--expiry', 'name the end of the proposal in whole seconds, as "azeth propose" printed it. The same change filed twice is two proposals.');
    return [{ target: addressFlag(target, '--target'), data, expiry: BigInt(expiry) }];
  }
  if (text !== undefined) return [filedInText(device, account, text)];
  if (id !== undefined && id.length !== 66) throw new AzethError('A change is named by 0x and 64 hex characters, as "azeth guardian status" shows it, or by a file.', 'INVALID_INPUT');
  const proposals = await waiting('Reading the changes...', listProposals(device.ctx, account));
  // One that has ended is still looked at if it was named: the answer says why it cannot be confirmed
  const found = proposals.filter((p) => (id === undefined ? p.status === 'open' : p.id.toLowerCase() === id.toLowerCase()));
  if (found.length === 0) throw new AzethError(`There is no open change${id ? ' with this identifier' : ''} for ${account}. Nothing was signed or sent.`, 'INVALID_INPUT', { reason: 'NONE_OPEN' });
  return found;
}

callOptions(guardianCommand.command('review'))
  .description('Look at open changes, or at a request from a file, without signing anything. Needs no key')
  .argument('[what]', 'A change (0x...), or a file with a change or with the request for a creation or a payment. Default: every open change')
  .action(async (what: string | undefined, opts: CallFlags, cmd: Command) => onDevice(cmd, false, async (device) => {
    const named = namedBy(what);
    if (named.text !== undefined && !isProposalText(named.text)) return reviewFile(device, named.text);
    const account = requireAccount(device);
    const proposals = await chosenProposals(device, account, named, opts);
    device.pin(account);
    let refused = false;
    for (const proposal of proposals) {
      try {
        printProposalReview(await guardian.review(device.ctx, { account, proposal }));
      } catch (err) {
        if (!(err instanceof AzethError) || err.code === 'NETWORK_ERROR') throw err;
        printError(describeError(err)); // the others are shown all the same
        refused = true;
      }
    }
    if (refused) process.exit(1);
  }));

async function reviewFile(device: Device, text: string): Promise<void> {
  // The type decides only which reader is asked. Each one checks every field
  if (/"type"\s*:\s*"azeth:cosignature"/.test(text)) {
    const review = await waiting('Checking the request...', reviewPayment(device, text));
    printCosignatureReview(review, device.chain);
    refuseProblems(review.problems);
  } else {
    const review = await waiting('Checking the request...', reviewCreation(device, text));
    printCreationReview(review);
    refuseProblems(review.problems, review.warnings);
  }
}

// ── signing for a request ──

/** Review a creation, for the account of this profile if it has one. */
async function reviewCreation({ ctx, account, profile }: Device, text: string) {
  const review = await guardian.reviewCreation(ctx, text);
  if (account && !isAddressEqual(account, review.account)) {
    throw new AzethError(`This request makes the account ${review.account}, not the account ${account} of the profile "${profile}". For another account use another profile: --profile <name>. Nothing was signed.`, 'INVALID_INPUT', { reason: 'PINNED' });
  }
  return review;
}

guardianCommand
  .command('sign-creation')
  .description('Judge the request for a new account and sign it. The owner side then creates the account with both signatures')
  .argument('<file>', 'File with the request that "azeth init" wrote')
  .option('--print', 'For a guardian that is a contract: show what its interface has to sign. Needs no key')
  .action(async (file: string, { print = false }: { print?: boolean }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const text = readRequestFile(file);
    const review = await waiting('Checking the request...', reviewCreation(device, text));
    requireGuardianKey(device, review);
    printCreationReview(review);
    refuseProblems(review.problems, review.warnings);
    const accept = await letHumanDecide({
      retype: creationAddresses(review, print), warnings: review.warnings, emergencyAddress: true, ...(print ? {} : { question: 'Sign the creation of this account?' }),
    });
    if (print) return printCreationForContract(review.request, review.digest);
    const { guardianSignature } = await waiting('Checking it once more...', guardian.signCreation(signing(device), { request: text, accept }));
    device.pin(review.account);
    printHeader('Signed');
    printField('Signature', guardianSignature);
    printSuccess('Give this signature to the owner side. It fits this one account only:');
    console.log(`  azeth init --request <file> --guardian-signature ${guardianSignature}`);
  }));

/** Review a payment of the account of this profile. */
async function reviewPayment(device: Device, text: string) {
  const account = requireAccount(device);
  const named = accountOfPayment(text);
  if (!isAddressEqual(named, account)) {
    throw new AzethError(`This request is for the account ${named}, not for ${account}, the one you guard with the profile "${device.profile}". Nothing was signed.`, 'INVALID_INPUT', { reason: 'PINNED' });
  }
  const review = await guardian.reviewCosignature(device.ctx, text);
  device.pin(account);
  return review;
}

guardianCommand
  .command('cosign')
  .description('Judge one payment above the limits of the owner key and sign it. The owner side then sends it')
  .argument('<file>', 'File with the request that "azeth cosign request" wrote')
  .action(async (file: string, _opts, cmd: Command) => onDevice(cmd, true, async (device) => {
    const text = readRequestFile(file);
    const review = await waiting('Checking the request...', reviewPayment(device, text));
    requireGuardianKey(device, review.state);
    printCosignatureReview(review, device.chain);
    refuseProblems(review.problems);
    await letHumanDecide({ retype: paymentAddresses(review), question: 'Sign this one payment?' });
    const { guardianSignature } = await waiting('Checking it once more...', guardian.signCosignature(signing(device), { request: text }));
    printHeader('Signed');
    printField('Signature', guardianSignature);
    printSuccess(`Give this signature to the owner side${review.validUntil === undefined ? '' : ` before ${isoTime(review.validUntil)}`}. It fits this one payment only:`);
    console.log(`  azeth cosign complete <file> --guardian-signature ${guardianSignature}`);
  }));

// ── confirming a change ──

/** Everything the human saw of a change, to compare it with what holds a moment later. */
const seen = ({ decoded: { rows, warnings }, problems, module }: ProposalReview): string => JSON.stringify([rows, warnings, problems, module]);

callOptions(guardianCommand.command('confirm'))
  .description('Judge a change that the owner side has filed and confirm it. It takes effect at once')
  .argument('[change]', 'Identifier of the change, or the file that "azeth propose --out" wrote. Not needed if only one is open')
  .option('--print', 'For a guardian that is a contract: show target, value and data for its own interface. Needs no key')
  .action(async (what: string | undefined, { print = false, ...call }: CallFlags & { print?: boolean }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const { account } = await guarded(device);
    const proposals = await chosenProposals(device, account, namedBy(what), call);
    const [proposal] = proposals;
    if (!proposal || proposals.length > 1) {
      const names = (proposals as Proposal[]).map((p) => `${p.id} (until ${isoTime(p.expiry)})`).join(', ');
      throw new AzethError(`Several changes are open. Name one: ${names}. Confirming one ends the others.`, 'INVALID_INPUT', { reason: 'SEVERAL_OPEN' });
    }
    const params = { account, proposal: { target: proposal.target, data: proposal.data, expiry: proposal.expiry } };
    const review = await waiting('Checking the change...', guardian.review(device.ctx, params));
    printProposalReview(review);
    refuseProblems(review.problems, review.decoded.warnings);
    const { decoded } = review;
    const accept = await letHumanDecide({
      retype: decoded.retype, warnings: decoded.warnings, emergencyAddress: decoded.change.type === 'setEmergencyAddress', ...(print ? {} : { question: `${plain(decoded.title)}. Confirm this change?` }),
    });
    if (seen(await waiting('Checking it once more...', guardian.review(device.ctx, params))) !== seen(review)) {
      throw new AzethError('The account changed while you were reading, so the old and new values are others now. Nothing was signed or sent. Look at the change again.', 'GUARDIAN_REJECTED', { reason: 'CHANGED_MEANWHILE' });
    }
    if (print) {
      return printCallsForContract([guardian.calls.confirm(device.ctx, params)], `What the contract signs for this answers this proposal only, until ${isoTime(proposal.expiry)}. The same change filed again needs another signature.`);
    }
    const { txHash, openAllowances = [] } = await waiting('Confirming...', guardian.confirm(signing(device), { ...params, accept }));
    printHeader('Confirmed');
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The change is in force. Every other open change has ended.');
    if (decoded.change.type === 'nameGuardian' && decoded.change.newGuardian !== zeroAddress) console.log('  The new guardian takes over with: azeth guardian accept');
    if (openAllowances.length > 0) {
      printWarnings(openAllowances.map(({ token, spender, amount }) => `The removed module ${spender} can still take ${tokenAmount(device.chain, token, amount)}.`));
      console.log('  The owner side takes an allowance back with: azeth limits revoke');
    }
  }));

// ── acting alone ──

const printOption = (cmd: Command): Command => cmd.option('--print', 'For a guardian that is a contract: show target, value and data for its own interface. Needs no key and sends nothing');

printOption(guardianCommand.command('freeze'))
  .description('Stop the account at once: no payment, no trade, no payment slot. Asks nothing first. Only both keys together end it')
  .action(async ({ print = false }: { print?: boolean }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const { account } = await guarded(device);
    if (print) return printCallsForContract([guardian.calls.freeze(device.ctx, { account })], NO_END_NOTE);
    const { txHash } = await waiting('Freezing the account...', guardian.freeze(signing(device), { account }));
    printHeader('Frozen');
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The owner key can pay, trade and reserve nothing now. Only both keys together end this: the owner side files it, you confirm it.');
    console.log('  If the owner key was stolen: let the new key sign, confirm it as the new owner key, then end the freeze.');
  }));

printOption(guardianCommand.command('evacuate'))
  .description('Send everything the account is known to hold to its registered emergency address, one transaction for each token, and freeze it')
  .option('--token <token>', 'A further token the account holds: symbol or address. Can be repeated', collect, [])
  .option('--collectible <address:number>', 'Instead of the tokens: one collectible, such as the entry in the identity registry')
  .action(async ({ print = false, token, collectible }: { print?: boolean; token: string[]; collectible?: string }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const tokens = token.map((t) => tokenFlag(t, device.chain, '--token'));
    const [collection = '', number = ''] = collectible?.split(':') ?? [];
    if (collectible !== undefined && !/^\d{1,78}$/.test(number)) invalid('--collectible', 'name it as <address>:<number>.');
    const item = collectible === undefined ? undefined : { collection: addressFlag(collection, '--collectible'), tokenId: BigInt(number) };
    if (item && (print || tokens.length > 0)) invalid('--collectible', 'goes with neither --token nor --print.');

    const { account, exit: { emergencyAddress } } = await guarded(device);
    printHeader('Evacuation');
    printField('From', account);
    printField('To', `${emergencyAddress} (the registered emergency address)`);
    if (print) {
      const { calls, unread } = await waiting('Reading the balances...', guardian.evacuationCalls(device.ctx, { account, tokens }));
      printWarnings(unreadWarning(unread));
      console.log(`\n  ${LOOKED_FOR}`);
      if (calls.length === 0) throw new AzethError('The account holds none of these tokens. To stop it, freeze it.', 'INSUFFICIENT_BALANCE');
      printCallsForContract(calls.map(({ token: address, call }) => ({ ...call, name: tokenName(device.chain, address) })), NO_END_NOTE);
      console.log('  Once they were carried out, run this again: it prints calls for what is still there.');
      return;
    }
    await letHumanDecide({ retype: [], question: `Send ${item ? 'this collectible' : 'all funds'} there and freeze the account?` });
    if (item) {
      const { txHash } = await waiting('Sending...', guardian.evacuateCollectible(signing(device), { account, ...item }));
      printField('Tx Hash', chalk.cyan(txHash));
      return;
    }
    const funds = await waiting('Sending...', guardian.evacuate(signing(device), { account, tokens }));
    // One token that has left is enough for that
    printSuccess('The account is frozen: the owner key can pay, trade and reserve nothing now.');
    printMovedFunds(device.chain, funds);
  }));

printOption(guardianCommand.command('cancel-exit'))
  .description('Cancel the emergency exit that the owner side has started. You can do this once')
  .action(async ({ print = false }: { print?: boolean }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const { account, exit } = await guarded(device);
    if (!exit.started) throw new AzethError('No exit was started for this account. Nothing was signed or sent.', 'GUARDIAN_REJECTED', { reason: 'NoSuchExit' });
    if (exit.contested) {
      throw new AzethError('You have cancelled an exit of this account already, and cannot cancel another one alone. Both keys together can: they end the freeze. Nothing was signed or sent.', 'GUARDIAN_REJECTED', { reason: 'ExitContested' });
    }
    printHeader('Emergency exit');
    printField('Open from', `${isoTime(exit.openFrom)}${exit.open ? ' (open now)' : ''}`);
    printField('Sends the funds to', exit.emergencyAddress);
    printWarnings([guardian.CANCEL_EXIT_WARNING]);
    if (print) {
      return printCallsForContract([guardian.calls.cancelExit(device.ctx, { account, from: exit.openFrom })], `What the contract signs for this ends the exit of ${isoTime(exit.openFrom)} only, no later one.`);
    }
    await letHumanDecide({ retype: [], question: 'Cancel this exit?' });
    const { txHash, from } = await waiting('Cancelling...', guardian.cancelExit(signing(device), { account }));
    printField('Cancelled', `the exit of ${isoTime(from)}`);
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('The exit is cancelled. The account stays frozen until both keys end that.');
  }));

printOption(guardianCommand.command('accept'))
  .description('Take over as the new guardian, with the key that both present keys have named')
  .action(async ({ print = false }: { print?: boolean }, cmd: Command) => onDevice(cmd, !print, async (device) => {
    const { account, guardian: previous, namedGuardian, exit: { emergencyAddress } } = await waiting('Reading the account...', authoritiesOf(device, requireAccount(device)));
    if (namedGuardian === zeroAddress) {
      throw new AzethError('Nobody is named as the new guardian of this account now. A freeze, its end or a new owner key withdraws a naming: then it has to be filed and confirmed again. Nothing was signed or sent.', 'UNAUTHORIZED', { reason: 'NOT_NAMED' });
    }
    const signer = device.wallet?.account.address;
    if (signer && !isAddressEqual(signer, namedGuardian)) {
      throw new AzethError(`The new guardian named is ${namedGuardian}, not this key (${signer}). Nothing was signed or sent.`, 'UNAUTHORIZED', { namedGuardian, signer });
    }
    device.pin(account);
    printHeader('Take over as the guardian');
    printField('New guardian', namedGuardian);
    printField('Old guardian', previous);
    printField('Emergency address', emergencyAddress);
    printWarnings([
      ...(isAddressEqual(emergencyAddress, previous) ? ['The emergency address is still the key of the old guardian: an evacuation or an exit sends all funds there. Let the owner side file a new one: azeth propose emergency-address'] : []),
      ...(isAddressEqual(emergencyAddress, namedGuardian) ? [SINGLE_KEY_WARNING] : []),
      KEEP_OLD_KEYS_NOTE,
    ]);
    if (print) return printCallsForContract([guardian.calls.acceptGuardian(device.ctx, { account })]);
    await letHumanDecide({ retype: [], question: 'Take over?' });
    const { txHash } = await waiting('Taking over...', guardian.acceptGuardian(signing(device), { account }));
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess('You are the guardian of this account now.');
  }));

export { guardianCommand };
