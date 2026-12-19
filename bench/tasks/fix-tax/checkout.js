import { withTax } from './pricing.js';
export function total(items) {
  const net = items.reduce((a, b) => a + b, 0);
  return Math.round(withTax(net) * 100) / 100;
}
