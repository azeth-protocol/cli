import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';

const kit = { createAccount: vi.fn(), fetch402: vi.fn(), destroy: vi.fn() };
vi.mock('@azeth/sdk', () => ({ AzethKit: { create: vi.fn(async () => kit) } }));
vi.mock('ora', () => ({ default: vi.fn().mockReturnValue({ start: vi.fn().mockReturnThis(), stop: vi.fn(), text: '' }) }));
const EXISTING = '0x' + '34'.repeat(32);

describe('quickstart never overwrites ~/.azeth/key (C1)', () => {
  let spies: Array<ReturnType<typeof vi.spyOn>> = [];
  let keyFile = '';
  const out = () => spies.slice(0, 2).flatMap((s) => s.mock.calls.map((c) => String(c[0]))).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  const owner = () => kit.createAccount.mock.calls.at(-1)![0].owner;
  const run = async () => new Command().option('--chain <chain>', 'Chain', 'baseSepolia')
    .addCommand((await import('../../src/commands/quickstart.js')).quickstartCommand).parseAsync(['quickstart'], { from: 'user' });
  const writeKey = (v: string) => { mkdirSync(join(process.env['HOME']!, '.azeth'), { mode: 0o700 }); writeFileSync(keyFile, v, { mode: 0o600 }); };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    // A fresh temporary HOME per test (homedir() reads HOME): the real ~/.azeth is never touched.
    process.env['HOME'] = mkdtempSync(join(tmpdir(), 'azeth-qs-key-'));
    keyFile = join(process.env['HOME'], '.azeth', 'key');
    spies = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(process, 'exit').mockImplementation((() => {}) as never), vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))];
    for (const k of ['AZETH_PRIVATE_KEY', 'AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
    kit.createAccount.mockResolvedValue({ account: '0x' + '33'.repeat(20), tokenId: 5n, txHash: '0xTX' });
    kit.fetch402.mockRejectedValue(new Error('offline'));
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));

  it('uses an existing key file, leaves it unchanged and says so', async () => {
    writeKey(EXISTING);
    await run();
    expect(owner()).toBe(privateKeyToAccount(EXISTING as `0x${string}`).address);
    expect(readFileSync(keyFile, 'utf-8')).toBe(EXISTING);
    expect(out()).toMatch(/Key Source:\s+~\/\.azeth\/key \(existing\)/);
  });

  it('a second run reuses the key the first run generated (owner-only file)', async () => {
    await run();
    const first = readFileSync(keyFile, 'utf-8');
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(out()).toMatch(/Key Source:\s+generated, saved to ~\/\.azeth\/key/);
    await run();
    expect(readFileSync(keyFile, 'utf-8')).toBe(first);
    expect(kit.createAccount.mock.calls[0]![0].owner).toBe(kit.createAccount.mock.calls[1]![0].owner);
  });

  it('refuses to overwrite an invalid key file, and rejects an invalid AZETH_PRIVATE_KEY', async () => {
    writeKey('garbage');
    await run();
    expect(out()).toContain('refusing to overwrite');
    expect(readFileSync(keyFile, 'utf-8')).toBe('garbage');
    process.env['AZETH_PRIVATE_KEY'] = '0x1234';
    await run();
    expect(out()).toContain('AZETH_PRIVATE_KEY is set but is not a valid key');
    expect(kit.createAccount).not.toHaveBeenCalled();
  });
});
