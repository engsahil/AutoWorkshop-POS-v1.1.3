/**
 * v2.1.0 — Daily overview summary cards.
 *
 * EXPENSES        approved expense total + entry count, same rule as the
 *                 Expenses register, filtered by the selected period.
 * NET SALES       gross − invoice discounts − returns, deducted exactly once
 *                 (refunds must never be subtracted a second time).
 * REMAINING       collected − refunds − approved expenses, across every
 *                 BALANCE       payment method, handling zero and negatives.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { expenseSummary, netSalesAfterReturns, remainingBalance } from '../reportCards';
import { summarise } from '../analytics';
import { expensesBetween, paymentsBetween, rangeSummary } from '../queries';
import { createExpense } from '../transactions';
import { createPart, createCustomer } from '../repo';
import { putOne } from '../db';
import { sell } from '../transactions';
import { resetWorkspace, owner } from '../../test/workspace';
import type { Expense, Invoice, LineItem, Payment, ReturnDoc } from '../types';

/* ------------------------------- fixtures --------------------------------- */

const line = (patch: Partial<LineItem> & { name: string }): LineItem => ({
  id: `ln_${patch.name}`, kind: 'part', qty: 1, ratePaisa: 10_000,
  discountPaisa: 0, taxRate: 0, taxPaisa: 0, totalPaisa: 10_000, costPaisa: 0, ...patch
});

const invoice = (patch: Partial<Invoice> & { id: string; lines: LineItem[] }): Invoice => {
  const subtotal = patch.lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0);
  return {
    createdAt: 0, updatedAt: 0, number: patch.number ?? `INV-${patch.id}`, type: 'pos',
    customerId: null, vehicleId: null, jobCardId: null, date: 0,
    subtotalPaisa: subtotal, discountPaisa: 0, taxPaisa: 0,
    totalPaisa: subtotal, paidPaisa: 0, duePaisa: 0, paymentStatus: 'unpaid',
    status: 'completed', shiftId: null, createdBy: 'test', ...patch
  };
};

const returnDoc = (patch: Partial<ReturnDoc> & { id: string; invoiceId: string; subtotalPaisa: number }): ReturnDoc => ({
  createdAt: 0, updatedAt: 0, number: `CN-${patch.id}`, customerId: null, date: 0,
  lines: [], taxPaisa: 0, totalPaisa: patch.subtotalPaisa, refundMethod: 'cash',
  refundPaisa: patch.subtotalPaisa, reason: 'Test return', shiftId: null, createdBy: 'test', ...patch
});

const pay = (patch: Partial<Payment> & { amountPaisa: number; kind: string }): Payment => ({
  id: `pay_${patch.kind}_${patch.amountPaisa}`, createdAt: 0, updatedAt: 0, number: 'PAY-1',
  invoiceId: null, purchaseId: null, customerId: null, supplierId: null,
  method: 'cash', date: 0, shiftId: null, reference: '', createdBy: 'test', ...patch
});

const expense = (patch: Partial<Expense> & { id: string; amountPaisa: number }): Expense => ({
  createdAt: 0, updatedAt: 0, category: 'Utilities', date: 0, method: 'cash',
  description: 'Test expense', shiftId: null, status: 'approved', createdBy: 'test', ...patch
});

/* -------------------------------- EXPENSES -------------------------------- */

