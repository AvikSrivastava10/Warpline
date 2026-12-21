import koffi from 'koffi';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

export interface ProcessTarget {
  identity: string;
  signal(force: boolean): boolean;
  close(): void;
}

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const mac = process.platform === 'darwin';
const lib = koffi.load(windows ? 'kernel32.dll' : linux ? 'libc.so.6' : '/usr/lib/libSystem.B.dylib');

const openProcess = windows ? lib.func('void * __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)') : undefined;
const closeHandle = windows ? lib.func('int __stdcall CloseHandle(void *handle)') : undefined;
const getTimes = windows ? lib.func('int __stdcall GetProcessTimes(void *handle, void *creation, void *exit, void *kernel, void *user)') : undefined;
const terminate = windows ? lib.func('int __stdcall TerminateProcess(void *handle, uint32 code)') : undefined;
const waitHandle = windows ? lib.func('uint32 __stdcall WaitForSingleObject(void *handle, uint32 ms)') : undefined;
const syscall = linux ? lib.func('long syscall(long number, ...)') : undefined;
const closeFd = linux ? lib.func('int close(int fd)') : undefined;
const procInfo = mac ? lib.func('int proc_pidinfo(int pid, int flavor, uint64 arg, void *buffer, int size)') : undefined;
const taskName = mac ? lib.func('int task_name_for_pid(uint32 self, int pid, void *task)') : undefined;
const taskInfo = mac ? lib.func('int task_info(uint32 task, int flavor, void *info, void *count)') : undefined;
const portDeallocate = mac ? lib.func('int mach_port_deallocate(uint32 self, uint32 port)') : undefined;
const auditSignal = mac ? lib.func('int proc_signal_with_audittoken(void *token, int sig)') : undefined;
const machSelf = mac ? koffi.decode(lib.symbol('mach_task_self_'), 'uint32') as number : 0;

