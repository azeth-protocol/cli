import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AzethError } from '@azeth/common';
import { ACCOUNT, OWNER, PAYEE } from '../../../sdk/test/fixtures/account-chain.js';
import { useCli } from '../fixtures/cli.js';

// The factory lists an account under its first owner key only. After a change of the key every command that acts for the account has to take its address.
vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const TX = `0x${'ab'.repeat(32)}`;
const kit = vi.hoisted(() => ({
  chainName: 'baseSepolia', address: '', useAccount: vi.fn(), destroy: vi.fn(), fetch402: vi.fn(), getAllBalances: vi.fn(), publishService: vi.fn(), rate: vi.fn(), createPaymentAgreement: vi.fn(),
}));
vi.mock('@azeth/sdk', async (original) => ({ ...await original<typeof import('@azeth/sdk')>(), AzethKit: { create: () => Promise.resolve(kit) } }));
const cli = useCli();
beforeEach(() => {
  vi.clearAllMocks();
  kit.address = OWNER.address;
  kit.useAccount.mockResolvedValue(undefined);
  kit.fetch402.mockImplementation(async () => ({ response: new Response('{}'), paymentMade: false, paymentMethod: 'none' }));
  kit.getAllBalances.mockResolvedValue({ accounts: [], grandTotalUSDFormatted: '$0.00' });
  kit.publishService.mockResolvedValue({ tokenId: 1n, txHash: TX });
  kit.rate.mockResolvedValue({ txHash: TX });
  kit.createPaymentAgreement.mockResolvedValue({ agreementId: 1n, txHash: TX });
});

describe.each<[string, string[], { mock: { invocationCallOrder: number[] } }]>([
  ['pay', ['pay', 'https://a.example'], kit.fetch402],
  ['call', ['call', 'https://a.example'], kit.fetch402],
  ['status', ['status'], kit.getAllBalances],
  ['register', ['register', '--name', 'x', '--description', 'y'], kit.publishService],
  ['reputation give', ['reputation', 'give', '1', '50'], kit.rate],
  ['agreements create', ['agreements', 'create', '--payee', PAYEE, '--token', PAYEE, '--amount', '1', '--interval', '3600'], kit.createPaymentAgreement],
])('azeth %s --account', (_, args, acts) => {
  it('acts for the account that was named, after its owner key was checked', async () => {
    await cli.run(...args, '--account', ACCOUNT);
    expect(kit.useAccount).toHaveBeenCalledWith(ACCOUNT);
    expect(kit.useAccount.mock.invocationCallOrder[0]!).toBeLessThan(acts.mock.invocationCallOrder[0]!);
  });

  it('does nothing if this key does not own it, or if it is no address', async () => {
    kit.useAccount.mockRejectedValue(new AzethError(`The owner key of ${ACCOUNT} is another one.`, 'UNAUTHORIZED'));
    expect((await cli.run(...args, '--account', ACCOUNT)).err).toMatch(/The owner key of/);
    expect((await cli.run(...args, '--account', '0x12')).err).toContain('--account');
    expect(acts).not.toHaveBeenCalled();
  });
});

it.each([['pay'], ['call']])('azeth %s never asks for a payment by the key itself', async (name) => {
  await cli.run(name, 'https://a.example');
  expect(kit.fetch402.mock.calls[0]![1]).not.toHaveProperty('payFromOwnerKeyIfNoAccount');
  const { createProgram } = await import('../../src/program.js');
  expect(createProgram().commands.find((c) => c.name() === name)!.helpInformation()).not.toMatch(/owner-?key/i);
});
