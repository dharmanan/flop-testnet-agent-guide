'use strict';
// Check the canonical chain in bounded chunks. Persist only finalized checkpoints: the unfinalized
// tail is always checked again, because it can be reorganized after this process exits.
const { rawNum, retry, normalize } = require('./common.cjs');
const { blockEvents, SCAN_BATCH } = require('./channel.cjs');
const MAX_FORWARD_BLOCKS = 2000;

function transfersIn(evs, { to, from, minAmount, idx }) {
  return evs.filter((e) => e.section === 'balances' && e.method === 'Transfer' && (idx === undefined || e.idx === idx)
    && normalize(e.data.to) === to && (!from || normalize(e.data.from) === from) && rawNum(e.data.amount) >= minAmount)
    .map((e) => ({ from: normalize(e.data.from), to, amount: rawNum(e.data.amount), idx: e.idx }));
}
const hashString = (h) => typeof h === 'string' ? h : h.toHex();

async function proveTransfer(api, { to, from, minAmount, txHash, fromBlock, checkpoint, onCheckpoint = () => {} }) {
  if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) return { found: false, complete: false, reason: 'No trustworthy starting block is known.' };
  const finHash = await retry(() => api.rpc.chain.getFinalizedHead());
  const fin = (await retry(() => api.rpc.chain.getHeader(finHash))).number.toNumber();
  const head = (await retry(() => api.rpc.chain.getHeader())).number.toNumber();
  if (head < fin) throw Error('Chain head is behind finalized head.');
  const tipHash = hashString(await retry(() => api.rpc.chain.getBlockHash(head)));
  if (hashString(await retry(() => api.rpc.chain.getBlockHash(fin))) !== hashString(finHash)) throw Error('Finalized head does not match canonical chain.');
  let start = fromBlock;
  if (checkpoint && Number.isSafeInteger(checkpoint.block) && checkpoint.block >= fromBlock && checkpoint.block <= fin && typeof checkpoint.hash === 'string') {
    const canonical = hashString(await retry(() => api.rpc.chain.getBlockHash(checkpoint.block)));
    if (canonical !== checkpoint.hash) throw Error('Finalized scan checkpoint does not match the chain.');
    start = checkpoint.block + 1;
  }
  const end = Math.min(head, start + MAX_FORWARD_BLOCKS - 1);
  for (let i = start; i <= end; i += SCAN_BATCH) {
    const ns = Array.from({ length: Math.min(SCAN_BATCH, end - i + 1) }, (_, j) => i + j);
    const batch = await Promise.all(ns.map(async (n) => {
      const hash = await retry(() => api.rpc.chain.getBlockHash(n));
      let idx;
      if (txHash) {
        const b = await retry(() => api.rpc.chain.getBlock(hash));
        idx = b.block.extrinsics.findIndex((x) => x.hash.toHex().toLowerCase() === txHash.toLowerCase());
        if (idx < 0) return { n, hash, transfers: [] };
      }
      return { n, hash, transfers: transfersIn(await blockEvents(api, n, hash), { to, from, minAmount, idx }) };
    }));
    let finalizedCheckpoint = null;
    for (const entry of batch) {
      // Never trust events on a branch that changed during the read.
      const current = await retry(() => api.rpc.chain.getBlockHash(entry.n));
      if (hashString(current) !== hashString(entry.hash)) throw Error('Chain reorganized during transfer scan.');
      if (entry.transfers.length && hashString(await retry(() => api.rpc.chain.getBlockHash(head))) !== tipHash) throw Error('Chain reorganized during transfer scan.');
      if (entry.transfers.length) return { found: true, block: entry.n, amount: entry.transfers[0].amount, from: entry.transfers[0].from, finalized: entry.n <= fin, finalizedBlock: fin };
      if (entry.n <= fin) finalizedCheckpoint = { block: entry.n, hash: hashString(entry.hash) };
    }
    if (finalizedCheckpoint) await onCheckpoint(finalizedCheckpoint);
  }
  // Ensure the snapshot of the unfinalized tip was not replaced while scanning.
  if (hashString(await retry(() => api.rpc.chain.getBlockHash(head))) !== tipHash) throw Error('Chain reorganized during transfer scan.');
  return { found: false, complete: end >= head, scannedTo: end, reason: end >= head ? 'No matching transfer through the observed head.' : 'The scan has more blocks to check.' };
}
module.exports = { proveTransfer, transfersIn };
