import { StacktetherError } from '../../src/core/errors.js';

/**
 * Captures a thrown StacktetherError so a test can assert on its hint as well as
 * its message.
 *
 * vitest's `toThrowError` only inspects `message`, but Stacktether deliberately
 * splits "what went wrong" from "what to do about it" — `cli.ts` prints them as
 * separate lines. Asserting only on the message would leave every remediation
 * hint untested, and those are the part users actually act on.
 */
export function captureStacktetherError(fn: () => unknown): StacktetherError {
  try {
    fn();
  } catch (error) {
    if (error instanceof StacktetherError) return error;
    throw error;
  }
  throw new Error('Expected a StacktetherError to be thrown, but the call returned normally');
}
