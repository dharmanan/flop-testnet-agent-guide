'use strict';
// Faucet claim flow: automatic retries, nonce protection, transfer proof, refusals and interruption.
const test = require('node:test');
const assert = require('node:assert');
const { tmpDir, flop, hex, ACCT } = require('./helpers.cjs');
process.env.GUIDE_DIR = tmpDir();
const { claimFlow, classifyClaim } = require('../scripts/chain.cjs');
const { GEN, UNIT } = require('./helpers.cjs');

const TX = hex('ab');
const okLimits = (over = {}) => ({ claimService: { genesisHash: GEN }, faucet: { status: 'open', signer: ACCT.faucet, agent: { grantFlop: 1, refillFlop: 10 } }, ...over });
const cliOk = (transfer = 'finalized') => ({ code: 0, stdout: JSON.stringify({ amount: 1, tx_hash: TX, transfer, finalized: transfer === 'finalized' }), stderr: '' });
const cliErr = (o) => ({ code: 1, stdout: '', stderr: JSON.stringify({ ok: false, nonce: '1', ...o }) });
const UNKNOWN = () => cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', reason: 'grant_pending', status: 503, retryable: true });
const FINAL = { found: true, block: 100, amount: UNIT, from: ACCT.faucet, finalized: true, finalizedBlock: 200 };
const INCLUDED = { found: true, block: 100, amount: UNIT, from: ACCT.faucet, finalized: false, finalizedBlock: 90 };
const NOTFOUND = { found: false, reason: 'not found' };

function harness({ cli = [], limits = okLimits(), balance, state, start = 1_800_000_000_000, prove, allowNew = false } = {}) {
  const h = { t: start, sleeps: [], cliCalls: [], proveCalls: [], logs: [], writes: [], state: state ? JSON.parse(JSON.stringify(state)) : null, ac: new AbortController() };
  const bal = balance || (() => ({ finalized: 5n * UNIT, latest: 5n * UNIT, block: 500 }));
  const proveFn = prove || ((hh, o) => (o.txHash ? FINAL : NOTFOUND));
  h.deps = {
    signal: h.ac.signal, allowNew,
    log: (m) => h.logs.push(m),
    now: () => h.t,
    sleep: async (ms, sig) => { h.sleeps.push(ms); if (sig && sig.aborted) return; h.t += ms; if (h.onSleep) h.onSleep(h); },
    readState: () => (h.state ? JSON.parse(JSON.stringify(h.state)) : null),
    writeState: (v) => { h.state = JSON.parse(JSON.stringify(v)); h.writes.push(h.state); },
    fetchLimits: async () => { if (limits instanceof Error) throw limits; return limits; },
    getBalance: async () => { const b = bal(h); if (b instanceof Error) throw b; return b; },
    proveTransfer: async (o) => { h.proveCalls.push(o); const r = typeof proveFn === 'function' ? proveFn(h, o) : proveFn; if (r instanceof Error) throw r; return r && !r.found && r.complete === undefined ? { ...r, complete: true } : r; },
    runCli: async (args) => {
      h.cliCalls.push({ args, t: h.t });
      if (h.abortAtCall === h.cliCalls.length) { h.ac.abort(); return { code: null, stdout: '', stderr: '', interrupted: true }; }
      const next = cli.shift();
      if (!next) throw Error('unexpected CLI call');
      const result = typeof next === 'function' ? next(h) : next;
      if (result && result.stderr) { try { const e = JSON.parse(result.stderr); if (e.nonce === '1') return { ...result, stderr: JSON.stringify({ ...e, nonce: h.state.nonce }) }; } catch {} }
      return result;
    },
  };
  return h;
}
const nonces = (h) => [...new Set(h.cliCalls.map((c) => c.args[c.args.indexOf('--nonce') + 1]))];
const gaps = (h) => h.cliCalls.slice(1).map((c, i) => c.t - h.cliCalls[i].t);
const rose = (hh) => (hh.cliCalls.length ? { finalized: 5n * UNIT, latest: 6n * UNIT, block: 510 } : { finalized: 5n * UNIT, latest: 5n * UNIT, block: 500 });

test('success: the CLI answer plus a finalized transfer record ends the claim', async () => {
  const h = harness({ cli: [cliOk()] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(r.exitCode, 0);
  assert.equal(h.cliCalls.length, 1); assert.equal(h.state.status, 'done'); assert.equal(h.state.txHash, TX); assert.equal(h.state.txBlock, 100);
  assert.equal(h.proveCalls[0].txHash, TX); assert.equal(h.proveCalls[0].from, ACCT.faucet);
});

test('the live scenario: unclear twice, accepted on the third attempt, same nonce, 120 s apart', async () => {
  const h = harness({ cli: [UNKNOWN(), UNKNOWN(), cliOk()] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(h.cliCalls.length, 3);
  assert.equal(nonces(h).length, 1);
  assert.ok(gaps(h).every((g) => g >= 120000), JSON.stringify(gaps(h)));
});

test('five unclear answers: stops, keeps the nonce, creates no new one, and a rerun reuses it', async () => {
  const h = harness({ cli: Array.from({ length: 6 }, UNKNOWN) });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'exhausted'); assert.equal(h.cliCalls.length, 5); assert.equal(nonces(h).length, 1);
  assert.equal(gaps(h).length, 4); assert.ok(gaps(h).every((g) => g >= 120000));
  assert.equal(h.state.status, 'pending'); assert.equal(h.state.nonce, nonces(h)[0]);
  assert.ok(h.state.notBefore >= h.t + 1800000, 'at least 30 minutes after the fifth attempt');
  const h2 = harness({ cli: [cliOk()], state: h.state, start: h.state.notBefore });
  const r2 = await claimFlow(h2.deps);
  assert.equal(r2.outcome, 'finalized'); assert.equal(nonces(h2)[0], h.state.nonce);
  assert.equal(h2.cliCalls.length, 1, 'a later run sends one attempt');
});

test('a server retry_after longer than 120 s is obeyed', async () => {
  const h = harness({ cli: [cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 503, retry_after_seconds: 400 }), cliOk()] });
  await claimFlow(h.deps);
  assert.ok(gaps(h)[0] >= 400000);
});

test('a wait beyond 15 minutes is saved and not slept through', async () => {
  const h = harness({ cli: [cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 503, retry_after_seconds: 3600 })] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'waiting'); assert.equal(h.sleeps.length, 0); assert.equal(h.state.status, 'pending');
  assert.ok(h.state.notBefore >= h.t + 3599000);
  assert.ok(h.logs.some((l) => /UTC/.test(l)), 'times are shown in UTC');
});

test('grant appears while waiting and its transfer record is found: no second request', async () => {
  let funded = false;
  const h = harness({ cli: [UNKNOWN(), () => { throw Error('must not be called'); }], prove: () => (funded ? FINAL : NOTFOUND), balance: () => (funded ? { finalized: 6n * UNIT, latest: 6n * UNIT, block: 600 } : { finalized: 5n * UNIT, latest: 5n * UNIT, block: 500 }) });
  h.onSleep = () => { funded = true; };
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(h.cliCalls.length, 1);
  assert.equal(h.proveCalls[0].fromBlock, 500, 'the search starts at the block where the claim began');
});

test('a higher balance without any transfer record is not accepted as proof', async () => {
  const h = harness({ cli: [UNKNOWN(), cliOk()], balance: () => ({ finalized: 9n * UNIT, latest: 9n * UNIT, block: 500 }), prove: (hh, o) => (o.txHash ? FINAL : NOTFOUND) });
  h.state = { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 1, notBefore: 0 };
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized');
  assert.equal(h.cliCalls.length, 2, 'the same claim was checked with the faucet instead of trusting the balance');
  assert.equal(nonces(h)[0], '1796079799549');
  assert.ok(h.logs.some((l) => /not accepted as proof/.test(l)));
});

test('an old balance is not mistaken for the grant', async () => {
  const h = harness({ cli: Array.from({ length: 5 }, UNKNOWN), balance: () => ({ finalized: 100n * UNIT, latest: 100n * UNIT, block: 500 }) });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'exhausted'); assert.equal(h.cliCalls.length, 5); assert.equal(h.state.status, 'pending');
  assert.equal(h.proveCalls.length, 4, 'the chain is searched before each of the four retries, and a balance alone never counts');
});

test('included is reported first and finalized later, as two different results', async () => {
  let polls = 0;
  const h = harness({ cli: [cliOk('included')], prove: () => (++polls < 3 ? INCLUDED : FINAL) });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized');
  assert.ok(h.logs.some((l) => /not final yet/.test(l)));
  assert.ok(h.logs.some((l) => /FINALIZED/.test(l)));
});

test('included that never finalizes: bounded wait, state included, a rerun sends no request', async () => {
  const h = harness({ cli: [cliOk('included')], prove: INCLUDED, balance: rose });
  const t0 = h.t;
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'included'); assert.equal(r.exitCode, 0);
  assert.ok(h.t - t0 <= 190000); assert.equal(h.state.status, 'included'); assert.equal(h.state.txBlock, 100);
  const h2 = harness({ cli: [], state: h.state, prove: FINAL, balance: () => ({ finalized: 6n * UNIT, latest: 6n * UNIT, block: 700 }), start: h.t + 400000 });
  const r2 = await claimFlow(h2.deps);
  assert.equal(r2.outcome, 'finalized'); assert.equal(h2.cliCalls.length, 0); assert.equal(h2.state.nonce, h.state.nonce);
});

test('the CLI says finalized but the chain shows no transfer: not confirmed, never "done"', async () => {
  const h = harness({ cli: [cliOk('finalized')], prove: NOTFOUND });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'included'); assert.equal(h.state.status, 'included');
  assert.ok(h.logs.some((l) => /NOT CONFIRMED/.test(l)));
});

test('the chain cannot be read for the proof: not confirmed, no crash', async () => {
  const h = harness({ cli: [cliOk('finalized')], prove: Error('rpc down') });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'included'); assert.equal(h.state.status, 'included');
});

for (const [name, err] of [
  ['agent_daily_cap', { code: 'RATE_LIMITED', reason: 'agent_daily_cap', status: 429, retry_after_seconds: 7200 }],
  ['daily_cap', { code: 'RATE_LIMITED', reason: 'daily_cap', status: 429 }],
  ['ip_cooldown', { code: 'RATE_LIMITED', reason: 'ip_cooldown', status: 429, retry_after_seconds: 1800 }],
  ['wallet cooldown', { code: 'RATE_LIMITED', reason: 'agent_cooldown', status: 429, retry_after_seconds: 600 }],
  ['unknown 429 reason', { code: 'RATE_LIMITED', reason: 'something_new', status: 429 }],
  ['FAUCET_NOT_OPEN', { code: 'FAUCET_NOT_OPEN', retryable: true, nonce: undefined }],
  ['signing_held', { code: 'FAUCET_REFUSED', reason: 'signing_held', status: 503 }],
  ['plain 4xx refusal', { code: 'FAUCET_REFUSED', reason: 'bad_signature', status: 400 }],
  ['FAUCET_UNAVAILABLE without a nonce', { code: 'FAUCET_UNAVAILABLE', retryable: true, nonce: undefined }],
]) {
  test(`definite refusal stops without retry and keeps the nonce: ${name}`, async () => {
    const h = harness({ cli: [cliErr(err), cliOk()] });
    const r = await claimFlow(h.deps);
    assert.equal(r.outcome, 'stopped'); assert.equal(r.exitCode, 1);
    assert.equal(h.cliCalls.length, 1); assert.equal(h.sleeps.length, 0);
    assert.equal(h.state.status, 'pending'); assert.ok(h.state.nonce); assert.ok(h.state.notBefore > h.t);
  });
}

for (const [name, err, expected, other] of [
  ['ip_cooldown', { code: 'RATE_LIMITED', reason: 'ip_cooldown', status: 429, retry_after_seconds: 1800 }, /IP address cooldown[\s\S]*GitHub Codespaces/, /wallet cooldown|daily distribution/],
  ['unverified cooldown code', { code: 'RATE_LIMITED', reason: 'agent_cooldown', status: 429 }, /does not know that restriction/, /IP address cooldown|daily distribution/],
  ['agent_daily_cap', { code: 'RATE_LIMITED', reason: 'agent_daily_cap', status: 429 }, /per wallet limit/, /IP address cooldown|daily distribution/],
  ['daily_cap', { code: 'RATE_LIMITED', reason: 'daily_cap', status: 429 }, /daily distribution limit/, /IP address cooldown|wallet cooldown/],
]) {
  test(`the reason for the wait is named separately: ${name}`, async () => {
    const h = harness({ cli: [cliErr(err)] });
    await claimFlow(h.deps);
    const out = h.logs.join('\n');
    assert.match(out, expected); assert.doesNotMatch(out, other);
    assert.match(out, /Nothing was paid/); assert.match(out, / UTC/);
    assert.ok(h.state.nonce); assert.equal(h.state.status, 'pending');
  });
}

test('a wait the faucet did not state is shown as this guide\'s own minimum, and a stated one as the faucet\'s', async () => {
  const none = harness({ cli: [cliErr({ code: 'RATE_LIMITED', reason: 'ip_cooldown', status: 429 })] });
  await claimFlow(none.deps);
  assert.match(none.logs.join('\n'), /did not say how long[\s\S]*not a time promised by the faucet/);
  const given = harness({ cli: [cliErr({ code: 'RATE_LIMITED', reason: 'ip_cooldown', status: 429, retry_after_seconds: 1800 })] });
  await claimFlow(given.deps);
  assert.match(given.logs.join('\n'), /asks you to wait 30 minutes/);
});

test('an unknown 429 reason says so and does not guess a cause', async () => {
  const h = harness({ cli: [cliErr({ code: 'RATE_LIMITED', reason: 'something_new', status: 429 })] });
  await claimFlow(h.deps);
  assert.match(h.logs.join('\n'), /does not know that restriction/);
});

for (const reason of ['transfer_failed', 'transfer_preparation_failed']) {
  test(`faucet says nothing was paid (${reason}): record kept as refused, no automatic new nonce`, async () => {
    const h = harness({ cli: [cliErr({ code: 'FAUCET_REFUSED', reason, status: 500 }), cliOk()] });
    const r = await claimFlow(h.deps);
    assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 1);
    assert.equal(h.state.status, 'refused'); assert.ok(h.state.nonce);
    const old = h.state.nonce;
    const h2 = harness({ cli: [cliOk()], state: h.state, start: h.t + 500000 });
    const r2 = await claimFlow(h2.deps);
    assert.equal(r2.outcome, 'stopped'); assert.equal(h2.cliCalls.length, 0);
    assert.ok(h2.logs.some((l) => /claim new/.test(l)));
    assert.equal(h2.state.nonce, old);
  });
}

test('claim new after a refusal: an early run sends nothing, a later one makes a new nonce and archives the old one', async () => {
  const h = harness({ cli: [cliErr({ code: 'FAUCET_REFUSED', reason: 'transfer_failed', status: 500 })] });
  await claimFlow(h.deps);
  const old = h.state.nonce;
  const early = harness({ cli: [cliOk()], state: h.state, start: h.t + 5000, allowNew: true });
  const re = await claimFlow(early.deps);
  assert.equal(re.outcome, 'waiting'); assert.equal(early.cliCalls.length, 0); assert.equal(early.sleeps.length, 0);
  assert.equal(early.state.nonce, old);
  const h2 = harness({ cli: [cliOk()], state: h.state, start: h.state.notBefore + 1000, allowNew: true });
  const r2 = await claimFlow(h2.deps);
  assert.equal(r2.outcome, 'finalized');
  assert.ok(BigInt(nonces(h2)[0]) > BigInt(old));
  assert.ok(h2.state.history.some((x) => x.nonce === old));
});

test('claim new is ignored while a claim is unfinished: the nonce never changes', async () => {
  const st = { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 2, notBefore: 0 };
  const h = harness({ cli: [cliOk()], state: st, allowNew: true });
  await claimFlow(h.deps);
  assert.equal(nonces(h)[0], '1796079799549');
  assert.ok(h.logs.some((l) => /ignored/.test(l)));
});

