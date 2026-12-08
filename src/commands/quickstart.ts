import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AzethKit, type AzethKitConfig } from '@azeth/sdk';
import {
  classifyProtection, defaultSpendingLimitsUSD, getDefaultTokenWhitelist, hasHostedServer, isTestnetChain, isValidChainName,
  resolveProtectionAddresses, spendingLimitsToWad, type Guardrails, type SupportedChainName,
} from '@azeth/common';
import { printHeader, printField, printSuccess, printError } from '../utils/display.js';
import { keyFileExists, loadKey, saveKey } from '../utils/key-persistence.js';
import { printUnprotectedWarning } from '../utils/protection.js';

const DEFAULT_SERVER_URL = 'https://api.azeth.ai';

/** Print a prominent warning box about the throwaway demo key */
function printKeyWarning(privateKey: string, eoaAddress: string): void {
  const lines = [
    'WARNING: DEMO KEY — NOT FOR PRODUCTION',
    '',
    'A throwaway private key has been generated for this demo.',
    `Private Key: ${privateKey}`,
    `EOA Address: ${eoaAddress}`,
    '',
    'To keep this account, save the key above.',
    'To use your own key: export AZETH_PRIVATE_KEY=0x...',
  ];

  // Compute box width based on longest content line + padding
  const maxLen = Math.max(...lines.map((l) => l.length));
  const innerWidth = maxLen + 4; // 2 chars padding each side

  const top = chalk.yellow.bold('╔' + '═'.repeat(innerWidth) + '╗');
  const bottom = chalk.yellow.bold('╚' + '═'.repeat(innerWidth) + '╝');

  console.log();
  console.log(top);
  for (const line of lines) {
    const padded = '  ' + line + ' '.repeat(innerWidth - line.length - 2);
    console.log(chalk.yellow.bold('║') + chalk.yellow(padded) + chalk.yellow.bold('║'));
  }
  console.log(bottom);
  console.log();
}

