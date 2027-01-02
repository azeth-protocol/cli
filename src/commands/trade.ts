import { readFileSync, statSync } from 'node:fs';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createPublicClient, http, isAddress, zeroAddress } from 'viem';
import { AZETH_CONTRACTS, AzethError, SUPPORTED_CHAINS, TRADING_CONTRACTS, formatTokenAmount, resolveViemChain, type TradeCall } from '@azeth/common';
import { AzethFactoryAbi } from '@azeth/common/abis';
import {
  AzethTrader, FEEDS_OFF_NOTE, LOSS_RESET_NOTE, TRADING_GUARANTEE, UNLISTED_FEED_OFF_BPS, formatTradeUSD,
  type AccountWorstCase, type DecodedRevert, type LimitUse, type PreparedInstall, type PreparedRemoval, type TradeAccountType, type TradeQuote, type TradeResult,
  type TradeRoute, type TradeTokenInput, type TradeTokenStatus, type TradingStatus,
} from '@azeth/sdk';
import { createKit, fromEnv, orderStoreDir, resolveOptions, resolvePrivateKey, type CliOptions } from '../utils/config.js';
import { readNamedContracts } from '../utils/contracts.js';
import { printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { parseAmountFlag, parseWholeFlag } from '../utils/limits.js';
import { addressFlag, invalid } from '../utils/run.js';

const DAY = 86_400;
/** The module allows one year. One day less, because its clock is that of the chain. */
const MAX_DAYS = 364;
const MAX_CALLS_FILE = 1_000_000;

export const percent = (bps: number): string => `${bps / 100} %`;
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

const optionalAddress = (raw: string | undefined, flag: string): `0x${string}` | undefined => (raw === undefined ? undefined : addressFlag(raw, flag));

/** Whether our factory created an account. Where no factory is known there is none of ours. */
async function isAzethAccount({ chain, rpcUrl }: CliOptions, account: `0x${string}`): Promise<boolean> {
  const factory = readNamedContracts(chain).contractAddresses.factory ?? AZETH_CONTRACTS[chain].factory;
  if (!isAddress(factory)) return false;
  const client = createPublicClient({ chain: resolveViemChain(chain), transport: http(rpcUrl ?? SUPPORTED_CHAINS[chain].rpcDefault) });
  return client.readContract({ address: factory, abi: AzethFactoryAbi, functionName: 'isAzethAccount', args: [account] })
    .catch(() => { throw new AzethError('The endpoint did not say what kind of account this is, so nothing was sent. Check the RPC endpoint and retry.', 'NETWORK_ERROR'); });
}

/** Client for the account in the flags. An Azeth account trades by its own operations, with its owner key. For any other account the key is that of the agent.
 *  @param offline - Ask nothing of the chain. Such a client is for what needs no chain and no signature: reading and cancelling orders */
async function createTrader(cmd: Command, offline: boolean): Promise<{ trader: AzethTrader; azeth: boolean }> {
  const flags = cmd.optsWithGlobals<{ account: string; module?: string }>();
  const options = resolveOptions(cmd);
  const { chain, rpcUrl } = options;
  const account = addressFlag(flags.account, '--account');
  const raw = flags.module ?? fromEnv('AZETH_TRADE_MODULE') ?? readNamedContracts(chain).tradeModule;
  const tradeModule = optionalAddress(raw, flags.module !== undefined ? '--module' : 'AZETH_TRADE_MODULE');
  if (!tradeModule && !TRADING_CONTRACTS[chain].tradeModule) {
    throw new AzethError(
      `The trade module is not deployed on ${chain}. If you know an address of it there, name it with --module or in AZETH_TRADE_MODULE.`,
      'INVALID_INPUT', { flag: '--module', chain },
    );
  }
  const privateKey = resolvePrivateKey();
  if (!offline && await isAzethAccount(options, account)) return { trader: await (await createKit(options, { privateKey, tradeModule })).getTrader(account), azeth: true };
  return { trader: await AzethTrader.create({ privateKey, chain, account, tradeModule, rpcUrl, orderStoreDir: orderStoreDir() }), azeth: false };
}

/** Do the work, then print. Any error is printed in words, with the transaction if something was sent, and ends the process with code 1.
 *  @param options.offline - The work needs no chain, so it also works when the endpoint does not */
export async function run<T>(
  cmd: Command, waiting: string, work: (trader: AzethTrader, azeth: boolean) => Promise<T>, print: (result: T, trader: AzethTrader, azeth: boolean) => void, options: { offline?: boolean } = {},
): Promise<void> {
  try {
    const { trader, azeth } = await createTrader(cmd, options.offline ?? false);
    // In a log file it would only leave a line behind
    const spinner = ora({ text: waiting, isSilent: !process.stderr.isTTY }).start();
    const result = await work(trader, azeth).finally(() => { spinner.stop(); });
    print(result, trader, azeth);
  } catch (err) {
    fail(err);
  }
}

/** The command that installs the module, for this kind of account. */
const installCommand = (azeth: boolean): string => (azeth ? 'azeth propose module trading' : 'azeth trade prepare');
const whoResumes = (azeth: boolean): string => (azeth ? 'Only both keys together can allow them again: azeth propose resume-trading' : 'Only the account itself can allow them again.');

function printRefusals(refusals: DecodedRevert[]): void {
  for (const { message } of refusals) console.log(chalk.red(`    - ${message}`));
}

function printWorstCase(worstCase: AccountWorstCase, tokens: TradeTokenStatus[]): void {
  printHeader('What a stolen agent key can still cost');
  printField('At most', `${formatTradeUSD(worstCase.dayUSD)} within one day, ${formatTradeUSD(worstCase.totalUSD)} in total until the account resets the loss`);
  printField('If', `the price feeds of a trade are off by no more than ${percent(worstCase.feedsOffBps)} together at that moment, and`);
  for (const condition of TRADING_GUARANTEE.conditions) console.log(`    - ${condition}`);
  console.log(`  ${TRADING_GUARANTEE.scope}`);
  if (worstCase.assumedFor.length > 0) {
    const names = worstCase.assumedFor.map((token) => tokens.find((t) => t.token === token)?.symbol ?? token).join(', ');
    printField('Assumed', `the feed of ${names} is not on the list; ${percent(UNLISTED_FEED_OFF_BPS)} was taken`);
  }
  printField('Feeds', FEEDS_OFF_NOTE);
  printField('Volume left', `the loss limit is used up after at most ${formatTradeUSD(worstCase.maxVolumeUSD)} of trades. Noise of the price feeds uses it up faster. ${LOSS_RESET_NOTE}`);
}

function printStatus({ status, helper }: { status: TradingStatus; helper: `0x${string}` | undefined }, _: AzethTrader, azeth: boolean): void {
  const { settings } = status;
  const use = ({ limitUSD, usedUSD, leftUSD }: LimitUse): string => `${formatTradeUSD(usedUSD)} of ${formatTradeUSD(limitUSD)} used, ${formatTradeUSD(leftUSD)} left`;
  printHeader('Trading Status');
  printField('Account', status.account);
  printField('Chain', status.chain);
  printField('Trade module', `${status.tradeModule} (version ${status.moduleVersion}); internally reviewed, no external audit`);
  printField('Trading possible', status.tradingPossible ? chalk.green('yes') : chalk.red.bold('NO'));
  printRefusals(status.refusals);
  if (!status.configured) {
    console.log(`  The account has to install the module first: ${installCommand(azeth)}`);
    printWarnings(status.warnings);
    return;
  }
  printField('Agent', azeth && status.signerIsAgent ? 'the account itself, by operations of its owner key' : `${status.agent} (${status.signerIsAgent ? 'this key' : `not this key, which is ${status.signer}`})`);
  printField('Agent until', iso(status.expiry));
  printField('Halter', settings.halter === zeroAddress ? 'none' : settings.halter);
  printField('Volume in 24 hours', use(status.volume));
  printField('Total loss', use(status.loss));
  printField('Band', `no trade more than ${percent(settings.bandBps)} below the price feeds`);
  printField('Least loss per trade', `${percent(settings.minLossBps)} of its input`);
  printField('Fee', status.fee.schedule === zeroAddress ? 'none' : `${percent(status.fee.currentBps)} now, at most ${percent(status.fee.maxBps)}`);
  printField('Next helper', helper ? `${helper} (the recipient to name in calls from elsewhere)` : 'could not be read');
  printHeader('Tokens');
  for (const token of status.tokens) {
    const price = `${formatTradeUSD(token.priceUSD)}, ${token.ageSeconds} seconds old, ${token.priceCounts ? 'counts' : chalk.red('does not count')}`;
    printField(token.symbol, `${token.token}  ${price}`);
  }
  if (status.worstCase) printWorstCase(status.worstCase, status.tokens);
  printWarnings(status.warnings);
}

/** An allowed token by its address or symbol. The symbol of a token this package does not know comes from the token's own
 *  contract, so a symbol that two tokens carry is refused.
 *  @param later - The trade is made later: a price that does not count now is no reason to refuse */
function pickToken(status: TradingStatus, raw: string, flag: string, later: boolean): TradeTokenStatus {
  const wanted = raw.trim().toLowerCase();
  const found = status.tokens.filter((t) => (wanted.startsWith('0x') ? t.token : t.symbol).toLowerCase() === wanted);
  const list = (tokens: TradeTokenStatus[]): string => tokens.map((t) => `${t.symbol} ${t.token}`).join(', ');
  if (found.length > 1) invalid(flag, `the account allows more than one token with the symbol "${raw}": ${list(found)}. Name the address.`);
  const token = found[0] ?? invalid(flag, `the account does not allow "${raw}". It allows ${list(status.tokens) || 'no token'}.`);
  if (token.refusal && !(later && token.refusal.errorName !== 'InvalidToken')) throw new AzethError(token.refusal.message, token.refusal.code, { errorName: token.refusal.errorName });
  return token;
}

export interface PairFlags { tokenIn: string; tokenOut: string; amount: string; slippageBps?: string }

export interface Pair { tokenIn: TradeTokenStatus; tokenOut: TradeTokenStatus; tokens: TradeTokenStatus[]; amountIn: bigint; slippageBps?: number }

/** Read the account and turn tokens and amounts from the flags into addresses and smallest units. */
export async function resolvePair(trader: AzethTrader, azeth: boolean, flags: PairFlags, later = false): Promise<Pair> {
  const slippageBps = flags.slippageBps === undefined ? undefined : parseWholeFlag(flags.slippageBps, '--slippage-bps');
  const status = await trader.getStatus();
  const missing = status.configured ? undefined : status.refusals[0];
  if (missing) throw new AzethError(`${missing.message} It has to install the module first: ${installCommand(azeth)}`, missing.code, { errorName: missing.errorName });
  const tokenIn = pickToken(status, flags.tokenIn, '--token-in', later);
  const tokenOut = pickToken(status, flags.tokenOut, '--token-out', later);
  return { tokenIn, tokenOut, tokens: status.tokens, amountIn: parseAmountFlag(flags.amount, tokenIn.decimals, '--amount'), slippageBps };
}

function routeText(route: TradeRoute, tokens: TradeTokenStatus[]): string {
  const symbolOf = (token: string): string => tokens.find((t) => t.token.toLowerCase() === token.toLowerCase())?.symbol ?? token;
  return `${route.venue}, ${route.hops.map((h) => `${symbolOf(h.tokenIn)} to ${symbolOf(h.tokenOut)} (pool fee ${percent(h.fee / 100)})`).join(', then ')}`;
}

function printQuote({ quote, tokens }: { quote: TradeQuote; tokens: TradeTokenStatus[] }): void {
  const { symbolOut, decimalsOut } = quote;
  const out = (amount: bigint): string => `${formatTokenAmount(amount, decimalsOut)} ${symbolOut}`;
  printHeader('Quote');
  printField('Gives', `${formatTokenAmount(quote.amountIn, quote.decimalsIn)} ${quote.symbolIn} (${formatTradeUSD(quote.valueInUSD)})  ${quote.tokenIn}`);
  printField('Brings', `${out(quote.amountOut)} (${formatTradeUSD(quote.valueOutUSD)})  ${quote.tokenOut}`);
  printField('Minimum', `${out(quote.minOut)} (slippage ${percent(quote.slippageBps)}, never below the band)`);
  printField('Fee', quote.feeBps === 0 ? 'none' : `${out(quote.fee)} (${percent(quote.feeBps)}), already taken off`);
  printField('Against the feeds', `${percent(Math.abs(quote.belowFeedsBps))} ${quote.belowFeedsBps < 0 ? 'above' : 'below'}`);
  printField('Counts as loss', formatTradeUSD(quote.lossUSD));
  printField('Route', routeText(quote.route, tokens));
  printField('Would be accepted', quote.accepted ? chalk.green('yes') : chalk.red.bold('NO'));
  printRefusals(quote.refusals);
}

/** Read the calls of a trade from a JSON file: a list of `{ to, data }`. Errors never repeat what is in the file: it could be
 *  the wrong one, for example a key. */
export function readCallsFile(path: string): TradeCall[] {
  let text: string;
  try {
    if (statSync(path).size > MAX_CALLS_FILE) invalid('--calls', 'the file is larger than 1 MB.');
    text = readFileSync(path, 'utf-8');
  } catch (err) {
    if (err instanceof AzethError) throw err;
    return invalid('--calls', `cannot read the file ${path}.`);
  }
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    return invalid('--calls', 'the file is not valid JSON.');
  }
  if (!Array.isArray(content) || content.length === 0) return invalid('--calls', 'the file must hold a list of calls: [{ "to": "0x...", "data": "0x..." }].');
  return content.map((entry: unknown, i): TradeCall => {
    const { to, data, value } = (entry ?? {}) as { to?: unknown; data?: unknown; value?: unknown };
    if (typeof to !== 'string' || !isAddress(to) || typeof data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
      return invalid('--calls', `call ${i + 1} must have an address in "to" and whole bytes in hex, starting with 0x, in "data".`);
    }
    if (value !== undefined && value !== null && !/^(?:0|0x0*)$/.test(String(value))) {
      return invalid('--calls', `call ${i + 1} sends native currency. The calls of a trade cannot.`);
    }
    return { to, data: data as `0x${string}` };
  });
}