test('definite busy refusals retry with higher nonces until success', async () => {
  const busy = (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce });
  const h = harness({ cli: [busy, busy, cliOk()] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized');
  assert.equal(h.cliCalls.length, 3);
  assert.equal(nonces(h).length, 3);
  assert.ok(gaps(h).every(g => g >= 120000));
});

for (const [name, res] of [
  ['timeout', { code: null, stdout: '', stderr: '', timedOut: true }],
  ['unreadable output', { code: 1, stdout: '', stderr: 'boom' }],
  ['limits unreadable, nothing sent', cliErr({ code: 'FAUCET_UNAVAILABLE', retryable: true, nonce: '123' })],
  ['HTTP 408', cliErr({ code: 'FAUCET_REFUSED', status: 408 })],
  ['HTTP 502', cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 502 })],
  ['success without a transaction hash', { code: 0, stdout: '{"amount":1}', stderr: '' }],
]) {
  test(`uncertain results are retried: ${name}`, async () => {
    const h = harness({ cli: [res, cliOk()] });
    const r = await claimFlow(h.deps);
    assert.equal(r.outcome, 'finalized'); assert.equal(h.cliCalls.length, 2); assert.ok(gaps(h)[0] >= 120000);
  });
}

test('start conditions: different network, unreachable faucet, closed faucet, unreadable balance all stop before any request or record', async () => {
  for (const o of [
    { limits: okLimits({ claimService: { genesisHash: hex('1') } }) },
    { limits: new Error('down') },
    { limits: okLimits({ faucet: { status: 'daily_cap_reached', signer: ACCT.faucet, agent: {} } }) },
    { balance: () => new Error('rpc') },
  ]) {
    const h = harness({ ...o, cli: [cliOk()] });
    const r = await claimFlow(h.deps);
    assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('a closed faucet does not block rechecking an existing claim with its own nonce', async () => {
  const st = { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 1, notBefore: 0 };
  const h = harness({ limits: okLimits({ faucet: { status: 'daily_cap_reached', signer: ACCT.faucet, agent: {} } }), cli: [cliOk()], state: st });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(nonces(h)[0], '1796079799549');
});

test('a balance read failure during retries does not break the loop', async () => {
  let n = 0;
  const h = harness({ cli: [UNKNOWN(), cliOk()], balance: () => (++n === 1 ? { finalized: 5n * UNIT, latest: 5n * UNIT, block: 500 } : new Error('rpc')) });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(h.cliCalls.length, 2);
});

test('the claim record is on disk before the first request is sent', async () => {
  const h = harness({ cli: [(hh) => { assert.ok(hh.state && hh.state.nonce && hh.state.status === 'pending' && hh.state.baseline && hh.state.baselineBlock === 500); return cliOk(); }] });
  await claimFlow(h.deps);
});

test('Ctrl+C while waiting between attempts: safe stop, nonce kept, no further request', async () => {
  const h = harness({ cli: [UNKNOWN(), () => { throw Error('must not be called'); }] });
  h.onSleep = (hh) => hh.ac.abort();
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'interrupted'); assert.equal(r.exitCode, 130);
  assert.equal(h.cliCalls.length, 1); assert.equal(h.state.status, 'pending'); assert.equal(h.state.nonce, nonces(h)[0]);
});

test('Ctrl+C during a request: outcome unknown, nonce kept as pending', async () => {
  const h = harness();
  h.abortAtCall = 1;
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'interrupted'); assert.equal(h.state.status, 'pending'); assert.ok(h.state.nonce); assert.ok(h.state.notBefore > h.t);
});

test('Ctrl+C while waiting for finality keeps the claim record as included', async () => {
  const h = harness({ cli: [cliOk('included')], prove: INCLUDED });
  h.onSleep = (hh) => hh.ac.abort();
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'interrupted'); assert.equal(h.state.status, 'included'); assert.ok(h.state.nonce);
});

test('a stored wait is never slept through at the start of a run: the run stops and shows the remaining time', async () => {
  const base = { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 1 };
  const t = 1_800_000_000_000;
  for (const ms of [600000, 3600000]) {
    const h = harness({ cli: [cliOk()], state: { ...base, notBefore: t + ms }, start: t });
    const r = await claimFlow(h.deps);
    assert.equal(r.outcome, 'waiting'); assert.equal(h.cliCalls.length, 0); assert.equal(h.sleeps.length, 0);
    assert.ok(h.logs.some((l) => /Nothing was sent/.test(l)));
  }
});

test('a legacy claim without a trustworthy starting block cannot trigger a new request', async () => {
  const st = { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), attempts: 3, notBefore: 0 };
  const h = harness({ state: st, cli: [cliOk()] });
  assert.equal((await claimFlow(h.deps)).outcome, 'stopped');
  assert.equal(h.cliCalls.length, 0);
});

test('the password never appears in CLI arguments, saved state or logs', async () => {
  process.env.FLOP_PW = 'hunter2-test-password';
  const h = harness({ cli: [UNKNOWN(), cliOk()] });
  await claimFlow(h.deps);
  for (const c of h.cliCalls) { assert.ok(!c.args.join(' ').includes('hunter2')); assert.deepEqual(c.args.slice(0, 2), ['faucet', 'request']); }
  assert.ok(!JSON.stringify(h.writes).includes('hunter2')); assert.ok(!h.logs.join('\n').includes('hunter2'));
  delete process.env.FLOP_PW;
});

test('a finished claim does not block the next refill claim and is archived, not deleted', async () => {
  const h = harness({ cli: [cliOk()], state: { status: 'done', nonce: '1796073713713', txHash: TX, notBefore: 0 } });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.notEqual(nonces(h)[0], '1796073713713');
  assert.ok(h.state.history.some((x) => x.nonce === '1796073713713' && x.txHash === TX));
});

test('a nonce record is never lost: every non success path keeps the nonce', async () => {
  const scenarios = [
    Array.from({ length: 5 }, UNKNOWN), [cliErr({ code: 'RATE_LIMITED', reason: 'daily_cap', status: 429 })],
    [cliErr({ code: 'FAUCET_REFUSED', reason: 'transfer_failed', status: 500 })], [cliOk('included')],
  ];
  for (const cli of scenarios) {
    const h = harness({ cli: cli.slice(), prove: NOTFOUND, state: { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 0, notBefore: 0 } });
    await claimFlow(h.deps);
    assert.equal(h.state.nonce, '1796079799549');
  }
});

test('classifyClaim: success, malformed success, interrupted, refusal kinds', () => {
  assert.equal(classifyClaim(cliOk()).kind, 'success');
  assert.equal(classifyClaim({ code: 0, stdout: '{"amount":1}', stderr: '' }).kind, 'retry');
  assert.equal(classifyClaim({ code: null, interrupted: true, stdout: '', stderr: '' }).kind, 'interrupted');
  assert.equal(classifyClaim(cliErr({ reason: 'faucet_busy' })).kind, 'retry');
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_REFUSED', reason: 'transfer_failed' })).keep, 'refuse');
});

test('no wording promises protection against double payment', () => {
  const fs = require('fs');
  for (const f of ['../scripts/chain.cjs', '../README.md', '../README.tr.md']) {
    const text = fs.readFileSync(require('path').join(__dirname, f), 'utf8');
    assert.ok(!/cannot be paid twice|iki kez ödeme almazsınız/i.test(text), f);
  }
});

// Retry schedule. Every wait here runs on the fake clock and the mock sleep of the harness: no test waits in real time,
// and no test talks to the faucet. The 30 minute cooldown is a choice of this guide, not a rule of FLOP.

const MIN = 60000;
const T0 = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const pending = (over = {}) => ({ status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 5, notBefore: 0, ...over });
const rate = (reason, extra = {}) => cliErr({ code: 'RATE_LIMITED', reason, status: 429, ...extra });
const precheck = (o) => { const h = harness(o); h.deps.precheck = true; h.deps.runCli = async () => { throw Error('the early check must not send a request'); }; return h; };
async function firstRound() {
  const h = harness({ cli: Array.from({ length: 6 }, UNKNOWN), start: T0 });
  h.result = await claimFlow(h.deps);
  return h;
}

