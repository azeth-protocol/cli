import { existsSync, readFileSync } from 'node:fs';
import { decodeFunctionData, zeroAddress, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { ownerProofDigest, parseProposal } from '@azeth/common';
import { AzethAccountAbi, BridgeModuleAbi, TradeModuleAbi } from '@azeth/common/abis';
import {
  ACCOUNT, ADDRESSES, EMERGENCY, GUARDIAN, GuardianExecutorAbi, LimitsModuleAbi, NATIVE_TOKEN, OWNER, PAYEE, STRANGER, TRADE_MODULE, USD, USDC_TOKEN, proposedLog, type ChainState,
} from '../../../sdk/test/fixtures/account-chain.js';
import { serveAccountChain } from '../fixtures/account-rpc.js';
import { useCli } from '../fixtures/cli.js';

vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const cli = useCli();

/** A chain that files what it is sent. */
function filing(state: Partial<ChainState> = {}) {
  const chain = serveAccountChain(state);
  chain.state.onSend = ({ data }) => {
    const { args } = decodeFunctionData({ abi: GuardianExecutorAbi, data });
    const [, target, call] = args as unknown as [Hex, Hex, Hex];
    const { id, expiry } = chain.file(target, call, chain.state.now + 1_000n);
    return [proposedLog(id, target, call, expiry)];
  };
  return chain;
}
/** File a change with the owner key's own transaction. */
const propose = (...args: string[]) => cli.run('propose', ...args, '--via', 'direct');
/** The call that was filed. */
function filedCall(chain: ReturnType<typeof filing>): { target: string; functionName: string; args: readonly unknown[] } {
  expect(chain.sent).toHaveLength(1);
  const { to, from, data } = chain.sent[0]!;
  expect([to.toLowerCase(), from]).toEqual([ADDRESSES.guardianExecutor.toLowerCase(), OWNER.address]);
  const { functionName, args } = decodeFunctionData({ abi: GuardianExecutorAbi, data });
  expect(functionName).toBe('propose');
  const [, target, call] = args as unknown as [Hex, Hex, Hex];
  const abi = [...AzethAccountAbi, ...LimitsModuleAbi, ...(target === TRADE_MODULE ? TradeModuleAbi : BridgeModuleAbi)];
  const decoded = decodeFunctionData({ abi, data: call });
  return { target, functionName: decoded.functionName, args: decoded.args ?? [] };
}

describe('azeth propose', () => {
  it('limits: changes only what is named, says that nothing has changed yet and what the guardian does', async () => {
    const chain = filing();
    const { out, err } = await propose('limits', '--daily', '200');
    expect(err).toBe('');
    expect(filedCall(chain)).toEqual({ target: ADDRESSES.limitsModule, functionName: 'setLimits', args: [{ ...chain.state.limits, dailyUSD: 200n * USD }] });
    for (const part of ['$100  ->  $200', 'Nothing has changed yet', 'azeth guardian confirm 0x']) expect(out).toContain(part);
  });

  it.each<[string, string[], Partial<ChainState>, { target: Hex; functionName: string; args: unknown[] }]>([
    ['token', ['token', 'USDC', '--max-age', '3600'], {}, { target: ADDRESSES.limitsModule, functionName: 'setToken', args: [{ ...USDC_TOKEN, maxAge: 3600 }] }],
    ['spender', ['spender', PAYEE], {}, { target: ADDRESSES.limitsModule, functionName: 'allowSpender', args: [PAYEE] }],
    ['remove-module', ['remove-module', 'bridge'], { modules: [ADDRESSES.bridgeModule] }, { target: ACCOUNT, functionName: 'removeModule', args: [ADDRESSES.bridgeModule, '0x'] }],
    ['guardian', ['guardian', STRANGER.address], {}, { target: ACCOUNT, functionName: 'nameGuardian', args: [STRANGER.address] }],
    ['guardian none', ['guardian', 'none'], { namedGuardian: PAYEE }, { target: ACCOUNT, functionName: 'nameGuardian', args: [zeroAddress] }],
    ['emergency-address', ['emergency-address', PAYEE], {}, { target: ACCOUNT, functionName: 'setEmergencyAddress', args: [PAYEE] }],
    ['unfreeze', ['unfreeze'], { frozen: true }, { target: ACCOUNT, functionName: 'unfreeze', args: [] }],
    ['recipient', ['recipient', 'ethereumSepolia', PAYEE], { modules: [ADDRESSES.bridgeModule] }, { target: ADDRESSES.bridgeModule, functionName: 'setRecipient', args: [0, `0x${'0'.repeat(24)}${PAYEE.slice(2).toLowerCase()}`] }],
    ['recipient none', ['recipient', 'ethereumSepolia', 'none'], { modules: [ADDRESSES.bridgeModule] }, { target: ADDRESSES.bridgeModule, functionName: 'setRecipient', args: [0, `0x${'0'.repeat(64)}`] }],
    ['resume-trading', ['resume-trading'], { modules: [TRADE_MODULE] }, { target: TRADE_MODULE, functionName: 'resume', args: [] }],
    ['reset-loss', ['reset-loss'], { modules: [TRADE_MODULE] }, { target: TRADE_MODULE, functionName: 'resetLoss', args: [] }],
    ['trading-time', ['trading-time', '--days', '30'], { modules: [TRADE_MODULE] }, { target: TRADE_MODULE, functionName: 'setAgent', args: [ACCOUNT, 1_798_152_800 + 30 * 86_400] }],
  ])('%s', async (_, args, state, call) => {
    const chain = filing(state);
    expect((await propose(...args)).err).toBe('');
    expect(filedCall(chain)).toEqual(call);
  });

  it('--out writes what the guardian needs to look at exactly this proposal, with its end', async () => {
    const chain = filing();
    const { out, err } = await propose('limits', '--daily', '200', '--out', cli.file('change.json'));
    expect(err).toBe('');
    const proposal = parseProposal(readFileSync(cli.file('change.json'), 'utf-8'));
    const end = chain.state.now + 1_000n;
    expect(proposal).toMatchObject({ chainId: 84532, account: ACCOUNT, target: ADDRESSES.limitsModule, expiry: end, id: chain.proposalId(ADDRESSES.limitsModule, proposal.data, end) });
    for (const part of [`(${end})`, cli.file('change.json'), 'azeth guardian confirm']) expect(out).toContain(part);
  });

  it('a file that cannot be written does not hide that the change was filed', async () => {
    const chain = filing();
    const { out, code } = await propose('limits', '--daily', '200', '--out', cli.file('no/such/folder.json'));
    expect(chain.sent).toHaveLength(1);
    expect(out).toMatch(/Filed for the Guardian[\s\S]*The change is filed, but .* could not be written/);
    expect(code).toBe(0);
    expect(existsSync(cli.file('no'))).toBe(false);
  });

  it('emergency-address asks whether the address is kept apart; no other change does', async () => {
    filing();
    expect((await propose('emergency-address', PAYEE)).out).toMatch(/kept apart from the machine of the agent.*exist on this chain/s);
    expect((await propose('limits', '--daily', '200')).out).not.toMatch(/kept apart/);
  });

  it('module: the reviewed one with its settings and with nothing more for the owner key than it needs', async () => {
    const chain = filing();
    expect((await propose('module', 'bridge', '--recipient', `ethereumSepolia=${PAYEE}`)).err).toBe('');
    expect(filedCall(chain)).toMatchObject({ target: ACCOUNT, functionName: 'setModule', args: [ADDRESSES.bridgeModule, expect.stringContaining(PAYEE.slice(2).toLowerCase()), ['0xc9d3fb2a']] });
    expect((await propose('module', 'bridge')).err).toMatch(/--recipient/);
    expect((await propose('module', 'trading')).err).toMatch(/--tokens/);
  });

  it('trading: installation and later settings take the same flags', async () => {
    const { feed } = NATIVE_TOKEN;
    const tokens = `${USDC_TOKEN.token}:${USDC_TOKEN.feed}:90000:0.95:1.05,${PAYEE}:${feed}:90000:200:20000`;
    const flags = ['--tokens', tokens, '--volume', '50', '--max-loss', '5', '--days', '30', '--band-bps', '80', '--accept', 'TOKEN_NOT_KNOWN'];
    const install = filing();
    expect((await propose('module', 'trading', ...flags)).err).toBe('');
    expect(filedCall(install).functionName).toBe('setModule');
    const change = filing({ modules: [TRADE_MODULE] });
    expect((await propose('trading-settings', ...flags)).err).toBe('');
    expect(filedCall(change)).toMatchObject({
      target: TRADE_MODULE, functionName: 'configure',
      args: [{ volumeLimitUSD: 50n * USD, lossLimitUSD: 5n * USD, bandBps: 80, expiry: 1_798_152_800 + 30 * 86_400 }, [{ token: USDC_TOKEN.token }, { token: PAYEE, feed }]],
    });
  });

  it('a new owner key: it signs with its own command, the present key files that', async () => {
    const chain = filing({ epoch: 4n, frozen: true });
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'66'.repeat(32)}`);
    const { out } = await cli.run('propose', 'sign-as-new-owner', '--account', ACCOUNT);
    const proof = /Proof: {2}(0x[0-9a-f]{130})/.exec(out)![1]!;
    expect(proof).toBe(await STRANGER.sign({ hash: ownerProofDigest({ chainId: 84532, account: ACCOUNT, epoch: 4n, newOwner: STRANGER.address }) }));
    expect(chain.sent).toEqual([]);
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'11'.repeat(32)}`);
    expect((await propose('owner', PAYEE, '--proof', proof)).err).toMatch(/has not signed/);
    expect(chain.sent).toEqual([]);
    expect((await propose('owner', STRANGER.address, '--proof', proof)).err).toBe('');
    expect(filedCall(chain)).toEqual({ target: ACCOUNT, functionName: 'replaceOwner', args: [STRANGER.address, proof] });
  });

  it('a warning needs its code in --accept, and the error says so', async () => {
    const chain = filing();
    const args = ['token', PAYEE, '--feed', EMERGENCY, '--max-age', '60', '--min-price', '1', '--max-price', '2'];
    expect((await propose(...args)).err).toMatch(/--accept TOKEN_NOT_KNOWN/);
    expect((await propose(...args, '--accept', 'yes please')).err).toMatch(/--accept/);
    expect(chain.sent).toEqual([]);
    expect((await propose(...args, '--accept', 'TOKEN_NOT_KNOWN')).err).toBe('');
    expect(chain.sent).toHaveLength(1);
  });

  it('says that the emergency address belongs to the old guardian and offers that change', async () => {
    filing({ emergencyAddress: GUARDIAN.address });
    const { out } = await propose('guardian', STRANGER.address, '--accept', 'EMERGENCY_IS_OLD_GUARDIAN');
    expect(out).toContain('azeth propose emergency-address');
  });

  it('files nothing that would fail, and nothing for a key that is not the owner', async () => {
    const failing = filing({ refuses: () => new Error('execution reverted') });
    expect(await propose('limits', '--daily', '200')).toMatchObject({ code: 1 });
    expect(failing.sent).toEqual([]);
    const chain = filing();
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'66'.repeat(32)}`);
    expect((await propose('limits', '--daily', '200', '--account', ACCOUNT)).err).toMatch(/owner key of/);
    expect(chain.sent).toEqual([]);
  });

  it.each([
    [['limits'], /at least one/], [['limits', '--daily', '1,000'], /--daily/], [['spender', '0x12'], /<address>/], [['token', 'DOGE'], /"DOGE"/], [['token', PAYEE], /--feed/],
    [['adopt-identity', '-1x'], /whole number|unknown option/], [['trading-time', '--days', '365'], /364/], [['recipient', 'mars', PAYEE], /Invalid chain/],
  ])('refuses %j', async (args, reason) => {
    const chain = filing();
    const result = await propose(...args).catch((err: Error) => ({ err: err.message }));
    expect(result.err).toMatch(reason);
    expect(chain.sent).toEqual([]);
  });

  it('a module that is not installed: the error names the command that installs it', async () => {
    filing();
    expect((await propose('resume-trading')).err).toMatch(/not installed.*azeth propose module/s);
  });

  it('no command of the owner side confirms, freezes for the guardian or evacuates', async () => {
    const { proposeCommand } = await import('../../src/commands/propose.js');
    expect(proposeCommand.commands.map((c) => c.name())).toEqual([
      'limits', 'token', 'spender', 'module', 'remove-module', 'trading-settings', 'trading-time', 'resume-trading', 'reset-loss', 'recipient', 'owner', 'sign-as-new-owner', 'guardian',
      'emergency-address', 'unfreeze', 'adopt-identity',
    ]);
  });
});
