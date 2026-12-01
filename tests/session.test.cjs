'use strict';
// Session planning and execution, failure handling, status, recovery and settlement verification,
// all against an in memory chain and a fake CLI. No network, no real wallet, no ~/.flop.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir, flop, hex, GEN, ACCT, MODEL14, VOUCHER, FakeChain, channelJson: baseChannelJson, fakeHttp, tmEntry, tmBody, installFakeCli } = require('./helpers.cjs');

const D = tmpDir();
process.env.GUIDE_DIR = D;
process.env.FAKE_QUEUE = path.join(D, 'queue');
process.env.FLOP_PW = 'correct-horse-battery';
installFakeCli(D);
const c = require('../scripts/chain.cjs');
const CH = require('../scripts/lib/channel.cjs');
const realStartMonitor = CH.startMonitor;
// Session integration uses a simulated monitor; monitor behavior is tested separately with a fake clock.
CH.startMonitor = () => ({ stop: async () => ({ channelId: null }) });

const URL_TM = 'https://flop.tensormesh.app/api/miners';
const human = (n) => n.toLocaleString('en-US');
const CH_ID = hex('7');
const SETTLE_TX = hex('5');
let ADDR, chain, http;
const channelJson = (o = {}) => baseChannelJson({ agent: ADDR, ...o });

