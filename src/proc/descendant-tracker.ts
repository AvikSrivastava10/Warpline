import { nativeIdentity, processTree } from './native-process.js';

export type ObservedProcess = { pid: number; identity: string };

/** Retain observed descendant identities even when their parent later exits. */
export class DescendantTracker {
  private readonly observed = new Map<number, string>();

  constructor(private readonly root: number) {}

  scan(): ObservedProcess[] {
    for (const [pid, identity] of this.observed) {
      if (nativeIdentity(pid) !== identity) this.observed.delete(pid);
    }
    const known = [...this.observed].map(([pid, identity]) => ({ pid, identity }));
    for (const entry of processTree(this.root, known)) {
      if (entry.pid !== this.root) this.observed.set(entry.pid, entry.identity);
    }
    return [...this.observed].map(([pid, identity]) => ({ pid, identity }));
  }
}