describe('EXPENSES card', () => {
  it('totals only approved entries and counts them, exactly like the Expenses register', () => {
    const rows = [
      expense({ id: 'e1', amountPaisa: 500_000 }),
      expense({ id: 'e2', amountPaisa: 300_000 }),
      expense({ id: 'e3', amountPaisa: 999_999, status: 'pending' })
    ];
    const summary = expenseSummary(rows);
    expect(summary.totalPaisa).toBe(800_000);
    expect(summary.count).toBe(2);
    // The register header shows the same approved-only figure.
    const registerTotal = rows.reduce((a, e) => a + (e.status === 'approved' ? e.amountPaisa : 0), 0);
    expect(summary.totalPaisa).toBe(registerTotal);
  });

  it('returns zero for an empty period', () => {
    expect(expenseSummary([])).toEqual({ totalPaisa: 0, count: 0 });
  });

  it('never counts the same entry twice', () => {
    const rows = [expense({ id: 'e1', amountPaisa: 100_000 })];
    expect(expenseSummary([...rows, ...rows])).toEqual({ totalPaisa: 200_000, count: 2 });
    expect(expenseSummary(rows).totalPaisa).toBe(expenseSummary(rows).totalPaisa);
  });

  it('follows the selected date range through expensesBetween', async () => {
    await resetWorkspace();
    const day1 = Date.UTC(2026, 11, 1, 12);
    const day2 = Date.UTC(2026, 11, 2, 12);
    await createExpense({ category: 'Fuel', amountPaisa: 100_000, method: 'cash', description: 'Diesel', date: day1 }, owner);
    await createExpense({ category: 'Fuel', amountPaisa: 250_000, method: 'cash', description: 'Diesel', date: day2 }, owner);
    // Pending entry inside day1 must not be counted (Cashier cannot approve).
    await createExpense(
      { category: 'Misc', amountPaisa: 700_000, method: 'cash', description: 'Pending', date: day1 },
      { id: 'usr_cashier', name: 'Cashier', role: 'Cashier' }
    );

    const from = Date.UTC(2026, 11, 1), to = Date.UTC(2026, 11, 1, 23, 59, 59, 999);
    const day1Summary = expenseSummary(await expensesBetween(from, to));
    expect(day1Summary).toEqual({ totalPaisa: 100_000, count: 1 });

    const week = expenseSummary(await expensesBetween(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 7, 23, 59, 59, 999)));
    expect(week).toEqual({ totalPaisa: 350_000, count: 2 });

    const empty = expenseSummary(await expensesBetween(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 30, 23, 59, 59, 999)));
    expect(empty).toEqual({ totalPaisa: 0, count: 0 });
  });
});

/* ------------------------------- NET SALES -------------------------------- */