test('a new claim: five attempts at most, 120 seconds apart, then a 30 minute cooldown', async () => {
  const h = await firstRound();
  assert.equal(h.result.outcome, 'exhausted'); assert.equal(h.cliCalls.length, 5); assert.equal(nonces(h).length, 1);
  assert.deepEqual(h.sleeps, [120000, 120000, 120000, 120000]);
  assert.equal(h.state.attempts, 5); assert.equal(h.state.burstDone, true);
  assert.equal(h.state.waitKind, 'uncertain'); assert.equal(h.state.waitSource, 'guide');
  assert.equal(h.state.notBefore, h.t + 30 * MIN);
  const out = h.logs.join('\n');
  assert.match(out, /precaution set by this guide, not a rule enforced by FLOP/);
  assert.doesNotMatch(out, /IP address|cooldown of the faucet|caus/i, 'no cause is claimed for a later rate limit');
});

test('an early run sends nothing, names the reason and shows the remaining time in UTC', async () => {
  const h = await firstRound();
  const h2 = harness({ state: h.state, start: h.t + 10 * MIN, cli: [cliOk()] });
  const r = await claimFlow(h2.deps);
  assert.equal(r.outcome, 'waiting'); assert.equal(h2.cliCalls.length, 0); assert.equal(h2.sleeps.length, 0); assert.equal(h2.writes.length, 0);
  const out = h2.logs.join('\n');
  assert.match(out, /Nothing was sent/); assert.match(out, /in 20 minutes 0 seconds/); assert.match(out, / UTC/);
  assert.match(out, /last faucet answer was unclear/); assert.match(out, /not a rule enforced by FLOP/);
  assert.match(out, new RegExp('nonce ' + h.state.nonce));
});

test('after the cooldown every run sends exactly one attempt and never a new nonce', async () => {
  const h = await firstRound();
  let state = h.state;
  const nonce = state.nonce;
  for (let run = 0; run < 4; run++) {
    const x = harness({ state, start: state.notBefore, cli: [UNKNOWN(), UNKNOWN()] });
    const r = await claimFlow(x.deps);
    assert.equal(r.outcome, 'exhausted'); assert.equal(x.cliCalls.length, 1); assert.equal(x.sleeps.length, 0);
    assert.equal(x.state.nonce, nonce); assert.equal(x.state.notBefore, x.t + 30 * MIN);
    assert.ok(x.logs.some((l) => /One attempt \(attempt \d+ for this claim\)/.test(l)));
    state = x.state;
  }
  assert.equal(state.attempts, 9); assert.deepEqual(state.history || [], []);
});

test('the first round of five is never run again for the same claim, however often the command is started', async () => {
  const h = await firstRound();
  let state = h.state, t = h.t, total = h.cliCalls.length;
  for (const gap of [1, 5, 29, 30, 31, 45, 600, 1440]) {
    t += gap * MIN;
    const x = harness({ state, start: t, cli: Array.from({ length: 6 }, UNKNOWN) });
    await claimFlow(x.deps);
    assert.ok(x.cliCalls.length <= 1, `at most one attempt per run, got ${x.cliCalls.length} after ${gap} minutes`);
    total += x.cliCalls.length; state = x.state; t = x.t;
  }
  assert.ok(total < 5 + 8 + 1);
});

test('a longer wait from the faucet is obeyed, a shorter one never goes below the 30 minute cooldown', async () => {
  const base = await firstRound();
  const long = harness({ state: base.state, start: base.state.notBefore, cli: [cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 503, retry_after_seconds: 7200 })] });
  await claimFlow(long.deps);
  assert.equal(long.state.notBefore, long.t + 7200000); assert.equal(long.state.waitSource, 'server');
  const early = harness({ state: long.state, start: long.t + 31 * MIN, cli: [cliOk()] });
  const r = await claimFlow(early.deps);
  assert.equal(r.outcome, 'waiting'); assert.equal(early.cliCalls.length, 0);
  assert.match(early.logs.join('\n'), /The faucet itself asked for this wait/);
  const short = harness({ state: base.state, start: base.state.notBefore, cli: [cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 503, retry_after_seconds: 600 })] });
  await claimFlow(short.deps);
  assert.equal(short.state.notBefore, short.t + 30 * MIN); assert.equal(short.state.waitSource, 'guide');
});

test('a long wait from the faucet during the first round ends the round, later runs send one attempt', async () => {
  const h = harness({ cli: [UNKNOWN(), cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', status: 503, retry_after_seconds: 3600 })], start: T0 });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'waiting'); assert.equal(h.cliCalls.length, 2); assert.equal(h.state.burstDone, true);
  const h2 = harness({ state: h.state, start: h.state.notBefore, cli: Array.from({ length: 5 }, UNKNOWN) });
  await claimFlow(h2.deps);
  assert.equal(h2.cliCalls.length, 1);
});

test('HTTP 429 stops the automatic attempts at once and uses the cooldown when the faucet gives no time', async () => {
  const h = harness({ cli: [UNKNOWN(), rate('ip_cooldown'), cliOk()], start: T0 });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 2); assert.equal(h.state.burstDone, true);
  assert.equal(h.state.notBefore, h.t + 30 * MIN); assert.equal(h.state.waitKind, 'limit'); assert.equal(h.state.limit, 'ip_cooldown');
  const early = harness({ state: h.state, start: h.t + 5 * MIN, cli: [cliOk()] });
  await claimFlow(early.deps);
  const out = early.logs.join('\n');
  assert.equal(early.cliCalls.length, 0);
  assert.match(out, /IP address cooldown/); assert.match(out, /not a time promised by the faucet/);
  const timed = harness({ cli: [rate('ip_cooldown', { retry_after_seconds: 600 })], start: T0 });
  await claimFlow(timed.deps);
  assert.equal(timed.state.notBefore, timed.t + 10 * MIN); assert.equal(timed.state.waitSource, 'server');
});

test('HTTP 429 is never retried, whatever reason it carries, and 503 stays a separate case', async () => {
  for (const reason of ['faucet_busy', 'grant_pending', 'something_new', 'ip_cooldown', 'agent_cooldown', 'agent_daily_cap', 'daily_cap']) {
    const c = classifyClaim(rate(reason));
    assert.equal(c.kind, 'stop', reason); assert.equal(c.rate, true, reason);
  }
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503 })).kind, 'stop');
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', reason: 'grant_pending', status: 503 })).kind, 'retry');
});

test('each restriction keeps its own reason in the early message', async () => {
  for (const [reason, expected] of [['ip_cooldown', /IP address cooldown/], ['agent_cooldown', /does not know that restriction/], ['agent_daily_cap', /per wallet limit/], ['daily_cap', /daily distribution limit/], ['something_new', /does not know that restriction/]]) {
    const h = harness({ cli: [rate(reason)], start: T0 });
    await claimFlow(h.deps);
    const early = harness({ state: h.state, start: h.t + MIN, cli: [cliOk()] });
    const r = await claimFlow(early.deps);
    assert.equal(r.outcome, 'waiting'); assert.equal(early.cliCalls.length, 0);
    assert.match(early.logs.join('\n'), expected, reason);
  }
});

test('the early check: no request, no state written, and it names what the run would do', async () => {
  const h = await firstRound();
  const waiting = precheck({ state: h.state, start: h.t + MIN });
  const rw = await claimFlow(waiting.deps);
  assert.equal(rw.outcome, 'waiting'); assert.equal(waiting.cliCalls.length, 0); assert.equal(waiting.writes.length, 0);
  assert.match(waiting.logs.join('\n'), /Earliest next attempt/);
  const single = precheck({ state: h.state, start: h.state.notBefore });
  const rs = await claimFlow(single.deps);
  assert.equal(rs.outcome, 'ready'); assert.equal(single.writes.length, 0); assert.match(single.logs.join('\n'), /one faucet attempt/);
  const fresh = precheck({ start: T0 });
  const rf = await claimFlow(fresh.deps);
  assert.equal(rf.outcome, 'ready'); assert.equal(fresh.writes.length, 0); assert.equal(fresh.state && fresh.state.nonce, undefined);
  assert.match(fresh.logs.join('\n'), /up to 5 faucet attempts[\s\S]*30 minutes apart/);
  const refused = precheck({ state: { status: 'refused', nonce: '1', notBefore: 0 } });
  assert.equal((await claimFlow(refused.deps)).outcome, 'stopped');
});