function printTrade({ result, tokenIn, tokenOut, tokens }: { result: TradeResult } & Pair): void {
  const { fee, quote } = result;
  const out = (amount: bigint): string => `${formatTokenAmount(amount, tokenOut.decimals)} ${tokenOut.symbol}`;
  printHeader('Trade');
  printField('Gave', `${formatTokenAmount(result.used, tokenIn.decimals)} ${tokenIn.symbol}`);
  printField('Received', `${out(result.received)} (minimum ${out(result.minOut)})`);
  if (fee) printField('Fee', `${out(fee.amount)} to ${fee.recipient}${fee.paid ? '' : ' was not paid: the token refused to move it, and the account kept it'}`);
  printField('Loss', `${formatTradeUSD(result.lossUSD)} for this trade, ${formatTradeUSD(result.totalLossUSD)} in total`);
  printField('Volume in 24 hours', formatTradeUSD(result.volumeUsedUSD));
  printField('Route', quote ? routeText(quote.route, tokens) : 'the calls from the file');
  printField('Tx Hash', chalk.cyan(result.txHash));
}

/** Tokens to allow, separated by commas: a listed symbol or address, or `token:feed:maxAge:minPrice:maxPrice`. */
export function parseTokenList(raw: string, flag = '--tokens'): TradeTokenInput[] {
  return raw.split(',').map((entry) => {
    const [token = '', feed, maxAge, minPrice, maxPrice, ...more] = entry.trim().split(':').map((part) => part.trim());
    if (token.startsWith('0x')) addressFlag(token, flag);
    if (token && feed === undefined) return { token };
    if (!token || !feed || !maxAge || !minPrice || !maxPrice || more.length > 0) {
      return invalid(flag, `"${entry}" must be a symbol, an address, or token:feed:max-age-in-seconds:lowest-price:highest-price.`);
    }
    return {
      token, feed: addressFlag(feed, flag), maxAge: parseWholeFlag(maxAge, `${flag} (age)`),
      minPriceUSD: parseAmountFlag(minPrice, 18, `${flag} (lowest price)`), maxPriceUSD: parseAmountFlag(maxPrice, 18, `${flag} (highest price)`),
    };
  });
}

