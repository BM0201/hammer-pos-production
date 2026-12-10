/**
 * Espejo cliente del aguinaldo (payroll-calc.ts) contra casos leídos de
 * delepesoasuspesos.com/calcular-aguinaldo-nicaragua (corte 30-nov-2026).
 * Los mismos casos viven en hammer-api/src/modules/payroll/prestaciones-sociales.test.ts.
 *
 * Ejecutar: npm run test:unit:logic
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aguinaldoBreakdown, diffYearsMonthsDays } from "@/components/finance/payroll-calc";

const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));

describe("aguinaldo en cliente igual que delepesoasuspesos.com", () => {
  const cut = utc(2026, 11, 30);
  const cases: Array<[number, Date, string, number]> = [
    [10_000, utc(2026, 3, 15), "0-8-16", 7_111.11],
    [10_000, utc(2026, 1, 31), "0-10-1", 8_361.11],
    [12_500, utc(2020, 1, 1), "6-11-0", 12_500],
    [10_000, utc(2025, 12, 2), "0-11-29", 9_972.22],
    [8_500.5, utc(2024, 2, 29), "2-9-3", 8_500.5],
    [9_000, utc(2026, 8, 31), "0-3-1", 2_275],
  ];
  for (const [salary, start, seniority, amount] of cases) {
    it(`${salary} desde ${start.toISOString().slice(0, 10)} → ${amount}`, () => {
      const s = diffYearsMonthsDays(start, utc(2026, 12, 1));
      assert.equal(`${s.years}-${s.months}-${s.days}`, seniority);
      assert.equal(aguinaldoBreakdown(salary, start, cut).amount, amount);
    });
  }
});
