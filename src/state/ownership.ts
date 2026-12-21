import fs from 'node:fs';
import path from 'node:path';
import { withLock, writeJsonAtomic, readJsonSafe } from '../core/fsx.js';
import { StacktetherError } from '../core/errors.js';
import { paths, safeSlug } from '../core/paths.js';
import { inspectRuntime } from './runtime.js';
import { matchesProcess, processIdentity } from '../proc/identity.js';

function ownerPath(name: string): string {
  return path.join(paths.runDir(), safeSlug(name) + '.owner.json');
}

export function liveProjectOwner(name: string): number | undefined {
  const { pid, identity } = readJsonSafe<{ pid?: number; identity?: string }>(ownerPath(name), {});
  return matchesProcess(pid, identity) ? pid : undefined;
}

/** Elect an owner before writing runtime state, running hooks, or spawning children. */
export async function claimProject(name: string): Promise<() => void> {
  const ownerFile = ownerPath(name);

  await withLock(ownerFile + '.lock', () => {
    const current = inspectRuntime(name);
    const pid = liveProjectOwner(name) ?? (
      current && (current.supervisorAlive || current.live.length > 0) ? current.state.supervisorPid : undefined
    );
    if (pid !== undefined) {
      throw new StacktetherError(`A supervisor for "${name}" already owns this project (pid ${pid})`, {
        hint: `Check \`stacktether status ${name}\` or use \`stacktether down --orphans\` if runtime state was lost.`,
      });
    }
    const identity = processIdentity(process.pid);
    if (!identity) throw new StacktetherError("Could not verify supervisor process identity");
    writeJsonAtomic(ownerFile, { pid: process.pid, identity });
  });

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off('exit', release);
    try {
      // An occupied claim cannot be replaced while its owner is alive.
      fs.rmSync(ownerFile, { force: true });
    } catch {
      // A later launch can replace the record after this process exits.
    }
  };
  process.once('exit', release);
  return release;
}