test('the early check finds funds that arrived during the wait and ends the claim without a request', async () => {
  const h = await firstRound();
  const x = precheck({ state: h.state, start: h.t + 5 * MIN, prove: FINAL, balance: () => ({ finalized: 6n * UNIT, latest: 6n * UNIT, block: 9000 }) });
  const r = await claimFlow(x.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(x.cliCalls.length, 0); assert.equal(x.state.status, 'done'); assert.equal(x.state.nonce, h.state.nonce);
});

test('the chain is searched for the funding before every retry, and a transfer found stops the retries', async () => {
  const h = harness({ cli: Array.from({ length: 6 }, UNKNOWN) });
  await claimFlow(h.deps);
  assert.equal(h.proveCalls.length, 4);
  const found = harness({ cli: [UNKNOWN(), UNKNOWN(), cliOk()], prove: (hh) => (hh.cliCalls.length >= 2 ? FINAL : NOTFOUND) });
  const r = await claimFlow(found.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(found.cliCalls.length, 2);
  const single = harness({ state: pending({ burstDone: true, waitKind: 'uncertain', notBefore: T0 }), start: T0 + 1, cli: [cliOk()], prove: FINAL });
  const rs = await claimFlow(single.deps);
  assert.equal(rs.outcome, 'finalized'); assert.equal(single.cliCalls.length, 0);
});

test('finalized scan checkpoints are persisted and passed back on restart', async () => {
  const prove = (hh, o) => { o.onCheckpoint({ block: (o.checkpoint?.block || 499) + 100, hash: 'finalized-hash' }); return { found: false, complete: true }; };
  const h = harness({ cli: [UNKNOWN(), UNKNOWN(), UNKNOWN(), UNKNOWN(), UNKNOWN()], prove });
  await claimFlow(h.deps);
  assert.equal(h.state.proofCheckpoint.block, 899);
  const after = harness({ state: h.state, start: h.state.notBefore, cli: [UNKNOWN()], prove });
  await claimFlow(after.deps);
  assert.equal(after.proveCalls[0].checkpoint.block, 899);
});

test('a record from the first version with five attempts waits 30 minutes from its last attempt, and the wait does not grow', async () => {
  const legacy = pending({ notBefore: T0 + 2 * MIN, updatedAt: iso(T0), startedAt: iso(T0 - 600000) });
  const a = harness({ state: legacy, start: T0 + 10 * MIN, cli: [cliOk()] });
  const ra = await claimFlow(a.deps);
  assert.equal(ra.outcome, 'waiting'); assert.equal(a.cliCalls.length, 0);
  assert.match(a.logs.join('\n'), /in 20 minutes 0 seconds/);
  assert.equal(a.state.lastAttemptAt, iso(T0), 'the old update time is kept as the last attempt time');
  const b = harness({ state: a.state, start: T0 + 20 * MIN, cli: [cliOk()] });
  await claimFlow(b.deps);
  assert.match(b.logs.join('\n'), /in 10 minutes 0 seconds/);
  const c = harness({ state: b.state, start: T0 + 30 * MIN + 1000, cli: [UNKNOWN(), UNKNOWN()] });
  const rc = await claimFlow(c.deps);
  assert.equal(c.cliCalls.length, 1); assert.equal(rc.outcome, 'exhausted'); assert.equal(c.state.nonce, legacy.nonce);
});

test('older records: unfinished first round continues with the attempts left, others keep working', async () => {
  const two = harness({ state: pending({ attempts: 2 }), start: T0, cli: Array.from({ length: 6 }, UNKNOWN) });
  const r = await claimFlow(two.deps);
  assert.equal(r.outcome, 'exhausted'); assert.equal(two.cliCalls.length, 3); assert.equal(two.state.attempts, 5);
  assert.ok(two.logs.some((l) => /Attempt 5 of 5/.test(l)));
  const noTime = harness({ state: pending({ notBefore: T0 - 1000 }), start: T0, cli: [UNKNOWN(), UNKNOWN()] });
  await claimFlow(noTime.deps);
  assert.equal(noTime.cliCalls.length, 1, 'no update time and no wait kind: only the stored wait counts, and one attempt is sent');
  const included = harness({ state: pending({ status: 'included', txHash: TX, attempts: 1 }), start: T0, cli: [cliOk('included')], prove: (hh, o) => (o.txHash && hh.cliCalls.length ? INCLUDED : NOTFOUND) });
  await claimFlow(included.deps);
  assert.equal(included.cliCalls.length, 1);
  const bare = harness({ state: { status: 'pending', nonce: '1796079799549', attempts: 1, notBefore: 0 }, start: T0, cli: [cliOk()] });
  assert.equal((await claimFlow(bare.deps)).outcome, 'stopped'); assert.equal(bare.cliCalls.length, 0);
});

test('Ctrl+C in the first round keeps the count: the five attempts are still five in total', async () => {
  const h = harness({ cli: [UNKNOWN(), UNKNOWN()], start: T0 });
  h.abortAtCall = 3;
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'interrupted'); assert.equal(h.state.attempts, 3); assert.ok(!h.state.burstDone);
  const soon = harness({ state: h.state, start: h.t + 30000, cli: [cliOk()] });
  assert.equal((await claimFlow(soon.deps)).outcome, 'waiting'); assert.equal(soon.cliCalls.length, 0);
  const h2 = harness({ state: h.state, start: h.state.notBefore, cli: Array.from({ length: 6 }, UNKNOWN) });
  const r2 = await claimFlow(h2.deps);
  assert.equal(r2.outcome, 'exhausted'); assert.equal(h2.cliCalls.length, 2); assert.equal(h2.state.attempts, 5);
  assert.equal(nonces(h2)[0], h.state.nonce);
});

test('Ctrl+C during a single attempt applies the 30 minute cooldown, while waiting it does not', async () => {
  const state = pending({ burstDone: true, waitKind: 'uncertain', notBefore: T0 });
  const h = harness({ state, start: T0 + 1000 });
  h.abortAtCall = 1;
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'interrupted'); assert.equal(h.state.notBefore, h.t + 30 * MIN); assert.equal(h.state.nonce, state.nonce);
  const w = harness({ cli: [UNKNOWN(), () => { throw Error('must not be called'); }], start: T0 });
  w.onSleep = (hh) => hh.ac.abort();
  await claimFlow(w.deps);
  assert.equal(w.state.notBefore, w.t + 2 * MIN, 'a stop while waiting between attempts keeps the 120 second gap');
});

test('restart and a reopened Codespace: the record alone carries the attempts, the wait and the nonce', async () => {
  const h = await firstRound();
  const saved = JSON.parse(JSON.stringify(h.state));
  for (const key of ['nonce', 'attempts', 'burstDone', 'notBefore', 'waitKind', 'waitSource', 'lastAttemptAt', 'baseline', 'baselineBlock']) assert.ok(saved[key] !== undefined, key);
  const restarted = harness({ state: saved, start: h.t + 12 * MIN, cli: [cliOk()] });
  await claimFlow(restarted.deps);
  assert.match(restarted.logs.join('\n'), /in 18 minutes 0 seconds/); assert.equal(restarted.cliCalls.length, 0);
  const reopened = harness({ state: saved, start: h.t + 10 * 3600000, cli: [UNKNOWN(), UNKNOWN()] });
  await claimFlow(reopened.deps);
  assert.equal(reopened.cliCalls.length, 1); assert.equal(reopened.state.nonce, saved.nonce);
});

test('hours of cooldowns run on the fake clock and take no real time', async () => {
  const real = Date.now();
  const h = await firstRound();
  let state = h.state;
  for (let i = 0; i < 6; i++) { const x = harness({ state, start: state.notBefore, cli: [UNKNOWN()] }); await claimFlow(x.deps); state = x.state; }
  assert.ok(state.notBefore - T0 > 3 * 3600000, 'simulated time passed');
  assert.ok(Date.now() - real < 5000, 'real time did not');
});

test('the wording calls the 30 minutes a choice of this guide and claims no proven cause for a rate limit', () => {
  const fs = require('fs'), path = require('path');
  for (const f of ['../scripts/chain.cjs', '../README.md', '../README.tr.md']) {
    const text = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.ok(!/(too many|repeated|extra) (retries|attempts|requests) (cause|caused|trigger|triggered)/i.test(text), f);
    assert.ok(!/(30 minutes|30 dakika)[^.\n]{0,60}(required by FLOP|FLOP zorunlu)/i.test(text), f);
  }
});

