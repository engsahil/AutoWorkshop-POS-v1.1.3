/**
 * Daily Overview summary cards (v2.1.0).
 *
 * Pure presentation-layer maths for the Reports → Daily Overview KPI row.
 * The accounting engine in `analytics.ts` is deliberately untouched:
 * `summarise().netSalesPaisa` keeps its documented definition (gross − invoice
 * discounts, pre-tax, before returns) because the item-wise sales reports, the
 * P&L and the dashboard all reconcile against it.
 *
 *  expenses        Σ approved expenses dated in the period — the same rule the
 *                  Expenses register uses (pending entries are not counted),
 *                  so the card always agrees with the Expenses tab.
 *  netSalesShown   netSales − returnsNet — returns deducted exactly once at
 *                  the reporting layer. Refunds (the cash paid back) are NOT
 *                  subtracted again: that would double-count the same return.
 *  balance         collected − refunds − expenses. `collected` sums every
 *                  payment method (cash, card, bank, online), so the result is
 *                  a remaining balance, not physical cash in hand.
 */
import type { RangeSummary } from './analytics';
import type { Expense } from './types';

export interface ExpenseSummary {
  /** Approved expense total for the period, in paisa. */
  totalPaisa: number;
  /** Number of approved expense entries behind that total. */
  count: number;
}

/**
 * Approved expenses only — matches the Expenses register header
 * (`{total} approved`) and the P&L operating-expense lines.
 */
export function expenseSummary(expenses: readonly Expense[]): ExpenseSummary {
  let totalPaisa = 0;
  let count = 0;
  for (const e of expenses) {
    if (e.status !== 'approved') continue;
    totalPaisa += e.amountPaisa;
    count++;
  }
  return { totalPaisa, count };
}

/**
 * Net sales as shown on the Daily Overview: gross − invoice discounts −
 * returns issued in the period. Deducts returns exactly once — refunds are a
 * separate cash movement and must not be subtracted here as well.
 */
export function netSalesAfterReturns(
  summary: Pick<RangeSummary, 'netSalesPaisa' | 'returnsNetPaisa'>
): number {
  return summary.netSalesPaisa - summary.returnsNetPaisa;
}

/**
 * Remaining balance = collected − refunds − approved expenses.
 *
 * Returns (credit notes) are not subtracted directly: a credit note never
 * enters `collected`, and when it was refunded in cash that outflow is already
 * counted once through `refundsPaisa`. Handles zero and negative results.
 */
export function remainingBalance(
  summary: Pick<RangeSummary, 'collectedPaisa' | 'refundsPaisa'>,
  expenses: Pick<ExpenseSummary, 'totalPaisa'>
): number {
  return summary.collectedPaisa - summary.refundsPaisa - expenses.totalPaisa;
}
