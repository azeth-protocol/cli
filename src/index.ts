import { Command } from 'commander';
import { quickstartCommand } from './commands/quickstart.js';
import { initCommand } from './commands/init.js';
import { registerCommand } from './commands/register.js';
import { discoverCommand } from './commands/discover.js';
import { findCommand } from './commands/find.js';
import { callCommand } from './commands/call.js';
import { payCommand } from './commands/pay.js';
import { statusCommand } from './commands/status.js';
import { reputationCommand } from './commands/reputation.js';
import { skillsCommand } from './commands/skills.js';
import { agreementsCommand } from './commands/agreements.js';
import { guardianCommand } from './commands/guardian.js';
import { limitsCommand, emergencyCommand, slotsCommand } from './commands/limits.js';

const program = new Command()
  .name('azeth')
  .description('Azeth.ai CLI — Trust Infrastructure for the Machine Economy')
  .version('0.3.1')
  .option('--chain <chain>', 'Chain to use (base|baseSepolia|ethereumSepolia|ethereum|arcTestnet)', 'baseSepolia')
  .option('--rpc-url <url>', 'RPC URL (or set AZETH_RPC_URL_BASE_SEPOLIA, etc.)')
  .option('--server-url <url>', 'Azeth server URL (or set AZETH_SERVER_URL)');

// Daily porcelain commands
program.addCommand(quickstartCommand);
program.addCommand(initCommand);
program.addCommand(callCommand);
program.addCommand(findCommand);
program.addCommand(statusCommand);
program.addCommand(skillsCommand);
program.addCommand(reputationCommand);
program.addCommand(agreementsCommand);
program.addCommand(guardianCommand);
program.addCommand(limitsCommand);
program.addCommand(emergencyCommand);
program.addCommand(slotsCommand);

// Plumbing commands (existing)
program.addCommand(registerCommand);
program.addCommand(discoverCommand);
program.addCommand(payCommand);

program.parse();