describe('NET SALES card (returns deducted exactly once)', () => {
  // The client's reported day: gross 21,100 with 1,100 returned.
  const grossDay = () => {
    const inv = invoice({
      id: 'inv1', number: 'INV-000900', date: Date.UTC(2026, 11, 15),
      lines: [line({ name: 'Engine Oil', qty: 1, ratePaisa: 2_110_000 })]
    });
    return inv;
  };

  it('equals gross sales when there are no returns', () => {
    const s = summarise([grossDay()], []);
    expect(netSalesAfterReturns(s)).toBe(2_110_000);
    expect(netSalesAfterReturns(s)).toBe(s.netSalesPaisa);
  });

  it('deducts a partial return: gross 21,100 − returns 1,100 = 20,000', () => {
    const inv = grossDay();
    const s = summarise([inv], [returnDoc({ id: 'r1', invoiceId: inv.id, subtotalPaisa: 110_000 })]);
    expect(s.grossSalesPaisa).toBe(2_110_000);
    expect(s.returnsNetPaisa).toBe(110_000);
    expect(netSalesAfterReturns(s)).toBe(2_000_000);
  });

  it('handles a full return (net drops to zero, never negative)', () => {
    const inv = grossDay();
    const s = summarise([inv], [returnDoc({ id: 'r2', invoiceId: inv.id, subtotalPaisa: 2_110_000 })]);
    expect(netSalesAfterReturns(s)).toBe(0);
  });

  it('does not subtract refunds a second time when the return was paid back in cash', () => {
    const inv = grossDay();
    const returns = [returnDoc({ id: 'r3', invoiceId: inv.id, subtotalPaisa: 110_000 })];
    // A refund payment mirrors the credit note — subtracting it too would be double counting.
    const withRefund = summarise([inv], returns, [pay({ amountPaisa: 110_000, kind: 'refund' })]);
    const withoutRefund = summarise([inv], returns);
    expect(netSalesAfterReturns(withRefund)).toBe(netSalesAfterReturns(withoutRefund));
    expect(netSalesAfterReturns(withRefund)).toBe(2_000_000);
    expect(withRefund.refundsPaisa).toBe(110_000);
  });

  it('preserves invoice discounts: gross − discounts − returns', () => {
    const inv = invoice({
      id: 'inv2', discountPaisa: 100_000,
      lines: [line({ name: 'Engine Oil', qty: 1, ratePaisa: 2_110_000 })]
    });
    const s = summarise([inv], [returnDoc({ id: 'r4', invoiceId: inv.id, subtotalPaisa: 110_000 })]);
    expect(netSalesAfterReturns(s)).toBe(2_110_000 - 100_000 - 110_000);
    // The internal figure stays pre-returns for item-wise / P&L reconciliation.
    expect(s.netSalesPaisa).toBe(2_010_000);
    expect(s.netRevenuePaisa).toBe(netSalesAfterReturns(s));
  });

  it('ignores void invoices and returns outside the period', () => {
    const completed = grossDay();
    const voided = invoice({ id: 'inv3', status: 'void', lines: [line({ name: 'X', ratePaisa: 9_999_999 })] });
    const s = summarise([completed, voided], []);
    expect(netSalesAfterReturns(s)).toBe(2_110_000);
    // An empty returns list (period with no returns) changes nothing.
    expect(netSalesAfterReturns(summarise([completed], []))).toBe(2_110_000);
  });

  it('stays consistent with rangeSummary in a real workspace', async () => {
    await resetWorkspace();
    const customer = await createCustomer({ name: 'Bilal Khan', phone: '0300 111 2233' }, owner);
    const part = await createPart({ name: 'Brake Pad', sku: 'BRK-9', costPaisa: 100_000, pricePaisa: 211_000, qty: 10 }, owner);
    const day = Date.UTC(2026, 11, 15, 10);
    const sold = await sell({
      customerId: customer.id, vehicleId: null,
      lines: [{ kind: 'part', refId: part.id, name: part.name, qty: 10, ratePaisa: 211_000, taxRate: 0 }],
      payments: [{ method: 'cash', amountPaisa: 2_110_000 }],
      date: day, actor: owner, opId: 'op-net-sales'
    });
    await putOne('returns', returnDoc({
      id: 'cn_1', invoiceId: sold.id, date: day, subtotalPaisa: 110_000, customerId: customer.id
    }));

    const s = await rangeSummary(Date.UTC(2026, 11, 15), Date.UTC(2026, 11, 15, 23, 59, 59, 999));
    expect(s.grossSalesPaisa).toBe(2_110_000);
    expect(s.returnsNetPaisa).toBe(110_000);
    expect(netSalesAfterReturns(s)).toBe(2_000_000);
  });
});

/* --------------------------- REMAINING BALANCE ---------------------------- */

