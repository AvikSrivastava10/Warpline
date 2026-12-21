import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { processIdentity } from '../../src/proc/identity.js';
import { openTarget } from '../../src/proc/native-process.js';
import { terminateTree } from '../../src/proc/spawn.js';

describe('native process targets', () => {
  it('rejects stale identity, then signals a verified child through its native reference', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      expect(child.pid).toBeDefined();
      const pid = child.pid!;
      const identity = processIdentity(pid);
      expect(identity).toBeTruthy();
      if (process.platform === 'darwin') expect(identity).toMatch(/^darwin:\d+:\d+$/);
      expect(openTarget(pid, 'stale-identity')).toBeUndefined();
      await terminateTree(pid, { identity: 'stale-identity', graceMs: 0 });
      expect(processIdentity(pid)).toBe(identity);
      const target = openTarget(pid, identity!);
      expect(target).toBeDefined();
      try {
        expect(target!.signal(true)).toBe(true);
        await exited;
        expect(processIdentity(pid)).toBeUndefined();
        expect(target!.signal(true)).toBe(false);
      } finally {
        target?.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 15000);
});
