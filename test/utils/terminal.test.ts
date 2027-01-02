import { describe, expect, it } from 'vitest';
import { giveTerminalAWidth } from '../../src/utils/terminal.js';

describe('giveTerminalAWidth', () => {
  it('gives a terminal without a width one, and leaves every other stream alone', () => {
    const [none, wide, pipe] = [{ isTTY: true, columns: 0 }, { isTTY: true, columns: 200 }, { columns: undefined }];
    giveTerminalAWidth([none, wide, pipe]);
    expect([none.columns, wide.columns, pipe.columns]).toEqual([80, 200, undefined]);
  });
});
