'use strict';
// Miner discovery and selection. Two community sources feed it, and every value is validated here before
// anything uses it. Commands that a source returns are never read, let alone executed.
const { parseFlop, fmt, normalize, hex64, clean, MODEL_RE, MAX_DURATION, GENESIS, TENSORMESH_HOST_SUFFIX } = require('./common.cjs');

const REGULAR_MIN = parseFlop('3.5');
const STARTER = parseFlop('0.9');
const ESCROW_CAP = parseFlop('10');
// Measured on Testnet: a refused or unacknowledged session cost 0.0253 FLOP in fees. The reserve stays well above
// that and above the 0.01 FLOP existential deposit, so the wallet is never drained by fees.
const FEE_RESERVE = parseFlop('0.05');
const OPEN_FEE_ESTIMATE = parseFlop('0.03');
// TensorMesh answered a 0.9 FLOP Qwen3 14B session through the official CLI, so it is tried first.
const TM_DEFAULT_MODELS = ['qwen/qwen3-14b', 'qwen/qwen3-8b'];
const TAYADESU_DEFAULT_MODEL = 'qwen/qwen3-8b';
const MAX_VERIFY_TRIES = 8;

const LABEL = {
  tensormesh: 'TensorMesh community miners (independent operator, not FLOP Labs)',
  tayadesu: 'Tayadesu community list (independent, not FLOP Labs)',
};

function httpsOrigin(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/' && endpoint === u.origin;
  } catch { return false; }
}

// TensorMesh

function validTensormesh(m) {
  if (!m || typeof m !== 'object' || m.ready !== true) return null;
  if (typeof m.model !== 'string' || !MODEL_RE.test(m.model)) return null;
  if (typeof m.miner !== 'string' || normalize(m.miner) !== m.miner) return null;
  if (typeof m.endpoint !== 'string' || !httpsOrigin(m.endpoint)) return null;
  if (!new URL(m.endpoint).hostname.endsWith(TENSORMESH_HOST_SUFFIX)) return null;
  if (!hex64(m.modelHash)) return null;
  let min;
  try { min = parseFlop(m.minEscrowFlop); } catch { return null; }
  if (min <= 0n) return null;
  if (!Number.isInteger(m.maxTurns) || m.maxTurns < 1) return null;
  if (!Number.isInteger(m.maxDurationSeconds) || m.maxDurationSeconds < MAX_DURATION) return null;
  return {
    source: 'tensormesh', name: new URL(m.endpoint).hostname.split('.')[0], model: m.model, miner: m.miner,
    endpoint: m.endpoint, modelHash: m.modelHash.toLowerCase(), min, maxTurns: m.maxTurns,
  };
}

async function tensormeshMiners({ fetchJson, url }) {
  const r = await fetchJson(url, 'The TensorMesh miner list');
  if (!r.ok || !r.json) throw Error('Could not read the TensorMesh miner list.');
  if (r.json.network !== 'testnet' || !Array.isArray(r.json.data)) throw Error('The TensorMesh miner list does not match this network.');
  const seen = new Set();
  const candidates = [];
  let notReady = 0, rejected = 0;
  for (const m of r.json.data) {
    if (m && m.ready !== true) { notReady++; continue; }
    const c = validTensormesh(m);
    if (!c) { rejected++; continue; }
    const key = c.miner + '|' + c.model;
    if (seen.has(key)) { rejected++; continue; }
    seen.add(key);
    candidates.push(c);
  }
  return { candidates, notReady, rejected, updatedAt: clean(r.json.updatedAt, 40) };
}

// Tayadesu: a miner counts only when the static list on GitHub and the live list agree on model, account and endpoint.

function validTayadesu(m) {
  if (!m || typeof m !== 'object' || typeof m.model !== 'string' || !MODEL_RE.test(m.model)) return false;
  if (typeof m.miner !== 'string' || normalize(m.miner) !== m.miner) return false;
  return typeof m.endpoint === 'string' && httpsOrigin(m.endpoint);
}