const tradeCommand = new Command('trade')
  .description('Trade for an account inside the limits of its trade module: status, quote, run, halt, prepare')
  .configureHelp({ showGlobalOptions: true })
  .requiredOption('--account <address>', 'Smart account that trades: the one that installed the trade module')
  .option('--module <address>', 'Trade module (default: AZETH_TRADE_MODULE, otherwise the known deployment on the chain)');

tradeCommand
  .command('status')
  .description('Limits, what is used of them, prices, and what a stolen agent key can still cost')
  .action(async (_opts, cmd: Command) => run(cmd, 'Reading the account...', async (trader) => {
    const [status, helper] = await Promise.all([trader.getStatus(), trader.getNextHelper().catch(() => undefined)]);
    return { status, helper };
  }, printStatus));

export const pairOptions = (cmd: Command): Command => cmd
  .requiredOption('--token-in <token>', 'Token to give: symbol or address of a token the account allows')
  .requiredOption('--token-out <token>', 'Token to receive: symbol or address')
  .requiredOption('--amount <amount>', 'Amount to give, in whole tokens (e.g. 100 or 0.5)')
  .option('--slippage-bps <n>', 'How much less than quoted to accept, in basis points (default: 50)');

pairOptions(tradeCommand.command('quote'))
  .description('What a trade would bring now, and whether the limits would accept it. Sends nothing')
  .action(async (opts: PairFlags, cmd: Command) => run(cmd, 'Asking for quotes...', async (trader, azeth) => {
    const { tokenIn, tokenOut, tokens, amountIn, slippageBps } = await resolvePair(trader, azeth, opts);
    return { quote: await trader.quote({ tokenIn: tokenIn.token, tokenOut: tokenOut.token, amountIn, slippageBps }), tokens };
  }, printQuote));

