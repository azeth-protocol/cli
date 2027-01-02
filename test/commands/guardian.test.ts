import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, hashTypedData, zeroAddress, type Hex } from 'viem';
import { TOKENS, proposalToText, toBridgeRecipient } from '@azeth/common';
import { AzethAccountAbi, BridgeModuleAbi, TradeModuleAbi } from '@azeth/common/abis';
import { cosignatureRequestToText, creationRequestToText, encodeOperationCallData, prepareAccount, prepareCosignature } from '@azeth/sdk';
import {
  ACCOUNT, ADDRESSES, EMERGENCY, GUARDIAN, GuardianExecutorAbi, LimitsModuleAbi, OWNER, PAYEE, STRANGER, TRADE_MODULE, USD, USDC, VECTORS, cosignatureVector, creationVector,
  type ChainState,
} from '../../../sdk/test/fixtures/account-chain.js';
import { serveAccountChain, type ServedChain } from '../fixtures/account-rpc.js';

// The guardian's commands stand between a thief of the owner key and looser limits. They run against the real SDK; only the network and the human are replaced.
vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const human = vi.hoisted(() => ({ answers: [] as string[], questions: [] as string[] }));
vi.mock('../../src/utils/prompt.js', () => ({
  ask: vi.fn(async (question: string) => {
    human.questions.push(question);
    const answer = human.answers.shift();
    if (answer === undefined) throw new Error(`A question that the test did not expect: ${question}`);
    return answer;
  }),
}));

const KEYS = { owner: `0x${'11'.repeat(32)}`, guardian: `0x${'22'.repeat(32)}`, stranger: `0x${'66'.repeat(32)}` };
const NEW_KEY = STRANGER;

let home: string;
let lines: string[];
let errors: string[];
let exit: { mockClear: () => unknown };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'azeth-guardian-'));
  Object.assign(human, { answers: [], questions: [] });
  [lines, errors] = [[], []];
  vi.spyOn(console, 'log').mockImplementation((line: unknown = '') => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errors.push(String(line)); });
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const contracts = join(home, 'contracts.json');
  const named = { ...VECTORS.addresses, tradeModule: TRADE_MODULE };
  writeFileSync(contracts, JSON.stringify({ baseSepolia: named, base: named }));
  for (const name of ['AZETH_CHAIN', 'AZETH_PRIVATE_KEY', 'AZETH_RPC_URL_BASE_SEPOLIA', 'AZETH_RPC_URL_BASE', 'AZETH_TRADE_MODULE', 'AZETH_SERVER_URL']) vi.stubEnv(name, '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('AZETH_GUARDIAN_KEY', KEYS.guardian);
  vi.stubEnv('AZETH_CONTRACTS_FILE', contracts);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plain = (text: string[]): string => text.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

/** Run `azeth <globals> guardian <args>` with what the human answers. Every answer has to be asked for. */
async function guardian(args: string[], { answers = [], globals = [] }: { answers?: string[]; globals?: string[] } = {}): Promise<{ out: string; err: string }> {
  [lines, errors] = [[], []];
  Object.assign(human, { answers: [...answers], questions: [] });
  exit.mockClear();
  vi.resetModules(); // commander keeps the options of an earlier run
  const { createProgram } = await import('../../src/program.js');
  await createProgram().parseAsync([...globals, 'guardian', ...args], { from: 'user' });
  expect(human.answers, 'questions that were not asked').toEqual([]);
  return { out: plain(lines), err: plain(errors) };
}
const WITH_ACCOUNT = ['--account', ACCOUNT];

const setLimits = (limits: Partial<ChainState['limits']>): { target: Hex; data: Hex } => ({
  target: ADDRESSES.limitsModule,
  data: encodeFunctionData({
    abi: LimitsModuleAbi, functionName: 'setLimits',
    args: [{ maxPaymentUSD: 10n * USD, dailyUSD: 100n * USD, guardianMaxPaymentUSD: 50n * USD, guardianDailyUSD: 500n * USD, gasBudgetWei: USD / 100n, ...limits }],
  }),
});
const HIGHER = setLimits({ dailyUSD: 200n * USD });
const accountCall = (functionName: string, args: unknown[] = []): { target: Hex; data: Hex } => (
  { target: ACCOUNT, data: encodeFunctionData({ abi: AzethAccountAbi, functionName, args } as Parameters<typeof encodeFunctionData>[0]) }
);

/** A chain on which these changes were filed, with their events. */
function filed(calls: { target: Hex; data: Hex }[], state: Partial<ChainState> = {}): ServedChain & { ids: Hex[] } {
  const chain = serveAccountChain(state);
  const ids = calls.map(({ target, data }, i) => {
    const { id, expiry } = chain.file(target, data, chain.state.now + 1_000n + BigInt(i));
    chain.state.logs.push({ address: ADDRESSES.guardianExecutor, eventName: 'Proposed', args: { account: ACCOUNT, id, target, data, expiry }, blockNumber: chain.state.block - 10n + BigInt(i) });
    return id;
  });
  return { ...chain, ids };
}
/** End of the first change that `filed` files. */
const END = 1_798_153_800n;
const END_TEXT = '2026-12-24 23:10:00 UTC (1798153800)';
const executorCalls = (chain: ServedChain) => chain.sent.map(({ to, data }) => {
  expect(to.toLowerCase()).toBe(ADDRESSES.guardianExecutor.toLowerCase());
  return decodeFunctionData({ abi: GuardianExecutorAbi, data });
});

function fileWith(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'azeth-request-')), 'request.json');
  writeFileSync(file, content);
  return file;
}
const creationFile = (change: (r: ReturnType<typeof creationVector>) => void = () => undefined): string => {
  const request = creationVector();
  change(request);
  return fileWith(creationRequestToText(request));
};
/** The account of the vector does not exist yet. */
const beforeCreation = () => serveAccountChain({ accounts: new Set() });
const cosignFile = (change: (r: ReturnType<typeof cosignatureVector>) => void = () => undefined): string => {
  const request = cosignatureVector();
  change(request);
  return fileWith(cosignatureRequestToText(request));
};
/** Addresses a human types again for the creation in the vector, in the order they are asked. */
const CREATION_ADDRESSES = [OWNER.address, EMERGENCY];

