import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { decodeAbiParameters, decodeFunctionData, encodeEventTopics, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_SETTINGS_PARAMETERS, defaultAccountTokens } from '@azeth/common';
import { AzethFactoryAbi } from '@azeth/common/abis';
import { creationRequestToText, guardian, parseCreationRequest } from '@azeth/sdk';
import { ACCOUNT, ADDRESSES, EMERGENCY, GUARDIAN, OWNER, PAYEE, USD, VECTORS, creationVector } from '../../../sdk/test/fixtures/account-chain.js';
import { serveAccountChain } from '../fixtures/account-rpc.js';
import { useCli } from '../fixtures/cli.js';

vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const cli = useCli();
/** A chain on which the account does not exist yet. */
const newChain = () => serveAccountChain({ accounts: new Set() });
const KEYS = ['--guardian', GUARDIAN.address, '--emergency-address', EMERGENCY];
const init = (...args: string[]) => cli.run('init', '--out', cli.file('request.json'), ...args);
const written = () => parseCreationRequest(readFileSync(cli.file('request.json'), 'utf-8'));

describe('azeth init, step 1: the request for the guardian', () => {
  it('writes a request that the guardian\'s side accepts, and sends nothing', async () => {
    const chain = newChain();
    const { out, err } = await init(...KEYS);
    expect(err).toBe('');
    expect(chain.sent).toEqual([]);
    const review = await guardian.reviewCreation(chain.ctx, readFileSync(cli.file('request.json'), 'utf-8'));
    expect(review).toMatchObject({ valid: true, owner: OWNER.address, guardian: GUARDIAN.address, emergencyAddress: EMERGENCY });
    for (const part of [review.account, 'it does not exist yet', 'Nothing was sent', 'azeth guardian sign-creation', '--guardian-signature']) expect(out).toContain(part);
    expect(out).toMatch(/owner key and the emergency address has all funds.*kept apart from the machine of the agent.*exist on this chain/s);
  });

  it('gives the default limits, tokens and no module unless flags say otherwise', async () => {
    newChain();
    await init(...KEYS);
    expect(written().config).toMatchObject({
      limits: { maxPaymentUSD: 100n * USD, dailyUSD: 1000n * USD, guardianMaxPaymentUSD: 500n * USD, guardianDailyUSD: 5000n * USD },
      tokens: defaultAccountTokens('baseSepolia'), modules: [], spenders: [],
    });
  });

  it('applies sub-dollar and fractional limits exactly, five times as much with both keys', async () => {
    newChain();
    await init(...KEYS, '--max-tx', '0.05', '--daily-limit', '1.5', '--gas-budget', '0.001');
    expect(written().config.limits).toEqual({
      maxPaymentUSD: 5n * 10n ** 16n, dailyUSD: 15n * 10n ** 17n, guardianMaxPaymentUSD: 25n * 10n ** 16n, guardianDailyUSD: 75n * 10n ** 17n, gasBudgetWei: 10n ** 15n,
    });
  });

  it.each(['abc', '1.5abc', '0', '0.0000001'])('rejects --max-tx %s before anything is written', async (value) => {
    newChain();
    const { err, code } = await init(...KEYS, '--max-tx', value);
    expect(err).toMatch(/max-?tx|maxPaymentUSD/i);
    expect(code).toBe(1);
    expect(existsSync(cli.file('request.json'))).toBe(false);
  });

  it.each<[string, string[], RegExp]>([
    ['no guardian', ['--emergency-address', EMERGENCY], /--guardian.*another device/],
    ['no emergency address', ['--guardian', GUARDIAN.address], /--emergency-address/],
    ['the owner key as the guardian', ['--guardian', OWNER.address, '--emergency-address', EMERGENCY], /guardian is the owner key/],
    ['the owner key as the emergency address', ['--guardian', GUARDIAN.address, '--emergency-address', OWNER.address], /emergency address is the owner key/],
    ['a guardian that is no address', ['--guardian', '0xBAD', '--emergency-address', EMERGENCY], /--guardian/],
  ])('%s is an error; nothing stands in for it', async (_, args, reason) => {
    const chain = newChain();
    const { err, code } = await init(...args);
    expect(err).toMatch(reason);
    expect(code).toBe(1);
    expect(chain.methods).toEqual([]);
    expect(existsSync(cli.file('request.json'))).toBe(false);
  });

  it('takes the emergency address from its variable, and fails if that is wrong', async () => {
    newChain();
    vi.stubEnv('AZETH_EMERGENCY_ADDRESS', '0x1234');
    expect((await init('--guardian', GUARDIAN.address)).err).toContain('AZETH_EMERGENCY_ADDRESS');
    vi.stubEnv('AZETH_EMERGENCY_ADDRESS', EMERGENCY);
    expect((await init('--guardian', GUARDIAN.address)).err).toBe('');
    expect(written().config.emergencyAddress).toBe(EMERGENCY);
  });

  it('never uses a guardian\'s key: it says so and goes on without it', async () => {
    newChain();
    vi.stubEnv('AZETH_GUARDIAN_KEY', `0x${'22'.repeat(32)}`);
    const { err, out } = await init('--emergency-address', EMERGENCY);
    expect(err).toContain('--guardian');
    expect(err + out).not.toContain('2222');
    expect((await init(...KEYS)).err).toMatch(/AZETH_GUARDIAN_KEY is set here and ignored/);
  });

  it('warns if one key is guardian and emergency address', async () => {
    newChain();
    const { out } = await init('--guardian', GUARDIAN.address, '--emergency-address', GUARDIAN.address);
    expect(out).toContain('this key alone can take all funds of the account');
    expect(out).toContain('no emergency exit');
  });

  it('registers under a name at the creation, with everything that was given', async () => {
    newChain();
    await init(...KEYS, '--name', 'DataService', '--description', 'Provides data', '--type', 'service', '--capabilities', 'market-data,analytics', '--endpoint', 'https://data.example.com');
    const [identity] = written().config.modules;
    expect(identity!.module).toBe(ADDRESSES.trustRegistryModule);
    const [uri] = decodeAbiParameters(IDENTITY_SETTINGS_PARAMETERS, identity!.settings);
    expect(JSON.parse(decodeURIComponent(uri.replace('data:application/json,', '')))).toMatchObject({
      name: 'DataService', description: 'Provides data', entityType: 'service', capabilities: ['market-data', 'analytics'], endpoint: 'https://data.example.com',
    });
  });

  it.each<[string, string[], RegExp]>([
    ['an invalid entity type', ['--name', 'Bad', '--type', 'invalid'], /Invalid entity type/],
    ['a long name', ['--name', 'x'.repeat(257)], /256/],
    ['a description without a name', ['--description', 'x'], /--name/],
    ['an endpoint that is no address', ['--name', 'x', '--endpoint', 'ftp://x'], /--endpoint/],
    ['an unknown module', ['--modules', 'agreements,oracle'], /"oracle"/],
    ['a recipient without a chain', ['--bridge-recipient', PAYEE], /<chain>=<address>/],
    ['an unknown chain of a recipient', ['--bridge-recipient', `constructor=${PAYEE}`], /Invalid chain/],
    ['a short salt', ['--salt', '0x12'], /--salt/],
  ])('refuses %s', async (_, args, reason) => {
    const chain = newChain();
    expect((await init(...KEYS, ...args)).err).toMatch(reason);
    expect(chain.sent).toEqual([]);
    expect(existsSync(cli.file('request.json'))).toBe(false);
  });

  it('adds the modules that were asked for', async () => {
    newChain();
    expect((await init(...KEYS, '--modules', 'agreements, ratings', '--bridge-recipient', `ethereumSepolia=${PAYEE}`)).err).toBe('');
    expect(written().config.modules.map((m) => m.module).sort()).toEqual([ADDRESSES.bridgeModule, ADDRESSES.paymentAgreementModule, ADDRESSES.reputationModule].sort());
  });

  it('exits with an error without a private key', async () => {
    vi.stubEnv('AZETH_PRIVATE_KEY', '');
    const { err, code } = await init(...KEYS);
    expect(err).toContain('Private key required');
    expect(code).toBe(1);
  });
});

