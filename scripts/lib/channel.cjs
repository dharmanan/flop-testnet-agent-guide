'use strict';
// Reading, watching and recovering compute channels. Everything here is read only except submitExtrinsic,
// which the recover command calls once, after an explicit YES and the wallet password.
const { fmt, rawNum, hex64, sleep, clean, retry, normalize, MAX_DURATION } = require('./common.cjs');

const { bounded, transition } = require('./lifecycle.cjs');

const ACK_WINDOW_BLOCKS = 600;
const SCAN_BATCH = 8;
const TERMINAL = ['Settled', 'ForceOpenExpired', 'TimedOutRefunded', 'DegradedRefunded', 'CertificateSettled', 'UnrecoverableTranscriptVoided'];
const OPEN_EVENTS = ['ForceOpenRequested', 'ChannelOpened', 'OfferAccepted'];

// Plain view of the Channel storage value. The state keeps the block numbers that recovery depends on.
function readChannel(opt) {
  if (!opt || !opt.isSome) return null;
  const j = opt.unwrap().toJSON();
  const key = typeof j.state === 'string' ? j.state : Object.keys(j.state || {})[0] || '';
  const body = j.state && typeof j.state === 'object' ? j.state[key] : null;
  return {
    agent: j.agent, miner: j.miner, modelHash: j.modelHash, escrow: BigInt(j.escrow), openedAt: Number(j.openedAt),
    maxDuration: Number(j.sla && j.sla.maxDuration), state: key ? key[0].toUpperCase() + key.slice(1) : 'Unknown',
    ackDeadline: body && body.ackDeadline !== undefined ? Number(body.ackDeadline) : null,
    challengeEnd: body && body.challengeEnd !== undefined ? Number(body.challengeEnd) : null,
  };
}

async function finalizedNumber(api) {
  const hash = await retry(() => api.rpc.chain.getFinalizedHead());
  return (await retry(() => api.rpc.chain.getHeader(hash))).number.toNumber();
}

const toPlain = (r) => ({
  idx: r.phase.isApplyExtrinsic ? r.phase.asApplyExtrinsic.toNumber() : null,
  section: r.event.section, method: r.event.method, data: r.event.data.toHuman(),
});

// Events of one block. Reading the raw storage and decoding it here needs two requests per block and is
// several times faster than api.at, which matters against the rate limited public RPC. If decoding fails
// (for example across a runtime upgrade) the slower api.at path is used.
async function blockEvents(api, n, pinnedHash, signal) {
  const hash = pinnedHash ?? await retry(() => api.rpc.chain.getBlockHash(n));
  if (api.rpc.state && api.rpc.state.getStorage && api.createType && api.query.system.events.key) {
    try {
      const raw = await retry(() => api.rpc.state.getStorage(api.query.system.events.key(), hash));
      return api.createType('Vec<FrameSystemEventRecord>', raw.unwrap()).map(toPlain);
    } catch (e) { if (signal?.aborted) throw Object.assign(new Error('Transfer scan interrupted.'), { name: 'AbortError' }); /* fall back below */ }
  }
  if (signal?.aborted) throw Object.assign(new Error('Transfer scan interrupted.'), { name: 'AbortError' });
  const at = await retry(() => api.at(hash));
  return (await retry(() => at.query.system.events())).map(toPlain);
}

// Fast evidence about what a wallet signed. It is only used when every assumption below can be checked; anything it
// cannot check returns 'unknown', and the caller then falls back to the slow block scan.
//
// 1. Opening a channel needs the wallet's own signature (the SDK's direct session signs with the owner key, no delegate),
//    and every included extrinsic raises the signer's account nonce by one.
// 2. The nonce does NOT always grow. FRAME removes an account that is reaped (total balance below the existential deposit,
//    nothing keeping it alive) and a re-created account starts again at nonce 0. So the account is read at several blocks
//    from the start to the end of the window, and a nonce that goes down, or an account that is gone and comes back,
//    makes the whole check unknown. A reap and re-creation that falls entirely between two samples (SAMPLE_GAP blocks) and
//    leaves the nonce where it started can not be seen; it needs the wallet to be emptied and refilled within a minute.
// 3. account_nextIndex is only the best block's nonce plus the *ready* transactions that this one node holds. It misses
//    transactions that wait for an earlier nonce, and the ones another node of a load balanced RPC holds. So a higher
//    value is proof that something is waiting, but an equal value is never proof that nothing is. What rules out a late
//    inclusion is the era: the SDK signs with a mortal era of 64 blocks born at the best block when it signed, so nothing
//    can be included after inclusionBound() blocks.
// 4. Neither "channel: null" from the CLI nor the wallet balance is used for this decision.
const SAFE_AFTER_BLOCKS = 80;
const LEGACY_LAG_MARGIN = 400;
const SAMPLE_GAP = 64;
const MAX_SAMPLES = 12;
const MAX_NONCE_STEPS = 6;

// The last block in which a transaction of the run can still be included. The era is born at the best block, which can be
// well ahead of the finalized one when finality lags, so the best block at the end of the run is saved with the record.
// A record without it gets a generous lag allowance instead.
function inclusionBound({ startBlock, finishedBlock, finishedHead }) {
  const fin = Number.isSafeInteger(finishedBlock) ? finishedBlock : startBlock;
  const head = Number.isSafeInteger(finishedHead) ? finishedHead : 0;
  if (!Number.isSafeInteger(fin)) return NaN;
  return Math.max(fin, head) + SAFE_AFTER_BLOCKS + (Number.isSafeInteger(finishedHead) ? 0 : LEGACY_LAG_MARGIN);
}

const asBig = (v) => { try { return v === undefined || v === null ? 0n : BigInt(v.toString().replace(/,/g, '')); } catch { return null; } };
// Nonce and whether the account exists at one block. null when the node cannot answer.
async function accountState(api, hash, addr) {
  const at = await retry(() => api.at(hash));
  const a = await retry(() => at.query.system.account(addr));
  const nonce = Number(a && a.nonce !== undefined && a.nonce !== null ? a.nonce.toString() : NaN);
  if (!Number.isSafeInteger(nonce) || nonce < 0) return null;
  const providers = a.providers !== undefined && a.providers !== null ? Number(a.providers.toString()) : null;
  const free = asBig(a.data && a.data.free), reserved = asBig(a.data && a.data.reserved);
  if (free === null || reserved === null || (providers !== null && !Number.isSafeInteger(providers))) return null;
  return { nonce, alive: providers !== null ? providers > 0 : free + reserved > 0n };
}
async function accountNonce(api, hash, addr) {
  const st = await accountState(api, hash, addr);
  return st ? st.nonce : null;
}
async function pendingNextIndex(api, addr) {
  const n = Number(String(await retry(() => api.rpc.system.accountNextIndex(addr))));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
const stateAtBlock = async (api, n, addr) => accountState(api, await retry(() => api.rpc.chain.getBlockHash(n)), addr);

// verdict: 'none' (nothing signed, and nothing can still arrive), 'early' (nothing yet, a late inclusion is still possible),
// 'pending' (the node shows a transaction of this wallet waiting), 'channels' (the wallet's own extrinsics opened these
// channels), 'unknown' (an assumption could not be checked: use the slow scan).
async function walletEvidence(api, addr, { startBlock, startNonce, startAlive, finishedBlock, finishedHead, progress = () => {} }) {
  const out = { verdict: 'unknown', reason: '', channels: [], blocks: [], finalized: null, nonceNow: null, nonceStart: null, next: null, waitBlocks: 0, samples: 0 };
  const unknown = (reason) => { out.verdict = 'unknown'; out.reason = reason; return out; };
  try {
    if (!Number.isSafeInteger(startBlock) || startBlock < 0) return unknown('No trustworthy starting block is known.');
    const bound = inclusionBound({ startBlock, finishedBlock, finishedHead });
    if (!Number.isSafeInteger(bound)) return unknown('No trustworthy end of the run is known.');
    const finHash = await retry(() => api.rpc.chain.getFinalizedHead());
    const fin = (await retry(() => api.rpc.chain.getHeader(finHash))).number.toNumber();
    out.finalized = fin;
    if (startBlock > fin) return unknown('The run started after the finalized block.');
    const endBlock = Math.min(fin, Math.max(bound, startBlock));
    if ((endBlock - startBlock) / SAMPLE_GAP > MAX_SAMPLES - 1) return unknown('The run lasted too long to check safely with a few requests.');

    // Samples from the start to the end of the possible inclusion window, then the finalized head.
    const points = [startBlock];
    for (let b = startBlock + SAMPLE_GAP; b < endBlock; b += SAMPLE_GAP) points.push(b);
    if (endBlock > startBlock) points.push(endBlock);
    const states = [];
    const saved = Number.isSafeInteger(startNonce) && startNonce >= 0 && typeof startAlive === 'boolean' ? { nonce: startNonce, alive: startAlive } : null;
    // Two reads at a time: the public RPC rate limits bursts, and a 429 would only turn the check into 'unknown'.
    for (let i = 0; i < points.length; i += 2) {
      progress(`Account history samples ${i + 1}–${Math.min(i + 2, points.length)} of ${points.length}...`);
      const part = await Promise.all(points.slice(i, i + 2).map((n, j) => (i + j === 0 && saved ? saved : stateAtBlock(api, n, addr))));
      states.push(...part);
    }
    const finState = endBlock === fin ? states[states.length - 1] : await accountState(api, finHash, addr);
    out.samples = points.length + (endBlock === fin ? 0 : 1);
    const chain = endBlock === fin ? states : [...states, finState];
    if (chain.some((x) => !x)) return unknown('The account could not be read at every sampled block.');
    for (let i = 1; i < chain.length; i++) {
      if (chain[i].nonce < chain[i - 1].nonce) return unknown('The account nonce went down, so the account was probably removed and created again. The nonce cannot prove anything then.');
      if (chain[i - 1].alive && !chain[i].alive) return unknown('The account disappeared during the run (its balance fell below the existential deposit), so its nonce cannot be trusted.');
    }
    if (saved && states[0] !== saved) return unknown('Internal inconsistency in the saved start state.');
    const nonceStart = chain[0].nonce, nonceNow = chain[chain.length - 1].nonce;
    const nonceEnd = states[states.length - 1].nonce;
    Object.assign(out, { nonceStart, nonceNow });
    const next = await pendingNextIndex(api, addr);
    if (next === null) return unknown('The pending nonce is not available.');
    out.next = next;
    if (next < nonceNow) return unknown('The node answering is behind the finalized state (its next nonce is below the finalized nonce).');
    if (next > nonceNow) { out.verdict = 'pending'; return out; }

    if (nonceNow > nonceStart) {
      if (nonceNow - nonceStart > MAX_NONCE_STEPS) return unknown('Too many transactions to locate quickly.');
      let base = nonceStart, lo = startBlock, hiIdx = 0;
      const blockOf = (i) => (i < points.length ? points[i] : fin);
      while (base < nonceNow) {
        hiIdx = chain.findIndex((x, i) => i > 0 && x.nonce > base);
        if (hiIdx < 1) return unknown('The transactions of the wallet could not be located.');
        lo = blockOf(hiIdx - 1);
        // The nonce is non-decreasing across the checked samples, so bisecting between two samples is exact.
        let hi = blockOf(hiIdx);
        while (hi - lo > 1) {
          const mid = lo + Math.floor((hi - lo) / 2);
          progress(`Locating wallet transaction at block ${mid}...`);
          const st = await stateAtBlock(api, mid, addr);
          if (!st) return unknown('The account could not be read while locating its transactions.');
          if (st.nonce > base) hi = mid; else lo = mid;
        }
        const hash = await retry(() => api.rpc.chain.getBlockHash(hi));
        out.blocks.push(hi);
        for (const ev of await blockEvents(api, hi, hash)) {
          if (ev.section === 'computeChannel' && OPEN_EVENTS.includes(ev.method) && ev.data && normalize(ev.data.agent) === addr && hex64(ev.data.channelId)) {
            const id = String(ev.data.channelId).toLowerCase();
            if (!out.channels.includes(id)) out.channels.push(id);
          }
        }
        const here = await accountState(api, hash, addr);
        if (!here || here.nonce <= base) return unknown('The account nonce could not be followed through the located blocks.');
        base = here.nonce;
      }
      if (base !== nonceNow) return unknown('The located transactions do not add up to the nonce of the finalized head.');
      if (out.channels.length) { out.verdict = 'channels'; return out; }
    }
    if (fin < bound) { out.verdict = 'early'; out.waitBlocks = bound - fin; return out; }
    if (nonceEnd !== nonceStart && nonceNow === nonceStart) return unknown('The nonce readings are inconsistent.');
    out.verdict = 'none';
    return out;
  } catch (e) {
    return unknown('The chain could not be read for this check (' + clean(e && e.message, 80) + ').');
  }
}

// Positive-only fast path: find an actual ForceOpenRequested/OfferAccepted event.
// It never proves absence. Reaping or missing history must not clear a payment record.
async function discoverChannel(api, addr, s, { fin, checkpoint = {}, save = () => {}, progress = () => {} } = {}) {
  if (!Number.isSafeInteger(s.startBlock) || !Number.isSafeInteger(s.startNonce) || !s.startAlive || fin <= s.startBlock) return null;
  const read = async n => {
    const state = await bounded(stateAtBlock(api, n, addr), 35000, `Account at block ${n}`);
    if (!state || !state.alive || state.nonce < s.startNonce) throw Error('Account history is unavailable or the nonce reset.');
    return state.nonce > s.startNonce;
  };
  let bracket = checkpoint.nonce;
  if (!bracket || bracket.lo < s.startBlock || bracket.hi > fin) {
    progress(`Reading account at finalized block ${fin}...`);
    if (!await read(fin)) return null;
    bracket = { lo: s.startBlock, hi: fin };
    save({ nonce: bracket });
  }
  const n = await transition({ ...bracket, read, progress, checkpoint: b => save({ nonce: b }) });
  progress(`Reading payment events in block ${n}...`);
  const evs = await bounded(blockEvents(api, n), 35000, 'Payment events');
  const matches = evs.filter(e => e.section === 'computeChannel' && ['ForceOpenRequested', 'OfferAccepted'].includes(e.method) && e.data && normalize(e.data.agent) === addr && hex64(e.data.channelId) && (!s.plan?.miner || normalize(e.data.miner) === s.plan.miner) && (!s.plan?.escrow || (e.data.escrow !== undefined && rawNum(e.data.escrow) === require('./common.cjs').parseFlop(s.plan.escrow))));
  const ids = [...new Set(matches.map(e => String(e.data.channelId).toLowerCase()))];
  return ids.length === 1 ? { id: ids[0], block: n } : null;
}

// A Closed state is terminal for this channel ID. Locate its first closed finalized
// block and require an exact terminal event plus ExtrinsicSuccess before using it.
async function locateClosure(api, id, addr, { from, fin, checkpoint = {}, save = () => {}, progress = () => {} }) {
  const read = async n => {
    const hash = await bounded(api.rpc.chain.getBlockHash(n), 30000, 'Block hash');
    const at = await bounded(api.at(hash), 30000, 'Historical API');
    const c = readChannel(await bounded(at.query.computeChannel.channels(id), 30000, 'Channel state'));
    if (c && normalize(c.agent) !== addr) throw Error('Channel owner mismatch.');
    if (c && !['PendingAck', 'Open', 'Settling', 'Closed'].includes(c.state)) throw Error('Unexpected channel state.');
    return c?.state === 'Closed';
  };
  let bracket = checkpoint.close;
  if (!bracket || bracket.lo < from || bracket.hi > fin) {
    progress(`Checking channel history at block ${from}...`);
    if (from >= fin || await read(from)) return null;
    if (!await read(fin)) return null;
    bracket = { lo: from, hi: fin }; save({ close: bracket });
  }
  const n = await transition({ ...bracket, read, progress, checkpoint: b => save({ close: b }) });
  progress(`Reading closing transaction at block ${n}...`);
  const hash = await bounded(api.rpc.chain.getBlockHash(n), 30000, 'Closing block hash');
  const at = await bounded(api.at(hash), 30000, 'Closing block API');
  const evs = (await bounded(at.query.system.events(), 30000, 'Closing events')).map(toPlain);
  const matches = evs.filter(e => e.section === 'computeChannel' && TERMINAL.includes(e.method) && String(e.data?.channelId).toLowerCase() === id && e.idx !== null && evs.some(x => x.idx === e.idx && x.section === 'system' && x.method === 'ExtrinsicSuccess'));
  if (matches.length !== 1) return null;
  const block = await bounded(api.rpc.chain.getBlock(hash), 30000, 'Closing extrinsic');
  const terminal = matches[0];
  const tx = block.block.extrinsics[terminal.idx]?.hash.toHex();
  if (!hex64(tx)) return null;
  return { terminal: { block: n, method: terminal.method, data: terminal.data }, found: { hash, number: n, idx: terminal.idx }, tx };
}

// What the runtime documents for a channel in this state. The three calls are permissionless: expire_force_open
// refunds an unacknowledged force_open after its ack deadline, timeout refunds an Open channel that passed its
// maximum duration without a settlement, and finalize completes a force settled channel after its challenge window.
function describeNeed(ch, fin) {
  if (!ch) return { action: 'none', text: 'The channel does not exist on chain.' };
  if (ch.state === 'Closed') return { action: 'none', text: 'The channel is closed. Nothing is left to recover.' };
  if (ch.state === 'PendingAck') {
    if (!Number.isSafeInteger(ch.ackDeadline) || ch.ackDeadline < 0) return { action: 'none', text: 'The acknowledgement deadline is unavailable; no recovery call can be selected.' };
    if (fin > ch.ackDeadline) return { action: 'expire_force_open', text: `The miner never acknowledged and the ack deadline (block ${ch.ackDeadline}) has passed. The escrow can be refunded now.` };
    return { action: 'wait', blocks: ch.ackDeadline - fin + 1, text: `Waiting for the miner to acknowledge. The refund becomes possible after block ${ch.ackDeadline}, about ${ch.ackDeadline - fin + 1} seconds from the last finalized block ${fin}.` };
  }
  if (ch.state === 'Open') {
    if (!Number.isSafeInteger(ch.openedAt) || !Number.isSafeInteger(ch.maxDuration) || ch.openedAt < 0 || ch.maxDuration <= 0) return { action: 'none', text: 'The channel duration is unavailable; no recovery call can be selected.' };
    const end = ch.openedAt + ch.maxDuration;
    if (fin > end) return { action: 'timeout', text: `The channel is still Open after its maximum duration (block ${end}) without a settlement. The escrow can be refunded now.` };
    return { action: 'wait', blocks: end - fin + 1, text: `The channel is Open and still within its maximum duration. It can be refunded only after block ${end}, about ${end - fin + 1} seconds from the last finalized block ${fin}.` };
  }
  if (ch.state === 'Settling') {
    if (!Number.isSafeInteger(ch.challengeEnd) || ch.challengeEnd < 0) return { action: 'none', text: 'The challenge deadline is unavailable; no recovery call can be selected.' };
    if (fin > ch.challengeEnd) return { action: 'finalize', text: `The settlement was posted and its challenge window (until block ${ch.challengeEnd}) has passed. It can be finalized now.` };
    return { action: 'wait', blocks: ch.challengeEnd - fin + 1, text: `The settlement was posted. It can be finalized after block ${ch.challengeEnd}, about ${ch.challengeEnd - fin + 1} seconds from now.` };
  }
  return { action: 'none', text: `The channel is in state ${ch.state}, which has no documented recovery step.` };
}

// Verified facts about one channel: its state, what ended it and what it cost the wallet in fees.
async function channelReport(api, channelId, addr, { from, deadlineBlocks = ACK_WINDOW_BLOCKS + MAX_DURATION + 200 } = {}) {
  const id = channelId.toLowerCase();
  const finalizedHash = await retry(() => api.rpc.chain.getFinalizedHead());
  const fin = (await retry(() => api.rpc.chain.getHeader(finalizedHash))).number.toNumber();
  const at = await retry(() => api.at(finalizedHash));
  const ch = readChannel(await retry(() => at.query.computeChannel.channels(id)));
  const out = { id, found: Boolean(ch), state: ch ? ch.state : 'Missing', escrow: ch ? ch.escrow : null, finalized: fin, events: [], fees: 0n, refunded: null, terminal: null, openBlock: null, foreign: false, scanned: null };
  if (!ch) return out;
  if (normalize(ch.agent) !== addr) { out.foreign = true; return out; }
  out.channel = ch;
  const start = Math.max(0, from !== undefined ? from : ch.openedAt - ACK_WINDOW_BLOCKS - 50);
  const end = Math.min(fin, start + deadlineBlocks);
  out.scanned = [start, end];
  for (let i = start; i <= end && !out.terminal; i += SCAN_BATCH) {
    const batch = Array.from({ length: Math.min(SCAN_BATCH, end - i + 1) }, (_, j) => i + j);
    const blocks = await Promise.all(batch.map(async (n) => ({ n, evs: await blockEvents(api, n) })));
    for (const { n, evs } of blocks) {
      const mine = evs.filter((e) => e.section === 'computeChannel' && e.data && String(e.data.channelId).toLowerCase() === id);
      if (!mine.length) continue;
      const idxs = new Set(mine.map((e) => e.idx));
      for (const e of evs) {
        if (e.section === 'transactionPayment' && e.method === 'TransactionFeePaid' && idxs.has(e.idx) && normalize(e.data.who) === addr) out.fees += rawNum(e.data.actualFee);
      }
      for (const e of mine) {
        out.events.push({ block: n, method: e.method, data: e.data });
        if (e.method === 'ForceOpenRequested' && out.openBlock === null) out.openBlock = n;
        if (TERMINAL.includes(e.method) && !out.terminal) out.terminal = { block: n, method: e.method, data: e.data };
      }
    }
  }
  if (out.terminal && out.terminal.data && out.terminal.data.refunded !== undefined) out.refunded = rawNum(out.terminal.data.refunded);
  return out;
}

function printChannelReport(r, log) {
  log(`Channel ${r.id}`);
  if (!r.found) { log('  The channel does not exist on chain.'); return; }
  if (r.foreign) { log('  This channel belongs to a different wallet, so no details are shown.'); return; }
  log(`  State on chain: ${r.state} (finalized block ${r.finalized})`);
  log(`  Escrow: ${fmt(r.escrow)} FLOP`);
  if (r.openBlock !== null) log(`  Requested at block ${r.openBlock}`);
  const t = r.terminal;
  if (t) {
    if (t.method === 'ForceOpenExpired') log(`  Block ${t.block}: the miner did not acknowledge in time, the request expired. Escrow refunded: ${fmt(r.refunded ?? 0n)} FLOP.`);
    else if (t.method === 'TimedOutRefunded') log(`  Block ${t.block}: the channel timed out without a settlement. Escrow refunded: ${fmt(r.refunded ?? 0n)} FLOP.`);
    else if (t.method === 'Settled') log(`  Block ${t.block}: settled. Paid to the miner: ${fmt(rawNum(t.data.minerPaid))} FLOP, cooperative: ${t.data.cooperative}.`);
    else log(`  Block ${t.block}: ${t.method}.`);
  } else if (r.state === 'Closed') {
    log('  The channel is closed, but this check did not find the closing event in the scanned blocks.');
  }
  if (r.fees === null) log('  Total transaction fees were not independently located.');
  else log(`  Transaction fees your wallet paid for this channel: ${fmt(r.fees)} FLOP${r.scanned ? ` (blocks ${r.scanned[0]} to ${r.scanned[1]})` : ''}`);
  if (r.refunded !== null && r.escrow !== null) {
    log(r.refunded === r.escrow ? '  The whole escrow came back. This session cost fees only.' : `  Refunded ${fmt(r.refunded)} of ${fmt(r.escrow)} FLOP.`);
  }
}

// Short plain language reasons for what a failed CLI run reports. The original message is always printed in full as well.
function explainSessionError(message, diagnostics) {
  const m = String(message || '');
  const lines = [];
  if (/RPC unreachable|timed out after \d+ seconds?/i.test(m)) {
    lines.push('What this means: the CLI could not reach the FLOP Testnet RPC in time, The public RPC is sometimes slow. A connection failure usually happens before anything is sent, but this guide does not assume that.');
    lines.push('This guide gives the CLI 45 seconds for the connection (the CLI default is 10). To change it, set GUIDE_RPC_TIMEOUT_MS (5000 to 300000) before the run command.');
    lines.push('Whether a channel was opened is decided from the wallet nonce on the blockchain below, never from "channel: null" alone.');
  } else if (/\b402\b|payment required/i.test(m)) {
    lines.push('What this means: the miner answered HTTP 402 (payment refused) before doing any work.');
    lines.push('Common reasons: the escrow is below that miner\'s current minimum, or the starter session places (for wallets under 3.5 FLOP) are used up for today, or this wallet already had its starter session.');
    lines.push('Your escrow comes back when the channel expires. The fees for opening and closing the channel are not refunded.');
  } else if (/\b503\b|busy|not now|try again/i.test(m)) {
    lines.push('What this means: the miner is busy right now and did not serve the session. Nothing is charged for work that was not served, but the channel fees can still apply.');
  } else if (/ack(nowledg)?e?ment timed out|ACK_TIMEOUT/i.test(m) || (diagnostics && diagnostics.failure && diagnostics.failure.code === 'ACK_TIMEOUT')) {
    lines.push('What this means: the miner did not acknowledge the channel in time. The escrow is refunded after the ack deadline. The fees are not.');
  } else if (/outcome unknown/i.test(m)) {
    lines.push('What this means: the script cannot tell whether the channel was opened. It may have been. The checks below read the blockchain to find out.');
  } else if (/Unsupported runtime spec version/i.test(m)) {
    lines.push('What this means: the installed CLI is too old for the current network. Run the setup command again after updating the guide.');
  } else if (/insufficient|balance too low|inability to pay/i.test(m)) {
    lines.push('What this means: the wallet balance does not cover the escrow plus fees.');
  } else {
    lines.push('The miner or CLI reported the error shown above. The checks below read the blockchain to find out what it cost.');
  }
  return lines;
}

// In a live payment, avoid a second continuous block scanner competing with the CLI.
function watchFinalized({ connect, addr, startBlock, startNonce, plan, onChannel, log }) {
  let stopped = false, channelId = null, api, last, timer, wake;
  const pause = () => new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, 15000); });
  const loop = (async () => {
    try {
      await pause();
      if (stopped || !Number.isSafeInteger(startNonce)) return;
      api = await connect();
      if (stopped) return;
      const cp = {};
      while (!stopped) {
        try {
          const fin = await bounded(finalizedNumber(api), 30000, 'Monitor finalized head');
          if (stopped) break;
          if (!channelId) {
            const hit = await discoverChannel(api, addr, { startBlock, startNonce, startAlive: true, plan }, { fin, checkpoint: cp, save: x => { if (stopped) throw Error('Monitor stopped'); Object.assign(cp, x); }, progress: m => { if (stopped) throw Error('Monitor stopped'); log('  chain: ' + m); } });
            if (hit && !stopped) { channelId = hit.id; onChannel(channelId, hit.block); log(`  chain: payment channel found in finalized block ${hit.block}: ${channelId}`); }
          }
          if (channelId && !stopped) {
            const c = readChannel(await bounded(api.query.computeChannel.channels(channelId), 30000, 'Monitor channel state'));
            if (!stopped && c && c.state !== last) { last = c.state; log('  chain: channel state is ' + last); }
          }
        } catch { if (!stopped) log('  chain: RPC read failed; payment outcome remains unconfirmed.'); }
        if (!stopped) await pause();
      }
    } catch { if (!stopped) log('  chain: live status unavailable.'); }
    finally { if (api) await bounded(Promise.resolve(api.disconnect()), 2000, 'Monitor disconnect').catch(() => {}); }
  })();
  return { stop: async () => { stopped = true; clearTimeout(timer); wake?.(); if (api) await bounded(Promise.resolve(api.disconnect()), 2000, 'Monitor disconnect').catch(() => {}); await bounded(loop, 2000, 'Monitor stop').catch(() => {}); return { channelId }; } };
}

