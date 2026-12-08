import { AzethError, formatTokenAmount } from '@azeth/common';

/** Parse a USD flag value strictly: the whole string must be a number ("1.5abc" is rejected,
 *  unlike parseFloat). Range and precision checks happen in `spendingLimitsToWad`.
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

/** Format an 18-decimal USD limit for display, e.g. 5n * 10n ** 16n -> "$0.05".
 *  @param wad - 18-decimal USD amount */
export function formatUsdLimit(wad: bigint): string {
  return `$${formatTokenAmount(wad, 18, 6)}`;
}
