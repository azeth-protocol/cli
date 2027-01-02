import { writeFileSync } from 'node:fs';
import { Command } from 'commander';
import chalk from 'chalk';
import { erc20Abi, isHex, zeroAddress } from 'viem';
import { cosignatureHash, cosignatureRequestToText, decodeOperationCall } from '@azeth/sdk';
import { isoTime } from '../utils/account-view.js';
import { printField, printHeader, printSuccess } from '../utils/display.js';
import { parseAmountFlag } from '../utils/limits.js';
import { addressFlag, invalid, knownToken, readRequestFile, tokenFlag, withKit } from '../utils/run.js';

const cosignCommand = new Command('cosign')
  .description('One payment above the limits of your key, with the guardian\'s signature: request, list, complete')
  .option('--account <address>', 'Your account (default: your first)');

cosignCommand
  .command('request')
  .description('Prepare and sign one payment and write the request for the guardian to a file. Nothing is sent')
  .requiredOption('--to <address>', 'Recipient')
  .requiredOption('--amount <amount>', 'Amount in whole tokens (e.g. 45 or 0.5)')
  .option('--token <token>', 'Symbol or address; "native" for the native currency', 'USDC')
  .option('--out <file>', 'File for the request (default: azeth-payment-<hash>.json)')
  .action(async (flags: { to: string; amount: string; token: string; out?: string }, cmd: Command) => withKit(cmd, async (kit) => {
    const to = addressFlag(flags.to, '--to');
    const token = tokenFlag(flags.token, kit.chainName, '--token');
    const decimals = token === zeroAddress ? 18 : knownToken(kit.chainName, token)?.decimals
      ?? await kit.publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => invalid('--token', 'this contract does not say how many decimals it has.'));
    const { request, guardian, expiresAt } = await kit.requestTransferCosignature({ to, amount: parseAmountFlag(flags.amount, decimals, '--amount'), ...(token === zeroAddress ? {} : { token }) });
    const file = flags.out ?? `azeth-payment-${cosignatureHash(request).slice(2, 10)}.json`;
    writeFileSync(file, cosignatureRequestToText(request));
    printHeader('Request for the Guardian');
    printField('Pays', `${flags.amount} ${knownToken(kit.chainName, token)?.symbol ?? flags.token} to ${to}`);
    printField('Guardian', guardian);
    printField('Valid until', isoTime(expiresAt));
    printField('File', file);
    printSuccess('Nothing was sent. The guardian signs this file on another device: azeth guardian cosign <file>');
    console.log(`  Then: azeth cosign complete ${file} --guardian-signature 0x...`);
  }));

cosignCommand
  .command('list')
  .description('Requests of this device that still wait for the guardian')
  .action(async (_opts, cmd: Command) => withKit(cmd, async (kit) => {
    const requests = await kit.listCosignatureRequests();
    if (requests.length === 0) console.log('  No open request.');
    for (const request of requests) {
      printField(cosignatureHash(request), `account ${request.account} on chain ${request.chainId}, valid until ${isoTime(decodeOperationCall(request.userOperation.callData)?.validUntil ?? 0n)}`);
    }
  }, { anyKey: true }));

cosignCommand
  .command('complete')
  .description('Send the payment that both keys have signed. Checked and simulated first')
  .argument('<file>', 'File with the request')
  .requiredOption('--guardian-signature <hex>', 'What "azeth guardian cosign" printed')
  .action(async (file: string, { guardianSignature }: { guardianSignature: string }, cmd: Command) => withKit(cmd, async (kit) => {
    if (!isHex(guardianSignature, { strict: true })) invalid('--guardian-signature', 'must be hex, starting with 0x.');
    const { txHash, account } = await kit.completeCosignature(readRequestFile(file), guardianSignature as `0x${string}`);
    printHeader('Payment Sent');
    printField('Account', account);
    printField('Tx Hash', chalk.cyan(txHash));
  }));

export { cosignCommand };
