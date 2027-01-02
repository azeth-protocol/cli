import { createInterface } from 'node:readline/promises';
import { AzethError } from '@azeth/common';

/** Ask the human at the terminal. There is no flag that answers instead: a program must not be able to say yes in the place of a human by accident.
 *  @returns What was typed, without spaces around it
 *  @throws AzethError UNAUTHORIZED without a terminal, or if the human stops */
export async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new AzethError('This has to be answered by a human at a terminal, and there is none. Nothing was signed or sent.', 'UNAUTHORIZED', { reason: 'NO_TERMINAL' });
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve, reject) => {
    terminal.once('close', () => { reject(new AzethError('Stopped. Nothing was signed or sent.', 'UNAUTHORIZED', { reason: 'STOPPED' })); });
    terminal.once('SIGINT', () => { terminal.close(); });
    terminal.question(`\n  ${question}\n  > `).then((answer) => {
      resolve(answer.trim());
      terminal.close();
    }, reject);
  });
}
