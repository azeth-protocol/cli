import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { resolveOptions, createKit } from '../utils/config.js';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';
import { classifyProtection, defaultSpendingLimitsUSD, getDefaultTokenWhitelist, resolveProtectionAddresses, spendingLimitsToWad, type EntityType, type Guardrails } from '@azeth/common';
import { printUnprotectedWarning } from '../utils/protection.js';
import { formatUsdLimit, parseUsdFlag } from '../utils/limits.js';

export const initCommand = new Command('init')
  .description('Deploy a new Azeth smart account with guardian guardrails and register on the trust registry')
  .requiredOption('--name <name>', 'Participant name')
  .requiredOption('--description <desc>', 'Participant description')
  .option('--type <type>', 'Entity type (agent|service|infrastructure)', 'agent')
  .option('--capabilities <caps>', 'Comma-separated capabilities')
  .option('--endpoint <url>', 'Service endpoint URL')
  .option('--guardian <address>', 'Guardian address (else AZETH_GUARDIAN_KEY, else owner = UNPROTECTED)')
  .option('--emergency-address <address>', 'Emergency withdrawal address (else AZETH_EMERGENCY_ADDRESS, else owner = UNPROTECTED)')
  .option('--max-tx <usd>', 'Max USD per transaction (default: $100 testnet, $50 mainnet)')
  .option('--daily-limit <usd>', 'Max USD in any 24 hours, rolling (default: $1000 testnet, $500 mainnet); gas fees have their own budget: a budget per 24 hours, set at one tenth of the daily limit when the limits are set')
  .action(async (_opts, cmd: Command) => {
    try {
      const cliOpts = resolveOptions(cmd);
      const localOpts = cmd.opts<{
        name: string;
        description: string;
        type: string;
        capabilities?: string;
        endpoint?: string;
        guardian?: string;
        emergencyAddress?: string;
        maxTx?: string;
        dailyLimit?: string;
      }>();

      // Validate name/description length
      if (localOpts.name.length > 256) {
        printError('Name must be 256 characters or fewer');
        process.exit(1);
      }
      if (localOpts.description.length > 1024) {
        printError('Description must be 1024 characters or fewer');
        process.exit(1);
      }

      const validTypes = ['agent', 'service', 'infrastructure'] as const;
      if (!validTypes.includes(localOpts.type as EntityType)) {
        printError(`Invalid entity type "${localOpts.type}". Must be one of: ${validTypes.join(', ')}`);
        process.exit(1);
      }

      // Validate endpoint URL
      if (localOpts.endpoint) {
        try {
          const parsed = new URL(localOpts.endpoint);
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            printError('Endpoint must use HTTP or HTTPS protocol');
            process.exit(1);
          }
        } catch {
          printError('Invalid endpoint URL format');
          process.exit(1);
        }
      }

      // Validate capabilities
      if (localOpts.capabilities) {
        const caps = localOpts.capabilities.split(',').map(c => c.trim()).filter(Boolean);
        if (caps.length > 50) {
          printError('Maximum 50 capabilities allowed');
          process.exit(1);
        }
        for (const cap of caps) {
          if (cap.length > 128) {
            printError(`Capability "${cap.slice(0, 20)}..." exceeds 128 character limit`);
            process.exit(1);
          }
        }
      }

      // Spending limits: chain defaults (same on every testnet), exact to $0.000001, guardian tier 5x in wad.
      // Guardian / emergency address: flag > env > owner; a supplied-but-invalid value is an error.
      const defaults = defaultSpendingLimitsUSD(cliOpts.chain);
      const maxTxUSD = localOpts.maxTx !== undefined ? parseUsdFlag(localOpts.maxTx, '--max-tx') : defaults.maxTxUSD;
      const dailyUSD = localOpts.dailyLimit !== undefined ? parseUsdFlag(localOpts.dailyLimit, '--daily-limit') : defaults.dailyUSD;
      const limits = spendingLimitsToWad(maxTxUSD, dailyUSD);

      const spinner = ora('Initializing Azeth participant...').start();
      const kit = await createKit(cliOpts);
      spinner.stop(); // an invalid guardian / emergency input throws here, before anything is created
      const resolved = resolveProtectionAddresses({
        owner: kit.address, guardian: localOpts.guardian, emergencyWithdrawTo: localOpts.emergencyAddress,
        guardianKey: process.env['AZETH_GUARDIAN_KEY'], emergencyAddress: process.env['AZETH_EMERGENCY_ADDRESS'],
      });
      spinner.start();
      const guardianAddress = resolved.guardian;
      const guardianSource = { input: 'CLI flag', env: 'AZETH_GUARDIAN_KEY', owner: 'self (owner EOA)' }[resolved.guardianSource];
      const emergencyAddress = resolved.emergencyWithdrawTo;

      // Owner defaults are allowed (founder decision F-2) but never silent: warn before deploying.
      const protection = classifyProtection({ owner: kit.address, guardian: guardianAddress, emergencyWithdrawTo: emergencyAddress });
      if (protection.level === 'unprotected') { spinner.stop(); printUnprotectedWarning(protection); spinner.start(); }

      // Build guardrails (guardian limits are 5x standard limits)
      const guardrails: Guardrails = {
        ...limits,
        guardian: guardianAddress,
        emergencyWithdrawTo: emergencyAddress,
      };

      // Default token whitelist: native + USDC + WETH (no WETH on Arc: unpriced there)
      const defaultTokens = getDefaultTokenWhitelist(cliOpts.chain);

      // Deploy smart account + register on trust registry
      spinner.text = `Deploying smart account on ${cliOpts.chain}...`;
      const result = await kit.createAccount({
        owner: kit.address,
        guardrails,
        tokens: defaultTokens,
        registry: {
          name: localOpts.name,
          description: localOpts.description,
          entityType: localOpts.type as EntityType,
          capabilities: localOpts.capabilities
            ? localOpts.capabilities.split(',').map((c) => c.trim())
            : [],
          endpoint: localOpts.endpoint,
        },
      });

      spinner.stop();

      // Display results
      printHeader('Azeth Participant Initialized');
      printField('Name', localOpts.name);
      printField('Type', localOpts.type);
      printField('Smart Account', chalk.cyan(result.account));
      printField('Owner EOA', kit.address);
      printField('Token ID', result.tokenId.toString());
      printField('Chain', cliOpts.chain);
      printField('Tx Hash', chalk.cyan(result.txHash));
      console.log();
      printField('Guardian', `${guardianAddress} (${guardianSource})`);
      printField('Emergency To', emergencyAddress);
      printField('Protection', protection.level === 'unprotected' ? chalk.red.bold('UNPROTECTED (see warning above)') : chalk.green('protected'));
      printField('Max Tx', `${formatUsdLimit(limits.maxTxAmountUSD)} (guardian: ${formatUsdLimit(limits.guardianMaxTxAmountUSD)})`);
      printField('Limit / 24 h', `${formatUsdLimit(limits.dailySpendLimitUSD)} in any 24 hours (guardian: ${formatUsdLimit(limits.guardianDailySpendLimitUSD)})`);
      printField('Gas Fees', `their own budget per 24 hours, set at one tenth of the daily limit (${formatUsdLimit(limits.dailySpendLimitUSD / 10n)}) when the limits are set, in native currency`);
      console.log(chalk.gray('  An operation over a limit is included on-chain, fails, and pays its fee from that budget.'));
      console.log(chalk.gray('  The SDK simulates every operation first and does not send one that would fail.'));

      console.log();
      printSuccess('Smart account deployed and registered on the trust registry.');
      console.log();
      console.log(chalk.gray('  Next steps:'));
      console.log(chalk.gray('    azeth status       — Check account status'));
      console.log(chalk.gray('    azeth discover     — Find other services'));
      console.log(chalk.gray('    azeth pay <url>    — Pay for an x402 service'));
      console.log();

      await kit.destroy();
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });
