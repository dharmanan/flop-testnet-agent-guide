'use strict';
// Helper for scripts/agent.sh. Reads and verifies chain data, builds the FLOP CLI call from validated
// values only, and never prints a password, seed or private key.
const fs = require('fs');
const path = require('path');
const { bounded, childRun } = require('./lib/lifecycle.cjs');
const { randomBytes } = require('crypto');

const { GENESIS, RPC, FAUCET, EXPLORER, TENSORMESH_URL, TENSORMESH_PICK_URL, MINERS_URL, LIVE_URL, PICK_URL, VOUCHER, FIRST_VOUCHER_BLOCK,
  MAX_TOKENS, MAX_DURATION, MODEL_RE, UNIT, parseFlop, fmt, rawNum, hex64, sleep, clean, utc, retry, lib, normalize } = require('./lib/common.cjs');
const M = require('./lib/miners.cjs');
const CH = require('./lib/channel.cjs');
const { proveTransfer, abortable } = require('./lib/transfer.cjs');

const D = process.env.GUIDE_DIR;
if (!D) { console.error('GUIDE_DIR is not set. Run this through scripts/agent.sh.'); process.exit(1); }
const WALLET = path.join(D, 'wallet.json');
const CLI = path.join(D, 'tools', 'node_modules', '.bin', 'flop');

const EXAMPLE = {
  block: 475035,
  tx: '0xe198352189e61a8eb52a068eaeee1b09c81b1daf59626d75500dba2e8f2d34d6',
  wallet: '5DfEqDAmBjasq7tAHGzv4L5wRfZ2EE4uHe3SGxKnWvcXKQep',
};

const log = (...a) => console.log(...a);
const file = (n) => path.join(D, n);
const readJson = (n) => {
  try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw Error('Cannot read the saved ' + n + ' record. Nothing new will be started.'); }
};
const writeJson = (n, v) => {
  const tmp = file(n + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file(n));
};
const removeFile = (n) => fs.rmSync(file(n), { force: true });
const walletAddress = () => {
  let json;
  try { json = JSON.parse(fs.readFileSync(WALLET, 'utf8')); } catch { throw Error('No wallet found. Run: bash scripts/agent.sh wallet'); }
  const a = normalize(json.address);
  if (!a) throw Error('The wallet file has no valid address.');
  return a;
};

// Network access goes through these two hooks so the tests can replace it.
async function realFetchJson(url, label) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error', headers: { accept: 'application/json' } });
  } catch (e) {
    throw Error(`${label} is not reachable right now (${clean(e.cause?.code || e.message, 80)}).`);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, ok: res.ok, json, text };
}

async function realConnect() {
  const { ApiPromise, WsProvider } = lib();
  const provider = new WsProvider(RPC, 2500);
  let api;
  try {
    api = await Promise.race([
      ApiPromise.create({ provider, noInitWarn: true }),
      sleep(30000).then(() => { throw Error('timeout'); }),
    ]);
  } catch {
    try { await provider.disconnect(); } catch { /* ignore */ }
    throw Error('Cannot reach the FLOP Testnet RPC right now. Try again in a minute.');
  }
  if (api.genesisHash.toHex() !== GENESIS) {
    await api.disconnect();
    throw Error('Unexpected network genesis hash. Stopping before any chain action.');
  }
  return api;
}

const hooks = { fetchJson: realFetchJson, connect: realConnect };
const fetchJson = (u, l) => hooks.fetchJson(u, l);

// Progress lines. They are on by default so a slow public RPC never looks like a hang.
const stamp = () => new Date().toISOString().slice(11, 19);
const progress = (m) => log(`[${stamp()}] ${m}`);
const steps = (total) => { let n = 0; return (m) => progress(`[${++n}/${total}] ${m}`); };
const secs = (t0) => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
}

// The official CLI gives up on the RPC connection after 10 seconds by default (SDK DEFAULT_RPC_TIMEOUT_MS). It reads
// FLOP_RPC_TIMEOUT_MS, the same value as its --rpc-timeout option, so a slow public RPC gets more time before a session
// opens. The guide never changes it for the faucet claim.
const DEFAULT_CLI_RPC_TIMEOUT_MS = 45000;
function cliRpcTimeoutMs(env = process.env) {
  const raw = String(env.GUIDE_RPC_TIMEOUT_MS || '').trim();
  if (!raw) return DEFAULT_CLI_RPC_TIMEOUT_MS;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 5000 || n > 300000) throw Error('GUIDE_RPC_TIMEOUT_MS must be a whole number of milliseconds between 5000 and 300000.');
  return n;
}

// Where does the explorer say this transaction is? It is only a hint: the caller reads that block from the RPC and
// accepts it only when the block body holds the same hash. Any problem simply means "no hint".
async function explorerTxBlock(tx) {
  if (!hex64(tx)) return null;
  try {
    const r = await withTimeout(fetchJson(`${EXPLORER}/api/transactions/${tx.toLowerCase()}`, 'The explorer'), 6000);
    if (!r || !r.ok || !r.json || String(r.json.hash).toLowerCase() !== tx.toLowerCase()) return null;
    const n = r.json.blockNumber;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch { return null; }
}

async function withApi(fn, signal, label) {
  let abandoned = false;
  const t0 = Date.now();
  if (label) progress(label);
  const connection = hooks.connect();
  connection.then((api) => { if (abandoned) api.disconnect().catch(() => {}); }, () => {});
  let api;
  try { api = await abortable(connection, signal); }
  catch (e) { abandoned = true; if (label) progress('The RPC connection failed.'); throw e; }
  if (label) progress(`Connected to the RPC (${secs(t0)}).`);
  try { return await fn(api); } finally { await bounded(Promise.resolve(api.disconnect()), 3000, 'RPC disconnect').catch(() => {}); }
}

async function balances(api, addr) {
  const hash = await retry(() => api.rpc.chain.getFinalizedHead());
  const number = (await retry(() => api.rpc.chain.getHeader(hash))).number.toNumber();
  const at = await retry(() => api.at(hash));
  const f = (await at.query.system.account(addr)).data;
  const l = (await api.query.system.account(addr)).data;
  return { finalized: BigInt(f.free.toString()), latest: BigInt(l.free.toString()), block: number };
}

// Decrypts the keystore in memory to check the password. Returns the pair for the one command that signs itself.
async function unlock(password) {
  if (!password) throw Error('Password required.');
  const { Keyring } = require('@polkadot/api');
  const { cryptoWaitReady } = lib();
  await cryptoWaitReady();
  try {
    const json = JSON.parse(fs.readFileSync(WALLET, 'utf8'));
    const ring = new Keyring({ type: json.encoding?.content?.[1] ?? 'sr25519', ss58Format: 42 });
    const pair = ring.addFromJson(json);
    pair.decodePkcs8(password);
    return pair;
  } catch {
    throw Error('Wrong wallet password. Nothing was sent.');
  }
}

function runCli(args, options = {}) {
  return childRun(CLI, ['--network', 'testnet', '--keystore', WALLET, '--password-env', 'FLOP_PW', ...args], {
    ...options, env: { ...process.env, ...options.env },
  });
}
function parseCliJson(...texts) {
  for (const t of texts) {
    const s = String(t || '').trim();
    if (!s) continue;
    try { return JSON.parse(s); } catch { /* try block extraction */ }
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* next */ } }
  }
  return null;
}

// Stops cleanly on Ctrl+C: the abort signal reaches the running CLI child, then the caller saves its state.
function interruptible() {
  const ac = new AbortController();
  const onSignal = () => { if (!ac.signal.aborted) log('\nStopping safely. Please wait a moment...'); ac.abort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return { signal: ac.signal, release: () => { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); } };
}

// Wallet

async function createWallet() {
  const { Keyring } = require('@polkadot/api');
  const { cryptoWaitReady } = lib();
  await cryptoWaitReady();
  const pw = process.env.FLOP_PW;
  if (!pw || pw.length < 8) throw Error('Password must have at least 8 characters.');
  // sr25519 is the signature type Testnet extrinsics use in practice (see flop-labs/network#1840).
  const ring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const seed = randomBytes(32);
  const pair = ring.addFromSeed(seed);
  seed.fill(0);
  const json = pair.toJson(pw);
  const check = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(json);
  check.decodePkcs8(pw);
  if (check.address !== pair.address) throw Error('Wallet verification failed. Nothing was saved.');
  fs.writeFileSync(WALLET, JSON.stringify(json, null, 2), { mode: 0o600, flag: 'wx' });
  log('Wallet created.');
  log('Address:', pair.address);
  log('File:   ', WALLET);
  log('The file is encrypted with your password. Back it up now (see the README).');
}

async function showBalance() {
  const addr = walletAddress();
  const b = await withApi((api) => balances(api, addr));
  log('Wallet:', addr);
  log('Finalized balance:', fmt(b.finalized), 'FLOP');
  if (b.latest !== b.finalized) log('Latest balance (not final yet):', fmt(b.latest), 'FLOP');
}

// Faucet

async function showLimits() {
  const r = await fetchJson(FAUCET + '/limits', 'The faucet');
  if (!r.ok || !r.json) throw Error('The faucet did not return its conditions. Try again later.');
  const f = r.json.faucet || {}, a = f.agent || {};
  if (r.json.claimService?.genesisHash !== GENESIS) log('WARNING: the faucet reports a different network genesis hash.');
  log('Faucet status:', clean(f.status, 40));
  log('First grant for a new Agent wallet:', clean(a.grantFlop, 20), 'FLOP');
  log('Refill amount:', clean(a.refillFlop, 20), 'FLOP');
  log('Per wallet limit reported by the faucet:', clean(a.rolling24HourCapFlop, 20), 'FLOP in a rolling 24 hours');
  log('Cooldown reported by the faucet:', clean(a.cooldownSeconds, 20), 'seconds');
  log('\nA claim can also wait for other reasons: an IP address cooldown (shared networks such as Codespaces can trigger it), a wallet cooldown, or the faucet daily total. The claim command names the reason.');
  if (a.rewardGuidance) log('\nFaucet note:', clean(a.rewardGuidance, 600));
  log('\nNot verified by this guide: when refill eligibility starts and how the faucet counts the cooldown. The claim command shows the real answer.');
  log('Read from the faucet at', clean(r.json.asOf, 40), '(times from the faucet are UTC)');
}

// Claim flow. A new claim gets at most CLAIM_MAX_ATTEMPTS requests in total, 2 minutes apart, all with the same nonce,
// and only while the result stays uncertain. After that each run sends one request, and only after the 30 minute
// cooldown that this guide chose (it is not a FLOP rule). A new nonce is never created for an unfinished claim, and a
// nonce record is never deleted: older records move to a history list inside the same file.

const CLAIM_MAX_ATTEMPTS = 5;
const CLAIM_MIN_WAIT = 120000;
const CLAIM_COOLDOWN = 1800000;
const CLAIM_MAX_AUTO_WAIT = 900000;
const CLAIM_CLI_TIMEOUT = 150000;
const FINALITY_WAIT = 180000;
const FINALITY_POLL = 6000;
const REFUSED_NOTHING_PAID = ['transfer_failed', 'transfer_preparation_failed'];
const BUSY_DETAILS = 'FAUCET_REFUSED, faucet_busy, HTTP 503';
const NONCE_REUSED_DETAILS = 'FAUCET_REFUSED, nonce_reused, HTTP 409';

// The next nonce after a definite refusal that paid nothing: above the refused one, never below the clock, and above
// the floor that a nonce_reused answer named. Returns null when no 19-digit nonce fits.
function nextClaimNonce(previous, floor, nowMs) {
  let next = BigInt(previous) + 1n;
  if (BigInt(nowMs) > next) next = BigInt(nowMs);
  if (floor !== null && floor !== undefined && floor !== '' && BigInt(floor) + 1n > next) next = BigInt(floor) + 1n;
  const text = next.toString();
  return text.length <= 19 ? text : null;
}
// A floor from a nonce_reused answer is only usable when it is consistent: the refused nonce must not be above it,
// and floor + 1 must still fit into 19 digits. No floor at all is fine (the next nonce is then just higher).
function usableNonceFloor(nonce, floor) {
  if (floor === null || floor === undefined || floor === '') return true;
  if (!/^\d{1,19}$/.test(String(floor))) return false;
  return BigInt(floor) >= BigInt(nonce) && (BigInt(floor) + 1n).toString().length <= 19;
}

