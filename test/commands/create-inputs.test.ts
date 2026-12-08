import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDefaultTokenWhitelist } from '@azeth/common';

const OWNER = '0xABCDEF1234567890ABCDEF1234567890ABCDEF12';
const kit = { address: OWNER, createAccount: vi.fn(), fetch402: vi.fn(), destroy: vi.fn() };
vi.mock('@azeth/sdk', () => ({ AzethKit: { create: vi.fn(async () => kit) } }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('ora', () => ({ default: vi.fn().mockReturnValue({ start: vi.fn().mockReturnThis(), stop: vi.fn(), text: '' }) }));
const WAD = 10n ** 18n;
const KEY_FILE = join(homedir(), '.azeth', 'key');

describe('CLI account creation inputs (init + quickstart)', () => {
  let spies: Array<ReturnType<typeof vi.spyOn>> = [];
  const errors = () => spies[1]!.mock.calls.map((c) => String(c[0])).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  const sent = () => kit.createAccount.mock.calls[0]![0].guardrails;
  async function run(args: string[], chain = 'baseSepolia') {
    const [i, q] = await Promise.all([import('../../src/commands/init.js'), import('../../src/commands/quickstart.js')]);
    const program = new Command().option('--chain <chain>', 'Chain', chain).option('--rpc-url <url>').option('--server-url <url>');
    await program.addCommand(i.initCommand).addCommand(q.quickstartCommand).parseAsync(args, { from: 'user' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    spies = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(process, 'exit').mockImplementation((() => {}) as never), vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))];
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '12'.repeat(32);
    for (const k of ['AZETH_CHAIN', 'AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
    kit.createAccount.mockResolvedValue({ account: '0x' + '33'.repeat(20), tokenId: 5n, txHash: '0xTX' });
    kit.fetch402.mockRejectedValue(new Error('offline'));
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    for (const k of ['AZETH_PRIVATE_KEY', 'AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
  });

  it('init applies sub-dollar and fractional caps exactly, guardian tier 5x', async () => {
    await run(['init', '--name', 'A', '--description', 'd', '--max-tx', '0.05', '--daily-limit', '1.5']);
    expect(sent()).toMatchObject({ maxTxAmountUSD: 5n * 10n ** 16n, dailySpendLimitUSD: 15n * 10n ** 17n,
      guardianMaxTxAmountUSD: 25n * 10n ** 16n, guardianDailySpendLimitUSD: 75n * 10n ** 17n });
  });

  it.each(['abc', '1.5abc', '0', '0.0000001'])('init rejects --max-tx %s before creating anything', async (v) => {
    await run(['init', '--name', 'A', '--description', 'd', '--max-tx', v]);
    expect(errors()).toMatch(/max-?tx/i);
    expect(kit.createAccount).not.toHaveBeenCalled();
  });

  it.each([['init', '--name', 'A', '--description', 'd'], ['quickstart']])('%s gives every testnet the testnet default caps and the chain token whitelist', async (...args) => {
    await run(args, 'arcTestnet');
    expect(sent()).toMatchObject({ maxTxAmountUSD: 100n * WAD, dailySpendLimitUSD: 1000n * WAD, guardianDailySpendLimitUSD: 5000n * WAD });
    // Arc: native + USDC only; WETH is unpriced there and must not be whitelisted.
    expect(kit.createAccount.mock.calls[0]![0].tokens).toEqual(getDefaultTokenWhitelist('arcTestnet'));
  });

  it.each([['AZETH_EMERGENCY_ADDRESS', '0x1234'], ['AZETH_GUARDIAN_KEY', '0xnot-a-key']])('init and quickstart fail on an invalid %s instead of falling back to the owner', async (k, v) => {
    process.env[k] = v;
    await run(['init', '--name', 'A', '--description', 'd']);
    await run(['quickstart']);
    expect(errors().match(new RegExp(k, 'g'))?.length).toBe(2);
    expect(kit.createAccount).not.toHaveBeenCalled();
  });

  it('quickstart validates flags before saving a generated key to ~/.azeth/key', async () => {
    expect(homedir().startsWith(tmpdir()) || homedir().includes('azeth-cli-test-home-')).toBe(true); // never the real ~/.azeth
    delete process.env['AZETH_PRIVATE_KEY'];
    await run(['quickstart', '--guardian', '0xBAD']);
    expect(errors()).toContain('Invalid guardian address');
    expect(existsSync(KEY_FILE)).toBe(false);
    await run(['quickstart', '--guardian', '0x' + '11'.repeat(20)]);
    expect(existsSync(KEY_FILE)).toBe(true);
  });
});
