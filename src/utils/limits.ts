import { parseUnits } from 'viem';
import { AzethError } from '@azeth/common';

/** Parse a USD flag value strictly: the whole string must be a number ("1.5abc" is rejected,
 *  unlike parseFloat). Range and precision are checked by the SDK.
 *  @param raw - The flag value as typed
 *  @param flag - Flag name for the error message
 *  @throws AzethError INVALID_INPUT if the value is not a number */
export function parseUsdFlag(raw: string, flag: string): number {
  const n = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new AzethError(`${flag} must be a positive number of USD (got "${raw}").`, 'INVALID_INPUT', { flag });
  }
  return n;
}

/** Parse an amount with decimals exactly, without floating-point numbers, e.g. "1.5" with 6 decimals -> 1500000n.
 *  @param raw - The flag value as typed
 *  @param decimals - Decimals of the unit; more decimal places than that are refused, not rounded
 *  @param flag - Flag name for the error message
 *  @throws AzethError INVALID_INPUT if the value is not a positive plain number */
export function parseAmountFlag(raw: string, decimals: number, flag: string): bigint {
  const match = /^\d{1,60}(?:\.(\d{1,60}))?$/.exec(raw.trim());
  if (!match) throw new AzethError(`${flag} must be a positive number like 1000 or 0.5, without other signs (got "${raw}").`, 'INVALID_INPUT', { flag });
  if ((match[1]?.length ?? 0) > decimals) throw new AzethError(`${flag} must not have more than ${decimals} decimal places (got "${raw}").`, 'INVALID_INPUT', { flag });
  const value = parseUnits(raw.trim(), decimals);
  if (value === 0n) throw new AzethError(`${flag} must be a positive number (got "${raw}").`, 'INVALID_INPUT', { flag });
  return value;
}

/** Parse a whole number, zero or above.
 *  @param raw - The flag value as typed
 *  @param flag - Flag name for the error message
 *  @throws AzethError INVALID_INPUT for anything else */
export function parseWholeFlag(raw: string, flag: string): number {
  if (!/^\d{1,9}$/.test(raw.trim())) throw new AzethError(`${flag} must be a whole number (got "${raw}").`, 'INVALID_INPUT', { flag });
  return Number(raw);
}
