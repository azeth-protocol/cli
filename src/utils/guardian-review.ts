import chalk from 'chalk';
import { isAddress, isAddressEqual } from 'viem';
import {
  AzethError, EMERGENCY_ADDRESS_NOTE, creationTypedData, emptyCreationTypedData, formatTokenAmount, getNativeSymbol, type ProposalWarning, type ProposalWarningCode,
  type SupportedChainName,
} from '@azeth/common';
import { parseCosignatureRequest, type CosignatureReview, type CreationRequest, type CreationReview, type DirectCall, type ProposalReview } from '@azeth/sdk';
import { endText, isoTime, moduleName, printRows, usd } from './account-view.js';
import { plain, printField, printHeader, printWarnings } from './display.js';
import { ask } from './prompt.js';

// What the guardian sees before a signature, and what a human has to type for it.

type Address = `0x${string}`;

export const UNREADABLE_NOTE = 'An ordinary wallet or multisig shows this call as unreadable data, because the contract source is not published yet. So check it here, on a device of your own.';

/** The module a change is about. The rows of an installation name address and review status themselves. */
function printModule({ address, key, codeHash }: { address: Address; key?: Parameters<typeof moduleName>[0]; codeHash?: string }, named: boolean): void {
  if (!named) printField('Module', `${address}, ${moduleName(key)}`);
  printField('Hash of its code', codeHash ?? chalk.red.bold('there is no contract at this address'));
}

const printCall = ({ to, value, data }: DirectCall, label = 'Target'): void => {
  printField(label, to);
  printField('Value', String(value ?? 0n));
  printField('Data', data);
};

/** A proposal in words, with the raw call it stands for. */
export function printProposalReview({ decoded, module, proposal, problems }: ProposalReview): void {
  printHeader(plain(decoded.title));
  printField('Change', proposal.id);
  printRows(decoded.rows);
  if (module) printModule(module, decoded.change.type === 'setModule');
  printField('Can be confirmed until', endText(proposal.expiry));
  printHeader('The raw call');
  printCall({ to: decoded.target, data: decoded.data });
  console.log(`  ${UNREADABLE_NOTE}`);
  printWarnings(decoded.warnings.map((w) => w.message));
  printProblems(problems);
}

function printProblems(problems: readonly string[]): void {
  if (problems.length > 0) printHeader(chalk.red.bold('This cannot go on'));
  for (const problem of problems) console.log(chalk.red(`  - ${plain(problem)}`));
}

/** The creation of an account in words. */
export function printCreationReview(review: CreationReview): void {
  const { changes, empty } = review;
  printHeader(empty ? 'Create an EMPTY account' : 'Create an account');
  printField('Account', review.account);
  printField('Owner key', `${review.owner}, held by the agent`);
  printField('Guardian', review.guardian);
  printField('Emergency address', review.emergencyAddress);
  printField('Signatures count until', isoTime(review.deadline));
  if (empty) {
    console.log(chalk.yellow('  This account starts with nothing but its three addresses: no limit above zero, no token, no module. It is a way to money that waits at this address.'));
    printHeader('It does NOT get');
    for (const { title } of changes) console.log(`  - ${plain(title)}`);
  } else {
    for (const change of changes) {
      printHeader(plain(change.title));
      printRows(change.rows);
      const { change: made } = change;
      const module = made.type === 'setModule' && review.modules.find((m) => isAddressEqual(m.address, made.module));
      if (module) printModule(module, true);
    }
  }
  printHeader('What you sign');
  printField('Hash', review.digest);
  printWarnings([...new Set([...review.notes, ...review.warnings.map((w) => w.message)])]);
  printProblems(review.problems);
}

/** One payment that needs both keys, in words. */
export function printCosignatureReview(review: CosignatureReview, chain: SupportedChainName): void {
  const { payment, state, valueUSD, validUntil, request } = review;
  printHeader('One payment with both signatures');
  if (payment) {
    const { kind, from, data } = payment;
    const amount = `${payment.amountFormatted} ${payment.known ? payment.symbol : `"${plain(payment.symbol)}" (what this token calls itself)`}`;
    printField({ transfer: 'Pays', allowance: 'Allows to take', transferFrom: 'Moves', transferAndCall: 'Pays' }[kind], `${amount}${valueUSD === undefined ? '' : `, worth ${usd(valueUSD)}`}`);
    if (from) printField('Out of', from);
    printField('To', payment.to);
    printField('Token', payment.token);
    if (data) printField('And calls the recipient with', data);
    const warnings = [
      ...(kind === 'allowance' ? ['This is an allowance: the recipient can take the money at any later time.'] : []),
      ...(payment.known ? [] : ['This version does not know the token. Its name and its number of decimals are only what it says about itself.']),
    ];
    printWarnings(warnings);
  }
  printHeader('What the account may do');
  printField('Account', state.account);
  printField('Both keys', `${usd(state.limits.guardianMaxPaymentUSD)} for one payment, ${usd(state.limits.guardianDailyUSD)} in any 24 hours, ${usd(state.usage.spentUSD)} used`);
  printField('Gas at most', `${formatTokenAmount(review.maxFeeWei, 18)} ${getNativeSymbol(chain)}`);
  if (validUntil !== undefined) printField('Valid until', isoTime(validUntil));
  printHeader('What you sign');
  printField('Hash of the operation', review.hash);
  printField('Operation', request.userOperation.callData);
  printProblems(review.problems);
}

