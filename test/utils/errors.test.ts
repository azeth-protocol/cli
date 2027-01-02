import { AzethError } from '@azeth/common';
import { HttpRequestError } from 'viem';
import { describe, expect, it } from 'vitest';
import { plain } from '../../src/utils/display.js';
import { describeError } from '../../src/utils/errors.js';

const TX = `0x${'ab'.repeat(32)}`;

describe('describeError', () => {
  it('a payment without an answer: names the payment and never says to pay again', () => {
    const text = describeError(new AzethError('The seller did not answer.', 'PAYMENT_FAILED', { paid: true, txHash: TX, reason: 'PAID_WITHOUT_ANSWER' }));
    expect(text).toMatch(new RegExp(`Do not pay again.*--paid-tx ${TX}`));
    expect(text.match(new RegExp(TX, 'g'))).toHaveLength(1);
  });

  it('a slot that was settled has no transaction: it names the slot, no hash that does not exist', () => {
    const text = describeError(new AzethError('Already paid.', 'PAYMENT_FAILED', { paid: true, reason: 'ALREADY_SETTLED', batchId: '3', index: '7' }));
    expect(text).toMatch(/Do not pay again/);
    expect(text).toMatch(/second payment/);
    expect(text).toContain('slot #3/7');
    expect(text).not.toMatch(/undefined|--paid-tx/);
  });

  it('a signed payment without an answer keeps its words, and nothing advises to pay another way', () => {
    const text = describeError(new AzethError('The signed payment has left. The seller can still settle it until then.', 'INTERNAL_ERROR', { errorName: 'OutcomeUnknown', settleableUntil: 1, batchId: '3', index: '7' }));
    expect(text).toMatch(/^The signed payment has left.*\n  .*slot #3\/7/);
    expect(text).not.toMatch(/undefined|--paid-tx|Operation:/);
  });

  it.each([
    ['a payment', { url: 'https://a.example', reason: 'NO_ACCOUNT_NAMED' }], ['anything else', { owner: TX.slice(0, 42) }],
  ])('a key without a known account, for %s: how to name it here, not in the code of the SDK', (_, details) => {
    const text = describeError(new AzethError('No Azeth account is known. Name it with `useAccount(address)` or `prepareAccount`.', 'ACCOUNT_NOT_FOUND', details));
    expect(text).toMatch(/No Azeth account is known for this key.*--account <address>.*azeth init/s);
    expect(text).not.toMatch(/useAccount|prepareAccount|undefined/);
  });

  it('an address that is no account of ours keeps its own words', () => {
    expect(describeError(new AzethError('0x12 is no account that this version serves.', 'ACCOUNT_NOT_FOUND', { address: '0x12' }))).toBe('0x12 is no account that this version serves.');
  });

  it.each<[string, AzethError, RegExp]>([
    ['a warning', new AzethError('x', 'UNAUTHORIZED', { reason: 'NEEDS_OVERRIDE', warnings: [{ code: 'A' }, { code: 'B' }, { code: 'A' }] }), /--accept A,B$/],
    ['a missing module', new AzethError('x', 'MODULE_NOT_INSTALLED', { module: 'trade' }), /azeth propose module trading$/],
    ['a payment for both keys', new AzethError('x', 'BUDGET_EXCEEDED', { signatures: 'both' }), /azeth cosign request$/],
    ['a transaction that was sent', new AzethError('x', 'CONTRACT_ERROR', { txHash: TX }), new RegExp(`Tx Hash: ${TX}$`)],
    ['an operation nobody answered for', new AzethError('x', 'INTERNAL_ERROR', { errorName: 'OutcomeUnknown', userOpHash: TX }), new RegExp(`Operation: ${TX}$`)],
  ])('says what helps after %s', (_, err, text) => {
    expect(describeError(err)).toMatch(text);
  });

  it('gives no hint for a payment that is above the limits of both keys', () => {
    expect(describeError(new AzethError('Too much.', 'BUDGET_EXCEEDED', { signatures: 'none' }))).toBe('Too much.');
  });

  it('never shows the address of an endpoint', () => {
    expect(describeError(new HttpRequestError({ url: 'https://rpc.example/secret', status: 500 }))).not.toContain('secret');
  });
});

describe('plain', () => {
  it('leaves nothing that moves a cursor, hides text or turns its direction', () => {
    expect(plain('a\u001b[2Kb\u202ec\u200bd\ne\u0007f\u2028g')).toBe('ab c d e f g');
  });
});
