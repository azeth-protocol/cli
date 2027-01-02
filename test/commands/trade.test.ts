import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, parseAbi, zeroAddress } from 'viem';
import { ACCOUNT_ITSELF } from '@azeth/common';
import { TRADING_GUARANTEE } from '@azeth/sdk';
import {
  ACCOUNT, AGENT, AGENT_KEY, CBBTC, HALTER, HELPER, MODULE, NOW, ROUTER, Revert, USDC, WETH, moduleError, pool, setupTradeChain,
} from '../../../sdk/test/fixtures/trade-chain.js';

// The commands run against the real SDK. Only the network behind it is replaced.
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));

const WAD = 10n ** 18n;
const ACCOUNT_AND_MODULE = ['--account', ACCOUNT, '--module', MODULE];
const PAIR = ['--token-in', 'USDC', '--token-out', 'weth', '--amount', '100'];
const LIMITS = ['--account-type', 'kernel', '--tokens', 'USDC,WETH', '--days', '30', '--band-bps', '100', '--volume', '1000', '--max-loss', '50'];

let lines: string[];
let errors: string[];
let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  lines = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown = '') => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errors.push(String(line)); });
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.stubEnv('AZETH_PRIVATE_KEY', ` ${AGENT_KEY}\n`);
  vi.stubEnv('AZETH_CHAIN', '');
  vi.stubEnv('AZETH_TRADE_MODULE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plain = (text: string[]): string => text.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

/** Run `azeth <globals> trade <args>`; returns what was printed. */
async function trade(args: string[], globals = ['--chain', 'base']): Promise<{ out: string; err: string }> {
  vi.resetModules(); // commander keeps the options of an earlier run
  const { tradeCommand } = await import('../../src/commands/trade.js');
  const program = new Command()
    .option('--chain <chain>', 'Chain')
    .option('--rpc-url <url>', 'RPC URL')
    .option('--server-url <url>', 'Server URL');
  program.addCommand(tradeCommand);
  await program.parseAsync([...globals, 'trade', ...args], { from: 'user' });
  return { out: plain(lines), err: plain(errors) };
}

function fileWith(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'azeth-cli-trade-')), 'calls.json');
  writeFileSync(file, content);
  return file;
}

