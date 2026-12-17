export interface CartItem {
  readonly name: string;
  /** Unit price in cents. */
  readonly price: number;
  readonly quantity: number;
  /** Percent off the unit price, 0 to 100. Absent means no discount. */
  readonly discountPercent?: number;
}

/** Total of the cart in cents. */
export function total(items: readonly CartItem[]): number {
  let sum = 0;
  for (const item of items) {
    if (item.discountPercent !== undefined && item.discountPercent > 0) {
      sum += Math.round((item.price * (100 - item.discountPercent)) / 100);
    } else {
      sum += item.price * item.quantity;
    }
  }
  return sum;
}
