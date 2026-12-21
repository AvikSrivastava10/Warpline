import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export interface ContainerOptions {
  image: string;
  root: string;
  ports: number[];
  env: Record<string, string>;
}

export function containerName(token: string): string {
  if (!/^[a-f0-9-]{36}$/i.test(token)) throw new Error('Invalid container identity');
  return 'warpline-' + token;
}

/** Create before attaching, so shutdown always has a known container to remove. */
export function startContainer(token: string, command: string, cwd: string, options: ContainerOptions): ChildProcess {
  const name = containerName(token);
  const relative = path.relative(options.root, cwd).split(path.sep).join('/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('Container working directory must be inside the project');
  if (options.root.includes(',')) throw new Error('Container project paths cannot contain commas');
  const args = ['create', '--name', name, '--label', 'warpline.owner=' + token,
    '--init', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--mount', 'type=bind,source=' + options.root + ',target=/workspace',
    '--workdir', '/workspace' + (relative ? '/' + relative : '')];
  for (const port of options.ports) args.push('--publish', '127.0.0.1:' + port + ':' + port);
  for (const key of Object.keys(options.env)) args.push('--env', key);
  args.push('--entrypoint', '/bin/sh', options.image, '-c', command);
  const id = execFileSync('docker', args, { env: { ...process.env, ...options.env }, encoding: 'utf8', timeout: 60000, windowsHide: true }).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker did not return a container ID');
  return spawn('docker', ['start', '--attach', id], { stdio: 'inherit', windowsHide: true });
}

export function removeContainer(token: string): boolean {
  const name = containerName(token);
  try {
    const info = execFileSync('docker', ['inspect', '--format', '{{.Id}} {{index .Config.Labels "warpline.owner"}}', name],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    const [id, label] = info.split(/\s+/);
    if (label !== token || !id || !/^[a-f0-9]{64}$/.test(id)) return false;
    execFileSync('docker', ['rm', '--force', id], { timeout: 20000, windowsHide: true });
    return true;
  } catch {
    // Distinguish an absent container from an unavailable daemon.
    try {
      const names = execFileSync('docker', ['ps', '-a', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'],
        { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
      return names === '';
    } catch { return false; }
  }
}
