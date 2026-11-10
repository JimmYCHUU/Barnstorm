// Spending budgets for paid calls (Gemini). A slot gets its own meter inside the day's, so one stubborn slot cannot spend
// the day's allowance, and when either runs out the slot is skipped rather than finished with less care.
export class BudgetError extends Error {
  constructor(kind, limit) { super(`The ${kind} budget (${limit} calls) is spent`); this.name = 'BudgetError'; this.kind = kind; }
}

export function createMeter(limits = {}, parent = null) {
  const used = {};
  const meter = {
    take(kind, n = 1) {
      const limit = limits[kind];
      if (limit != null && (used[kind] || 0) + n > limit) throw new BudgetError(kind, limit);
      if (parent) parent.take(kind, n);
      used[kind] = (used[kind] || 0) + n;
    },
    used: (kind) => used[kind] || 0,
    report: () => Object.fromEntries(Object.keys({ ...limits, ...used }).map((k) => [k, { used: used[k] || 0, limit: limits[k] ?? null }])),
    child: (childLimits) => createMeter(childLimits, meter),
  };
  return meter;
}