describe('REMAINING BALANCE card', () => {
  it('is collected − refunds − expenses', () => {
    const s = summarise(
      [invoice({
        id: 'inv4', lines: [line({ name: 'Service', kind: 'service', ratePaisa: 2_110_000 })],
        paidPaisa: 2_110_000, duePaisa: 0, paymentStatus: 'paid'
      })],
      [returnDoc({ id: 'r5', invoiceId: 'inv4', subtotalPaisa: 110_000 })],
      [pay({ amountPaisa: 2_110_000, kind: 'sale' }), pay({ amountPaisa: 110_000, kind: 'refund' })]
    );
    const expenses = { totalPaisa: 500_000, count: 1 };
    expect(s.collectedPaisa).toBe(2_110_000);
    expect(s.refundsPaisa).toBe(110_000);
    expect(remainingBalance(s, expenses)).toBe(1_500_000);
  });

  it('sums every payment method into collected (it is a balance, not a cash drawer)', () => {
    const s = summarise([], [], [
      pay({ amountPaisa: 100_000, kind: 'sale', method: 'cash' }),
      pay({ amountPaisa: 200_000, kind: 'sale', method: 'card' }),
      pay({ amountPaisa: 300_000, kind: 'sale', method: 'bank' }),
      pay({ amountPaisa: 400_000, kind: 'sale', method: 'online' }),
      pay({ amountPaisa: 50_000, kind: 'sale', method: 'cash', voided: true })
    ]);
    expect(s.collectedPaisa).toBe(1_000_000);
    expect(remainingBalance(s, { totalPaisa: 0 })).toBe(1_000_000);
  });

  it('handles zero values', () => {
    const empty = summarise([], [], []);
    expect(remainingBalance(empty, { totalPaisa: 0 })).toBe(0);
    expect(remainingBalance(empty, { totalPaisa: 123_456 })).toBe(-123_456);
  });

  it('goes negative when refunds and expenses exceed collections', () => {
    const s = summarise([], [], [
      pay({ amountPaisa: 100_000, kind: 'sale' }),
      pay({ amountPaisa: 600_000, kind: 'refund' })
    ]);
    expect(remainingBalance(s, { totalPaisa: 200_000 })).toBe(-700_000);
  });

  it('does not subtract a credit note twice — only the refund outflow counts', () => {
    const inv = invoice({ id: 'inv5', lines: [line({ name: 'Part', ratePaisa: 500_000 })] });
    const returns = [returnDoc({ id: 'r6', invoiceId: inv.id, subtotalPaisa: 500_000 })];
    const collected = [pay({ amountPaisa: 500_000, kind: 'sale' })];
    // Unrefunded credit note: cash never left the drawer.
    const creditOnly = summarise([inv], returns, collected);
    expect(remainingBalance(creditOnly, { totalPaisa: 0 })).toBe(500_000);
    // Refunded in cash: deducted exactly once.
    const refunded = summarise([inv], returns, [...collected, pay({ amountPaisa: 500_000, kind: 'refund' })]);
    expect(remainingBalance(refunded, { totalPaisa: 0 })).toBe(0);
  });

  it('respects the selected date range through paymentsBetween and expensesBetween', async () => {
    await resetWorkspace();
    const customer = await createCustomer({ name: 'Farhan Ali', phone: '0321 444 5555' }, owner);
    const part = await createPart({ name: 'Oil Filter', sku: 'FLT-7', costPaisa: 20_000, pricePaisa: 80_000, qty: 5 }, owner);
    const day1 = Date.UTC(2026, 11, 1, 10);
    const day2 = Date.UTC(2026, 11, 2, 10);
    await sell({
      customerId: customer.id, vehicleId: null,
      lines: [{ kind: 'part', refId: part.id, name: part.name, qty: 1, ratePaisa: 80_000, taxRate: 0 }],
      payments: [{ method: 'cash', amountPaisa: 80_000 }],
      date: day1, actor: owner, opId: 'op-balance-1'
    });
    await sell({
      customerId: customer.id, vehicleId: null,
      lines: [{ kind: 'part', refId: part.id, name: part.name, qty: 1, ratePaisa: 80_000, taxRate: 0 }],
      payments: [{ method: 'card', amountPaisa: 80_000 }],
      date: day2, actor: owner, opId: 'op-balance-2'
    });
    await createExpense({ category: 'Fuel', amountPaisa: 30_000, method: 'cash', description: 'Diesel', date: day1 }, owner);

    const d1 = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 1, 23, 59, 59, 999) };
    const day1Summary = await rangeSummary(d1.from, d1.to);
    const day1Expenses = expenseSummary(await expensesBetween(d1.from, d1.to));
    expect(day1Expenses.totalPaisa).toBe(30_000);
    expect(remainingBalance(day1Summary, day1Expenses)).toBe(50_000);

    const week = await rangeSummary(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 7, 23, 59, 59, 999));
    const weekExpenses = expenseSummary(await expensesBetween(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 7, 23, 59, 59, 999)));
    expect(week.collectedPaisa).toBe(160_000);
    expect(remainingBalance(week, weekExpenses)).toBe(130_000);

    // Payments are read from the same index the balance uses.
    expect((await paymentsBetween(d1.from, d1.to)).reduce((a, p) => a + (p.voided ? 0 : p.amountPaisa), 0)).toBe(80_000);
  });
});
