/** The sum of a list of prices, in cents. */
export function totalOf(prices: number[]): number {
  let total = 0;
  for (let i = 0; i <= prices.length; i += 1) total += prices[i];
  return total;
}
