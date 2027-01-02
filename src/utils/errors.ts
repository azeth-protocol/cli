import { AzethError } from '@azeth/common';
import { orderStoreDir } from './config.js';
import { plain, printError } from './display.js';

/** What helps after an error, as a command. */
function hintFor(err: AzethError): string | undefined {
  const { code, details = {} } = err;
  const has = (reason: string): boolean => details['reason'] === reason;
  if (details['paid'] === true) {
    return typeof details['txHash'] === 'string'
      ? `Do not pay again. Show the payment that was made: azeth pay <url> --paid-tx ${details['txHash']}`
      : 'Do not pay again: running this command again can make a second payment. Ask the seller.';
  }
  if (has('NEEDS_OVERRIDE') && Array.isArray(details['warnings'])) {
    const codes = (details['warnings'] as { code?: unknown }[]).map((w) => String(w.code));
    return `If this is intended, add: --accept ${[...new Set(codes)].join(',')}`;
  }
  if (details['errorName'] === 'OrdersUnreadable') return `The orders are in ${orderStoreDir()}`;
  if (has('RELAY')) return 'To send it with the owner key, which then pays the gas, add: --via direct';
  if (details['emptyCreation'] === true) return 'For such an account at the same address: azeth init --empty --request <file>. Both keys sign that too.';
  if (has('AZETH_ACCOUNT')) return 'For an Azeth account: azeth propose module trading';
  if (code === 'MODULE_NOT_INSTALLED') {
    const key = details['module'] === 'trade' ? 'trading' : String(details['module']);
    return `To install it: azeth propose module ${/^[a-z]+$/.test(key) ? key : '<trading|bridge|agreements|identity|ratings>'}`;
  }
  if (details['signatures'] === 'both') return 'To ask the guardian for its signature: azeth cosign request';
  if (/not yet deployed/.test(err.message)) {
    return 'The contracts of this version have no known address there. They are on the testnets baseSepolia, ethereumSepolia and arcTestnet. For a local copy of a chain, name them in a file: AZETH_CONTRACTS_FILE. Accounts of generation v2.0 need version 0.3 of this package.';
  }
  return undefined;
}

/** The words of the SDK name functions of its code. Here a flag does the same. */
const NO_ACCOUNT = 'No Azeth account is known for this key. The factory lists an account under the owner key it was created with only. If this key was given an account later, name it: '
  + '--account <address>. For a new account: azeth init';

/** An error in words, with what helps and with the transaction it left behind. Never the address of an endpoint: it can hold a key. */
export function describeError(err: unknown): string {
  if (!(err instanceof AzethError)) {
    const { message, shortMessage } = (err instanceof Error ? err : { message: String(err) }) as { message: string; shortMessage?: string };
    return shortMessage === undefined ? message : shortMessage.replace(/https?:\/\/\S+/g, '(endpoint)');
  }
  const { txHash, userOpHash, batchId, index, owner, address, reason } = err.details ?? {};
  const hint = hintFor(err);
  const noAccount = err.code === 'ACCOUNT_NOT_FOUND' && (reason === 'NO_ACCOUNT_NAMED' || (owner !== undefined && address === undefined));
  const message = noAccount ? NO_ACCOUNT : err.message.replace(/not yet deployed on (\w+)\..*/, 'not yet deployed on $1.');
  return [
    plain(message),
    ...(typeof txHash === 'string' && !`${message}${hint ?? ''}`.includes(txHash) ? [`Tx Hash: ${txHash}`] : []),
    ...(typeof userOpHash === 'string' && !message.includes(userOpHash) ? [`Operation: ${userOpHash}`] : []),
    ...(batchId !== undefined && index !== undefined ? [`Payment slot #${String(batchId)}/${String(index)}`] : []),
    ...(hint ? [hint] : []),
  ].join('\n  ');
}

/** Print an error and end with code 1. */
export function fail(err: unknown): void {
  printError(describeError(err));
  process.exit(1);
}
