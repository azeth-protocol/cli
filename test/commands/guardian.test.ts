import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@azeth/sdk', () => ({
  createGuardianContext: vi.fn((p: { guardianKey: string; ownerKey?: string }) => {
    if (p.ownerKey && p.ownerKey.toLowerCase() === p.guardianKey.toLowerCase()) throw new Error('The guardian key is the owner key.');
    return { guardian: '0x1111111111111111111111111111111111111111' };
  }),
  vetoGuardrailChange: vi.fn(),
  guardianEvacuate: vi.fn(),
  getPendingGuardrailChanges: vi.fn(),
}));

import { createGuardianContext } from '@azeth/sdk';
import { formatPendingChange, guardianContextFromEnv } from '../../src/commands/guardian.js';

const WAD = 10n ** 18n;
const rails = { maxTxAmountUSD: 10n * WAD, dailySpendLimitUSD: 100n * WAD, guardianMaxTxAmountUSD: 50n * WAD, guardianDailySpendLimitUSD: 500n * WAD, guardian: '0x1111111111111111111111111111111111111111' as `0x${string}`, emergencyWithdrawTo: '0x2222222222222222222222222222222222222222' as `0x${string}` };

describe('azeth guardian', () => {
  const saved = { ...process.env };
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => { process.env = { ...saved }; });

  it('reads the guardian key from AZETH_GUARDIAN_KEY and passes the owner key only for the equality refusal', () => {
    process.env['AZETH_GUARDIAN_KEY'] = '0x' + '5d'.repeat(32);
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '0a'.repeat(32);
    guardianContextFromEnv('baseSepolia');
    expect(createGuardianContext).toHaveBeenCalledWith(expect.objectContaining({ guardianKey: '0x' + '5d'.repeat(32), ownerKey: '0x' + '0a'.repeat(32) }));
  });

  it('refuses without the guardian key, with a malformed key (not echoed), and when it equals the owner key', () => {
    delete process.env['AZETH_GUARDIAN_KEY'];
    expect(() => guardianContextFromEnv('baseSepolia')).toThrow(/AZETH_GUARDIAN_KEY is not set/);
    process.env['AZETH_GUARDIAN_KEY'] = '0xdeadbeef';
    expect(() => guardianContextFromEnv('baseSepolia')).toThrow(/malformed/);
    try { guardianContextFromEnv('baseSepolia'); } catch (e) { expect((e as Error).message).not.toContain('deadbeef'); }
    process.env['AZETH_GUARDIAN_KEY'] = '0x' + '0a'.repeat(32);
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '0A'.repeat(32);
    expect(() => guardianContextFromEnv('baseSepolia')).toThrow(/owner key/);
  });

  it('formats a pending change for the watcher', () => {
    const line = formatPendingChange({
      account: '0x8C5715dAA0e9F0917dbe6A563C426F6c7da51dD6', changeHash: ('0x' + '77'.repeat(32)) as `0x${string}`,
      executeAfter: 0n, status: 'waiting', secondsUntilExecutable: 600n, current: rails,
      proposed: { ...rails, guardian: '0x3333333333333333333333333333333333333333' }, loosens: ['guardian'],
    });
    expect(line).toContain('executable in 10 min');
    expect(line).toContain('loosens: guardian');
  });
});
