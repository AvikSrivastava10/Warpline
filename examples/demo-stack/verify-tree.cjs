const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stacktether-tree-'));
const home = path.join(root, 'home');
const bin = path.resolve(__dirname, '../../dist/bin.js');
const env = { ...process.env, STACKTETHER_HOME: home, NO_COLOR: '1' };
const identities = new Map();
let unrelated;
function cli(...args) {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: 'utf8', timeout: 45000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
function status() { return JSON.parse(cli('status', '--json')); }
async function waitFor(predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(100);
  }
  assert.ok(predicate(), 'condition did not become true');
}
(async () => {
  const { processIdentity } = await import('../../dist/proc/identity.js');
  fs.writeFileSync(path.join(root,'stacktether.yml'), 'name: tree-test\nprocesses:\n  root:\n    command: node parent.cjs\n    ready: { log: TREE_READY, timeout: 10000 }\n    stopTimeout: 100\n    restart: no\n');
  fs.writeFileSync(path.join(root,'leaf.cjs'), "require('fs').appendFileSync('pids',process.pid+'\\n'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);");
  fs.writeFileSync(path.join(root,'parent.cjs'), [
    "const {spawn}=require('child_process'); const fs=require('fs');",
    "fs.appendFileSync('pids',process.pid+'\\n');",
    "function leaf(){const env={...process.env};if(process.platform==='linux') delete env.STACKTETHER_TREE_TOKEN;const c=spawn(process.execPath,['leaf.cjs'],{detached:true,stdio:'ignore',env});c.unref();}",
    "leaf(); setTimeout(()=>{leaf();console.log('TREE_READY')},300);",
    "process.on('SIGTERM',()=>{leaf();setTimeout(()=>process.exit(0),50)});",
    "setInterval(leaf,100);",
  ].join('\n'));
  fs.writeFileSync(path.join(root,'orphan.cjs'), [
    "const {spawn}=require('child_process');",
    "const env={...process.env}; if(process.platform==='linux') delete env.STACKTETHER_TREE_TOKEN;",
    "const leaf=spawn(process.execPath,['leaf.cjs'],{detached:true,stdio:'ignore',env});leaf.unref();",
    "const fs=require('fs');const timer=setInterval(()=>{if(fs.readFileSync('pids','utf8').trim()) clearInterval(timer)},20);",
  ].join('\n'));
  fs.writeFileSync(path.join(root,'observed.cjs'), [
    "const {spawn}=require('child_process');",
    "const fs=require('fs');",
    "const env={...process.env}; delete env.STACKTETHER_TREE_TOKEN;",
    "const child=spawn(process.execPath,['leaf.cjs'],{detached:true,stdio:'ignore',env});child.unref();",
    "setTimeout(()=>{},1500);",
  ].join('\n'));
  unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  const original=processIdentity(unrelated.pid);
  try {
    cli('up','--detach','--timeout','20');
    await waitFor(()=>fs.existsSync(path.join(root,'pids'))&&fs.readFileSync(path.join(root,'pids'),'utf8').trim().split('\n').length>=3);
    for(const value of fs.readFileSync(path.join(root,'pids'),'utf8').trim().split('\n')){
      const pid=Number(value); const id=processIdentity(pid); if(id) identities.set(pid,id);
    }
    cli('down');
    await waitFor(()=>[...identities].every(([pid,id])=>processIdentity(pid)!==id));
    for(const value of fs.readFileSync(path.join(root,'pids'),'utf8').trim().split('\n'))assert.equal(processIdentity(Number(value)),undefined,'descendant survived');
    assert.equal(status().running,false);
    assert.equal(processIdentity(unrelated.pid),original);
    console.log('PASS detached descendants, repeated spawning during shutdown, unrelated process preserved');
    if (process.platform === 'linux') {
      fs.writeFileSync(path.join(root,'pids'),'');
      fs.writeFileSync(path.join(root,'stacktether.yml'),
        'name: tree-test\nprocesses:\n  orphan:\n    command: node orphan.cjs\n    kind: task\n');
      cli('up');
      await waitFor(()=>fs.readFileSync(path.join(root,'pids'),'utf8').trim().length>0);
      const orphanPid=Number(fs.readFileSync(path.join(root,'pids'),'utf8').trim());
      assert.equal(processIdentity(orphanPid),undefined,'double-forked orphan survived command completion');
      console.log('PASS Linux orphan adopted and terminated after its original parent exited');
      fs.writeFileSync(path.join(root,'stacktether.yml'), 'name: tree-test\nprocesses:\n  root: node parent.cjs\n');
    }
    if (process.platform === 'linux') console.log('PASS Linux detached descendants with tracking identifier stripped');
    if (process.platform === 'darwin') {
      fs.writeFileSync(path.join(root,'pids'),'');
      fs.writeFileSync(path.join(root,'stacktether.yml'),
        'name: tree-test\nprocesses:\n  observed:\n    command: node observed.cjs\n    kind: task\n');
      cli('up');
      const pid=Number(fs.readFileSync(path.join(root,'pids'),'utf8').trim());
      assert.ok(pid > 0);
      assert.equal(processIdentity(pid),undefined,'observed untagged descendant survived command exit');
      console.log('PASS macOS observed untagged descendant cleaned after parent exit');
    }
  } finally {
    try { cli('down','--force'); } catch(e) { console.error(e.message); }
    unrelated.kill();
    // The test owns these fixtures and can clean a failed run without touching other processes.
    for (const [pid, identity] of identities) {
      if (processIdentity(pid) === identity) {
        const { openTarget } = await import('../../dist/proc/native-process.js');
        const target = openTarget(pid, identity);
        try { target?.signal(true); } finally { target?.close(); }
      }
    }
    if([...identities].every(([pid,id])=>processIdentity(pid)!==id)) fs.rmSync(root,{recursive:true,force:true});
    else console.error('Evidence retained at '+root);
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