export const quickstartCommand = new Command('quickstart')
  .description('Deploy a smart account in one command — no config, no ETH required')
  .option('--name <name>', 'Agent name (auto-generated if omitted)')
  .option('--guardian <address>', 'Guardian address (else AZETH_GUARDIAN_KEY, else owner = UNPROTECTED)')
  .option('--emergency-address <address>', 'Emergency withdrawal address (else AZETH_EMERGENCY_ADDRESS, else owner = UNPROTECTED)')
  .action(async (_opts, cmd: Command) => {
    let kit: AzethKit | undefined;
    try {
      // Resolve chain from global --chain option
      const chainRaw = cmd.optsWithGlobals<{ chain?: string }>().chain ?? 'baseSepolia';
      if (!isValidChainName(chainRaw)) {
        printError(`Invalid chain "${chainRaw}". Must be one of: base, baseSepolia, ethereumSepolia, ethereum, arcTestnet`);
        process.exit(1);
      }
      const chain: SupportedChainName = chainRaw;

      // Step 1: Resolve private key: AZETH_PRIVATE_KEY > existing ~/.azeth/key > a new throwaway key.
      // An existing key file is never overwritten; a generated key is only written (owner-only,
      // create-new) after every input below has been validated.
      let privateKey: `0x${string}`;
      let generated = false;
      let keySource = 'AZETH_PRIVATE_KEY';

      const envKey = process.env['AZETH_PRIVATE_KEY']?.trim();
      const fileKey = envKey ? null : loadKey();
      if (envKey) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(envKey)) throw new Error('AZETH_PRIVATE_KEY is set but is not a valid key (0x followed by 64 hex characters).');
        privateKey = envKey as `0x${string}`;
      } else if (fileKey) {
        privateKey = fileKey as `0x${string}`;
        keySource = '~/.azeth/key (existing)';
      } else if (keyFileExists()) {
        throw new Error('~/.azeth/key exists but does not hold a valid key; refusing to overwrite it. Fix or move the file, or set AZETH_PRIVATE_KEY.');
      } else {
        privateKey = generatePrivateKey();
        generated = true;
        keySource = 'generated, saved to ~/.azeth/key';
      }

      const account = privateKeyToAccount(privateKey);
      const eoaAddress = account.address;

      // Step 2: Validate inputs (name, guardian, emergency address) before anything is saved or created
      const localOpts = cmd.opts<{ name?: string; guardian?: string; emergencyAddress?: string }>();
      const shortHex = eoaAddress.slice(-4);
      const name = localOpts.name ?? `Agent-${shortHex}`;

      if (name.length > 256) throw new Error('Name must be 256 characters or fewer');

      // Guardian: --guardian > AZETH_GUARDIAN_KEY > owner. Emergency: --emergency-address > AZETH_EMERGENCY_ADDRESS > owner.
      // A supplied-but-invalid value throws (caught below) instead of falling back to the owner.
      const { guardian, emergencyWithdrawTo: emergency } = resolveProtectionAddresses({
        owner: eoaAddress, guardian: localOpts.guardian, emergencyWithdrawTo: localOpts.emergencyAddress,
        guardianKey: process.env['AZETH_GUARDIAN_KEY'], emergencyAddress: process.env['AZETH_EMERGENCY_ADDRESS'],
      });
      const isTestnet = isTestnetChain(chain);
      const { maxTxUSD, dailyUSD } = defaultSpendingLimitsUSD(chain);
      const limits = spendingLimitsToWad(maxTxUSD, dailyUSD);

      // Step 3: Inputs are valid: persist a generated key and show the warning box
      if (generated) {
        if (!saveKey(privateKey)) throw new Error('Could not save the generated key to ~/.azeth/key; nothing was created. Set AZETH_PRIVATE_KEY and retry.');
        printKeyWarning(privateKey, eoaAddress);
      }

      // Owner defaults are allowed (founder decision F-2) but never silent: warn before deploying.
      const protection = classifyProtection({ owner: eoaAddress, guardian, emergencyWithdrawTo: emergency });
      if (protection.level === 'unprotected') printUnprotectedWarning(protection);

      // Step 4: Build AzethKitConfig directly (no env vars required)
      const serverUrl = process.env['AZETH_SERVER_URL'] ?? DEFAULT_SERVER_URL;
      const config: AzethKitConfig = {
        privateKey,
        chain,
        serverUrl,
      };

      // SDK auto-tries gasless relay (createAccountWithSignature) before falling back
      // to direct on-chain tx. No need to sponsor gas separately.
      const spinner = ora(`Deploying smart account on ${chain}...`).start();
      kit = await AzethKit.create(config);

      // Step 5: Deploy smart account + register on ERC-8004 (guardian tier 5x, computed in wad)
      const guardrails: Guardrails = { ...limits, guardian, emergencyWithdrawTo: emergency };
      const defaultTokens = getDefaultTokenWhitelist(chain);

      const result = await kit.createAccount({
        owner: eoaAddress,
        guardrails,
        tokens: defaultTokens,
        registry: {
          name,
          description: 'Azeth quickstart agent',
          entityType: 'agent',
          capabilities: ['general'],
        },
      });

      spinner.stop();

      // Step 6: Print results
      const tokenIdStr = result.tokenId.toString();
      const badgeUrl = `${serverUrl}/badge/${tokenIdStr}`;

      printHeader('Azeth Quickstart Complete');
      printField('Name', name);
      printField('Key Source', keySource);
      printField('Smart Account', chalk.cyan(result.account));
      printField('Token ID', tokenIdStr);
      printField('Chain', chain);
      printField('Tx Hash', chalk.cyan(result.txHash));
      printField('Protection', protection.level === 'unprotected' ? chalk.red.bold('UNPROTECTED (see warning above)') : chalk.green('protected'));
      console.log();
      printField('Badge', badgeUrl);
      console.log();
      printSuccess('Account deployed — zero gas required from you.');
      console.log();

      // Step 6b: Demo the live ecosystem — call the free catalog
      const catalogUrl = `${serverUrl}/api/v1/pricing`;
      try {
        const catalogSpinner = ora('Discovering live services...').start();
        const catalogRes = await fetch(catalogUrl, { signal: AbortSignal.timeout(5000) });
        if (catalogRes.ok) {
          const catalogBody = await catalogRes.json() as {
            data?: { name?: string; catalog?: Array<{ name?: string; pricing?: string; description?: string }> };
          };
          const catalog = catalogBody.data?.catalog;
          catalogSpinner.stop();
          if (catalog && catalog.length > 0) {
            printHeader('Live Services Available');
            for (const item of catalog) {
              console.log(`  ${chalk.cyan(item.name ?? '?')}  ${chalk.gray(item.pricing ?? '')}  ${chalk.white(item.description ?? '')}`);
            }
            console.log();
          }
        } else {
          catalogSpinner.stop();
        }
      } catch {
        // Non-fatal — catalog fetch failed, just skip the demo
      }

      // Step 6d: Make a live paid API call to demonstrate x402 (testnet only)
      if (isTestnet && hasHostedServer(chain)) { // the hosted demo service does not serve Arc
        try {
          const demoSpinner = ora('Making your first paid API call...').start();
          const demoRes = await kit.fetch402(`${serverUrl}/api/v1/pricing/ethereum`);
          demoSpinner.stop();
          if (demoRes.response.ok) {
            const body = await demoRes.response.json() as { data?: { symbol?: string; price?: string } };
            const price = body?.data?.price;
            const costStr = demoRes.amount !== undefined
              ? `$${(Number(demoRes.amount) / 1_000_000).toFixed(2)}`
              : '$0.01';
            printSuccess(`First paid call complete! ETH = ${price ?? 'N/A'} (cost: ${costStr})`);
            console.log();
          }
        } catch {
          // Non-fatal — the demo call is a nice-to-have
        }
      }

      console.log(chalk.gray('  Next steps:'));
      console.log(chalk.gray('    azeth status                — Check your account'));
      console.log(chalk.gray('    azeth find "price feed"     — Discover services'));
      console.log(chalk.gray(`    azeth call <url>             — Call an x402 service`));
      console.log();

      // Step 7: Print key persistence instructions (only for generated keys)
      if (generated) {
        console.log(chalk.gray('  Key saved to ~/.azeth/key'));
        console.log(chalk.gray('  To use in other terminals: export AZETH_PRIVATE_KEY=$(cat ~/.azeth/key)'));
        console.log();
      }
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    } finally {
      try { await kit?.destroy(); } catch { /* cleanup best-effort */ }
    }
  });