/** End here if something stands in the way. Everything was printed already. */
export function refuseProblems(problems: readonly string[], warnings: readonly ProposalWarning[] = []): void {
  const all = [...problems, ...warnings.filter((w) => w.code === 'WOULD_FAIL').map((w) => w.message)];
  if (all.length > 0) throw new AzethError(`${all.join(' ')} Nothing was signed or sent.`, 'GUARDIAN_REJECTED', { problems: all });
}

function stop(message: string): never {
  throw new AzethError(`${message} Nothing was signed or sent.`, 'GUARDIAN_REJECTED', { reason: 'HUMAN' });
}

/** Let the human decide: type every address that gets power or money again, answer for a new emergency address, name every warning that needs a yes of its own, and say yes.
 *  @param params.emergencyAddress - An emergency address is set: ask what no contract can check
 *  @param params.question - What a yes does. Left out where nothing is signed or sent here
 *  @returns The warnings the human said yes to
 *  @throws AzethError GUARDIAN_REJECTED for anything else than that */
export async function letHumanDecide(params: {
  retype: readonly { label: string; address: Address }[]; warnings?: readonly ProposalWarning[]; emergencyAddress?: boolean; question?: string;
}): Promise<ProposalWarningCode[]> {
  const labels = new Map<string, string[]>();
  for (const { label, address } of params.retype) labels.set(address.toLowerCase(), [...labels.get(address.toLowerCase()) ?? [], label]);
  for (const [address, names] of labels) {
    const typed = await ask(`${[...new Set(names)].join(', ')}: type this address in full. Take it from your own records, not from this screen or from the request.`);
    if (!isAddress(typed) || !isAddressEqual(typed, address as Address)) stop('What you typed is not the address in the request.');
  }
  if (params.emergencyAddress && await ask(`${EMERGENCY_ADDRESS_NOTE}\n  If both is so, type yes`) !== 'yes') stop('You did not say yes to the emergency address.');
  const codes = [...new Set((params.warnings ?? []).filter((w) => w.needsOverride && w.code !== 'WOULD_FAIL').map((w) => w.code))];
  for (const code of codes) {
    const about = params.warnings!.filter((w) => w.code === code && w.needsOverride).map((w) => plain(w.message)).join(' ');
    if (await ask(`${about}\n  If you want exactly that, type ${code}`) !== code) stop('You did not say yes to a warning.');
  }
  if (params.question && await ask(`${params.question} Type yes`) !== 'yes') stop('You did not say yes.');
  return codes;
}

/** Addresses of a creation that a human types again. */
export function creationAddresses(review: CreationReview, withGuardian: boolean): { label: string; address: Address }[] {
  return [
    { label: 'Owner key of the agent', address: review.owner },
    ...(withGuardian ? [{ label: 'Guardian', address: review.guardian }] : []),
    { label: 'Emergency address', address: review.emergencyAddress },
    // An empty account gets none of these
    ...(review.empty ? [] : review.changes.flatMap((change) => change.retype)),
  ];
}

/** Addresses of a payment that a human types again. */
export function paymentAddresses({ payment }: CosignatureReview): { label: string; address: Address }[] {
  if (!payment) return [];
  return [
    { label: 'Recipient', address: payment.to },
    ...(payment.from ? [{ label: 'Whose money it is', address: payment.from }] : []),
    ...(payment.known ? [] : [{ label: 'Token', address: payment.token }]),
  ];
}

/** Said with a printed `freeze` or `evacuate`. */
export const NO_END_NOTE = 'What the contract signs for this has no end. Whoever has the signatures can send it at any later time, and it stops the account again. '
  + 'So send it, or use it up at the contract, for example with another transaction of the same number.';

/** Calls for the interface of a guardian that is a contract.
 *  @param note - What such a signature answers, and for how long */
export function printCallsForContract(calls: readonly (DirectCall & { name?: string })[], note?: string): void {
  calls.forEach((call, i) => {
    printHeader(`Call for the guardian's own interface${calls.length > 1 ? ` (${i + 1} of ${calls.length})` : ''}${call.name ? `: ${call.name}` : ''}`);
    printCall(call);
  });
  if (note) printWarnings([note]);
  console.log(`\n  Nothing was sent. ${UNREADABLE_NOTE}`);
}

/** What a guardian that is a contract signs for a creation: the typed data as its interface takes it. */
export function printCreationForContract(request: CreationRequest, digest: string): void {
  const { config, nonce, deadline, chainId, factory, kind } = request;
  const typed = (kind === 'empty' ? emptyCreationTypedData : creationTypedData)({ config, nonce, deadline, chainId, factory });
  printHeader('Typed data for the guardian\'s own interface');
  console.log(JSON.stringify(typed, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2));
  printField('Hash', digest);
  console.log('\n  Nothing was signed. The contract has to accept its signature by isValidSignature (ERC-1271) for this hash. The owner side then takes that signature like the one of a key.');
}

/** The account a request for a signature is about. */
export const accountOfPayment = (text: string): Address => parseCosignatureRequest(text).account;
