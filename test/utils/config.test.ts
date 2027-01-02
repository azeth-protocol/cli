import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { AzethKit } from '@azeth/sdk';
import { createProgram } from '../../src/program.js';
import { resolveOptions, createKit, type CliOptions } from '../../src/utils/config.js';

// Mock AzethKit.create so we never touch the network
vi.mock('@azeth/sdk', async (original) => ({
  ...await original<object>(),
  AzethKit: {
    create: vi.fn().mockResolvedValue({
      address: '0xMOCK' as `0x${string}`,
      destroy: vi.fn(),
    }),
  },
}));

// Prevent dotenv from loading .env files during tests
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

// Mock key-persistence so tests don't read the real ~/.azeth/key
vi.mock('../../src/utils/key-persistence.js', () => ({
  loadKey: vi.fn().mockReturnValue(null),
  saveKey: vi.fn().mockReturnValue(true),
}));

/** Build a Commander tree that mirrors the real CLI's global options
 *  so that optsWithGlobals() works correctly in resolveOptions(). */
function buildProgram(
  globalArgs: string[] = [],
  subArgs: string[] = [],
): Command {
  const program = new Command()
    .option('--private-key <key>', 'Private key')
    .option('--rpc-url <url>', 'RPC URL')
    .option('--server-url <url>', 'Server URL')
    .option('--chain <chain>', 'Chain to use');

  const sub = new Command('test-sub').action(() => {});
  program.addCommand(sub);

  program.parse([...globalArgs, 'test-sub', ...subArgs], { from: 'user' });
  return sub;
}

describe('resolveOptions', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Snapshot env vars we might mutate
    for (const key of ['AZETH_CHAIN', 'AZETH_PRIVATE_KEY', 'AZETH_RPC_URL_BASE_SEPOLIA', 'AZETH_SERVER_URL']) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    // Restore env vars
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  it('defaults chain to baseSepolia when nothing is provided', () => {
    const sub = buildProgram();
    const opts = resolveOptions(sub);

    expect(opts.chain).toBe('baseSepolia');
    expect(opts.privateKey).toBeUndefined();
    expect(opts.rpcUrl).toBeUndefined();
    expect(opts.serverUrl).toBeUndefined();
  });

  it('uses AZETH_CHAIN when there is no flag', () => {
    process.env['AZETH_CHAIN'] = 'base';
    expect(resolveOptions(buildProgram()).chain).toBe('base');
  });

  it('a flag comes before AZETH_CHAIN', () => {
    process.env['AZETH_CHAIN'] = 'base';
    expect(resolveOptions(buildProgram(['--chain', 'arcTestnet'])).chain).toBe('arcTestnet');
  });

  it('takes the names the documents allow, trims, counts a blank variable as unset, and refuses the rest', () => {
    process.env['AZETH_CHAIN'] = ' base-sepolia\n';
    expect(resolveOptions(buildProgram()).chain).toBe('baseSepolia');
    // `arc` is the testnet
    expect(resolveOptions(buildProgram(['--chain', 'arc'])).chain).toBe('arcTestnet');
    process.env['AZETH_CHAIN'] = ' ';
    expect(resolveOptions(buildProgram()).chain).toBe('baseSepolia');
    for (const bad of ['solana', 'constructor', '__proto__']) expect(() => resolveOptions(buildProgram(['--chain', bad]))).toThrow(/Invalid chain/);
  });

  it('the real program has no default for --chain, or the variable would never count', () => {
    process.env['AZETH_CHAIN'] = 'base';
    const program = createProgram();
    expect(program.options.find((o) => o.long === '--chain')?.defaultValue).toBeUndefined();
    expect(resolveOptions(program.commands.find((c) => c.name() === 'status')!).chain).toBe('base');
  });

  it('does not include privateKey in resolved options (read from env at createKit time)', () => {
    process.env['AZETH_PRIVATE_KEY'] = '0xABC';
    const sub = buildProgram();
    const opts = resolveOptions(sub);

    // privateKey is no longer part of CliOptions — it's read from env in createKit()
    expect((opts as Record<string, unknown>)['privateKey']).toBeUndefined();
  });

  it('resolveOptions ignores --private-key flag (security: keys read from env only)', () => {
    process.env['AZETH_PRIVATE_KEY'] = '0xENV';
    const sub = buildProgram(['--private-key', '0xFLAG']);
    const opts = resolveOptions(sub);

    // CliOptions no longer includes privateKey; env var is used directly in createKit()
    expect((opts as Record<string, unknown>)['privateKey']).toBeUndefined();
  });

  it('reads rpc URL from per-chain env var', () => {
    process.env['AZETH_RPC_URL_BASE_SEPOLIA'] = 'https://custom-rpc.example.com';
    const sub = buildProgram();
    const opts = resolveOptions(sub);

    expect(opts.rpcUrl).toBe('https://custom-rpc.example.com');
  });

  it('reads server URL from env var', () => {
    process.env['AZETH_SERVER_URL'] = 'https://custom-server.example.com';
    const sub = buildProgram();
    const opts = resolveOptions(sub);

    expect(opts.serverUrl).toBe('https://custom-server.example.com');
  });

  it('resolves all values from flags (except privateKey which is env-only)', () => {
    const sub = buildProgram([
      '--chain', 'base',
      '--rpc-url', 'https://rpc.test',
      '--server-url', 'https://server.test',
    ]);
    const opts = resolveOptions(sub);

    expect(opts).toEqual({
      chain: 'base',
      rpcUrl: 'https://rpc.test',
      serverUrl: 'https://server.test',
    });
  });
});

