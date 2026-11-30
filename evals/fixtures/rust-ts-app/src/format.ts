/** Reais from cents, as the order screen shows them. */
export function formatBRL(cents: number): string {
  return 'R$ ' + (cents / 100).toFixed(2).replace('.', ',');
}
