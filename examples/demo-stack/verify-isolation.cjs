const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.tmp-isolation-')));
// Docker runs without DAC_OVERRIDE, so its root user needs permission to
// traverse the fixture directory owned by the host runner.
if (process.platform !== 'win32') fs.chmodSync(root, 0o755);
const home = path.join(root,'home');
const bin = path.resolve(__dirname,'../../dist/bin.js');
const env = {...process.env, WARPLINE_HOME:home, NO_COLOR:'1'};
const image = process.env.WARPLINE_TEST_IMAGE || 'python:3.12-bookworm';
function cli(...args) {
  const r=spawnSync(process.execPath,[bin,...args],{cwd:root,env,encoding:'utf8',timeout:90000});
  assert.ifError(r.error);
  if (r.status !== 0 && args[0] === 'up') {
    const logs=spawnSync(process.execPath,[bin,'logs'],{cwd:root,env,encoding:'utf8',timeout:15000});
    console.error(logs.stdout,logs.stderr);
  }
  assert.equal(r.status,0,r.stdout+r.stderr); return r.stdout;
}
function docker(...args) {
  return spawnSync('docker',args,{encoding:'utf8',timeout:30000});
}
function names() {
  const result=docker('ps','-a','--filter','label=warpline.owner','--format','{{.Names}}');
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean);
}
const before=new Set(names());
let owned;
try {
  fs.writeFileSync(path.join(root,'warpline.yml'), [
    'name: isolated-demo','processes:','  web:','    image: '+image,
    '    command: python escape.py','    ready: { log: READY, timeout: 45000 }','    restart: no','    stopTimeout: 1000'
  ].join('\n'));
  fs.writeFileSync(path.join(root,'escape.py'), [
    'import os, time, subprocess',
    'subprocess.Popen(["/bin/sh","-c","sleep 1000"], start_new_session=True, env={"PATH":"/usr/bin:/bin"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
    "print('READY', flush=True)",
    'while True: time.sleep(1)',
  ].join('\n'));
  cli('up','--detach','--timeout','60');
  const status=JSON.parse(cli('status','--json'));
  assert.equal(status.processes[0].status,'ready');
  const snapshot=JSON.parse(fs.readFileSync(path.join(home,'state','isolated-demo.json'),'utf8'));
  const name='warpline-'+snapshot.processes.web.token; owned=name; assert.ok(!before.has(name)&&names().includes(name));
  const processes=docker('exec',name,'ps','-eo','pid,ppid,sid,args');
  assert.equal(processes.status,0,processes.stderr);
  assert.match(processes.stdout,/sleep 1000/);
  cli('up','--detach','--restart','--timeout','60');
  const restarted=JSON.parse(fs.readFileSync(path.join(home,'state','isolated-demo.json'),'utf8'));
  owned='warpline-'+restarted.processes.web.token;
  assert.notEqual(owned,name);
  assert.ok(!names().includes(name),'old container survived restart');
  assert.ok(names().includes(owned));
  cli('down');
  assert.ok(!names().includes(owned),'container survived shutdown');
  assert.equal(JSON.parse(cli('status','--json')).running,false);
  console.log('PASS detached environment-cleared process contained across restart and shutdown');
  cli('up','--detach','--timeout','60');
  const killed=JSON.parse(fs.readFileSync(path.join(home,'state','isolated-demo.json'),'utf8'));
  owned='warpline-'+killed.processes.web.token;
  assert.ok(names().includes(owned));
  process.kill(killed.processes.web.pid, 'SIGKILL');
  cli('down','--force');
  assert.ok(!names().includes(owned),'container survived abrupt worker death');
  console.log('PASS container removed after abrupt worker death');
  fs.writeFileSync(path.join(root,'warpline.yml'), [
    'name: isolated-demo','processes:','  task:','    image: '+image,
    '    command: python task.py','    kind: task'
  ].join('\n'));
  fs.writeFileSync(path.join(root,'task.py'), [
    'import subprocess',
    'subprocess.Popen(["/bin/sh","-c","sleep 1000"], start_new_session=True, env={"PATH":"/usr/bin:/bin"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
  ].join('\n'));
  cli('up');
  assert.deepEqual(names().filter(n=>!before.has(n)),[]);
  console.log('PASS isolated one-off task removes escaped descendants after command exit');
} finally {
  try { cli('down','--force'); } finally {
    if(owned && names().includes(owned)) docker('rm','--force',owned);
    fs.rmSync(root,{recursive:true,force:true});
  }
}
