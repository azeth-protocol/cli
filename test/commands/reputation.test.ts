// Replaced 2026-12-05: the old suite tested `reputation show` (getWeightedReputation) and `reputation give`
// (submitOpinion), whose contract functions were removed. New commands: show (rule rep-v2.1 via the server),
// give (rate), withdraw, respond.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const mockGetReputation = vi.fn();
const mockRate = vi.fn();
const mockWithdraw = vi.fn();
const mockRespond = vi.fn();
const mockDestroy = vi.fn().mockResolvedValue(undefined);

vi.mock('@azeth/sdk', () => ({
  AzethKit: {
    create: vi.fn().mockResolvedValue({
      address: '0xABCDEF1234567890ABCDEF1234567890ABCDEF12' as `0x${string}`,
      getReputation: mockGetReputation,
      rate: mockRate,
      withdrawRating: mockWithdraw,
      respondToRating: mockRespond,
      destroy: mockDestroy,
    }),
  },
}));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('ora', () => ({ default: vi.fn().mockReturnValue({ start: vi.fn().mockReturnThis(), stop: vi.fn(), text: '' }) }));

const report = (ownView: unknown) => ({
  ruleVersion: 'rep-v2.1', chainId: 84532, asOf: 1, agentId: '42', buyer: null, ownView,
  complaints: { ruleId: 'r', label: 'Complaints', open: { count: 1, clusters: 1, weightUsd: 4 }, resolved: { count: 2, byRefund: 1, byWithdrawal: 1, byChangedRating: 0 }, notCounted: { serialLimit: 0, unpaid: 0 }, avoidForNewAgents: true, items: [{ rater: '0xc1', value: -60, status: 'open', feedbackIndex: '3', feedbackURI: 'https://x/why' }] },
  publicFacts: { label: 'Unverified activity: may include the seller\'s own wallets. This is not a score.', ageDays: 10, volumeWindowUsd: 50, payingCustomers: 3, customerClusters: 2, refundRate: 0.1 },
});

async function run(args: string[]) {
  const { reputationCommand } = await import('../../src/commands/reputation.js');
  const program = new Command().option('--chain <chain>', 'Chain', 'baseSepolia').option('--rpc-url <url>').option('--server-url <url>');
  program.addCommand(reputationCommand);
  await program.parseAsync(args, { from: 'user' });
}

describe('azeth reputation', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const out = () => logSpy.mock.calls.map((c) => String(c[0])).join('\n').replace(/\u001b\[[0-9;]*m/g, '');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '12'.repeat(32);
  });
  afterEach(() => { logSpy.mockRestore(); errorSpy.mockRestore(); exitSpy.mockRestore(); delete process.env['AZETH_PRIVATE_KEY']; });

  it('show: own view, complaints and labelled facts, without a global score', async () => {
    mockGetReputation.mockResolvedValueOnce(report({ status: 'scored', score: 42.5 }));
    await run(['reputation', 'show', '42']);
    expect(mockGetReputation).toHaveBeenCalledWith(42n);
    const o = out();
    expect(o).toContain('42.5 on [-100, 100]');
    expect(o).toContain('1 open');
    expect(o).toContain('New agents should avoid');
    expect(o).toContain('This is not a score');
  });

  it('show: no history → no score', async () => {
    mockGetReputation.mockResolvedValueOnce(report({ status: 'cold-start', score: null }));
    await run(['reputation', 'show', '42']);
    expect(out()).toContain('no own view, no score');
  });

  it('give: rates through the SDK and marks a complaint', async () => {
    mockRate.mockResolvedValueOnce('0x' + 'ab'.repeat(32));
    await run(['reputation', 'give', '42', '-60', '--uri', 'https://x/why', '--tag', 'quality']);
    expect(mockRate).toHaveBeenCalledWith({ agentId: 42n, value: -60, tag1: 'quality', feedbackURI: 'https://x/why', endpoint: undefined });
    expect(out()).toContain('public complaint');
  });

  it('give: refuses a rating outside [-100, 100]', async () => {
    await run(['reputation', 'give', '42', '150']);
    expect(mockRate).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('withdraw and respond call the SDK', async () => {
    mockWithdraw.mockResolvedValueOnce('0x' + 'ab'.repeat(32));
    await run(['reputation', 'withdraw', '42']);
    expect(mockWithdraw).toHaveBeenCalledWith(42n);
    mockRespond.mockResolvedValueOnce('0x' + 'ab'.repeat(32));
    await run(['reputation', 'respond', '42', '0x00000000000000000000000000000000000000c1', '3', 'https://x/answer']);
    expect(mockRespond).toHaveBeenCalledWith({ agentId: 42n, client: '0x00000000000000000000000000000000000000c1', feedbackIndex: 3n, responseURI: 'https://x/answer' });
  });
});
