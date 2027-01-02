import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ask } from '../../src/utils/prompt.js';

afterEach(() => { vi.unstubAllGlobals(); });

/** Put a terminal in the place of the one of this process. */
function terminal(isTTY: boolean): PassThrough {
  const stdin = Object.assign(new PassThrough(), { isTTY, setRawMode: () => stdin });
  vi.stubGlobal('process', Object.create(process, { stdin: { value: stdin }, stdout: { value: Object.assign(new PassThrough(), { isTTY, columns: 80 }) } }) as NodeJS.Process);
  return stdin;
}

describe('ask', () => {
  it('returns what a human types', async () => {
    const stdin = terminal(true);
    const answer = ask('Really?');
    stdin.write('  yes \r');
    await expect(answer).resolves.toBe('yes');
  });

  it('refuses without a terminal: nothing piped in can say yes', async () => {
    terminal(false).write('yes\n');
    await expect(ask('Really?')).rejects.toMatchObject({ code: 'UNAUTHORIZED', details: { reason: 'NO_TERMINAL' } });
  });

  it.each([['Ctrl-C', '\u0003'], ['Ctrl-D', '\u0004']])('%s is a no', async (_, key) => {
    const stdin = terminal(true);
    const answer = ask('Really?');
    stdin.write(key);
    await expect(answer).rejects.toMatchObject({ details: { reason: 'STOPPED' } });
  });
});
