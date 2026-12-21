import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { sleep } from '../core/fsx.js';
import { matchesProcess, processIdentity } from './identity.js';
import { removeContainer, type ContainerOptions } from './container.js';
import { openTarget, processTree, taggedProcesses } from './native-process.js';

const isWindows = process.platform === 'win32';

export interface SpawnCommandOptions {
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** Overrides the interpreting shell. Defaults to sh on POSIX, cmd on Windows. */
  shell?: string | undefined;
  container?: ContainerOptions;
}

export interface SpawnedProcess {
  child: ChildProcess;
  pid: number | undefined;
  token: string;
  /** True when the child leads its own process group, so signals can target the tree. */
  leadsProcessGroup: boolean;
}

/**
 * Spawns a shell command with its output piped back to Warpline.
 *
 * `detached` is set on POSIX only, and that asymmetry is deliberate.
 *
 * On POSIX it puts the child in its own process group. That matters more than it
 * looks: `npm run dev` is a shell that spawns npm that spawns node, so
 * signalling just the shell leaves the real dev server orphaned and still
 * holding port 3000. A process group lets one signal reach the whole tree. It
 * also shields children from the terminal's Ctrl-C so Warpline can run an ordered
 * shutdown rather than having everything die at once.
 *
 * On Windows, `detached` gives the child its own console, and anything it writes
 * goes to that console instead of our pipe -- output capture silently returns
 * nothing. Windows therefore stays attached and relies on `taskkill /T` to walk
 * the process tree, which it does natively.
 */