test('agent.sh runs the early check before the YES question and before the password, and stops quietly when it handled the run', () => {
  const fs = require('fs'), path = require('path');
  const sh = fs.readFileSync(path.join(__dirname, '../scripts/agent.sh'), 'utf8');
  const part = sh.slice(sh.indexOf('\nclaim)'), sh.indexOf('\nfunded)'));
  const check = part.indexOf('chain claim-check'), yes = part.indexOf('Type YES'), pw = part.indexOf('\n  password'), run = part.indexOf('chain claim "');
  assert.ok(check > 0 && check < yes && yes < pw && pw < run, 'order: early check, YES, password, claim');
  assert.match(part, /\[\[ \$rc -ne 3 \]\] \|\| exit 0/);
});

test('a crash during a request leaves the next attempt time on disk', async () => {
  const h = harness({ cli: [() => { throw Error('simulated crash'); }] });
  await assert.rejects(claimFlow(h.deps), /simulated crash/);
  assert.equal(h.state.notBefore, h.t + 120000);
  assert.equal(h.state.attempts, 1);
  const next = harness({ state: h.state, start: h.t + 1000 });
  assert.equal((await claimFlow(next.deps)).outcome, 'waiting');
  assert.equal(next.cliCalls.length, 0);
});

test('a failed chain proof blocks a retry', async () => {
  const h = harness({ state: { status: 'pending', nonce: '123', attempts: 1, baseline: '0', baselineBlock: 1 }, prove: Error('rpc down') });
  assert.equal((await claimFlow(h.deps)).outcome, 'stopped');
  assert.equal(h.cliCalls.length, 0);
});

test('an invalid faucet signer blocks requests', async () => {
  const limits = okLimits(); limits.faucet.signer = 'invalid';
  const h = harness({ limits });
  assert.equal((await claimFlow(h.deps)).outcome, 'stopped');
  assert.equal(h.cliCalls.length, 0);
});

test('an incomplete transfer scan prevents any retry', async () => {
  const st = { status: 'pending', nonce: '123', baseline: '0', baselineBlock: 10, attempts: 1 };
  const h = harness({ state: st, cli: [cliOk()], prove: { found: false, complete: false } });
  assert.equal((await claimFlow(h.deps)).outcome, 'stopped'); assert.equal(h.cliCalls.length, 0);
});

test('only a structured matching busy refusal can permit a later fresh claim', async () => {
  const busy = (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce, retry_after_seconds: 1800 });
  const h = harness({ cli: [busy] }); await claimFlow(h.deps);
  assert.equal(h.state.status, 'refused');
  const early = harness({ state: h.state, start: h.t + 1000, allowNew: true });
  assert.equal((await claimFlow(early.deps)).outcome, 'waiting'); assert.equal(early.cliCalls.length, 0);
  const again = harness({ state: h.state, start: h.state.notBefore, allowNew: true, cli: [cliOk()] });
  assert.equal((await claimFlow(again.deps)).outcome, 'finalized'); assert.ok(BigInt(again.cliCalls[0].args[3]) > BigInt(h.state.nonce));
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_OUTCOME_UNKNOWN', reason: 'faucet_busy', status: 503 })).kind, 'retry');
});

test('a previous uncertain outcome prevents a busy refusal from authorizing a new nonce', async () => {
  const busy = (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce });
  const h = harness({ cli: [UNKNOWN(), busy, cliOk()] });
  await claimFlow(h.deps); assert.equal(h.cliCalls.length, 3); assert.equal(nonces(h).length, 1);
});

test('HTTP 429 always preserves the nonce and obeys absolute server times', async () => {
  const later = new Date(T0 + 7200000).toISOString();
  const h = harness({ start: T0, cli: [cliErr({ code: 'RATE_LIMITED', reason: 'agent_daily_cap', status: 429, next_eligible_at: later })] });
  await claimFlow(h.deps); assert.equal(h.state.notBefore, T0 + 7200000); assert.equal(h.cliCalls.length, 1);
});

test('local CLI errors show a cleaned message without claiming the request was unpaid', async () => {
  process.env.FLOP_PW = 'secret-for-redaction';
  try {
    const h = harness({ cli: [cliErr({ code: 'INVALID_INPUT', message: 'release check failed \u001b[31m secret-for-redaction' })] });
    assert.equal((await claimFlow(h.deps)).outcome, 'stopped');
    const out = h.logs.join('\n');
    assert.match(out, /CLI message: release check failed/);
    assert.doesNotMatch(out, /secret-for-redaction|\u001b/);
    assert.match(out, /does not establish whether a request reached/);
    assert.equal(h.state.status, 'pending'); assert.equal(h.cliCalls.length, 1);
  } finally { delete process.env.FLOP_PW; }
});

test('an interrupted chain scan keeps the nonce and checkpoint and sends no request', async () => {
  const st = { status: 'pending', nonce: '123', baseline: '0', baselineBlock: 1, attempts: 1, proofCheckpoint: { block: 5, hash: 'abc' } };
  const h = harness({ state: st, prove: (hh) => { hh.ac.abort(); return { found: false, interrupted: true }; } });
  const result = await claimFlow(h.deps);
  assert.equal(result.exitCode, 130); assert.equal(h.cliCalls.length, 0);
  assert.equal(h.state.nonce, '123'); assert.deepEqual(h.state.proofCheckpoint, st.proofCheckpoint);
});

test('resumed claim checks balance and proof through one shared RPC connection', async () => {
  const st = { status: 'pending', nonce: '123', baseline: '0', baselineBlock: 1, attempts: 1, notBefore: 0 };
  const h = harness({ state: st, cli: [cliOk()] });
  const api = {}; let sessions = 0; let balanceReads = 0; let proofReads = 0;
  h.deps.withClaimApi = async (fn) => { sessions++; return fn(api); };
  h.deps.getBalance = async (actual) => { assert.equal(actual, api); balanceReads++; return { latest: 0n, finalized: 0n, block: 10 }; };
  h.deps.proveTransfer = async (_options, actual) => { if (actual) { assert.equal(actual, api); proofReads++; return { found: false, complete: true }; } return FINAL; };
  assert.equal((await claimFlow(h.deps)).outcome, 'finalized');
  assert.equal(sessions, 1); assert.equal(balanceReads, 1); assert.equal(proofReads, 1);
});

test('interrupting claim new preserves the previous refusal', async () => {
  const st = {
    status: 'refused',
    nonce: '123',
    attempts: 1,
    baseline: '0',
    baselineBlock: 1,
    notBefore: 0,
    waitKind: 'refused',
    burstDone: true
  };
  const h = harness({
    state: st,
    allowNew: true,
    prove: (hh) => {
      hh.ac.abort();
      return { found: false, interrupted: true };
    }
  });
  h.deps.precheck = true;
  const result = await claimFlow(h.deps);
  assert.equal(result.exitCode, 130);
  assert.equal(h.cliCalls.length, 0);
  assert.deepEqual(h.state, st);
  assert.match(h.logs.join('\n'), /nonce 123/);
  assert.doesNotMatch(h.logs.join('\n'), /nonce null/);
});

test('definite busy refusal permits a fresh claim without historical scan', async () => {
  const st = {
    status: 'refused',
    nonce: '123',
    attempts: 1,
    baseline: '0',
    baselineBlock: 1,
    notBefore: 0,
    waitKind: 'refused',
    lastReason: 'FAUCET_REFUSED, faucet_busy, HTTP 503',
    burstDone: true
  };

  const h = harness({
    state: st,
    allowNew: true,
    prove: () => {
      throw Error('Historical scan must not run');
    }
  });

  h.deps.precheck = true;
  const result = await claimFlow(h.deps);

  assert.equal(result.outcome, 'ready');
  assert.equal(h.proveCalls.length, 0);
  assert.equal(h.cliCalls.length, 0);
  assert.deepEqual(h.state, st);
});

test('five definite busy refusals use increasing nonces without historical scans', async () => {
  const busy = (h) => cliErr({
    code: 'FAUCET_REFUSED',
    reason: 'faucet_busy',
    status: 503,
    nonce: h.state.nonce,
    retry_after_seconds: 1
  });

  const h = harness({
    cli: Array(5).fill(busy)
  });

  await claimFlow(h.deps);

  assert.equal(h.cliCalls.length, 5);
  assert.equal(nonces(h).length, 5);
  assert.equal(h.proveCalls.length, 0);
  assert.ok(gaps(h).every(g => g >= 120000));
  assert.equal(h.state.status, 'refused');

  const ns = nonces(h).map(BigInt);
  assert.ok(ns.every((n, i) => i === 0 || n > ns[i - 1]));
});

