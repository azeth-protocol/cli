import { createProgram } from './program.js';
import { giveTerminalAWidth } from './utils/terminal.js';

giveTerminalAWidth();
createProgram().parse();
