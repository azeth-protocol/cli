import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { resolveOptions, createKit } from '../utils/config.js';
import { printHeader, printField, printError, stripAnsi } from '../utils/display.js';
import { fail } from '../utils/errors.js';

const skillsCommand = new Command('skills')
  .description('Manage participant capabilities on the trust registry');

skillsCommand
  .command('list')
  .description('List capabilities registered for this participant')
  .action(async (_opts, cmd: Command) => {
    try {
      const cliOpts = resolveOptions(cmd);
      const serverUrl = cliOpts.serverUrl ?? 'https://api.azeth.ai';

      const spinner = ora('Fetching capabilities...').start();

      // Query the registry for our own entry
      // Since we need the private key to know our address, use createKit
      const kit = await createKit(cliOpts);

      // Look up our entry by owner address
      const params = new URLSearchParams({ limit: '1' });
      const response = await fetch(`${serverUrl}/api/v1/registry/discover?${params}`, {
        signal: AbortSignal.timeout(30_000),
      });

      spinner.stop();

      if (!response.ok) {
        printHeader('Registered Capabilities');
        console.log(chalk.yellow('  No registry entry found. Run "azeth register" first.'));
        console.log();
        await kit.destroy();
        return;
      }

      const rawText = await response.text();
      if (rawText.length > 1_048_576) {
        printError('Response too large');
        await kit.destroy();
        process.exit(1);
      }

      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        printError('Invalid response from registry');
        await kit.destroy();
        process.exit(1);
      }

      const entries = extractEntries(body, kit.address);

      if (entries.length === 0) {
        printHeader('Registered Capabilities');
        console.log(chalk.yellow('  No registry entry found for this address.'));
        console.log(chalk.gray('  Run "azeth register" first.'));
      } else {
        const entry = entries[0];
        printHeader(`Capabilities for "${stripAnsi(entry.name)}"`);
        printField('Token ID', stripAnsi(entry.tokenId));
        printField('Type', stripAnsi(entry.entityType));

        if (entry.capabilities.length > 0) {
          console.log();
          for (const cap of entry.capabilities) {
            console.log(chalk.green(`    + ${stripAnsi(cap)}`));
          }
        } else {
          console.log(chalk.yellow('  No capabilities registered.'));
        }

        if (entry.endpoint) {
          printField('Endpoint', stripAnsi(entry.endpoint));
        }
      }

      console.log();
      await kit.destroy();
    } catch (err) {
      fail(err);
    }
  });

skillsCommand
  .command('add')
  .description('Not working yet: prints the capabilities and writes nothing. Use "azeth register" with the full list')
  .argument('<capabilities...>', 'Capabilities to add (space-separated)')
  .action(async (capabilities: string[], _opts, cmd: Command) => {
    try {
      resolveOptions(cmd);
      printHeader('Nothing Was Written');
      console.log(`  Capabilities: ${capabilities.map((c) => stripAnsi(c)).join(', ')}`);
      console.log(chalk.yellow('  This command cannot change the registry yet. Run "azeth register" again with the full list of capabilities.'));
    } catch (err) {
      fail(err);
    }
  });

interface RegistryResult {
  tokenId: string;
  owner: string;
  entityType: string;
  name: string;
  capabilities: string[];
  endpoint?: string;
}

function extractEntries(body: unknown, ownerAddress: string): RegistryResult[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  if (!Array.isArray(obj.data)) return [];
  return obj.data.filter(
    (e): e is RegistryResult =>
      e !== null &&
      typeof e === 'object' &&
      typeof (e as Record<string, unknown>).owner === 'string' &&
      ((e as Record<string, unknown>).owner as string).toLowerCase() === ownerAddress.toLowerCase(),
  );
}

export { skillsCommand };
