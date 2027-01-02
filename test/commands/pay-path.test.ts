import { describe, it, expect } from 'vitest';
import { againstPaying, describePaymentPath, describePaymentMade } from '../../src/commands/pay.js';

describe('azeth pay — payment path line', () => {
  it('names the path that paid', () => {
    expect(describePaymentPath({ paymentMethod: 'smart-account' })).toBe('transfer of the account (seller with the Azeth toolkit)');
    expect(describePaymentPath({ paymentMethod: 'smart-account-slot', slot: { batchId: 2n, index: 7n, reused: true } }))
      .toBe('reserved payment slot #2/7 of the account (re-sent, same payment)');
    expect(describePaymentPath({ paymentMethod: 'agreement' })).toContain('nothing paid now');
  });
});

describe('azeth pay — whether a payment was made', () => {
  it('says that nobody knows it yet when the seller answered a signed payment with an error', () => {
    expect(describePaymentMade({ paymentMade: true })).toBe('Yes');
    expect(describePaymentMade({ paymentMade: false })).toBe('No');
    expect(describePaymentMade({ paymentMade: true, settleableUntil: 1_800_000_000 })).toMatch(/Not known.*can still settle it until 2027-01-15T08:00:00.000Z.*Pay nobody else for the same thing before that/);
  });
});

describe('azeth pay — not paying twice', () => {
  it('takes an agreement or a payment that was made', () => {
    const hash = `0x${'ab'.repeat(32)}`;
    expect(againstPaying({})).toEqual({});
    expect(againstPaying({ agreement: '0' })).toEqual({ agreementId: 0n });
    expect(againstPaying({ paidTx: hash })).toEqual({ paidTxHash: hash });
  });

  it.each([[{ agreement: '-1' }, /--agreement/], [{ agreement: '1e3' }, /--agreement/], [{ paidTx: '0x12' }, /--paid-tx/]])('refuses %j', (options, reason) => {
    expect(() => againstPaying(options)).toThrow(reason);
  });
});
