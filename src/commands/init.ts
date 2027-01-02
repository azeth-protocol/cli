import { Command, Option } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { isHex, size, type Hex } from 'viem';
import { buildAgentURI, type AzethKit, type PrepareAccountParams } from '@azeth/sdk';
import type { EntityType } from '@azeth/common';
import { createKit, resolveOptions } from '../utils/config.js';
import { acceptedCodes, bridgeRecipients, handOver, newAuthorities, requestCreation } from '../utils/creation.js';
import { printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { fail } from '../utils/errors.js';
import { parseAmountFlag, parseUsdFlag } from '../utils/limits.js';
import { collect, invalid, readRequestFile } from '../utils/run.js';
import { parseTokenList } from './trade.js';

const ENTITY_TYPES = ['agent', 'service', 'infrastructure'] as const;
const OPTIONAL_MODULES = ['agreements', 'identity', 'ratings'] as const;

interface InitFlags {
  guardian?: string; emergencyAddress?: string; maxTx?: string; dailyLimit?: string; guardianMaxTx?: string; guardianDaily?: string; gasBudget?: string;
  name?: string; description?: string; type: string; capabilities?: string; endpoint?: string;
  modules?: string; bridgeRecipient: string[]; tradeTokens?: string; acceptModulesWithoutAudit?: true; accept?: string; salt?: string; out?: string;
  request?: string; guardianSignature?: string; empty?: true; via?: 'relay' | 'direct';
}

/** The public entry of the account, or undefined without a name. Text and address are checked before anything is asked. */
function registryEntry({ name, description, type, capabilities, endpoint }: InitFlags): string | undefined {
  if (name === undefined) {
    if (description ?? capabilities ?? endpoint) invalid('--name', 'an entry in the identity registry needs a name.');
    return undefined;
  }
  if (name.length > 256) invalid('--name', 'must be 256 characters or fewer.');
  if ((description?.length ?? 0) > 1024) invalid('--description', 'must be 1024 characters or fewer.');
  if (!ENTITY_TYPES.some((known) => known === type)) invalid('--type', `Invalid entity type "${type}". Must be one of: ${ENTITY_TYPES.join(', ')}`);
  if (endpoint !== undefined && (!URL.canParse(endpoint) || !['http:', 'https:'].includes(new URL(endpoint).protocol))) invalid('--endpoint', 'must be an HTTP or HTTPS address.');
  const list = (capabilities ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  if (list.length > 50 || list.some((c) => c.length > 128)) invalid('--capabilities', 'at most 50, each with at most 128 characters.');
  return buildAgentURI({ name, description: description ?? '', entityType: type as EntityType, capabilities: list, ...(endpoint ? { endpoint } : {}) });
}

/** What the flags say about a new account. */
function paramsFromFlags(kit: AzethKit, flags: InitFlags): PrepareAccountParams {
  const agentURI = registryEntry(flags);
  const { guardian, emergencyAddress } = newAuthorities(kit.address, flags);
  const usd = (raw: string | undefined, flag: string): number | undefined => (raw === undefined ? undefined : parseUsdFlag(raw, flag));
  const wanted = (flags.modules ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const unknown = wanted.find((m) => !OPTIONAL_MODULES.some((known) => known === m));
  if (unknown) invalid('--modules', `"${unknown}" is none of ${OPTIONAL_MODULES.join(', ')}. For trading and the bridge see --trade-tokens and --bridge-recipient.`);
  if (flags.salt !== undefined && !(isHex(flags.salt, { strict: true }) && size(flags.salt) === 32)) invalid('--salt', 'must be 32 bytes in hex, starting with 0x.');
  return {
    guardian, emergencyAddress,
    limits: {
      maxPaymentUSD: usd(flags.maxTx, '--max-tx'), dailyUSD: usd(flags.dailyLimit, '--daily-limit'),
      guardianMaxPaymentUSD: usd(flags.guardianMaxTx, '--guardian-max-tx'), guardianDailyUSD: usd(flags.guardianDaily, '--guardian-daily'),
      ...(flags.gasBudget !== undefined ? { gasBudgetWei: parseAmountFlag(flags.gasBudget, 18, '--gas-budget') } : {}),
    },
    ...(flags.tradeTokens !== undefined ? { trading: { tokens: parseTokenList(flags.tradeTokens, '--trade-tokens') } } : {}),
    ...(flags.bridgeRecipient.length > 0 ? { bridge: { recipients: bridgeRecipients(flags.bridgeRecipient, '--bridge-recipient') } } : {}),
    ...(wanted.includes('agreements') ? { agreements: {} } : {}),
    ...(agentURI !== undefined || wanted.includes('identity') ? { identity: agentURI === undefined ? {} : { agentURI } } : {}),
    ...(wanted.includes('ratings') ? { ratings: true } : {}),
    ...(flags.acceptModulesWithoutAudit ? { acceptModulesWithoutAudit: true } : {}),
    accept: acceptedCodes(flags.accept),
    ...(flags.salt !== undefined ? { salt: flags.salt as Hex } : {}),
  };
}

async function create(kit: AzethKit, request: string, guardianSignature: string, via: InitFlags['via']): Promise<void> {
  if (!isHex(guardianSignature, { strict: true })) invalid('--guardian-signature', 'must be hex, starting with 0x.');
  const spinner = ora(`Creating the account on ${kit.chainName}...`).start();
  const result = await kit.createAccount({ request, guardianSignature: guardianSignature as Hex, ...(via ? { via } : {}) }).finally(() => { spinner.stop(); });
  printHeader(result.created ? 'Account Created' : 'This Account Exists Already');
  printField('Account', chalk.cyan(result.account));
  printField('Chain', kit.chainName);
  if (result.txHash) printField('Tx Hash', `${chalk.cyan(result.txHash)} (${result.via === 'relay' ? 'paid by the relay' : 'paid by the owner key'})`);
  if (result.warnings) return printWarnings(result.warnings);
  printSuccess('You can fund it now.');
  console.log(chalk.gray('\n  Next steps:'));
  console.log(chalk.gray('    azeth limits show  — Limits, modules and warnings'));
  console.log(chalk.gray('    azeth status       — Balances'));
  console.log(chalk.gray('    azeth pay <url>    — Pay for an x402 service'));
}

export const initCommand = new Command('init')
  .description('Create an account in two steps, because both keys sign it: first write the request for the guardian, then send it with the guardian\'s signature')
  .option('--guardian <address>', 'Step 1, required: address of the human who confirms every change, with a key on another device')
  .option('--emergency-address <address>', 'Step 1, required: where the funds go in an emergency, a wallet you control, never an exchange (or AZETH_EMERGENCY_ADDRESS)')
  .option('--max-tx <usd>', 'Largest single payment your key may make alone, in USD (default: $100 on testnets, $50 on mainnets)')
  .option('--daily-limit <usd>', 'Most spending in any 24 hours, in USD (default: $1000 on testnets, $500 on mainnets)')
  .option('--guardian-max-tx <usd>', 'Largest single payment with the guardian\'s signature (default: five times --max-tx)')
  .option('--guardian-daily <usd>', 'Most spending in any 24 hours with it (default: five times --daily-limit)')
  .option('--gas-budget <amount>', 'Most gas fees in any 24 hours, in the native currency')
  .option('--name <name>', 'Register the account in the ERC-8004 identity registry under this name (adds the identity module)')
  .option('--description <desc>', 'Description for the registry')
  .option('--type <type>', 'Entity type for the registry (agent|service|infrastructure)', 'agent')
  .option('--capabilities <caps>', 'Comma-separated capabilities for the registry')
  .option('--endpoint <url>', 'Service endpoint URL for the registry')
  .option('--modules <list>', `Further modules, separated by commas: ${OPTIONAL_MODULES.join(', ')}`)
  .option('--bridge-recipient <chain=address>', 'Add the bridge: who receives USDC on another chain. Can be repeated', collect, [])
  .option('--trade-tokens <list>', 'Add trading between these tokens, separated by commas: symbols, or token:feed:max-age-in-seconds:lowest-price:highest-price')
  .option('--accept-modules-without-audit', 'Needed on a mainnet for agreements, identity and ratings: they had no external audit')
  .option('--accept <codes>', 'Warnings you say yes to, separated by commas')
  .option('--salt <hex>', '32 bytes, for a second account with the same configuration')
  .option('--out <file>', 'File for the request (default: azeth-creation-<address>.json)')
  .option('--request <file>', 'Step 2: the request that step 1 wrote')
  .option('--guardian-signature <hex>', 'Step 2: what "azeth guardian sign-creation" printed')
  .addOption(new Option('--via <path>', 'Step 2: who sends it and pays the gas (default: the relay where there is one)').choices(['relay', 'direct']))
  .option('--empty', 'With --request, if a contract of the configuration is missing on this chain: request the same address with nothing but its three addresses')
  .action(async (flags: InitFlags, cmd: Command) => {
    let kit: AzethKit | undefined;
    try {
      const { request, guardianSignature, empty } = flags;
      if (request === undefined && (guardianSignature ?? empty ?? flags.via) !== undefined) invalid('--request', 'name the file that step 1 wrote.');
      if (request !== undefined && !empty && guardianSignature === undefined) invalid('--guardian-signature', 'needed to create the account. The guardian gets it on another device: azeth guardian sign-creation <file>');
      const text = request === undefined ? undefined : readRequestFile(request);
      kit = await createKit(resolveOptions(cmd));
      if (text === undefined) await requestCreation(kit, paramsFromFlags(kit, flags), flags.out);
      else if (empty) handOver(kit, await kit.prepareEmptyAccount({ request: text, ...(guardianSignature ? { guardianSignature: guardianSignature as Hex } : {}) }), flags.out ?? `${request!.replace(/\.json$/, '')}-empty.json`);
      else await create(kit, text, guardianSignature!, flags.via);
    } catch (err) {
      fail(err);
    } finally {
      await kit?.destroy();
    }
  });
