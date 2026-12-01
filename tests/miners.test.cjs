'use strict';
// TensorMesh API validation, Tayadesu alternative, on chain checks and miner selection.
const test = require('node:test');
const assert = require('node:assert');
const { tmpDir, flop, hex, ACCT, MODEL14, FakeChain, fakeHttp, tmEntry, tmBody } = require('./helpers.cjs');
process.env.GUIDE_DIR = tmpDir();
const M = require('../scripts/lib/miners.cjs');
const { GEN } = require('./helpers.cjs');

const URL_TM = 'https://flop.tensormesh.app/api/miners';
const fj = (routes) => fakeHttp(routes);
const getTm = (data) => () => M.tensormeshMiners({ fetchJson: fj({ [URL_TM]: tmBody(data) }), url: URL_TM });
const tayaBody = (miners) => ({ genesis: GEN, miners });
const tayaLive = (miners) => ({ miners });
const taya = (o = {}) => ({ model: 'qwen/qwen3-8b', miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', ...o });
const getTy = (live = [{ ...taya(), name: 'm2', min_escrow_flop: 3.5, waiting: 0, in_progress: 1 }]) => () => M.tayadesuMiners({
  fetchJson: fj({ 'https://static/': tayaBody([taya()]), 'https://live/': tayaLive(live) }), minersUrl: 'https://static/', liveUrl: 'https://live/',
});

function chainWith(miners = [ACCT.tmMiner, ACCT.tmMiner2, ACCT.tyMiner]) {
  const c = new FakeChain();
  for (const m of miners) c.addMiner(m);
  c.addModel(MODEL14, 'Qwen/Qwen3-14B');
  c.addModel(hex('9'), 'Qwen/Qwen3-8B');
  return c;
}
const verifier = (chain) => (c, e) => M.verifyOnChain(chain.api(), c, e);

test('validTensormesh accepts a complete, ready entry', () => {
  const c = M.validTensormesh(tmEntry());
  assert.equal(c.source, 'tensormesh'); assert.equal(c.name, 'edge-18'); assert.equal(c.min, flop('0.9')); assert.equal(c.modelHash, MODEL14);
});

for (const [name, over] of [
  ['not ready', { ready: false }],
  ['ready missing', { ready: undefined }],
  ['ready as a string', { ready: 'true' }],
  ['bad miner address', { miner: '5FCWtR2RoEmTdgbuapEoJd9bjwL6o5Sj1qSUN1c5T8twonuX' }],
  ['miner is not a string', { miner: 12345 }],
  ['plain http endpoint', { endpoint: 'http://edge-18.f.tensormesh.app' }],
  ['endpoint with a path', { endpoint: 'https://edge-18.f.tensormesh.app/x' }],
  ['endpoint with credentials', { endpoint: 'https://a:b@edge-18.f.tensormesh.app' }],
  ['endpoint on a foreign host', { endpoint: 'https://evil.example.com' }],
  ['host that only looks like the suffix', { endpoint: 'https://faketensormesh.app' }],
  ['model with shell characters', { model: 'qwen/qwen3-14b; rm -rf /' }],
  ['bad model hash', { modelHash: '0x1234' }],
  ['zero minimum', { minEscrowFlop: '0' }],
  ['non numeric minimum', { minEscrowFlop: 'free' }],
  ['no turns', { maxTurns: 0 }],
  ['lifetime shorter than the session needs', { maxDurationSeconds: 600 }],
]) {
  test(`validTensormesh rejects: ${name}`, () => assert.equal(M.validTensormesh(tmEntry(over)), null));
}

test('tensormeshMiners counts, dedupes and never keeps command fields', async () => {
  const r = await getTm([tmEntry({ command: 'touch /tmp/pwned', docker_command: 'x' }), tmEntry(), tmEntry({ ready: false, miner: ACCT.tmMiner2 }), tmEntry({ endpoint: 'http://x' , miner: ACCT.other })])();
  assert.equal(r.candidates.length, 1); assert.equal(r.notReady, 1); assert.equal(r.rejected, 2);
  assert.ok(!JSON.stringify(r.candidates, (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes('pwned'));
});

test('tensormeshMiners refuses a wrong network, a bad body and an HTTP error', async () => {
  await assert.rejects(M.tensormeshMiners({ fetchJson: fj({ [URL_TM]: { network: 'devnet', data: [] } }), url: URL_TM }), /network/);
  await assert.rejects(M.tensormeshMiners({ fetchJson: fj({ [URL_TM]: { network: 'testnet', data: 'x' } }), url: URL_TM }), /network/);
  await assert.rejects(M.tensormeshMiners({ fetchJson: fj({ [URL_TM]: { __status: 500, body: { error: 'x' } } }), url: URL_TM }), /Could not read/);
});

test('Tayadesu: a miner counts only when both lists agree', async () => {
  const both = await getTy()();
  assert.equal(both.candidates.length, 1);
  const only = await M.tayadesuMiners({ fetchJson: fj({ 'https://static/': tayaBody([]), 'https://live/': tayaLive([{ ...taya(), name: 'm2' }]) }), minersUrl: 'https://static/', liveUrl: 'https://live/' });
  assert.equal(only.candidates.length, 0);
  await assert.rejects(M.tayadesuMiners({ fetchJson: fj({ 'https://static/': { genesis: hex('1'), miners: [] }, 'https://live/': tayaLive([]) }), minersUrl: 'https://static/', liveUrl: 'https://live/' }), /network/);
});

test('checkFacts: each on chain reason is reported', () => {
  const f = { miner: { isActive: true }, cap: 75553n, rate: 4722n, tariff: 41335978835n, model: { modelHash: MODEL14, modelName: 'Qwen/Qwen3-14B', status: 'Verified' } };
  const c = { model: 'qwen/qwen3-14b', modelHash: MODEL14 };
  assert.equal(M.checkFacts(f, c, flop('0.9')).ok, true);
  assert.match(M.checkFacts({ ...f, miner: null }, c, flop('0.9')).reasons.join(), /not registered/);
  assert.match(M.checkFacts({ ...f, miner: { isActive: false } }, c, flop('0.9')).reasons.join(), /not active/);
  assert.match(M.checkFacts({ ...f, cap: null, rate: null }, c, flop('0.9')).reasons.join(), /no calibration/);
  assert.match(M.checkFacts({ ...f, rate: 100000n }, c, flop('0.9')).reasons.join(), /chain minimum/);
  assert.match(M.checkFacts({ ...f, model: null }, c, flop('0.9')).reasons.join(), /not registered/);
  assert.match(M.checkFacts({ ...f, model: { ...f.model, status: 'Pending' } }, c, flop('0.9')).reasons.join(), /not verified/);
  assert.match(M.checkFacts({ ...f, model: { ...f.model, modelName: 'Qwen/Qwen3-8B' } }, c, flop('0.9')).reasons.join(), /name on chain differs/);
  assert.match(M.checkFacts({ ...f, model: { ...f.model, modelHash: hex('2') } }, c, flop('0.9')).reasons.join(), /hash on chain differs/);
});

test('verifyOnChain reads the chain records through the API', async () => {
  const chain = chainWith();
  const c = M.validTensormesh(tmEntry());
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('0.9'))).ok, true);
  const missing = new FakeChain(); missing.addModel(MODEL14, 'Qwen/Qwen3-14B');
  assert.equal((await M.verifyOnChain(missing.api(), c, flop('0.9'))).ok, false);
  const broken = chain.api(); broken.at = async () => { throw Error('rpc down'); };
  assert.match((await M.verifyOnChain(broken, c, flop('0.9'))).reasons[0], /could not be read/);
});

const select = (o) => M.selectSession({ getHint: async () => null, rng: () => 0.999, ...o });

test('low balance: a TensorMesh miner with a 0.9 FLOP minimum is chosen first', async () => {
  const chain = chainWith();
  const s = await select({ free: flop('1'), getTensormesh: getTm([tmEntry()]), getTayadesu: getTy(), verify: verifier(chain) });
  assert.equal(s.kind, 'starter'); assert.equal(s.source, 'tensormesh'); assert.equal(s.escrow, flop('0.9')); assert.equal(s.pick.miner, ACCT.tmMiner);
});

test('low balance: the load hint puts a listed miner first, an unlisted hint is ignored', async () => {
  const chain = chainWith();
  const list = [tmEntry(), tmEntry({ miner: ACCT.tmMiner2, endpoint: 'https://edge-15.f.tensormesh.app' })];
  const hinted = await select({ free: flop('1'), getTensormesh: getTm(list), getTayadesu: getTy(), verify: verifier(chain), getHint: async () => ({ miner: ACCT.tmMiner2, endpoint: 'https://edge-15.f.tensormesh.app', model: 'qwen/qwen3-14b' }) });
  assert.equal(hinted.pick.miner, ACCT.tmMiner2);
  const rogue = await select({ free: flop('1'), getTensormesh: getTm(list), getTayadesu: getTy(), verify: verifier(chain), getHint: async () => ({ miner: ACCT.other, endpoint: 'https://evil.example', model: 'qwen/qwen3-14b' }) });
  assert.equal(rogue.pick.miner, ACCT.tmMiner);
});

test('low balance: a miner that fails the chain check is skipped and the next one is used, with a note', async () => {
  const chain = chainWith([ACCT.tmMiner2]);
  const list = [tmEntry(), tmEntry({ miner: ACCT.tmMiner2, endpoint: 'https://edge-15.f.tensormesh.app' })];
  const s = await select({ free: flop('1'), getTensormesh: getTm(list), getTayadesu: getTy(), verify: verifier(chain) });
  assert.equal(s.pick.miner, ACCT.tmMiner2); assert.ok(s.notes.some((n) => /not registered/.test(n)));
});

test('low balance: a miner whose chain minimum is above the escrow is skipped', async () => {
  const chain = chainWith([ACCT.tmMiner]); chain.rates.set(ACCT.tmMiner, 40000n);
  const s = await select({ free: flop('1'), getTensormesh: getTm([tmEntry()]), getTayadesu: getTy(), verify: verifier(chain) });
  assert.ok(s.stop, 'nothing else qualifies'); assert.ok(s.notes.some((n) => /chain minimum/.test(n)));
});

test('low balance: TensorMesh down falls back to the Tayadesu starter answer with a quota warning', async () => {
  const chain = chainWith();
  const hint = async (source) => { if (source === 'tayadesu') return { miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', model: 'qwen/qwen3-8b' }; throw Error('nope'); };
  const down = () => { throw Error('TensorMesh is not reachable right now (ENOTFOUND).'); };
  const s = await select({ free: flop('1'), getTensormesh: down, getTayadesu: getTy(), verify: verifier(chain), getHint: hint });
  assert.equal(s.source, 'tayadesu'); assert.equal(s.kind, 'starter'); assert.match(s.warning, /402/);
  assert.ok(s.notes.some((n) => /TensorMesh list is not available/.test(n)));
});

test('low balance: both sources failing stops with a clear message', async () => {
  const down = () => { throw Error('down'); };
  const s = await select({ free: flop('1'), getTensormesh: down, getTayadesu: down, verify: async () => ({ ok: true, reasons: [] }) });
  assert.match(s.stop, /No miner passed/); assert.equal(s.notes.length, 2);
});

test('balance below the starter size plus the fee reserve stops before any lookup', async () => {
  let called = false;
  const s = await select({ free: flop('0.94'), getTensormesh: () => { called = true; }, getTayadesu: () => { called = true; }, verify: async () => ({ ok: true }) });
  assert.match(s.stop, /at least 0\.95/); assert.equal(called, false);
});

test('regular balance: Tayadesu first, TensorMesh as the alternative when it is busy', async () => {
  const chain = chainWith();
  const first = await select({ free: flop('10'), getTensormesh: getTm([tmEntry()]), getTayadesu: getTy(), verify: verifier(chain) });
  assert.equal(first.source, 'tayadesu'); assert.equal(first.kind, 'regular'); assert.equal(first.escrow, flop('3.5'));
  const busy = getTy([{ ...taya(), name: 'm2', min_escrow_flop: 7, busy: 'x', waiting: 41, in_progress: 62 }]);
  const alt = await select({ free: flop('10'), getTensormesh: getTm([tmEntry()]), getTayadesu: busy, verify: verifier(chain) });
  assert.equal(alt.source, 'tensormesh'); assert.equal(alt.escrow, flop('3.5'));
});

test('the escrow never exceeds the cap and always leaves the fee reserve', async () => {
  const chain = chainWith();
  const pricey = getTy([{ ...taya(), name: 'm2', min_escrow_flop: 12, waiting: 0, in_progress: 0 }]);
  const s = await select({ free: flop('50'), getTensormesh: getTm([]), getTayadesu: pricey, verify: verifier(chain) });
  assert.ok(s.stop);
  const tight = await select({ free: flop('3.52'), getTensormesh: getTm([tmEntry()]), getTayadesu: getTy(), verify: verifier(chain) });
  assert.ok(tight.stop, '3.5 FLOP plus the 0.05 reserve does not fit in 3.52');
});

test('an explicit model is respected, an unknown model finds nothing', async () => {
  const chain = chainWith();
  const list = [tmEntry(), tmEntry({ model: 'qwen/qwen3-8b', miner: ACCT.tmMiner2, endpoint: 'https://edge-09.f.tensormesh.app', modelHash: hex('9') })];
  chain.addModel(hex('9'), 'Qwen/Qwen3-8B');
  const eight = await select({ free: flop('1'), modelArg: 'qwen/qwen3-8b', getTensormesh: getTm(list), getTayadesu: getTy(), verify: verifier(chain) });
  assert.equal(eight.pick.model, 'qwen/qwen3-8b');
  const none = await select({ free: flop('1'), modelArg: 'qwen/unknown', getTensormesh: getTm(list), getTayadesu: getTy(), verify: verifier(chain) });
  assert.ok(none.stop);
});

test('revalidate: passes for the same miner and refuses once it changes', async () => {
  const chain = chainWith();
  const plan = { source: 'tensormesh', kind: 'starter', model: 'qwen/qwen3-14b', modelHash: MODEL14, miner: ACCT.tmMiner, endpoint: 'https://edge-18.f.tensormesh.app', escrow: '0.9' };
  const base = { plan, getTayadesu: getTy(), getHint: async () => null, verify: verifier(chain) };
  assert.equal((await M.revalidate({ ...base, getTensormesh: getTm([tmEntry()]) })).ok, true);
  assert.match((await M.revalidate({ ...base, getTensormesh: getTm([]) })).reason, /no longer listed/);
  assert.match((await M.revalidate({ ...base, getTensormesh: getTm([tmEntry({ minEscrowFlop: '1.5' })]) })).reason, /now asks for at least 1\.5/);
  assert.match((await M.revalidate({ ...base, getTensormesh: getTm([tmEntry({ ready: false })]) })).reason, /no longer listed/);
  const gone = new FakeChain();
  assert.match((await M.revalidate({ ...base, getTensormesh: getTm([tmEntry()]), verify: verifier(gone) })).reason, /On chain check failed/);
  assert.match((await M.revalidate({ ...base, getTensormesh: () => { throw Error('down'); } })).reason, /could not be rechecked/);
});

test('revalidate for Tayadesu: a starter place that disappeared is refused', async () => {
  const chain = chainWith();
  const plan = { source: 'tayadesu', kind: 'starter', model: 'qwen/qwen3-8b', modelHash: hex('9'), miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', escrow: '0.9' };
  const base = { plan, getTensormesh: getTm([]), getTayadesu: getTy(), verify: verifier(chain) };
  assert.equal((await M.revalidate({ ...base, getHint: async () => ({ miner: ACCT.tyMiner, endpoint: plan.endpoint, model: plan.model }) })).ok, true);
  assert.match((await M.revalidate({ ...base, getHint: async () => null })).reason, /no longer offered/);
});

test('Tayadesu model must resolve uniquely to a verified on-chain hash', async () => {
  const chain = chainWith(); const c = (await getTy()()).candidates[0];
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('3.5'))).modelHash, hex('9'));
  chain.models.get(hex('9')).modelName = '0x' + Buffer.from('Qwen/Qwen3-8B').toString('hex');
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('3.5'))).ok, true);
  chain.models.delete(hex('9'));
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('3.5'))).ok, false);
  chain.addModel(hex('9'), 'Qwen/Qwen3-8B', 'Pending');
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('3.5'))).ok, false);
  chain.addModel(hex('8'), 'Qwen/Qwen3-8B');
  assert.equal((await M.verifyOnChain(chain.api(), c, flop('3.5'))).ok, false);
});

test('Tayadesu revalidation rejects a changed model hash', async () => {
  const chain = chainWith();
  const plan = { source: 'tayadesu', kind: 'regular', model: 'qwen/qwen3-8b', modelHash: hex('9'), miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', escrow: '3.5' };
  chain.models.delete(hex('9')); chain.addModel(hex('8'), 'Qwen/Qwen3-8B');
  const result = await M.revalidate({ plan, getTayadesu: getTy(), getHint: async () => null, verify: verifier(chain) });
  assert.match(result.reason, /model hash changed/);
});