function winIdentity(handle: unknown): string | undefined {
  const creation = Buffer.alloc(8);
  if (waitHandle!(handle, 0) !== 258 || !getTimes!(handle, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return undefined;
  return 'windows:' + (creation.readBigUInt64LE() / 10n * 10n);
}

function linuxRecord(pid: number): ProcessRecord | undefined {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return fields[19] && fields[0] !== 'Z' ? { pid, parent: Number(fields[1]), group: Number(fields[2]), identity: 'linux:' + boot + ':' + fields[19] } : undefined;
  } catch { return undefined; }
}

function macRecord(pid: number): ProcessRecord | undefined {
  // PROC_PIDTBSDINFO: the final two uint64 fields are the birth seconds and microseconds.
  const data = Buffer.alloc(136);
  if (procInfo!(pid, 3, 0, data, data.length) !== data.length || data.readUInt32LE(12) !== pid || data.readUInt32LE(4) === 5) return undefined;
  return { pid, parent: data.readUInt32LE(16), group: data.readUInt32LE(100), identity: 'darwin:' + data.readBigUInt64LE(120) + ':' + data.readBigUInt64LE(128) };
}

interface ProcessRecord { pid: number; parent: number; group?: number; identity: string }

export function nativeIdentity(pid: number): string | undefined {
  if (windows) {
    const handle = openProcess!(0x101000, 0, pid);
    if (!handle) return undefined;
    try { return winIdentity(handle); } finally { closeHandle!(handle); }
  }
  return (linux ? linuxRecord(pid) : macRecord(pid))?.identity;
}

/** Open the kernel reference first, then verify its saved identity. */
export function openTarget(pid: number, expected: string): ProcessTarget | undefined {
  if (windows) {
    const handle = openProcess!(0x101001, 0, pid);
    if (!handle) return undefined;
    const identity = winIdentity(handle);
    if (identity !== expected) { closeHandle!(handle); return undefined; }
    return { identity, signal: () => Boolean(terminate!(handle, 1)), close: () => { closeHandle!(handle); } };
  }
  if (linux) {
    // pidfd_open and pidfd_send_signal have these syscall numbers on x64 and arm64.
    const fd = Number(syscall!(434, 'int', pid, 'uint', 0));
    if (fd < 0) return undefined;
    const identity = linuxRecord(pid)?.identity;
    if (identity !== expected) { closeFd!(fd); return undefined; }
    return { identity, signal: force => Number(syscall!(424, 'int', fd, 'int', force ? 9 : 15, 'void *', null, 'uint', 0)) === 0,
      close: () => { closeFd!(fd); } };
  }
  const task = Buffer.alloc(4);
  if (taskName!(machSelf, pid, task) !== 0) return undefined;
  const port = task.readUInt32LE();
  const token = Buffer.alloc(32);
  const count = Buffer.alloc(4); count.writeUInt32LE(8);
  try {
    if (taskInfo!(port, 15, token, count) !== 0 || token.readUInt32LE(20) !== pid || macRecord(pid)?.identity !== expected) return undefined;
    return { identity: expected, signal: force => auditSignal!(token, force ? 9 : 15) === 0, close: () => {} };
  } finally { portDeallocate!(machSelf, port); }
}

/** Snapshot descendants and their identities before opening termination targets. */
export function processTree(pid: number, additional: { pid: number; identity: string }[] = []): { pid: number; identity: string }[] {
  const output = windows
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().ToFileTimeUtc())" }'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    : execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 5000 });
  const rows = output.trim().split(/\r?\n/).flatMap((line): ProcessRecord[] => {
    const [child, parent, birth] = line.trim().split(/\s+/);
    const childPid = Number(child);
    if (!childPid) return [];
    if (windows) return birth ? [{ pid: childPid, parent: Number(parent), identity: 'windows:' + birth.slice(0, -1) + '0' }] : [];
    const record = linux ? linuxRecord(childPid) : macRecord(childPid);
    return record ? [record] : [];
  });
  const result = new Set([pid]);
  for (const entry of additional) {
    if (rows.some(row => row.pid === entry.pid && row.identity === entry.identity)) result.add(entry.pid);
  }
  if (!windows) for (const row of rows) if (row.group === pid) result.add(row.pid);
  for (;;) {
    const size = result.size;
    for (const row of rows) if (result.has(row.parent)) result.add(row.pid);
    if (size === result.size) break;
  }
  return rows.filter(row => result.has(row.pid));
}

/** A random per-launch token inherited by the whole ordinary process family,
 * including reparented processes and children that call setsid(). */
export function taggedProcesses(token: string): { pid: number; identity: string }[] {
  if (!/^[a-f0-9-]{36}$/i.test(token) || windows) return [];
  const marker = 'STACKTETHER_TREE_TOKEN=' + token;
  if (linux) {
    return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
      try {
        const pid = Number(name);
        const before = linuxRecord(pid);
        const env = fs.readFileSync('/proc/' + name + '/environ', 'utf8');
        const after = linuxRecord(pid);
        return before && after?.identity === before.identity && env.split('\0').includes(marker) ? [before] : [];
      } catch { return []; }
    });
  }
  // macOS ps can expose the environment of same-user processes. Only return
  // processes whose creation marker is stable across the environment lookup.
  const before = new Map<number, ProcessRecord>();
  const pids = execFileSync('ps', ['-axo', 'pid='], { encoding: 'utf8', timeout: 5000 });
  for (const value of pids.trim().split(/\s+/)) {
    const record = macRecord(Number(value));
    if (record) before.set(record.pid, record);
  }
  const output = execFileSync('ps', ['axeww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
  return output.split(/\r?\n/).flatMap(line => {
    const pid = Number(line.trim().split(/\s+/, 1)[0]);
    const prior = before.get(pid);
    if (!prior || !line.split(/\s+/).includes(marker)) return [];
    const after = macRecord(pid);
    return after?.identity === prior.identity ? [prior] : [];
  });
}
