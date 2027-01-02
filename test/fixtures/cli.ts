import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { TRADE_MODULE, VECTORS } from '../../../sdk/test/fixtures/account-chain.js';

export const OWNER_KEY = `0x${'11'.repeat(32)}`;

const plain = (text: string[]): string => text.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

/** Run the whole program as a user would, in a home of its own, with the contracts of the test chain. Call it at the top of a test file. */
export function useCli() {
  const state = { home: '', lines: [] as string[], errors: [] as string[] };
  beforeEach(() => {
    state.home = mkdtempSync(join(tmpdir(), 'azeth-cli-'));
    vi.spyOn(console, 'log').mockImplementation((line: unknown = '') => { state.lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { state.errors.push(String(line)); });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const contracts = join(state.home, 'contracts.json');
    writeFileSync(contracts, JSON.stringify({ baseSepolia: { ...VECTORS.addresses, tradeModule: TRADE_MODULE } }));
    for (const name of [
      'AZETH_CHAIN', 'AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS', 'AZETH_RPC_URL_BASE_SEPOLIA', 'AZETH_TRADE_MODULE', 'AZETH_SERVER_URL', 'AZETH_SLOT_DIR',
      'AZETH_GUARDIAN_REQUEST_DIR', 'AZETH_ORDER_DIR',
    ]) vi.stubEnv(name, '');
    vi.stubEnv('HOME', state.home);
    vi.stubEnv('AZETH_PRIVATE_KEY', OWNER_KEY);
    vi.stubEnv('AZETH_CONTRACTS_FILE', contracts);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return {
    /** The home folder of this test. */
    home: () => state.home,
    file: (name: string) => join(state.home, name),
    async run(...args: string[]): Promise<{ out: string; err: string; code: number }> {
      Object.assign(state, { lines: [], errors: [] });
      vi.mocked(process.exit).mockClear();
      vi.resetModules(); // commander keeps the options of an earlier run
      const { createProgram } = await import('../../src/program.js');
      await createProgram().parseAsync(args, { from: 'user' });
      return { out: plain(state.lines), err: plain(state.errors), code: vi.mocked(process.exit).mock.calls.length > 0 ? 1 : 0 };
    },
  };
}
