'use strict';
// Reading, watching and recovering compute channels. Everything here is read only except submitExtrinsic,
// which the recover command calls once, after an explicit YES and the wallet password.
const { fmt, rawNum, hex64, sleep, clean, retry, normalize, MAX_DURATION } = require('./common.cjs');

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
  log(`  Transaction fees your wallet paid for this channel: ${fmt(r.fees)} FLOP${r.scanned ? ` (blocks ${r.scanned[0]} to ${r.scanned[1]})` : ''}`);
  if (r.refunded !== null && r.escrow !== null) {
    log(r.refunded === r.escrow ? '  The whole escrow came back. This session cost fees only.' : `  Refunded ${fmt(r.refunded)} of ${fmt(r.escrow)} FLOP.`);
  }
}

// Short plain language reasons for what a failed CLI run reports. The original message is always printed in full as well.
function explainSessionError(message, diagnostics) {
  const m = String(message || '');
  const lines = [];
  if (/\b402\b|payment required/i.test(m)) {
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

// Watches the chain while the CLI works and reports only what the blockchain shows. Failures here never stop the run.
function startMonitor({ connect, addr, startBlock, log, sleep: sl = sleep, now = Date.now, intervalMs = 6000, quietMs = 30000 }) {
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
  return { stop: async () => { stopped = true; await loop; return { channelId }; } };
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
  explainSessionError, startMonitor, submitExtrinsic,
};