// Telemetry of faucet attempts: one JSON line per attempt in claim-telemetry.jsonl (owner-only, last 500 lines kept).
// It holds only numbers and short codes: no wallet address, signature, password, transaction hash or free text.
const TELEMETRY_FILE = 'claim-telemetry.jsonl';
const TELEMETRY_MAX_BYTES = 256 * 1024;
const TELEMETRY_KEEP_LINES = 500;
const TELEMETRY_LIMITS_TIMEOUT = 2000;
const codeOnly = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : null);
const countOnly = (v, max) => { const n = Number(v); return v !== null && v !== '' && v !== undefined && Number.isFinite(n) && n >= 0 && n <= max ? Math.floor(n) : null; };
function attemptRecord({ r, c, now, attempt, nonce, pendingGrants, pendingSource, faucetStatus, durationMs }) {
  const e = (r.code === 0 ? null : parseCliJson(r.stderr, r.stdout)) || {};
  return {
    t: iso(now), attempt, nonce: /^\d{1,19}$/.test(String(nonce)) ? String(nonce) : null, result: codeOnly(c.kind),
    httpStatus: r.timedOut ? null : (c.kind === 'success' ? 200 : countOnly(e.status, 599)),
    code: r.timedOut ? 'TIMEOUT' : codeOnly(e.code), reason: codeOnly(e.reason),
    retryAfterSeconds: countOnly(e.retry_after_seconds, 1e7),
    pendingGrants: countOnly(pendingGrants, 1e9), pendingGrantsSource: countOnly(pendingGrants, 1e9) === null ? null : pendingSource,
    faucetStatus: codeOnly(faucetStatus), durationMs: countOnly(durationMs, 1e9),
  };
}
function appendTelemetry(rec) {
  const f = file(TELEMETRY_FILE);
  fs.appendFileSync(f, JSON.stringify(rec) + '\n', { mode: 0o600 });
  if (fs.statSync(f).size > TELEMETRY_MAX_BYTES) {
    const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-TELEMETRY_KEEP_LINES);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
}
// A best-effort /limits read that runs next to the CLI call and never waits longer than the timeout.
function boundedLimits(d) {
  let timer;
  const read = Promise.resolve().then(() => d.fetchLimits()).catch(() => null);
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), d.telemetryLimitsTimeout ?? TELEMETRY_LIMITS_TIMEOUT); });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

// What each faucet restriction means, so the wait is never shown without its reason.
const LIMIT_WHY = {
  ip_cooldown: 'Reason: IP address cooldown. The faucet limits how often one network address can request funds. It is about the address your connection uses, not about your wallet. In shared cloud environments such as GitHub Codespaces many users can share one public address, so someone else\'s recent request can cause this. Your wallet and your claim record are not affected.',
  agent_daily_cap: 'Reason: per wallet limit. This wallet reached the amount the faucet allows per wallet in a rolling 24 hours. It is tied to your wallet, not to your connection.',
  daily_cap: 'Reason: daily distribution limit. The faucet has given out its total amount for the day to all users together. It does not depend on your wallet or your connection, and it opens again when the faucet\'s day allows.',
  rate_unknown: 'Reason: the faucet reported a rate limit. This guide does not know that restriction, so it cannot say whether it depends on your IP address, your wallet or the faucet total.',
};

const burstDone = (st) => st.burstDone === true || (Number(st.attempts) || 0) >= CLAIM_MAX_ATTEMPTS;

// The earliest time the next faucet request for this record is allowed. A record from an older version has no wait
// kind: when it already used its attempts, the 30 minute cooldown counts from its last attempt.
function waitInfo(st) {
  let until = Number(st.notBefore) || 0, kind = st.waitKind || 'stored', source = st.waitSource || null, legacy = false, lastAttempt = 0;
  if (st.status === 'pending' && !st.waitKind && (Number(st.attempts) || 0) >= CLAIM_MAX_ATTEMPTS) {
    const last = Date.parse(st.lastAttemptAt || st.updatedAt || '');
    if (Number.isFinite(last) && last + CLAIM_COOLDOWN > until) { until = last + CLAIM_COOLDOWN; kind = 'uncertain'; source = 'guide'; legacy = !st.lastAttemptAt; lastAttempt = last; }
  }
  return { until, kind, source, limit: st.limit || null, legacy, lastAttempt };
}

const duration = (ms) => { const t = Math.ceil(Math.max(0, ms) / 1000); return `${Math.floor(t / 60)} minutes ${t % 60} seconds`; };

// Why a claim has to wait and for how long, in plain words. Used for an early run and for a stop.
function explainWait(st, info, now) {
  const lines = ['Nothing was sent. This claim has to wait before the next faucet attempt.'];
  lines.push(`Earliest next attempt: ${utc(info.until)} (in ${duration(info.until - now)}).`);
  const guideNote = info.kind === 'limit'
    ? 'The faucet did not say how long to wait, so this time is only this guide\'s own minimum, not a time promised by the faucet.'
    : 'This wait is a precaution set by this guide. It is not a rule enforced by FLOP.';
  if (info.kind === 'uncertain') lines.push('Why: the last faucet answer was unclear (busy, pending or timeout), so the faucet may still be processing this claim.');
  else if (info.kind === 'limit') lines.push(LIMIT_WHY[info.limit] || 'Why: the faucet refused the last request because of a restriction.');
  else if (info.kind === 'refused') lines.push('Why: the faucet said the last claim failed and nothing was paid.');
  else if (info.kind === 'between') lines.push('Why: two attempts for one claim are at least 2 minutes apart.');
  else lines.push('Why: a wait was saved after the last attempt.');
  if (['uncertain', 'limit'].includes(info.kind)) lines.push(info.source === 'server' ? 'The faucet itself asked for this wait.' : guideNote);
  if (st.lastReason) lines.push('Details of the last answer: ' + clean(st.lastReason, 120));
  if (st.nonce) lines.push(`Your claim record (nonce ${clean(st.nonce, 20)}) is kept and no new nonce is created. Run the same command after the time above.`);
  return lines;
}

