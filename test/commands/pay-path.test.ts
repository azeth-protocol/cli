import { describe, it, expect } from 'vitest';
import { describePaymentPath } from '../../src/commands/pay.js';

describe('azeth pay — payment path line', () => {
  it('names the path that paid', () => {
    expect(describePaymentPath({ paymentMethod: 'smart-account' })).toContain('PaymentAgreementModule.pay');
    expect(describePaymentPath({ paymentMethod: 'smart-account-slot', slot: { batchId: 2n, index: 7n, reused: true } }))
      .toBe('smart account → reserved payment slot #2/7 (re-sent, same payment)');
    expect(describePaymentPath({ paymentMethod: 'x402' })).toBe('owner EOA (no smart account)');
  });
});
