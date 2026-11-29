/**
 * Item-wise sales and invoice line statistics (v1.1.3).
 *
 * Definitions kept identical to analytics.ts so the Analytics table, Reports
 * and the invoice list all reconcile with the headline figures:
 *
 *  line gross      qty × rate − line discount            (pre-tax)
 *  line net        line gross × (subtotal − invoice discount) / subtotal
 *  item revenue    Σ line net for completed invoices      → sums to `netSalesPaisa`
 *
 * Invoice-level discounts are allocated proportionally, so the item table and
 * the sales summary can never disagree. Returns are reported separately by the
 * summary; they are not silently subtracted from item quantities here, so a
 * return cannot hide a sale that actually happened in the period.
 */
import type { Invoice, LineItem, Piece } from './types';


export interface ItemSalesRow {
  /** Stable grouping key: ref id + piece for catalogue items, name otherwise. */
  key: string;
  refId?: string;
  kind: LineItem['kind'];
  name: string;
  piece?: Piece;
  qty: number;
  /** Pre-tax value after line and allocated invoice discounts. */
  revenuePaisa: number;
  /** Gross line value before discounts — useful for "list price" reporting. */
  grossPaisa: number;
  costPaisa: number;
  invoiceCount: number;
}

export interface ItemSalesTotals {
  qty: number;
  revenuePaisa: number;
  grossPaisa: number;
  distinctProducts: number;
  lineCount: number;
}

export interface ItemSalesResult {
  rows: ItemSalesRow[];
  totals: ItemSalesTotals;
}

interface Aggregate {
  row: ItemSalesRow;
  invoices: Set<string>;
}

/**
 * Groups every line of every completed invoice. `kind` defaults to parts
 * because the customer's request is an item-wise parts summary; 'all' also
 * returns services and labour.
 */
export function itemSales(invoices: Invoice[], kind: 'part' | 'service' | 'labor' | 'all' = 'part'): ItemSalesResult {
  const groups = new Map<string, Aggregate>();
  let lineCount = 0;

  for (const inv of invoices) {
    if (inv.status !== 'completed') continue;
    const subtotal = inv.lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0);
    const ratio = subtotal > 0 ? (subtotal - inv.discountPaisa) / subtotal : 1;
    for (const line of inv.lines) {
      if (kind !== 'all' && line.kind !== kind) continue;
      const piece = line.kind === 'part' ? line.piece : undefined;
      const key = `${line.kind}:${line.refId ?? line.name.toLowerCase()}|${piece ?? ''}`;
      const gross = line.ratePaisa * line.qty - line.discountPaisa;
      const revenue = Math.round(gross * ratio);
      const existing = groups.get(key);
      const entry: Aggregate = existing ?? {
        row: {
          key,
          refId: line.refId,
          kind: line.kind,
          // Invoice lines already carry the piece suffix written by the sale
          // transaction ("Footrest (left)"), so the stored name is used as-is.
          name: line.name,
          piece,
          qty: 0,
          revenuePaisa: 0,
          grossPaisa: 0,
          costPaisa: 0,
          invoiceCount: 0
        },
        invoices: new Set<string>()
      };
      entry.row.qty += line.qty;
      entry.row.revenuePaisa += revenue;
      entry.row.grossPaisa += gross;
      entry.row.costPaisa += (line.costPaisa ?? 0) * line.qty;
      entry.invoices.add(inv.id);
      groups.set(key, entry);
      lineCount++;
    }
  }

  const rows = Array.from(groups.values()).map((g) => ({ ...g.row, invoiceCount: g.invoices.size }));
  for (const row of rows) {
    row.qty = Math.round(row.qty * 1000) / 1000;
    row.revenuePaisa = Math.round(row.revenuePaisa);
    row.grossPaisa = Math.round(row.grossPaisa);
    row.costPaisa = Math.round(row.costPaisa);
  }
  rows.sort((a, b) => b.revenuePaisa - a.revenuePaisa || a.name.localeCompare(b.name));

  const distinct = new Set<string>();
  for (const row of rows) distinct.add(`${row.kind}:${row.refId ?? row.name.toLowerCase()}`);

  return {
    rows,
    totals: {
      qty: Math.round(rows.reduce((a, r) => a + r.qty, 0) * 1000) / 1000,
      revenuePaisa: rows.reduce((a, r) => a + r.revenuePaisa, 0),
      grossPaisa: rows.reduce((a, r) => a + r.grossPaisa, 0),
      distinctProducts: distinct.size,
      lineCount
    }
  };
}

/** Text search across item name and ref id, token based so word order is free. */
export function filterItemSales(rows: ItemSalesRow[], term: string): ItemSalesRow[] {
  const tokens = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return rows;
  return rows.filter((r) => {
    const hay = `${r.name} ${r.piece ?? ''} ${r.refId ?? ''}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export type ItemSort = 'name' | 'qty' | 'revenue';

export function sortItemSales(rows: ItemSalesRow[], sort: ItemSort, dir: 'asc' | 'desc' = 'desc'): ItemSalesRow[] {
  const factor = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name) * factor;
    if (sort === 'qty') return (a.qty - b.qty) * factor;
    return (a.revenuePaisa - b.revenuePaisa) * factor;
  });
}

/* ------------------------------ invoice stats ------------------------------ */

export interface InvoiceStats {
  /** Different catalogue items / free-text lines on the invoice. */
  distinctProducts: number;
  /** Combined quantity of every line. */
  totalQty: number;
  partLines: number;
  serviceLines: number;
}

export function invoiceStats(invoice: Pick<Invoice, 'lines'>): InvoiceStats {
  const distinct = new Set<string>();
  let totalQty = 0;
  let partLines = 0;
  let serviceLines = 0;
  for (const line of invoice.lines) {
    distinct.add(`${line.kind}:${line.refId ?? line.name.toLowerCase()}`);
    totalQty += line.qty;
    if (line.kind === 'part') partLines++;
    else serviceLines++;
  }
  return {
    distinctProducts: distinct.size,
    totalQty: Math.round(totalQty * 1000) / 1000,
    partLines,
    serviceLines
  };
}

/** Unit suffix for a line, so a pair and a piece are not shown as the same. */
export function lineUnit(line: LineItem): string {
  if (line.kind !== 'part') return '';
  if (line.piece === 'left' || line.piece === 'right') return 'pc';
  if (line.piece === 'pair') return 'pair';
  return '';
}