async function capture(fn) {
  const out = [];
  const orig = console.log;
  console.log = (...a) => out.push(a.join(' '));
  try { await fn(); } finally { console.log = orig; }
  return out.join('\n');
}
const state = (n) => { try { return JSON.parse(fs.readFileSync(path.join(D, n), 'utf8')); } catch { return null; } };
const putState = (n, v) => fs.writeFileSync(path.join(D, n), JSON.stringify(v), { mode: 0o600 });
const exists = (n) => fs.existsSync(path.join(D, n));
const cliCalls = () => (exists('cli-args.log') ? fs.readFileSync(path.join(D, 'cli-args.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
const queue = (...modes) => fs.writeFileSync(process.env.FAKE_QUEUE, modes.join('\n') + '\n');

function reset({ balance = '1', tm = [tmEntry()], tayadesu = true } = {}) {
  for (const f of fs.readdirSync(D)) if (/^(session.*|plan|recover|last-session|claim)\.json$|cli-.*\.log$/.test(f)) fs.rmSync(path.join(D, f));
  process.exitCode = undefined;
  chain = new FakeChain({ head: 1000, fin: 990 });
  chain.setBalance(ADDR, flop(balance));
  for (const m of [ACCT.tmMiner, ACCT.tmMiner2, ACCT.tyMiner]) chain.addMiner(m);
  chain.addModel(MODEL14, 'Qwen/Qwen3-14B');
  chain.addModel(hex('9'), 'Qwen/Qwen3-8B');
  http = fakeHttp({
    [URL_TM]: () => tmBody(tm),
    'https://flop.tensormesh.app/api/pick': { miner: ACCT.tmMiner, endpoint: 'https://edge-18.f.tensormesh.app', model: 'qwen/qwen3-14b', command: 'touch /tmp/must-never-run', docker_command: 'x' },
    'https://raw.githubusercontent.com/Tayadesu': { genesis: GEN, miners: tayadesu ? [{ model: 'qwen/qwen3-8b', miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io' }] : [] },
    'https://live.138-201-203-184.sslip.io/live': { miners: tayadesu ? [{ name: 'm2', model: 'qwen/qwen3-8b', miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', min_escrow_flop: 3.5, waiting: 0, in_progress: 1 }] : [] },
    'https://live.138-201-203-184.sslip.io/pick': (u) => (new URL(u).searchParams.get('flop') === '0.9'
      ? { __status: 402, body: { message: 'starter places for today are used up' } }
      : { model: 'qwen/qwen3-8b', miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', max_flop: 3.5 }),
  });
  c.hooks.fetchJson = http;
  c.hooks.connect = async () => chain.api();
  queue();
}

test('setup: a fake wallet is created through the real wallet code', async () => {
  const out = await capture(() => c.createWallet());
  ADDR = JSON.parse(fs.readFileSync(path.join(D, 'wallet.json'), 'utf8')).address;
  assert.match(out, /Wallet created/);
  reset();
});

// Fixtures for a session on the TensorMesh miner: the channel as the chain would hold it.
function openedChannel(extra = {}) {
  chain.event(992, 'computeChannel', 'ForceOpenRequested', { channelId: CH_ID, agent: ADDR, miner: ACCT.tmMiner, escrow: human(flop('0.9')), ackDeadline: '1592' }, 1);
  chain.event(992, 'transactionPayment', 'TransactionFeePaid', { who: ADDR, actualFee: human(8632664314716561n) }, 1);
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, ...extra }));
}
const startSession = async (prompt = 'Say hello') => {
  const out = await capture(() => c.plan());
  assert.ok(exists('plan.json'), out);
  process.env.GUIDE_PROMPT = prompt;
  return out;
};

test('plan: 1 FLOP picks a TensorMesh miner, shows source, fees and chain checks, and stores no command', async () => {
  reset();
  const out = await capture(() => c.plan());
  const p = state('plan.json');
  assert.equal(p.source, 'tensormesh'); assert.equal(p.kind, 'starter'); assert.equal(p.escrow, '0.9'); assert.equal(p.miner, ACCT.tmMiner);
  assert.equal(p.modelHash, MODEL14); assert.ok(!('command' in p) && !JSON.stringify(p).includes('must-never-run'));
  assert.match(out, /TensorMesh community miners \(independent operator, not FLOP Labs\)/);
  assert.match(out, /Fees:/); assert.match(out, /existential deposit/); assert.match(out, /registered, active and calibrated/);
  assert.equal(cliCalls().length, 0);
});

test('plan: balance too low stops without a plan and without any CLI call', async () => {
  reset({ balance: '0.5' });
  const out = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(out, /Nothing was spent/); assert.match(out, /at least 0\.95/);
  assert.equal(process.exitCode, 2); assert.equal(cliCalls().length, 0);
});

test('plan: after a first refused session the remaining balance still covers a TensorMesh starter', async () => {
  reset({ balance: '0.9747' });
  await capture(() => c.plan());
  assert.equal(state('plan.json').escrow, '0.9');
});

test('plan: a second failed session would leave too little, so it is refused', async () => {
  reset({ balance: '0.949' });
  const out = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(out, /Nothing was spent/);
});

test('plan: balance 3.5 or more uses Tayadesu first and TensorMesh when Tayadesu has nothing', async () => {
  reset({ balance: '10' });
  await capture(() => c.plan());
  assert.equal(state('plan.json').source, 'tayadesu'); assert.equal(state('plan.json').escrow, '3.5');
  reset({ balance: '10', tayadesu: false });
  await capture(() => c.plan());
  assert.equal(state('plan.json').source, 'tensormesh'); assert.equal(state('plan.json').escrow, '3.5');
});

test('plan: the Tayadesu starter quota refusal (HTTP 402) is explained when TensorMesh is down', async () => {
  reset({ balance: '1' });
  const base = c.hooks.fetchJson;
  c.hooks.fetchJson = async (u, l) => { if (u.startsWith(URL_TM)) throw Error('The TensorMesh miner list is not reachable right now (ENOTFOUND).'); return base(u, l); };
  const out = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(out, /starter places for today are used up/); assert.match(out, /TensorMesh list is not available/);
});

test('plan: every on chain failure is shown as a note and no session is planned', async () => {
  reset();
  chain.miners.clear();
  const out = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(out, /not registered on chain/);
});

test('plan: an unfinished session with an open channel blocks a new plan', async () => {
  reset();
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { pendingAck: { ackDeadline: 1592 } } }));
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  const out = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.equal(process.exitCode, 2);
  assert.match(out, /Do not start another session/); assert.match(out, /Waiting for the miner to acknowledge/);
  assert.equal(state('session.json').status, 'uncertain');
});

test('plan: a bare Closed state without a proven terminal event does not clear the old record', async () => {
  reset();
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { closed: null } }));
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  await capture(() => c.plan());
  assert.equal(state('session.json').status, 'uncertain'); assert.equal(exists('plan.json'), false); assert.equal(cliCalls().length, 0);
});

test('execute success: the CLI call is built from checked values, the voucher is verified, the password stays in the environment', async () => {
  reset();
  chain.jumpAfterReads(2, 500000);
  chain.setChannel(CH_ID, channelJson({ openedAt: 449990, state: { closed: null } }));
  const evil = 'Hi "there" $(touch /tmp/x) `id` ; --max-flop 99 \'q\'';
  await startSession(evil);
  const ex = chain.block(450001).extrinsics; chain.extrinsic(450001, SETTLE_TX);
  chain.event(450001, 'computeChannel', 'Settled', { channelId: CH_ID, minerPaid: human(flop('0.765')), burned: '0', aggregateGn: '1', cooperative: true }, 0);
  chain.event(450001, 'computeChannel', 'ValidatorFeeAccrued', { channelId: CH_ID, amount: human(flop('0.126')) }, 0);
  chain.event(450001, 'computeChannel', 'AuditFeeEarmarked', { channelId: CH_ID, amount: human(flop('0.009')) }, 0);
  chain.event(450001, 'assets', 'Issued', { assetId: VOUCHER, owner: ADDR, amount: human(flop('0.9')) }, 0);
  chain.event(450001, 'ledger', 'Issued', { instrument: VOUCHER, beneficiary: ADDR, units: human(flop('0.9')) }, 0);
  chain.event(450001, 'system', 'ExtrinsicSuccess', {}, 0);
  chain.setChannelHistory(CH_ID, [[449990, channelJson({ openedAt: 449990, state: { open: null } })], [450001, channelJson({ openedAt: 449990, state: { closed: null } })]]);
  chain.block(450001);
  process.env.FAKE_CHANNEL = CH_ID; process.env.FAKE_TX = SETTLE_TX;
  queue('session-ok');
  const out = await capture(() => c.execute());
  assert.match(out, /Model reply:\nHello from the fake miner/); assert.match(out, /RESULT: VERIFIED\. 0\.9 Agent vouchers/);
  assert.match(out, /Paid to miner:\s+0\.765/); assert.match(out, /Validator fee:\s+0\.126/); assert.match(out, /Audit reserve:\s+0\.009/);
  assert.equal(process.exitCode, undefined);
  const [call] = cliCalls();
  assert.ok(call.includes('--prompt=' + evil), 'the prompt is one literal argument');
  assert.ok(call.includes(`--miner ${ACCT.tmMiner} --endpoint https://edge-18.f.tensormesh.app --model qwen/qwen3-14b --max-flop 0.9`));
  assert.ok(!call.includes('correct-horse'));
  assert.equal(fs.readFileSync(path.join(D, 'cli-env.log'), 'utf8').trim(), 'PW=set');
  assert.equal(state('last-session.json').settle_tx, SETTLE_TX); assert.equal(state('session.json').status, 'settled');
  assert.equal(exists('plan.json'), false);
  assert.equal(ex.length, 1);
});

test('execute failure with HTTP 402: the full message is shown, the refund and the fees are read from the chain, no second session', async () => {
  reset();
  chain.jumpAfterReads(2, 5000);
  chain.head = 5010;
  openedChannel({ state: { closed: null } });
  chain.event(1600, 'computeChannel', 'ForceOpenExpired', { channelId: CH_ID, miner: ACCT.tmMiner, refunded: human(flop('0.9')), failedAcks: '1' }, 2);
  chain.event(1600, 'transactionPayment', 'TransactionFeePaid', { who: ADDR, actualFee: human(16719682643643674n) }, 2);
  chain.event(1600, 'system', 'ExtrinsicSuccess', {}, 2);
  chain.extrinsic(1600, hex('a')); chain.extrinsic(1600, hex('b')); chain.extrinsic(1600, hex('c'));
  chain.setChannelHistory(CH_ID, [[992, channelJson({ openedAt: 992, state: { pendingAck: { ackDeadline: 1592 } } })], [1600, channelJson({ openedAt: 992, state: { closed: null } })]]);
  await startSession();
  const longMsg = 'HTTP 402 Payment Required: ' + 'starter places for today are used up for this miner. '.repeat(12) + 'END-OF-MESSAGE';
  process.env.FAKE_CHANNEL = CH_ID; process.env.FAKE_MESSAGE = longMsg;
  queue('session-402');
  const out = await capture(() => c.execute());
  assert.ok(out.includes('END-OF-MESSAGE'), 'the miner message is not cut off');
  assert.match(out, /answered HTTP 402/); assert.match(out, /starter session places/); assert.match(out, /fees .* are not refunded/);
  assert.match(out, /Escrow refunded: 0\.9 FLOP/); assert.match(out, /The whole escrow came back\. This session cost fees only\./);
  assert.match(out, /Total transaction fees were not independently located/);
  assert.match(out, /No new channel is opened automatically/);
  assert.equal(cliCalls().length, 1); assert.equal(process.exitCode, 1);
  assert.equal(state('session.json').status, 'closed'); assert.ok(state('session.json').error.includes('END-OF-MESSAGE'));
  assert.equal(exists('plan.json'), false);
});

test('execute failure: a channel that is still open blocks the next session and points to status and recover', async () => {
  reset();
  chain.jumpAfterReads(2, 1000);
  openedChannel({ state: { pendingAck: { ackDeadline: 1592 } } });
  await startSession();
  process.env.FAKE_CHANNEL = CH_ID; process.env.FAKE_MESSAGE = 'miner did not answer';
  queue('session-402');
  const out = await capture(() => c.execute());
  assert.match(out, /Do not start another session/); assert.match(out, /Waiting for the miner to acknowledge/);
  assert.equal(state('session.json').status, 'uncertain');
  const again = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(again, /Do not start another session/);
});

test('execute failure with an unknown outcome remains blocked even when no channel is found', async () => {
  reset();
  chain.jumpAfterReads(2, 5000);
  await startSession();
  queue('session-nochannel');
  const first = await capture(() => c.execute());
  assert.match(first, /outcome unknown/); assert.match(first, /No channel found yet, but a late transaction is still possible/);
  assert.equal(state('session.json').status, 'uncertain'); assert.equal(cliCalls().length, 1);
  chain.jump = null; chain.fin = 6000;
  const second = await capture(() => c.statusCommand());
  assert.match(second, /does not prove/); assert.equal(state('session.json').status, 'uncertain', 'status stays read only');
  const third = await capture(() => c.plan());
  assert.match(third, /does not prove/); assert.equal(state('session.json').status, 'uncertain'); assert.equal(exists('plan.json'), false);
});

test('execute refuses to spend when the miner changed after the plan was made', async () => {
  reset();
  await startSession();
  const dropped = tmBody([]);
  c.hooks.fetchJson = fakeHttp({ [URL_TM]: dropped });
  await assert.rejects(c.execute(), /no longer listed/);
  assert.equal(cliCalls().length, 0); assert.equal(exists('session.json'), false);
});

test('execute refuses when the chain record of the miner disappeared', async () => {
  reset();
  await startSession();
  chain.miners.clear();
  await assert.rejects(c.execute(), /On chain check failed/);
  assert.equal(cliCalls().length, 0);
});

test('execute refuses when the balance dropped below escrow plus reserve', async () => {
  reset();
  await startSession();
  chain.setBalance(ADDR, flop('0.92'));
  await assert.rejects(c.execute(), /not enough for the escrow, the fee reserve/);
  assert.equal(cliCalls().length, 0);
});

test('execute refuses a stale or tampered plan', async () => {
  reset();
  await startSession();
  const p = state('plan.json');
  for (const bad of [{ endpoint: 'http://edge-18.f.tensormesh.app' }, { model: 'qwen/x; rm -rf /' }, { escrowRaw: '1' }, { escrow: '99' }, { source: 'other' }, { miner: ACCT.tmMiner.slice(0, -1) + 'X' }, { modelHash: 'zz' }, { wallet: ACCT.other }, { createdAt: Date.now() - 16 * 60000 }]) {
    putState('plan.json', { ...p, ...bad });
    await assert.rejects(c.execute(), /proposal/, JSON.stringify(bad));
  }
  assert.equal(cliCalls().length, 0);
});

test('execute needs the right wallet password before anything is sent', async () => {
  reset();
  await startSession();
  const real = process.env.FLOP_PW; process.env.FLOP_PW = 'wrong-password-1';
  await assert.rejects(c.execute(), /Wrong wallet password/);
  process.env.FLOP_PW = real;
  assert.equal(cliCalls().length, 0); assert.equal(exists('session.json'), false);
});

test('execute refuses a prompt with a line break or an excessive length', async () => {
  reset();
  await startSession();
  for (const bad of ['a\nb', 'x'.repeat(301), '']) { process.env.GUIDE_PROMPT = bad; await assert.rejects(c.execute(), /prompt/); }
});

// Status is read only

test('status never writes anything, also while a session record says it is running', async () => {
  reset();
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { pendingAck: { ackDeadline: 1592 } } }));
  putState('session.json', { status: 'running', startBlock: 990, channel: CH_ID });
  const before = fs.readFileSync(path.join(D, 'session.json'), 'utf8');
  const mtime = fs.statSync(path.join(D, 'session.json')).mtimeMs;
  process.env.GUIDE_LOCK_HELD = '1';
  const out = await capture(() => c.statusCommand());
  delete process.env.GUIDE_LOCK_HELD;
  assert.equal(fs.readFileSync(path.join(D, 'session.json'), 'utf8'), before); assert.equal(fs.statSync(path.join(D, 'session.json')).mtimeMs, mtime);
  assert.match(out, /read only view/); assert.match(out, /Local session state: running/); assert.match(out, new RegExp(CH_ID));
});