async function tayadesuMiners({ fetchJson, minersUrl, liveUrl }) {
  const [stat, live] = await Promise.all([fetchJson(minersUrl, 'The community miner list'), fetchJson(liveUrl, 'The community live list')]);
  if (!stat.ok || !stat.json) throw Error('Could not read the community miner list on GitHub.');
  if (stat.json.genesis !== GENESIS || !Array.isArray(stat.json.miners)) throw Error('The community miner list does not match this network.');
  if (!live.ok || !live.json || !Array.isArray(live.json.miners)) throw Error('Could not read the community live miner list.');
  const key = (m) => [m.model, m.miner, m.endpoint].join('|');
  const keys = new Set(stat.json.miners.filter(validTayadesu).map(key));
  const candidates = live.json.miners.filter((m) => validTayadesu(m) && keys.has(key(m))).map((m) => ({
    source: 'tayadesu', name: clean(m.name, 16), model: m.model, miner: m.miner, endpoint: m.endpoint,
    min: (() => { try { return parseFlop(m.min_escrow_flop); } catch { return null; } })(),
    waiting: Number(m.waiting) || 0, load: Number(m.in_progress) || 0, busy: Boolean(m.busy),
  }));
  return { candidates };
}

// On-chain verification

// Registry names are bounded byte vectors; RPC codecs may render them as UTF-8 or hex.
function chainName(value) {
  if (typeof value === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(value)) return Buffer.from(value.slice(2), 'hex').toString('utf8');
  if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return Buffer.from(value).toString('utf8');
  return typeof value === 'string' ? value : '';
}

async function chainFacts(api, miner, modelHash, modelName) {
  const human = (o) => (o && o.isSome ? o.unwrap().toHuman() : null);
  const finalized = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(finalized);
  const [mi, cap, rate, model] = await Promise.all([
    at.query.minerStaking.miners(miner),
    at.query.hwCalibration.benchmarkBurstCaps(miner),
    at.query.computeChannel.minerCapacityReservationRate(miner),
    modelHash ? at.query.modelRegistry.models(modelHash) : Promise.resolve(null),
  ]);
  let resolvedModel = model ? human(model) : undefined;
  let resolvedHash = modelHash;
  if (!modelHash) {
    const entries = await at.query.modelRegistry.models.entries();
    const matches = entries.map(([, value]) => human(value)).filter((v) => v && chainName(v.modelName).toLowerCase() === modelName.toLowerCase());
    if (matches.length !== 1 || !hex64(matches[0].modelHash)) throw Error('the model name does not resolve to one registered hash');
    resolvedHash = String(matches[0].modelHash).toLowerCase();
    resolvedModel = human(await at.query.modelRegistry.models(resolvedHash));
    if (!resolvedModel || String(resolvedModel.modelHash).toLowerCase() !== resolvedHash || chainName(resolvedModel.modelName).toLowerCase() !== modelName.toLowerCase()) throw Error('the model hash does not match its registry entry');
  }
  return {
    miner: human(mi),
    cap: cap.isSome ? BigInt(cap.unwrap().capGflopsPerSec.toString()) : null,
    rate: rate.isSome ? BigInt(rate.unwrap().toString()) : null,
    tariff: BigInt(api.consts.computeChannel.unconsentedReservationTariff.toString()),
    model: resolvedModel, modelHash: resolvedHash,
  };
}

// Pure check of the chain facts against what a source advertised. Returns the reasons it was refused, if any.
function checkFacts(f, c, escrow, durationBlocks = MAX_DURATION) {
  const reasons = [];
  if (!f.miner) reasons.push('the miner is not registered on chain');
  else if (String(f.miner.isActive) !== 'true') reasons.push('the miner is not active on chain');
  const rate = f.rate ?? f.cap;
  let chainMin = null;
  if (rate === null || rate <= 0n) reasons.push('the miner has no calibration on chain');
  else {
    chainMin = rate * BigInt(durationBlocks) * f.tariff;
    if (escrow < chainMin) reasons.push(`the escrow is below the chain minimum of ${fmt(chainMin)} FLOP for this miner`);
  }
  {
    if (!f.model) reasons.push('the model hash is not registered on chain');
    else {
      if (String(f.model.status) !== 'Verified') reasons.push('the model is not verified on chain');
      if (!hex64(f.model.modelHash) || (c.modelHash && String(f.model.modelHash).toLowerCase() !== c.modelHash)) reasons.push('the model hash on chain differs');
      if (chainName(f.model.modelName).toLowerCase() !== c.model.toLowerCase()) reasons.push('the model name on chain differs from the advertised model');
    }
  }
  return { ok: reasons.length === 0, reasons, chainMin, modelHash: f.modelHash || c.modelHash };
}

async function verifyOnChain(api, c, escrow) {
  try { return checkFacts(await chainFacts(api, c.miner, c.modelHash, c.model), c, escrow); } catch (e) {
    return { ok: false, reasons: ['the chain records could not be read (' + clean(e.message, 80) + ')'], chainMin: null };
  }
}

// Selection

const shuffle = (list, rng) => {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const sameMiner = (a, b) => a.miner === b.miner && a.endpoint === b.endpoint && a.model === b.model;

// Chooses one session for the balance. A source that fails is skipped, never trusted blindly. Nothing here spends anything.
// With minerArg (and optionally endpointArg) only that listed miner is considered. Every check stays the same, and no other
// miner is ever substituted for it.
async function selectSession({ free, modelArg, minerArg = null, endpointArg = null, getTensormesh, getTayadesu, getHint, verify, rng = Math.random }) {
  const notes = [];
  const listed = [];
  const isChosen = (c) => c.miner === minerArg && (!endpointArg || c.endpoint === endpointArg);
  const pin = (list) => {
    if (!minerArg) return list;
    return list.filter(isChosen);
  };
  const record = (list) => { if (minerArg) for (const c of list.filter(isChosen)) listed.push(`${c.model} (minimum ${c.min === null || c.min === undefined ? '?' : fmt(c.min)} FLOP)`); };
  const modelsOf = (list, defaults) => {
    if (modelArg) return [modelArg];
    if (!minerArg) return defaults;
    const own = [...new Set(list.filter(isChosen).map((c) => c.model))];
    return [...defaults.filter((m) => own.includes(m)), ...own.filter((m) => !defaults.includes(m))];
  };
  const done = (s) => ({ ...s, notes });
  const stop = (message) => ({ stop: message, notes });
  const tryList = async (cands, escrowFor, label) => {
    let tries = 0;
    for (const c of cands) {
      const escrow = escrowFor(c);
      if (escrow === null || free < escrow + FEE_RESERVE) continue;
      if (tries++ >= MAX_VERIFY_TRIES) break;
      const v = await verify(c, escrow);
      if (v.ok && hex64(v.modelHash || c.modelHash)) return { c: { ...c, modelHash: v.modelHash || c.modelHash }, escrow, v };
      notes.push(`${label} ${c.name} (${c.model}) was skipped: ${v.reasons.join('; ')}.`);
    }
    return null;
  };
  const load = async (fn, label) => {
    try { return await fn(); } catch (e) { notes.push(`${label} is not available right now: ${clean(e.message, 160)}`); return null; }
  };
  const ordered = (pool, hint) => {
    const mixed = shuffle(pool, rng);
    if (!hint) return mixed;
    const i = mixed.findIndex((c) => sameMiner(c, hint));
    if (i > 0) mixed.unshift(...mixed.splice(i, 1));
    return mixed;
  };

  if (free < STARTER + FEE_RESERVE) {
    return stop(`The smallest session needs at least ${fmt(STARTER + FEE_RESERVE)} FLOP (${fmt(STARTER)} plus ${fmt(FEE_RESERVE)} kept for fees). Run the claim step first and check your balance.`);
  }

  const fromTensormesh = async (escrow, kind) => {
    const tm = await load(getTensormesh, 'The TensorMesh list');
    if (!tm) return null;
    record(tm.candidates);
    const models = modelsOf(tm.candidates, TM_DEFAULT_MODELS);
    for (const model of models) {
      const pool = pin(tm.candidates.filter((c) => c.model === model && c.min <= escrow));
      if (!pool.length) continue;
      const hint = await load(() => getHint('tensormesh', model, fmt(escrow)), 'The TensorMesh load hint');
      const r = await tryList(ordered(pool, hint), () => escrow, 'TensorMesh miner');
      if (r) return done({ kind, source: 'tensormesh', pick: r.c, escrow: r.escrow, check: r.v });
    }
    return null;
  };
  const fromTayadesuRegular = async () => {
    const ty = await load(getTayadesu, 'The Tayadesu list');
    if (!ty) return null;
    record(ty.candidates);
    for (const model of modelsOf(ty.candidates, [TAYADESU_DEFAULT_MODEL])) {
      const pool = pin(ty.candidates.filter((c) => c.model === model && !c.busy && c.min !== null && c.min <= ESCROW_CAP))
        .sort((a, b) => a.waiting - b.waiting || a.load - b.load);
      const r = await tryList(pool, (c) => c.min, 'Tayadesu miner');
      if (r) return done({ kind: 'regular', source: 'tayadesu', pick: r.c, escrow: r.escrow, check: r.v });
    }
    return null;
  };
  const fromTayadesuStarter = async () => {
    const ty = await load(getTayadesu, 'The Tayadesu list');
    if (!ty) return null;
    record(ty.candidates);
    const model = modelsOf(ty.candidates, [TAYADESU_DEFAULT_MODEL])[0] || TAYADESU_DEFAULT_MODEL;
    const hint = await load(() => getHint('tayadesu', model, fmt(STARTER)), 'The Tayadesu starter answer');
    const match = hint && ty.candidates.find((c) => c.model === model && sameMiner(c, hint) && (!minerArg || isChosen(c)));
    if (!match) return null;
    const r = await tryList([match], () => STARTER, 'Tayadesu miner');
    return r ? done({ kind: 'starter', source: 'tayadesu', pick: r.c, escrow: r.escrow, check: r.v, warning: 'The Tayadesu starter places are limited per day. A refusal (HTTP 402) refunds the escrow but still costs about 0.025 FLOP in fees.' }) : null;
  };

  let found;
  if (free < REGULAR_MIN) found = (await fromTensormesh(STARTER, 'starter')) || (await fromTayadesuStarter());
  else found = (await fromTayadesuRegular()) || (await fromTensormesh(REGULAR_MIN, 'regular'));
  if (found) return found;
  if (minerArg) {
    return stop(listed.length
      ? `The miner you chose (${minerArg}) is listed (${[...new Set(listed)].join(', ')}) but did not pass the checks for your balance right now. No other miner was used instead.`
      : `The miner you chose (${minerArg}${endpointArg ? ' at ' + endpointArg : ''}) is not in the lists for this model or does not match the listed endpoint. No other miner was used instead. See: bash scripts/agent.sh miners`);
  }
  return stop('No miner passed the checks right now. Try again in a few minutes.');
}

// Runs just before spending: the same miner must still pass every check against fresh data.
async function revalidate({ plan, getTensormesh, getTayadesu, getHint, verify }) {
  const escrow = parseFlop(plan.escrow);
  try {
    if (plan.source === 'tensormesh') {
      const tm = await getTensormesh();
      const c = tm.candidates.find((x) => sameMiner(x, plan) && x.modelHash === String(plan.modelHash).toLowerCase());
      if (!c) return { ok: false, reason: 'The miner is no longer listed as ready by TensorMesh.' };
      if (c.min > escrow) return { ok: false, reason: `The miner now asks for at least ${fmt(c.min)} FLOP.` };
      const v = await verify(c, escrow);
      return v.ok ? { ok: true } : { ok: false, reason: 'On chain check failed: ' + v.reasons.join('; ') + '.' };
    }
    const ty = await getTayadesu();
    const c = ty.candidates.find((x) => sameMiner(x, plan));
    if (!c) return { ok: false, reason: 'The miner is no longer in both community lists.' };
    if (plan.kind === 'starter') {
      const hint = await getHint('tayadesu', plan.model, fmt(STARTER));
      if (!hint || !sameMiner(hint, plan)) return { ok: false, reason: 'The starter place is no longer offered by this miner.' };
    } else if (c.busy || c.min === null || c.min > escrow) {
      return { ok: false, reason: 'The miner is busy or now asks for more than the planned escrow.' };
    }
    const v = await verify(c, escrow);
    if (v.ok && (!hex64(plan.modelHash) || v.modelHash !== plan.modelHash)) return { ok: false, reason: 'The registered model hash changed since the proposal.' };
    return v.ok ? { ok: true } : { ok: false, reason: 'On chain check failed: ' + v.reasons.join('; ') + '.' };
  } catch (e) {
    return { ok: false, reason: 'The miner could not be rechecked (' + clean(e.message, 100) + ').' };
  }
}

module.exports = {
  REGULAR_MIN, STARTER, ESCROW_CAP, FEE_RESERVE, OPEN_FEE_ESTIMATE, TM_DEFAULT_MODELS, TAYADESU_DEFAULT_MODEL, LABEL,
  validTensormesh, tensormeshMiners, validTayadesu, tayadesuMiners, chainFacts, checkFacts, verifyOnChain, selectSession, revalidate,
};
