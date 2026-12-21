import { startContainer, removeContainer, type ContainerOptions } from './container.js';
import { spawn } from 'node:child_process';
import { containWindowsWorker } from './windows-job.js';
import { terminateTree } from './spawn.js';
import { processIdentity } from './identity.js';
import { DescendantTracker } from './descendant-tracker.js';
import { becomeSubreaper, reapAdoptedChildren } from './linux-subreaper.js';

const command = process.argv[2];
const shell = process.argv[3];
if (!command) throw new Error('Missing worker command');
if (process.platform === 'win32') containWindowsWorker();
if (process.platform === 'linux') becomeSubreaper();
const token = process.env.WARPLINE_TREE_TOKEN;
const container = process.env.WARPLINE_CONTAINER_CONFIG ? JSON.parse(process.env.WARPLINE_CONTAINER_CONFIG) as ContainerOptions : undefined;
delete process.env.WARPLINE_CONTAINER_CONFIG;
const child = container && token ? startContainer(token, command, process.cwd(), container) : spawn(command, { shell: shell || true, stdio: 'inherit', windowsHide: true });
child.once('spawn', () => { if (process.send) process.send({ type: 'command-start' }); });
const tracker = process.platform === 'darwin' ? new DescendantTracker(process.pid) : undefined;
const trackingTimer = tracker ? setInterval(() => {
  try { tracker.scan(); } catch { /* next scan may succeed */ }
}, 100) : undefined;
trackingTimer?.unref();
let stopping = false;
let commandExited = false;
async function cleanup(code: number) {
  if (stopping) return;
  stopping = true;
  if (trackingTimer) clearInterval(trackingTimer);
  // Report the command exit immediately; asynchronous cleanup may take longer
  // than the supervisor's settle probe.
  if (!container && process.connected) process.send?.({ type: 'command-exit', code });
  if (container && token && !removeContainer(token)) { console.error('Could not remove isolated container'); code = 1; }
  if (process.platform !== 'win32') {
    const result = await terminateTree(process.pid, { identity: processIdentity(process.pid), token, graceMs: 0, keepRoot: true, observed: () => tracker?.scan() ?? [] });
    if (commandExited) reapAdoptedChildren();
    if (!result.exited) { console.error('Could not stop every descendant'); code = 1; }
  }
  if (container && process.connected) process.send?.({ type: 'command-exit', code });
  process.exitCode = code;
  if (commandExited) reapAdoptedChildren();
  if (process.connected) process.disconnect();
}
process.on('disconnect', () => { void cleanup(1); });
if (process.platform !== 'win32') {
  process.on('SIGTERM', () => { void cleanup(1); });
  process.on('SIGINT', () => { void cleanup(1); });
}
child.once('error', error => {
  console.error(error.message);
  void cleanup(1);
});
child.once('exit', (code, signal) => {
  commandExited = true;
  if (stopping) { reapAdoptedChildren(); return; }
  void cleanup(signal ? 1 : code ?? 1);
});
