export class QuantityInvalid extends Error {}

// #region quantity
/** A whole number of at least 1. The brand keeps a plain number from being passed as one. */
export type Quantity = number & { readonly brand: 'Quantity' }

export const quantity = (value: number): Quantity => {
  if (!Number.isInteger(value) || value < 1) {
    throw new QuantityInvalid('A quantity is a whole number of at least 1')
  }
  return value as Quantity
}
// #endregion quantity