export function spawnShellCommand(options: SpawnCommandOptions): SpawnedProcess {
  const token = randomUUID();
  const adjacent = fileURLToPath(new URL('./worker.js', import.meta.url));
  const worker = existsSync(adjacent) ? adjacent : fileURLToPath(new URL('../../dist/proc/worker.js', import.meta.url));
  const child = spawn(process.execPath, [worker, options.command, options.shell ?? ''], {
    cwd: options.cwd,
    env: { ...options.env, WARPLINE_TREE_TOKEN: token, ...(options.container ? { WARPLINE_CONTAINER_CONFIG: JSON.stringify(options.container) } : {}) },
    detached: !isWindows,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  return {
    child,
    pid: child.pid,
    token,
    leadsProcessGroup: !isWindows && child.pid !== undefined,
  };
}

/**
 * Quotes one argument so a shell reproduces it verbatim.
 *
 * Needed because commands are handed to `spawn` with `shell: true`, which means
 * anything assembled from separate argv entries has to survive a round trip
 * through the platform shell's own parsing.
 */
export function quoteForShell(token: string): string {
  if (isWindows) {
    // cmd treats & | < > ^ ( ) literally inside double quotes, so quoting covers
    // the metacharacters. An embedded double quote is the awkward case, and
    // doubling it is the form cmd itself understands.
    if (token.length > 0 && !/[\s"^&|<>()!%,;=]/.test(token)) return token;
    return `"${token.replace(/"/g, '""')}"`;
  }
  if (token.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(token)) return token;
  // Single quotes suppress every form of expansion in sh. A literal single quote
  // cannot appear inside them, so it has to leave and re-enter the quoted run.
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

/** Joins an argv array into a shell command string without losing boundaries. */
export function buildShellCommand(argv: string[]): string {
  return argv.map(quoteForShell).join(' ');
}

function execQuiet(command: string, args: string[], timeoutMs = 5000): Promise<void> {
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, () => resolve());
  });
}

export interface TerminateResult {
  exited: boolean;
  /** True when a hard kill was required. */
  forced: boolean;
}

/**
 * Stops a process tree, escalating only if it refuses to leave.
 *
 * Dev servers routinely need the grace period: Vite and Next flush caches on
 * SIGTERM, and databases in particular can corrupt state if hard-killed, so
 * SIGKILL is a last resort rather than the default.
 */
export async function terminateTree(
  pid: number | undefined,
  options: { graceMs?: number; identity?: string | undefined; token?: string | undefined; container?: boolean; keepRoot?: boolean; observed?: () => { pid: number; identity: string }[] } = {},
): Promise<TerminateResult> {

  if (pid === undefined) return { exited: !options.container || !options.token || removeContainer(options.token), forced: false };
  const identity = Object.hasOwn(options, 'identity') ? options.identity : processIdentity(pid);
  const root = identity ? openTarget(pid, identity) : undefined;
  if (!root && !options.token) return { exited: !matchesProcess(pid, identity), forced: false };
  if (options.container && options.token && !root) return { exited: removeContainer(options.token), forced: true };
  const targets = new Map<number, NonNullable<ReturnType<typeof openTarget>>>();
  if (root && !options.keepRoot) targets.set(pid, root);
  const collect = () => {
    const records = [
      ...(root && matchesProcess(pid, identity) ? processTree(pid) : []),
      ...(!isWindows && options.token ? taggedProcesses(options.token) : []),
      ...(options.observed?.() ?? []),
    ];
    for (const child of records) {
      if (child.pid === process.pid || (options.keepRoot && child.pid === pid)) continue;
      const previous = targets.get(child.pid);
      if (previous?.identity === child.identity) continue;
      previous?.close();
      targets.delete(child.pid);
      const target = openTarget(child.pid, child.identity);
      if (target) targets.set(child.pid, target);
    }
  };
  const gone = () => [...targets].every(([id, target]) => !matchesProcess(id, target.identity));
  try {
    // Windows workers are in a private job; killing the worker closes its job.
    collect();
    if (options.container && options.token && !removeContainer(options.token)) return { exited: false, forced: false };
    if (!isWindows && options.token && !options.keepRoot && root) root.signal(false);
    else for (const target of targets.values()) target.signal(isWindows);
    const graceMs = options.graceMs ?? 8000;
    const deadline = Date.now() + (isWindows ? 3000 : options.token && !options.keepRoot ? Math.max(graceMs, 4000) : graceMs);
    while (!gone() && Date.now() < deadline) await sleep(50);
    // Rescan inherited launch tokens to catch orphaned and late-created descendants.
    // Require two empty scans to avoid declaring success between forks.
    let empty = 0;
    let forced = isWindows;
    const finalDeadline = Date.now() + 3000;
    while (Date.now() < finalDeadline) {
      collect();
      if (gone()) {
        if (++empty === 2) return { exited: !options.container || !options.token || removeContainer(options.token), forced };
      } else {
        empty = 0;
        forced = true;
        for (const target of targets.values()) target.signal(true);
      }
      await sleep(100);
    }
    return { exited: false, forced };
  } finally {
    for (const target of targets.values()) target.close();
    if (root && options.keepRoot) root.close();
  }
}

/**
 * Runs a command to completion, capturing output. Used for lifecycle hooks,
 * where the caller needs the exit code and the combined log rather than a
 * streaming handle.
 */
export function runToCompletion(
  options: SpawnCommandOptions & { timeoutMs?: number; onOutput?: (chunk: string) => void },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  return new Promise((resolve) => {
    const { child, token } = spawnShellCommand(options);

    const identity = options.timeoutMs ? processIdentity(child.pid) : undefined;
    let output = '';
    let settled = false;

    const collect = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      output += text;
      options.onOutput?.(text);
    };

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const timer = options.timeoutMs
      ? setTimeout(() => {
          void terminateTree(child.pid, { graceMs: 2000, identity, token });
          if (!settled) {
            settled = true;
            resolve({ code: null, signal: 'SIGTERM', output: output + '\n[warpline] timed out' });
          }
        }, options.timeoutMs)
      : undefined;

    if (timer && typeof timer.unref === 'function') timer.unref();

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: null, signal: null, output: `${output}\n${(error as Error).message}` });
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });
}

/**
 * Opens a URL in the platform's default browser, best effort.
 *
 * Only http(s) is ever opened. The config validator enforces that too, but this
 * is the function that hands a string to the operating system, so it does not
 * trust its caller to have done so.
 */
export async function openUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;

  const target = parsed.toString();

  if (isWindows) {
    // Deliberately not `cmd /c start`. cmd reads `&`, `|`, and `^` as command
    // separators, and Node only wraps an argument in quotes when it contains
    // whitespace -- so `http://localhost:3000&calc` reaches cmd unquoted and
    // runs `calc`. Since `open:` comes from a repo-committed warpline.yml, that
    // turned cloning a repository into arbitrary command execution.
    //
    // `rundll32` is executed directly with no shell involved, so the URL stays a
    // single argument whatever it contains. Scheme validation above cannot
    // substitute for this: `&` is legal in a host and in a query string, so a
    // hostile value can be a perfectly valid http URL.
    await execQuiet('rundll32', ['url.dll,FileProtocolHandler', target]);
    return;
  }
  if (process.platform === 'darwin') {
    await execQuiet('open', [target]);
    return;
  }
  // execFile, so no shell parses this either.
  await execQuiet('xdg-open', [target]);
}
