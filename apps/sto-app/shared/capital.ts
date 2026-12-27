/** 按权重分配整数股：先向下取整，差额按小数部分从大到小各多分 1 枚，相同时按传入顺序（规则 G-04） */
export function allocate(total: bigint, list: { key: string; weight: bigint }[]): Map<string, bigint> {
  const sum = list.reduce((a, x) => a + x.weight, 0n), out = new Map<string, bigint>();
  if (sum <= 0n) return out;
  const parts = list.map((x, i) => ({ key: x.key, i, base: (total * x.weight) / sum, rest: (total * x.weight) % sum }));
  let left = total - parts.reduce((a, x) => a + x.base, 0n);
  for (const x of [...parts].sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1))) { if (left <= 0n) break; x.base++; left--; }
  for (const x of parts) out.set(x.key, x.base);
  return out;
}

/** 股本变动后的每枚净值估算。净值为 6 位小数的元,cash 为分（公司付出为负），shares 为股本变化（减少为负） */
export function navAfter(navPerToken: bigint, supply: bigint, shares: bigint, cash: bigint): bigint | null {
  const s = supply + shares, total = navPerToken * supply + cash * 10_000n;
  return s <= 0n ? null : total > 0n ? total / s : 0n;
}
