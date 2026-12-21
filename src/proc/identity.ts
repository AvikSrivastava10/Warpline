import { nativeIdentity } from './native-process.js';

export function processIdentity(pid: number | undefined): string | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try { return nativeIdentity(pid); } catch { return undefined; }
}

/** Missing or mismatched birth markers must never authorize a saved PID. */
export function matchesProcess(pid: number | undefined, identity: string | undefined): boolean {
  return typeof identity === 'string' && identity.length > 0 && processIdentity(pid) === identity;
}
