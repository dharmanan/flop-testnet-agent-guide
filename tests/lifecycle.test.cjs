'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bounded, transition, childRun } = require('../scripts/lib/lifecycle.cjs');

test('a stalled read has a finite deadline and is not treated as a false result', async () => {
  await assert.rejects(bounded(new Promise(() => {}), 15, 'RPC read'), /RPC read exceeded/);
});

test('incident opening and closure transition use logarithmic reads', async () => {
  for (const [lo, hi, target] of [[529501,530115,529635],[529758,531284,530120]]) {
    let reads = 0;
    assert.equal(await transition({ lo, hi, read: async n => { reads++; return n >= target; } }), target);
    assert.ok(reads <= 11);
  }
});

test('failed historical lookup preserves last verified bracket; resume does not restart', async () => {
  let cp, count = 0;
  await assert.rejects(transition({ lo: 529758, hi: 531284, read: async n => {
    if (++count === 4) throw Error('RPC disconnected');
    return n >= 530120;
  }, checkpoint: b => { cp = b; } }), /RPC disconnected/);
  assert.deepEqual(cp, { lo: 529948, hi: 530139 });
  const reads = [];
  const result = await transition({ ...cp, read: async n => { reads.push(n); return n >= 530120; } });
  assert.equal(result, 530120);
  assert.ok(reads.every(n => n > cp.lo && n < cp.hi));
});

test('an unavailable historical value never advances the checkpoint', async () => {
  let writes = 0;
  await assert.rejects(transition({ lo: 10, hi: 20, read: async () => null, checkpoint: () => writes++ }), /unavailable/);
  assert.equal(writes, 0);
});

test('CLI output remains parseable while progress is visible', async () => {
  const progress = [];
  const r = await childRun(process.execPath, ['-e', 'setTimeout(()=>console.log(JSON.stringify({ok:true})),100)'], { timeoutMs: 1500, heartbeatMs: 15, onProgress: x => progress.push(x) });
  assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.stdout), { ok: true }); assert.ok(progress.length >= 1);
});

test('CLI timeout terminates a child that ignores SIGINT', async () => {
  const started = Date.now();
  const r = await childRun(process.execPath, ['-e', 'process.on("SIGINT",()=>{});setInterval(()=>{},1000)'], { timeoutMs: 100, graceMs: 50 });
  assert.equal(r.timedOut, true); assert.equal(r.interrupted, false); assert.ok(Date.now()-started < 2000);
});

test('CLI cancellation terminates a child without waiting for the normal timeout', async () => {
  const ac = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => ac.abort(), 100);
  const r = await childRun(process.execPath, ['-e', 'process.on("SIGINT",()=>{});setInterval(()=>{},1000)'], { signal: ac.signal, timeoutMs: 5000, graceMs: 50 });
  clearTimeout(timer);
  assert.equal(r.interrupted, true); assert.equal(r.timedOut, false); assert.ok(Date.now()-started < 2000);
});

test('multiple wallet directories cannot silently select an older wallet', () => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-dir-test-'));
  try {
    for (const d of ['agent-guide','agent-guide-v2']) {
      const p = path.join(home,'.flop',d); fs.mkdirSync(p,{recursive:true}); fs.writeFileSync(path.join(p,'wallet.json'),'{}');
    }
    const env = {...process.env, HOME:home}; delete env.FLOP_GUIDE_DIR;
    const r = spawnSync('bash',[path.join(__dirname,'../scripts/agent.sh'),'balance'],{env,encoding:'utf8'});
    assert.equal(r.status,2); assert.match(r.stderr,/Multiple guide wallets exist/);
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});