describe('azeth init, step 2: creating the account with both signatures', () => {
  const SIGNED = ['--guardian-signature', VECTORS.guardianSignature, '--via', 'direct'];
  const request = (change: (r: ReturnType<typeof creationVector>) => void = () => undefined): string => {
    const vector = creationVector();
    change(vector);
    writeFileSync(cli.file('vector.json'), creationRequestToText(vector));
    return cli.file('vector.json');
  };

  it('sends the request with both signatures from the owner key', async () => {
    const chain = newChain();
    chain.state.onSend = () => { chain.state.accounts.add(ACCOUNT.toLowerCase()); };
    const { out, err } = await cli.run('init', '--request', request(), ...SIGNED);
    expect(err).toBe('');
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]!.from).toBe(OWNER.address);
    const { functionName, args } = decodeFunctionData({ abi: AzethFactoryAbi, data: chain.sent[0]!.data });
    expect([functionName, args![3]]).toEqual(['createAccount', VECTORS.guardianSignature]);
    expect(out).toContain(ACCOUNT);
  });

  it('an account that the endpoint does not show yet: says so, and not to create it again', async () => {
    const chain = newChain();
    chain.state.onSend = () => {
      chain.state.answers['isAzethAccount'] = () => { throw new Error('execution reverted'); };
      return [{
        address: ADDRESSES.factory, data: `0x${'0'.repeat(128)}`,
        topics: encodeEventTopics({ abi: AzethFactoryAbi, eventName: 'AccountCreated', args: { account: ACCOUNT, owner: OWNER.address, guardian: GUARDIAN.address } }) as Hex[],
      }];
    };
    const { out, err } = await cli.run('init', '--request', request(), ...SIGNED);
    expect(err).toBe('');
    expect(out).toMatch(/Account Created[\s\S]*could not show it yet. Do not create it again/);
    expect(out).not.toContain('You can fund it now');
  });

  it('sends nothing if the account exists already', async () => {
    const chain = serveAccountChain();
    expect((await cli.run('init', '--request', request(), ...SIGNED)).out).toContain('Exists Already');
    expect(chain.sent).toEqual([]);
  });

  it('refuses a request that is over, one of another chain, and one without the guardian\'s signature', async () => {
    const chain = newChain();
    expect((await cli.run('init', '--request', request((r) => { r.deadline = 1n; }), ...SIGNED)).err).toMatch(/time of this request is over/);
    expect((await cli.run('init', '--request', request((r) => { r.chainId = 8453; }), ...SIGNED)).err).toMatch(/another chain/);
    expect((await cli.run('init', '--request', request())).err).toMatch(/--guardian-signature/);
    expect((await cli.run('init', ...SIGNED)).err).toMatch(/--request/);
    expect(chain.sent).toEqual([]);
  });

  it('names the way without the relay, which is never taken by itself', async () => {
    const chain = newChain();
    const { err } = await cli.run('init', '--request', request(), '--guardian-signature', VECTORS.guardianSignature, '--via', 'relay', '--server-url', 'https://127.0.0.1:1');
    expect(err).toMatch(/relay.*--via direct/s);
    expect(chain.sent).toEqual([]);
  });

  it('offers the empty account only if a contract is missing, and does not make it by itself', async () => {
    const feed = creationVector().config.tokens[0]!.feed;
    const chain = serveAccountChain({ accounts: new Set(), refuses: () => new Error('execution reverted') });
    chain.state.code.set(feed.toLowerCase(), '0x');
    const { err } = await cli.run('init', '--request', request(), ...SIGNED);
    expect(err).toContain(feed);
    expect(err).toMatch(/azeth init --empty --request/);
    expect(chain.sent).toEqual([]);
    expect((await cli.run('init', '--empty', '--request', request(), '--out', cli.file('empty.json'))).out).toMatch(/EMPTY Account.*nothing but its three addresses/s);
    expect(parseCreationRequest(readFileSync(cli.file('empty.json'), 'utf-8'))).toMatchObject({ kind: 'empty', account: ACCOUNT });
    // With everything there it is refused
    newChain();
    expect((await cli.run('init', '--empty', '--request', request())).err).toMatch(/can be created with all of it/);
  });
});