// Watches the chain while the CLI works and reports only what the blockchain shows. Failures here never stop the run.
function startMonitor({ connect, addr, startBlock, startNonce, plan, onChannel, log, sleep: sl = sleep, now = Date.now, intervalMs = 6000, quietMs = 30000 }) {
  if (onChannel) return watchFinalized({ connect, addr, startBlock, startNonce, plan, onChannel, log });
  let stopped = false, channelId = null, last = null, next = startBlock + 1, warned = false;
  const t0 = now();
  let lastNote = t0;
  const nap = async (ms) => { const end = now() + ms; while (!stopped && now() < end) await sl(Math.min(500, ms)); };
  const say = (m) => log('  chain: ' + m);
  const loop = (async () => {
    let api;
    try { api = await connect(); } catch { say('live status is not available. The run continues without it.'); return; }
    while (!stopped) {
      try {
        const head = (await retry(() => api.rpc.chain.getHeader())).number.toNumber();
        for (; next <= head && !stopped; next++) {
          for (const ev of await blockEvents(api, next)) {
            if (ev.section !== 'computeChannel' || !ev.data) continue;
            const d = ev.data;
            if (!channelId && OPEN_EVENTS.includes(ev.method) && normalize(d.agent) === addr && hex64(d.channelId)) {
              channelId = String(d.channelId).toLowerCase();
              say(`block ${next}: your payment channel was requested. Channel ${channelId}, escrow ${fmt(rawNum(d.escrow))} FLOP${d.ackDeadline ? `, the miner must acknowledge by block ${String(d.ackDeadline).replace(/,/g, '')}` : ''}.`);
              continue;
            }
            if (!channelId || String(d.channelId).toLowerCase() !== channelId) continue;
            if (ev.method === 'ChannelOpened') say(`block ${next}: the miner acknowledged the channel.`);
            else if (ev.method === 'Settled') say(`block ${next}: settled. The miner was paid ${fmt(rawNum(d.minerPaid))} FLOP, cooperative: ${d.cooperative}.`);
            else if (ev.method === 'ForceOpenExpired') say(`block ${next}: the request expired without an acknowledgement. Escrow refunded: ${fmt(rawNum(d.refunded))} FLOP.`);
            else if (ev.method === 'TimedOutRefunded') say(`block ${next}: the channel timed out. Escrow refunded: ${fmt(rawNum(d.refunded))} FLOP.`);
            else if (ev.method === 'SettlementPosted') say(`block ${next}: a settlement was posted. Its challenge window is open.`);
          }
        }
        if (channelId && !stopped) {
          const ch = readChannel(await retry(() => api.query.computeChannel.channels(channelId)));
          if (ch && ch.state !== last) {
            last = ch.state;
            const hint = { PendingAck: 'waiting for the miner to acknowledge', Open: 'the miner acknowledged, inference is running', Settling: 'settlement posted, challenge window open', Closed: 'the channel is closed' }[ch.state] || '';
            say(`channel state is ${ch.state}${hint ? ': ' + hint : ''}.`);
          }
        }
        if (!stopped && now() - lastNote >= quietMs) {
          say(`${Math.round((now() - t0) / 1000)} seconds so far, ${channelId ? 'the channel is on chain' : 'no channel on chain yet'}. Press Ctrl+C only if you must. The run continues.`);
          lastNote = now();
        }
      } catch {
        if (!warned) { warned = true; say('a chain read failed. It will keep trying. The run continues.'); }
      }
      await nap(intervalMs);
    }
    try { await api.disconnect(); } catch { /* ignore */ }
  })();
  return { stop: async () => { stopped = true; await bounded(loop, 5000, 'Monitor stop').catch(() => {}); return { channelId }; } };
}

