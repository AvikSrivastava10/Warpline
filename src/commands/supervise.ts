import { watchShutdown } from '../state/shutdown.js';
import { parseArgs, flagBool, flagString, flagList, type FlagSpecs } from '../core/args.js';
import { WarplineError } from '../core/errors.js';
import { loadConfigFile } from '../config/load.js';
import { parseEnvOverrides } from '../env/resolve.js';
import { ProcessLogger } from '../proc/logger.js';
import { Supervisor } from '../proc/supervisor.js';
import { clearRuntime } from '../state/runtime.js';
import { claimProject } from '../state/ownership.js';

/**
 * Internal entry point for detached mode. Not part of the public CLI surface:
 * `warpline up --detach` spawns this, and it becomes the long-lived owner of the
 * process tree so the launching terminal can go away.
 */
export const superviseFlags: FlagSpecs = {
  name: { type: 'string' },
  config: { type: 'string' },
  process: { type: 'list' },
  env: { type: 'list' },
  'keep-going': { type: 'boolean' },
  open: { type: 'boolean' },
};

export async function runSupervise(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, superviseFlags);

  const name = flagString(parsed, 'name');
  const configFile = flagString(parsed, 'config');
  if (!name || !configFile) {
    throw new WarplineError('__supervise requires --name and --config');
  }

  const config = loadConfigFile(configFile);
  const requested = new Set(flagList(parsed, 'process'));
  const processes =
    requested.size > 0 ? config.processes.filter((proc) => requested.has(proc.id)) : config.processes;

  if (processes.length === 0) {
    throw new WarplineError('No matching processes to supervise');
  }

  const release = await claimProject(name);
  try {
    return await superviseProject(name, config, processes, parsed);
  } finally {
    release();
  }
}

async function superviseProject(
  name: string,
  config: ReturnType<typeof loadConfigFile>,
  processes: ReturnType<typeof loadConfigFile>['processes'],
  parsed: ReturnType<typeof parseArgs>,
): Promise<number> {
  // stdout/stderr are already redirected to the supervisor log file by the
  // launcher, so console output here is durable rather than lost.
  const logger = new ProcessLogger({
    projectName: name,
    toConsole: true,
    prefix: true,
    timestamps: true,
  });

  const supervisor = new Supervisor({
    config,
    projectName: name,
    processes,
    mode: 'detached',
    logger,
    envOverrides: parseEnvOverrides(flagList(parsed, 'env')),
    openBrowser: flagBool(parsed, 'open'),
    keepGoing: flagBool(parsed, 'keep-going'),
  });

  let stopping = false;
  const shutdown = (reason: string) => () => {
    if (stopping) return;
    stopping = true;
    void supervisor.stopAll(reason).catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  };

  const unwatch = watchShutdown(supervisor.runtime, shutdown('shutdown requested'));
  process.on('SIGTERM', shutdown('SIGTERM received'));
  process.on('SIGINT', shutdown('SIGINT received'));
  if (process.platform === 'win32') process.on('SIGBREAK', shutdown('SIGBREAK received'));

  const outcome = await supervisor.start();

  if (!outcome.ok && !flagBool(parsed, 'keep-going')) {
    await supervisor.stopAll('startup failed');
    unwatch();
    await logger.close();
    // State is intentionally left in place so `warpline status` can explain the
    // failure after the fact.
    return 1;
  }

  await supervisor.waitForCompletion();

  await supervisor.stopAll('all processes exited');
  unwatch();
  await logger.close();

  const anyFailed = supervisor.summary().some((entry) => entry.status === 'failed');
  if (!anyFailed) clearRuntime(name);

  return anyFailed ? 1 : 0;
}
