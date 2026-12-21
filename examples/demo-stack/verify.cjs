const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtempSync, renameSync, rmSync, readFileSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

const state = mkdtempSync(path.join(tmpdir(), 'warpline-demo-'));
const bin = path.join(__dirname, '../../dist/bin.js');
const ports = [18431, 18432, 18433];
const env = { ...process.env, WARPLINE_HOME: state, NO_COLOR: '1', WARPLINE_ASCII: '1' };
let attemptedStart = false;

async function launch() {
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath, [bin, 'up', '--detach', '--timeout', '15'],
      { cwd: __dirname, env, encoding: 'utf8', timeout: 40000 },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, output: error.stdout + error.stderr };
  }
}

function run(args, expected = 0) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: __dirname, env, encoding: 'utf8', timeout: 40000,
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expected, args.join(' ') + '\n' + output);
  return output;
}

function status() {
  return JSON.parse(run(['status', '--json']));
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function assertPortsFree() {
  for (const port of ports) {
    const server = await listen(port);
    await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  await assertPortsFree();
  assert.match(run(['up', '--dry-run', '--only', 'web']), /migrate/);
  assert.equal(status().running, false);
  await assertPortsFree();
  console.log('PASS dry-run and transitive dependency selection');

  const blocker = await listen(ports[0]);
  try {
    assert.match(run(['up', '--detach'], 1), /18431/);
    assert.equal(status().running, false);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
  console.log('PASS occupied port blocks startup');

  attemptedStart = true;
  const launches = await Promise.all([launch(), launch()]);
  assert.ok(launches.some(result => result.code === 0), launches.map(result => result.output).join('\n'));
  const snapshot = status();
  assert.equal(snapshot.mode, 'detached');
  assert.equal(snapshot.running, true);
  const processes = Object.fromEntries(snapshot.processes.map(proc => [proc.id, proc]));
  assert.deepEqual(Object.fromEntries(snapshot.processes.map(proc => [proc.id, proc.status])),
    { store: 'ready', migrate: 'done', api: 'ready', web: 'ready' });
  for (const [dependency, dependent] of [['store', 'migrate'], ['migrate', 'api'], ['api', 'web']]) {
    assert.ok(processes[dependency].readyAt > 0);
    assert.ok(processes[dependent].startedAt >= processes[dependency].readyAt);
  }
  const response = await fetch('http://127.0.0.1:18433/', { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'web: hello from Warpline');
  assert.equal((run(['logs', '--only', 'migrate']).match(/MIGRATION_DONE/g) || []).length, 1);
  const { discoverSupervisors } = await import('../../dist/proc/discover.js');
  assert.equal((await discoverSupervisors()).filter(entry => entry.projectName === snapshot.name).length, 1);
  console.log('PASS simultaneous detached launches elect one supervisor and run one migration');
  assert.match(run(['logs', '--only', 'web']), /WEB_READY/);
  const stateFile = path.join(state, 'state', snapshot.name + '.json');
  renameSync(stateFile, stateFile + '.saved');
  try {
    assert.equal(status().running, false);
    assert.match(run(['up', '--detach', '--force', '--timeout', '15'], 1), /already being supervised/);
    assert.equal((await discoverSupervisors()).filter(entry => entry.projectName === snapshot.name).length, 1);
  } finally {
    renameSync(stateFile + '.saved', stateFile);
  }
  console.log('PASS losing runtime state does not allow a duplicate supervisor');
  console.log('PASS detached startup, TCP/HTTP/log readiness, migration order, optional exclusion, HTTP response and logs');

  run(['down']);
  assert.equal(status().running, false);
  await assertPortsFree();
  console.log('PASS shutdown and port release');

  run(['up', '--detach', '--optional', '--timeout', '15']);
  assert.equal(status().processes.find(proc => proc.id === 'worker')?.status, 'ready');
  run(['down']);
  await assertPortsFree();
  console.log('PASS explicit opt-in starts the optional worker');

  assert.match(run(['up', '--detach', '--timeout', '15', '--env', 'DEMO_FAIL_MIGRATION=1'], 1),
    /migrate|migration/i);
  assert.match(run(['logs', '--only', 'migrate', '--lines', '4']), /Intentional migration failure/);
  const deadline = Date.now() + 15000;
  let failure = status();
  while ((failure.running || failure.supervisorAlive) && Date.now() < deadline) {
    await delay(200);
    failure = status();
  }
  assert.equal(failure.running || failure.supervisorAlive, false);
  assert.equal(failure.processes.find(proc => proc.id === 'migrate')?.status, 'failed');
  for (const id of ['api', 'web']) {
    assert.equal(failure.processes.find(proc => proc.id === id)?.startedAt, null);
  }
  await assertPortsFree();
  console.log('PASS failed migration blocks dependents and releases the store port');
}

(async () => {
  let failed = false;
  try {
    await main();
  } catch (error) {
    failed = true;
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (attemptedStart) {
      try {
        run(['down', '--force']);
        await assertPortsFree();
      } catch (error) {
        failed = true;
        console.error('Cleanup failed:', error);
        process.exitCode = 1;
      }
    }
    if (failed) {
      console.error('Demo state retained at ' + state);
      try {
        for (const file of readdirSync(path.join(state, 'run'))) {
          if (file.endsWith('.log')) console.error(file, readFileSync(path.join(state,'run',file),'utf8').slice(-10000));
        }
      } catch {}
    }
    else rmSync(state, { recursive: true, force: true });
  }
})();
