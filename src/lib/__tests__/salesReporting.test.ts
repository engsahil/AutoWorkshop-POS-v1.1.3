/**
 * v1.2.0 — complete item-wise sales reporting.
 *
 * The daily, weekly and monthly sales reports must list every individually
 * sold spare part AND every billed service/labour line, each with its type,
 * quantity, unit selling price, line total and invoice reference. These tests
 * cover mixed invoices (parts + services on the same bill), items sold across
 * several invoices, discount handling and the period windows.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { itemSales } from '../itemSales';
import { summarise } from '../analytics';
import { invoicesBetween, dashboardData } from '../queries';
import { sell } from '../transactions';
import { createCustomer, createPart } from '../repo';
import { dbAll } from '../db';
import { dashboardPeriods } from '../time';
import { resetWorkspace, owner } from '../../test/workspace';
import type { Customer, Invoice, LineItem, Part } from '../types';

/* ------------------------------- pure fixtures ------------------------------- */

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

describe('item-wise sales reporting (v1.2.0)', () => {
  it('reports every part, service and labour line of a mixed invoice with type, unit price and line total', () => {
    const mixed = invoice({
      id: 'm1', number: 'INV-000101',
      lines: [
        line({ name: 'Engine Oil', refId: 'p_oil', qty: 2, ratePaisa: 150_000, costPaisa: 40_000 }),
        line({ name: 'Oil Change', refId: 's_oil', kind: 'service', qty: 1, ratePaisa: 50_000 }),
        line({ name: 'Brake Inspection', refId: 'l_brk', kind: 'labor', qty: 1, ratePaisa: 70_000 })
      ]
    });
    const { rows, totals } = itemSales([mixed], 'all');
    expect(rows.map((r) => r.name).sort()).toEqual(['Brake Inspection', 'Engine Oil', 'Oil Change']);
    expect(rows.find((r) => r.name === 'Engine Oil')).toMatchObject({
      typeLabel: 'Spare Part', kind: 'part', qty: 2, unitPaisa: 150_000,
      revenuePaisa: 300_000, invoiceNumbers: ['INV-000101'], invoiceCount: 1
    });
    expect(rows.find((r) => r.name === 'Oil Change')).toMatchObject({
      typeLabel: 'Service', kind: 'service', qty: 1, unitPaisa: 50_000,
      revenuePaisa: 50_000, invoiceNumbers: ['INV-000101']
    });
    expect(rows.find((r) => r.name === 'Brake Inspection')).toMatchObject({
      typeLabel: 'Labour', kind: 'labor', qty: 1, unitPaisa: 70_000,
      revenuePaisa: 70_000, invoiceNumbers: ['INV-000101']
    });
    expect(totals.revenuePaisa).toBe(420_000);
    expect(totals.distinctProducts).toBe(3);
    expect(totals.lineCount).toBe(3);
  });

  it('represents the same item sold across multiple invoices accurately and keeps every transaction reference', () => {
    const a = invoice({ id: 'a', number: 'INV-000102', lines: [line({ name: 'Engine Oil', refId: 'p_oil', qty: 2, ratePaisa: 150_000 })] });
    const b = invoice({ id: 'b', number: 'INV-000103', lines: [line({ name: 'Engine Oil', refId: 'p_oil', qty: 1, ratePaisa: 170_000 })] });
    const { rows } = itemSales([a, b], 'all');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      qty: 3, revenuePaisa: 470_000, invoiceCount: 2,
      invoiceNumbers: ['INV-000102', 'INV-000103']
    });
    // Quantity-weighted average of the unit prices actually billed.
    expect(rows[0].unitPaisa).toBe(Math.round(470_000 / 3));
  });

  it('applies line and invoice discounts to line totals while the unit price stays the billed rate', () => {
    const discounted = invoice({
      id: 'd1', number: 'INV-000104', discountPaisa: 10_000,
      lines: [
        line({ name: 'Engine Oil', refId: 'p_oil', qty: 2, ratePaisa: 150_000, discountPaisa: 20_000 }),
        line({ name: 'Oil Change', refId: 's_oil', kind: 'service', qty: 1, ratePaisa: 50_000 })
      ]
    });
    const { rows, totals } = itemSales([discounted], 'all');
    const oil = rows.find((r) => r.name === 'Engine Oil')!;
    const svc = rows.find((r) => r.name === 'Oil Change')!;
    expect(oil.unitPaisa).toBe(150_000);
    expect(svc.unitPaisa).toBe(50_000);
    // Existing discount logic: line gross 280k/50k, invoice ratio 320k/330k.
    expect(oil.revenuePaisa).toBe(271_515);
    expect(svc.revenuePaisa).toBe(48_485);
    expect(totals.revenuePaisa).toBe(320_000);
    expect(totals.revenuePaisa).toBe(discounted.subtotalPaisa - discounted.discountPaisa);
  });

  it('ignores void invoices and the legacy parts-only views still exclude services', () => {
    const mixed = invoice({
      id: 'm2', number: 'INV-000105',
      lines: [
        line({ name: 'Engine Oil', refId: 'p_oil', qty: 2, ratePaisa: 150_000 }),
        line({ name: 'Oil Change', refId: 's_oil', kind: 'service', qty: 1, ratePaisa: 50_000 })
      ]
    });
    const voided = invoice({ id: 'v1', number: 'INV-000106', status: 'void', lines: [line({ name: 'Engine Oil', refId: 'p_oil', qty: 9 })] });
    const all = itemSales([mixed, voided], 'all');
    expect(all.rows).toHaveLength(2);
    const parts = itemSales([mixed, voided], 'part');
    expect(parts.rows.map((r) => r.name)).toEqual(['Engine Oil']);
    // The unfiltered default stays parts-only, as before v1.2.0.
    expect(itemSales([mixed, voided]).rows.map((r) => r.name)).toEqual(['Engine Oil']);
  });
});

