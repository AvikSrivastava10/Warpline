import path from 'node:path';
import fs from 'node:fs';
import { paths, safeSlug } from '../core/paths.js';
import { readJsonSafe, writeJsonAtomic, sleep } from '../core/fsx.js';
import { matchesProcess } from '../proc/identity.js';
import type { ProjectRuntime } from './runtime.js';

function requestPath(name: string): string {
  return path.join(paths.runDir(), safeSlug(name) + '.shutdown.json');
}

/** Request shutdown from the owning supervisor before touching any children. */
export async function requestShutdown(state: ProjectRuntime, timeoutMs = 60000): Promise<boolean> {
  const identity = state.supervisorIdentity;
  if (state.supervisorPid === process.pid || !matchesProcess(state.supervisorPid, identity)) return false;
  const file = requestPath(state.name);
  writeJsonAtomic(file, { pid: state.supervisorPid, identity });
  const deadline = Date.now() + timeoutMs;
  while (matchesProcess(state.supervisorPid, identity)) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

/** The request is bound to the current supervisor's birth marker. */
export function watchShutdown(state: ProjectRuntime, shutdown: () => void): () => void {
  const file = requestPath(state.name);
  const timer = setInterval(() => {
    const request = readJsonSafe<{ pid?: number; identity?: string }>(file, {});
    if (request.pid !== state.supervisorPid || !state.supervisorIdentity || request.identity !== state.supervisorIdentity) return;
    clearInterval(timer);
    try { fs.rmSync(file, { force: true }); } catch { /* identity prevents stale requests */ }
    shutdown();
  }, 100);
  timer.unref();
  return () => clearInterval(timer);
}