test('status with a closed channel reports it and leaves the record for the next run to clear', async () => {
  reset();
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { closed: null } }));
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  const out = await capture(() => c.statusCommand());
  assert.match(out, /Closing transaction not located/); assert.equal(state('session.json').status, 'uncertain');
});

test('status without any session says so', async () => {
  reset();
  assert.match(await capture(() => c.statusCommand()), /No session is waiting/);
});

test('status stays available while another command holds the operation lock, while run, claim and recover do not', () => {
  const { spawnSync, spawn } = require('child_process');
  const root = path.join(__dirname, '..', 'scripts', 'agent.sh');
  reset();
  const holder = spawn('bash', ['-c', `exec 9>"${D}/operation.lock"; flock -n 9; read -r`]);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) { const t = spawnSync('bash', ['-c', `exec 8>>"${D}/operation.lock"; flock -n 8`]); if (t.status !== 0) break; }
  const env = { ...process.env, FLOP_GUIDE_DIR: D, HOME: D };
  const st = spawnSync('bash', [root, 'status'], { env, encoding: 'utf8', timeout: 20000 });
  const rec = spawnSync('bash', [root, 'recover'], { env, encoding: 'utf8', timeout: 20000 });
  holder.kill();
  assert.equal(st.status, 0, st.stderr); assert.match(st.stdout, /read only view/); assert.match(st.stdout, /No session is waiting/);
  assert.notEqual(rec.status, 0); assert.match(rec.stderr, /Another guide command is still running/);
});

// Recovery of open channels

const needs = (state, over = {}) => { chain.setChannel(CH_ID, channelJson({ openedAt: 992, state, ...over })); };

test('describeNeed follows the documented rules for each state', () => {
  const ch = (state, extra = {}) => CH.readChannel({ isSome: true, unwrap: () => ({ toJSON: () => channelJson({ openedAt: 100, state, ...extra }) }) });
  assert.equal(CH.describeNeed(ch({ closed: null }), 5000).action, 'none');
  assert.equal(CH.describeNeed(ch({ pendingAck: { ackDeadline: 700 } }), 700).action, 'wait');
  assert.equal(CH.describeNeed(ch({ pendingAck: { ackDeadline: 700 } }), 701).action, 'expire_force_open');
  assert.equal(CH.describeNeed(ch({ open: null }), 1300).action, 'wait');
  assert.equal(CH.describeNeed(ch({ open: null }), 1301).action, 'timeout');
  assert.equal(CH.describeNeed(ch({ settling: { challengeEnd: 900 } }), 900).action, 'wait');
  assert.equal(CH.describeNeed(ch({ settling: { challengeEnd: 900 } }), 901).action, 'finalize');
  assert.equal(CH.describeNeed(null, 1).action, 'none');
});

test('recover plan: nothing to send before the ack deadline', async () => {
  reset(); needs({ pendingAck: { ackDeadline: 1592 } });
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  const out = await capture(() => c.recoverPlan());
  assert.equal(process.exitCode, 2); assert.equal(exists('recover.json'), false); assert.match(out, /refund becomes possible after block 1592/);
  assert.equal(chain.submitted.length, 0);
});

test('recover: an expired PendingAck channel is refunded once, after the plan and the password', async () => {
  reset(); chain.fin = 5000; needs({ pendingAck: { ackDeadline: 1592 } });
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  const plan = await capture(() => c.recoverPlan());
  assert.match(plan, /Call:\s+computeChannel\.expireForceOpen/); assert.match(plan, /Estimated fee: 0\.008 FLOP/);
  assert.equal(state('recover.json').action, 'expire_force_open'); assert.equal(chain.submitted.length, 0, 'planning sends nothing');
  const out = await capture(() => c.recoverRun());
  assert.deepEqual(chain.submitted, [{ call: 'expireForceOpen', id: CH_ID }]);
  assert.match(out, /The chain accepted the call/); assert.equal(exists('recover.json'), false);
});

test('recover: an Open channel past its maximum duration uses timeout', async () => {
  reset(); chain.fin = 5000; needs({ open: null });
  await capture(() => c.recoverPlan(CH_ID));
  assert.equal(state('recover.json').action, 'timeout');
  await capture(() => c.recoverRun());
  assert.deepEqual(chain.submitted, [{ call: 'timeout', id: CH_ID }]);
});

