'use strict';
// Check the canonical chain in bounded chunks. Persist only finalized checkpoints: the unfinalized
// tail is always checked again, because it can be reorganized after this process exits.
const { rawNum, retry, normalize, sleep } = require('./common.cjs');
const { blockEvents, SCAN_BATCH } = require('./channel.cjs');
const MAX_FORWARD_BLOCKS = 2000;

function transfersIn(evs, { to, from, minAmount, idx }) {
  return evs.filter((e) => e.section === 'balances' && e.method === 'Transfer' && (idx === undefined || e.idx === idx)
    && normalize(e.data.to) === to && (!from || normalize(e.data.from) === from) && rawNum(e.data.amount) >= minAmount)
    .map((e) => ({ from: normalize(e.data.from), to, amount: rawNum(e.data.amount), idx: e.idx }));
}
const hashString = (h) => typeof h === 'string' ? h : h.toHex();
const abortError = () => Object.assign(new Error('Transfer scan interrupted.'), { name: 'AbortError' });
function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.reject(abortError()); }
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}


async function proveTransfer(api, { to, from, minAmount, txHash, fromBlock, checkpoint, onCheckpoint = () => {}, onProgress = () => {}, signal }) {
  const read = (fn) => { if (signal?.aborted) throw abortError(); return abortable(retry(fn, (ms) => abortable(sleep(ms), signal)), signal); };
  if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) return { found: false, complete: false, reason: 'No trustworthy starting block is known.' };
  const finHash = await read(() => api.rpc.chain.getFinalizedHead());
  const fin = (await read(() => api.rpc.chain.getHeader(finHash))).number.toNumber();
  const head = (await read(() => api.rpc.chain.getHeader())).number.toNumber();
  if (head < fin) throw Error('Chain head is behind finalized head.');
  const tipHash = hashString(await read(() => api.rpc.chain.getBlockHash(head)));
  if (hashString(await read(() => api.rpc.chain.getBlockHash(fin))) !== hashString(finHash)) throw Error('Finalized head does not match canonical chain.');
  let start = fromBlock;
  if (checkpoint && Number.isSafeInteger(checkpoint.block) && checkpoint.block >= fromBlock && checkpoint.block <= fin && typeof checkpoint.hash === 'string') {
    const canonical = hashString(await read(() => api.rpc.chain.getBlockHash(checkpoint.block)));
    if (canonical !== checkpoint.hash) throw Error('Finalized scan checkpoint does not match the chain.');
    start = checkpoint.block + 1;
  }
  const end = Math.min(head, start + MAX_FORWARD_BLOCKS - 1);
  onProgress(`Checking blockchain transfers: blocks ${start} to ${end} (observed head: ${head}).`);
  for (let i = start; i <= end; i += SCAN_BATCH) {
    const ns = Array.from({ length: Math.min(SCAN_BATCH, end - i + 1) }, (_, j) => i + j);
    const batch = await Promise.all(ns.map(async (n) => {
      const hash = await read(() => api.rpc.chain.getBlockHash(n));
      let idx;
      if (txHash) {
        const b = await read(() => api.rpc.chain.getBlock(hash));
        idx = b.block.extrinsics.findIndex((x) => x.hash.toHex().toLowerCase() === txHash.toLowerCase());
        if (idx < 0) return { n, hash, transfers: [] };
      }
      return { n, hash, transfers: transfersIn(await abortable(blockEvents(api, n, hash, signal), signal), { to, from, minAmount, idx }) };
    }));
    // Check every canonical hash, in parallel rather than eight serial round trips.
    const currentHashes = await Promise.all(batch.map((entry) => read(() => api.rpc.chain.getBlockHash(entry.n))));
    let finalizedCheckpoint = null;
    for (const [index, entry] of batch.entries()) {
      if (hashString(currentHashes[index]) !== hashString(entry.hash)) throw Error('Chain reorganized during transfer scan.');
      if (entry.transfers.length && hashString(await read(() => api.rpc.chain.getBlockHash(head))) !== tipHash) throw Error('Chain reorganized during transfer scan.');
      if (entry.transfers.length) return { found: true, block: entry.n, amount: entry.transfers[0].amount, from: entry.transfers[0].from, finalized: entry.n <= fin, finalizedBlock: fin };
      if (entry.n <= fin) finalizedCheckpoint = { block: entry.n, hash: hashString(entry.hash) };
    }
    if (signal?.aborted) throw abortError();
    if (finalizedCheckpoint) await onCheckpoint(finalizedCheckpoint);
    onProgress(`Transfer scan: ${Math.min(i + SCAN_BATCH - 1, end)} / ${end}`);
  }
  // Ensure the snapshot of the unfinalized tip was not replaced while scanning.
  if (hashString(await read(() => api.rpc.chain.getBlockHash(head))) !== tipHash) throw Error('Chain reorganized during transfer scan.');
  return { found: false, complete: end >= head, scannedTo: end, reason: end >= head ? 'No matching transfer through the observed head.' : 'The scan has more blocks to check.' };
}
module.exports = { proveTransfer, transfersIn, abortable };