// Sorts a CLI result into success, a retryable uncertain result, or a stop.
function classifyClaim(r, now = Date.now()) {
  const ok = r.code === 0 ? parseCliJson(r.stdout) : null;
  if (ok && hex64(ok.tx_hash)) return { kind: 'success', ok };
  if (r.interrupted) return { kind: 'interrupted' };
  if (r.timedOut) return { kind: 'retry', text: 'The faucet did not answer in time.', details: 'timeout' };
  const e = parseCliJson(r.stderr, r.stdout) || {};
  const reason = e.reason || '', code = e.code || '';
  const serverWait = Math.max(Number.isFinite(e.retry_after_seconds) && e.retry_after_seconds >= 0 ? e.retry_after_seconds * 1000 : 0, ...[e.next_eligible_at, e.next_free_at].map((v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Math.max(0, Date.parse(v) - now) : 0));
  const details = clean([code, reason, e.status && 'HTTP ' + e.status].filter(Boolean).join(', '), 120);
  const rawMessage = typeof e.message === 'string' ? e.message : '';
  const password = process.env.FLOP_PW;
  const message = clean(password ? rawMessage.split(password).join('[redacted]') : rawMessage, 600);
  // HTTP 429 always stops the automatic attempts. `rate` tells the caller to apply the cooldown when the faucet gave no time.
  const rate = e.status === 429 || code === 'RATE_LIMITED';
  const stop = (keep, text, why, limit = null) => ({ kind: 'stop', keep, text, why, limit, rate, serverWait, details, message });
  const retryable = (text) => ({ kind: 'retry', text, serverWait, details, message });
  if (r.code === 0) return retryable('The faucet answer was incomplete, so the result is uncertain.');
  if (code === 'INVALID_INPUT') return stop('keep', 'The CLI reported INVALID_INPUT. This alone does not establish whether a request reached the faucet.');
  if (reason === 'daily_cap') return stop('keep', 'The faucet shared daily limit is full right now. Nothing was paid.', LIMIT_WHY.daily_cap, 'daily_cap');
  if (reason === 'agent_daily_cap') return stop('keep', 'This wallet reached the per wallet limit of the faucet. Nothing was paid.', LIMIT_WHY.agent_daily_cap, 'agent_daily_cap');
  if (reason === 'ip_cooldown') return stop('keep', 'The faucet is not accepting requests from your IP address right now. Nothing was paid.', LIMIT_WHY.ip_cooldown, 'ip_cooldown');
  if (rate) return stop('keep', 'The faucet rate limit applies right now. Nothing was paid.', LIMIT_WHY.rate_unknown, 'rate_unknown');
  // Only a 409 that says the nonce was used is a nonce_reused refusal. Any other 409 keeps the generic stop below, and
  // no new nonce is ever made for it. The floor comes from the faucet's own sentence ("sign a nonce greater than N").
  if (e.status === 409 && (reason === 'nonce_reused' || /nonce already used/i.test(rawMessage))) {
    const floor = /greater than (\d{1,19})(?!\d)/i.exec(rawMessage);
    if (code === 'FAUCET_REFUSED' && /^\d{1,19}$/.test(String(e.nonce || ''))) {
      return { ...stop('refuse', 'The faucet says this nonce was already used. Nothing was paid.'), details: NONCE_REUSED_DETAILS, refusalNonce: String(e.nonce), nonceReused: true, nonceFloor: floor ? floor[1] : null };
    }
    return stop('keep', 'The faucet says a nonce was already used, but the answer is incomplete. No new nonce is created.');
  }
  if (REFUSED_NOTHING_PAID.includes(reason) && code === 'FAUCET_REFUSED' && /^\d{1,19}$/.test(String(e.nonce || ''))) return { ...stop('refuse', 'The faucet says this claim failed and nothing was paid.'), refusalNonce: String(e.nonce) };
  if (reason === 'faucet_busy' && code === 'FAUCET_REFUSED' && e.status >= 500 && /^\d{1,19}$/.test(String(e.nonce || ''))) return { ...stop('refuse', 'The CLI reports a definite unpaid faucet_busy refusal.'), refusalNonce: String(e.nonce) };
  if (reason === 'faucet_busy') return retryable('The faucet answer is unclear. The same nonce will be reconciled.');
  if (code === 'FAUCET_NOT_OPEN') return stop('keep', 'The faucet is closed right now. Nothing was paid.');
  if (reason === 'signing_held') return stop('keep', 'The faucet paused its payments. Nothing was paid.');
  if (reason === 'grant_pending' || code === 'FAUCET_OUTCOME_UNKNOWN' || e.status >= 500 || e.status === 408) {
    return retryable('The faucet answer is unclear (busy, pending or timeout). The grant may still arrive.');
  }
  if (code === 'FAUCET_UNAVAILABLE' && e.retryable === true && (e.nonce || e.faucet_status)) {
    return retryable('The faucet could not be read, so nothing was sent in this attempt.');
  }
  if (!Object.keys(e).length) return retryable('The CLI gave no readable answer.');
  return stop('keep', 'The faucet refused this claim or the request is not eligible.');
}

const seenBalance = (bal, target) => Boolean(bal) && bal.latest >= target;
const iso = (ms) => new Date(ms).toISOString();

async function claimFlow(d) {
  const say = d.log;
  const outcome = (name, code) => ({ outcome: name, exitCode: code });
  const save = (patch) => { d.state = { ...d.state, ...patch, updatedAt: iso(d.now()) }; d.writeState(d.state); };
  d.state = d.readState() || {};

  say(d.precheck
    ? 'Checking faucet availability...'
    : 'Confirming faucet availability...');
  let limits;
  try { limits = await d.fetchLimits(); } catch { say('The faucet did not answer. Nothing was sent. Try again in a few minutes.'); return outcome('stopped', 1); }
  if (limits?.claimService?.genesisHash !== GENESIS) { say('The faucet reports a different network. Stopping. Nothing was sent.'); return outcome('stopped', 1); }
  const agent = limits.faucet?.agent || {};
  const nums = [agent.grantFlop, agent.refillFlop].map((v) => { try { return parseFlop(v); } catch { return null; } }).filter((v) => v);
  const threshold = nums.length ? nums.reduce((a, b) => (a < b ? a : b)) : UNIT;
  const signer = limits.faucet?.signer ? normalize(limits.faucet.signer) : null;
  if (!signer) { say('The faucet signer could not be verified. Nothing was sent.'); return outcome('stopped', 1); }

  const st = d.state;
  const wait0 = waitInfo(st);
  const resuming = ['pending', 'included'].includes(st.status) && /^\d{1,19}$/.test(String(st.nonce));
  let nonce = resuming ? String(st.nonce) : null, lastBal = null;
  let single = false, sentRequest = false;
  const target = () => BigInt(d.state.baseline ?? 0) + threshold;

  const waitFor = async (ms) => {
    say(`Waiting ${Math.ceil(ms / 1000)} seconds before the next step. Press Ctrl+C to stop safely.`);
    await d.sleep(ms, d.signal);
  };
  const interrupted = () => {
    // A single attempt that was stopped while it ran may still have reached the faucet, so the cooldown applies.
    if (!sentRequest && (!d.state.nonce || d.state.status === 'refused')) {
      say(d.state.nonce
        ? `Stopped before sending a new request. Previous refusal preserved (nonce ${d.state.nonce}).`
        : 'Stopped before sending a request. No claim was created.');
      return outcome('interrupted', 130);
    }
    const cool = single && sentRequest;
    save({ status: d.state.status === 'included' ? 'included' : 'pending', notBefore: Math.max(Number(d.state.notBefore) || 0, d.now() + (cool ? CLAIM_COOLDOWN : CLAIM_MIN_WAIT)), waitKind: cool ? 'uncertain' : (d.state.waitKind || 'between'), waitSource: d.state.waitSource || 'guide' });
    say(`Stopped. Your claim record is saved (nonce ${d.state.nonce || nonce}). Run the same command later and it continues with this nonce.`);
    return outcome('interrupted', 130);
  };
  const showWait = (info) => { explainWait(d.state, info, d.now()).forEach((l) => say(l)); return outcome('waiting', 1); };

  // Looks for the faucet's transfer on the chain. A balance that went up is never enough on its own. Blocks that were
  // already searched are remembered, so a check after a long wait only reads the new blocks.
  const tryProve = async (api) => {
    let fromBlock = d.state.baselineBlock;
    if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) return { found: false, error: true, reason: 'No trustworthy starting block is known.' };
    try {
      const proofKey = [signer, String(threshold), d.state.txHash || '', fromBlock].join('|');
      const checkpoint = d.state.proofKey === proofKey ? d.state.proofCheckpoint : null;
      const p = await d.proveTransfer({ from: signer, minAmount: threshold, txHash: d.state.txHash, txBlock: d.state.txBlock, fromBlock, checkpoint, signal: d.signal, onProgress: say, onCheckpoint: (next) => save({ proofCheckpoint: next, proofKey }) }, api);
      return p;
    } catch (e) {
      if (e.name === 'AbortError' || d.signal?.aborted) return { found: false, interrupted: true };
      return { found: false, error: true, reason: 'The chain could not be read for the proof.' };
    }
  };

  // Waits a bounded time for the transfer record to become final. Included and finalized are different results.
  const confirm = async (initial) => {
    const until = d.now() + FINALITY_WAIT;
    let p = initial || (await tryProve());
    for (;;) {
      if (p.found && d.state.txBlock === undefined) save({ txBlock: p.block });
      if (p.found && p.finalized) break;
      if (d.signal?.aborted || d.now() >= until) break;
      if (p.found) say(`The transfer is in block ${p.block} and not final yet (finalized block: ${p.finalizedBlock}). Checking again...`);
      await d.sleep(FINALITY_POLL, d.signal);
      p = await tryProve();
    }
    if (p.found && p.finalized) {
      save({ status: 'done', finalizedAt: iso(d.now()), notBefore: 0 });
      say(`FINALIZED: the faucet transfer is on the blockchain in finalized block ${p.block}: ${fmt(p.amount)} FLOP${p.from ? ' from ' + p.from : ''}.`);
      return outcome('finalized', 0);
    }
    if (d.signal?.aborted) return interrupted();
    save({ status: 'included', notBefore: 0 });
    say(p.found
      ? `INCLUDED, not final yet: the transfer is in block ${p.block}. No new claim is needed. Run the claim command again in a few minutes to see it finalize.`
      : 'NOT CONFIRMED yet: no transfer record was found on the blockchain. No new claim is needed. Run the claim command again in a few minutes. It checks the same claim.');
    return outcome('included', 0);
  };

  // Before any further faucet attempt the chain is searched for the funding. A higher balance alone is not accepted.
  const checkBeforeAttempt = async () => {
    const check = async (api) => {
      lastBal = (await d.getBalance(api).catch(() => null)) || lastBal;
      if (d.signal?.aborted) return { interrupted: true };
      if (d.state.baseline === undefined && lastBal) save({ baseline: lastBal.latest.toString(), baselineNote: 'taken when this record was resumed; no historical scan start is known' });
      const p = await tryProve(api);
      if (p.found || p.error || p.interrupted) return p;
      if (p.complete !== true) return { error: true, reason: p.reason || 'The transfer scan is incomplete.' };
      if (d.state.baseline !== undefined && seenBalance(lastBal, target())) {
        say('A higher balance alone is not accepted as proof, and no faucet transfer was found yet. The same claim (same nonce) is checked with the faucet instead.');
      }
      return null;
    };
    try { return d.withClaimApi ? await d.withClaimApi(check) : await check(); }
    catch { return { error: true, reason: 'The chain could not be read for the proof.' }; }
  };

  if (resuming) {
    say(`Found an unfinished claim (nonce ${nonce}). The same nonce is used. A new nonce is never created for it.`);
    if (d.allowNew) say('The request for a new claim is ignored while this claim is unfinished.');
    if (d.state.baseline === undefined) say('Note: no starting balance was saved for this claim, so only transfer records can confirm it.');
    // The time of the last attempt of an old record is its update time, so it is kept before anything else is saved.
    if (wait0.legacy) save({ lastAttemptAt: iso(wait0.lastAttempt) });
    const found = await checkBeforeAttempt();
    if (found?.interrupted || d.signal?.aborted) return interrupted();
    if (found?.error) { say('The chain proof could not be checked. No faucet request was sent. Try again later.'); return outcome('stopped', 1); }
    if (found) return confirm(found);
    if (wait0.until > d.now()) return showWait(wait0);
  } else {
    const definiteBusyRefusal =
      st.status === 'refused' &&
      (st.lastReason === BUSY_DETAILS || st.lastReason === NONCE_REUSED_DETAILS) &&
      st.waitKind === 'refused' &&
      st.everUncertain !== true &&
      !st.txHash &&
      /^\d{1,19}$/.test(String(st.nonce || ''));

    if (st.status === 'refused' && d.allowNew && definiteBusyRefusal) {
      if (d.precheck) say('Previous request was not funded. A fresh request is allowed after the recorded wait.');
    }

    if (st.status === 'refused' && d.allowNew && !definiteBusyRefusal) {
      const found = await checkBeforeAttempt();
      if (found?.interrupted || d.signal?.aborted) return interrupted();
      if (found?.error) { say('The chain proof could not be completed. No new claim was sent.'); return outcome('stopped', 1); }
      if (found) return confirm(found);
    }
    if (st.status === 'refused' && !d.allowNew) {
      say(`The faucet refused the last claim (${clean(st.lastReason || 'no reason recorded', 120)}) and said nothing was paid.`);
      say(`Its nonce ${clean(st.nonce, 20)} stays in your claim record. This script never starts a new claim on its own after a refusal.`);
      say('To start a fresh claim on purpose, run: bash scripts/agent.sh claim new');
      return outcome('stopped', 1);
    }
    if (wait0.until > d.now()) return showWait(wait0);
    if (limits.faucet?.status !== 'open') {
      say(`The faucet is not open right now (status: ${clean(limits.faucet?.status, 40)}). Nothing was sent. Try again later.`);
      return outcome('stopped', 1);
    }
    if (!d.precheck) {
      say('Connecting to FLOP Testnet and checking wallet balance...');
    }
    try { if (!d.precheck) lastBal = await d.getBalance(); } catch { say('Could not read your balance from the blockchain. Nothing was sent. Try again in a minute.'); return outcome('stopped', 1); }
  }

  if (!d.precheck && !resuming && lastBal) {
    say(`Wallet balance: ${fmt(lastBal.latest)} FLOP`);
  }

  single = resuming && (burstDone(d.state) || d.state.status === 'included');
  const planned = single ? 1 : Math.max(1, CLAIM_MAX_ATTEMPTS - (resuming ? Number(d.state.attempts) || 0 : 0));
  if (d.precheck) {
    say(single
      ? 'This claim already used its first attempts. This run sends one faucet attempt.'
      : `This run sends up to ${planned} faucet attempts, at least 2 minutes apart. A definite unpaid busy refusal uses a higher nonce; an uncertain result keeps the same nonce. If the result is still unclear, every later run sends one attempt, at least 30 minutes apart (a precaution of this guide, not a FLOP rule).`);
    return outcome('ready', 0);
  }
  if (!resuming) {
    if (st.status === 'refused' && /^\d{1,19}$/.test(String(st.nonce || ''))) {
      const floor = st.refusalKind === 'nonce_reused' ? st.nonceFloor : null;
      nonce = usableNonceFloor(st.nonce, floor) ? nextClaimNonce(st.nonce, floor, d.now()) : null;
    } else {
      nonce = String(BigInt(d.now()));
    }
    if (!nonce) throw Error('No higher 19-digit nonce is available.');
    const history = [...(st.history || []), ...(st.nonce ? [{ nonce: st.nonce, status: st.status, txHash: st.txHash, startedAt: st.startedAt, archivedAt: iso(d.now()) }] : [])].slice(-20);
    d.state = { status: 'pending', nonce, baseline: lastBal.latest.toString(), baselineBlock: lastBal.block, attempts: 0, burstDone: false, notBefore: 0, startedAt: iso(d.now()), history };
    d.writeState(d.state);
  } else if (single) {
    say('This claim gets one faucet attempt per run, at least 30 minutes apart. That minimum is a precaution of this guide, not a rule enforced by FLOP.');
  }

  for (let i = 0; i < planned; i++) {
    if (d.signal?.aborted) return interrupted();
    if (i > 0) {
      const left = (d.state.notBefore || 0) - d.now();
      if (left > 0) await waitFor(left);
      if (d.signal?.aborted) return interrupted();
      if (d.state.status === 'refused' &&
          (d.state.lastReason === BUSY_DETAILS || d.state.lastReason === NONCE_REUSED_DETAILS) &&
          !d.state.everUncertain && !d.state.txHash) {
        const previousNonce = nonce;
        const floor = d.state.refusalKind === 'nonce_reused' ? d.state.nonceFloor : null;
        const higher = usableNonceFloor(previousNonce, floor) ? nextClaimNonce(previousNonce, floor, d.now()) : null;
        if (!higher) { say('No usable higher 19-digit nonce is available. No new request was sent. The claim record is kept.'); return outcome('stopped', 1); }
        nonce = higher;
        const history = [...(d.state.history || []), {
          nonce: previousNonce,
          status: 'refused',
          archivedAt: iso(d.now())
        }].slice(-20);
        save({ status: 'pending', nonce, history,
          proofCheckpoint: null, proofKey: null, refusalKind: undefined, nonceFloor: undefined });
      } else {
        const found = await checkBeforeAttempt();
        if (found?.interrupted || d.signal?.aborted) return interrupted();
        if (found?.error) { say('The chain proof could not be checked. No faucet request was sent. Try again later.'); return outcome('stopped', 1); }
        if (found) return confirm(found);
      }
    }

    const number = (Number(d.state.attempts) || 0) + 1;
    save({ attempts: number, lastAttemptAt: iso(d.now()), notBefore: d.now() + (single || number >= CLAIM_MAX_ATTEMPTS ? CLAIM_COOLDOWN : CLAIM_MIN_WAIT), waitKind: single || number >= CLAIM_MAX_ATTEMPTS ? 'uncertain' : 'between', waitSource: 'guide' });
    say(single ? `One attempt (attempt ${number} for this claim) with nonce ${nonce}...` : `Attempt ${number} of ${CLAIM_MAX_ATTEMPTS} with nonce ${nonce}...`);
    sentRequest = true;
    // Telemetry reuses the /limits read from the start of this run for the first attempt. Later attempts read it again
    // next to the CLI call, so nothing waits for it, and a slow or failed read only leaves the field empty.
    const sentAt = d.now();
    const refresh = i > 0 && d.recordAttempt ? boundedLimits(d) : null;
    const r = await d.runCli(['faucet', 'request', '--nonce', nonce, '--json']);
    const c = classifyClaim(r, d.now());
    if (c.refusalNonce && (c.refusalNonce !== nonce || d.state.everUncertain || (resuming && st.everUncertain === undefined && (Number(st.attempts) || 0) > 0))) {
      c.kind = 'retry';
      c.text = c.nonceReused
        ? 'The faucet says a nonce was already used, but an earlier request of this claim has an uncertain result and may have been accepted. The same nonce is reconciled; no new nonce is created.'
        : 'A previous or mismatched outcome is uncertain; the same nonce must be reconciled.';
      c.nonceReused = false;
    }
    if (d.recordAttempt && c.kind !== 'interrupted' && !d.signal?.aborted) {
      const fresh = refresh ? await refresh : null;
      const src = fresh?.faucet ? fresh : limits;
      try {
        d.recordAttempt(attemptRecord({ r, c, now: sentAt, attempt: number, nonce, pendingGrants: src?.faucet?.pendingGrants, pendingSource: fresh?.faucet ? 'refresh' : 'run_start', faucetStatus: src?.faucet?.status, durationMs: d.now() - sentAt }));
      } catch { /* telemetry must never change the claim */ }
    }

    if (c.kind === 'success') {
      say(`The faucet answered: ${clean(c.ok.amount, 20)} FLOP, its own transfer status: ${clean(c.ok.transfer || 'unconfirmed', 20)}, tx ${c.ok.tx_hash}`);
      say('Checking the transfer on the blockchain...');
      save({ status: 'included', proofCheckpoint: null, txHash: c.ok.tx_hash, cliTransfer: clean(c.ok.transfer || 'unconfirmed', 20) });
      return confirm();
    }
    if (c.kind === 'interrupted' || d.signal?.aborted) return interrupted();

    if (c.kind === 'stop') {
      // A stop ends the first round of attempts. Without a time from the faucet, a rate limit (HTTP 429) uses the cooldown.
      const waitMs = c.serverWait ? Math.max(c.serverWait, CLAIM_MIN_WAIT) : (c.rate ? CLAIM_COOLDOWN : CLAIM_MIN_WAIT);
      const until = d.now() + waitMs;
      save({
        ...(c.keep === 'refuse' ? { status: 'refused' } : {}),
        notBefore: until, lastReason: c.details, burstDone: true,
        waitKind: c.keep === 'refuse' ? 'refused' : 'limit', waitSource: c.serverWait ? 'server' : 'guide', limit: c.limit,
        refusalKind: c.nonceReused ? 'nonce_reused' : undefined, nonceFloor: c.nonceReused ? c.nonceFloor : undefined,
      });
      say('Claim not completed.');
      say(c.text);
      if (c.why) say(c.why);
      if (c.details) say('Details: ' + c.details);
      if (c.message) say('CLI message: ' + c.message);
      if (c.why && c.keep !== 'refuse') {
        say(c.serverWait
          ? `The faucet asks you to wait ${Math.ceil(c.serverWait / 60000)} minutes.`
          : 'The faucet did not say how long to wait, so the time below is only this guide\'s own minimum, not a time promised by the faucet.');
      }
      if (c.nonceReused && !usableNonceFloor(nonce, c.nonceFloor)) {
        say('The nonce floor in the faucet answer does not fit this claim, so no new nonce is created automatically.');
      } else if (c.keep === 'refuse' &&
          (c.details === BUSY_DETAILS || c.nonceReused) &&
          c.refusalNonce === nonce &&
          !d.state.everUncertain &&
          i < planned - 1 &&
          waitMs <= CLAIM_MAX_AUTO_WAIT) {
        say(c.nonceReused
          ? `The faucet says this nonce was already used. Nothing was paid. The next attempt will use a higher nonce${c.nonceFloor ? ' (above ' + clean(c.nonceFloor, 20) + ')' : ''}.`
          : 'Faucet queue full. Nothing was paid. The next attempt will use a higher nonce.');
        continue;
      }
      say(c.keep === 'refuse'
        ? `Stopped. The nonce stays in your record. A fresh claim needs your explicit request after ${utc(until)}: bash scripts/agent.sh claim new`
        : `Stopped without retrying. The claim record is kept. Try again after ${utc(until)}.`);
      return outcome('stopped', 1);
    }

    save({ everUncertain: true });
    say(c.text);
    if (c.details) say('Details: ' + c.details);
    if (c.message) say('CLI message: ' + c.message);
    if (i === planned - 1) {
      // The last attempt of this run was unclear: at least 30 minutes before the next one, longer if the faucet asks.
      const waitMs = Math.max(c.serverWait || 0, CLAIM_COOLDOWN);
      save({ notBefore: d.now() + waitMs, lastReason: c.details, burstDone: true, waitKind: 'uncertain', waitSource: (c.serverWait || 0) > CLAIM_COOLDOWN ? 'server' : 'guide', limit: null });
      say(single
        ? `This single attempt was unclear too. Your claim record is kept (nonce ${nonce}). No new nonce was created.`
        : `The result is still uncertain after ${number} attempts. Your claim record is kept (nonce ${nonce}). No new nonce was created.`);
      say(`The next faucet attempt for this claim is allowed after ${utc(d.now() + waitMs)} (in ${duration(waitMs)}). Every later run sends one attempt, and the blockchain is searched for the funding first.`);
      say('The 30 minute minimum is a precaution set by this guide, not a rule enforced by FLOP. A longer wait that the faucet asks for is obeyed.');
      return outcome('exhausted', 1);
    }
    const waitMs = Math.max(c.serverWait || 0, CLAIM_MIN_WAIT);
    if (waitMs > CLAIM_MAX_AUTO_WAIT) {
      save({ notBefore: d.now() + waitMs, lastReason: c.details, burstDone: true, waitKind: 'uncertain', waitSource: 'server', limit: null });
      say(`The faucet asks for a longer wait. Your claim record is kept. Run the claim command again after ${utc(d.now() + waitMs)}.`);
      return outcome('waiting', 1);
    }
    save({ notBefore: d.now() + waitMs, lastReason: c.details, waitKind: 'between', waitSource: c.serverWait > CLAIM_MIN_WAIT ? 'server' : 'guide' });
  }
  return outcome('exhausted', 1);
}