pairOptions(tradeCommand.command('run'))
  .description('Make one trade. Simulated first, and not sent if it would fail')
  .option('--min-out <amount>', 'The least the account must receive after the fee, in whole tokens (instead of --slippage-bps)')
  .option('--calls <file>', 'JSON file with calls from elsewhere, e.g. an aggregator: [{ "to", "data" }]. Needs --min-out')
  .action(async (opts: PairFlags & { minOut?: string; calls?: string }, cmd: Command) => run(cmd, 'Trading...', async (trader, azeth) => {
    if (opts.calls !== undefined && opts.minOut === undefined) invalid('--calls', 'name the least the account must receive with --min-out.');
    if (opts.minOut !== undefined && opts.slippageBps !== undefined) invalid('--min-out', 'give either this or --slippage-bps, not both.');
    const calls = opts.calls === undefined ? undefined : readCallsFile(opts.calls);
    const pair = await resolvePair(trader, azeth, opts);
    const { tokenIn, tokenOut, amountIn, slippageBps } = pair;
    const minOut = opts.minOut === undefined ? undefined : parseAmountFlag(opts.minOut, tokenOut.decimals, '--min-out');
    const result = await trader.trade({ tokenIn: tokenIn.token, tokenOut: tokenOut.token, amountIn, minOut, slippageBps, calls });
    return { result, ...pair };
  }, printTrade));

