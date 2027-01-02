import { Command } from 'commander';
import chalk from 'chalk';
import { formatTokenAmount, type SupportedChainName } from '@azeth/common';
import {
  DEFAULT_LIMIT_ORDER_SECONDS, DEFAULT_SLIPPAGE_BPS, MAX_ORDER_FAILURES, isOpenOrder, nextDueAt,
  type CancelOrderResult, type CreateOrderParams, type Order, type OrderRunResult, type TradeTokenStatus,
} from '@azeth/sdk';
import { isoTime } from '../utils/account-view.js';
import { plain, printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { describeError } from '../utils/errors.js';
import { parseAmountFlag, parseWholeFlag } from '../utils/limits.js';
import { invalid, knownToken } from '../utils/run.js';
import { pairOptions, percent, resolvePair, run, type Pair, type PairFlags } from './trade.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const UNITS = [{ letter: 'w', name: 'week', seconds: 7 * DAY }, { letter: 'd', name: 'day', seconds: DAY }, { letter: 'h', name: 'hour', seconds: HOUR }] as const;
/** The SDK allows these, and counts from a moment later. */
const MAX_DAYS = 365;
const MAX_DAYS_RECURRING = 3650;
/** Prices are computed with this many decimals and shown with a few digits. */
const PRICE_DECIMALS = 36;
const SHOWN_DIGITS = 6;
/** A limit this far above the feeds, in basis points, is rather a mistake than a plan. */
const FAR_BPS = 5_000n;
const RUNS_ONLY = 'An order runs only when "azeth order run" is called, so call that regularly. When nobody does, the moment is missed. It is no stop-loss.';

// ──────────────────────────────────────────────
// Flags
// ──────────────────────────────────────────────

/** Seconds of an interval such as 1h, 1d or 7d.
 *  @throws AzethError INVALID_INPUT */
export function parseInterval(raw: string): number {
  const match = /^([0-9]{1,5})([hdw])$/i.exec(raw.trim());
  const unit = UNITS.find((u) => u.letter === match?.[2]?.toLowerCase());
  const seconds = Number(match?.[1] ?? 0) * (unit?.seconds ?? 0);
  if (seconds < HOUR || seconds > MAX_DAYS * DAY) invalid('--every', `must be whole hours, days or weeks, such as 1h, 1d or 7d: at least 1h and at most ${MAX_DAYS}d (got "${raw}").`);
  return seconds;
}

/** Unix seconds of a time in ISO 8601. A day alone means its beginning in UTC. A time of day has to name its zone: the computer that runs the orders can have another one.
 *  @throws AzethError INVALID_INPUT */
export function parseTimeFlag(raw: string, flag: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(raw.trim());
  const day = Date.parse(`${match?.[1]}T00:00:00Z`);
  const time = Date.parse(raw.trim());
  // Date.parse takes 30 February for 2 March
  if (!match || Number.isNaN(time) || Number.isNaN(day) || !new Date(day).toISOString().startsWith(match[1] as string)) {
    invalid(flag, `must be a time in ISO 8601 with its zone, such as 2027-03-01T12:00Z or 2027-03-01T12:00+01:00, or a day such as 2027-03-01 (got "${raw}").`);
  }
  return Math.floor(time / 1000);
}

interface CreateFlags extends PairFlags { every?: string; first?: string; until?: string; times?: string; atLeast?: string }

type Plan = { kind: 'recurring'; intervalSeconds: number; firstAt?: number; endAt?: number; maxTrades?: number } | { kind: 'limit'; atLeast: string; endAt?: number };

/** Which kind of order the flags describe. Everything here is checked before the chain is asked. */
function planFlags(opts: CreateFlags): Plan {
  const { every, atLeast } = opts;
  if ((every === undefined) === (atLeast === undefined)) {
    invalid('--every or --at-least', `give ${every === undefined ? 'one of them' : 'only one of them'}. --every <interval> makes the same trade again and again, for example --every 7d. `
      + '--at-least <amount> makes one trade, as soon as it brings that much of the bought token for the whole amount.');
  }
  const now = Math.floor(Date.now() / 1000);
  const timeFlag = (raw: string | undefined, flag: string, maxDays: number): number | undefined => {
    if (raw === undefined) return undefined;
    const time = parseTimeFlag(raw, flag);
    if (time <= now) invalid(flag, `${isoTime(time)} is over already.`);
    if (time > now + maxDays * DAY) invalid(flag, `must be at most ${maxDays} days ahead.`);
    return time;
  };
  if (atLeast !== undefined) {
    for (const [value, flag] of [[opts.first, '--first'], [opts.times, '--times'], [opts.slippageBps, '--slippage-bps']] as const) {
      if (value !== undefined) invalid(flag, 'only for a recurring order (--every). With --at-least that amount is the minimum of the one trade.');
    }
    return { kind: 'limit', atLeast, endAt: timeFlag(opts.until, '--until', MAX_DAYS) };
  }
  const intervalSeconds = parseInterval(every as string);
  const firstAt = timeFlag(opts.first, '--first', MAX_DAYS);
  const endAt = timeFlag(opts.until, '--until', MAX_DAYS_RECURRING);
  if (firstAt !== undefined && endAt !== undefined && endAt <= firstAt) invalid('--until', 'must be after --first.');
  const maxTrades = opts.times === undefined ? undefined : parseWholeFlag(opts.times, '--times');
  if (maxTrades === 0) invalid('--times', 'must be at least 1.');
  return { kind: 'recurring', intervalSeconds, firstAt, endAt, maxTrades };
}

// ──────────────────────────────────────────────
// Words
// ──────────────────────────────────────────────

function everyText(seconds: number): string {
  const { name, seconds: unit } = UNITS.find((u) => seconds % u.seconds === 0) ?? { name: 'second', seconds: 1 };
  const count = seconds / unit;
  return count === 1 ? `every ${name}` : `every ${count} ${name}s`;
}

const amountText = (amount: bigint, decimals: number, symbol: string): string => `${formatTokenAmount(amount, decimals)} ${symbol}`;

/** Symbols of the tokens of a stored order. It has only addresses, and a token this package does not know is named by that. */
const symbolsOf = ({ chain, tokenIn, tokenOut }: Order): { symbolIn: string; symbolOut: string } => {
  const nameOf = (token: `0x${string}`): string => knownToken(chain, token)?.symbol ?? token;
  return { symbolIn: nameOf(tokenIn), symbolOut: nameOf(tokenOut) };
};

/** An order in a few words, for a list. */
function orderText(order: Order): string {
  const { symbolIn, symbolOut } = symbolsOf(order);
  const gives = amountText(order.amountIn, order.decimalsIn, symbolIn);
  return order.kind === 'limit' ? `${gives} for at least ${amountText(order.minOut, order.decimalsOut, symbolOut)}` : `${gives} for ${symbolOut} ${everyText(order.intervalSeconds)}`;
}

/** A price with {@link PRICE_DECIMALS} decimals in {@link SHOWN_DIGITS} digits, or with all before the point. */
function priceText(price: bigint): string {
  const text = formatTokenAmount(price, PRICE_DECIMALS, Math.min(PRICE_DECIMALS, Math.max(0, SHOWN_DIGITS + PRICE_DECIMALS - price.toString().length)));
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

/** The price of an exchange in both directions, because one alone is easily read the wrong way round. */
function bothWays(pair: Pair, amountIn: bigint, amountOut: bigint): string {
  const { tokenIn, tokenOut } = pair;
  const scale = 10n ** BigInt(PRICE_DECIMALS);
  const [whole, wholeOut] = [amountIn * 10n ** BigInt(tokenOut.decimals), amountOut * 10n ** BigInt(tokenIn.decimals)];
  return `1 ${tokenOut.symbol} = ${priceText(whole * scale / wholeOut)} ${tokenIn.symbol}, and 1 ${tokenIn.symbol} = ${priceText(wholeOut * scale / whole)} ${tokenOut.symbol}`;
}

/** What the whole amount is worth in the bought token by the price feeds now. Undefined if one of them does not count now, or for dust. */
function atFeeds({ tokenIn, tokenOut, amountIn }: Pair): bigint | undefined {
  if (!tokenIn.priceCounts || !tokenOut.priceCounts) return undefined;
  return amountIn * tokenIn.priceUSD * 10n ** BigInt(tokenOut.decimals) / (tokenOut.priceUSD * 10n ** BigInt(tokenIn.decimals)) || undefined;
}

/** How far a limit is from the price feeds, and what to check if it is on the wrong side or far away. */
function compareLimit(minOut: bigint, feeds: bigint, symbol: string): { text: string; warning?: string } {
  const bps = (minOut - feeds) * 10_000n / feeds;
  const check = `Check that --at-least is the whole amount of ${symbol} and not a price, and that the two tokens are not the wrong way round.`;
  if (minOut >= 10n * feeds) return { text: `${minOut / feeds} times what the price feeds say now`, warning: `The limit is ${minOut / feeds} times the present price, so the order will hardly ever trade. ${check}` };
  const size = percent(Math.abs(Number(bps)));
  if (minOut <= feeds) {
    const text = minOut === feeds ? 'the same as the price feeds say now' : `${size} less than the price feeds say now`;
    return minOut === feeds ? { text } : { text, warning: `The limit is below the present price, so the next run will probably trade at once, at the price of that moment. ${check}` };
  }
  return { text: `${size} more than the price feeds say now`, ...(bps >= FAR_BPS ? { warning: `The limit is far above the present price. ${check}` } : {}) };
}

function dueText(order: Order, now: number): string {
  if (order.state === 'paused') return `paused after ${MAX_ORDER_FAILURES} failed trades in a row, each of which cost a network fee; cancel it and create a new one`;
  if (order.state !== 'active') return order.finishedAt === undefined ? order.state : `${order.state} ${isoTime(order.finishedAt)}`;
  const next = nextDueAt(order, now);
  if (next === undefined) return 'its time is over; the next run ends it';
  const end = order.endAt === undefined ? '' : `, until ${isoTime(order.endAt)}`;
  if (order.kind === 'limit') return `waits for its price${end}`;
  return `${next <= now ? 'due now' : `next ${isoTime(next)}`}${end}`;
}

// ──────────────────────────────────────────────
// Output
// ──────────────────────────────────────────────

function printCreated({ order, pair }: { order: Order; pair: Pair }): void {
  const { tokenIn, tokenOut } = pair;
  const asOut = (amount: bigint): string => amountText(amount, tokenOut.decimals, tokenOut.symbol);
  const withAddress = (text: string, { token }: TradeTokenStatus): string => `${text}  ${token}`;
  const gives = amountText(order.amountIn, tokenIn.decimals, tokenIn.symbol);
  const feeds = atFeeds(pair);
  const warnings: string[] = [];
  printHeader(order.kind === 'limit' ? 'Limit Order' : 'Recurring Order');
  printField('Id', order.id);
  printField('Account', `${order.account} on ${order.chain}`);
  if (order.kind === 'limit') {
    printField('What happens', `one trade of ${gives}, as soon as it brings at least ${asOut(order.minOut)} for the whole amount, after the fee`);
  } else {
    const times = order.maxTrades === undefined ? '' : `, ${order.maxTrades} ${order.maxTrades === 1 ? 'time' : 'times'}`;
    printField('What happens', `${gives} for ${tokenOut.symbol} ${everyText(order.intervalSeconds)}${times}, each time at the price of that moment`);
    printField('First', order.firstAt > order.createdAt ? `from ${isoTime(order.firstAt)}` : 'with the next run');
    printField('Slippage', `${percent(order.slippageBps ?? DEFAULT_SLIPPAGE_BPS)} below the quote of each trade, never below the band of the account`);
  }
  printField('Gives', withAddress(gives, tokenIn));
  printField('Buys', withAddress(tokenOut.symbol, tokenOut));
  if (order.kind === 'limit') printField('Limit price', bothWays(pair, order.amountIn, order.minOut));
  if (feeds === undefined) printField('Price now', 'not known: a price feed of the two does not count now');
  else {
    printField('Price now', `${bothWays(pair, order.amountIn, feeds)} (price feeds)`);
    if (order.kind === 'limit') {
      const { text, warning } = compareLimit(order.minOut, feeds, tokenOut.symbol);
      printField('The limit asks for', `${text} (${asOut(feeds)})`);
      if (warning) warnings.push(warning);
    }
  }
  printField('Ends', order.endAt === undefined ? 'when you cancel it' : isoTime(order.endAt));
  printWarnings(warnings);
  console.log(`\n  Stored. Nothing was traded yet. ${RUNS_ONLY}`);
  console.log(`  To take it back: azeth order cancel ${order.id}`);
}

function printOrders(orders: Order[], all: boolean): void {
  const now = Math.floor(Date.now() / 1000);
  const shown = all ? orders : orders.filter(isOpenOrder);
  if (shown.length === 0) console.log(all ? 'No orders.' : 'No open orders.');
  for (const order of shown) {
    const { lastTrade, attempt } = order;
    printField(order.id, [orderText(order), dueText(order, now), `${order.trades} ${order.trades === 1 ? 'trade' : 'trades'} made`, ...(lastTrade ? [`last one ${lastTrade.txHash}`] : [])].join('; '));
    if (attempt) console.log(chalk.yellow(`    A trade was signed, and it is not known yet what became of it: ${attempt.kind} ${attempt.hash}`));
  }
  const hidden = orders.length - shown.length;
  if (hidden > 0) console.log(chalk.gray(`  Not shown: ${hidden} finished. To see them: --all`));
}

function printCancelled({ order, unclear }: CancelOrderResult): void {
  if (unclear) console.log(chalk.yellow(`  One trade of this order may still happen. ${plain(unclear.message)}`));
  if (order.state === 'cancelled') printSuccess(`Order ${order.id} is cancelled${unclear ? ' and makes no further trade' : ''}: ${orderText(order)}`);
  else console.log(`  Order ${order.id} was finished before (${order.state}). Nothing was changed.`);
}

/** A run signed a fresh trade in the place of a lost one, with the same nonce. */
const REPLACED = ' It took the place of a transaction of an earlier run that got lost; only one of them can ever be included.';

/** What a run did with an order, in one line. */
function resultText(result: OrderRunResult): string {
  const { order } = result;
  const { symbolIn, symbolOut } = symbolsOf(order);
  const gave = (amount: bigint): string => amountText(amount, order.decimalsIn, symbolIn);
  const got = (amount: bigint): string => amountText(amount, order.decimalsOut, symbolOut);
  const again = ('sentAgain' in result && result.sentAgain ? ' This run sent the same one again, because it had got lost.' : '') + ('replacedAttempt' in result && result.replacedAttempt ? REPLACED : '');
  switch (result.outcome) {
    case 'executed': return `traded, gave ${gave(result.trade.used)}, received ${got(result.trade.received)}, tx ${result.trade.txHash}${again ? `.${again}` : ''}`;
    case 'settled': {
      const { fate, trade, txHash } = result;
      if (fate === 'never_included') return `settled, an earlier trade never happened (${result.hash})`;
      const amounts = trade ? `, gave ${gave(trade.used)}, received ${got(trade.received)}` : '';
      return `settled, an earlier trade ${fate === 'executed' ? `was made${amounts}` : 'failed and moved nothing'}, tx ${txHash ?? result.hash}.${again}`;
    }
    case 'not_due': return `not due until ${isoTime(result.nextAt)}`;
    case 'waiting': return `waiting, would bring ${got(result.amountOut)} now and wants ${got(result.minOut)}`;
    case 'refused': return `refused, nothing was traded. ${describeError(result.error)}`;
    case 'unclear': return `unclear. ${result.unclear.message}${again}${result.error ? ` Why it is not known: ${describeError(result.error)}` : ''}`;
    case 'paused': return `paused after ${MAX_ORDER_FAILURES} failed trades in a row. Cancel it and create a new one: azeth order cancel ${order.id}`;
    case 'ended': return `ended, its time is over after ${order.trades} ${order.trades === 1 ? 'trade' : 'trades'}`;
  }
}

const OUTCOMES: [OrderRunResult['outcome'], string][] = [
  ['executed', 'traded'], ['settled', 'settled'], ['unclear', 'unclear'], ['refused', 'refused'], ['waiting', 'waiting'], ['not_due', 'not due'], ['paused', 'paused'], ['ended', 'ended'],
];

/** One line for each order and one with the sums: this ends up in the log of a cron job. */
function printRun(results: OrderRunResult[], account: string, chain: SupportedChainName): void {
  const byOrder = new Map<string, OrderRunResult[]>();
  for (const result of results) byOrder.set(result.order.id, [...byOrder.get(result.order.id) ?? [], result]);
  for (const [id, own] of byOrder) {
    const last = own.at(-1) as OrderRunResult;
    console.log(plain(`${id}  ${orderText(last.order)}: ${own.map(resultText).join(' | ')}`).replace(/ {3,}/g, ' '));
  }
  const sums = OUTCOMES.map(([outcome, word]) => [results.filter((r) => r.outcome === outcome).length, word] as const).filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
  const count = byOrder.size === 0 ? 'no open orders' : `${byOrder.size} open ${byOrder.size === 1 ? 'order' : 'orders'}: ${sums.join(', ')}`;
  console.log(`${isoTime(Math.floor(Date.now() / 1000))}  ${account} on ${chain}, ${count}`);
}

// ──────────────────────────────────────────────
// Commands
// ──────────────────────────────────────────────

const orderCommand = new Command('order')
  .description('Trades made later by your own agent, inside the limits of the trade module: create, list, cancel, run')
  .configureHelp({ showGlobalOptions: true })
  .requiredOption('--account <address>', 'Smart account that trades: the one that installed the trade module')
  .option('--module <address>', 'Trade module (default: AZETH_TRADE_MODULE, otherwise the known deployment on the chain)');

pairOptions(orderCommand.command('create'))
  .description('Store a recurring order (--every) or a limit order (--at-least). Trades nothing by itself: "azeth order run" does')
  .option('--every <interval>', 'Recurring: the same trade once in every interval, in whole hours, days or weeks (1h, 1d, 7d), at least 1h')
  .option('--first <time>', 'With --every: when the first interval begins, in ISO 8601, e.g. 2027-03-01T12:00Z (default: now)')
  .option('--times <n>', 'With --every: how many trades it makes at most (default: no limit)')
  .option('--at-least <amount>', 'Limit: one trade, as soon as it brings this much of the bought token for the WHOLE amount, after the fee, in whole tokens. Not a price for one token')
  .option('--until <time>', `When the order ends, in ISO 8601 (default: never with --every, in ${DEFAULT_LIMIT_ORDER_SECONDS / DAY} days with --at-least)`)
  .action(async (opts: CreateFlags, cmd: Command) => run(cmd, 'Checking the order...', async (trader, azeth) => {
    const plan = planFlags(opts);
    const resolved = await resolvePair(trader, azeth, opts, true);
    // The symbol of a token this package does not know is text of its contract
    const clean = (token: TradeTokenStatus): TradeTokenStatus => ({ ...token, symbol: plain(token.symbol) });
    const pair: Pair = { ...resolved, tokenIn: clean(resolved.tokenIn), tokenOut: clean(resolved.tokenOut) };
    const base = { tokenIn: pair.tokenIn.token, tokenOut: pair.tokenOut.token, amountIn: pair.amountIn };
    const params: CreateOrderParams = plan.kind === 'limit'
      ? { ...base, kind: plan.kind, minOut: parseAmountFlag(plan.atLeast, pair.tokenOut.decimals, '--at-least'), endAt: plan.endAt }
      : { ...base, ...plan, slippageBps: pair.slippageBps };
    return { order: await trader.createOrder(params), pair };
  }, printCreated));

orderCommand
  .command('list')
  .description('Open orders with what they do and when they are due. Asks nothing of the chain')
  .option('--all', 'Finished ones too (the newest 50 are kept)')
  .action(async (opts: { all?: true }, cmd: Command) => run(cmd, 'Reading the orders...', (trader) => trader.listOrders(), (orders) => { printOrders(orders, opts.all ?? false); }, { offline: true }));

orderCommand
  .command('cancel')
  .description('Cancel an order. Says first if a trade of it was signed already and may still happen. Asks nothing of the chain')
  .argument('<id>', 'Id of the order: eight characters, see "azeth order list"')
  .action(async (id: string, _opts, cmd: Command) => run(cmd, 'Cancelling...', async (trader) => {
    const wanted = id.trim().toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(wanted)) invalid('<id>', 'must be the eight characters that "azeth order list" shows.');
    return trader.cancelOrder(wanted);
  }, printCancelled, { offline: true }));

orderCommand
  .command('run')
  .description(`Make the trades that are due now, once, and end. ${RUNS_ONLY}`)
  .addHelpText('after', '\nFor cron, more often than the shortest interval and at least once a day. It asks nothing and needs no terminal; runs may overlap.'
    + '\nExit code 0 when the run itself worked, also if nothing was due or a trade was refused. 1 when the account could not be opened or the orders could not be read.')
  .action(async (_opts, cmd: Command) => run(cmd, 'Running the orders...', (trader) => trader.runOrders(), (results, trader) => { printRun(results, trader.account, trader.chain); }));

export { orderCommand };
