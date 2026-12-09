import { beforeEach, describe, expect, it } from 'vitest';
import { owner, resetWorkspace } from '../../test/workspace';
import { createPart } from '../repo';
import { sell } from '../transactions';
import { dbAll, dbGet } from '../db';
import type { Part, StockMove } from '../types';

let black: Part;
let white: Part;
let blue: Part;
beforeEach(async () => {
  await resetWorkspace();
  black = await createPart({ name: 'Product Black', sku: 'BLACK', qty: 154, pricePaisa: 100 }, owner);
  white = await createPart({ name: 'Product White', sku: 'WHITE', qty: 80, pricePaisa: 100 }, owner);
  blue = await createPart({ name: 'Product Blue', sku: 'BLUE', qty: 45, pricePaisa: 100 }, owner);
});
const sale = (part: Part, qty: number, opId: string) => ({
  customerId: null, vehicleId: null,
  lines: [{ kind: 'part' as const, refId: part.id, qty, ratePaisa: 100 }],
  payments: [], actor: owner, opId
});

describe('stock sale integrity', () => {
  it.each([[1, 153], [3, 151]])('deducts %i from 154 once, without touching other products', async (qty, expected) => {
    const invoice = await sell(sale(black, qty, 'stock-sale'));
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(expected);
    expect((await dbGet<Part>('parts', white.id))?.qty).toBe(80);
    expect((await dbGet<Part>('parts', blue.id))?.qty).toBe(45);
    const moves = (await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id);
    expect(moves.map(m => m.qty)).toEqual([-qty]);
  });
  it('serializes concurrent duplicate and independent submissions', async () => {
    const same = sale(black, 1, 'same');
    const [first, duplicate] = await Promise.all([sell(same), sell(same)]);
    expect(first.id).toBe(duplicate.id);
    await Promise.all(Array.from({ length: 10 }, (_, i) => sell(sale(black, 1, `independent-${i}`))));
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(143);
    const moves = (await dbAll<StockMove>('stockMoves')).filter(m => m.type === 'sale');
    expect(moves).toHaveLength(11);
    expect(moves.reduce((sum, m) => sum + m.qty, 0)).toBe(-11);
  });
});
