export class EmailAddressInvalid extends Error {}

// #region email-address
export class EmailAddress {
  readonly #value: string

  constructor(value: string) {
    if (!value.includes('@')) {
      throw new EmailAddressInvalid('An email address needs an @')
    }
    this.#value = value.toLowerCase()
  }

  get value(): string {
    return this.#value
  }
}
// #endregion email-address