test('recover: an Open channel inside its duration is left alone', async () => {
  reset(); chain.fin = 1200; needs({ open: null });
  const out = await capture(() => c.recoverPlan(CH_ID));
  assert.equal(process.exitCode, 2); assert.match(out, /only after block 2192/); assert.equal(exists('recover.json'), false);
});

test('recover: a force settled channel is finalized through the official CLI command', async () => {
  reset(); chain.fin = 5000; needs({ settling: { challengeEnd: 2000 } });
  await capture(() => c.recoverPlan(CH_ID));
  assert.equal(state('recover.json').action, 'finalize');
  queue('ok');
  await capture(() => c.recoverRun());
  assert.match(cliCalls()[0], new RegExp(`channel finalize ${CH_ID} --json`)); assert.equal(chain.submitted.length, 0);
});

test('recover refuses: wrong password, foreign channel, closed channel, unknown channel, stale proposal, changed state', async () => {
  reset(); chain.fin = 5000; needs({ pendingAck: { ackDeadline: 1592 } });
  await capture(() => c.recoverPlan(CH_ID));
  const real = process.env.FLOP_PW; process.env.FLOP_PW = 'nope-nope-nope';
  await assert.rejects(c.recoverRun(), /Wrong wallet password/); process.env.FLOP_PW = real;
  assert.equal(chain.submitted.length, 0);
  needs({ closed: null });
  const out = await capture(() => c.recoverRun());
  assert.match(out, /changed since the proposal/); assert.equal(chain.submitted.length, 0);
  needs({ pendingAck: { ackDeadline: 1592 } }, { agent: ACCT.other });
  await assert.rejects(c.recoverPlan(CH_ID), /does not belong to your wallet/);
  needs({ closed: null });
  const closed = await capture(() => c.recoverPlan(CH_ID));
  assert.match(closed, /nothing is left to recover|Nothing is left to recover/i);
  await assert.rejects(c.recoverPlan(hex('9')), /does not exist/);
  await assert.rejects(c.recoverPlan('0x12'), /No channel to recover/);
  putState('recover.json', { createdAt: Date.now() - 16 * 60000, wallet: ADDR, channel: CH_ID, action: 'expire_force_open' });
  await assert.rejects(c.recoverRun(), /older than 15 minutes/);
  assert.equal(chain.submitted.length, 0);
});

test('recover: a rejected call is reported and the record stays open', async () => {
  reset(); chain.fin = 5000; needs({ pendingAck: { ackDeadline: 1592 } });
  putState('session.json', { status: 'uncertain', startBlock: 990, channel: CH_ID });
  await capture(() => c.recoverPlan());
  chain.fail = { dispatchError: { isModule: true, asModule: {} }, status: {} };
  const out = await capture(() => c.recoverRun());
  assert.match(out, /The call was not confirmed: The chain rejected the call: computeChannel\.NotYet/); assert.equal(process.exitCode, 1);
  assert.equal(state('session.json').status, 'uncertain');
});

test('recover: a balance too low for the fee sends nothing', async () => {
  reset({ balance: '0.01' }); chain.fin = 5000; needs({ pendingAck: { ascDeadline: 1, ackDeadline: 1592 } });
  const out = await capture(() => c.recoverPlan(CH_ID));
  assert.match(out, /balance is too low/); assert.equal(exists('recover.json'), false);
});

// Channel report, fees and refunds

test('channel report: settled channel shows the payment and only the agent fees', async () => {
  reset(); chain.fin = 5000;
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { closed: null } }));
  chain.event(992, 'computeChannel', 'ForceOpenRequested', { channelId: CH_ID, agent: ADDR, escrow: human(flop('0.9')), ackDeadline: '1592' }, 1);
  chain.event(992, 'transactionPayment', 'TransactionFeePaid', { who: ADDR, actualFee: human(8632664314716561n) }, 1);
  chain.event(1100, 'computeChannel', 'Settled', { channelId: CH_ID, minerPaid: human(flop('0.765')), cooperative: true }, 3);
  chain.event(1100, 'transactionPayment', 'TransactionFeePaid', { who: ACCT.tmMiner, actualFee: human(19292916011707475n) }, 3);
  const r = await CH.channelReport(chain.api(), CH_ID, ADDR, { from: 990 });
  assert.equal(r.terminal.method, 'Settled'); assert.equal(r.fees, 8632664314716561n); assert.equal(r.openBlock, 992);
});

test('channel report: a timeout refund of a part of the escrow is described exactly', async () => {
  reset(); chain.fin = 5000;
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { closed: null } }));
  chain.event(1700, 'computeChannel', 'TimedOutRefunded', { channelId: CH_ID, refunded: human(flop('0.5')) }, 0);
  const out = [];
  CH.printChannelReport(await CH.channelReport(chain.api(), CH_ID, ADDR, { from: 990 }), (m) => out.push(m));
  assert.match(out.join('\n'), /timed out without a settlement\. Escrow refunded: 0\.5 FLOP/); assert.match(out.join('\n'), /Refunded 0\.5 of 0\.9 FLOP/);
});

test('channel report: a channel of another wallet shows no details, a missing one says so', async () => {
  reset(); chain.fin = 5000;
  chain.setChannel(CH_ID, channelJson({ agent: ACCT.other }));
  assert.equal((await CH.channelReport(chain.api(), CH_ID, ADDR)).foreign, true);
  assert.equal((await CH.channelReport(chain.api(), hex('8'), ADDR)).found, false);
});

// Settlement and voucher verification

async function settlement(events, { block = 450001, tx = SETTLE_TX, channelState = { closed: null } } = {}) {
  reset(); chain.fin = Math.max(5000, block + 10);
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: channelState }));
  chain.extrinsic(block, tx);
  for (const [section, method, data] of events) chain.event(block, section, method, data, 0);
  let result; const out = await capture(async () => { result = await c.verifyTx({ tx, wallet: ADDR, block }); });
  return { result, out };
}
const settled = ['computeChannel', 'Settled', { channelId: CH_ID, minerPaid: human(flop('0.765')), cooperative: true }];
const ok = ['system', 'ExtrinsicSuccess', {}];
const assetsIssued = (amount, owner = ADDR, asset = VOUCHER) => ['assets', 'Issued', { assetId: asset, owner, amount: human(flop(amount)) }];
const ledgerIssued = (units, who = ADDR, instrument = VOUCHER) => ['ledger', 'Issued', { instrument, beneficiary: who, units: human(flop(units)) }];

test('verify: assets.Issued and ledger.Issued are one issuance and are counted once', async () => {
  const { result, out } = await settlement([ok, settled, assetsIssued('0.9'), ledgerIssued('0.9')]);
  assert.equal(result.verified, true); assert.equal(result.assetUnits, flop('0.9')); assert.match(out, /RESULT: VERIFIED\. 0\.9 Agent vouchers/);
});

