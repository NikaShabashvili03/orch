export function invoiceLine(name, cents) {
  return name + ' - $' + (cents / 100).toFixed(2);
}