describe('azeth trade status', () => {
  it('shows limits, prices, the next helper and what a stolen key can cost', async () => {
    setupTradeChain({ lossUSD: 10n * WAD, volumeUsedUSD: 200n * WAD });
    const { out, err } = await trade(['status', ...ACCOUNT_AND_MODULE]);
    expect(err).toBe('');
    for (const part of [
      ACCOUNT, `${MODULE} (version 1.0.0); internally reviewed, no external audit`, `${AGENT} (this key)`, 'Trading possible:  yes',
      '$200 of $1000 used, $800 left', '$10 of $50 used, $40 left', '$2000,', HELPER, HALTER,
      '$74.70 within one day', '$2628 in total', '6.47 %', 'In a crash a feed can be off by more', '$40000 of trades', 'before a reset, look at what used it up',
    ]) expect(out).toContain(part);
  });

  it('lists every condition of the figures, one per line', async () => {
    setupTradeChain();
    const { out } = await trade(['status', ...ACCOUNT_AND_MODULE]);
    for (const condition of [
      'the key has no other right on the account, its gas included', 'the price feeds are late at most, not wrong; what the two feeds of a trade are off at that moment comes on top', 'the allowed tokens are honest',
      'none of them secures a loan of the account', "the account's own keys and other modules are trusted", 'the account can change everything at once, as long as it has gas for it',
    ]) expect(out).toMatch(new RegExp(`^ +- ${condition}`, 'm'));
  });

  it('says after the last condition what no limit covers, as the README does', async () => {
    setupTradeChain();
    const { text, conditions, scope } = TRADING_GUARANTEE;
    expect(scope).toBe("All limits hold per account and per chain, and what the agent bought is at the market's risk: no limit counts a later fall of its price.");
    expect(conditions).toContain('nothing else judges the account by its own balance, such as an open order anybody may fill or a router that checks its minimum there');
    const printed = (await trade(['status', ...ACCOUNT_AND_MODULE])).out.split('\n').map((line) => line.trim());
    const first = printed.indexOf(`- ${conditions[0]}`);
    expect(printed.slice(first, first + conditions.length + 1)).toEqual([...conditions.map((condition) => `- ${condition}`), scope]);
    expect(readFileSync(new URL('../../README.md', import.meta.url), 'utf-8')).toContain(`"${text}" Conditions: ${conditions.join('; ')}. ${scope}`);
  });

  it('warns about a token that is not on the list', async () => {
    const { state } = setupTradeChain();
    state.tokens = [...state.tokens, { token: '0x000000000000000000000000000000000000dEaD', feed: USDC.feed, maxAge: 90_000, minPriceUSD: 1n, maxPriceUSD: 2n * WAD }];
    expect((await trade(['status', ...ACCOUNT_AND_MODULE])).out).toContain('the limits assume an honest token');
    expect(plain(lines)).toMatch(/Assumed: .*not on the list; 4 % was taken/);
  });

  it('says when there is no trade module at the address', async () => {
    setupTradeChain({ version: undefined });
    expect((await trade(['status', ...ACCOUNT_AND_MODULE])).err).toContain(`no trade module at ${MODULE} on base`);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('says what stops trades', async () => {
    const { state } = setupTradeChain({ halted: true });
    state.prices[WETH.feed] = { answer: 2000n * 10n ** 8n, updatedAt: NOW - 4000 };
    const { out } = await trade(['status', ...ACCOUNT_AND_MODULE]);
    expect(out).toContain('Trading possible:  NO');
    expect(out).toContain('halted');
    expect(out).toMatch(/WETH:.*does not count/);
  });

  it('shows an account without settings, and names the command that prepares the installation', async () => {
    const { state } = setupTradeChain({ tokens: [] });
    Object.assign(state.settings, { agent: zeroAddress, expiry: 0, bandBps: 0, volumeLimitUSD: 0n, lossLimitUSD: 0n });
    const { out, err } = await trade(['status', ...ACCOUNT_AND_MODULE]);
    expect(err).toBe('');
    expect(out).toContain('azeth trade prepare');
    expect(out).not.toContain('$0');
  });

  it('takes the module and the chain from the environment, and a flag before both', async () => {
    const { calls } = setupTradeChain();
    vi.stubEnv('AZETH_TRADE_MODULE', MODULE);
    vi.stubEnv('AZETH_CHAIN', 'base');
    expect((await trade(['status', '--account', ACCOUNT], [])).out).toContain('Chain:  base\n');
    expect(calls.length).toBeGreaterThan(0);
    vi.stubEnv('AZETH_TRADE_MODULE', '');
    expect((await trade(['status', '--account', ACCOUNT], ['--chain', 'arcMainnet'])).err).toContain('not deployed on arcMainnet');
  });

  it('refuses without a module, naming the flag and the variable, and asks nothing', async () => {
    const { methods } = setupTradeChain();
    const { err } = await trade(['status', '--account', ACCOUNT]);
    expect(err).toContain('not deployed on base');
    expect(err).toContain('--module');
    expect(err).toContain('AZETH_TRADE_MODULE');
    expect(exit).toHaveBeenCalledWith(1);
    expect(methods).toEqual([]);
  });

  it('refuses a missing key and a mistyped address', async () => {
    setupTradeChain();
    expect((await trade(['status', '--account', `${ACCOUNT.slice(0, -1)}7`, '--module', MODULE])).err).toContain('--account');
    vi.stubEnv('AZETH_PRIVATE_KEY', '');
    expect((await trade(['status', ...ACCOUNT_AND_MODULE])).err).toContain('Private key required');
  });
});

describe('azeth trade quote', () => {
  it('shows the expected output, the minimum and the route, and sends nothing', async () => {
    const { sent } = setupTradeChain();
    const { out, err } = await trade(['quote', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(err).toBe('');
    for (const part of ['100 USDC', '0.0499 WETH', 'uniswap-v3, USDC to WETH (pool fee 0.05 %)', '0.2 % below', 'Would be accepted:  yes']) expect(out).toContain(part);
    expect(sent).toEqual([]);
  });

  it('names the token between two pools', async () => {
    setupTradeChain({ pools: [pool('v3', USDC.address, WETH.address, 500, 10n), pool('v3', WETH.address, CBBTC.address, 3000, 10n)] });
    const { out } = await trade(['quote', ...ACCOUNT_AND_MODULE, '--token-in', 'usdc', '--token-out', CBBTC.address, '--amount', '100']);
    expect(out).toContain('USDC to WETH (pool fee 0.05 %), then WETH to cbBTC (pool fee 0.3 %)');
  });

  it('shows why the limits would refuse a trade', async () => {
    setupTradeChain({ volumeUsedUSD: 950n * WAD });
    const { out } = await trade(['quote', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(out).toContain('Would be accepted:  NO');
    expect(out).toContain('$1050');
  });

  it('never calls a trade accepted that this key cannot make', async () => {
    setupTradeChain();
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'b2'.repeat(32)}`);
    const { out, err } = await trade(['quote', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(err).toBe('');
    expect(out).toContain('Would be accepted:  NO');
    expect(out.match(/is not the agent of the account/g)).toHaveLength(1);
  });

  it.each([
    ['1,000', 'positive number'], ['0', 'positive number'], ['-1', 'positive number'], ['1e3', 'positive number'], ['0x10', 'positive number'],
    ['0.0000001', '6 decimal places'],
  ])('refuses the amount %s', async (amount, reason) => {
    setupTradeChain();
    const { err } = await trade(['quote', ...ACCOUNT_AND_MODULE, '--token-in', 'USDC', '--token-out', 'WETH', `--amount=${amount}`]);
    expect(err).toContain(reason);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('refuses a token the account does not allow and lists those it does', async () => {
    setupTradeChain();
    const { err } = await trade(['quote', ...ACCOUNT_AND_MODULE, '--token-in', 'EURC', '--token-out', 'WETH', '--amount', '1']);
    expect(err).toContain('"EURC"');
    expect(err).toContain(USDC.address);
    expect(err).toContain(CBBTC.address);
  });

  it('refuses a symbol that two allowed tokens carry', async () => {
    // Two contracts that both call themselves TOKEN
    const { state } = setupTradeChain();
    for (const token of ['0x000000000000000000000000000000000000dEaD', '0x000000000000000000000000000000000000bEEF'] as const) {
      state.tokens = [...state.tokens, { token, feed: USDC.feed, maxAge: 90_000, minPriceUSD: 1n, maxPriceUSD: 2n * WAD }];
    }
    const { err } = await trade(['quote', ...ACCOUNT_AND_MODULE, '--token-in', 'TOKEN', '--token-out', 'WETH', '--amount', '1']);
    expect(err).toContain('more than one');
    expect(err).toContain('0x000000000000000000000000000000000000bEEF');
  });
});

describe('azeth trade run', () => {
  it('makes one trade and shows what it did', async () => {
    const { sent } = setupTradeChain({ trade: () => 499n * 10n ** 14n });
    const { out, err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(err).toBe('');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: AGENT, to: MODULE.toLowerCase(), functionName: 'trade' });
    expect(sent[0]!.args.slice(0, 4)).toEqual([ACCOUNT, USDC.address, 100_000_000n, WETH.address]);
    for (const part of [sent[0]!.hash, '100 USDC', '0.0499 WETH', '$1 for', '$2 in total']) expect(out).toContain(part);
  });

  it('uses the slippage and the minimum as given', async () => {
    const { sent } = setupTradeChain();
    await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--min-out', '0.0498']);
    await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--slippage-bps', '10']);
    // 0.0499 less 0.1 %
    expect(sent.map((tx) => tx.args[4])).toEqual([498n * 10n ** 14n, 498_501n * 10n ** 11n]);
  });

  it('does not send a trade the limits refuse, and says why', async () => {
    const { sent } = setupTradeChain({ pools: [pool('v3', USDC.address, WETH.address, 500, 300n)] });
    const { err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(err).toContain('band');
    expect(sent).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('does not send a trade the module refuses in the simulation', async () => {
    const { sent } = setupTradeChain({ trade: () => { throw moduleError('TradingHalted'); } });
    expect((await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR])).err).toContain('halted');
    expect(sent).toEqual([]);
  });

  it('sends once and names the transaction when its fate is unknown', async () => {
    const { sent } = setupTradeChain({ send: 'vanished' });
    const { err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(sent).toHaveLength(1);
    expect(err).toContain(sent[0]!.hash);
    expect(err).toContain('Look it up');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('says that the trade was not made when another transaction of the key took its place, and names both', async () => {
    const { sent } = setupTradeChain();
    const other = `0x${'99'.repeat(32)}`;
    const next = fetch;
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      const text = await (await next(url, init)).text();
      return new Response(init.body.includes('eth_getTransactionReceipt') ? text.replaceAll(sent[0]!.hash, other) : text);
    });
    const { out, err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR]);
    expect(err).toBe(`Error: Another transaction of this key took the place of this one: ${other} was included, and ${sent[0]!.hash} can never be. This trade was not made.`);
    expect(out).toBe('');
    expect(sent).toHaveLength(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('passes calls from a file on as they are', async () => {
    const { sent } = setupTradeChain();
    const calls = fileWith(JSON.stringify([{ to: ROUTER, data: '0x1234', value: '0' }]));
    const { err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--calls', calls, '--min-out', '0.04']);
    expect(err).toBe('');
    expect(sent[0]!.args.slice(4)).toEqual([4n * 10n ** 16n, [{ to: ROUTER, data: '0x1234' }]]);
  });

  it('refuses hostile or wrong files before anything is asked, and never repeats their content', async () => {
    const { methods } = setupTradeChain();
    const cases: [string, RegExp][] = [
      [`0x${'c3'.repeat(32)}`, /not valid JSON/], ['{"to":"0x"}', /list/], ['[]', /list/], ['[null]', /call 1/],
      [JSON.stringify([{ to: ROUTER }]), /call 1/],
      [JSON.stringify([{ to: ROUTER, data: '0x' }, { to: ROUTER, data: '0x', value: '1' }]), /call 2.*native currency/s],
    ];
    for (const [content, reason] of cases) {
      errors = [];
      const { err } = await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--calls', fileWith(content), '--min-out', '0.04']);
      expect(err).toMatch(reason);
      expect(err).not.toContain('c3c3');
    }
    errors = [];
    expect((await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--calls', '/does/not/exist', '--min-out', '1'])).err).toContain('--calls');
    expect(methods).toEqual([]);
  });

  it('refuses calls without a minimum, and a minimum together with a slippage', async () => {
    const { methods } = setupTradeChain();
    const calls = fileWith(JSON.stringify([{ to: ROUTER, data: '0x1234' }]));
    expect((await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--calls', calls])).err).toContain('--min-out');
    errors = [];
    expect((await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR, '--min-out', '1', '--slippage-bps', '5'])).err).toContain('--slippage-bps');
    expect(methods).toEqual([]);
  });
});

describe('azeth trade halt', () => {
  it('halts while everything else fails, and says who can resume', async () => {
    const { sent } = setupTradeChain({ down: new Set(['version', 'getSettings', 'getTokens', 'getState', 'latestRoundData']) });
    const { out, err } = await trade(['halt', ...ACCOUNT_AND_MODULE]);
    expect(err).toBe('');
    expect(sent).toMatchObject([{ functionName: 'halt', args: [ACCOUNT] }]);
    expect(out).toContain(sent[0]!.hash);
    expect(out).toContain('Only the account itself');
  });

  it('says when the trades were halted before', async () => {
    setupTradeChain({ halted: true });
    expect((await trade(['halt', ...ACCOUNT_AND_MODULE])).out).toContain('already halted');
  });

  it('names the transaction when the module does not confirm the halt, and never calls it halted', async () => {
    // Some other contract at the address: it takes the call and answers nothing
    const { sent } = setupTradeChain({ version: undefined });
    const { out, err } = await trade(['halt', ...ACCOUNT_AND_MODULE]);
    expect(sent).toHaveLength(1);
    expect(err).toContain('does not confirm');
    expect(err).toContain('Assume that the agent can still trade');
    expect(err).toContain(sent[0]!.hash);
    expect(out).not.toMatch(/halted|stopped/i);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('sends nothing when there is no contract at the address', async () => {
    const { sent } = setupTradeChain({ version: undefined, moduleCode: '0x' });
    const { out, err } = await trade(['halt', ...ACCOUNT_AND_MODULE]);
    expect(err).toContain(`no contract at ${MODULE}`);
    expect(out).toBe('');
    expect(sent).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('is not sent for a key that may not halt', async () => {
    const { sent } = setupTradeChain({ halt: () => { throw moduleError('NotHalter'); } });
    expect((await trade(['halt', ...ACCOUNT_AND_MODULE])).err).not.toBe('');
    expect(sent).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('azeth trade prepare', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  });

  it('prints the call for the wallet of the account, the worst case and the warnings, and sends nothing', async () => {
    const { sent } = setupTradeChain();
    const { out, err } = await trade(['prepare', ...ACCOUNT_AND_MODULE, ...LIMITS]);
    expect(err).toBe('');
    expect(sent).toEqual([]);
    for (const part of [
      `To:  ${ACCOUNT}`, 'Value:  0', 'the agent cannot', '$41.70', '$1635 in total', '32.7 times the loss limit', 'Someone who steals the agent key', 'No halter',
      'secures a loan of the account', 'the allowed tokens are honest', 'Noise of the price feeds', '$50000 of trades', 'no external audit',
    ]) expect(out).toContain(part);
    const data = /Data: {2}(0x[0-9a-f]+)$/m.exec(out)?.[1] as `0x${string}`;
    const { functionName, args } = decodeFunctionData({ abi: parseAbi(['function installModule(uint256, address, bytes)']), data });
    expect([functionName, args[0], args[1]]).toEqual(['installModule', 2n, MODULE]);
    expect(args[2].toLowerCase()).toContain(AGENT.slice(2).toLowerCase());
  });

  it('takes another agent, a halter, and a token with its own feed', async () => {
    setupTradeChain();
    const other = '0x000000000000000000000000000000000000dEaD';
    const { out, err } = await trade([
      'prepare', ...ACCOUNT_AND_MODULE, ...LIMITS, '--tokens', `USDC,${other}:${WETH.feed}:3600:200:20000`,
      '--agent', other, '--halter', HALTER, '--min-loss-bps', '20', '--protected-value', '10',
    ]);
    expect(err).toBe('');
    expect(out).toContain(`agent (${other})`);
    expect(out).toContain(`${HALTER} may also stop the trades`);
    expect(out).toContain('at least 0.2 %');
    expect(out).toContain('not on the list');
    expect(out).toContain('the limits assume an honest token');
    expect(out).toContain('more than the $10 ');
  });

  it.each([
    [['--days', '365'], '--days'], [['--days', '1.5'], '--days'], [['--volume', '1,000'], '--volume'], [['--max-loss', '0'], '--max-loss'],
    [['--band-bps', '1%'], '--band-bps'], [['--band-bps', '501'], '500'], [['--tokens', 'USDC,WETH:0x12'], '--tokens'],
    [['--tokens', 'USDC,DOGE'], 'USDC'], [['--halter', '0x12'], '--halter'], [['--max-fee-bps', '10'], 'fee'],
  ])('refuses %j', async (args, reason) => {
    const { sent } = setupTradeChain();
    const { out, err } = await trade(['prepare', ...ACCOUNT_AND_MODULE, ...LIMITS, ...args]);
    expect(err).toContain(reason);
    expect(out).not.toContain('Data:');
    expect(sent).toEqual([]);
  });

  it('refuses an account as its own agent, and prints no call', async () => {
    const { sent } = setupTradeChain();
    const refused = async (account: string, agent: string[]): Promise<void> => {
      errors = [];
      const { out, err } = await trade(['prepare', '--account', account, '--module', MODULE, ...LIMITS, ...agent]);
      expect(err).toBe('Error: The agent must be a key of its own. An account that is its own agent can change these limits with the same key, so they protect nothing.');
      expect(out).not.toContain('Data:');
    };
    for (const agent of [ACCOUNT, ACCOUNT.toLowerCase(), ACCOUNT_ITSELF]) await refused(ACCOUNT, ['--agent', agent]);
    // Without --agent it is the key of this command, here also the key of the account (EIP-7702)
    await refused(AGENT, []);
    expect(sent).toEqual([]);
    expect(exit).toHaveBeenCalledTimes(4);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('warns when the highest fee leaves little of the band, and says what to name as halter', async () => {
    setupTradeChain();
    const { out } = await trade(['prepare', ...ACCOUNT_AND_MODULE, ...LIMITS, '--fee-schedule', HALTER, '--max-fee-bps', '71']);
    expect(out).toContain('With the highest fee this account accepts, only 0.29 % of the band is left for the trade itself.');
    expect(out).toContain('Name a halter: a key or contract with gas of its own.');
  });

  it('names every flag of an installation that is missing', async () => {
    const { methods } = setupTradeChain();
    const { out, err } = await trade(['prepare', ...ACCOUNT_AND_MODULE, '--account-type', 'kernel', '--days', '30', '--band-bps', '100']);
    for (const flag of ['--tokens', '--volume', '--max-loss']) expect(err).toContain(flag);
    expect(err).not.toContain('--days');
    expect(out).not.toContain('Data:');
    expect(methods).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('refuses what the module refuses', async () => {
    setupTradeChain({ configure: () => { throw moduleError('InvalidToken', [WETH.address]); } });
    const { out, err } = await trade(['prepare', ...ACCOUNT_AND_MODULE, ...LIMITS]);
    expect(err).not.toBe('');
    expect(out).not.toContain('Data:');
  });
});

describe('azeth trade prepare --remove', () => {
  const REMOVE = ['prepare', ...ACCOUNT_AND_MODULE, '--remove', '--account-type'];

  it('prints both calls in order for the wallet of the account, says why there are two, and sends nothing', async () => {
    const { sent } = setupTradeChain({ installed: true, executors: [HALTER, MODULE] });
    const { out, err } = await trade([...REMOVE, 'nexus']);
    expect(err).toBe('');
    expect(sent).toEqual([]);
    expect([...out.matchAll(/^ +To: {2}(0x\w+)$/gm)].map((m) => m[1])).toEqual([MODULE, ACCOUNT]);
    expect([...out.matchAll(/^ +Value: {2}(.*)$/gm)].map((m) => m[1])).toEqual(['0', '0']);
    const abi = parseAbi(['function onUninstall(bytes)', 'function uninstallModule(uint256, address, bytes)']);
    const calls = [...out.matchAll(/^ +Data: {2}(0x[0-9a-f]+)$/gm)].map((m) => decodeFunctionData({ abi, data: m[1] as `0x${string}` }));
    expect(calls[0]).toEqual({ functionName: 'onUninstall', args: ['0x'] });
    expect(calls[1]).toMatchObject({ functionName: 'uninstallModule', args: [2n, MODULE, expect.stringContaining(HALTER.slice(2).toLowerCase())] });
    expect(out.indexOf('Call 1 of 2')).toBeLessThan(out.indexOf('Call 2 of 2'));
    for (const part of ['in this order', 'EIP-7702', 'the agent cannot', 'Nothing was sent']) expect(out).toContain(part);
    expect(out).not.toContain('Warnings');
  });

  it('needs no flag of an installation and no settings, prices or version', async () => {
    setupTradeChain({ installed: true, down: new Set(['getSettings', 'getTokens', 'version', 'latestRoundData']) });
    const { out, err } = await trade([...REMOVE, 'kernel']);
    expect(err).toBe('');
    expect(out).toContain('Call 2 of 2');
  });

  it('shows the warnings of the SDK', async () => {
    const { state } = setupTradeChain({ installed: true, uninstall: () => { throw new Revert('0x'); } });
    expect((await trade([...REMOVE, 'kernel'])).out).toContain('refused the second call in a test');
    state.installed = false;
    expect((await trade([...REMOVE, 'kernel'])).out).toContain('not installed on this account');
  });

  it('refuses flags of an installation, and asks nothing', async () => {
    const { methods } = setupTradeChain();
    const { out, err } = await trade([...REMOVE, 'kernel', '--tokens', 'USDC,WETH', '--agent', HALTER]);
    expect(err).toContain('--tokens, --agent');
    expect(out).not.toContain('Data:');
    expect(methods).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('prints no call when there is no contract at the address of the module', async () => {
    setupTradeChain({ version: undefined, moduleCode: '0x' });
    const { out, err } = await trade([...REMOVE, 'kernel']);
    expect(err).toContain(`no contract at ${MODULE}`);
    expect(out).not.toContain('Data:');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('azeth trade for an Azeth account', () => {
  const FACTORY = '0x00000000000000000000000000000000000fac70';
  const other = '0x00000000000000000000000000000000000f0000';

  /** Name contracts for base, and let the factory answer. */
  function azethChain(answer: 'yes' | 'no' | 'down', overrides: Parameters<typeof setupTradeChain>[0] = {}) {
    const chain = setupTradeChain({ installed: true, ...overrides });
    chain.state.settings = { ...chain.state.settings, agent: ACCOUNT, halter: zeroAddress };
    vi.stubEnv('AZETH_CONTRACTS_FILE', fileWith(JSON.stringify({ base: { factory: FACTORY, limitsModule: other, guardianExecutor: other } })));
    const next = fetch as unknown as (url: unknown, init: { body: string }) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: unknown, init: { body: string }) => {
      const { id, params } = JSON.parse(init.body) as { id: number; params: { to?: string }[] };
      if (params?.[0]?.to?.toLowerCase() !== FACTORY) return next(url, init);
      return answer === 'down' ? new Response('', { status: 501 }) : Response.json({ jsonrpc: '2.0', id, result: `0x${(answer === 'yes' ? '1' : '0').padStart(64, '0')}` });
    });
    return chain;
  }

  it('the account trades itself, and the words fit that', async () => {
    azethChain('yes');
    const { out, err } = await trade(['status', ...ACCOUNT_AND_MODULE]);
    expect(err).toBe('');
    expect(out).toContain('Agent:  the account itself, by operations of its owner key');
    expect(out).toContain('Trading possible:  yes');
    expect((await trade(['quote', ...ACCOUNT_AND_MODULE, ...PAIR])).out).toContain('Would be accepted:  yes');
  });

  it('without the module or for its installation it names the proposal, and prints no call', async () => {
    const { sent } = azethChain('yes', { installed: false });
    expect((await trade(['status', ...ACCOUNT_AND_MODULE])).err).toMatch(/does not have the TradeModule.*azeth propose module trading/s);
    errors = [];
    const { out, err } = await trade(['prepare', ...ACCOUNT_AND_MODULE, ...LIMITS]);
    expect(err).toContain('azeth propose module trading');
    expect(out).not.toContain('Data:');
    expect(sent).toEqual([]);
  });

  it('an account of another kind keeps its agent, and an endpoint that does not say which kind stops everything', async () => {
    azethChain('no');
    expect((await trade(['status', ...ACCOUNT_AND_MODULE])).out).toContain('not this key');
    const { sent } = azethChain('down');
    expect((await trade(['run', ...ACCOUNT_AND_MODULE, ...PAIR])).err).toMatch(/did not say what kind of account/);
    expect(sent).toEqual([]);
  });
});

it('has the five subcommands, and none that loosens a limit', async () => {
  const { tradeCommand } = await import('../../src/commands/trade.js');
  expect(tradeCommand.commands.map((c) => c.name())).toEqual(['status', 'quote', 'run', 'halt', 'prepare']);
});
