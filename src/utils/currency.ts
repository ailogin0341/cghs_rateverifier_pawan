/**
 * Exact integer-paise currency helpers (1 INR = 100 paise)
 * Prevents IEEE-754 floating-point precision drift across large medical register sums.
 */

export function toPaise(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0;
    return Math.round((value + Number.EPSILON) * 100);
  }
  if (value === null || value === undefined) return 0;
  const cleaned = String(value)
    .replace(/[₹,\s]/g, '')
    .trim();
  if (!cleaned) return 0;

  const match = /^([+-])?(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (match) {
    const sign = match[1] === '-' ? -1 : 1;
    const whole = Number(match[2] || '0');
    const fracRaw = match[3] || '';
    const d1 = Number(fracRaw[0] || '0');
    const d2 = Number(fracRaw[1] || '0');
    const d3 = Number(fracRaw[2] || '0');
    let fracPaise = d1 * 10 + d2;
    if (d3 >= 5) fracPaise += 1;
    const total = sign * (whole * 100 + fracPaise);
    return Number.isSafeInteger(total) ? total : Math.round(total);
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round((parsed + Number.EPSILON) * 100);
}

export function paiseToRupees(paise: number): number {
  if (!Number.isFinite(paise) || paise === 0) return 0;
  return Math.round(paise) / 100;
}

export function roundCurrencyExact(value: unknown): number {
  return paiseToRupees(toPaise(value));
}

export function sumPaise(values: Iterable<number>): number {
  let total = 0;
  for (const val of values) {
    if (Number.isFinite(val)) {
      total += Math.round(val);
    }
  }
  return total;
}

export function addRupeesExact(...values: unknown[]): number {
  let totalPaise = 0;
  for (const val of values) {
    totalPaise += toPaise(val);
  }
  return paiseToRupees(totalPaise);
}

export function subtractRupeesExact(a: unknown, b: unknown): number {
  return paiseToRupees(toPaise(a) - toPaise(b));
}

export function maxZeroPaise(paise: number): number {
  return paise > 0 ? Math.round(paise) : 0;
}
