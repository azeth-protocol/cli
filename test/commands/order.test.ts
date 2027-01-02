import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT, AGENT_KEY, MODULE, NOW, USDC, WETH, atPrice, moduleError, pool, setupTradeChain, type ChainState } from '../../../sdk/test/fixtures/trade-chain.js';

// The commands run against the real SDK and a real folder of orders. Only the network and the clock are replaced.
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const HOUR = 3600;
const DAY = 24 * HOUR;
const GLOBAL = ['--account', ACCOUNT, '--module', MODULE];
const BUY = ['create', ...GLOBAL, '--token-in', 'USDC', '--token-out', 'weth', '--amount', '100'];
const WEEKLY = [...BUY, '--every', '7d'];
const LIMIT = [...BUY, '--at-least', '0.05'];
const OUT = atPrice(100_000_000n, USDC.address, WETH.address, 20n); // 0.0499 WETH

let dir: string;
let lines: string[];
let errors: string[];
let written: string[];
let now: number;
let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  [lines, errors, written, now] = [[], [], [], NOW];
  dir = join(mkdtempSync(join(tmpdir(), 'azeth-cli-order-')), 'orders');
  vi.spyOn(console, 'log').mockImplementation((line: unknown = '') => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errors.push(String(line)); });
  vi.spyOn(process.stderr, 'write').mockImplementation(((text: unknown) => { written.push(String(text)); return true; }) as never);
  vi.spyOn(Date, 'now').mockImplementation(() => now * 1000);
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.stubEnv('AZETH_PRIVATE_KEY', AGENT_KEY);
  for (const name of ['AZETH_CHAIN', 'AZETH_TRADE_MODULE', 'AZETH_CONTRACTS_FILE', 'AZETH_RPC_URL_BASE']) vi.stubEnv(name, '');
  vi.stubEnv('AZETH_ORDER_DIR', dir);
});

