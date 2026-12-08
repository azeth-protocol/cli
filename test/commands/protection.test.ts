import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const [OWNER, GUARDIAN, RECOVERY, DEPLOYED] = ['0xABCDEF1234567890ABCDEF1234567890ABCDEF12', '0x' + '11'.repeat(20), '0x' + '22'.repeat(20), '0x' + '33'.repeat(20)];
const kit = { address: OWNER, createAccount: vi.fn(), getAllBalances: vi.fn(), getAccountProtection: vi.fn(), getFeeBudget: vi.fn(), fetch402: vi.fn(), destroy: vi.fn() };
vi.mock('@azeth/sdk', () => ({ AzethKit: { create: vi.fn(async () => kit) } }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('ora', () => ({ default: vi.fn().mockReturnValue({ start: vi.fn().mockReturnThis(), stop: vi.fn(), text: '' }) }));
// Deliberately updated: the warning now also covers a guardian that is the emergency address (A3 label rule)
const WARNING = 'UNPROTECTED: the guardian and/or the emergency address is the owner key itself, or the guardian is also the emergency address.';

describe('F-2: CLI unprotected-account labelling', () => {
  let spies: Array<ReturnType<typeof vi.spyOn>> = [];
  const out = () => spies[0]!.mock.calls.map((c) => String(c[0])).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  const warnedBeforeCreate = () => { // warning logged before createAccount was called
    const i = spies[0]!.mock.calls.findIndex((c) => String(c[0]).includes('UNPROTECTED:'));
    return i !== -1 && spies[0]!.mock.invocationCallOrder[i]! < kit.createAccount.mock.invocationCallOrder[0]!;
  };
  async function run(args: string[]) {
    const [i, q, s] = await Promise.all([import('../../src/commands/init.js'), import('../../src/commands/quickstart.js'), import('../../src/commands/status.js')]);
    const program = new Command().option('--chain <chain>', 'Chain', 'baseSepolia').option('--rpc-url <url>').option('--server-url <url>');
    await program.addCommand(i.initCommand).addCommand(q.quickstartCommand).addCommand(s.statusCommand).parseAsync(args, { from: 'user' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    spies = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(process, 'exit').mockImplementation((() => {}) as never), vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))];
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '12'.repeat(32);
    for (const k of ['AZETH_CHAIN', 'AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
    kit.createAccount.mockResolvedValue({ account: DEPLOYED, tokenId: 5n, txHash: '0xTX' });
    kit.fetch402.mockRejectedValue(new Error('offline'));
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    for (const k of ['AZETH_PRIVATE_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
  });

  it('init warns before creating an account with owner defaults and says how to fix it', async () => {
    await run(['init', '--name', 'A', '--description', 'd']);
    expect(out()).toContain(WARNING);
    expect(out()).toMatch(/--guardian <address>[\s\S]*AZETH_EMERGENCY_ADDRESS/);
    expect(warnedBeforeCreate()).toBe(true);
  });

  it('quickstart warns before creating, and honours --guardian / AZETH_EMERGENCY_ADDRESS', async () => {
    await run(['quickstart']);
    expect(out()).toContain(WARNING);
    expect(warnedBeforeCreate()).toBe(true);

    spies[0]!.mockClear();
    process.env['AZETH_EMERGENCY_ADDRESS'] = RECOVERY;
    await run(['quickstart', '--guardian', GUARDIAN]);
    expect(out()).not.toContain('UNPROTECTED');
    expect(kit.createAccount).toHaveBeenLastCalledWith(expect.objectContaining({ guardrails: expect.objectContaining({ guardian: GUARDIAN, emergencyWithdrawTo: RECOVERY }) }));
  });

  it('status shows UNPROTECTED with reasons for an unprotected smart account', async () => {
    const row = (account: string, label: string) => ({ account, label, balances: [], totalUSD: 0n, totalUSDFormatted: '$0.00' });
    kit.getAllBalances.mockResolvedValueOnce({ accounts: [row(OWNER, 'EOA'), row(DEPLOYED, 'Smart Account #1'), row(RECOVERY, 'Smart Account #2')], grandTotalUSDFormatted: '$0.00' });
    kit.getAccountProtection.mockImplementation(async (a: string) => a === DEPLOYED ? { level: 'unprotected', reasons: ['guardian is the owner key (x)'] } : { level: 'protected', reasons: [] });
    await run(['status']);
    expect(kit.getAccountProtection.mock.calls).toEqual([[DEPLOYED], [RECOVERY]]);
    expect(out()).toMatch(/Protection:\s+UNPROTECTED\n\s+- guardian is the owner key \(x\)[\s\S]*Protection:\s+protected/);
    expect(out()).toContain(WARNING);
  });

  it('status says plainly when a smart account\'s fee budget is 0 and names refreshFeeBudget', async () => {
    const row = (account: string, label: string) => ({ account, label, balances: [], totalUSD: 0n, totalUSDFormatted: '$0.00' });
    kit.getAllBalances.mockResolvedValueOnce({ accounts: [row(OWNER, 'EOA'), row(DEPLOYED, 'Smart Account #1'), row(RECOVERY, 'Smart Account #2')], grandTotalUSDFormatted: '$0.00' });
    kit.getAccountProtection.mockResolvedValue({ level: 'protected', reasons: [] });
    kit.getFeeBudget.mockImplementation(async (a: string) => ({ budgetWei: a === DEPLOYED ? 0n : 10n ** 15n, usedWei: 0n, remainingWei: 0n }));
    await run(['status']);
    expect(kit.getFeeBudget.mock.calls).toEqual([[DEPLOYED], [RECOVERY]]);
    const text = out();
    expect(text).toMatch(/Fee budget:?\s+fee budget is 0: no operation that pays its own fee will validate; it can be set once the native price is fresh/);
    expect(text).toContain('refreshFeeBudget(account)');
    expect(text.match(/fee budget is 0/g)).toHaveLength(1); // only the account whose budget is 0
  });
});