tradeCommand
  .command('halt')
  .description('Stop all trades of the account at once. Only the account can allow them again, an Azeth account with both keys')
  .action(async (_opts, cmd: Command) => run(cmd, 'Halting...', (trader) => trader.halt(), ({ txHash, alreadyHalted }, trader, azeth) => {
    printHeader('Trades Halted');
    printField('Account', trader.account);
    printField('Tx Hash', chalk.cyan(txHash));
    printSuccess(`${alreadyHalted ? 'The trades were already halted.' : 'All trades of the account are stopped.'} ${whoResumes(azeth)}`);
  }));

/** What an installation needs. Commander does not ask for them, because a removal takes none. */
interface InstallFlags { tokens: string; days: string; bandBps: string; volume: string; maxLoss: string }

const INSTALL_FLAGS = ['tokens', 'days', 'bandBps', 'volume', 'maxLoss'] as const satisfies readonly (keyof InstallFlags)[];

interface PrepareFlags extends Partial<InstallFlags> {
  accountType: TradeAccountType; remove?: true;
  agent?: string; halter?: string; minLossBps?: string; maxFeeBps?: string; feeSchedule?: string; sequencerFeed?: string; protectedValue?: string;
}

/** The names of options as they are typed, for example `--band-bps` for `bandBps`. */
const flagNames = (cmd: Command, keys: readonly string[]): string =>
  cmd.options.filter((option) => keys.includes(option.attributeName())).map((option) => option.long).join(', ');

