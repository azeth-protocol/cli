import { writeFileSync } from 'node:fs';
import { Argument, Command } from 'commander';
import chalk from 'chalk';
import { decodeAbiParameters, getAbiItem, isHex, zeroAddress, zeroHash } from 'viem';
import { CCTP, EMERGENCY_ADDRESS_NOTE, SUPPORTED_CHAINS, findKnownToken, proposalToText, toBridgeRecipient, type ProposalChange, type ReviewedModuleKey } from '@azeth/common';
import { TradeModuleAbi } from '@azeth/common/abis';
import type { AzethKit, ModuleSelection, OwnerPath } from '@azeth/sdk';
import { endText, printRows } from '../utils/account-view.js';
import { parseChain } from '../utils/config.js';
import { acceptedCodes, bridgeRecipients } from '../utils/creation.js';
import { plain, printField, printHeader, printSuccess, printWarnings } from '../utils/display.js';
import { parseAmountFlag, parseWholeFlag } from '../utils/limits.js';
import { addressFlag, collect, invalid, tokenFlag, withKit } from '../utils/run.js';
import { viaOption } from './exit.js';
import { limitOptions, limitsFromFlags, printOpenAllowances, type LimitFlags } from './limits.js';
import { parseTokenList } from './trade.js';

const DAY = 86_400;
const MODULE_KEYS: Record<string, ReviewedModuleKey> = { trading: 'trade', bridge: 'bridge', agreements: 'agreements', identity: 'identity', ratings: 'ratings' };

const proposeCommand = new Command('propose')
  .description('Ask the guardian for a change: looser limits, a token, a module, another key, the end of a freeze. Nothing changes until the guardian confirms it within 72 hours')
  .option('--account <address>', 'Your account (default: your first)');

/** A command that files one change. It is simulated first and not filed if it would fail. */
function change(usage: string, description: string): { command: Command; files: <F extends object>(build: (kit: AzethKit, flags: F, args: string[]) => Promise<ProposalChange> | ProposalChange) => void } {
  const command = proposeCommand.command(usage).description(description)
    .option('--accept <codes>', 'Warnings you say yes to, separated by commas. The guardian is asked again')
    .option('--out <file>', 'Also write the change to a file, for a guardian whose endpoint serves no events')
    .addOption(viaOption());
  return {
    command,
    files: (build) => {
      command.action(async (...all: unknown[]) => {
        const cmd = all.at(-1) as Command;
        const flags = cmd.opts<{ accept?: string; via?: OwnerPath; out?: string }>();
        await withKit(cmd, async (kit) => {
          const accept = acceptedCodes(flags.accept);
          await file(kit, await build(kit, flags as never, cmd.args), { accept, via: flags.via }, flags.out);
        });
      });
    },
  };
}

async function file(kit: AzethKit, wanted: ProposalChange, options: Pick<Parameters<AzethKit['propose']>[0], 'accept' | 'via'>, out?: string): Promise<void> {
  const { proposal, decoded, warnings, alsoNeeded, openAllowances, txHash, via } = await kit.propose({ change: wanted, ...options });
  printHeader(plain(decoded.title));
  printRows(decoded.rows);
  printWarnings(warnings);
  printHeader('Filed for the Guardian');
  printField('Change', proposal.id);
  printField('Can be confirmed until', endText(proposal.expiry));
  printField('Tx Hash', `${chalk.cyan(txHash)} (${via === 'operation' ? 'paid by the account' : 'paid by the owner key'})`);
  printSuccess(`Nothing has changed yet. The guardian confirms it on another device: azeth guardian confirm ${proposal.id}`);
  if (wanted.type === 'setEmergencyAddress') console.log(`  ${EMERGENCY_ADDRESS_NOTE} The guardian is asked this too.`);
  if (out !== undefined) {
    try {
      writeFileSync(out, proposalToText(proposal, SUPPORTED_CHAINS[kit.chainName].id));
      printField('File', `${out}. The guardian can name it instead of the change: azeth guardian confirm <file>`);
    } catch {
      printWarnings([`The change is filed, but the file ${out} could not be written.`]);
    }
  }
  if (alsoNeeded === 'setEmergencyAddress') {
    printWarnings(['The emergency address is the key of the old guardian. Ask for a new one too, once this change is confirmed (confirming one ends the others): azeth propose emergency-address <address>']);
  }
  if (openAllowances) printOpenAllowances(openAllowances, kit.chainName);
}

const limits = change('limits', 'Change limits. What you do not name stays. Lower ones need nobody: azeth limits tighten');
limitOptions(limits.command);
limits.files<LimitFlags>(async (kit, flags) => {
  const wanted = limitsFromFlags(flags);
  return { type: 'setLimits', limits: { ...(await kit.getAccountState()).limits, ...wanted } };
});

