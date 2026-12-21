import { spawn } from 'node:child_process';
import { containWindowsWorker } from './windows-job.js';
import { terminateTree } from './spawn.js';
import { processIdentity } from './identity.js';

const command = process.argv[2];
const shell = process.argv[3];
if (!command) throw new Error('Missing worker command');
if (process.platform === 'win32') containWindowsWorker();
const child = spawn(command, { shell: shell || true, stdio: 'inherit', windowsHide: true });
child.once('spawn', () => { if (process.send) process.send({ type: 'command-start' }); });
let stopping = false;
const identity = processIdentity(child.pid);
const token = process.env.STACKTETHER_TREE_TOKEN;
async function cleanup(code: number) {
  if (stopping) return;
  stopping = true;
  // Report the command exit immediately; asynchronous cleanup may take longer
  // than the supervisor's settle probe.
  if (process.send) process.send({ type: 'command-exit', code });
  if (process.platform !== 'win32') {
    await terminateTree(child.pid, { identity, token, graceMs: 0 });
  }
  process.exitCode = code;
  if (process.connected) process.disconnect();
}
if (process.platform !== 'win32') {
  process.on('SIGTERM', () => { void cleanup(1); });
  process.on('SIGINT', () => { void cleanup(1); });
}
child.once('error', error => {
  console.error(error.message);
  void cleanup(1);
});
child.once('exit', (code, signal) => {
  void cleanup(signal ? 1 : code ?? 1);
});
