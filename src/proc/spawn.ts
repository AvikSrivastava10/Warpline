import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { sleep } from '../core/fsx.js';
import { isPidAlive } from '../state/runtime.js';
import { matchesProcess, processIdentity } from './identity.js';
import { openTarget, processTree } from './native-process.js';

const isWindows = process.platform === 'win32';

export interface SpawnCommandOptions {
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** Overrides the interpreting shell. Defaults to sh on POSIX, cmd on Windows. */
  shell?: string | undefined;
}

export interface SpawnedProcess {
  child: ChildProcess;
  pid: number | undefined;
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
  const child = spawn(options.command, {
    cwd: options.cwd,
    env: options.env,
    // `shell: true` lets Node apply the platform's own quoting rules
    // (`cmd /d /s /c "..."` on Windows, `sh -c ...` elsewhere), which is far
    // less error-prone than assembling the argv by hand.
    shell: options.shell ?? true,
    detached: !isWindows,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return {
    child,
    pid: child.pid,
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
  options: { graceMs?: number; identity?: string | undefined } = {},
): Promise<TerminateResult> {
  if (pid === undefined || !isPidAlive(pid)) return { exited: true, forced: false };
  const identity = Object.hasOwn(options, 'identity') ? options.identity : processIdentity(pid);
  if (!identity || !matchesProcess(pid, identity)) return { exited: true, forced: false };
  const root = openTarget(pid, identity);
  if (!root) return { exited: !matchesProcess(pid, identity), forced: false };
  const targets = [{ pid, target: root }];
  try {
    for (const child of processTree(pid)) {
      if (child.pid === pid || child.pid === process.pid) continue;
      const target = openTarget(child.pid, child.identity);
      if (target) targets.push({ pid: child.pid, target });
    }
    if (!matchesProcess(pid, identity)) return { exited: true, forced: false };
    const gone = () => targets.every(entry => !matchesProcess(entry.pid, entry.target.identity));
    // Stop the supervisor/root first so it cannot respawn children during teardown.
    for (const entry of targets) entry.target.signal(isWindows);
    const deadline = Date.now() + (isWindows ? 3000 : options.graceMs ?? 8000);
    while (!gone() && Date.now() < deadline) await sleep(50);
    if (gone()) return { exited: true, forced: isWindows };
    for (const entry of targets) entry.target.signal(true);
    const finalDeadline = Date.now() + 3000;
    while (!gone() && Date.now() < finalDeadline) await sleep(50);
    return { exited: gone(), forced: true };
  } finally {
    for (const entry of targets) entry.target.close();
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
    const child = spawn(options.command, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell ?? true,
      detached: !isWindows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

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
          void terminateTree(child.pid, { graceMs: 2000, identity });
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