const token = change('token', 'Let the account spend a token, or change how it is priced');
token.command
  .argument('<token>', 'Symbol or address; "native" for the native currency')
  .option('--feed <address>', 'Price feed in dollars. Needed for a token this version does not know')
  .option('--max-age <seconds>', 'Oldest price that counts')
  .option('--min-price <usd>', 'Lowest price of one token that counts')
  .option('--max-price <usd>', 'Highest price of one token that counts');
token.files<{ feed?: string; maxAge?: string; minPrice?: string; maxPrice?: string }>((kit, { feed, maxAge, minPrice, maxPrice }, [raw = '']) => {
  const address = tokenFlag(raw, kit.chainName, '<token>');
  const known = findKnownToken(kit.chainName, address);
  const need = (what: string): never => invalid(what, `needed: this version does not know ${address} on ${kit.chainName}.`);
  return {
    type: 'setToken', token: {
      token: address,
      feed: feed === undefined ? known?.feed ?? need('--feed') : addressFlag(feed, '--feed'),
      maxAge: maxAge === undefined ? known?.maxAge ?? need('--max-age') : parseWholeFlag(maxAge, '--max-age'),
      minPriceUSD: minPrice === undefined ? known?.minPriceUSD ?? need('--min-price') : parseAmountFlag(minPrice, 18, '--min-price'),
      maxPriceUSD: maxPrice === undefined ? known?.maxPriceUSD ?? need('--max-price') : parseAmountFlag(maxPrice, 18, '--max-price'),
    },
  };
});

const spender = change('spender', 'Let an address receive allowances of the account');
spender.command.argument('<address>', 'The spender');
spender.files((_, __, [raw = '']) => ({ type: 'allowSpender', spender: addressFlag(raw, '<address>') }));

interface TradingFlags { tokens?: string; days?: string; bandBps?: string; volume?: string; maxLoss?: string }
const tradingOptions = (command: Command): Command => command
  .option('--tokens <list>', 'Trading: tokens separated by commas, symbols or token:feed:max-age-in-seconds:lowest-price:highest-price')
  .option('--days <n>', 'Trading: days until nobody may trade any more (default: 90)')
  .option('--band-bps <n>', 'Trading: how far below the price feeds a trade may end, in basis points (default: 100)')
  .option('--volume <usd>', 'Trading: most volume in any 24 hours (default: the daily limit)')
  .option('--max-loss <usd>', 'Trading: most loss until both keys reset it (default: a twentieth of the daily limit)');

async function expiryIn(kit: AzethKit, days: string): Promise<number> {
  const count = parseWholeFlag(days, '--days');
  if (count < 1 || count > 364) invalid('--days', 'must be between 1 and 364.');
  return Number((await kit.publicClient.getBlock()).timestamp) + count * DAY;
}

async function tradingFrom(kit: AzethKit, { tokens, days, bandBps, volume, maxLoss }: TradingFlags): Promise<NonNullable<ModuleSelection['trading']>> {
  if (tokens === undefined) return invalid('--tokens', 'name the tokens the account may trade.');
  return {
    tokens: parseTokenList(tokens, '--tokens'),
    ...(days !== undefined ? { expiry: await expiryIn(kit, days) } : {}), ...(bandBps !== undefined ? { bandBps: parseWholeFlag(bandBps, '--band-bps') } : {}),
    ...(volume !== undefined ? { volumeLimitUSD: parseAmountFlag(volume, 18, '--volume') } : {}), ...(maxLoss !== undefined ? { lossLimitUSD: parseAmountFlag(maxLoss, 18, '--max-loss') } : {}),
  };
}

const moduleArgument = (): Argument => new Argument('<module>', 'Which one').choices(Object.keys(MODULE_KEYS));

const install = change('module', 'Install one of the reviewed modules. A module has full power over the funds');
tradingOptions(install.command.addArgument(moduleArgument()))
  .option('--recipient <chain=address>', 'Bridge: who receives USDC on another chain. Can be repeated', collect, [])
  .option('--accept-modules-without-audit', 'Needed on a mainnet for agreements, identity and ratings: they had no external audit');
install.files<TradingFlags & { recipient: string[]; acceptModulesWithoutAudit?: true }>(async (kit, flags, [name = '']) => {
  const recipients = bridgeRecipients(flags.recipient, '--recipient');
  if (name === 'bridge' && recipients.length === 0) invalid('--recipient', 'name at least one recipient, for example --recipient arcTestnet=0x...');
  const selection: ModuleSelection = {
    ...(name === 'trading' ? { trading: await tradingFrom(kit, flags) } : {}), ...(name === 'bridge' ? { bridge: { recipients } } : {}),
    ...(name === 'agreements' ? { agreements: {} } : {}), ...(name === 'identity' ? { identity: {} } : {}), ...(name === 'ratings' ? { ratings: true } : {}),
    ...(flags.acceptModulesWithoutAudit ? { acceptModulesWithoutAudit: true } : {}),
  };
  const [wanted] = await kit.moduleChanges(selection);
  return wanted ?? invalid('<module>', 'is none of the reviewed modules.');
});