function describeError(api, err) {
  try {
    if (err.isModule && api.registry) { const m = api.registry.findMetaError(err.asModule); return `${m.section}.${m.name}`; }
  } catch { /* fall through */ }
  return clean(String(err), 200);
}

// Signs and submits one extrinsic, then waits for finality. Resolves with { ok } and never rejects.
function submitExtrinsic(api, tx, pair, { expect, timeoutMs = 240000 } = {}) {
  return new Promise((resolve) => {
    let unsub = null, done = false, inBlock = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { if (unsub) unsub(); } catch { /* ignore */ } resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, uncertain: true, message: 'No final answer arrived in time. The transaction may still be included.' }), timeoutMs);
    tx.signAndSend(pair, (res) => {
      if (res.dispatchError) return finish({ ok: false, message: 'The chain rejected the call: ' + describeError(api, res.dispatchError) });
      if (res.status.isInBlock) inBlock = true;
      if (res.status.isFinalized) {
        const hit = (res.events || []).find((r) => r.event && `${r.event.section}.${r.event.method}` === expect);
        return finish(hit ? { ok: true, txHash: res.txHash ? res.txHash.toHex() : null, data: hit.event.data.toHuman() } : { ok: false, uncertain: true, message: `Finalized, but the expected event ${expect} was not seen.` });
      }
    }).then((u) => { unsub = u; if (done) { try { u(); } catch { /* ignore */ } } })
      .catch((e) => finish({ ok: false, message: clean(e && e.message, 300), inBlock }));
  });
}

module.exports = {
  ACK_WINDOW_BLOCKS, SCAN_BATCH, TERMINAL, readChannel, finalizedNumber, blockEvents, describeNeed, channelReport, printChannelReport,
  explainSessionError, startMonitor, submitExtrinsic, discoverChannel, locateClosure, walletEvidence, accountNonce, accountState, inclusionBound, SAFE_AFTER_BLOCKS, LEGACY_LAG_MARGIN, SAMPLE_GAP,
};