function requireInstallFlags(cmd: Command, opts: PrepareFlags): asserts opts is PrepareFlags & InstallFlags {
  const missing = INSTALL_FLAGS.filter((key) => opts[key] === undefined);
  if (missing.length > 0) invalid(flagNames(cmd, missing), 'needed to install the module. To remove it, use --remove.');
}

async function prepareInstallation(trader: AzethTrader, cmd: Command, opts: PrepareFlags): Promise<PreparedInstall> {
  requireInstallFlags(cmd, opts);
  const days = parseWholeFlag(opts.days, '--days');
  if (days < 1 || days > MAX_DAYS) invalid('--days', `must be between 1 and ${MAX_DAYS}.`);
  const whole = (raw: string | undefined, flag: string): number | undefined => (raw === undefined ? undefined : parseWholeFlag(raw, flag));
  return trader.prepareInstall({
    accountType: opts.accountType,
    tokens: parseTokenList(opts.tokens),
    settings: {
      agent: optionalAddress(opts.agent, '--agent'),
      expiry: Math.floor(Date.now() / 1000) + days * DAY,
      bandBps: parseWholeFlag(opts.bandBps, '--band-bps'),
      volumeLimitUSD: parseAmountFlag(opts.volume, 18, '--volume'),
      lossLimitUSD: parseAmountFlag(opts.maxLoss, 18, '--max-loss'),
      halter: optionalAddress(opts.halter, '--halter'),
      minLossBps: whole(opts.minLossBps, '--min-loss-bps'),
      maxFeeBps: whole(opts.maxFeeBps, '--max-fee-bps'),
      feeSchedule: optionalAddress(opts.feeSchedule, '--fee-schedule'),
      sequencerFeed: optionalAddress(opts.sequencerFeed, '--sequencer-feed'),
    },
    protectedValueUSD: opts.protectedValue === undefined ? undefined : parseAmountFlag(opts.protectedValue, 18, '--protected-value'),
  });
}

