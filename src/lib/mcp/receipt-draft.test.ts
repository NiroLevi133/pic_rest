import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));

const { receiptDraftFromArgs } = await import('./tools');

const customer = { id: 'c1', name: 'דנה כהן', taxId: '123456789', address: 'הרצל 1, תל אביב', phone: '0501234567', email: 'd@x.co' };

describe('receiptDraftFromArgs', () => {
  it('fills the payer from the customer card and defaults the payment date to today', () => {
    const d = receiptDraftFromArgs({ customerId: 'c1', description: ' מקדמה ', payments: [{ method: 'BIT', amount: 50000 }] }, customer);
    expect(d.payer).toEqual({ name: 'דנה כהן', taxId: '123456789', address: 'הרצל 1, תל אביב', addressExempt: false, phone: '0501234567', email: 'd@x.co' });
    expect(d.description).toBe('מקדמה');
    expect(d.quoteId).toBeNull();
    expect(d.payments[0]).toMatchObject({ method: 'BIT', amount: 50000, reference: '' });
    expect(d.payments[0].receivedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('lets payer overrides win, including clearing a field', () => {
    const d = receiptDraftFromArgs({ customerId: 'c1', payer: { name: 'חברה בע"מ', address: '', addressExempt: true }, payments: [] }, customer);
    expect(d.payer.name).toBe('חברה בע"מ');
    expect(d.payer.address).toBe('');
    expect(d.payer.addressExempt).toBe(true);
    expect(d.payer.taxId).toBe('123456789');
  });
});