const remove = change('remove-module', 'Remove a module. Allowances it has stay until you take them back');
remove.command.argument('<module>', `${Object.keys(MODULE_KEYS).join(', ')}, or the address of a module`);
remove.files((kit, _, [raw = '']) => {
  const key = MODULE_KEYS[raw];
  return { type: 'removeModule', module: key ? kit.modules[key] ?? invalid('<module>', `has no known address on ${kit.chainName}.`) : addressFlag(raw, '<module>'), data: '0x' };
});

const settings = change('trading-settings', 'Replace all settings of the trades');
tradingOptions(settings.command);
settings.files<TradingFlags>(async (kit, flags) => {
  // Installation and settings take the same values, so both get the same defaults and checks
  const [first] = await kit.moduleChanges({ trading: await tradingFrom(kit, flags) });
  const [values, tokens] = decodeAbiParameters(getAbiItem({ abi: TradeModuleAbi, name: 'configure' }).inputs, first!.settings);
  return { type: 'configureTrading', settings: values, tokens };
});

const agent = change('trading-time', 'Set a new time until which the account may trade');
agent.command
  .requiredOption('--days <n>', 'Days from now (1 to 364)')
  .option('--agent <address>', 'Let another key trade instead of the account itself. That key goes on trading after the owner key was replaced');
agent.files<{ days: string; agent?: string }>(async (kit, flags) => ({
  type: 'setTradingAgent', agent: flags.agent === undefined ? await kit.resolveSmartAccount() : addressFlag(flags.agent, '--agent'), expiry: await expiryIn(kit, flags.days),
}));

change('resume-trading', 'Allow trades again after a halt').files(() => ({ type: 'resumeTrading' }));
change('reset-loss', 'Set the counted loss of the trades back to zero. Look first at what used it up').files(() => ({ type: 'resetTradingLoss' }));

const recipient = change('recipient', 'Change who receives USDC of the bridge on another chain');
recipient.command.argument('<chain>', 'The destination').argument('<address>', 'The recipient there, or "none" to close the destination');
recipient.files((_, __, [chain = '', address = '']) => (
  { type: 'setBridgeRecipient', domain: CCTP[parseChain(chain)].domain, recipient: address === 'none' ? zeroHash : toBridgeRecipient(addressFlag(address, '<address>')) }
));

const owner = change('owner', 'Replace the owner key. After a theft: the guardian freezes, the new key signs, then this, then unfreeze');
owner.command.argument('<address>', 'The new key').requiredOption('--proof <hex>', 'What the new key printed with: azeth propose sign-as-new-owner');
owner.files<{ proof: string }>((_, { proof }, [raw = '']) => (
  { type: 'replaceOwner', newOwner: addressFlag(raw, '<address>'), proof: isHex(proof, { strict: true }) ? proof : invalid('--proof', 'must be hex, starting with 0x.') }
));

proposeCommand
  .command('sign-as-new-owner')
  .description('Run this with the NEW key: it signs that it takes over the account in --account. Sends nothing. Counts until the next freeze, its end or a new key')
  .action(async (_opts, cmd: Command) => withKit(cmd, async (kit, account) => {
    const { newOwner, proof } = await kit.signOwnerProof(account ?? invalid('--account', 'name the account this key takes over.'));
    printHeader('Signed as the New Owner Key');
    printField('New key', newOwner);
    printField('Proof', proof);
    printSuccess('Nothing was sent. The present owner key files the change:');
    console.log(`  azeth propose owner ${newOwner} --proof ${proof}`);
  }, { anyKey: true }));

const guardian = change('guardian', 'Name a new guardian, who then has to accept. After a theft of the guardian\'s key: freeze, name, confirm, accept, then unfreeze');
guardian.command.argument('<address>', 'The new guardian, or "none" to withdraw a naming');
guardian.files((_, __, [raw = '']) => ({ type: 'nameGuardian', newGuardian: raw === 'none' ? zeroAddress : addressFlag(raw, '<address>') }));

const emergency = change('emergency-address', 'Change where an evacuation and an exit send the funds');
emergency.command.argument('<address>', 'The new address. It has to be able to receive every token of the account');
emergency.files((_, __, [raw = '']) => ({ type: 'setEmergencyAddress', newEmergencyAddress: addressFlag(raw, '<address>') }));

change('unfreeze', 'End a freeze. It also ends an emergency exit that is open and the naming of a guardian').files(() => ({ type: 'unfreeze' }));

const adopt = change('adopt-identity', 'Use an entry of the identity registry that was sent to the account');
adopt.command.argument('<number>', 'Number of the entry');
adopt.files((_, __, [raw = '']) => ({ type: 'adoptIdentity', tokenId: /^\d{1,78}$/.test(raw) ? BigInt(raw) : invalid('<number>', 'must be a whole number.') }));

export { proposeCommand };