describe('createKit', () => {
  const savedKey = process.env['AZETH_PRIVATE_KEY'];

  afterEach(() => {
    if (savedKey === undefined) {
      delete process.env['AZETH_PRIVATE_KEY'];
    } else {
      process.env['AZETH_PRIVATE_KEY'] = savedKey;
    }
  });

  it('throws when AZETH_PRIVATE_KEY env var is not set', async () => {
    delete process.env['AZETH_PRIVATE_KEY'];

    const options: CliOptions = {
      chain: 'baseSepolia',
    };

    await expect(createKit(options)).rejects.toThrow(
      'Private key required.',
    );
  });

  it('calls AzethKit.create with private key from env var', async () => {
    const { AzethKit } = await import('@azeth/sdk');
    process.env['AZETH_PRIVATE_KEY'] = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

    const options: CliOptions = {
      chain: 'base',
      rpcUrl: 'https://rpc.example.com',
      serverUrl: 'https://server.example.com',
    };

    const kit = await createKit(options);

    expect(AzethKit.create).toHaveBeenCalledWith(expect.objectContaining({
      privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      chain: 'base',
      rpcUrl: 'https://rpc.example.com',
      serverUrl: 'https://server.example.com',
    }));

    expect(kit).toBeDefined();
    expect(kit.address).toBe('0xMOCK');
  });

  it('passes undefined for optional fields when not provided', async () => {
    const { AzethKit } = await import('@azeth/sdk');
    process.env['AZETH_PRIVATE_KEY'] = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

    const options: CliOptions = {
      chain: 'baseSepolia',
    };

    await createKit(options);

    expect(AzethKit.create).toHaveBeenCalledWith(expect.objectContaining({
      privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      chain: 'baseSepolia',
      rpcUrl: undefined,
      serverUrl: undefined,
    }));
  });
});

describe('createKit slot store (persisted payment-slot allocation)', () => {
  it('passes AZETH_SLOT_DIR to the SDK as slotStoreDir', async () => {
    const { AzethKit } = await import('@azeth/sdk');
    const { createKit } = await import('../../src/utils/config.js');
    const prevKey = process.env['AZETH_PRIVATE_KEY'];
    const prevDir = process.env['AZETH_SLOT_DIR'];
    process.env['AZETH_PRIVATE_KEY'] = '0x' + '11'.repeat(32);
    process.env['AZETH_SLOT_DIR'] = '/tmp/azeth-cli-test-slots';
    try {
      await createKit({ chain: 'baseSepolia' } as never);
      expect(AzethKit.create).toHaveBeenLastCalledWith(expect.objectContaining({ slotStoreDir: '/tmp/azeth-cli-test-slots' }));
    } finally {
      if (prevKey === undefined) delete process.env['AZETH_PRIVATE_KEY']; else process.env['AZETH_PRIVATE_KEY'] = prevKey;
      if (prevDir === undefined) delete process.env['AZETH_SLOT_DIR']; else process.env['AZETH_SLOT_DIR'] = prevDir;
    }
  });
});

describe('createKit order store', () => {
  it('passes AZETH_ORDER_DIR to the SDK as orderStoreDir, otherwise ~/.azeth/orders', async () => {
    const { AzethKit } = await import('@azeth/sdk');
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'11'.repeat(32)}`);
    try {
      for (const [value, dir] of [['/tmp/azeth-cli-test-orders', '/tmp/azeth-cli-test-orders'], ['', join(homedir(), '.azeth', 'orders')]] as const) {
        vi.stubEnv('AZETH_ORDER_DIR', value);
        await createKit({ chain: 'baseSepolia' });
        expect(AzethKit.create).toHaveBeenLastCalledWith(expect.objectContaining({ orderStoreDir: dir }));
      }
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('createKit and the key of a guardian', () => {
  it('hands no guardian key and no automatic signing on, whatever the environment says', async () => {
    vi.stubEnv('AZETH_PRIVATE_KEY', `0x${'11'.repeat(32)}`);
    vi.stubEnv('AZETH_GUARDIAN_KEY', `0x${'22'.repeat(32)}`);
    vi.stubEnv('AZETH_GUARDIAN_AUTO_SIGN', 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await createKit({ chain: 'baseSepolia' });
    const config = JSON.stringify(vi.mocked(AzethKit.create).mock.lastCall![0]);
    expect(config).not.toMatch(/guardianKey|AutoSign|2222/);
    expect(String(error.mock.calls[0]![0])).toMatch(/ignored/);
    expect(String(error.mock.calls[0]![0])).not.toContain('2222');
    vi.unstubAllEnvs();
    error.mockRestore();
  });
});