const sleepWithDots = (ms, signal) => new Promise((resolve) => {
  const end = Date.now() + ms;
  let timer;
  const finish = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', finish); resolve(); };
  const tick = () => {
    const rest = end - Date.now();
    if (rest <= 0) return finish();
    if (ms > 30000) {
      process.stdout.write(`Retry wait: ${Math.ceil(rest / 1000)} seconds remaining.\n`);
    }
    timer = setTimeout(tick, Math.min(15000, rest));
  };
  if (signal) { if (signal.aborted) return finish(); signal.addEventListener('abort', finish, { once: true }); }
  tick();
});

const claimDeps = (addr, stop, args) => ({
  signal: stop.signal,
  allowNew: args[0] === 'new',
  log: (m) => log(m),
  now: () => Date.now(),
  sleep: sleepWithDots,
  readState: () => readJson('claim.json'),
  writeState: (v) => writeJson('claim.json', v),
  recordAttempt: appendTelemetry,
  fetchLimits: async () => { const r = await fetchJson(FAUCET + '/limits', 'The faucet'); if (!r.ok || !r.json) throw Error('no limits'); return r.json; },
  withClaimApi: (fn) => withApi(fn, stop.signal),
  getBalance: (api) => api ? abortable(balances(api, addr), stop.signal) : withApi((a) => abortable(balances(a, addr), stop.signal), stop.signal),
  proveTransfer: (o, api) => api ? proveTransfer(api, { to: addr, hint: explorerTxBlock, ...o }) : withApi((a) => proveTransfer(a, { to: addr, hint: explorerTxBlock, ...o }), stop.signal),
});

// Runs before the YES question and the password. It sends nothing and needs no password: it looks for funds that
// already arrived, then stops with the reason and the remaining time when a wait applies. Exit code 3 means handled.
async function claimCheck(args = []) {
  const addr = walletAddress();
  const stop = interruptible();
  let result;
  try {
    result = await claimFlow({ ...claimDeps(addr, stop, args), precheck: true, runCli: async () => { throw Error('The early check never sends a request.'); } });
  } finally {
    stop.release();
  }
  process.exitCode = result.outcome === 'ready' ? 0 : result.exitCode === 130 ? 130 : 3;
}

async function claim(args = []) {
  const addr = walletAddress();
  const stop = interruptible();
  let result;
  try {
    log('Unlocking wallet...');
    await unlock(process.env.FLOP_PW);
    result = await claimFlow({ ...claimDeps(addr, stop, args), runCli: (a) => runCli(a, { timeoutMs: CLAIM_CLI_TIMEOUT, signal: stop.signal }) });
  } finally {
    delete process.env.FLOP_PW;
    stop.release();
  }
  log();
  await showBalance().catch(() => log('Could not read your balance right now. Run: bash scripts/agent.sh balance'));
  process.exitCode = result.exitCode;
}

// Marks an unfinished claim as handled by hand. The nonce moves to the history list, it is not deleted.
function forgetClaim() {
  const st = readJson('claim.json');
  if (!st || !['pending', 'included'].includes(st.status)) { log('No unfinished local claim.'); return; }
  const history = [...(st.history || []), { nonce: st.nonce, status: st.status, txHash: st.txHash, startedAt: st.startedAt, archivedAt: iso(Date.now()), note: 'marked as handled by hand' }].slice(-20);
  writeJson('claim.json', { status: 'idle', notBefore: Date.now() + 60000, history });
  log('Local claim marker cleared. The old nonce is kept in the history list. The server claim was not changed.');
}

// Miners

const getTensormesh = () => M.tensormeshMiners({ fetchJson, url: TENSORMESH_URL });
const getTayadesu = () => M.tayadesuMiners({ fetchJson, minersUrl: MINERS_URL, liveUrl: LIVE_URL });

// Only the miner, endpoint and model of an answer are used, and only to put a listed miner first. Commands are ignored.
async function getHint(source, model, flop) {
  const q = new URLSearchParams({ model, flop, maxTokens: String(MAX_TOKENS) });
  if (source === 'tensormesh') {
    const r = await fetchJson(`${TENSORMESH_PICK_URL}?${q}`, 'The TensorMesh service');
    if (!r.ok || !r.json || typeof r.json.miner !== 'string') return null;
    return { miner: r.json.miner, endpoint: r.json.endpoint, model: r.json.model };
  }
  const r = await fetchJson(`${PICK_URL}?${q}`, 'The community miner service');
  if (!r.ok || !r.json) throw Error(clean(r.json?.message || r.json?.error || r.text, 300) || 'HTTP ' + r.status);
  const j = r.json;
  if (j.model !== model || Number(j.max_flop) !== Number(flop)) return null;
  return { miner: j.miner, endpoint: j.endpoint, model: j.model };
}

// Reads the wallet balance for the miner list. A missing wallet or a slow RPC only means the list has no balance column.
async function readBalanceForList() {
  let addr;
  try { addr = walletAddress(); } catch { return { note: 'No wallet yet, so the list cannot say what you can use. Run: bash scripts/agent.sh wallet' }; }
  try {
    const free = await withApi(async (api) => (await balances(api, addr)).finalized, undefined, 'Reading your wallet balance from the chain...');
    return { addr, free };
  } catch (e) { return { addr, note: 'The balance could not be read right now (' + clean(e.message, 80) + '), so the list cannot say what you can use.' }; }
}

// What a balance allows for one listed miner, in plain words, and the command that uses it.
function usability(free, c, kind) {
  if (free === undefined) return { ok: null, text: 'balance unknown' };
  if (kind === 'tensormesh') {
    const escrow = free < M.REGULAR_MIN ? M.STARTER : M.REGULAR_MIN;
    if (c.min > escrow) return { ok: false, text: `needs a larger balance: its minimum is ${fmt(c.min)} FLOP, you can use at most ${fmt(escrow)} FLOP now` };
    const need = escrow + M.FEE_RESERVE;
    return free >= need ? { ok: true, text: `usable now, escrow ${fmt(escrow)} FLOP` } : { ok: false, text: `needs at least ${fmt(need)} FLOP, you have ${fmt(free)}` };
  }
  if (c.busy) return { ok: false, text: 'busy right now' };
  if (c.min === null) return { ok: false, text: 'minimum unknown' };
  const need = c.min + M.FEE_RESERVE;
  return free >= need ? { ok: true, text: `usable now, escrow ${fmt(c.min)} FLOP` } : { ok: false, text: `needs at least ${fmt(need)} FLOP, you have ${fmt(free)}` };
}

