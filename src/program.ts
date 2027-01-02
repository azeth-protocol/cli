import { Command } from 'commander';
import dotenv from 'dotenv';
import { AZETH_VERSION } from '@azeth/common';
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
import { cosignCommand } from './commands/cosign.js';
import { exitCommand } from './commands/exit.js';
import { guardianCommand } from './commands/guardian.js';
import { limitsCommand } from './commands/limits.js';
import { orderCommand } from './commands/order.js';
import { proposeCommand } from './commands/propose.js';
import { slotsCommand } from './commands/slots.js';
import { tradeCommand } from './commands/trade.js';

/** Whether a command is one of the guardian's. */
function isOfGuardian(command: Command | null): boolean {
  return command !== null && (command === guardianCommand || isOfGuardian(command.parent));
}

/** The whole program. `--chain` has no default here: `resolveOptions` takes AZETH_CHAIN before it. */
export function createProgram(): Command {
  return new Command()
    .name('azeth')
    .description('Azeth.ai CLI — Trust Infrastructure for the Machine Economy')
    .version(AZETH_VERSION)
    .option('--chain <chain>', 'Chain to use (base|baseSepolia|ethereumSepolia|ethereum|arcTestnet|arcMainnet; default: AZETH_CHAIN, otherwise baseSepolia)')
    .option('--rpc-url <url>', 'RPC URL (or set AZETH_RPC_URL_BASE_SEPOLIA, etc.)')
    .option('--server-url <url>', 'Azeth server URL (or set AZETH_SERVER_URL)')
    // The guardian's commands read no .env file: the folder in which a request lies can come from the agent
    .hook('preAction', (_, command) => { if (!isOfGuardian(command)) dotenv.config(); })
    // Daily commands
    .addCommand(quickstartCommand)
    .addCommand(initCommand)
    .addCommand(callCommand)
    .addCommand(findCommand)
    .addCommand(statusCommand)
    .addCommand(skillsCommand)
    .addCommand(reputationCommand)
    .addCommand(agreementsCommand)
    .addCommand(limitsCommand)
    .addCommand(proposeCommand)
    .addCommand(cosignCommand)
    .addCommand(exitCommand)
    .addCommand(slotsCommand)
    .addCommand(tradeCommand)
    .addCommand(orderCommand)
    // On the guardian's device
    .addCommand(guardianCommand)
    // Lower level
    .addCommand(registerCommand)
    .addCommand(discoverCommand)
    .addCommand(payCommand);
}
