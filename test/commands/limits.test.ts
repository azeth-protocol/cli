import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { zeroAddress } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AzethError, TOKENS } from '@azeth/common';
import { cosignatureRequestToText } from '@azeth/sdk';
import { ACCOUNT, EMERGENCY, GUARDIAN, PAYEE, USD, USDC, VECTORS, cosignatureVector } from '../../../sdk/test/fixtures/account-chain.js';
import { limitsFromFlags } from '../../src/commands/limits.js';
import { acceptedCodes, bridgeRecipients } from '../../src/utils/creation.js';
import { tokenFlag } from '../../src/utils/run.js';
import { serveAccountChain } from '../fixtures/account-rpc.js';
import { useCli } from '../fixtures/cli.js';

vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const TX = `0x${'ab'.repeat(32)}`;
const kit = vi.hoisted(() => ({
  chainName: 'baseSepolia', useAccount: vi.fn(), destroy: vi.fn(), tighten: vi.fn(), removeToken: vi.fn(), removeSpender: vi.fn(), revokeAllowance: vi.fn(), findOpenAllowances: vi.fn(),
  startExit: vi.fn(), exitStatus: vi.fn(), exitToken: vi.fn(), exitAll: vi.fn(), requestTransferCosignature: vi.fn(), completeCosignature: vi.fn(), listCosignatureRequests: vi.fn(),
}));
const real = vi.hoisted(() => ({ on: false }));
vi.mock('@azeth/sdk', async (original) => {
  const sdk = await original<typeof import('@azeth/sdk')>();
  return { ...sdk, AzethKit: { create: (config: never) => (real.on ? sdk.AzethKit.create(config) : Promise.resolve(kit)) } };
});
const cli = useCli();
beforeEach(() => { vi.clearAllMocks(); real.on = false; });

const LIMITS = { maxPaymentUSD: 10n * USD, dailyUSD: 100n * USD, guardianMaxPaymentUSD: 50n * USD, guardianDailyUSD: 500n * USD, gasBudgetWei: USD / 100n };
const OPEN = [{ token: USDC, spender: PAYEE, amount: 2_500_000n }];

describe('flags', () => {
  it('limits: exact, only what was named, and zero is a limit', () => {
    expect(limitsFromFlags({ maxTx: '0.05', gasBudget: '0' })).toEqual({ maxPaymentUSD: 5n * 10n ** 16n, gasBudgetWei: 0n });
    expect(() => limitsFromFlags({})).toThrow(/at least one/);
    for (const bad of ['1.5abc', '1e3', '-1', '1,000', '']) expect(() => limitsFromFlags({ daily: bad })).toThrow(/--daily/);
  });

  it('tokens: by symbol or address, the native currency by its name', () => {
    expect(tokenFlag('usdc', 'baseSepolia', '--token')).toBe(USDC);
    expect(tokenFlag('ETH', 'baseSepolia', '--token')).toBe(zeroAddress);
    expect(tokenFlag('native', 'arcTestnet', '--token')).toBe(zeroAddress);
    // On Arc USDC is the native currency too. Its symbol means the token
    expect(tokenFlag('USDC', 'arcTestnet', '--token')).toBe(TOKENS.arcTestnet.USDC);
    expect(tokenFlag(PAYEE, 'baseSepolia', '--token')).toBe(PAYEE);
    for (const bad of ['doge', '0x12', 'ETH ETH']) expect(() => tokenFlag(bad, 'baseSepolia', '--token')).toThrow(/--token/);
    expect(() => tokenFlag('ETH', 'arcTestnet', '--token')).toThrow(/--token/);
  });

  it('codes of warnings and recipients', () => {
    expect(acceptedCodes('FEED_NOT_KNOWN, TOKEN_NOT_KNOWN')).toEqual(['FEED_NOT_KNOWN', 'TOKEN_NOT_KNOWN']);
    expect(() => acceptedCodes('all of them')).toThrow(/--accept/);
    expect(bridgeRecipients([`arc-testnet=${PAYEE}`], '--recipient')).toEqual([{ chain: 'arcTestnet', recipient: PAYEE }]);
    expect(() => bridgeRecipients([`arcTestnet=${PAYEE}=${PAYEE}`], '--recipient')).toThrow(/--recipient/);
  });
});

