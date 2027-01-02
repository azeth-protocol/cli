import { readFileSync } from 'node:fs';
import { isAddress } from 'viem';
import { AZETH_CONTRACTS, AzethError, isValidChainName, type AzethContractAddresses, type SupportedChainName } from '@azeth/common';

const KEYS = [...Object.keys(AZETH_CONTRACTS.baseSepolia) as (keyof AzethContractAddresses)[], 'tradeModule', 'feeSchedule'] as const;

/** Contracts somebody named for a chain that this package does not know them on, for example a local copy. */
export interface NamedContracts {
  /** Where they come from. */
  file?: string;
  contractAddresses: Partial<AzethContractAddresses>;
  tradeModule?: `0x${string}`;
  feeSchedule?: `0x${string}`;
}

function refuse(message: string): never {
  throw new AzethError(`AZETH_CONTRACTS_FILE: ${message}`, 'INVALID_INPUT', { variable: 'AZETH_CONTRACTS_FILE' });
}

/** Read the file that AZETH_CONTRACTS_FILE names: `{ "<chain>": { "factory": "0x...", ... } }`. Without the variable nothing is named.
 *  @throws AzethError INVALID_INPUT for anything that is not exactly that */
export function readNamedContracts(chain: SupportedChainName): NamedContracts {
  const file = process.env['AZETH_CONTRACTS_FILE']?.trim();
  if (!file) return { contractAddresses: {} };
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch {
    return refuse(`cannot read the file ${file}.`);
  }
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    return refuse('the file is no valid JSON.');
  }
  const entries = (value: unknown, what: string): [string, unknown][] => (
    typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : refuse(`${what} is no object.`)
  );
  const chains = new Map(entries(content, 'the file').map(([name, contracts]) => {
    if (!isValidChainName(name)) return refuse(`"${name.slice(0, 40)}" is no chain.`);
    return [name, entries(contracts, name)];
  }));
  const { tradeModule, feeSchedule, ...contractAddresses } = Object.fromEntries((chains.get(chain) ?? []).map(([key, address]) => {
    if (!KEYS.some((known) => known === key)) return refuse(`"${key.slice(0, 40)}" is no contract that this version knows. Known: ${KEYS.join(', ')}.`);
    if (typeof address !== 'string' || !isAddress(address)) return refuse(`${key} is no address, or its letter case does not fit its checksum.`);
    return [key, address];
  }));
  return { ...(chains.has(chain) ? { file } : {}), contractAddresses, ...(tradeModule ? { tradeModule } : {}), ...(feeSchedule ? { feeSchedule } : {}) };
}
