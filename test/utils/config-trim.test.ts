import { describe, it, expect, vi, afterEach } from 'vitest';
import { AzethKit } from '@azeth/sdk';
import { createKit } from '../../src/utils/config.js';

vi.mock('@azeth/sdk', () => ({ AzethKit: { create: vi.fn().mockResolvedValue({ address: '0xMOCK', destroy: vi.fn() }) } }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
const { loadKey } = vi.hoisted(() => ({ loadKey: vi.fn().mockReturnValue(null) }));
vi.mock('../../src/utils/key-persistence.js', () => ({ loadKey, saveKey: vi.fn() }));
const KEY = '0x' + '12'.repeat(32);

// D3: createKit trims AZETH_PRIVATE_KEY exactly like quickstart does.
describe('createKit trims AZETH_PRIVATE_KEY (D3)', () => {
  afterEach(() => { delete process.env['AZETH_PRIVATE_KEY']; vi.clearAllMocks(); });

  it('accepts a key with surrounding whitespace and passes it trimmed', async () => {
    process.env['AZETH_PRIVATE_KEY'] = `  ${KEY}\n`;
    await createKit({ chain: 'baseSepolia' });
    expect(vi.mocked(AzethKit.create)).toHaveBeenCalledWith(expect.objectContaining({ privateKey: KEY }));
  });

  it('treats a blank value as unset and falls back to the key file', async () => {
    process.env['AZETH_PRIVATE_KEY'] = '   ';
    loadKey.mockReturnValueOnce(KEY);
    await createKit({ chain: 'baseSepolia' });
    expect(vi.mocked(AzethKit.create)).toHaveBeenCalledWith(expect.objectContaining({ privateKey: KEY }));
  });
});