for (const [name, events, opts] of [
  ['only assets.Issued, no ledger.Issued', [ok, settled, assetsIssued('0.9')]],
  ['only ledger.Issued, no assets.Issued', [ok, settled, ledgerIssued('0.9')]],
  ['the two amounts differ', [ok, settled, assetsIssued('0.9'), ledgerIssued('0.8')]],
  ['the assets.Issued event is duplicated', [ok, settled, assetsIssued('0.9'), assetsIssued('0.9'), ledgerIssued('0.9')]],
  ['issued to another account', [ok, settled, assetsIssued('0.9', ACCT.other), ledgerIssued('0.9', ACCT.other)]],
  ['another instrument', [ok, settled, assetsIssued('0.9', ADDR, hex('1')), ledgerIssued('0.9', ADDR, hex('1'))]],
  ['no voucher events at all', [ok, settled]],
  ['the transaction failed', [settled, assetsIssued('0.9'), ledgerIssued('0.9')]],
  ['no settled event', [ok, assetsIssued('0.9'), ledgerIssued('0.9')]],
  ['the channel is not closed', [ok, settled, assetsIssued('0.9'), ledgerIssued('0.9')], { channelState: { settling: { challengeEnd: 9 } } }],
  ['the block is before the first eligible block', [ok, settled, assetsIssued('0.9'), ledgerIssued('0.9')], { block: 400000 }],
]) {
  test(`verify: NOT VERIFIED when ${name}`, async () => {
    const { result, out } = await settlement(events, opts);
    assert.equal(result.verified, false); assert.match(out, /RESULT: NOT VERIFIED/);
  });
}

test('verify: a settled channel that belongs to another agent is not credited to this wallet', async () => {
  reset(); chain.fin = 5000;
  chain.setChannel(CH_ID, channelJson({ agent: ACCT.other, state: { closed: null } }));
  chain.extrinsic(4001, SETTLE_TX);
  for (const [s, m, d] of [ok, settled, assetsIssued('0.9'), ledgerIssued('0.9')]) chain.event(4001, s, m, d, 0);
  let r; await capture(async () => { r = await c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, block: 4001 }); });
  assert.equal(r.verified, false);
});

test('verify: a block that is not finalized or does not hold the transaction is an error, not a result', async () => {
  reset(); chain.fin = 5000; chain.extrinsic(4001, SETTLE_TX);
  await assert.rejects(c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, block: 99999 }), /not finalized yet/);
  await assert.rejects(c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, block: 4002 }), /not in that block/);
});

// Monitor

test('monitor reports real chain stages and survives read errors', async () => {
  reset(); chain.head = 1000;
  let t = 0; const lines = []; const sl = async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); };
  chain.event(992, 'computeChannel', 'ForceOpenRequested', { channelId: CH_ID, agent: ADDR, escrow: human(flop('0.9')), ackDeadline: '1,592' }, 0);
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { pendingAck: { ackDeadline: 1592 } } }));
  const api = chain.api(); let boom = 1; const real = api.query.computeChannel.channels;
  api.query.computeChannel.channels = async (id) => { if (boom-- > 0) throw Error('rpc hiccup'); return real(id); };
  const m = realStartMonitor({ connect: async () => api, addr: ADDR, startBlock: 990, log: (l) => lines.push(l), sleep: sl, now: () => t, intervalMs: 1000, quietMs: 5000 });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { open: null } }));
  chain.event(1002, 'computeChannel', 'Settled', { channelId: CH_ID, minerPaid: human(flop('0.765')), cooperative: true }, 0);
  chain.head = 1003;
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { closed: null } }));
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  const res = await m.stop();
  const text = lines.join('\n');
  assert.equal(res.channelId, CH_ID);
  assert.match(text, /block 992: your payment channel was requested.*must acknowledge by block 1592/);
  assert.match(text, /a chain read failed/); assert.match(text, /channel state is PendingAck/); assert.match(text, /channel state is Open/);
  assert.match(text, /block 1002: settled\. The miner was paid 0\.765 FLOP/); assert.match(text, /channel state is Closed/);
  assert.match(text, /seconds so far/);
});

test('monitor that cannot connect says so and ends', async () => {
  const lines = [];
  const m = realStartMonitor({ connect: async () => { throw Error('down'); }, addr: ADDR, startBlock: 1, log: (l) => lines.push(l) });
  await m.stop();
  assert.match(lines.join('\n'), /live status is not available/);
});

test('explainSessionError covers refusals, busy miners, ack timeouts and unknown outcomes', () => {
  assert.match(CH.explainSessionError('HTTP 402 payment required')[0], /HTTP 402/);
  assert.match(CH.explainSessionError('Faucet failed: HTTP 503 busy')[0], /busy/);
  assert.match(CH.explainSessionError('miner acknowledgement timed out')[0], /did not acknowledge/);
  assert.match(CH.explainSessionError('open submission outcome unknown; reconcile')[0], /cannot tell/);
  assert.match(CH.explainSessionError('Unsupported runtime spec version 1014042')[0], /too old/);
  assert.match(CH.explainSessionError('something odd')[0], /reported the error shown above/);
});

test('recovery refuses missing or invalid runtime deadlines', () => {
  assert.equal(CH.describeNeed({ state: 'PendingAck', ackDeadline: null }, 999).action, 'none');
  assert.equal(CH.describeNeed({ state: 'Settling', challengeEnd: null }, 999).action, 'none');
  assert.equal(CH.describeNeed({ state: 'Open', openedAt: 1, maxDuration: 0 }, 999).action, 'none');
});

test('a damaged session record blocks a new payment proposal', async () => {
  reset(); fs.writeFileSync(path.join(D, 'session.json'), '{broken');
  await assert.rejects(c.plan(), /Cannot read the saved session.json record/);
  assert.equal(exists('plan.json'), false); assert.equal(cliCalls().length, 0);
});

test('an unfinalized closed channel cannot unblock another payment', async () => {
  reset(); chain.fin = 1000;
  chain.setChannel(CH_ID, channelJson({ openedAt: 992, state: { open: null } }));
  const api = chain.api(); api.query.computeChannel.channels = async () => ({ isSome: true, unwrap: () => ({ toJSON: () => channelJson({ openedAt: 992, state: { closed: null } }) }) });
  const report = await CH.channelReport(api, CH_ID, ADDR, { from: 1000 });
  assert.equal(report.state, 'Open');
});

// ---- fast checks after a failed run, the RPC wait, chosen miners, staged output and the miner list ----

const rpcLog = () => (exists('cli-rpc.log') ? fs.readFileSync(path.join(D, 'cli-rpc.log'), 'utf8').trim().split('\n') : []);
const RPC_FAIL = 'RPC unreachable: could not connect to wss://testnet.flop.network: RPC unreachable: connection to wss://testnet.flop.network timed out after 10 seconds';

test('execute: the CLI gets a longer RPC wait than its 10 second default, only for the session', async () => {
  reset();
  chain.jumpAfterReads(2, 5000);
  await startSession();
  process.env.FAKE_CHANNEL = ''; process.env.FAKE_MESSAGE = RPC_FAIL;
  queue('session-402');
  const out = await capture(() => c.execute());
  assert.deepEqual(rpcLog(), ['RPCT=45000']);
  assert.match(out, /waits up to 45 seconds for the RPC/);
  assert.match(out, /could not reach the FLOP Testnet RPC in time/); assert.match(out, /never from "channel: null" alone/);
  process.env.GUIDE_RPC_TIMEOUT_MS = '90000';
  try {
    reset(); chain.jumpAfterReads(2, 5000);
    await startSession(); queue('session-402');
    await capture(() => c.execute());
    assert.deepEqual(rpcLog(), ['RPCT=90000']);
    process.env.GUIDE_RPC_TIMEOUT_MS = '12';
    reset(); await startSession();
    await assert.rejects(c.execute(), /GUIDE_RPC_TIMEOUT_MS/); assert.equal(cliCalls().length, 0, 'an invalid value stops before anything is spent');
  } finally { delete process.env.GUIDE_RPC_TIMEOUT_MS; }
});