async function prepareRemoval(trader: AzethTrader, cmd: Command, opts: PrepareFlags): Promise<PreparedRemoval> {
  const extra = Object.keys(opts).filter((key) => key !== 'remove' && key !== 'accountType');
  if (extra.length > 0) invalid(flagNames(cmd, extra), 'only for an installation. --remove needs --account-type and nothing else.');
  return trader.prepareRemove({ accountType: opts.accountType });
}

function printCall({ to, value, data }: { to: string; value: bigint; data: string }): void {
  printField('To', to);
  printField('Value', value.toString());
  printField('Data', data);
}

function printInstall(prepared: PreparedInstall, trader: AzethTrader): void {
  printHeader('Install the Trade Module');
  for (const line of prepared.description.split('\n')) console.log(`  ${line}`);
  printWarnings(prepared.warnings);
  printHeader(`Call for the account's own wallet on ${trader.chain}`);
  printCall(prepared);
  console.log('\n  Nothing was sent. The account\'s own wallet has to make this call; the agent cannot.');
}

function printRemoval({ calls, description, warnings }: PreparedRemoval, trader: AzethTrader): void {
  printHeader('Remove the Trade Module');
  for (const line of description.split('\n')) console.log(`  ${line}`);
  printWarnings(warnings);
  calls.forEach((call, i) => {
    printHeader(`Call ${i + 1} of ${calls.length} for the account's own wallet on ${trader.chain}`);
    console.log(`  ${call.description}`);
    printCall(call);
  });
  console.log('\n  Nothing was sent. The account\'s own wallet has to make both calls, in this order; the agent cannot.');
}

tradeCommand
  .command('prepare')
  .description('Not for Azeth accounts (see "azeth propose module trading"). Prepare the call that installs the trade module, or with --remove the two that remove it. The account\'s own wallet has to sign; this command cannot')
  .addOption(new Option('--account-type <type>', 'Kind of account; erc7579 is any other').choices(['kernel', 'nexus', 'safe7579', 'erc7579']).makeOptionMandatory())
  .option('--remove', 'Prepare the removal of the module. Takes only --account-type')
  .option('--tokens <list>', 'Needed to install. Tokens to allow, separated by commas: listed symbols (USDC,WETH), or token:feed:max-age-in-seconds:lowest-price:highest-price')
  .option('--days <n>', `Needed to install. Days until the time of the agent ends (1 to ${MAX_DAYS})`)
  .option('--band-bps <n>', 'Needed to install. How far below the price feeds a trade may end, in basis points (1 to 500)')
  .option('--volume <usd>', 'Needed to install. Most volume in any 24 hours, in USD')
  .option('--max-loss <usd>', 'Needed to install. Most loss in total until the account resets it, in USD')
  .option('--agent <address>', 'Address that may trade: a key of its own, not the account (default: the address of this key)')
  .option('--halter <address>', 'Address that may stop the trades and nothing else')
  .option('--min-loss-bps <n>', 'What every trade counts as loss at least, in basis points (default: 10)')
  .option('--fee-schedule <address>', 'Contract that answers the fee (default: no fee)')
  .option('--max-fee-bps <n>', 'Highest fee to accept, in basis points; needs --fee-schedule')
  .option('--sequencer-feed <address>', 'Uptime feed of the sequencer (default: the known one of the chain)')
  .option('--protected-value <usd>', 'Warn if a stolen agent key could cost more than this, in USD')
  .action(async (opts: PrepareFlags, cmd: Command) => (opts.remove
    ? run(cmd, 'Checking the removal...', (trader) => prepareRemoval(trader, cmd, opts), printRemoval)
    : run(cmd, 'Checking the installation...', (trader) => prepareInstallation(trader, cmd, opts), printInstall)));

export { tradeCommand };
