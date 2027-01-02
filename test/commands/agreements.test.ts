import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const mockCreatePaymentAgreement = vi.fn();
const mockDestroy = vi.fn().mockResolvedValue(undefined);
const mockUseAccount = vi.fn();
const mockGetAgreement = vi.fn();
const mockExecuteAgreement = vi.fn();

vi.mock('@azeth/sdk', () => ({
  AzethKit: {
    create: vi.fn().mockResolvedValue({
      address: '0xABCDEF1234567890ABCDEF1234567890ABCDEF12' as `0x${string}`,
      chainName: 'baseSepolia',
      createPaymentAgreement: mockCreatePaymentAgreement,
      useAccount: mockUseAccount,
      getAgreement: mockGetAgreement,
      executeAgreement: mockExecuteAgreement,
      destroy: mockDestroy,
    }),
  },
}));

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

vi.mock('ora', () => ({
  default: vi.fn().mockReturnValue({
    start: vi.fn().mockReturnThis(),
    stop: vi.fn(),
    text: '',
  }),
}));

describe('agreements command', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    delete process.env['AZETH_PRIVATE_KEY'];
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('creates a payment agreement', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

    mockCreatePaymentAgreement.mockResolvedValueOnce({
      agreementId: 1n,
      txHash: '0xAGREEMENT_TX',
    });

    const { agreementsCommand } = await import('../../src/commands/agreements.js');

    const program = new Command()
      .option('--chain <chain>', 'Chain', 'baseSepolia')
      .option('--rpc-url <url>', 'RPC URL')
      .option('--server-url <url>', 'Server URL');

    program.addCommand(agreementsCommand);

    await program.parseAsync(
      [
        'agreements', 'create',
        '--payee', '0x2222222222222222222222222222222222222222',
        '--token', '0x3333333333333333333333333333333333333333',
        '--amount', '1000000',
        '--interval', '86400',
      ],
      { from: 'user' },
    );

    expect(mockCreatePaymentAgreement).toHaveBeenCalledWith({
      payee: '0x2222222222222222222222222222222222222222',
      token: '0x3333333333333333333333333333333333333333',
      amount: 1000000n,
      interval: 86400,
      maxExecutions: undefined,
    });
    expect(mockDestroy).toHaveBeenCalled();
  });

  it('shows the total that the contract computed, and why the next payment would be refused', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    mockCreatePaymentAgreement.mockResolvedValueOnce({ agreementId: 0n, txHash: '0xTX', agreement: { totalCap: 30_000_000n }, obstacle: 'above the payment limit' });
    const { agreementsCommand } = await import('../../src/commands/agreements.js');
    await new Command().addCommand(agreementsCommand).parseAsync([
      'agreements', 'create', '--payee', '0x2222222222222222222222222222222222222222', '--token', '0x3333333333333333333333333333333333333333', '--amount', '1000000', '--interval', '86400',
      '--max-executions', '30',
    ], { from: 'user' });
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('30000000');
    expect(output).toContain('above the payment limit');
  });

  it('exits with error for invalid payee address', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

    const { agreementsCommand } = await import('../../src/commands/agreements.js');

    const program = new Command()
      .option('--chain <chain>', 'Chain', 'baseSepolia')
      .option('--rpc-url <url>', 'RPC URL')
      .option('--server-url <url>', 'Server URL');

    program.addCommand(agreementsCommand);

    await program.parseAsync(
      [
        'agreements', 'create',
        '--payee', 'invalid',
        '--token', '0x3333333333333333333333333333333333333333',
        '--amount', '1000000',
        '--interval', '86400',
      ],
      { from: 'user' },
    );

    expect(errorSpy).toHaveBeenCalled();
    const output = (errorSpy.mock.calls[0]![0] as string).replace(/\u001b\[[0-9;]*m/g, '');
    expect(output).toContain('Invalid payee address');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits with error for interval below minimum', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

    const { agreementsCommand } = await import('../../src/commands/agreements.js');

    const program = new Command()
      .option('--chain <chain>', 'Chain', 'baseSepolia')
      .option('--rpc-url <url>', 'RPC URL')
      .option('--server-url <url>', 'Server URL');

    program.addCommand(agreementsCommand);

    await program.parseAsync(
      [
        'agreements', 'create',
        '--payee', '0x2222222222222222222222222222222222222222',
        '--token', '0x3333333333333333333333333333333333333333',
        '--amount', '1000000',
        '--interval', '60',
      ],
      { from: 'user' },
    );

    expect(errorSpy).toHaveBeenCalled();
    const output = (errorSpy.mock.calls[0]![0] as string).replace(/\u001b\[[0-9;]*m/g, '');
    expect(output).toContain('at least 3600');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('create: names an account that this key was given later', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    mockCreatePaymentAgreement.mockResolvedValueOnce({ agreementId: 0n, txHash: '0xTX' });
    const { agreementsCommand } = await import('../../src/commands/agreements.js');
    await new Command().addCommand(agreementsCommand).parseAsync([
      'agreements', 'create', '--account', `0x${'4'.repeat(40)}`, '--payee', `0x${'2'.repeat(40)}`, '--token', `0x${'3'.repeat(40)}`, '--amount', '1', '--interval', '3600',
    ], { from: 'user' });
    expect(mockUseAccount).toHaveBeenCalledWith(`0x${'4'.repeat(40)}`);
    expect(mockUseAccount.mock.invocationCallOrder[0]!).toBeLessThan(mockCreatePaymentAgreement.mock.invocationCallOrder[0]!);
  });

  describe('execute', () => {
    const PAYER = `0x${'4'.repeat(40)}`;
    const SELLER = `0x${'2'.repeat(40)}`;
    const TX = `0x${'ab'.repeat(32)}`;
    const run = async (...args: string[]): Promise<{ out: string; err: string }> => {
      process.env['AZETH_PRIVATE_KEY'] = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      mockGetAgreement.mockResolvedValue({ payee: SELLER, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', amount: 1_000_000n });
      const { agreementsCommand } = await import('../../src/commands/agreements.js');
      await new Command().addCommand(agreementsCommand).parseAsync(['agreements', 'execute', ...args], { from: 'user' });
      const text = (spy: typeof logSpy): string => spy.mock.calls.map((c) => String(c[0])).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
      return { out: text(logSpy), err: text(errorSpy) };
    };

    it('pays what is due, for the account of anybody, and says what it paid', async () => {
      mockExecuteAgreement.mockResolvedValue({ txHash: TX, amount: 2_500_000n, fee: 0n, moreDue: false });
      const { out, err } = await run('7', '--account', PAYER);
      expect(err).toBe('');
      expect(mockExecuteAgreement).toHaveBeenCalledWith(7n, PAYER, {});
      expect(mockUseAccount).not.toHaveBeenCalled();
      for (const part of ['2.5 USDC', SELLER, TX]) expect(out).toContain(part);
      expect(out).not.toMatch(/Fee|due and can/);
    });

    it('--regular-only asks for one regular amount, and says that the rest stays due', async () => {
      mockExecuteAgreement.mockResolvedValue({ txHash: TX, amount: 1_000_000n, fee: 2_000n, moreDue: true, regular: true });
      const { out } = await run('7', '--regular-only');
      expect(mockExecuteAgreement).toHaveBeenCalledWith(7n, undefined, { regularOnly: true });
      expect(out).toMatch(/1 USDC[\s\S]*Fee: {2}0\.002 USDC[\s\S]*More is due/);
    });

    it('passes on why only one regular amount was paid without being asked', async () => {
      mockExecuteAgreement.mockResolvedValue({ txHash: TX, amount: 1_000_000n, fee: 0n, moreDue: true, regular: true, note: 'The whole payment failed in the transfer.' });
      expect((await run('0')).out).toContain('The whole payment failed in the transfer.');
    });

    it.each(['-1', '1e3', '0x1', ''])('refuses "%s" as a number', async (raw) => {
      const { err } = await run('--', raw);
      expect(err).toContain('<number>');
      expect(mockExecuteAgreement).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