describe('the key of the guardian', () => {
  it('comes from AZETH_GUARDIAN_KEY only; the owner key of this process never stands in', async () => {
    const chain = filed([HIGHER]);
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    vi.stubEnv('AZETH_PRIVATE_KEY', KEYS.guardian);
    for (const args of [['confirm'], ['freeze'], ['evacuate'], ['cancel-exit'], ['accept'], ['cosign', cosignFile()], ['sign-creation', creationFile()]]) {
      expect((await guardian([...args, ...WITH_ACCOUNT])).err).toContain('AZETH_GUARDIAN_KEY');
      expect(exit).toHaveBeenCalledWith(1);
    }
    expect(chain.sent).toEqual([]);
  });

  it('a malformed one is refused and never repeated', async () => {
    serveAccountChain();
    vi.stubEnv('AZETH_GUARDIAN_KEY', '0xdeadbeef');
    const { err, out } = await guardian(['freeze', ...WITH_ACCOUNT]);
    expect(err).toMatch(/AZETH_GUARDIAN_KEY.*64/);
    expect(out + err).not.toContain('deadbeef');
  });

  it.each([
    ['confirm', ['confirm']], ['freeze', ['freeze']], ['evacuate', ['evacuate']], ['cancel-exit', ['cancel-exit']], ['cosign', ['cosign', cosignFile()]],
  ])('%s: refuses the owner key by name, and a stranger, before it asks anything', async (_, args) => {
    const chain = filed([HIGHER], { exitFrom: 1_798_160_000n });
    vi.stubEnv('AZETH_GUARDIAN_KEY', KEYS.owner);
    expect((await guardian([...args, ...WITH_ACCOUNT])).err).toMatch(/owner key of the account.*not its guardian/);
    vi.stubEnv('AZETH_GUARDIAN_KEY', KEYS.stranger);
    expect((await guardian([...args, ...WITH_ACCOUNT])).err).toContain(`is not the guardian of ${ACCOUNT}`);
    expect(human.questions).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it('sign-creation: refuses the owner key and a stranger, and shows no signature', async () => {
    beforeCreation();
    for (const [key, reason] of [[KEYS.owner, /owner key of the account.*not its guardian/], [KEYS.stranger, /is not the guardian/]] as const) {
      vi.stubEnv('AZETH_GUARDIAN_KEY', key);
      const { out, err } = await guardian(['sign-creation', creationFile()]);
      expect(err).toMatch(reason);
      expect(out).not.toMatch(/0x[0-9a-f]{130}\b/);
    }
    expect(human.questions).toEqual([]);
  });

  it('says that both keys must not be on one device', async () => {
    serveAccountChain();
    vi.stubEnv('AZETH_PRIVATE_KEY', KEYS.owner);
    expect((await guardian(['status', ...WITH_ACCOUNT])).err).toMatch(/AZETH_PRIVATE_KEY is set here too.*two devices/);
  });
});

describe('which account, which chain', () => {
  const profile = () => join(home, '.azeth', 'guardian', 'default.json');

  it('keeps account and chain in the profile after the first use, readable by its owner only', async () => {
    serveAccountChain();
    expect((await guardian(['status'])).err).toContain('--account');
    expect((await guardian(['status', ...WITH_ACCOUNT])).err).toBe('');
    expect(JSON.parse(readFileSync(profile(), 'utf-8'))).toEqual({ version: 1, chain: 'baseSepolia', account: ACCOUNT });
    expect(statSync(profile()).mode & 0o777).toBe(0o600);
    const { out, err } = await guardian(['status']);
    expect(err).toBe('');
    expect(out).toContain(ACCOUNT);
  });

  it('refuses another account or another chain than the one it is pinned to, and asks the endpoint nothing', async () => {
    const chain = serveAccountChain({ accounts: new Set([ACCOUNT.toLowerCase(), PAYEE.toLowerCase()]) });
    await guardian(['status', ...WITH_ACCOUNT]);
    chain.methods.length = 0;
    expect((await guardian(['freeze', '--account', PAYEE])).err).toMatch(new RegExp(`pinned to ${ACCOUNT}.*--profile`));
    expect((await guardian(['freeze'], { globals: ['--chain', 'ethereumSepolia'] })).err).toMatch(/pinned to .*baseSepolia.*--profile/);
    expect(chain.methods).toEqual([]);
    // Another profile is another account
    await guardian(['status', '--account', PAYEE, '--profile', 'second']);
    expect(JSON.parse(readFileSync(join(home, '.azeth', 'guardian', 'second.json'), 'utf-8')).account).toBe(PAYEE);
    expect(JSON.parse(readFileSync(profile(), 'utf-8')).account).toBe(ACCOUNT);
  });

  it('a pinned chain is not moved by AZETH_CHAIN', async () => {
    serveAccountChain();
    await guardian(['status', ...WITH_ACCOUNT]);
    vi.stubEnv('AZETH_CHAIN', 'arcTestnet');
    expect(await guardian(['status'])).toMatchObject({ err: '', out: expect.stringContaining('baseSepolia') });
  });

  it('refuses a damaged profile instead of taking a new account, and a name that leaves the folder', async () => {
    serveAccountChain();
    await guardian(['status', ...WITH_ACCOUNT]);
    writeFileSync(profile(), '{"version":1,"chain":"baseSepolia"}');
    expect((await guardian(['status', '--account', PAYEE])).err).toMatch(/profile.*cannot be read/i);
    expect(readFileSync(profile(), 'utf-8')).toBe('{"version":1,"chain":"baseSepolia"}');
    expect((await guardian(['status', ...WITH_ACCOUNT, '--profile', '../../key'])).err).toContain('--profile');
  });

  it('refuses an account that our factory did not create, and does not pin it', async () => {
    serveAccountChain();
    expect((await guardian(['status', '--account', STRANGER.address])).err).toMatch(/no account that this version serves/);
    expect(existsSync(profile())).toBe(false);
    expect((await guardian(['status', '--account', `${ACCOUNT.slice(0, -1)}E`])).err).toContain('--account');
  });

  it('refuses an endpoint of another chain', async () => {
    const chain = filed([HIGHER]);
    vi.unstubAllGlobals();
    const other = serveAccountChain({}, { chainId: 11155111 });
    expect((await guardian(['freeze', ...WITH_ACCOUNT])).err).toMatch(/endpoint.*chain 11155111.*84532/);
    expect([...chain.sent, ...other.sent]).toEqual([]);
  });

  it('needs an endpoint of its own on a mainnet, and uses the one it is given', async () => {
    const chain = serveAccountChain({}, { chainId: 8453 });
    expect((await guardian(['status', ...WITH_ACCOUNT], { globals: ['--chain', 'base'] })).err).toMatch(/--rpc-url/);
    expect(chain.methods).toEqual([]);
    const { err } = await guardian(['status', ...WITH_ACCOUNT], { globals: ['--chain', 'base', '--rpc-url', 'https://my.node/key'] });
    expect(err).toBe('');
    expect([...chain.urls]).toEqual(['https://my.node/key']);
  });

  it('never shows the address of the endpoint, which can hold a secret', async () => {
    serveAccountChain();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const { out, err } = await guardian(['status', ...WITH_ACCOUNT], { globals: ['--rpc-url', 'https://my.node/secret'] });
    expect(err).toMatch(/endpoint did not answer/);
    expect(out + err).not.toContain('secret');
  });

  it('reads no .env file: the folder of a request can come from the agent', async () => {
    serveAccountChain();
    const folder = mkdtempSync(join(tmpdir(), 'azeth-shared-'));
    writeFileSync(join(folder, '.env'), 'AZETH_TEST_FROM_ENV_FILE=yes\n');
    vi.spyOn(process, 'cwd').mockReturnValue(folder);
    await guardian(['status', ...WITH_ACCOUNT]);
    expect(process.env['AZETH_TEST_FROM_ENV_FILE']).toBeUndefined();
    const { createProgram } = await import('../../src/program.js');
    await createProgram().parseAsync(['status'], { from: 'user' });
    expect(process.env['AZETH_TEST_FROM_ENV_FILE']).toBe('yes');
    delete process.env['AZETH_TEST_FROM_ENV_FILE'];
  });

  it('says when the contracts come from a file and not from this package', async () => {
    serveAccountChain();
    expect((await guardian(['status', ...WITH_ACCOUNT])).out).toMatch(/contracts.*AZETH_CONTRACTS_FILE/i);
    vi.stubEnv('AZETH_CONTRACTS_FILE', '');
    // A chain on which this package knows no deployment
    expect((await guardian(['status', '--profile', 'x', ...WITH_ACCOUNT], { globals: ['--chain', 'base', '--rpc-url', 'https://rpc.example.com'] })).err).toMatch(/not yet deployed on base\b/);
  });

  it.each([
    ['no JSON', '{', /JSON/], ['an unknown contract', `{"baseSepolia":{"factry":"${PAYEE}"}}`, /factry.*no contract/], ['no address', '{"baseSepolia":{"factory":"0x12"}}', /factory/],
    ['an unknown chain', '{"mainnet2":{}}', /mainnet2/],
  ])('refuses a file of contracts with %s', async (_, content, reason) => {
    serveAccountChain();
    vi.stubEnv('AZETH_CONTRACTS_FILE', fileWith(content));
    expect((await guardian(['status', ...WITH_ACCOUNT])).err).toMatch(reason);
  });
});

describe('azeth guardian status and review', () => {
  it('status shows keys, limits, modules, warnings and open changes, needs no key and sends nothing', async () => {
    const chain = filed([HIGHER], { spentUSD: 40n * USD, modules: [ADDRESSES.bridgeModule, PAYEE], guardian: EMERGENCY });
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    const { out, err } = await guardian(['status', ...WITH_ACCOUNT]);
    expect(err).toBe('');
    for (const part of [OWNER.address, EMERGENCY, '$100', '$40', 'BridgeModule', 'NOT REVIEWED', 'this key alone can take all funds', chain.ids[0]!, 'Change the limits']) expect(out).toContain(part);
    expect(chain.sent).toEqual([]);
  });

  it('review shows old and new values, the raw call, and that ordinary wallets cannot read it', async () => {
    const chain = filed([HIGHER]);
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    const { out, err } = await guardian(['review', ...WITH_ACCOUNT]);
    expect(err).toBe('');
    for (const part of ['$100  ->  $200', `Target:  ${ADDRESSES.limitsModule}`, 'Value:  0', `Data:  ${HIGHER.data}`]) expect(out).toContain(part);
    expect(out).toMatch(/ordinary wallet.*unreadable.*source is not published yet/s);
    expect(chain.sent).toEqual([]);
  });

  it('review of a module: address, hash of its code, review status', async () => {
    const chain = filed([accountCall('setModule', [PAYEE, '0x1234', []])], { code: new Map([[PAYEE.toLowerCase(), '0x6001']]) });
    const { out } = await guardian(['review', chain.ids[0]!, ...WITH_ACCOUNT]);
    expect(out).toContain(PAYEE);
    expect(out).toContain('NOT REVIEWED');
    // keccak256 of 0x6001, from cast
    expect(out).toContain('0x309c67890bde4c575dc23d2cc3b5c3a3d599e312e980e9b61b5bc8f3cd87c8bb');
  });

  it('review reads a creation and a payment from a file, and signs nothing', async () => {
    beforeCreation();
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    const creation = await guardian(['review', creationFile()]);
    expect(creation).toMatchObject({ err: '', out: expect.stringContaining(VECTORS.creationDigest) });
    serveAccountChain();
    const payment = await guardian(['review', cosignFile(), ...WITH_ACCOUNT]);
    expect(payment).toMatchObject({ err: '', out: expect.stringContaining('45 USDC') });
    expect(human.questions).toEqual([]);
  });
});

describe('azeth guardian confirm', () => {
  it('confirms exactly the bytes that were filed, after an explicit yes', async () => {
    const chain = filed([HIGHER]);
    const { out, err } = await guardian(['confirm', chain.ids[0]!, ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(err).toBe('');
    expect(chain.sent[0]!.from).toBe(GUARDIAN.address);
    expect(executorCalls(chain)).toEqual([{ functionName: 'confirm', args: [ACCOUNT, HIGHER.target, HIGHER.data, END] }]);
    expect(out).toContain('$100  ->  $200');
  });

  it.each(['no', '', 'y', 'YES please'])('sends nothing for the answer "%s"', async (answer) => {
    const chain = filed([HIGHER]);
    expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: [answer] })).err).toMatch(/Nothing was signed or sent/);
    expect(chain.sent).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('asks which one if several are open, and refuses an identifier that nobody filed', async () => {
    const chain = filed([HIGHER, accountCall('nameGuardian', [PAYEE])]);
    const { err } = await guardian(['confirm', ...WITH_ACCOUNT]);
    for (const id of chain.ids) expect(err).toContain(id);
    expect((await guardian(['confirm', `0x${'12'.repeat(32)}`, ...WITH_ACCOUNT])).err).toMatch(/no open change/i);
    expect(chain.sent).toEqual([]);
  });

  describe('what a human must type again', () => {
    const NAMING = accountCall('nameGuardian', [NEW_KEY.address]);

    it.each([
      ['a new guardian', NAMING, NEW_KEY.address, {}],
      ['a spender', { target: ADDRESSES.limitsModule, data: encodeFunctionData({ abi: LimitsModuleAbi, functionName: 'allowSpender', args: [PAYEE] }) }, PAYEE, {}],
      ['a recipient on another chain', { target: ADDRESSES.bridgeModule, data: encodeFunctionData({ abi: BridgeModuleAbi, functionName: 'setRecipient', args: [0, toBridgeRecipient(PAYEE)] }) }, PAYEE, { modules: [ADDRESSES.bridgeModule] }],
    ] as [string, { target: Hex; data: Hex }, Hex, Partial<ChainState>][])('%s: the right address goes on, any other ends it', async (_, call, address, state) => {
      const chain = filed([call], state);
      const wrong = `${address.slice(0, -1)}${address.endsWith('1') ? '2' : '1'}`.toLowerCase();
      for (const typed of [wrong, address.slice(0, 10), `${address.slice(0, 6)}...${address.slice(-4)}`, '', 'yes']) {
        const { err } = await guardian(['confirm', ...WITH_ACCOUNT], { answers: [typed] });
        expect(err).toMatch(/not the address.*Nothing was signed or sent/s);
        expect(human.questions).toHaveLength(1);
      }
      expect(chain.sent).toEqual([]);
      expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: [address.toLowerCase(), 'yes'] })).err).toBe('');
      expect(chain.sent).toHaveLength(1);
    });

    it('a new emergency address, and whether it is kept apart from the agent and exists on this chain', async () => {
      const chain = filed([accountCall('setEmergencyAddress', [PAYEE])]);
      expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: [EMERGENCY] })).err).toMatch(/not the address/);
      expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: [PAYEE, 'no'] })).err).toMatch(/emergency address.*Nothing was signed or sent/s);
      expect(human.questions[1]).toMatch(/owner key and the emergency address has all funds.*apart from the machine of the agent.*exist on this chain/s);
      expect(chain.sent).toEqual([]);
      expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: [PAYEE, 'yes', 'yes'] })).err).toBe('');
      expect(chain.sent).toHaveLength(1);
    });

    it('a new owner key, whose own signature was checked here', async () => {
      const proof = async (epoch: bigint): Promise<Hex> => {
        const { ownerProofDigest } = await import('@azeth/common');
        return NEW_KEY.sign({ hash: ownerProofDigest({ chainId: 84532, account: ACCOUNT, epoch, newOwner: NEW_KEY.address }) });
      };
      const chain = filed([accountCall('replaceOwner', [NEW_KEY.address, await proof(4n)])], { frozen: true, epoch: 4n });
      const { out, err } = await guardian(['confirm', ...WITH_ACCOUNT], { answers: [NEW_KEY.address, 'yes'] });
      expect(err).toBe('');
      expect(out).toContain('The new key has signed for this account:  no  ->  yes');
      expect(chain.sent).toHaveLength(1);
      // A proof of an earlier epoch
      const stale = filed([accountCall('replaceOwner', [NEW_KEY.address, await proof(3n)])], { frozen: true, epoch: 4n });
      expect((await guardian(['confirm', ...WITH_ACCOUNT])).err).toMatch(/has not signed for this account/);
      expect(stale.sent).toEqual([]);
    });

    it('does not say the address in the question', async () => {
      filed([NAMING]);
      await guardian(['confirm', ...WITH_ACCOUNT], { answers: [''] });
      expect(human.questions[0]).toContain('New guardian');
      expect(human.questions[0]!.toLowerCase()).not.toContain(NEW_KEY.address.slice(2, 10).toLowerCase());
    });
  });

  it('a warning that needs a yes of its own is asked for by its name', async () => {
    const chain = filed([accountCall('unfreeze')], { frozen: true, exitFrom: 1_798_160_000n });
    const refused = await guardian(['confirm', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(refused.out).toContain('This ends the emergency exit');
    expect(refused.err).toContain('Nothing was signed or sent');
    expect(human.questions[0]).toContain('ENDS');
    expect(chain.sent).toEqual([]);
    await guardian(['confirm', ...WITH_ACCOUNT], { answers: ['ENDS', 'yes'] });
    expect(chain.sent).toHaveLength(1);
  });

  it('a trading agent that is not the account is warned about and typed again', async () => {
    const setAgent = { target: TRADE_MODULE, data: encodeFunctionData({ abi: TradeModuleAbi, functionName: 'setAgent', args: [PAYEE, 1_798_200_000] }) };
    const chain = filed([setAgent], { modules: [TRADE_MODULE] });
    const { out } = await guardian(['confirm', ...WITH_ACCOUNT], { answers: [''] });
    expect(out).toContain('It goes on trading after the owner key was replaced');
    expect(chain.sent).toEqual([]);
    await guardian(['confirm', ...WITH_ACCOUNT], { answers: [PAYEE, 'AGENT_NOT_ACCOUNT', 'yes'] });
    expect(chain.sent).toHaveLength(1);
  });

  it.each<[string, { target: Hex; data: Hex }]>([
    ['a payment', { target: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [STRANGER.address, 1n] }) }],
    ['a function of the account that is no change', accountCall('freeze')],
    ['a change with a byte behind it', { ...HIGHER, data: `${HIGHER.data}00` }],
    ['a module we do not know', { target: PAYEE, data: '0x12345678' }],
  ])('refuses a call that cannot be put into words: %s', async (_, call) => {
    const chain = filed([call]);
    for (const args of [['confirm'], ['review'], ['confirm', '--print']]) {
      const { out, err } = await guardian([...args, ...WITH_ACCOUNT]);
      expect(out + err).toMatch(/cannot be put into words/);
      expect(out).not.toContain('Target:');
      expect(exit).toHaveBeenCalledWith(1);
    }
    expect(human.questions).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it('a call named by hand that differs in one byte from the filed one is not filed', async () => {
    const chain = filed([HIGHER]);
    const changed = `${HIGHER.data.slice(0, -1)}1`;
    const { err } = await guardian(['confirm', '--target', HIGHER.target, '--data', changed, '--expiry', String(END), ...WITH_ACCOUNT]);
    expect(err).toMatch(/not filed now/);
    expect(chain.sent).toEqual([]);
    await guardian(['confirm', '--target', HIGHER.target, '--data', HIGHER.data, '--expiry', String(END), ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(chain.sent).toHaveLength(1);
  });

  it('a call named by hand needs its end too, as whole seconds', async () => {
    const chain = filed([HIGHER]);
    const call = ['--target', HIGHER.target, '--data', HIGHER.data];
    for (const args of [call, ['--expiry', String(END)], ...['0', '-1', '1.5', '0x6b2e', '9999999999999999', 'tomorrow', ''].map((end) => [...call, `--expiry=${end}`])]) {
      for (const name of ['confirm', 'review']) {
        expect((await guardian([name, ...args, ...WITH_ACCOUNT])).err).toMatch(/--expiry|--data/);
        expect(exit).toHaveBeenCalledWith(1);
      }
    }
    expect(human.questions).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  describe('until when it can be confirmed', () => {
    it('is shown by review and confirm, in words and in the seconds that name the proposal', async () => {
      const chain = filed([HIGHER]);
      expect((await guardian(['review', ...WITH_ACCOUNT])).out).toContain(`Can be confirmed until:  ${END_TEXT}`);
      expect((await guardian(['confirm', ...WITH_ACCOUNT], { answers: ['yes'] })).out).toContain(`Can be confirmed until:  ${END_TEXT}`);
      expect(chain.sent).toHaveLength(1);
    });

    it('the same change filed twice is two proposals: one has to be named, and exactly that one is confirmed', async () => {
      const chain = filed([HIGHER, HIGHER]);
      const { err } = await guardian(['confirm', ...WITH_ACCOUNT]);
      for (const part of [...chain.ids, '23:10:00', '23:10:01']) expect(err).toContain(part);
      await guardian(['confirm', chain.ids[1]!, ...WITH_ACCOUNT], { answers: ['yes'] });
      expect(executorCalls(chain)).toEqual([{ functionName: 'confirm', args: [ACCOUNT, HIGHER.target, HIGHER.data, END + 1n] }]);
    });

    it('an old end does not answer the same change filed again', async () => {
      const chain = filed([HIGHER]);
      chain.state.confirmedChanges = 1;
      chain.file(HIGHER.target, HIGHER.data, END + 5n);
      const named = (end: bigint) => ['confirm', '--target', HIGHER.target, '--data', HIGHER.data, '--expiry', String(end), ...WITH_ACCOUNT];
      expect((await guardian(named(END))).err).toMatch(/not filed now with this end/);
      expect(human.questions).toEqual([]);
      expect(chain.sent).toEqual([]);
      await guardian(named(END + 5n), { answers: ['yes'] });
      expect(chain.sent).toHaveLength(1);
    });

    it('one whose time is over is refused', async () => {
      const chain = filed([HIGHER]);
      chain.state.now = END + 1n;
      expect((await guardian(['confirm', chain.ids[0]!, ...WITH_ACCOUNT])).err).toMatch(/72 hours of this proposal are over/);
      expect(chain.sent).toEqual([]);
    });
  });

  describe('a file from the owner side', () => {
    const text = (chain: ServedChain, change: Record<string, unknown> = {}, chainId = 84532): string => {
      const { target, data } = HIGHER;
      const whole = JSON.parse(proposalToText({ account: ACCOUNT, id: chain.proposalId(target, data, END), target, data, expiry: END }, chainId)) as object;
      return fileWith(JSON.stringify({ ...whole, ...change }));
    };

    it('names the change for an endpoint that serves no events, and is only a question to the chain', async () => {
      const chain = filed([HIGHER]);
      chain.state.logs = [];
      expect((await guardian(['confirm', ...WITH_ACCOUNT])).err).toMatch(/no open change/);
      expect(await guardian(['review', text(chain), ...WITH_ACCOUNT])).toMatchObject({ err: '', out: expect.stringContaining('$100  ->  $200') });
      // What it says about itself is not shown: the identifier comes from the contract
      const { out } = await guardian(['confirm', text(chain, { id: `0x${'12'.repeat(32)}` }), ...WITH_ACCOUNT], { answers: ['yes'] });
      expect(out).toContain(chain.ids[0]!);
      expect(out).not.toContain('12'.repeat(32));
      expect(executorCalls(chain)).toEqual([{ functionName: 'confirm', args: [ACCOUNT, HIGHER.target, HIGHER.data, END] }]);
    });

    it.each<[string, Record<string, unknown>, RegExp, number?]>([
      ['without its end', { expiry: undefined }, /does not say until when.*File the change again/],
      ['with another end', { expiry: String(END + 1n) }, /not filed now with this end/],
      ['with an end that is no time', { expiry: '9999999999999999' }, /expiry/],
      ['of another account', { account: PAYEE }, new RegExp(`${PAYEE}.*not.*${ACCOUNT}`, 's')],
      ['of another chain', {}, /chain 8453/, 8453],
      ['with a field nobody would hear of', { note: 'it is fine' }, /does not know/],
    ])('refuses one %s, and asks nothing', async (_, change, reason, chainId) => {
      const chain = filed([HIGHER]);
      for (const name of ['review', 'confirm']) {
        expect((await guardian([name, text(chain, change, chainId), ...WITH_ACCOUNT])).out + plain(errors)).toMatch(reason);
        if (name === 'confirm') expect(exit).toHaveBeenCalledWith(1);
      }
      expect(human.questions).toEqual([]);
      expect(chain.sent).toEqual([]);
    });

    it('does not repeat what is in a wrong file, and takes no second way to name a change beside it', async () => {
      const chain = filed([HIGHER]);
      const { out, err } = await guardian(['confirm', fileWith(KEYS.owner), ...WITH_ACCOUNT]);
      expect(err).toMatch(/no valid proposal/);
      expect(out + err).not.toContain('1111');
      expect((await guardian(['confirm', text(chain), '--target', HIGHER.target, '--data', HIGHER.data, '--expiry', String(END), ...WITH_ACCOUNT])).err).toContain('--target');
      expect(chain.sent).toEqual([]);
    });
  });

  it('refuses one that has ended, and asks nothing', async () => {
    const chain = filed([HIGHER]);
    chain.state.epoch = 9n;
    expect((await guardian(['confirm', chain.ids[0]!, ...WITH_ACCOUNT])).err).toMatch(/not filed now/);
    expect(human.questions).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it('starts again if the account changed while the human was reading', async () => {
    const chain = filed([HIGHER]);
    const { ask } = await import('../../src/utils/prompt.js');
    vi.mocked(ask).mockImplementationOnce(async () => {
      chain.state.limits = { ...chain.state.limits, dailyUSD: USD };
      return 'yes';
    });
    expect((await guardian(['confirm', ...WITH_ACCOUNT])).err).toMatch(/changed while you were reading/);
    expect(chain.sent).toEqual([]);
  });

  it('lists what a removed module can still take', async () => {
    const chain = filed([accountCall('removeModule', [ADDRESSES.bridgeModule, '0x'])], {
      modules: [ADDRESSES.bridgeModule], allowances: new Map([[`${USDC}|${ADDRESSES.bridgeModule}`.toLowerCase(), 3_000_000n]]),
    });
    const { out } = await guardian(['confirm', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(chain.sent).toHaveLength(1);
    expect(out).toMatch(/3 USDC.*azeth limits revoke/s);
  });

  it('--print gives the call for the interface of a multisig and needs no key, but the address is still typed', async () => {
    const chain = filed([accountCall('nameGuardian', [PAYEE])]);
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    expect((await guardian(['confirm', '--print', ...WITH_ACCOUNT], { answers: ['0x12'] })).out).not.toContain('Data for');
    const { out, err } = await guardian(['confirm', '--print', ...WITH_ACCOUNT], { answers: [PAYEE] });
    expect(err).toBe('');
    const data = /Call for the guardian's own interface[\s\S]*?Data: {2}(0x[0-9a-f]+)/.exec(out)![1] as Hex;
    expect(decodeFunctionData({ abi: GuardianExecutorAbi, data })).toEqual({ functionName: 'confirm', args: [ACCOUNT, ACCOUNT, accountCall('nameGuardian', [PAYEE]).data, END] });
    expect(out).toMatch(/unreadable/);
    expect(out).toMatch(/answers this proposal only.*2026-12-24 23:10:00 UTC/s);
    expect(out).not.toMatch(/has no end/);
    expect(chain.sent).toEqual([]);
  });
});

describe('azeth guardian sign-creation', () => {
  it('gives the signature that the factory accepted, after the addresses were typed again', async () => {
    beforeCreation();
    const { out, err } = await guardian(['sign-creation', creationFile()], { answers: [...CREATION_ADDRESSES, ...await recipients(), 'yes', 'yes'] });
    expect(err).toBe('');
    expect(out).toContain(VECTORS.guardianSignature);
    for (const part of [ACCOUNT, '$0  ->  $10', 'Install the BridgeModule', 'no external audit', '--guardian-signature']) expect(out).toContain(part);
    // The account was computed here, so it can be pinned
    expect(JSON.parse(readFileSync(join(home, '.azeth', 'guardian', 'default.json'), 'utf-8')).account).toBe(ACCOUNT);
  });

  /** Recipients of the bridge in the vector, as far as they are other addresses. */
  async function recipients(): Promise<string[]> {
    const { guardian: side } = await import('@azeth/sdk');
    const { ctx } = beforeCreation();
    const review = await side.reviewCreation(ctx, creationVector());
    return [...new Set(review.changes.flatMap((c) => c.retype.map((r) => r.address)))].filter((a) => !CREATION_ADDRESSES.includes(a));
  }

  it('asks for every other address that gets money or power too: recipient of the bridge, spender', async () => {
    const chain = beforeCreation();
    const prepared = await prepareAccount(chain.owner, {
      guardian: GUARDIAN.address, emergencyAddress: EMERGENCY, spenders: [STRANGER.address], bridge: { recipients: [{ chain: 'ethereumSepolia', recipient: PAYEE }] },
    });
    if (prepared.exists) throw new Error('the account exists');
    const file = fileWith(creationRequestToText(prepared.request));
    const right = [...CREATION_ADDRESSES, STRANGER.address, PAYEE];
    expect(await guardian(['sign-creation', file], { answers: [...right, 'yes', 'yes'] })).toMatchObject({ err: '', out: expect.stringContaining('Signed') });
    expect(human.questions[2]).toContain('Spender');
    expect(human.questions[3]).toContain('Recipient on Ethereum Sepolia');
    for (const wrong of [2, 3]) {
      const answers = right.map((a, i) => (i === wrong ? EMERGENCY : a)).slice(0, wrong + 1);
      expect((await guardian(['sign-creation', file, '--profile', `p${wrong}`], { answers })).err).toMatch(/not the address/);
    }
  });

  it('asks whether the emergency address is kept apart from the agent and exists on this chain, and signs nothing without a yes', async () => {
    const others = await recipients();
    beforeCreation();
    const { out, err } = await guardian(['sign-creation', creationFile()], { answers: [...CREATION_ADDRESSES, ...others, 'no'] });
    expect(human.questions.at(-1)).toMatch(/one hour after the start of an exit.*apart from the machine of the agent.*exist on this chain/s);
    expect(err).toMatch(/Nothing was signed or sent/);
    expect(out).not.toContain(VECTORS.guardianSignature.slice(0, 20));
  });

  it.each([0, 1])('refuses if address %i is typed wrong, and shows no signature', async (wrong) => {
    beforeCreation();
    const answers = CREATION_ADDRESSES.map((a, i) => (i === wrong ? PAYEE : a)).slice(0, wrong + 1);
    const { out, err } = await guardian(['sign-creation', creationFile()], { answers });
    expect(err).toMatch(/not the address/);
    expect(out).not.toContain(VECTORS.guardianSignature.slice(0, 20));
    expect(readdirSync(home)).not.toContain('.azeth');
  });

  it.each<[string, (r: ReturnType<typeof creationVector>) => void, RegExp]>([
    ['another limit', (r) => { r.config.limits.dailyUSD += 1n; }, /has not signed this request|gives/],
    ['another account', (r) => { r.account = PAYEE; }, /this configuration gives/],
    ['another chain', (r) => { r.chainId = 8453; }, /for chain 8453/],
    ['another factory', (r) => { r.factory = PAYEE; }, /factory/],
    ['a time that is over', (r) => { r.deadline = 1n; }, /time of this request is over/],
    ['a changed signature', (r) => { r.ownerSignature = `0x${r.ownerSignature.slice(2, -4)}${r.ownerSignature.slice(-4, -2) === '00' ? '11' : '00'}1b`; }, /has not signed/],
    ['settings nobody can read', (r) => { r.config.modules = [{ ...r.config.modules[0]!, settings: `${r.config.modules[0]!.settings}00` }]; }, /cannot be put into words/],
  ])('refuses a request with %s', async (_, change, reason) => {
    beforeCreation();
    const { out, err } = await guardian(['sign-creation', creationFile(change)]);
    expect(err).toMatch(reason);
    expect(human.questions).toEqual([]);
    expect(out).not.toMatch(/0x[0-9a-f]{130}\b/);
  });

  it('refuses a file that is no request without repeating it, a missing file, and the account of another profile', async () => {
    beforeCreation();
    for (const content of [KEYS.owner, '{}', '[]', JSON.stringify({ ...creationVector(), config: 1 }, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))]) {
      const { out, err } = await guardian(['sign-creation', fileWith(content)]);
      expect(err).not.toBe('');
      expect(out + err).not.toContain('1111');
    }
    expect((await guardian(['sign-creation', '/does/not/exist'])).err).toContain('/does/not/exist');
    expect((await guardian(['sign-creation', creationFile(), '--account', PAYEE])).err).toMatch(/not .*account/);
  });

  it('says in words that an empty account starts with nothing', async () => {
    beforeCreation();
    const request = { ...creationVector(), kind: 'empty' as const };
    const { emptyCreationTypedData } = await import('@azeth/common');
    const typed = emptyCreationTypedData({ config: request.config, nonce: request.nonce, deadline: request.deadline, chainId: request.chainId, factory: request.factory });
    expect(hashTypedData(typed)).toBe(VECTORS.emptyCreationDigest);
    request.ownerSignature = await OWNER.signTypedData(typed);
    const { out, err } = await guardian(['sign-creation', fileWith(creationRequestToText(request))], { answers: [...CREATION_ADDRESSES, 'yes', 'yes'] });
    expect(err).toBe('');
    expect(out).toMatch(/EMPTY account.*nothing but its three addresses/s);
    expect(out).toMatch(/It does NOT get/);
    expect(out).toContain(await GUARDIAN.signTypedData(typed));
  });

  it('--print gives a guardian that is a contract what to sign, and asks for its address too', async () => {
    beforeCreation();
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    const others = await recipients();
    beforeCreation();
    const { out, err } = await guardian(['sign-creation', creationFile(), '--print'], { answers: [OWNER.address, GUARDIAN.address, EMERGENCY, ...others, 'yes'] });
    expect(err).toBe('');
    expect(out).toContain(VECTORS.creationDigest);
    const typed = JSON.parse(/^\{[\s\S]*^\}/m.exec(out)![0]) as Parameters<typeof hashTypedData>[0];
    expect(hashTypedData(typed)).toBe(VECTORS.creationDigest);
  });
});

describe('azeth guardian cosign', () => {
  it('signs one payment whose recipient was typed again', async () => {
    const chain = serveAccountChain();
    const { out, err } = await guardian(['cosign', cosignFile(), ...WITH_ACCOUNT], { answers: [PAYEE, 'yes'] });
    expect(err).toBe('');
    expect(out).toContain(VECTORS.cosignature.guardianSignature);
    for (const part of ['45 USDC', PAYEE, '$45', 'azeth cosign complete']) expect(out).toContain(part);
    expect(chain.sent).toEqual([]);
  });

  it.each<[string, (r: ReturnType<typeof cosignatureVector>) => void, RegExp, Partial<ChainState>?]>([
    ['one changed byte', (r) => { r.userOperation.callData = `0x${r.userOperation.callData.slice(2, 20)}${r.userOperation.callData[20] === '0' ? '1' : '0'}${r.userOperation.callData.slice(21)}`; }, /not signed|over|words/],
    ['a higher fee', (r) => { r.userOperation.maxFeePerGas += 1n; }, /has not signed/],
    ['another chain', (r) => { r.chainId = 5042002; }, /for chain 5042002/],
    ['another account than the pinned one', (r) => { r.account = PAYEE; r.userOperation.sender = PAYEE; }, new RegExp(`${PAYEE}.*not.*${ACCOUNT}`, 's')],
    ['another sender than it names', (r) => { r.userOperation.sender = PAYEE; }, /not from the account|no account/],
    ['an account that began a new epoch', () => undefined, /new epoch/, { epoch: 7n }],
    ['a frozen account', () => undefined, /frozen/, { frozen: true }],
    ['a payment above the limits of both keys', () => undefined, /above the limits for both signatures/, { spentUSD: 480n * USD }],
  ])('refuses %s, asks nothing and shows no signature', async (_, change, reason, state = {}) => {
    serveAccountChain({ accounts: new Set([ACCOUNT.toLowerCase(), PAYEE.toLowerCase()]), ...state });
    const { out, err } = await guardian(['cosign', cosignFile(change), ...WITH_ACCOUNT]);
    expect(err).toMatch(reason);
    expect(human.questions).toEqual([]);
    expect(out).not.toMatch(/0x[0-9a-f]{130}\b/);
  });

  /** A request that the owner key signed for another call. */
  async function requestFor(chain: ServedChain, call: { to: Hex; data: Hex }): Promise<string> {
    const { now } = chain.state;
    const { request } = await prepareCosignature(chain.owner, {
      account: ACCOUNT, call: { ...call, value: 0n },
      prepare: async (c, nonce) => ({
        sender: ACCOUNT, nonce, callData: encodeOperationCallData(c, { validAfter: now - 60n, validUntil: now + 1_740n }), callGasLimit: 200_000n, verificationGasLimit: 250_000n,
        preVerificationGas: 60_000n, maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n, signature: '0x',
      }),
    });
    return fileWith(cosignatureRequestToText(request));
  }

  it('a token nobody knows is typed again too, and its name cannot play with the terminal', async () => {
    const token = STRANGER.address;
    const chain = serveAccountChain();
    chain.state.tokens = [...chain.state.tokens, { ...chain.state.tokens[1]!, token }];
    chain.state.answers = { decimals: () => 12, symbol: () => 'USDC\u001b[2K\u202e' };
    const file = await requestFor(chain, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [PAYEE, 45n * 10n ** 6n] }) });
    const { out, err } = await guardian(['cosign', file, ...WITH_ACCOUNT], { answers: [PAYEE, token, 'yes'] });
    expect(err).toBe('');
    expect(out).toMatch(/does not know the token/);
    expect(out).toMatch(/what this token calls itself/);
    expect(lines.join('')).not.toMatch(/\u001b\[2K|\u202e/);
    expect((await guardian(['cosign', file, ...WITH_ACCOUNT], { answers: [PAYEE, USDC] })).err).toMatch(/not the address/);
  });

  it('an allowance is called one, and money of somebody else is named', async () => {
    const chain = serveAccountChain();
    const approve = await requestFor(chain, { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [PAYEE, 45_000_000n] }) });
    expect((await guardian(['cosign', approve, ...WITH_ACCOUNT], { answers: [PAYEE, 'yes'] })).out).toMatch(/Allows to take: {2}45 USDC[\s\S]*at any later time/);
    const from = await requestFor(chain, { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [STRANGER.address, PAYEE, 45_000_000n] }) });
    expect((await guardian(['cosign', from, ...WITH_ACCOUNT], { answers: [PAYEE, STRANGER.address, 'yes'] })).out).toContain(`Out of:  ${STRANGER.address}`);
  });

  it('refuses if the recipient is typed wrong', async () => {
    serveAccountChain();
    const { out, err } = await guardian(['cosign', cosignFile(), ...WITH_ACCOUNT], { answers: [EMERGENCY] });
    expect(err).toMatch(/not the address/);
    expect(out).not.toContain(VECTORS.cosignature.guardianSignature.slice(0, 20));
  });
});

describe('azeth guardian freeze, evacuate, cancel-exit, accept', () => {
  it('freeze acts at once, without a question', async () => {
    const chain = serveAccountChain();
    const { out, err } = await guardian(['freeze', ...WITH_ACCOUNT]);
    expect(err).toBe('');
    expect(executorCalls(chain)).toEqual([{ functionName: 'freeze', args: [ACCOUNT] }]);
    expect(out).toMatch(/only both keys/i);
  });

  /** Moves the whole balance of what a call names, as the contract does. */
  function moving(state: Partial<ChainState> = {}): ServedChain {
    const chain = serveAccountChain(state);
    chain.state.onSend = ({ data }) => {
      const { args } = decodeFunctionData({ abi: GuardianExecutorAbi, data });
      const token = (args as readonly Hex[])[1]!;
      const holders = token === zeroAddress ? chain.state.native : chain.state.balances.get(token.toLowerCase())!;
      const amount = holders.get(ACCOUNT.toLowerCase())!;
      holders.set(ACCOUNT.toLowerCase(), 0n);
      return [{
        address: ADDRESSES.guardianExecutor, data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
        topics: encodeEventTopics({ abi: GuardianExecutorAbi, eventName: 'Moved', args: { account: ACCOUNT, token, to: EMERGENCY } }) as Hex[],
      }];
    };
    return chain;
  }

  it('evacuate sends everything to the registered address after a yes', async () => {
    const chain = moving();
    expect((await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['no'] })).err).toMatch(/Nothing was signed or sent/);
    expect(chain.sent).toEqual([]);
    const { out, err } = await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(err).toBe('');
    expect(chain.sent).toHaveLength(2);
    for (const part of [EMERGENCY, '1000 USDC', '0.05 ETH', 'The account is frozen', 'Everything that is known has left']) expect(out).toContain(part);
    expect(out).not.toContain('Still there');
    expect(exit).not.toHaveBeenCalled();
  });

  /** An account that has bought a token which only its trade module lists. */
  const BOUGHT = STRANGER.address;
  const traded = (state: Partial<ChainState> = {}) => {
    const chain = moving({ modules: [TRADE_MODULE], ...state });
    chain.state.balances.set(BOUGHT.toLowerCase(), new Map([[ACCOUNT.toLowerCase(), 7n]]));
    // As far as the account and its trade module say it
    chain.state.answers['getTokens'] = (_, address) => (address === TRADE_MODULE ? [{ ...chain.state.tokens[1]!, token: BOUGHT }] : chain.state.tokens);
    return chain;
  };

  it('evacuate takes a token the account has bought too, and says which tokens it looked for', async () => {
    const chain = traded();
    const { out, err } = await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(err).toBe('');
    expect(executorCalls(chain).map(({ args }) => args[1])).toEqual([USDC, BOUGHT, zeroAddress]);
    expect(out).toContain(`7 of the smallest unit of ${BOUGHT}`);
    expect(out).toMatch(/its trade module lists.*none of them names stays there.*--token/s);
    // And in the calls for a contract
    const printed = traded();
    const { out: calls } = await guardian(['evacuate', '--print', ...WITH_ACCOUNT]);
    expect([...calls.matchAll(/^ +Data: {2}(0x[0-9a-f]+)$/gm)].map((m) => decodeFunctionData({ abi: GuardianExecutorAbi, data: m[1] as Hex }).args![1])).toEqual([USDC, BOUGHT, zeroAddress]);
    expect(calls).toMatch(/its trade module lists.*none of them names stays there/s);
    expect(printed.sent).toEqual([]);
  });

  it('--token names a further token that nobody lists, for the transactions and for the printed calls', async () => {
    const unlisted = () => {
      const chain = moving();
      chain.state.balances.set(BOUGHT.toLowerCase(), new Map([[ACCOUNT.toLowerCase(), 7n]]));
      return chain;
    };
    unlisted();
    expect((await guardian(['evacuate', '--print', ...WITH_ACCOUNT])).out).not.toContain(BOUGHT.slice(2).toLowerCase());
    expect((await guardian(['evacuate', '--print', '--token', BOUGHT, ...WITH_ACCOUNT])).out).toContain(BOUGHT.slice(2).toLowerCase());
    const chain = unlisted();
    await guardian(['evacuate', '--token', BOUGHT, ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(executorCalls(chain).map(({ args }) => args[1])).toEqual([USDC, BOUGHT, zeroAddress]);
  });

  it('evacuate looks once more at the end: what arrived meanwhile is named, and the command does not end as done', async () => {
    const chain = moving();
    const move = chain.state.onSend;
    chain.state.onSend = (tx) => {
      const logs = move(tx);
      // A trade that was under way pays its result after everything was sent
      if (chain.state.native.get(ACCOUNT.toLowerCase()) === 0n) chain.state.balances.get(USDC.toLowerCase())!.set(ACCOUNT.toLowerCase(), 3_000_000n);
      return logs;
    };
    const { out, err } = await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(out).toMatch(/Still there[\s\S]*3 USDC.*arrived after the rest was sent/);
    expect(out).toContain('The account is frozen');
    expect(out).not.toContain('Everything that is known has left');
    expect(err).toMatch(/Run this again/);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('evacuate goes on past a token that refuses, and names it with the reason', async () => {
    const chain = traded({ refuses: ({ data }) => (data.toLowerCase().includes(BOUGHT.slice(2).toLowerCase()) ? new Error('execution reverted') : undefined) });
    const { out, err } = await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(chain.sent).toHaveLength(2);
    expect(out).toMatch(new RegExp(`Still there[\\s\\S]*7 of the smallest unit of ${BOUGHT}.*refuses this call`));
    expect(err).toMatch(/Run this again/);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('evacuate reads no list of the agent and no price, so neither can hold it up', async () => {
    const chain = moving();
    chain.state.answers = { getTokens: () => { throw new Error('execution reverted'); }, getLimits: () => { throw new Error('execution reverted'); } };
    const { out, err } = await guardian(['evacuate', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(chain.sent).toHaveLength(2);
    // But it says that it does not know everything
    expect(out).toMatch(/Not every list of tokens could be read: the limits contract/);
    expect(out).not.toContain('Everything that is known has left');
    expect(err).toMatch(/--token/);
    expect(exit).toHaveBeenCalledWith(1);
    const { out: printed } = await guardian(['evacuate', '--print', '--token', USDC, ...WITH_ACCOUNT]);
    expect(printed).toMatch(/Not every list of tokens could be read: the limits contract/);
  });

  it('evacuate --print gives one call for each token that is there', async () => {
    const chain = serveAccountChain();
    const { out } = await guardian(['evacuate', '--print', ...WITH_ACCOUNT]);
    const calls = [...out.matchAll(/^ +Data: {2}(0x[0-9a-f]+)$/gm)].map((m) => decodeFunctionData({ abi: GuardianExecutorAbi, data: m[1] as Hex }));
    expect(calls).toEqual([{ functionName: 'evacuate', args: [ACCOUNT, USDC] }, { functionName: 'evacuate', args: [ACCOUNT, zeroAddress] }]);
    expect(out).toMatch(/1 of 2\): USDC[\s\S]*2 of 2\): ETH[\s\S]*run this again: it prints calls for what is still there/);
    expect(chain.sent).toEqual([]);
  });

  it('evacuate --print on Arc gives one call, because the native currency is USDC', async () => {
    const usdc = TOKENS.arcTestnet.USDC;
    vi.stubEnv('AZETH_CONTRACTS_FILE', fileWith(JSON.stringify({ arcTestnet: VECTORS.addresses })));
    serveAccountChain({ balances: new Map([[usdc.toLowerCase(), new Map([[ACCOUNT.toLowerCase(), 50_000n]])], [USDC.toLowerCase(), new Map()]]) }, { chainId: 5042002 });
    const { out, err } = await guardian(['evacuate', '--print', ...WITH_ACCOUNT], { globals: ['--chain', 'arcTestnet'] });
    expect(err).toBe('');
    const calls = [...out.matchAll(/^ +Data: {2}(0x[0-9a-f]+)$/gm)].map((m) => decodeFunctionData({ abi: GuardianExecutorAbi, data: m[1] as Hex }).args);
    expect(calls).toEqual([[ACCOUNT, usdc]]);
  });

  it('cancel-exit says first that it is the only one', async () => {
    const chain = serveAccountChain({ exitFrom: 1_798_160_000n, frozen: true });
    const { out } = await guardian(['cancel-exit', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(out).toContain('the only exit you can cancel alone');
    expect(executorCalls(chain)).toEqual([{ functionName: 'cancelExit', args: [ACCOUNT, 1_798_160_000n] }]);
    expect(out).toMatch(/Cancelled: {2}the exit of 2026-12-25 00:53:20 UTC/);
  });

  it('cancel-exit --print names the exit it answers', async () => {
    serveAccountChain({ exitFrom: 1_798_160_000n, frozen: true });
    const { out } = await guardian(['cancel-exit', '--print', ...WITH_ACCOUNT]);
    expect(decodeFunctionData({ abi: GuardianExecutorAbi, data: /Data: {2}(0x[0-9a-f]+)/.exec(out)![1] as Hex })).toEqual({ functionName: 'cancelExit', args: [ACCOUNT, 1_798_160_000n] });
    expect(out).toMatch(/ends the exit of 2026-12-25 00:53:20 UTC only/);
  });

  it.each([['freeze'], ['evacuate']])('%s --print says that such a signature has no end', async (name) => {
    serveAccountChain();
    expect((await guardian([name, '--print', ...WITH_ACCOUNT])).out).toMatch(/has no end.*send it.*later.*use it up at the contract/s);
  });

  it('cancel-exit refuses a second one and one that was never started, and asks nothing', async () => {
    const contested = serveAccountChain({ exitFrom: 1_798_160_000n, contested: true });
    expect((await guardian(['cancel-exit', ...WITH_ACCOUNT])).err).toMatch(/cancelled an exit of this account already/);
    const none = serveAccountChain();
    expect((await guardian(['cancel-exit', ...WITH_ACCOUNT])).err).toMatch(/No exit was started/);
    for (const args of [['cancel-exit', '--print', ...WITH_ACCOUNT]]) expect((await guardian(args)).out).not.toContain('Data:');
    expect(human.questions).toEqual([]);
    expect([...contested.sent, ...none.sent]).toEqual([]);
  });

  it('accept takes over from the address that was named', async () => {
    vi.stubEnv('AZETH_GUARDIAN_KEY', KEYS.stranger);
    const chain = serveAccountChain({ namedGuardian: STRANGER.address, emergencyAddress: GUARDIAN.address });
    const { out, err } = await guardian(['accept', ...WITH_ACCOUNT], { answers: ['yes'] });
    expect(err).toBe('');
    expect(out).toMatch(/emergency address.*key of the old guardian/s);
    expect(out).toContain('Keep a key that is replaced');
    expect(chain.sent.map(({ to, data }) => [to.toLowerCase(), decodeFunctionData({ abi: AzethAccountAbi, data }).functionName])).toEqual([[ACCOUNT.toLowerCase(), 'acceptGuardian']]);
  });

  it('accept says when the naming is gone, and refuses another key', async () => {
    const gone = serveAccountChain();
    expect((await guardian(['accept', ...WITH_ACCOUNT])).err).toMatch(/Nobody is named.*withdraws a naming/s);
    const other = serveAccountChain({ namedGuardian: STRANGER.address });
    expect((await guardian(['accept', ...WITH_ACCOUNT])).err).toMatch(new RegExp(`named is ${STRANGER.address}, not this key`));
    expect(human.questions).toEqual([]);
    expect([...gone.sent, ...other.sent]).toEqual([]);
  });

  it.each(['freeze', 'cancel-exit', 'accept'])('%s --print needs no key and sends nothing', async (name) => {
    const chain = serveAccountChain({ exitFrom: name === 'cancel-exit' ? 1_798_160_000n : 0n, namedGuardian: PAYEE });
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    const { out, err } = await guardian([name, '--print', ...WITH_ACCOUNT]);
    expect(err).toBe('');
    expect(out).toMatch(/Value: {2}0\n +Data: {2}0x[0-9a-f]{8}/);
    expect(chain.sent).toEqual([]);
  });
});

it('has exactly these commands', async () => {
  const { guardianCommand } = await import('../../src/commands/guardian.js');
  expect(guardianCommand.commands.map((c) => c.name()).sort()).toEqual(['accept', 'cancel-exit', 'confirm', 'cosign', 'evacuate', 'freeze', 'review', 'sign-creation', 'status']);
});