async function showMiners(args = []) {
  const all = args.includes('--all');
  const bal = await readBalanceForList();
  const free = bal.free;
  log();
  if (free !== undefined) {
    log(`Your balance: ${fmt(free)} FLOP (finalized)`);
    log(`  Starter session (escrow ${fmt(M.STARTER)} FLOP): ${free >= M.STARTER + M.FEE_RESERVE ? 'available' : `not yet, needs at least ${fmt(M.STARTER + M.FEE_RESERVE)} FLOP`}`);
    log(`  Regular session (escrow ${fmt(M.REGULAR_MIN)} FLOP or more): ${free >= M.REGULAR_MIN + M.FEE_RESERVE ? 'available' : `not yet, needs at least ${fmt(M.REGULAR_MIN + M.FEE_RESERVE)} FLOP`}`);
  } else log(bal.note);
  log('Fees: about ' + fmt(M.OPEN_FEE_ESTIMATE) + ' FLOP to open a channel; ' + fmt(M.FEE_RESERVE) + ' FLOP always stay in the wallet.\n');
  progress('Reading the miner lists (TensorMesh and the community list)...');
  const [tm, ty] = await Promise.allSettled([getTensormesh(), getTayadesu()]);
  const cmd = (model, c) => `bash scripts/agent.sh run ${model} --miner ${c.miner}`;
  let usable = 0;
  if (tm.status === 'fulfilled') {
    log(`\n${M.LABEL.tensormesh}. Only miners that pass the checks are counted.\n`);
    const by = {};
    for (const c of tm.value.candidates) (by[c.model] = by[c.model] || []).push(c);
    for (const [model, list] of Object.entries(by).sort()) {
      list.sort((a, b) => (a.min < b.min ? -1 : a.min > b.min ? 1 : a.name.localeCompare(b.name)));
      const okCount = list.filter((c) => usability(free, c, 'tensormesh').ok).length;
      usable += okCount;
      log(`${model}: ${list.length} ready, smallest escrow ${fmt(list[0].min)} FLOP${free !== undefined ? `, ${okCount} usable with your balance` : ''}`);
      for (const c of (all ? list : list.slice(0, 5))) {
        const u = usability(free, c, 'tensormesh');
        log(`    ${c.name.padEnd(10)} ${c.miner}  min ${fmt(c.min)} FLOP  ${u.ok === null ? '' : u.ok ? 'OK: ' : 'no: '}${u.text}`);
        if (u.ok) log(`        choose it: ${cmd(model, c)}`);
      }
      if (!all && list.length > 5) log(`    ... ${list.length - 5} more (bash scripts/agent.sh miners --all)`);
    }
    log(`(${tm.value.notReady} not ready, ${tm.value.rejected} rejected by the checks, list updated ${tm.value.updatedAt})`);
  } else log('\nTensorMesh list: ' + clean(tm.reason.message, 160));
  if (ty.status === 'fulfilled') {
    log(`\n${M.LABEL.tayadesu}. Only miners that appear in both of its lists are shown.\n`);
    for (const c of ty.value.candidates.sort((a, b) => a.model.localeCompare(b.model) || a.waiting - b.waiting)) {
      const u = usability(free, c, 'tayadesu');
      if (u.ok) usable++;
      log(`${c.model.padEnd(18)} ${c.name.padEnd(5)} ${c.miner}  min ${c.min === null ? '?' : fmt(c.min)} FLOP  waiting ${c.waiting}  running ${c.load}${c.busy ? '  BUSY' : ''}  ${u.ok === null ? '' : u.ok ? 'OK: ' : 'no: '}${u.text}`);
      if (u.ok) log(`        choose it: ${cmd(c.model, c)}`);
    }
  } else log('\nTayadesu list: ' + clean(ty.reason.message, 160));
  log('\nNext step:');
  if (free === undefined) log('  Run: bash scripts/agent.sh run   (it picks a miner and shows the plan before anything is spent)');
  else if (!usable) log(free < M.STARTER + M.FEE_RESERVE ? '  Your balance is below the smallest session. Run: bash scripts/agent.sh claim' : '  No listed miner fits your balance right now. Run: bash scripts/agent.sh run   (it explains why) or try again in a few minutes.');
  else log('  Run: bash scripts/agent.sh run   to let the guide choose, or copy a "choose it" command above to use that miner.\n  Either way the plan is shown first and nothing is spent until you type YES.');
}

// Session plan

// `run [MODEL] [--miner ADDRESS [--endpoint https://HOST]]`. The model and the miner only narrow the choice; every check
// (current lists, price, chain records, balance) still runs for the miner that is chosen.
function parsePlanArgs(input) {
  const args = Array.isArray(input) ? input : (input ? [input] : []);
  const out = { model: undefined, miner: null, endpoint: null };
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const m = /^(--miner|--endpoint)(?:=(.*))?$/.exec(a);
    if (m) {
      const value = m[2] !== undefined ? m[2] : args[++i];
      const key = m[1] === '--miner' ? 'miner' : 'endpoint';
      if (value === undefined || value === '' || String(value).startsWith('--')) throw Error(`${m[1]} needs a value.`);
      if (out[key]) throw Error(`${m[1]} was given twice.`);
      out[key] = String(value);
    } else if (a.startsWith('--')) throw Error(`Unknown option ${clean(a, 40)}. Usage: bash scripts/agent.sh run [MODEL] [--miner ADDRESS [--endpoint https://HOST]]`);
    else if (out.model !== undefined) throw Error('Only one model name can be given. Usage: bash scripts/agent.sh run [MODEL] [--miner ADDRESS [--endpoint https://HOST]]');
    else out.model = a.toLowerCase();
  }
  if (out.model && !MODEL_RE.test(out.model)) throw Error('Invalid model name.');
  if (out.miner) {
    const n = normalize(out.miner);
    if (!n) throw Error('The miner address is not a valid FLOP address.');
    out.miner = n;
  }
  if (out.endpoint) {
    if (!out.miner) throw Error('--endpoint can only be used together with --miner.');
    if (!endpointOk(out.endpoint)) throw Error('The endpoint must be an https address without a path, for example https://edge-18.f.tensormesh.app');
  }
  return out;
}

async function plan(input) {
  const addr = walletAddress();
  const { model, miner: minerArg, endpoint: endpointArg } = parsePlanArgs(input);
  const s = readJson('session.json');
  if (s && (s.status === 'running' || s.status === 'uncertain')) {
    log('A previous session has no final result yet. Checking it first (read only).\n');
    if (!(await inspectSession(s, { write: true })).cleared) { process.exitCode = 2; return; }
    log();
  }
  progress('Reading your wallet balance from the chain...');
  await withApi(async (api) => {
    const bal = await balances(api, addr);
    const free = bal.finalized;
    const ed = BigInt(api.consts.balances.existentialDeposit.toString());
    log('Wallet:', addr);
    log('Balance:', fmt(free), 'FLOP (finalized)');
    progress(minerArg ? `Checking the miner you chose (${minerArg}): current lists, price, availability and chain records...` : 'Choosing a miner: reading the miner lists and checking the chain records...');
    const sel = await M.selectSession({
      free, modelArg: model, minerArg, endpointArg, getTensormesh, getTayadesu, getHint, verify: (c, e) => M.verifyOnChain(api, c, e),
    });
    const skipped = () => sel.notes.forEach((n) => log('  Note: ' + n));
    if (sel.stop) { log('\nNo session was opened. Nothing was spent.\n' + sel.stop); skipped(); process.exitCode = 2; return; }
    const after = free - sel.escrow - M.OPEN_FEE_ESTIMATE;
    if (after < ed) { log(`\nNo session was opened. Nothing was spent.\nAfter the escrow and fees less than the ${fmt(ed)} FLOP existential deposit would be left.`); process.exitCode = 2; return; }
    const c = sel.pick;
    log('\nProposed session');
    log('  Source:        ', M.LABEL[sel.source]);
    log('  Type:          ', sel.kind === 'starter' ? 'Starter session (for wallets under 3.5 FLOP)' : 'Regular session');
    log('  Model:         ', c.model);
    log('  Miner:         ', c.miner, `(${c.name})${minerArg ? ', chosen by you' : ''}`);
    log('  Endpoint:      ', c.endpoint);
    log('  Escrow:        ', fmt(sel.escrow), 'FLOP (paid out in full when the session settles)');
    log('  Fees:          ', `about ${fmt(M.OPEN_FEE_ESTIMATE)} FLOP for opening the channel. A refused session cost about 0.025 FLOP in fees in a live test.`);
    log('  Balance after: ', `about ${fmt(after)} FLOP. At least ${fmt(M.FEE_RESERVE)} FLOP must stay free, and the chain keeps ${fmt(ed)} FLOP as existential deposit.`);
    log('  Checked on chain:', 'the miner is registered, active and calibrated' + (c.modelHash ? ', and the model hash is registered and verified' : '') + (sel.check && sel.check.chainMin !== null ? `. The chain minimum escrow for this miner is ${fmt(sel.check.chainMin)} FLOP.` : '.'));
    if (sel.warning) log('  Warning:       ', sel.warning);
    skipped();
    writeJson('plan.json', {
      createdAt: Date.now(), wallet: addr, kind: sel.kind, source: sel.source, name: c.name, model: c.model, modelHash: c.modelHash || null,
      miner: c.miner, endpoint: c.endpoint, escrow: fmt(sel.escrow), escrowRaw: sel.escrow.toString(),
    });
    log(`\nNext: bash scripts/agent.sh run${model ? ' ' + model : ''}${minerArg ? ' --miner ' + minerArg + (endpointArg ? ' --endpoint ' + endpointArg : '') : ''}  (asks for your question and a YES before anything is spent)`);
  }, undefined, 'Connecting to the FLOP Testnet RPC (up to 30 seconds)...');
}

// Looking at a session whose result is unclear. Without write it changes nothing on disk, so it is safe while another command runs.

