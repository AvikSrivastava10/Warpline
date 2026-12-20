import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** A process birth marker supplied by the OS, independent of the saved PID. */
let selfIdentity: string | undefined;

export function processIdentity(pid: number | undefined): string | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid && selfIdentity) return selfIdentity;
  const identity = queryIdentity(pid);
  if (pid === process.pid) selfIdentity = identity;
  return identity;
}

function queryIdentity(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return undefined;
  }
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return fields[19] && fields[0] !== 'Z' ? 'linux:' + boot + ':' + fields[19] : undefined;
    }
    if (process.platform === 'win32') {
      const value = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime.ToUniversalTime().Ticks',
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return /^\d+$/.test(value) ? 'windows:' + value.slice(0, -1) + '0' : undefined;
    }
    const value = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return value ? 'posix:' + value : undefined;
  } catch {
    return undefined;
  }
}

/** Missing or mismatched birth markers must never authorize a saved PID. */
export function matchesProcess(pid: number | undefined, identity: string | undefined): boolean {
  return typeof identity === 'string' && identity.length > 0 && processIdentity(pid) === identity;
}