afterEach(() => {
  // No test may write to the default folder, and even that one is not the real home: see test/setup.ts
  expect(homedir()).toContain('azeth-cli-test-home-');
  expect(existsSync(join(homedir(), '.azeth', 'orders'))).toBe(false);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plain = (text: string[]): string => text.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

/** Run `azeth --chain base order <args>`; returns what was printed by this run alone. */
async function order(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  [lines, errors] = [[], []];
  exit.mockClear();
  vi.resetModules(); // commander keeps the options of an earlier run
  const { orderCommand } = await import('../../src/commands/order.js');
  const program = new Command().option('--chain <chain>', 'Chain').option('--rpc-url <url>', 'RPC URL').option('--server-url <url>', 'Server URL');
  program.addCommand(orderCommand);
  await program.parseAsync(['--chain', 'base', 'order', ...args], { from: 'user' });
  return { out: plain(lines), err: plain(errors), code: exit.mock.calls.length > 0 ? 1 : 0 };
}
const list = (...args: string[]) => order('list', ...GLOBAL, ...args);
const runNow = () => order('run', ...GLOBAL);
const cancel = (id: string) => order('cancel', id, ...GLOBAL);

/** Store an order and return its id. */
async function created(...args: string[]): Promise<string> {
  const { out, err } = await order(...args);
  expect(err).toBe('');
  return /Id: {2}([0-9a-f]{8})$/m.exec(out)?.[1] as string;
}

/** The signed transaction that the file of the orders holds while a trade is open. */
function signedBytes(): string {
  const [file] = readdirSync(dir).filter((name) => name.endsWith('.json'));
  const bytes = /"serialized": "(0x[0-9a-f]+)"/.exec(readFileSync(join(dir, file as string), 'utf-8'))?.[1];
  expect(bytes?.length).toBeGreaterThan(200);
  return bytes as string;
}

const chainOf = (overrides: Partial<ChainState> = {}) => setupTradeChain({ trade: () => OUT, ...overrides });

describe('azeth order create', () => {
  it('stores a recurring order, says in words what will happen and the price both ways, and trades nothing', async () => {
    const { sent } = chainOf();
    const { out, err, code } = await order(...WEEKLY, '--first', '2027-01-20T12:00+01:00', '--until', '2027-06-01', '--times', '12', '--slippage-bps', '30');
    expect([err, code]).toEqual(['', 0]);
    for (const part of [
      'Recurring Order', '100 USDC for WETH every week, 12 times, each time at the price of that moment', 'from 2027-01-20 11:00:00 UTC', '0.3 % below the quote', 'Ends:  2027-06-01 00:00:00 UTC',
      '1 WETH = 2000 USDC, and 1 USDC = 0.0005 WETH (price feeds)', USDC.address, WETH.address, 'Nothing was traded yet', 'only when "azeth order run" is called', 'no stop-loss', 'azeth order cancel ',
    ]) expect(out).toContain(part);
    expect(sent).toEqual([]);
    expect(out).not.toContain('Warnings');
  });

  it('stores a limit order with its price both ways and how far it is from the feeds', async () => {
    const { sent } = chainOf();
    const { out, err } = await order(...BUY, '--at-least', '0.0625');
    expect(err).toBe('');
    for (const part of [
      'Limit Order', 'one trade of 100 USDC, as soon as it brings at least 0.0625 WETH for the whole amount, after the fee',
      'Limit price:  1 WETH = 1600 USDC, and 1 USDC = 0.000625 WETH', 'Price now:  1 WETH = 2000 USDC, and 1 USDC = 0.0005 WETH (price feeds)',
      'The limit asks for:  25 % more than the price feeds say now (0.05 WETH)', 'Ends:  2027-02-14 08:00:00 UTC',
    ]) expect(out).toContain(part);
    expect(out).not.toContain('Warnings');
    expect(sent).toEqual([]);
  });

  it.each([
    ['ten times too much', '0.5', '10 times what the price feeds say now', 'hardly ever trade'],
    ['a price instead of the amount', '2000', '40000 times what', 'not a price'],
    ['ten times too little', '0.005', '90 % less than the price feeds say now', 'probably trade at once'],
    ['far above', '0.08', '60 % more than', 'far above the present price'],
  ])('warns about a limit that is %s', async (_, amount, distance, warning) => {
    chainOf();
    const { out, err } = await order(...BUY, '--at-least', amount);
    expect(err).toBe('');
    expect(out).toContain(distance);
    expect(out).toMatch(new RegExp(`Warnings[^]*${warning}[^]*wrong way round`));
  });

  it('notices tokens the wrong way round', async () => {
    chainOf();
    const { out } = await order('create', ...GLOBAL, '--token-in', 'WETH', '--token-out', 'USDC', '--amount', '0.1', '--at-least', '0.05');
    expect(out).toContain('Limit price:  1 USDC = 2 WETH, and 1 WETH = 0.5 USDC');
    expect(out).toContain('99.97 % less than');
    expect(out).toContain('wrong way round');
  });

  it('is possible while a price is late, and then says that it cannot compare', async () => {
    const { state } = chainOf();
    state.prices[WETH.feed]!.updatedAt = NOW - 10 * DAY;
    const { out, err } = await order(...LIMIT);
    expect(err).toBe('');
    expect(out).toContain('Price now:  not known');
    expect(out).toContain('1 WETH = 2000 USDC');
  });

  it('refuses both kinds at once and neither, explains the two, and asks nothing', async () => {
    const { methods } = chainOf();
    for (const args of [BUY, [...WEEKLY, '--at-least', '1']]) {
      const { out, err, code } = await order(...args);
      expect(err).toMatch(/--every or --at-least.*again and again.*one trade, as soon as/);
      expect([out, code]).toEqual(['', 1]);
    }
    expect(methods).toEqual([]);
  });

  it.each([
    [['--every', '30m'], '--every'], [['--every', '0h'], 'at least 1h'], [['--every', 'often'], '--every'], [['--every', '1.5d'], '--every'], [['--every=-1d'], '--every'], [['--every', '366d'], '365d'],
    [['--every', '7d', '--until', '2027-01-01'], 'is over already'], [['--every', '7d', '--first', '2026-12-31T00:00Z'], '--first'],
    [['--every', '7d', '--first', '2027-03-01', '--until', '2027-02-01'], 'after --first'], [['--every', '7d', '--times', '0'], '--times'], [['--every', '7d', '--times', '-1'], '--times'],
    [['--every', '7d', '--slippage-bps', '10000'], '9999'],
    [['--at-least', '0.05', '--until', '2027-01-01T00:00Z'], 'is over already'], [['--at-least', '0.05', '--until', '2029-01-01'], '365 days'],
    [['--at-least', '0.05', '--until', '2027-02-30'], 'ISO 8601'], [['--at-least', '0.05', '--until', '2027-02-20T12:00'], 'with its zone'], [['--at-least', '0.05', '--until', 'tomorrow'], 'ISO 8601'],
    [['--at-least', '0'], '--at-least'], [['--at-least', '1,5'], '--at-least'], [['--at-least', '0.05', '--times', '3'], 'only for a recurring order'],
    [['--at-least', '0.05', '--slippage-bps', '5'], 'only for a recurring order'], [['--at-least', '0.05', '--first', '2027-02-01'], 'only for a recurring order'],
    [['--every', '7d', '--amount', '0'], '--amount'], [['--every', '7d', '--token-out', 'EURC'], 'does not allow "EURC"'], [['--every', '7d', '--token-out', 'USDC'], 'different tokens'],
    [['--every', '7d', '--amount', '5000'], '$1000'],
  ])('refuses %j and stores nothing', async (args, reason) => {
    chainOf();
    const { out, err, code } = await order(...BUY, ...args);
    expect(err).toContain(reason);
    expect([out, code]).toEqual(['', 1]);
    expect(existsSync(dir)).toBe(false);
  });

  // What the contract of the token answers as its symbol, in place of TOKEN: an escape sequence with a line break, and a mark that turns the direction of text
  it.each([['411b5b0a42'], ['41e280ae42']])('prints the symbol of a hostile token without control characters (%s)', async (symbol) => {
    const { state } = chainOf();
    const token = '0x000000000000000000000000000000000000dEaD';
    state.tokens = [...state.tokens, { token, feed: USDC.feed, maxAge: 90_000, minPriceUSD: 1n, maxPriceUSD: 2n * 10n ** 18n }];
    const next = fetch;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => new Response((await (await next(...args)).text()).replaceAll('544f4b454e', symbol)));
    await order('create', ...GLOBAL, '--token-in', 'USDC', '--token-out', token, '--amount', '100', '--every', '1d');
    expect(errors).toEqual([]);
    const buys = lines.find((line) => line.includes('Buys'));
    expect(buys).toContain(token);
    for (const line of lines) expect(plain([line]).replace(/^\n/, '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });
});

describe('azeth order list', () => {
  it('shows the open ones, and the finished ones with --all', async () => {
    chainOf();
    expect((await list()).out).toBe('No open orders.');
    const weekly = await created(...WEEKLY, '--first', '2027-01-20');
    const limit = await created(...LIMIT);
    await cancel(weekly);
    const open = (await list()).out;
    expect(open).toContain(`${limit}:  100 USDC for at least 0.05 WETH; waits for its price, until 2027-02-14 08:00:00 UTC; 0 trades made`);
    expect(open).not.toContain(weekly);
    expect(open).toContain('1 finished');
    const all = (await list('--all')).out;
    expect(all).toContain(`${weekly}:  100 USDC for WETH every week; cancelled 2027-01-15 08:00:00 UTC; 0 trades made`);
    expect(all).toContain(limit);
  });

  it('works without the chain, and so does cancel', async () => {
    chainOf();
    const id = await created(...WEEKLY);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect((await list()).out).toContain(`${id}:  100 USDC for WETH every week; due now`);
    expect((await cancel(id)).out).toContain(`Order ${id} is cancelled`);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('azeth order cancel', () => {
  it('cancels, and never runs it again', async () => {
    const { sent } = chainOf();
    const id = await created(...WEEKLY);
    const { out, code } = await cancel(id);
    expect(out).toContain(`Order ${id} is cancelled`);
    expect(out).not.toContain('may still happen');
    expect(code).toBe(0);
    expect((await runNow()).out).toContain('no open orders');
    expect(sent).toEqual([]);
  });

  it('says first that a signed trade may still happen', async () => {
    const { sent } = chainOf({ send: 'vanished' });
    const id = await created(...WEEKLY);
    await runNow();
    const { out, code } = await cancel(id);
    expect(code).toBe(0);
    expect(out).not.toContain(signedBytes().slice(2, 80));
    expect(out).toContain(sent[0]!.hash);
    expect(out.indexOf('may still happen')).toBeGreaterThan(-1);
    expect(out.indexOf('may still happen')).toBeLessThan(out.indexOf('is cancelled'));
  });

  it('leaves a finished order as it is, and refuses an unknown or malformed id', async () => {
    chainOf({ pools: [pool('v3', USDC.address, WETH.address, 500, -20n)], trade: () => 501n * 10n ** 14n });
    const id = await created(...LIMIT);
    expect((await runNow()).out).toContain('1 traded');
    expect((await cancel(id)).out).toContain('was finished before (done). Nothing was changed.');
    expect(await cancel('00000000')).toMatchObject({ err: 'Error: There is no order with this id.', code: 1 });
    expect(await cancel('../../key')).toMatchObject({ err: expect.stringContaining('eight characters'), code: 1 });
  });
});

describe('azeth order run', () => {
  /** The line of an order, and the one with the sums. */
  const split = (out: string): [string[], string] => {
    const all = out.split('\n');
    return [all.slice(0, -1), all.at(-1) as string];
  };

  it('with nothing to do: one line, code 0', async () => {
    chainOf();
    expect(await runNow()).toEqual({ out: `2027-01-15 08:00:00 UTC  ${ACCOUNT} on base, no open orders`, err: '', code: 0 });
  });

  it('trades what is due, and then says when it is due again', async () => {
    const { sent } = chainOf();
    const id = await created(...WEEKLY);
    const first = await runNow();
    expect([first.err, first.code]).toEqual(['', 0]);
    expect(split(first.out)).toEqual([
      [`${id}  100 USDC for WETH every week: traded, gave 100 USDC, received 0.0499 WETH, tx ${sent[0]!.hash}`],
      `2027-01-15 08:00:00 UTC  ${ACCOUNT} on base, 1 open order: 1 traded`,
    ]);
    now += HOUR;
    const second = await runNow();
    expect(second.out).toContain(`${id}  100 USDC for WETH every week: not due until 2027-01-22 08:00:00 UTC`);
    expect(second.out).toContain('1 open order: 1 not due');
    expect(second.code).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it('one waiting, one refused, one not due: a line for each, the sums, and code 0', async () => {
    const { sent, state } = chainOf();
    const limit = await created(...LIMIT);
    const weekly = await created(...WEEKLY);
    await created(...WEEKLY, '--first', '2027-01-20');
    state.trade = () => { throw moduleError('TradingHalted'); };
    const { out, err, code } = await runNow();
    const [each, sums] = split(out);
    expect(each).toHaveLength(3);
    expect(each[0]).toContain(`${limit}  100 USDC for at least 0.05 WETH: waiting, would bring 0.0499 WETH now and wants 0.05 WETH`);
    expect(each[1]).toMatch(new RegExp(`^${weekly} .*: refused, nothing was traded\\. .*halted`));
    expect(sums).toContain('3 open orders: 1 refused, 1 waiting, 1 not due');
    expect([err, code, sent]).toEqual(['', 0, []]);
  });

  it('an unclear trade: names the transaction, code 0, never the signed bytes, and the next run settles it', async () => {
    const { sent, state } = chainOf({ send: 'lost' });
    state.down.add('eth_getTransactionReceipt').add('eth_getTransactionByHash');
    const id = await created(...WEEKLY);
    const { out, code } = await runNow();
    expect(out).toMatch(new RegExp(`^${id} .*: unclear\\. .*${sent[0]!.hash}`));
    expect(out).toContain('1 open order: 1 unclear');
    expect(split(out)[0]).toHaveLength(1);
    expect(code).toBe(0);
    const shown = [out, (await list()).out, (await list('--all')).out];
    expect(shown[1]).toContain(`what became of it: transaction ${sent[0]!.hash}`);
    const signed = signedBytes();
    for (const text of shown) {
      expect(text).not.toContain(signed.slice(2, 80));
      expect(text).not.toMatch(/0x[0-9a-f]{65,}/i);
    }
    state.down.clear();
    const next = await runNow();
    const [each, sums] = split(next.out);
    expect(each).toHaveLength(1);
    expect(each[0]).toContain(`settled, an earlier trade was made, gave 100 USDC, received 0.0499 WETH, tx ${sent[0]!.hash}. | not due until 2027-01-22`);
    expect(sums).toContain('1 open order: 1 settled, 1 not due');
    expect(sent).toHaveLength(1);
  });

  it('says when it sent a lost transaction again, and shows nothing of the signed bytes', async () => {
    const { sent, state } = chainOf({ send: 'vanished' });
    await created(...WEEKLY);
    await runNow();
    now += 300;
    state.now = now;
    state.send = 'ok';
    const { out, code } = await runNow();
    expect(out).toMatch(/settled, an earlier trade was made.* This run sent the same one again/);
    expect(out).not.toMatch(/0x[0-9a-f]{65,}/i);
    expect(code).toBe(0);
    expect(new Set(sent.map((tx) => tx.hash)).size).toBe(1);
  });

  it('says that it sent a lost transaction again also when that did not help', async () => {
    const { sent, state } = chainOf({ send: 'vanished' });
    await created(...WEEKLY);
    await runNow();
    now += 300;
    state.now = now;
    const { out, code } = await runNow();
    expect(sent).toHaveLength(2);
    expect(out).toMatch(/unclear\. .* This run sent the same one again/);
    expect(out).not.toContain(signedBytes().slice(2, 80));
    expect(code).toBe(0);
  });

  it('pauses after three failed trades, and ends an order that is over', async () => {
    const { state } = chainOf({ receipt: 'reverted' });
    const id = await created(...WEEKLY, '--until', '2027-01-16');
    // Each failure counts once its block is a minute old, so the next run settles it and then tries again
    for (let failed = 0; failed < 3; failed += 1) {
      expect((await runNow()).out).toContain('unclear');
      now += 120;
      state.now = now;
    }
    expect((await runNow()).out).toContain(`| paused after 3 failed trades in a row. Cancel it and create a new one: azeth order cancel ${id}`);
    expect((await list()).out).toContain('paused after 3');
    now += 2 * DAY;
    state.now = now;
    expect((await runNow()).out).toContain('ended, its time is over after 0 trades');
    expect((await list()).out).toContain('No open orders.');
  });

  it('leaves no progress display in a log file', async () => {
    chainOf();
    const before = process.stderr.isTTY;
    process.stderr.isTTY = false;
    try {
      await runNow();
    } finally {
      process.stderr.isTTY = before;
    }
    expect(written).toEqual([]);
  });

  it('ends with code 1 when the orders cannot be read, names the folder and not the content', async () => {
    chainOf();
    await created(...WEEKLY);
    const [file] = readdirSync(dir).filter((name) => name.endsWith('.json'));
    writeFileSync(join(dir, file as string), `0x${'c3'.repeat(32)}`);
    const { out, err, code } = await runNow();
    expect(err).toContain('damaged');
    expect(err).toContain(dir);
    expect(err).not.toContain('c3c3');
    expect([out, code]).toEqual(['', 1]);
  });

  it('ends with code 1 when the account cannot be opened', async () => {
    chainOf();
    vi.stubEnv('AZETH_PRIVATE_KEY', '');
    expect(await runNow()).toMatchObject({ out: '', err: expect.stringContaining('Private key required'), code: 1 });
    vi.stubEnv('AZETH_PRIVATE_KEY', AGENT_KEY);
    expect(await order('run', '--account', '0x12', '--module', MODULE)).toMatchObject({ err: expect.stringContaining('--account'), code: 1 });
  });
});

describe('the folder of the orders', () => {
  it('is the one in AZETH_ORDER_DIR, otherwise ~/.azeth/orders', async () => {
    chainOf();
    await created(...WEEKLY);
    expect(readdirSync(dir)).toHaveLength(1);
    const { orderStoreDir } = await import('../../src/utils/config.js');
    expect(orderStoreDir()).toBe(dir);
    vi.stubEnv('AZETH_ORDER_DIR', ' ');
    expect(orderStoreDir()).toBe(join(homedir(), '.azeth', 'orders'));
  });
});

it('is part of the program, with four subcommands, and the help of run says what it is not', async () => {
  const { createProgram } = await import('../../src/program.js');
  const command = createProgram().commands.find((c) => c.name() === 'order')!;
  expect(command.commands.map((c) => c.name())).toEqual(['create', 'list', 'cancel', 'run']);
  const help = command.commands.at(-1)!.helpInformation().replace(/\s+/g, ' ');
  expect(help).toContain('call that regularly');
  expect(help).toContain('no stop-loss');
});
