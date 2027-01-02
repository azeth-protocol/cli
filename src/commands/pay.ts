import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { printHeader, printField, printSuccess, printError, stripAnsi } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { accountOption, invalid, openKit } from '../utils/run.js';

/** L-4: Parse --max-amount as human-readable USDC (e.g. "10" = 10 USDC, "0.50" = 0.50 USDC).
 *  Converts to atomic units (6 decimals) for consistency with MCP tool inputs.
 *  LOW-3 (internal review): Comma thousand-separators are intentionally stripped (e.g., "1,000.50" ->
 *  "1000.50") as a CLI convenience for human-facing input. The SDK does NOT perform this
 *  normalization — machine callers should provide raw numeric strings. */
function parseMaxAmount(value: string): bigint {
  const cleaned = value.replace('$', '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(cleaned)) {
    throw new Error('--max-amount must be a positive number in USDC (e.g., "10" for 10 USDC, "0.50" for 50 cents)');
  }
  const [whole = '0', fraction = ''] = cleaned.split('.');
  const paddedFraction = fraction.padEnd(6, '0');
  return BigInt(whole) * 1_000_000n + BigInt(paddedFraction);
}

export const payCommand = accountOption(new Command('pay'))
  .description('Pay for an x402-gated service')
  .argument('<url>', 'URL of the x402-gated service')
  .option('--method <method>', 'HTTP method (GET|POST)', 'GET')
  .option('--max-amount <amount>', 'Maximum payment amount in USDC (e.g., "10" for 10 USDC)')
  .option('--body <json>', 'JSON request body (for POST)')
  .option('--agreement <id>', 'Ask under this payment agreement. If the seller refuses it, nothing is paid')
  .option('--paid-tx <hash>', 'Show a payment that brought no answer once more, instead of paying again')
  .action(async (url: string, _opts, cmd: Command) => {
    try {
      const localOpts = cmd.opts<{
        method: string;
        maxAmount?: string;
        agreement?: string;
        paidTx?: string;
        body?: string;
      }>();

      // Validate URL format
      try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          printError('URL must use HTTP or HTTPS protocol');
          process.exit(1);
        }
      } catch {
        printError('Invalid URL format');
        process.exit(1);
      }

      // Validate --body is valid JSON
      if (localOpts.body) {
        try {
          JSON.parse(localOpts.body);
        } catch {
          printError('--body must be valid JSON');
          process.exit(1);
        }
      }

      const again = againstPaying(localOpts);
      const spinner = ora('Connecting...').start();
      const kit = await openKit(cmd);
      spinner.text = `Fetching ${url}...`;

      const result = await kit.fetch402(url, {
        method: localOpts.method,
        maxAmount: localOpts.maxAmount ? parseMaxAmount(localOpts.maxAmount) : undefined,
        body: localOpts.body,
        ...again,
      });

      spinner.stop();

      printHeader('x402 Payment Result');
      printField('URL', url);
      printField('Method', localOpts.method);
      printField('Status', result.response.status.toString());
      printField('Payment Made', colorPaymentMade(result));
      if (result.paymentMethod !== 'none') printField('Payment Path', describePaymentPath(result));

      if (result.paymentMade && result.amount !== undefined) {
        // USDC has 6 decimals
        const usdcFormatted = (Number(result.amount) / 1_000_000).toFixed(6);
        printField('Amount', `${usdcFormatted} USDC`);
      }

      if (result.response.ok) {
        // F-5: Limit response body read to 1 MB to prevent memory exhaustion from huge responses
        const MAX_BODY_SIZE = 1_048_576;
        const contentLength = result.response.headers.get('content-length');
        // Internal review #10: Handle NaN from invalid Content-Length (NaN > X is always false)
        const parsedLength = contentLength ? Number(contentLength) : 0;
        if (contentLength && (!Number.isFinite(parsedLength) || parsedLength > MAX_BODY_SIZE)) {
          spinner.stop();
          printError('Response body too large (Content-Length exceeds limit)');
          process.exit(1);
        }
        const text = await result.response.text();
        if (text.length > MAX_BODY_SIZE) {
          spinner.stop();
          printError('Response body too large');
          process.exit(1);
        }
        // M-2: Strip ANSI escape codes from external response to prevent terminal injection
        const safeText = stripAnsi(text);

        const contentType = result.response.headers.get('content-type') ?? '';
        if (contentType.includes('application/json')) {
          try {
            const body = JSON.parse(safeText) as unknown;
            const jsonStr = JSON.stringify(body, null, 2);
            printHeader('Response');
            if (jsonStr.length > 2000) {
              console.log(chalk.white(jsonStr.slice(0, 2000)));
              console.log(chalk.yellow('  (response truncated — use --raw for full output)'));
            } else {
              console.log(chalk.white(jsonStr));
            }
          } catch {
            printHeader('Response');
            if (safeText.length > 2000) {
              console.log(chalk.white(safeText.slice(0, 2000)));
              console.log(chalk.yellow('  (response truncated — use --raw for full output)'));
            } else {
              console.log(chalk.white(safeText));
            }
          }
        } else {
          printHeader('Response');
          if (safeText.length > 2000) {
            console.log(chalk.white(safeText.slice(0, 2000)));
            console.log(chalk.yellow('  (response truncated — use --raw for full output)'));
          } else {
            console.log(chalk.white(safeText));
          }
        }
        printSuccess('Request completed successfully.');
      } else {
        printError(`Service returned HTTP ${result.response.status}`);
      }

      await kit.destroy();
    } catch (err) {
      fail(err);
    }
  });