test('the faucet claim never changes the CLI RPC wait', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'chain.cjs'), 'utf8');
  const claim = src.slice(src.indexOf('async function claim(args'), src.indexOf('// Marks an unfinished claim'));
  assert.ok(claim.includes('runCli:') && !/FLOP_RPC_TIMEOUT_MS|cliRpcTimeoutMs/.test(claim));
  assert.equal((src.match(/FLOP_RPC_TIMEOUT_MS/g) || []).length >= 2, true);
});

test('execute shows each stage, and saves the nonce the run started with', async () => {
  reset();
  chain.setNonces(ADDR, [[0, 7]]);
  chain.jumpAfterReads(2, 5000);
  await startSession();
  process.env.FAKE_CHANNEL = ''; process.env.FAKE_MESSAGE = RPC_FAIL;
  queue('session-402');
  const out = await capture(() => c.execute());
  for (const re of [/\[1\/7\] Checking the wallet password/, /\[2\/7\] Reading the wallet balance/, /Connecting to the FLOP Testnet RPC/, /Connected to the RPC \(/, /\[3\/7\] Re-checking the miner/,
    /\[4\/7\] Opening a payment channel/, /\[5\/7\] No new channel is opened automatically/]) assert.match(out, re);
  assert.match(out, /^\[\d\d:\d\d:\d\d\] /m);
  assert.equal(state('session.json').startNonce, 7);
});

test('after a failed run with no channel, the wallet nonce settles the question without scanning blocks', async () => {
  reset();
  chain.setNonces(ADDR, [[0, 0]]);
  chain.jumpAfterReads(2, 1000);
  await startSession();
  process.env.FAKE_CHANNEL = ''; process.env.FAKE_MESSAGE = RPC_FAIL;
  queue('session-402');
  const first = await capture(() => c.execute());
  assert.match(first, /late one is still possible for about 90 more blocks/, 'counted from the best block (1010) at the end of the run, not from the finalized one');
  assert.equal(state('session.json').finishedBlock, 1000); assert.equal(state('session.json').finishedHead, 1010); assert.equal(state('session.json').startAlive, true);
  assert.equal(state('session.json').status, 'uncertain'); assert.equal(chain.stats.events, 0);
  const early = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false, 'no new payment while a late inclusion is still possible');
  chain.jump = null; chain.fin = 1100; chain.head = 1110;
  const status = await capture(() => c.statusCommand());
  assert.match(status, /No channel was opened/); assert.match(status, /not from the CLI answer or the balance/);
  assert.equal(state('session.json').status, 'uncertain', 'status stays read only');
  const again = await capture(() => c.plan());
  assert.ok(exists('plan.json'), again);
  assert.equal(state('session.json').status, 'not_opened');
  assert.deepEqual(state('session.json').proof.nonceNow, 0); assert.equal(state('session.json').proof.method, 'account-nonce');
  assert.equal(chain.stats.events, 0, 'not one block was scanned for events'); assert.equal(early.includes('does not prove'), false);
  assert.equal(cliCalls().length, 1);
});

test('after a failed run, a transaction still waiting in the pool keeps the payment blocked', async () => {
  reset();
  chain.setNonces(ADDR, [[0, 0]]); chain.setNextIndex(ADDR, 1);
  chain.jumpAfterReads(2, 1000);
  await startSession();
  process.env.FAKE_CHANNEL = ''; process.env.FAKE_MESSAGE = RPC_FAIL; queue('session-402');
  await capture(() => c.execute());
  chain.jump = null; chain.fin = 1100; chain.head = 1110;
  const out = await capture(() => c.plan());
  assert.match(out, /still waiting to be included/); assert.equal(exists('plan.json'), false); assert.equal(state('session.json').status, 'uncertain');
});

test('after a failed run, a channel that the wallet nonce shows is found without a block scan', async () => {
  reset();
  chain.setNonces(ADDR, [[0, 0], [992, 1]]);
  chain.jumpAfterReads(2, 1000);
  openedChannel({ state: { pendingAck: { ackDeadline: 1592 } } });
  await startSession();
  process.env.FAKE_CHANNEL = ''; process.env.FAKE_MESSAGE = RPC_FAIL; queue('session-402');
  const out = await capture(() => c.execute());
  assert.match(out, new RegExp('Channel ' + CH_ID)); assert.match(out, /Do not start another session/);
  assert.doesNotMatch(out, /Looking for channels opened by your wallet in blocks/);
  assert.equal(state('session.json').status, 'uncertain'); assert.equal(state('session.json').channel, CH_ID);
  const again = await capture(() => c.plan());
  assert.equal(exists('plan.json'), false); assert.match(again, /Do not start another session/);
});

test('when the nonce cannot be read, the slow scan is the fallback and it says so', async () => {
  reset();
  chain.jumpAfterReads(2, 5000);
  await startSession(); queue('session-nochannel');
  const out = await capture(() => c.execute());
  assert.match(out, /fast check could not be completed/); assert.match(out, /Falling back to reading blocks one by one/);
  assert.match(out, /Looking for channels opened by your wallet/); assert.equal(state('session.json').status, 'uncertain');
});

test('a session record saved before the nonce was recorded is still checked from the historical state', async () => {
  reset();
  chain.setNonces(ADDR, [[0, 0]]);
  chain.fin = 5000; chain.head = 5010;
  putState('session.json', { status: 'uncertain', startBlock: 4000, finishedBlock: 4080, channel: null, error: RPC_FAIL });
  const out = await capture(() => c.plan());
  assert.ok(exists('plan.json'), out); assert.equal(state('session.json').status, 'not_opened');
});

test('run with a chosen miner: only that miner is planned, every check stays, nobody replaces it', async () => {
  reset({ tm: [tmEntry(), tmEntry({ miner: ACCT.tmMiner2, endpoint: 'https://edge-19.f.tensormesh.app' })] });
  for (let i = 0; i < 5; i++) {
    fs.rmSync(path.join(D, 'plan.json'), { force: true });
    const out = await capture(() => c.plan(['qwen/qwen3-14b', '--miner', ACCT.tmMiner2, '--endpoint', 'https://edge-19.f.tensormesh.app']));
    const p = state('plan.json');
    assert.equal(p.miner, ACCT.tmMiner2); assert.equal(p.endpoint, 'https://edge-19.f.tensormesh.app');
    assert.match(out, /chosen by you/); assert.match(out, /Checking the miner you chose/); assert.match(out, /registered, active and calibrated/);
    assert.match(out, new RegExp('Next: bash scripts/agent.sh run qwen/qwen3-14b --miner ' + ACCT.tmMiner2));
  }
  reset({ tm: [tmEntry()] });
  chain.miners.get(ACCT.tmMiner).isActive = false;
  const out = await capture(() => c.plan(['--miner', ACCT.tmMiner]));
  assert.equal(exists('plan.json'), false); assert.match(out, /did not pass the checks/); assert.match(out, /not active on chain/); assert.match(out, /No other miner was used instead/);
  assert.equal(process.exitCode, 2);
  reset({ tm: [tmEntry()] });
  const unknown = await capture(() => c.plan(['--miner', ACCT.other]));
  assert.equal(exists('plan.json'), false); assert.match(unknown, /not in the lists/);
  await assert.rejects(c.plan(['--miner', 'nonsense']), /not a valid FLOP address/);
});