/* ------------------------- daily / weekly / monthly ------------------------- */

describe('daily, weekly and monthly item-wise sales windows', () => {
  // Fixed windows around 1–2 December 2026 so the expectations do not depend
  // on the date the suite runs. 1 Dec 2026 is a Tuesday, 30 Nov a Monday.
  const DAY = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 1, 23, 59, 59, 999) };
  const WEEK = { from: Date.UTC(2026, 10, 30), to: Date.UTC(2026, 11, 6, 23, 59, 59, 999) };
  const MONTH = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 31, 23, 59, 59, 999) };
  const NOVEMBER = { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 30, 23, 59, 59, 999) };

  let part: Part;
  let customer: Customer;
  let dec1: Invoice;
  let dec2: Invoice;
  let nov15: Invoice;

  beforeEach(async () => {
    await resetWorkspace();
    customer = await createCustomer({ name: 'Saleem Khan', phone: '0300 999 8877' }, owner);
    part = await createPart({ name: 'Engine Oil', sku: 'OIL-001', costPaisa: 60_000, pricePaisa: 150_000, qty: 20 }, owner);

    // Mixed invoice (part + service) on 1 December.
    dec1 = await sell({
      customerId: customer.id, vehicleId: null,
      lines: [
        { kind: 'part', refId: part.id, name: part.name, qty: 2, ratePaisa: 150_000, taxRate: 0 },
        { kind: 'service', name: 'Oil Change', qty: 1, ratePaisa: 50_000, taxRate: 0 }
      ],
      payments: [{ method: 'cash', amountPaisa: 350_000 }],
      date: Date.UTC(2026, 11, 1, 10),
      actor: owner, opId: 'op-window-1'
    });
    // Same part again plus a labour line on 2 December.
    dec2 = await sell({
      customerId: customer.id, vehicleId: null,
      lines: [
        { kind: 'part', refId: part.id, name: part.name, qty: 1, ratePaisa: 150_000, taxRate: 0 },
        { kind: 'labor', name: 'Brake Inspection', qty: 1, ratePaisa: 70_000, taxRate: 0 }
      ],
      payments: [{ method: 'cash', amountPaisa: 220_000 }],
      date: Date.UTC(2026, 11, 2, 10),
      actor: owner, opId: 'op-window-2'
    });
    // Older sale of the same part, outside the December windows.
    nov15 = await sell({
      customerId: customer.id, vehicleId: null,
      lines: [{ kind: 'part', refId: part.id, name: part.name, qty: 5, ratePaisa: 150_000, taxRate: 0 }],
      payments: [{ method: 'cash', amountPaisa: 750_000 }],
      date: Date.UTC(2026, 10, 15, 10),
      actor: owner, opId: 'op-window-3'
    });
  });

  it('daily report lists every part and service billed that day', async () => {
    const invs = await invoicesBetween(DAY.from, DAY.to);
    const { rows, totals } = itemSales(invs, 'all');
    expect(rows.map((r) => `${r.name}:${r.typeLabel}:${r.qty}`)).toEqual([
      'Engine Oil:Spare Part:2',
      'Oil Change:Service:1'
    ]);
    expect(rows.find((r) => r.name === 'Engine Oil')).toMatchObject({
      unitPaisa: 150_000, revenuePaisa: 300_000, invoiceNumbers: [dec1.number]
    });
    expect(rows.find((r) => r.name === 'Oil Change')).toMatchObject({
      unitPaisa: 50_000, revenuePaisa: 50_000, invoiceNumbers: [dec1.number]
    });
    expect(totals.revenuePaisa).toBe(350_000);
    expect(totals.revenuePaisa).toBe(summarise(invs, []).netSalesPaisa);
  });

  it('weekly report merges the same item across invoices without losing the transaction records', async () => {
    const invs = await invoicesBetween(WEEK.from, WEEK.to);
    const { rows, totals } = itemSales(invs, 'all');
    const oil = rows.find((r) => r.name === 'Engine Oil')!;
    expect(oil.qty).toBe(3);
    expect(oil.invoiceCount).toBe(2);
    expect(oil.invoiceNumbers).toEqual([dec1.number, dec2.number].sort());
    expect(rows.find((r) => r.name === 'Oil Change')?.typeLabel).toBe('Service');
    expect(rows.find((r) => r.name === 'Brake Inspection')?.typeLabel).toBe('Labour');
    expect(totals.revenuePaisa).toBe(570_000);
    expect(totals.revenuePaisa).toBe(summarise(invs, []).netSalesPaisa);
  });

  it('monthly report reconciles with the underlying transactions and excludes other months', async () => {
    const invs = await invoicesBetween(MONTH.from, MONTH.to);
    const { rows, totals } = itemSales(invs, 'all');
    expect(rows.find((r) => r.name === 'Engine Oil')?.qty).toBe(3);
    expect(totals.revenuePaisa).toBe(570_000);
    expect(totals.revenuePaisa).toBe(summarise(invs, []).netSalesPaisa);

    // The November sale stays in its own month — counted once, never lost.
    const novInvs = await invoicesBetween(NOVEMBER.from, NOVEMBER.to);
    const nov = itemSales(novInvs, 'all');
    expect(nov.rows.find((r) => r.name === 'Engine Oil')).toMatchObject({
      qty: 5, revenuePaisa: 750_000, invoiceNumbers: [nov15.number]
    });
    expect(nov.totals.revenuePaisa).toBe(summarise(novInvs, []).netSalesPaisa);
  });

  it('switching between daily, weekly and monthly reports generates no duplicate records', async () => {
    const first = itemSales(await invoicesBetween(DAY.from, DAY.to), 'all');
    itemSales(await invoicesBetween(WEEK.from, WEEK.to), 'all');
    itemSales(await invoicesBetween(MONTH.from, MONTH.to), 'all');
    const again = itemSales(await invoicesBetween(DAY.from, DAY.to), 'all');
    expect(again).toEqual(first);
    expect(await dbAll<Invoice>('invoices')).toHaveLength(3);
  });
});

