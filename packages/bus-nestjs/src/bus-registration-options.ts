/**
 * Options for `@BusHandler()` and `@BusWorkflow()`
 */
export interface BusRegistrationOptions {
  /**
   * The name of the bus, as given to `BusModule.forRoot({ name })`, to register the class with
   * @default 'default'
   */
  bus?: string | undefined
  /**
   * Set when the bus is given generated message types (`withMessageTypes()`) for this handler or workflow, so fields that JSON can't restore,
   * such as Dates, are allowed. The bus then fails to start without message types for everything it handles.
   * @default false
   */
  generatedTypes?: boolean | undefined
}
