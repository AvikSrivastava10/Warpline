import koffi from 'koffi';

/** Join a private job before executing any user command. Closing the last
 * handle (including on a crash) terminates every member of the job. */
export function containWindowsWorker(): void {
  const kernel = koffi.load('kernel32.dll');
  const create = kernel.func('void * __stdcall CreateJobObjectW(void *attributes, void *name)');
  const set = kernel.func('int __stdcall SetInformationJobObject(void *job, int kind, void *info, uint32 size)');
  const assign = kernel.func('int __stdcall AssignProcessToJobObject(void *job, void *process)');
  const current = kernel.func('void * __stdcall GetCurrentProcess()');
  const close = kernel.func('int __stdcall CloseHandle(void *handle)');
  const job = create(null, null);
  if (!job) throw new Error('Could not create a process job');
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, pointer-sized fields on x64/arm64.
  const limits = Buffer.alloc(process.arch === 'ia32' ? 112 : 144);
  limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (!set(job, 9, limits, limits.length) || !assign(job, current())) {
    close(job);
    throw new Error('Could not assign the worker to its process job');
  }
  // The process owns the handle for its entire lifetime. The OS closes it on exit.
}