/* ------------------- dashboard sales summaries (integration) ------------------- */

describe('dashboard daily / weekly / monthly sales summaries', () => {
  let part: Part;
  let customer: Customer;

  beforeEach(async () => {
    await resetWorkspace();
    customer = await createCustomer({ name: 'Ayesha Noor', phone: '0311 555 4433' }, owner);
    part = await createPart({ name: 'Brake Pad Set', sku: 'BRK-002', costPaisa: 200_000, pricePaisa: 600_000, qty: 10 }, owner);
  });

  it('shows every part and service sold today in each sales summary window', async () => {
    const now = Date.now();
    const inv = await sell({
      customerId: customer.id, vehicleId: null,
      lines: [
        { kind: 'part', refId: part.id, name: part.name, qty: 2, ratePaisa: 600_000, taxRate: 0 },
        { kind: 'service', name: 'General Service', qty: 1, ratePaisa: 400_000, taxRate: 0 }
      ],
      // Partially paid: still a completed sale under the existing rules.
      payments: [{ method: 'cash', amountPaisa: 800_000 }],
      actor: owner, opId: 'op-dash-mixed'
    });
    expect(inv.paymentStatus).toBe('partial');

    const d = await dashboardData(now, 'Asia/Karachi');
    for (const items of [d.todayItems, d.weekItems, d.monthItems]) {
      expect(items.rows.map((r) => `${r.name}:${r.typeLabel}`).sort()).toEqual([
        'Brake Pad Set:Spare Part',
        'General Service:Service'
      ]);
      const svc = items.rows.find((r) => r.name === 'General Service')!;
      expect(svc).toMatchObject({ qty: 1, unitPaisa: 400_000, revenuePaisa: 400_000, invoiceNumbers: [inv.number] });
      const prt = items.rows.find((r) => r.name === 'Brake Pad Set')!;
      expect(prt).toMatchObject({ qty: 2, unitPaisa: 600_000, revenuePaisa: 1_200_000, invoiceNumbers: [inv.number] });
    }

    // Item line totals reconcile with the summary figures in every window.
    expect(d.todayItems.totals.revenuePaisa).toBe(d.today.netSalesPaisa);
    expect(d.weekItems.totals.revenuePaisa).toBe(d.week.netSalesPaisa);
    expect(d.monthItems.totals.revenuePaisa).toBe(d.month.netSalesPaisa);
  });

  it('keeps yesterday\'s sales out of the daily summary but inside the week and month when they qualify', async () => {
    const now = Date.now();
    const periods = dashboardPeriods(now, 'Asia/Karachi');
    const yesterdaySale = periods.today.from - 1;
    await sell({
      customerId: customer.id, vehicleId: null,
      lines: [{ kind: 'labor', name: 'Wheel Balancing', qty: 1, ratePaisa: 300_000, taxRate: 0 }],
      payments: [{ method: 'cash', amountPaisa: 300_000 }],
      date: yesterdaySale,
      actor: owner, opId: 'op-dash-yesterday'
    });

    const d = await dashboardData(now, 'Asia/Karachi');
    expect(d.todayItems.rows.find((r) => r.name === 'Wheel Balancing')).toBeUndefined();
    if (yesterdaySale >= periods.week.from) {
      expect(d.weekItems.rows.find((r) => r.name === 'Wheel Balancing')?.typeLabel).toBe('Labour');
    }
    if (yesterdaySale >= periods.month.from) {
      expect(d.monthItems.rows.find((r) => r.name === 'Wheel Balancing')?.qty).toBe(1);
    }
  });
});
