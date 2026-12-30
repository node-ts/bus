/**
 * A class that creates a `TReturn`, whatever its constructor takes
 */
export type ClassConstructor<TReturn> = new (...args: any[]) => TReturn
