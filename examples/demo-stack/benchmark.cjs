const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

const bin = process.env.STACKTETHER_BENCH_BIN || path.resolve(__dirname, '../../dist/bin.js');
const times = { help: [], plan: [], startup: [], shutdown: [] };
const count = Number(process.argv[2] || 3);
function run(args, home) {
  const start = performance.now();
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: __dirname, env: { ...process.env, STACKTETHER_HOME: home, NO_COLOR:'1', STACKTETHER_ASCII:'1' },
    encoding:'utf8', timeout:60000
  });
  assert.ifError(r.error); assert.equal(r.status,0,r.stdout+r.stderr);
  return performance.now()-start;
}
async function runBench() {
  for(let i=0;i<count;i++){
    const home=mkdtempSync(path.join(tmpdir(),'stacktether-bench-'));
    try {
      times.help.push(run(['--help'],home));
      times.plan.push(run(['up','--dry-run'],home));
      times.startup.push(run(['up','--detach','--timeout','30'],home));
      const response=await fetch('http://127.0.0.1:18433/', {headers:{connection:'close'},signal:AbortSignal.timeout(3000)});
      assert.equal(await response.text(),'web: hello from Stacktether');
      times.shutdown.push(run(['down'],home));
      console.log('trial',i+1, Object.fromEntries(Object.entries(times).map(([k,v])=>[k,Math.round(v.at(-1))])));
    } finally {
      run(['down','--force'],home);
      rmSync(home,{recursive:true,force:true});
    }
  }
  const summary = Object.fromEntries(Object.entries(times).map(([key,values])=>{
    const sorted=values.map(Math.round).sort((a,b)=>a-b);
    return [key,{min:sorted[0],median:sorted[Math.floor(sorted.length/2)],max:sorted.at(-1)}];
  }));
  console.log(JSON.stringify({platform:process.platform,arch:process.arch,os:os.release(),node:process.version,cpu:os.cpus()[0]?.model, trials:count, milliseconds:summary},null,2));
}
runBench().catch(error=>{console.error(error);process.exitCode=1;});