test('the TensorMesh miner that worked before can be chosen with its endpoint and model', async () => {
  reset();
  const out = await capture(() => c.plan(['qwen/qwen3-14b', '--miner', '5FCWtR2RoEmTdgbuapEoJd9bjwL6o5Sj1qSUN1c5T8twonuC', '--endpoint', 'https://edge-18.f.tensormesh.app']));
  const p = state('plan.json');
  assert.equal(p.model, 'qwen/qwen3-14b'); assert.equal(p.miner, ACCT.tmMiner); assert.equal(p.endpoint, 'https://edge-18.f.tensormesh.app'); assert.equal(p.modelHash, MODEL14);
  reset({ tm: [tmEntry({ minEscrowFlop: '2' })] });
  await capture(() => c.plan(['qwen/qwen3-14b', '--miner', ACCT.tmMiner]));
  assert.equal(exists('plan.json'), false, 'a miner that now asks for more than the balance allows is refused');
  assert.ok(out.includes('Miner:'));
});

test('execute still re-checks a chosen miner against fresh lists before spending', async () => {
  reset();
  await capture(() => c.plan(['--miner', ACCT.tmMiner]));
  assert.ok(exists('plan.json'));
  http = fakeHttp({ [URL_TM]: () => tmBody([]) });
  c.hooks.fetchJson = http;
  process.env.GUIDE_PROMPT = 'Say hello';
  await assert.rejects(c.execute(), /no longer listed as ready/); assert.equal(cliCalls().length, 0);
});

test('miners: the list says what the balance allows, names the miners and gives the next command', async () => {
  reset();
  const out = await capture(() => c.showMiners([]));
  assert.match(out, /Your balance: 1 FLOP \(finalized\)/);
  assert.match(out, /Starter session \(escrow 0\.9 FLOP\): available/); assert.match(out, /Regular session \(escrow 3\.5 FLOP or more\): not yet, needs at least 3\.55 FLOP/);
  assert.match(out, /qwen\/qwen3-14b: 1 ready, smallest escrow 0\.9 FLOP, 1 usable with your balance/);
  assert.match(out, new RegExp(ACCT.tmMiner + '  min 0\\.9 FLOP  OK: usable now, escrow 0\\.9 FLOP'));
  assert.match(out, new RegExp('choose it: bash scripts/agent.sh run qwen/qwen3-14b --miner ' + ACCT.tmMiner));
  assert.match(out, /qwen\/qwen3-8b +m2 .*no: needs at least 3\.55 FLOP, you have 1/);
  assert.match(out, /Next step:/); assert.match(out, /nothing is spent until you type YES/);
  assert.match(out, /^\[\d\d:\d\d:\d\d\] Reading the miner lists/m);
  assert.equal(cliCalls().length, 0);
});

test('miners: a low balance points to the claim, a rich one can use more, --all lists every miner', async () => {
  reset({ balance: '0.2' });
  assert.match(await capture(() => c.showMiners([])), /not yet, needs at least 0\.95 FLOP[\s\S]*Run: bash scripts\/agent\.sh claim/);
  const six = [ACCT.tmMiner, ACCT.tmMiner2, ACCT.tyMiner, ACCT.other, ACCT.agent, ACCT.faucet];
  reset({ balance: '5', tm: six.map((miner, i) => tmEntry({ miner, endpoint: `https://edge-${i}.f.tensormesh.app`, minEscrowFlop: String(1 + i / 10) })) });
  const some = await capture(() => c.showMiners([]));
  assert.match(some, /Regular session .*: available/); assert.match(some, /\.\.\. 1 more \(bash scripts\/agent\.sh miners --all\)/);
  assert.doesNotMatch(some, /edge-5 /);
  assert.match(await capture(() => c.showMiners(['--all'])), /edge-5 /);
});

test('miners: without a wallet or when the RPC fails the list still works and says why there is no balance', async () => {
  reset();
  c.hooks.connect = async () => { throw Error('Cannot reach the FLOP Testnet RPC right now.'); };
  const down = await capture(() => c.showMiners([]));
  assert.match(down, /The balance could not be read right now/); assert.match(down, /qwen\/qwen3-14b: 1 ready/); assert.doesNotMatch(down, /usable with your balance/);
  assert.match(down, /Run: bash scripts\/agent\.sh run {3}\(it picks a miner/);
  const w = path.join(D, 'wallet.json'), moved = w + '.moved';
  fs.renameSync(w, moved);
  try { assert.match(await capture(() => c.showMiners([])), /No wallet yet/); } finally { fs.renameSync(moved, w); }
});

test('verify: the explorer says where the settlement is, the RPC still has to confirm it', async () => {
  const block = 450001;
  const build = () => {
    reset(); chain.fin = 450100; chain.head = 450110;
    chain.setChannel(CH_ID, channelJson({ openedAt: 449000, state: { closed: null } }));
    chain.extrinsic(block, SETTLE_TX);
    for (const [s, m, d] of [ok, settled, assetsIssued('0.9'), ledgerIssued('0.9')]) chain.event(block, s, m, d, 0);
  };
  build();
  c.hooks.fetchJson = fakeHttp({ 'https://testnet.flopscan.io/api/transactions/': { hash: SETTLE_TX, blockNumber: block } });
  let r; await capture(async () => { r = await c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, from: 449000, to: 450500 }); });
  assert.equal(r.verified, true); assert.ok(chain.stats.getBlock <= 3, `${chain.stats.getBlock} block bodies`);
  build();
  c.hooks.fetchJson = fakeHttp({ 'https://testnet.flopscan.io/api/transactions/': { hash: SETTLE_TX, blockNumber: 449500 } });
  await capture(async () => { r = await c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, from: 449000, to: 450500 }); });
  assert.equal(r.verified, true, 'a wrong hint is ignored and the scan finds the block'); assert.ok(chain.stats.getBlock > 500);
  build();
  c.hooks.fetchJson = fakeHttp({ 'https://testnet.flopscan.io/api/transactions/': { hash: hex('b'), blockNumber: block } });
  await capture(async () => { r = await c.verifyTx({ tx: SETTLE_TX, wallet: ADDR, from: 449000, to: 450500 }); });
  assert.equal(r.verified, true); assert.ok(chain.stats.getBlock > 500, 'a hint for another hash is ignored');
});


// ---- when the fast check is not safe, the old verification runs ----

const failedRecord = (over = {}) => putState('session.json', { status: 'uncertain', startBlock: 900, finishedBlock: 905, finishedHead: 905, channel: null, error: RPC_FAIL, ...over });
const lateChannel = (n) => {
  chain.event(n, 'computeChannel', 'ForceOpenRequested', { channelId: CH_ID, agent: ADDR, miner: ACCT.tmMiner, escrow: human(flop('0.9')), ackDeadline: '1592' }, 1);
  chain.setChannel(CH_ID, channelJson({ openedAt: n, state: { pendingAck: { ackDeadline: 1592 } } }));
};

test('a nonce that went down (account reaped and created again) falls back to the slow scan and clears nothing', async () => {
  reset();
  chain.fin = 1100; chain.head = 1110;
  chain.setNonces(ADDR, [[0, 5], [950, 0]]);
  failedRecord();
  const out = await capture(() => c.plan());
  assert.match(out, /removed and created again/); assert.match(out, /Falling back to reading blocks one by one/);
  assert.match(out, /Looking for channels opened by your wallet/); assert.match(out, /does not prove/);
  assert.equal(exists('plan.json'), false); assert.equal(state('session.json').status, 'uncertain');
});