/** The options that keep a payment from being made a second time.
 *  @throws AzethError INVALID_INPUT for a malformed value */
export function againstPaying({ agreement, paidTx }: { agreement?: string; paidTx?: string }): { agreementId?: bigint; paidTxHash?: `0x${string}` } {
  if (agreement !== undefined && !/^\d{1,78}$/.test(agreement)) invalid('--agreement', 'must be the number of an agreement.');
  if (paidTx !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(paidTx)) invalid('--paid-tx', 'must be a transaction hash: 0x and 64 hex characters.');
  return { ...(agreement !== undefined ? { agreementId: BigInt(agreement) } : {}), ...(paidTx !== undefined ? { paidTxHash: paidTx as `0x${string}` } : {}) };
}

/** Whether a payment was made, as far as anybody knows: a seller that answered a signed payment with an error can still settle it. */
export function describePaymentMade(r: { paymentMade: boolean; settleableUntil?: number }): string {
  if (r.settleableUntil === undefined) return r.paymentMade ? 'Yes' : 'No';
  const ms = r.settleableUntil * 1000;
  const until = ms < 8.64e15 ? new Date(ms).toISOString() : `second ${r.settleableUntil}`;
  return `Not known. The seller answered with an error and can still settle it until ${until}. Pay nobody else for the same thing before that.`;
}

export function colorPaymentMade(r: { paymentMade: boolean; settleableUntil?: number }): string {
  const text = describePaymentMade(r);
  return r.settleableUntil !== undefined ? chalk.yellow(text) : r.paymentMade ? chalk.green(text) : chalk.gray(text);
}

/** Plain description of what the payment was. */
export function describePaymentPath(r: { paymentMethod: string; slot?: { batchId: bigint; index: bigint; reused: boolean } }): string {
  switch (r.paymentMethod) {
    case 'smart-account': return 'transfer of the account (seller with the Azeth toolkit)';
    case 'smart-account-slot':
      return `reserved payment slot #${r.slot?.batchId ?? '?'}/${r.slot?.index ?? '?'} of the account${r.slot?.reused ? ' (re-sent, same payment)' : ''}`;
    case 'agreement': return 'payment agreement of the account, nothing paid now';
    default: return r.paymentMethod;
  }
}
