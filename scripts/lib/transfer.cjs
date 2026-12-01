'use strict';
// Looks for the faucet's transfer on the blockchain, so a grant is confirmed by a real transfer record and not
// only by a balance that went up.
const { rawNum, retry, normalize } = require('./common.cjs');
const { blockEvents, finalizedNumber, SCAN_BATCH } = require('./channel.cjs');

const MAX_BACK_BLOCKS = 600;
const MAX_FORWARD_BLOCKS = 2000;

function transfersIn(evs, { to, from, minAmount, idx }) {
  return evs.filter((e) => e.section === 'balances' && e.method === 'Transfer' && (idx === undefined || e.idx === idx)
    && normalize(e.data.to) === to && (!from || normalize(e.data.from) === from) && rawNum(e.data.amount) >= minAmount)
    .map((e) => ({ from: normalize(e.data.from), to, amount: rawNum(e.data.amount), idx: e.idx }));
}

async function extrinsicIndex(api, n, txHash) {
  const block = await retry(async () => api.rpc.chain.getBlock(await api.rpc.chain.getBlockHash(n)));
  return block.block.extrinsics.findIndex((x) => x.hash.toHex() === txHash);
}

// Finds a transfer of at least minAmount to `to`, optionally from `from`, and says whether its block is finalized.
// With a txHash the transfer must come from that exact extrinsic. Without one, blocks after fromBlock are searched.
async function proveTransfer(api, { to, from, minAmount, txHash, txBlock, fromBlock }) {
  const fin = await finalizedNumber(api);
  const head = (await retry(() => api.rpc.chain.getHeader())).number.toNumber();
  const result = (n, t) => ({ found: true, block: n, amount: t.amount, from: t.from, finalized: n <= fin, finalizedBlock: fin });

  if (txHash) {
    const candidates = [];
    if (txBlock !== undefined) candidates.push(txBlock);
    else for (let n = head; n > Math.max(0, head - MAX_BACK_BLOCKS); n--) candidates.push(n);
    for (let i = 0; i < candidates.length; i += SCAN_BATCH) {
      const batch = candidates.slice(i, i + SCAN_BATCH);
      const idxs = await Promise.all(batch.map((n) => extrinsicIndex(api, n, txHash)));
      const hit = idxs.findIndex((x) => x >= 0);
      if (hit < 0) continue;
      const n = batch[hit];
      const t = transfersIn(await blockEvents(api, n), { to, from, minAmount, idx: idxs[hit] });
      return t.length ? result(n, t[0]) : { found: false, reason: 'The transaction exists but holds no matching transfer to your wallet.', block: n };
    }
    return { found: false, reason: 'The transaction was not found in the searched blocks.' };
  }

  if (fromBlock === undefined) return { found: false, reason: 'No starting block is known.' };
  const end = Math.min(head, fromBlock + MAX_FORWARD_BLOCKS);
  for (let n = Math.max(0, fromBlock); n <= end; n += SCAN_BATCH) {
    const batch = Array.from({ length: Math.min(SCAN_BATCH, end - n + 1) }, (_, j) => n + j);
    const all = await Promise.all(batch.map(async (b) => ({ b, evs: await blockEvents(api, b) })));
    for (const { b, evs } of all) {
      const t = transfersIn(evs, { to, from, minAmount });
      if (t.length) return result(b, t[0]);
    }
  }
  return { found: false, scannedTo: end, reason: `No matching transfer in blocks ${fromBlock} to ${end}.` };
}

module.exports = { proveTransfer, transfersIn };
