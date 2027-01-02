import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCreationRequest } from '@azeth/sdk';
import { EMERGENCY, GUARDIAN } from '../../../sdk/test/fixtures/account-chain.js';
import { serveAccountChain } from '../fixtures/account-rpc.js';
import { useCli } from '../fixtures/cli.js';

vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop() { return this; } }) }));
const cli = useCli();
const EXISTING = `0x${'34'.repeat(32)}` as const;
const keyFile = () => join(cli.home(), '.azeth', 'key');
const writeKey = (value: string) => { mkdirSync(join(cli.home(), '.azeth'), { mode: 0o700 }); writeFileSync(keyFile(), value, { mode: 0o600 }); };
const run = (...args: string[]) => cli.run('quickstart', '--guardian', GUARDIAN.address, '--emergency-address', EMERGENCY, '--out', cli.file('request.json'), ...args);
const owner = () => parseCreationRequest(readFileSync(cli.file('request.json'), 'utf-8')).config.owner;

describe('quickstart never overwrites ~/.azeth/key', () => {
  beforeEach(() => {
    serveAccountChain({ accounts: new Set() });
    vi.stubEnv('AZETH_PRIVATE_KEY', '');
  });

  it('uses an existing key file, leaves it unchanged and says so', async () => {
    writeKey(EXISTING);
    const { out } = await run();
    expect(owner()).toBe(privateKeyToAccount(EXISTING).address);
    expect(readFileSync(keyFile(), 'utf-8')).toBe(EXISTING);
    expect(out).toMatch(/Key Source:\s+~\/\.azeth\/key \(existing\)/);
  });

  it('a second run reuses the key the first run generated (owner-only file), and no key is ever shown', async () => {
    const { out } = await run();
    const first = readFileSync(keyFile(), 'utf-8');
    const firstOwner = owner();
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(out).toMatch(/Key Source:\s+generated, saved to ~\/\.azeth\/key/);
    expect(out).not.toContain(first.slice(2, 20));
    await run();
    expect(readFileSync(keyFile(), 'utf-8')).toBe(first);
    expect(owner()).toBe(firstOwner);
  });

  it('refuses to overwrite an invalid key file, and rejects an invalid AZETH_PRIVATE_KEY', async () => {
    writeKey('garbage');
    expect((await run()).err).toContain('refusing to overwrite');
    expect(readFileSync(keyFile(), 'utf-8')).toBe('garbage');
    vi.stubEnv('AZETH_PRIVATE_KEY', '0x1234');
    expect((await run()).err).toContain('AZETH_PRIVATE_KEY is set but is not a valid key');
    expect(existsSync(cli.file('request.json'))).toBe(false);
  });

  it('checks the flags before it saves a new key', async () => {
    expect((await cli.run('quickstart')).err).toMatch(/--guardian.*another device/);
    expect((await run('--guardian', '0xBAD')).err).toContain('--guardian');
    vi.stubEnv('AZETH_CONTRACTS_FILE', '');
    // A chain on which this package knows no deployment
    vi.stubEnv('AZETH_CHAIN', 'base');
    expect((await run()).err).toMatch(/not yet deployed/);
    expect(existsSync(keyFile())).toBe(false);
  });
});
