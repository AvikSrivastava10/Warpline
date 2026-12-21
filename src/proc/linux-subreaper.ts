import koffi from 'koffi';

const libc = process.platform === 'linux' ? koffi.load('libc.so.6') : undefined;
const prctl = libc?.func('int prctl(int option, ...)');
const waitpid = libc?.func('int waitpid(int pid, void *status, int options)');

/** Become the nearest reparenting ancestor before launching any command. */
export function becomeSubreaper(): void {
  if (prctl && prctl(36, 'ulong', 1, 'ulong', 0, 'ulong', 0, 'ulong', 0) !== 0) {
    throw new Error('Could not establish Linux child subreaper');
  }
}

/** Call only after Node has received the direct child's exit event. */
export function reapAdoptedChildren(): void {
  if (!waitpid) return;
  const status = Buffer.alloc(4);
  while (waitpid(-1, status, 1) > 0) {
    // Reap exited descendants adopted by this worker.
  }
}