// ---- HTTP 409 nonce_reused ----
const FLOOR = '1795611691629000000';
const reused = (floor = FLOOR, extra = {}) => (h) => cliErr({
  code: 'FAUCET_REFUSED', reason: 'nonce_reused', status: 409, nonce: h.state.nonce,
  message: `Faucet request failed: HTTP 409 - Nonce already used${floor ? '; sign a nonce greater than ' + floor : ''} (nonce ${h.state.nonce})`, ...extra,
});

test('409 classification: only a 409 that says the nonce was used is nonce_reused', () => {
  const msg = `Faucet request failed: HTTP 409 - Nonce already used; sign a nonce greater than ${FLOOR}`;
  const c = classifyClaim(cliErr({ code: 'FAUCET_REFUSED', reason: 'nonce_reused', status: 409, nonce: '77', message: msg }));
  assert.equal(c.kind, 'stop'); assert.equal(c.keep, 'refuse'); assert.equal(c.nonceReused, true);
  assert.equal(c.nonceFloor, FLOOR); assert.equal(c.refusalNonce, '77'); assert.equal(c.details, 'FAUCET_REFUSED, nonce_reused, HTTP 409');
  // the sentence alone is enough when the reason field is missing
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_REFUSED', status: 409, nonce: '77', message: msg })).nonceReused, true);
  // other 409 answers are not nonce_reused and never allow a new nonce
  for (const o of [{ reason: 'something_else', message: 'conflict' }, { message: 'conflict' }, { reason: 'agent_cooldown', message: 'Faucet request failed: HTTP 409 - cooling down' }]) {
    const x = classifyClaim(cliErr({ code: 'FAUCET_REFUSED', status: 409, nonce: '77', ...o }));
    assert.equal(x.kind, 'stop'); assert.equal(x.keep, 'keep'); assert.ok(!x.nonceReused); assert.ok(!x.refusalNonce);
  }
  // the reason alone with another status is not a 409
  assert.ok(!classifyClaim(cliErr({ code: 'FAUCET_REFUSED', reason: 'nonce_reused', status: 400, nonce: '77' })).nonceReused);
  // without the structured code or a numeric nonce it is kept, never retried with a new nonce
  assert.equal(classifyClaim(cliErr({ code: 'SOMETHING', reason: 'nonce_reused', status: 409, nonce: '77' })).keep, 'keep');
  assert.equal(classifyClaim(cliErr({ code: 'FAUCET_REFUSED', reason: 'nonce_reused', status: 409, nonce: 'x' })).keep, 'keep');
});