test('a reaped account falls back to the slow scan, and the slow scan still finds a channel the nonce could not show', async () => {
  reset();
  chain.fin = 1100; chain.head = 1110;
  chain.setNonces(ADDR, [[0, 0]]); chain.setLiveness(ADDR, [[0, true], [964, false], [990, true]]);
  lateChannel(950);
  failedRecord();
  const out = await capture(() => c.plan());
  assert.match(out, /disappeared during the run/); assert.match(out, /Falling back/); assert.match(out, new RegExp('Channel ' + CH_ID));
  assert.match(out, /Do not start another session/); assert.equal(exists('plan.json'), false); assert.equal(state('session.json').channel, CH_ID);
});

test('the slow scan reaches 80 blocks past the best block at the end of the run, which can be ahead of the finalized block', async () => {
  reset();
  chain.fin = 1100; chain.head = 1110;
  lateChannel(1000);
  failedRecord({ finishedBlock: 905, finishedHead: 960 });
  const found = await capture(() => c.plan());
  assert.match(found, new RegExp('Channel ' + CH_ID)); assert.equal(exists('plan.json'), false);
  failedRecord({ finishedBlock: 905, finishedHead: 905 });
  const missed = await capture(() => c.plan());
  assert.doesNotMatch(missed, new RegExp('Channel ' + CH_ID), 'a channel after the window of the run is not part of this run');
});

test('a record without the best block is not cleared early: it gets a lag allowance', async () => {
  reset();
  chain.fin = 1000; chain.head = 1010;
  chain.setNonces(ADDR, [[0, 0]]);
  failedRecord({ finishedHead: undefined });
  const out = await capture(() => c.plan());
  assert.match(out, /late one is still possible for about 385 more blocks/); assert.equal(exists('plan.json'), false);
  chain.fin = 1400; chain.head = 1410;
  assert.ok((await capture(() => c.plan())).length > 0); assert.ok(exists('plan.json'));
});

test('a long run that cannot be sampled safely goes to the slow scan', async () => {
  reset();
  chain.fin = 6000; chain.head = 6010;
  chain.setNonces(ADDR, [[0, 0]]);
  failedRecord({ startBlock: 900, finishedBlock: 5000, finishedHead: 5000 });
  const out = await capture(() => c.statusCommand());
  assert.match(out, /lasted too long to check safely/); assert.match(out, /Falling back/);
  assert.equal(state('session.json').status, 'uncertain');
});

test('an unreadable or pruned state is not treated as proof that nothing was signed', async () => {
  reset();
  chain.fin = 1100; chain.head = 1110;
  chain.setNonces(ADDR, [[0, 0]]);
  failedRecord();
  const original = c.hooks.connect;
  c.hooks.connect = async () => { const api = chain.api(); const at = api.at; api.at = async (h) => { const x = await at(h); const account = x.query.system.account; if (Number(String(h).slice(1)) === 900) x.query = { ...x.query, system: { ...x.query.system, account: async () => { throw Error('state discarded'); } } }; else x.query = { ...x.query, system: { ...x.query.system, account } }; return x; }; return api; };
  try {
    const out = await capture(() => c.plan());
    assert.match(out, /state discarded/); assert.match(out, /Falling back/); assert.equal(exists('plan.json'), false); assert.equal(state('session.json').status, 'uncertain');
  } finally { c.hooks.connect = original; }
});

// The commands under test set process.exitCode to report a stop; that must not become the exit code of the test run.
test.after(() => { process.exitCode = undefined; });


test('incident: status discovers missing CLI channel, locates block 530120, verifies voucher and saves a resumable receipt', async () => {
  reset();
  chain.fin = 531284; chain.head = 531300;
  chain.setNonces(ADDR, [[0, 0], [529635, 1]]);
  chain.setChannel(CH_ID, channelJson({ openedAt: 529758, state: { closed: null } }));
  chain.setChannelHistory(CH_ID, [
    [529635, channelJson({ openedAt: 529635, state: { pendingAck: { ackDeadline: 530230 } } })],
    [529758, channelJson({ openedAt: 529758, state: { open: null } })],
    [530120, channelJson({ openedAt: 529758, state: { closed: null } })],
  ]);
  chain.extrinsic(529635, hex('a'));
  chain.event(529635, 'computeChannel', 'ForceOpenRequested', { channelId: CH_ID, agent: ADDR, miner: ACCT.tmMiner, escrow: human(flop('0.9')), ackDeadline: '530230' });
  chain.event(529635, 'transactionPayment', 'TransactionFeePaid', { who: ADDR, actualFee: human(8630186627681066n) });
  chain.event(529635, 'system', 'ExtrinsicSuccess', {});
  chain.extrinsic(530120, SETTLE_TX);
  for (const [section, method, data] of [ok, settled, assetsIssued('0.9'), ledgerIssued('0.9'),
    ['computeChannel', 'ValidatorFeeAccrued', { channelId: CH_ID, amount: human(flop('0.126')) }],
    ['computeChannel', 'AuditFeeEarmarked', { channelId: CH_ID, amount: human(flop('0.009')) }],
    assetsIssued('0.765', ACCT.tmMiner, '0xc0c7530b3840cb2e29ac8714fda06d6c1f353bcc20e2dbb156693c772bb4ad14'),
    ledgerIssued('0.765', ACCT.tmMiner, '0xc0c7530b3840cb2e29ac8714fda06d6c1f353bcc20e2dbb156693c772bb4ad14')]) chain.event(530120, section, method, data);
  putState('session.json', { status: 'uncertain', startBlock: 529501, startNonce: 0, startAlive: true, finishedBlock: 530098, finishedHead: 530115, channel: null, plan: { miner: ACCT.tmMiner, modelHash: MODEL14, escrow: '0.9' } });
  process.env.GUIDE_STATUS_CHECKPOINT = '1';
  try {
    const out = await capture(() => c.statusCommand());
    assert.match(out, /Payment channel found in finalized block 529635/);
    assert.match(out, /Settlement block: 530120/);
    assert.match(out, /RESULT: VERIFIED\. 0\.9 Agent vouchers/);
    assert.match(out, /Miner voucher: 0\.765 \(both issuance events verified\)/);
    assert.match(out, /Inference reply: Not captured/);
    assert.equal(state('session.json').status, 'settled');
    assert.equal(state('last-session.json').settlementBlock, 530120);
    assert.equal(state('last-session.json').replyCaptured, false);
    assert.equal(cliCalls().length, 0);
    assert.ok(chain.stats.events < 10, 'must not scan hundreds of blocks');
  } finally { delete process.env.GUIDE_STATUS_CHECKPOINT; }
});

test('cancelling a live CLI keeps the session uncertain and does not start automatic recovery RPC', async () => {
  reset(); chain.setNonces(ADDR, [[0, 0]]);
  await startSession(); queue('hang');
  let before, timer;
  try {
    timer = setInterval(() => {
      if (cliCalls().length) { clearInterval(timer); before = chain.finReads; process.emit('SIGINT'); }
    }, 25);
    const out = await capture(() => c.execute());
    assert.match(out, /Session interrupted/);
    assert.doesNotMatch(out, /Checking the blockchain now/);
    assert.equal(state('session.json').status, 'uncertain');
    assert.equal(state('session.json').endUnknown, true);
    assert.equal(state('session.json').finishedHead, undefined);
    assert.equal(chain.finReads, before);
    assert.equal(process.exitCode, 130);
  } finally { clearInterval(timer); process.exitCode = undefined; }
});