async function inspectSession(s, { write }) {
  const addr = walletAddress();
  if (!Number.isSafeInteger(s.startBlock) || s.startBlock < 0) throw Error('Session start block is invalid. No new payment is allowed.');
  const canSave = write || (process.env.GUIDE_STATUS_CHECKPOINT === '1' && process.env.GUIDE_LOCK_HELD !== '1');
  const key = JSON.stringify([addr, s.startBlock, s.startedAt || null, s.startNonce ?? null, s.finishedBlock ?? null, s.finishedHead ?? null, s.plan?.miner || null]);
  let cp = canSave ? (readJson('session-checkpoint.json') || {}) : {};
  if (cp.key !== key) cp = { key };
  if (Number.isSafeInteger(s.openBlock) && s.openBlock >= s.startBlock) cp.openBlock = s.openBlock;
  let active = true;
  const started = Date.now();
  const beat = setInterval(() => progress(`Checking session: ${Math.floor((Date.now() - started) / 1000)} seconds elapsed. No new payment is being made.`), 15000);
  const save = (patch) => {
    if (!active) throw Error('Session check ended.');
    Object.assign(cp, patch);
    if (canSave) writeJson('session-checkpoint.json', cp);
  };
  const persist = (data) => { if (canSave && active) writeJson('session.json', data); };
  const job = withApi(async (api) => {
    const fin = await CH.finalizedNumber(api);
    if (s.endUnknown && s.stoppedAt && s.status === 'uncertain' && !s.channel && canSave) {
      progress('Recording a conservative post-stop inclusion boundary...');
      const head = (await api.rpc.chain.getHeader()).number.toNumber();
      if (Number.isSafeInteger(head) && head >= fin && head >= s.startBlock) {
        s = { ...s, finishedBlock: fin, finishedHead: head, endUnknown: false };
        persist(s);
      }
    }
    const bound = !s.endUnknown && Number.isSafeInteger(s.finishedBlock) ? CH.inclusionBound(s) : NaN;
    const ids = new Set(s.channel ? [String(s.channel).toLowerCase()] : cp.channel ? [cp.channel] : []);
    if (!ids.size && Number.isSafeInteger(s.startNonce) && s.startAlive) {
      try {
        const hit = await CH.discoverChannel(api, addr, s, { fin: Number.isSafeInteger(bound) ? Math.min(fin, bound) : fin, checkpoint: cp, save, progress });
        if (hit) {
          save({ channel: hit.id, openBlock: hit.block });
          ids.add(hit.id);
          persist({ ...s, status: 'uncertain', channel: hit.id, openBlock: hit.block });
          progress(`Payment channel found in finalized block ${hit.block}: ${hit.id}`);
        }
      } catch (e) { if (!active) throw e; log('Fast channel lookup incomplete: ' + clean(e.message, 120)); log('Run status again to resume the saved lookup. No new payment was started.'); return { cleared: false, reports: [] }; }
    }
    if (!ids.size && !s.endUnknown && Number.isSafeInteger(s.finishedBlock) && s.status !== 'running') {
      // Fast, read only evidence from the wallet's account nonce. It needs a few requests, not a scan of every block.
      progress('Checking whether this wallet signed anything since the run started (account nonce, a few requests)...');
      const ev = await CH.walletEvidence(api, addr, { startBlock: s.startBlock, startNonce: s.startNonce, startAlive: s.startAlive, finishedBlock: s.finishedBlock, finishedHead: s.finishedHead, progress });
      if (ev.verdict === 'none') {
        const note = ev.blocks.length ? ` The ${ev.blocks.length} transaction block(s) of this wallet in that time opened no channel.` : '';
        log(`No channel was opened. The wallet's nonce is ${ev.nonceNow} at finalized block ${ev.finalized}${ev.blocks.length ? '' : ', the same as at the start'}, no transaction of this wallet is waiting, and the last block where a transaction of this run could still be included has passed.${note}`);
        log('This is read from the blockchain account nonce, not from the CLI answer or the balance.');
        persist({ ...s, status: 'not_opened', proof: { method: 'account-nonce', nonceStart: ev.nonceStart, nonceNow: ev.nonceNow, finalized: ev.finalized, checkedAt: new Date().toISOString() } });
        log(write ? 'You can start again. The next run asks for your confirmation again.' : 'The next run command clears the old record and asks for your confirmation again.');
        return { cleared: true, reports: [], proof: ev };
      }
      if (ev.verdict === 'pending') {
        log('A transaction of this wallet is still waiting to be included, so a channel may still open. Wait a few minutes and run: bash scripts/agent.sh status');
        return { cleared: false, reports: [] };
      }
      if (ev.verdict === 'early') {
        log(`No transaction of this wallet is on chain yet, but a late one is still possible for about ${ev.waitBlocks} more blocks (blocks are about one second apart). Wait and run: bash scripts/agent.sh status`);
        return { cleared: false, reports: [] };
      }
      if (ev.verdict === 'channels') ev.channels.forEach((c) => ids.add(c));
      else log(`The fast check could not be completed${ev.reason ? ' (' + ev.reason + ')' : ''}. Falling back to reading blocks one by one in bounded batches.`);
    }
    if (!ids.size) {
      // One run opens one channel, so the scan covers the run itself plus a margin for a late transaction.
      const to = Math.min(fin, !s.endUnknown && Number.isSafeInteger(s.finishedBlock) && Number.isSafeInteger(bound) ? bound : fin);
      log(`Looking for channels opened by your wallet in blocks ${s.startBlock} to ${to}...`);
      for (let i = Math.max(s.startBlock, cp.scanNext || s.startBlock); i <= to && !ids.size && active; i += 2) {
        progress(`Reading finalized blocks ${i}–${Math.min(i + 1, to)} of ${to}...`);
        const batch = Array.from({ length: Math.min(2, to - i + 1) }, (_, j) => i + j);
        const found = await Promise.all(batch.map(async (n) => (await CH.blockEvents(api, n))
          .filter((e) => e.section === 'computeChannel' && ['ForceOpenRequested', 'ChannelOpened', 'OfferAccepted'].includes(e.method) && normalize(e.data.agent) === addr && hex64(e.data.channelId))
          .map((e) => String(e.data.channelId).toLowerCase())));
        found.flat().forEach((c) => ids.add(c));
        // Never advance the cursor past a hit without saving that hit.
        if (ids.size === 1) { const channel = [...ids][0]; save({ channel, scanNext: i + batch.length }); persist({ ...s, status: 'uncertain', channel }); }
        else if (!ids.size) save({ scanNext: i + batch.length });
      }
    }
    if (!ids.size) {
      const safeAfter = Number.isSafeInteger(bound) ? bound : Infinity;
      if (fin < safeAfter) {
        log('No channel found yet, but a late transaction is still possible. Run: bash scripts/agent.sh status');
        return { cleared: false, reports: [] };
      }
      log('No channel was found in the scanned blocks. This does not prove that no transaction can be included later. The session remains unresolved; do not start another payment.');
      return { cleared: false, reports: [] };
    }
    if (ids.size !== 1) { log('Multiple channel candidates found; session remains unresolved.'); return { cleared: false, reports: [] }; }
    const reports = [];
    for (const id of ids) {
      progress(`Reading finalized channel ${id}...`);
      const h = await api.rpc.chain.getBlockHash(fin);
      const at = await api.at(h);
      const ch = CH.readChannel(await at.query.computeChannel.channels(id));
      if (!ch || normalize(ch.agent) !== addr || (s.plan?.miner && normalize(ch.miner) !== s.plan.miner) || (s.plan?.modelHash && String(ch.modelHash).toLowerCase() !== String(s.plan.modelHash).toLowerCase()) || (s.plan?.escrow && ch.escrow !== parseFlop(s.plan.escrow))) {
        log('Channel identity could not be verified. Session remains unresolved.');
        return { cleared: false, reports: [] };
      }
      const r = { id, found: true, state: ch.state, escrow: ch.escrow, channel: ch, finalized: fin, events: [], fees: null, refunded: null, terminal: null, openBlock: cp.openBlock ?? null, foreign: false, scanned: null };
      log(`Channel ${id}`);
      log(`  State on chain: ${ch.state} (finalized block ${fin})`);
      if (ch.state === 'Closed') {
        // Use exact closing extrinsic, not the mere existence of a Closed state.
        const closeCp = cp.closeId === id ? cp : {};
        if (cp.closeId !== id) save({ closeId: id, close: null });
        const close = await CH.locateClosure(api, id, addr, { from: s.startBlock, fin, checkpoint: closeCp, save, progress });
        if (close) {
          r.terminal = close.terminal;
          if (Number.isSafeInteger(cp.openBlock)) {
            const openEvents = await CH.blockEvents(api, cp.openBlock);
            const indexes = new Set(openEvents.filter(e => e.section === 'computeChannel' && String(e.data?.channelId).toLowerCase() === id).map(e => e.idx));
            r.fees = openEvents.filter(e => e.section === 'transactionPayment' && e.method === 'TransactionFeePaid' && indexes.has(e.idx) && normalize(e.data.who) === addr).reduce((sum,e) => sum + rawNum(e.data.actualFee), 0n);
            log('Verified opening transaction fees:', fmt(r.fees), 'FLOP');
          }
          if (close.terminal.data.refunded !== undefined) r.refunded = rawNum(close.terminal.data.refunded);
          if (close.terminal.method === 'Settled') {
            const v = await evaluate(api, close.found, close.tx, addr);
            if (v.channel?.id !== id || (s.tx && s.tx.toLowerCase() !== close.tx.toLowerCase())) { log('Settlement identity mismatch. No new payment is allowed.'); return { cleared: false, reports: [] }; }
            report(v);
            if (!v.verified) return { cleared: false, reports: [] };
            const previous = readJson('last-session.json');
            const captured = previous?.channel === id && previous?.settle_tx === close.tx && previous?.replyCaptured === true;
            log('Inference reply:', captured ? 'Captured by official CLI.' : 'Not captured; chain settlement is verified independently.');
            const receipt = { ...(previous?.channel === id ? previous : {}), ...s.plan, wallet: addr, startBlock: s.startBlock, channel: id, settle_tx: close.tx, settlementBlock: close.found.number, cooperative: v.channel.cooperative, replyCaptured: captured, voucherVerified: true, savedAt: new Date().toISOString() };
            if (canSave && active) { writeJson('last-session.json', receipt); persist({ ...s, status: 'settled', channel: id, tx: close.tx, settlementBlock: close.found.number }); }
            reports.push(r);
            return { cleared: true, reports, verified: true };
          }
          CH.printChannelReport(r, log);
        } else {
          // Historical storage might be unavailable or start state already closed.
          // Do not mistake a bare Closed state for voucher issuance.
          log('Closing transaction not located. Settlement/voucher result remains unverified.');
          return { cleared: false, reports: [r] };
        }
      }
      reports.push(r);
    }
    if (reports.every((r) => r.state === 'Closed')) {
      persist({ ...s, status: 'closed', channel: reports[0].id });
      log('\nThe channel is closed, so the escrow was either paid out or refunded.');
      log(write ? 'You can start again. The next run asks for your confirmation again.' : 'The next run command clears the old record and asks for your confirmation again.');
      return { cleared: true, reports };
    }
    persist({ ...s, status: 'uncertain', channel: reports[0].id });
    log('\nThe channel is not closed yet. Do not start another session.');
    const need = CH.describeNeed(reports[0].channel, fin);
    log(need.text);
    if (need.action === 'wait') log('Wait, then run: bash scripts/agent.sh status');
    else if (need.action !== 'none') log('You can complete it now with: bash scripts/agent.sh recover');
    return { cleared: false, reports, need };
  }, undefined, 'Connecting to FLOP Testnet for session verification...');
  try { return await bounded(job, 180000, 'Session verification'); }
  catch (e) { log('Session verification incomplete: ' + clean(e.message, 200)); log('Saved evidence is preserved. Run status again to resume; no new payment was started.'); return { cleared: false, reports: [] }; }
  finally { active = false; clearInterval(beat); }
}

// The status command: read only and safe while another guide command is running.
async function statusCommand() {
  const s = readJson('session.json');
  if (process.env.GUIDE_LOCK_HELD === '1') log('Another guide command is running right now (probably a session). This is a read only view.\n');
  if (!s || !['running', 'uncertain'].includes(s.status)) {
    if (s?.status === 'settled' && hex64(s.tx) && Number.isSafeInteger(s.settlementBlock)) {
      const verified = await visibleRead(() => verifyTx({ tx: s.tx, block: s.settlementBlock, wallet: walletAddress() }), 90000, 'Settlement verification');
      if (!verified.verified) process.exitCode = 3;
      const receipt = readJson('last-session.json');
      log('Inference reply:', receipt?.replyCaptured ? 'Captured by official CLI.' : 'Not captured.');
    } else log('No session is waiting for a result.');
  } else {
    if (process.env.GUIDE_LOCK_HELD === '1') { log('Local session state:', s.status, s.channel || '(channel not known yet)'); return; }
    const result = await inspectSession(s, { write: false });
    if (!result.cleared) process.exitCode = 3;
  }
  const l = readJson('last-session.json');
  if (l) log('\nLast saved session:', l.settle_tx);
}

// Recovery. These are the documented, permissionless calls: expire_force_open for a PendingAck channel after its ack
// deadline, timeout for an Open channel after its maximum duration, and finalize for a force settled channel after
// its challenge window. Nothing else is ever sent.

const RECOVER_CALLS = {
  expire_force_open: { call: 'expireForceOpen', expect: 'computeChannel.ForceOpenExpired' },
  timeout: { call: 'timeout', expect: 'computeChannel.TimedOutRefunded' },
  finalize: { call: 'finalize', expect: null },
};