describe('azeth limits', () => {
  it('show: everything about an account, also of another key', async () => {
    real.on = true;
    serveAccountChain({ spentUSD: 40n * USD, exitFrom: 1_798_160_000n, frozen: true });
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'66'.repeat(32)}`);
    const { out, err } = await cli.run('limits', 'show', '--account', ACCOUNT);
    expect(err).toBe('');
    for (const part of [GUARDIAN.address, EMERGENCY, '$100 in any 24 hours ($40 used)', 'Frozen:  YES', 'An exit has started', 'wait for the guardian']) expect(out).toContain(part);
  });

  it('tighten: lowers at once, with the key of the account that was named', async () => {
    kit.tighten.mockResolvedValue({ txHash: TX, before: LIMITS, after: { ...LIMITS, dailyUSD: 20n * USD } });
    const { out } = await cli.run('limits', 'tighten', '--daily', '20', '--account', ACCOUNT);
    expect(kit.useAccount).toHaveBeenCalledWith(ACCOUNT);
    expect(kit.tighten).toHaveBeenCalledWith({ dailyUSD: 20n * USD });
    expect(out).toContain('$20 in any 24 hours');
    expect(kit.destroy).toHaveBeenCalled();
  });

  it('removals name the allowances that stay, and how to take them back', async () => {
    kit.removeToken.mockResolvedValue({ txHash: TX, openAllowances: OPEN });
    kit.removeSpender.mockResolvedValue({ txHash: TX, openAllowances: OPEN });
    for (const args of [['remove-token', 'USDC'], ['remove-spender', PAYEE]]) {
      expect((await cli.run('limits', ...args)).out).toContain(`azeth limits revoke --token ${USDC} --spender ${PAYEE}`);
    }
    expect(kit.removeToken).toHaveBeenCalledWith(USDC);
    expect(kit.removeSpender).toHaveBeenCalledWith(PAYEE);
    await cli.run('limits', 'revoke', '--token', USDC, '--spender', PAYEE);
    expect(kit.revokeAllowance).toHaveBeenCalledWith({ token: USDC, spender: PAYEE });
  });

  it('allowances: says what was not looked for', async () => {
    kit.findOpenAllowances.mockResolvedValue([]);
    expect((await cli.run('limits', 'allowances')).out).toContain('Others are found only with --from-block');
    kit.findOpenAllowances.mockResolvedValue(OPEN);
    expect((await cli.run('limits', 'allowances', '--spender', PAYEE, '--from-block', '12')).out).toContain('2.5 USDC');
    expect(kit.findOpenAllowances).toHaveBeenLastCalledWith({ account: undefined, spenders: [PAYEE], fromBlock: 12n });
  });

  it('a refusal ends with code 1 and cleans up', async () => {
    kit.tighten.mockRejectedValue(new AzethError('dailyUSD: higher than now.', 'GUARDIAN_REJECTED'));
    expect(await cli.run('limits', 'tighten', '--daily', '2000')).toMatchObject({ err: expect.stringContaining('higher than now'), code: 1 });
    expect(kit.destroy).toHaveBeenCalled();
  });
});

describe('azeth exit', () => {
  const status = { account: ACCOUNT, started: true, open: false, openFrom: 1_798_160_000n, contested: true, emergencyAddress: EMERGENCY, possible: true, frozen: true };

  it('start: says when it opens and who paid', async () => {
    kit.startExit.mockResolvedValue({ ...status, txHash: TX, via: 'direct' });
    const { out } = await cli.run('exit', 'start', '--via', 'direct');
    expect(kit.startExit).toHaveBeenCalledWith({ via: 'direct' });
    for (const part of [EMERGENCY, 'opens on 2026-12-25', 'paid by the owner key', '30 days', 'azeth exit all', 'Every change that was open has ended']) expect(out).toContain(part);
  });

  it('status: an account whose guardian is its emergency address has none', async () => {
    kit.exitStatus.mockResolvedValue({ ...status, started: false, contested: false, possible: false });
    expect((await cli.run('exit', 'status', '--account', ACCOUNT)).out).toMatch(/not started[\s\S]*has no exit/);
    expect(kit.exitStatus).toHaveBeenCalledWith(ACCOUNT);
  });

  it('token: works for an account of anybody', async () => {
    kit.exitToken.mockResolvedValue({ token: USDC, amount: 5_000_000n, left: 1n, to: EMERGENCY, txHashes: [TX] });
    const { out } = await cli.run('exit', 'token', 'USDC', '--account', ACCOUNT);
    expect(kit.useAccount).not.toHaveBeenCalled();
    expect(kit.exitToken).toHaveBeenCalledWith(USDC, ACCOUNT);
    expect(out).toMatch(/5 USDC[\s\S]*run this again/);
  });

  const all = { to: EMERGENCY, moved: [{ token: USDC, amount: 5_000_000n, left: 0n, txHashes: [TX] }], failed: [], remaining: [], unread: [] };

  it('all: sends everything that is known of the account, also one of somebody else', async () => {
    kit.exitAll.mockResolvedValue(all);
    const { out, err, code } = await cli.run('exit', 'all', '--account', ACCOUNT, '--token', PAYEE, '--token', 'USDC');
    expect([err, code]).toEqual(['', 0]);
    expect(kit.useAccount).not.toHaveBeenCalled();
    expect(kit.exitAll).toHaveBeenCalledWith({ account: ACCOUNT, tokens: [PAYEE, USDC] });
    for (const part of ['5 USDC', TX, EMERGENCY, 'Everything that is known has left', 'its trade module lists', '--token']) expect(out).toContain(part);
  });

  it.each([
    ['something is still there', { remaining: [{ token: zeroAddress, amount: USD, reason: 'It arrived later.\u001b[2K' }] }, /Still there[\s\S]*1 ETH.*It arrived later\./],
    ['a balance cannot be read', { remaining: [{ token: PAYEE, reason: 'Its balance could not be read.' }] }, new RegExp(`Still there[\\s\\S]*${PAYEE}.*could not be read`)],
    ['a list could not be read', { unread: ['the list of modules'] }, /Not every list of tokens could be read: the list of modules/],
    ['a token was refused and is gone', { failed: [{ token: PAYEE, reason: 'It refuses.' }] }, /It refuses/],
  ])('all: ends with code 1 if %s', async (_, change, text) => {
    kit.exitAll.mockResolvedValue({ ...all, ...change });
    const { out, err, code } = await cli.run('exit', 'all');
    expect(out).toMatch(text);
    expect(out).not.toContain('Everything that is known has left');
    expect(err).toMatch(/run this again/i);
    expect(code).toBe(1);
    expect(kit.destroy).toHaveBeenCalled();
  });
});

describe('azeth cosign', () => {
  const request = cosignatureVector();

  it('request: writes the file for the guardian and sends nothing', async () => {
    kit.requestTransferCosignature.mockResolvedValue({ request, guardian: GUARDIAN.address, expiresAt: BigInt(VECTORS.cosignature.validUntil) });
    const { out, err } = await cli.run('cosign', 'request', '--to', PAYEE, '--amount', '45', '--out', cli.file('payment.json'));
    expect(err).toBe('');
    expect(kit.requestTransferCosignature).toHaveBeenCalledWith({ to: PAYEE, amount: 45_000_000n, token: USDC });
    expect(readFileSync(cli.file('payment.json'), 'utf-8')).toBe(cosignatureRequestToText(request));
    for (const part of ['45 USDC', 'Nothing was sent', 'azeth guardian cosign', 'azeth cosign complete']) expect(out).toContain(part);
    await cli.run('cosign', 'request', '--to', PAYEE, '--amount', '0.5', '--token', 'native', '--out', cli.file('native.json'));
    expect(kit.requestTransferCosignature).toHaveBeenLastCalledWith({ to: PAYEE, amount: USD / 2n });
  });

  it.each([['--amount', '1,000'], ['--amount', '0'], ['--amount', '0.0000001'], ['--to', '0x12'], ['--token', 'doge']])('request: refuses %s %s', async (flag, value) => {
    const flags: Record<string, string> = { '--to': PAYEE, '--amount': '45', '--out': cli.file('payment.json'), [flag]: value };
    expect((await cli.run('cosign', 'request', ...Object.entries(flags).flat())).err).toContain(flag);
    expect(kit.requestTransferCosignature).not.toHaveBeenCalled();
    expect(existsSync(cli.file('payment.json'))).toBe(false);
  });

  it('list and complete', async () => {
    kit.listCosignatureRequests.mockResolvedValue([request]);
    expect((await cli.run('cosign', 'list')).out).toContain(VECTORS.cosignature.userOpHash);
    writeFileSync(cli.file('payment.json'), cosignatureRequestToText(request));
    kit.completeCosignature.mockResolvedValue({ txHash: TX, account: ACCOUNT });
    const signed = ['cosign', 'complete', cli.file('payment.json'), '--guardian-signature'];
    expect((await cli.run(...signed, VECTORS.cosignature.guardianSignature)).out).toContain(TX);
    expect(kit.completeCosignature).toHaveBeenCalledWith(cosignatureRequestToText(request), VECTORS.cosignature.guardianSignature);
    expect((await cli.run(...signed, 'yes')).err).toContain('--guardian-signature');
    expect(kit.completeCosignature).toHaveBeenCalledTimes(1);
  });
});
