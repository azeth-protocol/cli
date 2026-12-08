import { describe, it, expect } from 'vitest';
import { changesFromFlags, resolveTokenFlag } from '../../src/commands/limits.js';
import { formatGuardianRequest } from '../../src/commands/guardian.js';
import { limitsCommand, emergencyCommand, slotsCommand } from '../../src/commands/limits.js';
import { guardianCommand } from '../../src/commands/guardian.js';

describe('azeth limits / emergency / slots', () => {
  it('builds the change request from flags; unspecified fields are left out', () => {
    expect(changesFromFlags({ maxTx: '0.5' })).toEqual({ maxTxAmountUSD: 0.5 });
    expect(changesFromFlags({ daily: '10', guardian: '0x23073eAcBC85D174ead13Bd08D0738C925ee6899' }))
      .toEqual({ dailySpendLimitUSD: 10, guardian: '0x23073eAcBC85D174ead13Bd08D0738C925ee6899' });
  });

  it('refuses no flags, a malformed amount and a malformed address', () => {
    expect(() => changesFromFlags({})).toThrow(/Nothing to change/);
    expect(() => changesFromFlags({ maxTx: '1.5abc' })).toThrow(/positive number/);
    expect(() => changesFromFlags({ emergency: '0x12' })).toThrow(/address/);
  });

  it('resolves token flags', () => {
    expect(resolveTokenFlag('usdc', 'baseSepolia')).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
    expect(resolveTokenFlag('ETH', 'baseSepolia')).toBe('0x0000000000000000000000000000000000000000');
    expect(resolveTokenFlag('doge', 'baseSepolia')).toBeNull();
  });

  it('registers the subcommands', () => {
    const names = (c: { commands: readonly { name(): string }[] }) => c.commands.map((x) => x.name());
    expect(names(limitsCommand)).toEqual(['propose', 'show', 'apply', 'cancel']);
    expect(names(emergencyCommand)).toEqual(['start', 'execute', 'cancel']);
    expect(names(slotsCommand)).toEqual(['list', 'release']);
    expect(names(guardianCommand)).toEqual(expect.arrayContaining(['veto', 'evacuate', 'watch', 'requests', 'approve', 'reject', 'complete']));
  });

  it('shows a guardian request with the decoded action and the check result', () => {
    const line = formatGuardianRequest({
      request: { requestId: 'abc-123' },
      from: '0x87e30859cb1F446233f63dA0c2dc1f3D236734d1',
      review: {
        requestId: 'abc-123', account: '0x40DCa1225B8785cD0A5e6112c63e7c00E3872535', chainId: 84532, userOpHash: '0x' + '99'.repeat(32) as `0x${string}`,
        verified: false, problems: ['The operation expired.'], usdValue: 7n * 10n ** 17n, validUntil: 1_800_000_000n,
        action: { kind: 'token_transfer', target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', recipient: '0xAd8cBF952f3016124f0e8BC4Da8d7c94B5B5116C', amount: 700_000n, amountFormatted: '0.7 USDC' },
      },
    });
    expect(line).toContain('transfer 0.7 USDC to 0xAd8cBF952f3016124f0e8BC4Da8d7c94B5B5116C ($0.70)');
    expect(line).toContain('NOT verified: The operation expired.');
  });
});