async function recoverPlan(channelArg) {
  const addr = walletAddress();
  const s = readJson('session.json');
  const id = String(channelArg || (s && s.channel) || '').toLowerCase();
  if (!hex64(id)) throw Error('No channel to recover. Run: bash scripts/agent.sh status');
  await withApi(async (api) => {
    const ch = CH.readChannel(await retry(() => api.query.computeChannel.channels(id)));
    if (!ch) throw Error('That channel does not exist on chain.');
    if (normalize(ch.agent) !== addr) throw Error('That channel does not belong to your wallet.');
    const fin = await CH.finalizedNumber(api);
    const need = CH.describeNeed(ch, fin);
    log('Channel:', id);
    log('State:  ', ch.state, `(finalized block ${fin})`);
    log('Escrow: ', fmt(ch.escrow), 'FLOP');
    log(need.text);
    if (!RECOVER_CALLS[need.action]) { process.exitCode = 2; return; }
    const spec = RECOVER_CALLS[need.action];
    const info = await api.tx.computeChannel[spec.call](id).paymentInfo(addr);
    const fee = BigInt(info.partialFee.toString());
    const b = await balances(api, addr);
    const ed = BigInt(api.consts.balances.existentialDeposit.toString());
    log('Call:   ', `computeChannel.${spec.call}(channel), permissionless, documented by FLOP`);
    log('Estimated fee:', fmt(fee), 'FLOP. The fee is not refunded.');
    if (b.finalized < fee * 2n + ed) { log('The balance is too low to pay this fee safely. Nothing was sent.'); process.exitCode = 2; return; }
    writeJson('recover.json', { createdAt: Date.now(), wallet: addr, channel: id, action: need.action });
  });
}

async function recoverRun() {
  const addr = walletAddress();
  const p = readJson('recover.json');
  if (!p || p.wallet !== addr || !hex64(p.channel) || !RECOVER_CALLS[p.action] || Date.now() - p.createdAt > 15 * 60000) throw Error('The recovery proposal is missing or older than 15 minutes. Run: bash scripts/agent.sh recover');
  const pair = await unlock(process.env.FLOP_PW);
  removeFile('recover.json');
  await withApi(async (api) => {
    const ch = CH.readChannel(await retry(() => api.query.computeChannel.channels(p.channel)));
    const need = CH.describeNeed(ch, await CH.finalizedNumber(api));
    if (need.action !== p.action) { log('The channel changed since the proposal. Nothing was sent.'); log(need.text); process.exitCode = 2; return; }
    const spec = RECOVER_CALLS[p.action];
    log(`Sending computeChannel.${spec.call} once. Waiting for finality, this can take a minute.`);
    let result;
    if (p.action === 'finalize') {
      const r = await runCli(['channel', 'finalize', p.channel, '--json'], { env: { FLOP_RPC_TIMEOUT_MS: String(cliRpcTimeoutMs()) } });
      result = r.code === 0 ? { ok: true } : { ok: false, uncertain: true, message: clean(r.stderr || r.stdout, 600) };
    } else {
      result = await CH.submitExtrinsic(api, api.tx.computeChannel[spec.call](p.channel), pair, { expect: spec.expect });
    }
    log(result.ok ? 'The chain accepted the call.' : 'The call was not confirmed: ' + result.message);
    const after = CH.readChannel(await retry(() => api.query.computeChannel.channels(p.channel)));
    log('Channel state now:', after ? after.state : 'Missing');
    const s = readJson('session.json');
    if (after && after.state === 'Closed' && s && s.channel === p.channel) writeJson('session.json', { ...s, status: 'closed' });
    if (!result.ok || (after && after.state !== 'Closed' && p.action !== 'finalize')) process.exitCode = 1;
    if (after && after.state === 'Closed') {
      const r = await CH.channelReport(api, p.channel, addr, { from: s && s.startBlock });
      CH.printChannelReport(r, log);
    }
  });
}

// Settlement and voucher verification