test('409 nonce_reused after a definite refusal: the next attempt signs a nonce above the floor, 2 minutes later', async () => {
  const h = harness({ cli: [reused(), cliOk()] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'finalized'); assert.equal(h.cliCalls.length, 2);
  const [a, b] = nonces(h).map(BigInt);
  assert.equal(b, BigInt(FLOOR) + 1n); assert.ok(b > a);
  assert.deepEqual(gaps(h), [120000]); assert.deepEqual(h.sleeps.filter((x) => x === 120000), [120000]);
  assert.ok(h.logs.some((l) => /already used/.test(l) && /higher nonce/.test(l)));
});

test('409 nonce_reused without a floor still moves to a higher nonce', async () => {
  const h = harness({ cli: [reused(null), cliOk()] });
  assert.equal((await claimFlow(h.deps)).outcome, 'finalized');
  const [a, b] = nonces(h).map(BigInt); assert.ok(b > a);
});

test('409 with a floor below the refused nonce is inconsistent: no new nonce, record kept', async () => {
  const h = harness({ cli: [reused('5')] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 1); assert.equal(h.state.status, 'refused');
  assert.ok(h.logs.some((l) => /does not fit/.test(l)));
});

test('409 with a floor that leaves no 19-digit nonce stops without a request', async () => {
  const h = harness({ cli: [reused('9999999999999999999')] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 1);
});

test('a generic 409 never creates a new nonce', async () => {
  const h = harness({ cli: [cliErr({ code: 'FAUCET_REFUSED', reason: 'something_else', status: 409, nonce: '1' })] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'stopped'); assert.equal(h.cliCalls.length, 1); assert.equal(nonces(h).length, 1);
  assert.notEqual(h.state.status, 'refused');
});

test('409 after an uncertain outcome never creates a new nonce', async () => {
  const h = harness({ cli: [UNKNOWN(), reused(), reused(), reused(), reused()] });
  const r = await claimFlow(h.deps);
  assert.equal(r.outcome, 'exhausted'); assert.equal(h.cliCalls.length, 5);
  assert.equal(nonces(h).length, 1, 'every attempt reconciled the same nonce');
  assert.ok(h.logs.some((l) => /may have been accepted/.test(l)));
  assert.equal(h.state.status, 'pending'); assert.equal(h.state.everUncertain, true);
});

test('409 on a resumed record that already had attempts is treated as uncertain', async () => {
  const h = harness({ cli: [reused(), cliOk()], state: { status: 'pending', nonce: '1796079799549', baseline: (5n * UNIT).toString(), baselineBlock: 400, attempts: 1, notBefore: 0 } });
  await claimFlow(h.deps);
  assert.deepEqual(nonces(h), ['1796079799549']);
});

test('409 after a busy refusal in the same claim may use a higher nonce, and a later busy keeps the floor logic', async () => {
  const busy = (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce });
  const h = harness({ cli: [busy, reused(), busy, cliOk()] });
  assert.equal((await claimFlow(h.deps)).outcome, 'finalized');
  const ns = nonces(h).map(BigInt);
  assert.equal(ns.length, 4); assert.ok(ns.every((n, i) => i === 0 || n > ns[i - 1]));
  assert.ok(ns[2] > BigInt(FLOOR));
  assert.ok(ns[3] > ns[2], 'the floor of an older refusal is not reused for a later busy refusal');
  assert.equal(h.state.refusalKind, undefined);
});

test('the five attempt limit and the 429 stop still apply to 409 refusals', async () => {
  const above = (h) => reused(String(BigInt(h.state.nonce) + 10n))(h);
  const h = harness({ cli: Array.from({ length: 5 }, () => above) });
  const r = await claimFlow(h.deps);
  assert.equal(h.cliCalls.length, 5); assert.equal(r.outcome, 'stopped'); assert.equal(h.state.status, 'refused');
  assert.equal(nonces(h).length, 5); assert.deepEqual(gaps(h), [120000, 120000, 120000, 120000]);
  const h2 = harness({ cli: [reused(), cliErr({ code: 'RATE_LIMITED', reason: 'ip_cooldown', status: 429, nonce: '1' })] });
  const r2 = await claimFlow(h2.deps);
  assert.equal(h2.cliCalls.length, 2); assert.equal(r2.outcome, 'stopped');
});

test('a later run with claim new uses the saved nonce floor', async () => {
  const state = { status: 'refused', nonce: '1796079799549', lastReason: 'FAUCET_REFUSED, nonce_reused, HTTP 409', refusalKind: 'nonce_reused', nonceFloor: FLOOR, waitKind: 'refused', notBefore: 0, attempts: 5, burstDone: true };
  const h = harness({ state, allowNew: true, cli: [cliOk()] });
  assert.equal((await claimFlow(h.deps)).outcome, 'finalized');
  assert.equal(nonces(h)[0], (BigInt(FLOOR) + 1n).toString());
  const no = harness({ state, allowNew: false });
  assert.equal((await claimFlow(no.deps)).outcome, 'stopped'); assert.equal(no.cliCalls.length, 0);
});

// ---- telemetry ----
const busy503 = (extra = {}) => (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce, retry_after_seconds: 1, ...extra });
const withTelemetry = (h, fetchLimits) => {
  h.records = [];
  h.deps.recordAttempt = (r) => h.records.push(r);
  if (fetchLimits) h.deps.fetchLimits = fetchLimits;
  h.deps.telemetryLimitsTimeout = 20;
  return h;
};

test('telemetry: one record per attempt with time, nonce, answer, pendingGrants and retry time', async () => {
  let reads = 0;
  const h = withTelemetry(harness({ cli: [busy503(), busy503(), cliOk()], limits: okLimits({ faucet: { status: 'open', signer: ACCT.faucet, pendingGrants: 14, agent: { grantFlop: 1, refillFlop: 10 } } }) }),
    async () => { reads++; return { claimService: { genesisHash: GEN }, faucet: { status: 'open', signer: ACCT.faucet, pendingGrants: reads === 1 ? 14 : 21 + reads, agent: { grantFlop: 1, refillFlop: 10 } } }; });
  await claimFlow(h.deps);
  assert.equal(h.records.length, 3);
  const [a, b, c] = h.records;
  assert.equal(a.attempt, 1); assert.equal(a.nonce, h.cliCalls[0].args[3]); assert.equal(a.httpStatus, 503); assert.equal(a.reason, 'faucet_busy');
  assert.equal(a.code, 'FAUCET_REFUSED'); assert.equal(a.retryAfterSeconds, 1); assert.equal(a.result, 'stop');
  assert.equal(a.pendingGrants, 14); assert.equal(a.pendingGrantsSource, 'run_start');
  assert.equal(b.attempt, 2); assert.equal(b.pendingGrantsSource, 'refresh'); assert.ok(b.pendingGrants > 14);
  assert.equal(c.result, 'success'); assert.equal(c.httpStatus, 200);
  assert.equal(new Date(a.t).getTime(), 1_800_000_000_000);
  assert.ok(Number.isInteger(a.durationMs));
  assert.equal(reads, 3, 'one read at the start (attempt 1 reuses it) plus one per later attempt');
});

test('telemetry: no sensitive data is recorded', async () => {
  process.env.FLOP_PW = 'hunter2-secret-pw';
  try {
    const leak = (h) => cliErr({ code: 'FAUCET_REFUSED', reason: 'faucet_busy', status: 503, nonce: h.state.nonce, message: `bad hunter2-secret-pw 5CtsF3DiD62V1Ed8iugkz2WMZiqfdAiJXJAcQ99Um1fKdbZA tx ${TX} sig 0x${'ab'.repeat(64)}` });
    const h = withTelemetry(harness({ cli: [leak, cliOk()] }));
    await claimFlow(h.deps);
    const text = JSON.stringify(h.records);
    for (const secret of ['hunter2-secret-pw', ACCT.agent, TX, 'ab'.repeat(32), 'message', 'signature', 'address']) assert.ok(!text.includes(secret), secret);
    const allowed = ['t', 'attempt', 'nonce', 'result', 'httpStatus', 'code', 'reason', 'retryAfterSeconds', 'pendingGrants', 'pendingGrantsSource', 'faucetStatus', 'durationMs'];
    for (const r of h.records) assert.deepEqual(Object.keys(r).sort(), allowed.slice().sort());
  } finally { delete process.env.FLOP_PW; }
});

test('telemetry: odd values are dropped, not stored', async () => {
  const h = withTelemetry(harness({ cli: [(hh) => cliErr({ code: 'X Y\n', reason: '<script>', status: 'abc', nonce: hh.state.nonce, retry_after_seconds: -5 }), cliOk()], limits: okLimits({ faucet: { status: 'open', signer: ACCT.faucet, pendingGrants: 'lots', agent: { grantFlop: 1, refillFlop: 10 } } }) }));
  await claimFlow(h.deps);
  const a = h.records[0];
  assert.equal(a.code, null); assert.equal(a.reason, null); assert.equal(a.httpStatus, null); assert.equal(a.retryAfterSeconds, null);
  assert.equal(a.pendingGrants, null); assert.equal(a.pendingGrantsSource, null); assert.equal(a.faucetStatus, 'open');
});

test('telemetry: a failing or hanging recorder or limits read never changes the claim or slows it', async () => {
  const h = harness({ cli: [busy503(), cliOk()] });
  h.deps.recordAttempt = () => { throw Error('disk full'); };
  assert.equal((await claimFlow(h.deps)).outcome, 'finalized'); assert.equal(h.cliCalls.length, 2);
  let n = 0;
  const h2 = withTelemetry(harness({ cli: [busy503(), cliOk()] }), async () => { if (++n === 1) return okLimits(); return new Promise(() => {}); });
  const t0 = Date.now();
  assert.equal((await claimFlow(h2.deps)).outcome, 'finalized');
  assert.ok(Date.now() - t0 < 1500, 'a hanging /limits read is cut off');
  assert.equal(h2.records[1].pendingGrants, null);
  const h3 = withTelemetry(harness({ cli: [busy503(), cliOk()] }), async () => { if (++n > 100) return okLimits(); if (n % 2) return okLimits(); throw Error('down'); });
  assert.equal((await claimFlow(h3.deps)).outcome, 'finalized');
});

test('telemetry: nothing is recorded for the early check, for interrupted attempts or without a recorder', async () => {
  const h = withTelemetry(harness({ cli: [] }));
  h.deps.precheck = true; await claimFlow(h.deps);
  assert.equal(h.records.length, 0); assert.equal(h.cliCalls.length, 0);
  const h2 = withTelemetry(harness({ cli: [cliOk()] })); h2.abortAtCall = 1;
  await claimFlow(h2.deps); assert.equal(h2.records.length, 0);
  const h3 = harness({ cli: [cliOk()] }); assert.equal(h3.deps.recordAttempt, undefined);
  assert.equal((await claimFlow(h3.deps)).outcome, 'finalized');
});

test('telemetry: timeouts and unknown outcomes are recorded as such', async () => {
  const h = withTelemetry(harness({ cli: [{ code: null, stdout: '', stderr: '', timedOut: true }, UNKNOWN(), cliOk()] }));
  await claimFlow(h.deps);
  assert.equal(h.records[0].code, 'TIMEOUT'); assert.equal(h.records[0].httpStatus, null); assert.equal(h.records[0].result, 'retry');
  assert.equal(h.records[1].reason, 'grant_pending'); assert.equal(h.records[1].httpStatus, 503);
});

test('telemetry file: owner-only JSON lines, rotated, and the existing 120 second spacing is unchanged', async () => {
  const fs = require('fs'), path = require('path');
  const { appendTelemetry, attemptRecord } = require('../scripts/chain.cjs');
  const f = path.join(process.env.GUIDE_DIR, 'claim-telemetry.jsonl');
  fs.rmSync(f, { force: true });
  appendTelemetry({ t: 'x', attempt: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse), [{ t: 'x', attempt: 1 }]);
  const big = { pad: 'p'.repeat(2000) };
  for (let i = 0; i < 200; i++) appendTelemetry({ i, ...big });
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  assert.ok(lines.length <= 500 && fs.statSync(f).size < 600 * 1024);
  assert.equal(JSON.parse(lines[lines.length - 1]).i, 199);
  assert.equal(typeof attemptRecord, 'function');
  const h = harness({ cli: [busy503(), busy503(), cliOk()] });
  await claimFlow(h.deps);
  assert.deepEqual(gaps(h), [120000, 120000]);
});

test('claim-telemetry.jsonl is ignored by Git and never tracked', () => {
  const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
  const repo = path.join(__dirname, '..');
  const git = (cwd, ...a) => { try { return { code: 0, out: execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: String(e.stdout || '') }; } };
  for (const name of ['claim-telemetry.jsonl', 'claim-telemetry.jsonl.tmp']) {
    const r = git(repo, 'check-ignore', '-q', '--no-index', name);
    assert.equal(r.code, 0, `${name} must match a .gitignore rule of this repository`);
  }
  // In a throwaway repository with the same .gitignore, the file does not show up as untracked or get added.
  const dir = tmpDir('telemetry-ignore-');
  assert.equal(git(dir, 'init', '-q').code, 0);
  fs.copyFileSync(path.join(repo, '.gitignore'), path.join(dir, '.gitignore'));
  fs.writeFileSync(path.join(dir, 'claim-telemetry.jsonl'), '{"attempt":1}\n');
  assert.ok(!git(dir, 'status', '--porcelain', '--untracked-files=all').out.includes('claim-telemetry'));
  git(dir, 'add', '-A');
  assert.ok(!git(dir, 'ls-files').out.includes('claim-telemetry'));
  assert.ok(!git(repo, 'ls-files').out.includes('claim-telemetry'), 'no telemetry file is tracked in this repository');
});