async function scanBlock(api, tx, n) {
  const block = await retry(async () => api.rpc.chain.getBlock(await api.rpc.chain.getBlockHash(n)));
  const idx = block.block.extrinsics.findIndex((x) => x.hash.toHex() === tx);
  return idx < 0 ? null : { hash: block.block.header.hash, idx, number: n };
}
async function findTx(api, tx, from, { to, waitMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  let next = from, dots = 0, hinted = false;
  for (;;) {
    const fin = await retry(() => CH.finalizedNumber(api));
    const limit = to === undefined ? fin : Math.min(fin, to);
    if (!hinted) {
      // One explorer lookup says where to look. The block is still read from the RPC and must hold the same hash.
      hinted = true;
      const n = await explorerTxBlock(tx);
      if (Number.isSafeInteger(n) && n >= from && n <= limit) {
        const hit = await scanBlock(api, tx, n).catch(() => null);
        if (hit) return { hit, fin };
      }
    }
    while (next <= limit) {
      const upto = Math.min(limit, next + 7);
      const hits = await Promise.all(Array.from({ length: upto - next + 1 }, (_, j) => scanBlock(api, tx, next + j)));
      const hit = hits.find(Boolean);
      if (hit) { if (dots) log(); return { hit, fin }; }
      next = upto + 1;
      if (++dots % 12 === 0) process.stdout.write('.');
    }
    if ((to !== undefined && next > to) || Date.now() >= deadline) { if (dots) log(); return { hit: null, fin, next }; }
    await sleep(5000);
  }
}

async function evaluate(api, found, tx, wallet) {
  const at = await api.at(found.hash);
  const events = (await at.query.system.events()).filter((r) => r.phase.isApplyExtrinsic && r.phase.asApplyExtrinsic.toNumber() === found.idx);
  const r = { block: found.number, tx, wallet, success: false, channel: null, assetUnits: 0n, ledgerUnits: 0n, assetEvents: 0, ledgerEvents: 0, validatorFee: 0n, audit: 0n, reasons: [] };
  const settled = [], fees = [], audits = [];
  const issues = [];
  for (const { event: e } of events) {
    const name = `${e.section}.${e.method}`, d = e.data.toHuman();
    if (name === 'assets.Issued' || name === 'ledger.Issued') issues.push({ name, d });
    if (name === 'system.ExtrinsicSuccess') r.success = true;
    if (name === 'computeChannel.Settled') settled.push(d);
    if (name === 'computeChannel.ValidatorFeeAccrued') fees.push(d);
    if (name === 'computeChannel.AuditFeeEarmarked') audits.push(d);
    if (name === 'assets.Issued' && normalize(d.owner) === wallet && String(d.assetId).toLowerCase() === VOUCHER) { r.assetUnits += rawNum(d.amount); r.assetEvents++; }
    if (name === 'ledger.Issued' && normalize(d.beneficiary) === wallet && String(d.instrument).toLowerCase() === VOUCHER) { r.ledgerUnits += rawNum(d.units); r.ledgerEvents++; }
  }
  for (const d of settled) {
    const c = CH.readChannel(await at.query.computeChannel.channels(d.channelId));
    if (c && normalize(c.agent) === wallet) {
      r.channel = { id: String(d.channelId).toLowerCase(), state: c.state, escrow: c.escrow, minerPaid: rawNum(d.minerPaid), cooperative: d.cooperative === true || d.cooperative === 'true' };
      r.validatorFee = fees.filter((x) => x.channelId === d.channelId).reduce((n, x) => n + rawNum(x.amount), 0n);
      r.audit = audits.filter((x) => x.channelId === d.channelId).reduce((n, x) => n + rawNum(x.amount), 0n);
      const miner = normalize(c.miner);
      const minerInstrument = '0xc0c7530b3840cb2e29ac8714fda06d6c1f353bcc20e2dbb156693c772bb4ad14';
      const a = issues.filter(x => x.name === 'assets.Issued' && normalize(x.d.owner) === miner && String(x.d.assetId).toLowerCase() === minerInstrument);
      const l = issues.filter(x => x.name === 'ledger.Issued' && normalize(x.d.beneficiary) === miner && String(x.d.instrument).toLowerCase() === minerInstrument);
      r.minerVoucher = a.length === 1 && l.length === 1 && rawNum(a[0].d.amount) === rawNum(l[0].d.units) && rawNum(a[0].d.amount) === r.channel.minerPaid ? r.channel.minerPaid : null;
      break;
    }
  }
  if (!r.success) r.reasons.push('The transaction did not succeed.');
  if (!r.channel) r.reasons.push('No settled channel in this transaction belongs to this wallet as the paying agent.');
  else if (r.channel.state !== 'Closed') r.reasons.push(`The channel is ${r.channel.state}, not Closed.`);
  if (found.number < FIRST_VOUCHER_BLOCK) r.reasons.push(`Block ${found.number} is before the first eligible block ${FIRST_VOUCHER_BLOCK}.`);
  if (!r.assetEvents || !r.ledgerEvents) r.reasons.push('The voucher issuance events for this wallet and the Agent voucher instrument were not both found.');
  else if (r.assetEvents !== 1 || r.ledgerEvents !== 1) r.reasons.push('Voucher issuance events are ambiguous.');
  else if (r.assetUnits !== r.ledgerUnits) r.reasons.push('assets.Issued and ledger.Issued amounts do not match.');
  else if (r.assetUnits <= 0n) r.reasons.push('The issued voucher amount is zero.');
  r.verified = r.reasons.length === 0;
  return r;
}

function report(r) {
  log('\nSettlement block:', r.block);
  log('Transaction:     ', r.tx);
  log('Wallet:          ', r.wallet);
  log('Transaction status:', r.success ? 'SUCCESS' : 'FAILED');
  if (r.channel) {
    log('Channel:         ', r.channel.id, `(${r.channel.state})`);
    log('Cooperative settlement:', r.channel.cooperative ? 'yes' : 'no');
    log('Escrow:          ', fmt(r.channel.escrow), 'FLOP');
    log('Paid to miner:   ', fmt(r.channel.minerPaid), 'FLOP');
    log('Validator fee:   ', fmt(r.validatorFee), 'FLOP');
    log('Audit reserve:   ', fmt(r.audit), 'FLOP');
  }
  if (r.channel) log('Miner voucher:', r.minerVoucher !== null && r.minerVoucher !== undefined ? fmt(r.minerVoucher) + ' (both issuance events verified)' : 'Not independently verified.');
  log('Agent voucher instrument:', VOUCHER);
  log('assets.Issued to wallet:', fmt(r.assetUnits), `(${r.assetEvents} event)`);
  log('ledger.Issued to wallet:', fmt(r.ledgerUnits), `(${r.ledgerEvents} event)`);
  if (r.verified) log(`\nRESULT: VERIFIED. ${fmt(r.assetUnits)} Agent vouchers were issued to your wallet (one issuance, shown in two events, counted once).`);
  else { log('\nRESULT: NOT VERIFIED.'); r.reasons.forEach((x) => log(' *', x)); }
}

async function verifyTx({ tx, wallet, block, from, to, waitMs }) {
  return withApi(async (api) => {
    let found;
    if (block !== undefined) {
      const fin = await CH.finalizedNumber(api);
      if (!Number.isSafeInteger(block) || block < 0) throw Error('Invalid block number.');
      if (block > fin) throw Error(`Block ${block} is not finalized yet (finalized: ${fin}). Try again in a minute.`);
      found = await scanBlock(api, tx, block);
      if (!found) throw Error('That transaction is not in that block. Check the block number in the Explorer.');
    } else {
      log('Searching finalized blocks from', from, to ? 'to ' + to : 'onward', '...');
      const res = await findTx(api, tx, from, { to, waitMs });
      if (!res.hit) {
        log('\nThe settlement transaction was not found in finalized blocks yet. Voucher NOT verified. Run again in a few minutes: bash scripts/agent.sh verify');
        return { verified: false, pending: true };
      }
      found = res.hit;
    }
    const r = await evaluate(api, found, tx, wallet);
    report(r);
    return r;
  });
}

async function verifyCommand(args) {
  if (args[0] && hex64(args[0])) {
    const tx = args[0].toLowerCase();
    if (!/^\d+$/.test(args[1] || '')) throw Error('Usage: bash scripts/agent.sh verify TX_HASH BLOCK [WALLET_ADDRESS]. Find the block number in the Explorer.');
    const block = Number(args[1]);
    const wallet = normalize(args[2] || walletAddress());
    if (!wallet) throw Error('Invalid wallet address.');
    return (await verifyTx({ tx, wallet, block })).verified;
  }
  const last = readJson('last-session.json');
  if (!last) throw Error('No saved session yet. Run: bash scripts/agent.sh run');
  const wallet = walletAddress();
  if (last.wallet !== wallet) throw Error('The saved session belongs to a different wallet.');
  if (Number.isSafeInteger(last.settlementBlock)) return (await verifyTx({ tx: last.settle_tx, wallet, block: last.settlementBlock })).verified;
  const from = await withApi(async (api) => {
    const c = CH.readChannel(await api.query.computeChannel.channels(last.channel));
    return c ? c.openedAt : last.startBlock;
  });
  return (await verifyTx({ tx: last.settle_tx.toLowerCase(), wallet, from, to: from + 1500 })).verified;
}

async function example() {
  log("Example: the guide author's public settlement. Read only, no wallet needed.");
  return (await verifyTx({ tx: EXAMPLE.tx, wallet: EXAMPLE.wallet, block: EXAMPLE.block })).verified;
}

// Running a session

function checkPrompt(p) {
  if (!p || p.length > 300 || /[\x00-\x1f\x7f]/.test(p)) throw Error('The prompt must be 1 to 300 characters on a single line.');
  return p;
}
const endpointOk = (e) => { try { const u = new URL(e); return u.protocol === 'https:' && u.pathname === '/' && !u.search && !u.hash && !u.username && e === u.origin; } catch { return false; } };

async function execute() {
  const p = readJson('plan.json');
  const addr = walletAddress();
  if (!p || p.wallet !== addr || Date.now() - p.createdAt > 15 * 60000) throw Error('The session proposal is missing or older than 15 minutes. Run: bash scripts/agent.sh run');
  if (!['tensormesh', 'tayadesu'].includes(p.source) || !MODEL_RE.test(p.model) || normalize(p.miner) !== p.miner || !endpointOk(p.endpoint)
    || !hex64(p.modelHash)) throw Error('The session proposal failed validation.');
  const escrow = parseFlop(p.escrow);
  if (escrow.toString() !== p.escrowRaw || escrow > M.ESCROW_CAP || escrow < M.STARTER) throw Error('The session proposal failed validation.');
  const prompt = checkPrompt(process.env.GUIDE_PROMPT);
  const prev = readJson('session.json');
  if (prev && ['running', 'uncertain'].includes(prev.status)) throw Error('A previous session has no final result yet. Run: bash scripts/agent.sh status');
  const rpcTimeout = cliRpcTimeoutMs();
  const step = steps(7);
  step('Checking the wallet password...');
  await unlock(process.env.FLOP_PW);

  // Refresh everything right before spending: balance, fees, the miner lists and the chain records.
  step('Reading the wallet balance from the chain...');
  let start = await bounded(withApi(async (api) => {
    const b = await balances(api, addr);
    const ed = BigInt(api.consts.balances.existentialDeposit.toString());
    if (b.finalized < escrow + M.FEE_RESERVE || b.finalized - escrow - M.OPEN_FEE_ESTIMATE < ed) {
      throw Error(`Balance ${fmt(b.finalized)} FLOP is not enough for the escrow, the fee reserve and the existential deposit. Nothing was spent.`);
    }
    step('Re-checking the miner: current price, availability and chain records...');
    const again = await M.revalidate({ plan: p, getTensormesh, getTayadesu, getHint, verify: (c, e) => M.verifyOnChain(api, c, e) });
    if (!again.ok) throw Error(`${again.reason} Nothing was spent. Run: bash scripts/agent.sh run`);
    // The nonce at the start is what lets a later check prove, in a few requests, whether this run signed anything.
    const st = await CH.accountState(api, await retry(() => api.rpc.chain.getBlockHash(b.block)), addr).catch(() => null);
    return { block: b.block, nonce: st ? st.nonce : null, alive: st ? st.alive : null };
  }, undefined, 'Connecting to the FLOP Testnet RPC (up to 30 seconds)...'), 120000, 'Pre-payment checks');
  const summary = { kind: p.kind, source: p.source, name: p.name, model: p.model, modelHash: p.modelHash, miner: p.miner, endpoint: p.endpoint, escrow: p.escrow };
  const startNonce = start.nonce, startAlive = start.alive;
  start = start.block;
  const nonceField = startNonce !== null && startNonce !== undefined && typeof startAlive === 'boolean' ? { startNonce, startAlive } : {};
  writeJson('session.json', { status: 'running', startBlock: start, ...nonceField, startedAt: new Date().toISOString(), plan: summary });
  removeFile('plan.json');

  step(`Opening a payment channel of ${p.escrow} FLOP with ${p.miner} (${M.LABEL[p.source].split(' (')[0]}). The official CLI is running and waits up to ${Math.round(rpcTimeout / 1000)} seconds for the RPC.`);
  log('The CLI has a 35 minute hard limit (acknowledgement and session time). Progress is shown every 15 seconds. Ctrl+C stops the local process, not an on-chain payment.');
  const stop = interruptible();
  const monitor = CH.startMonitor({ connect: () => hooks.connect(), addr, startBlock: start, startNonce, plan: summary, log, onChannel: (channel, openBlock) => {
    const saved = readJson('session.json');
    if (saved?.status === 'running' && saved.startBlock === start) writeJson('session.json', { ...saved, channel, ...(Number.isSafeInteger(openBlock) ? { openBlock } : {}) });
  } });
  let r, monitored;
  try {
    r = await runCli(['session', 'run', '--via', 'force', '--miner', p.miner, '--endpoint', p.endpoint, '--model', p.source === 'tayadesu' ? p.modelHash : p.model,
      '--max-flop', p.escrow, '--max-duration', String(MAX_DURATION), '--max-tokens', String(MAX_TOKENS), `--prompt=${prompt}`, '--json'], { signal: stop.signal, timeoutMs: 2100000, onProgress: progress, env: { FLOP_RPC_TIMEOUT_MS: String(rpcTimeout) } });
  } finally {
    // Stop the monitor even if spawning the CLI fails. Never wait indefinitely for a read.
    monitored = await monitor.stop();
    stop.release();
  }
  const seenChannel = readJson('session.json')?.channel || monitored?.channelId || null;
  if (r.interrupted || r.timedOut || stop.signal.aborted) {
    const reply = parseCliJson(r.stdout, r.stderr) || {};
    const saved = readJson('session.json');
    if (hex64(reply.channel) && hex64(reply.settle_tx)) writeJson('last-session.json', { wallet: addr, ...summary, startBlock: start, channel: reply.channel.toLowerCase(), settle_tx: reply.settle_tx.toLowerCase(), replyCaptured: typeof reply.reply === 'string' && reply.reply.length > 0, savedAt: new Date().toISOString() });
    writeJson('session.json', { ...saved, status: 'uncertain', channel: hex64(reply.channel) ? reply.channel.toLowerCase() : seenChannel, ...(hex64(reply.settle_tx) ? { tx: reply.settle_tx.toLowerCase() } : {}), stoppedAt: new Date().toISOString(), endUnknown: true });
    log(r.timedOut ? 'CLI time limit reached.' : 'Session interrupted.');
    log('Payment outcome is not assumed. Local record preserved. Run: bash scripts/agent.sh status');
    process.exitCode = r.timedOut ? 3 : 130;
    return;
  }
  const ok = r.code === 0 ? parseCliJson(r.stdout) : null;

  if (ok && hex64(ok.settle_tx) && hex64(ok.channel)) {
    const receipt = {
      wallet: addr, startBlock: start, ...summary, channel: ok.channel.toLowerCase(), settle_tx: ok.settle_tx.toLowerCase(),
      cooperative: ok.cooperative === true, verified_turns: ok.verified_turns, completion_tokens: ok.completion_tokens, finish_reason: ok.finish_reason, replyCaptured: typeof ok.reply === 'string' && ok.reply.length > 0, savedAt: new Date().toISOString(),
    };
    writeJson('last-session.json', receipt);
    writeJson(`session-${Date.now()}.json`, receipt);
    writeJson('session.json', { ...readJson('session.json'), status: 'uncertain', channel: receipt.channel, tx: receipt.settle_tx });
    step('The CLI returned a reply and settlement reference; verifying on chain.');
    log('\nModel reply:\n' + clean(ok.reply, 4000));
    log('\nChannel:', receipt.channel);
    log('Settlement transaction:', receipt.settle_tx);
    log('Cooperative:', receipt.cooperative, '| verified inference turns:', receipt.verified_turns, '| completion tokens:', clean(receipt.completion_tokens, 10));
    step('Verifying the finalized settlement and vouchers...');
    const v = await inspectSession(readJson('session.json'), { write: true });
    if (!v.verified) { log('Settlement or voucher verification is incomplete. Run: bash scripts/agent.sh status'); process.exitCode = 3; }
    return;
  }

  // A failure. The full message is shown, the cost is read from the chain, and nothing new is opened by itself.
  const e = parseCliJson(r.stderr, r.stdout) || {};
  const message = clean(e.message || r.stderr || r.stdout || (r.interrupted ? 'Stopped by you with Ctrl+C.' : 'No message.'), 20000);
  const channel = hex64(e.channel) ? e.channel.toLowerCase() : seenChannel;
  // The best block matters as much as the finalized one: a transaction is born at the best block, which can be well ahead
  // of the finalized block when finality lags, and its last possible inclusion is counted from there.
  // Save the uncertain outcome before any further RPC read.
  writeJson('session.json', { ...readJson('session.json'), status: 'uncertain', channel, error: message, endUnknown: true, stoppedAt: new Date().toISOString() });
  const ends = await bounded(withApi(async (api) => ({ finishedBlock: await CH.finalizedNumber(api), finishedHead: (await retry(() => api.rpc.chain.getHeader())).number.toNumber() })), 30000, 'Session end check').catch(() => ({}));
  const { finishedBlock, finishedHead } = ends;
  writeJson('session.json', { ...readJson('session.json'), status: 'uncertain', startBlock: start, ...nonceField, ...(finishedBlock !== undefined ? { finishedBlock } : {}), ...(finishedHead !== undefined ? { finishedHead } : {}), endUnknown: finishedHead === undefined, plan: summary, channel, error: message });
  log('\nThe session did not finish normally.');
  log('Complete message from the miner or the CLI:');
  log(message);
  if (e.diagnostics) log('Diagnostics:', JSON.stringify(e.diagnostics));
  if (e.recovery) log('CLI recovery note:', clean(e.recovery, 600));
  log();
  CH.explainSessionError(message, e.diagnostics).forEach((l) => log(l));
  if (channel) log('\nChannel:', channel);
  step('No new channel is opened automatically. Checking the blockchain now (read only)...');
  await inspectSession(readJson('session.json'), { write: true });
  log('\nTo try again, run: bash scripts/agent.sh run. It asks for your confirmation again.');
  process.exitCode = 1;
}

// Entry

async function visibleRead(fn, ms, label) {
  const started = Date.now();
  progress(label + '...');
  const timer = setInterval(() => progress(`${label}: ${Math.floor((Date.now() - started) / 1000)} seconds elapsed.`), 15000);
  try { return await bounded(Promise.resolve().then(fn), ms, label); }
  finally { clearInterval(timer); }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  log('Data directory:', D);
  if (fs.existsSync(WALLET)) { try { log('Selected wallet:', walletAddress()); } catch { log('Selected wallet: unreadable'); } }
  switch (cmd) {
    case 'wallet': return createWallet();
    case 'balance': return visibleRead(showBalance, 90000, 'Balance check');
    case 'limits': return showLimits();
    case 'claim': return claim(args);
    case 'claim-check': return claimCheck(args);
    case 'funded': return forgetClaim();
    case 'miners': return visibleRead(() => showMiners(args), 180000, 'Miner check');
    case 'plan': return visibleRead(() => plan(args), 360000, 'Session planning');
    case 'execute': return execute();
    case 'status': return statusCommand();
    case 'recover-plan': return recoverPlan(args[0]);
    case 'recover-run': return recoverRun();
    case 'verify': if (!(await visibleRead(() => verifyCommand(args), 180000, 'Voucher verification'))) process.exitCode = process.exitCode || 3; return;
    case 'example': if (!(await visibleRead(example, 90000, 'Example verification'))) process.exitCode = 3; return;
    default: throw Error('Unknown command.');
  }
}

if (require.main === module) {
  main().then(() => process.exit(process.exitCode || 0), (e) => { console.error(clean(e.message, 600)); process.exit(1); });
} else {
  module.exports = {
    hooks, claimFlow, classifyClaim, appendTelemetry, attemptRecord, nextClaimNonce, claimCheck, waitInfo, plan, execute, inspectSession, statusCommand, recoverPlan, recoverRun, evaluate, verifyTx, verifyCommand,
    createWallet, showLimits, showMiners, parsePlanArgs, usability, cliRpcTimeoutMs, explorerTxBlock, forgetClaim, balances, unlock, parseCliJson,
  };
}
