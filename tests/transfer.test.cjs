'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeChain, ACCT, UNIT, hex } = require('./helpers.cjs');
const { proveTransfer } = require('../scripts/lib/transfer.cjs');
const args = { to: ACCT.agent, from: ACCT.faucet, minAmount: UNIT, fromBlock: 0 };

test('bounded scans resume from finalized checkpoints and do not claim completion early', async () => {
  const chain = new FakeChain({ head: 2505, fin: 2500 });
  chain.event(2400, 'balances', 'Transfer', { from: ACCT.faucet, to: ACCT.agent, amount: UNIT.toString() });
  let checkpoint;
  const first = await proveTransfer(chain.api(), { ...args, onCheckpoint: (v) => { checkpoint = v; } });
  assert.equal(first.complete, false); assert.equal(checkpoint.block, 1999);
  const second = await proveTransfer(chain.api(), { ...args, checkpoint });
  assert.equal(second.found, true); assert.equal(second.block, 2400); assert.equal(second.finalized, true);
});

test('unfinalized blocks are rescanned, and a replaced checkpoint is rejected', async () => {
  const chain = new FakeChain({ head: 12, fin: 10 });
  let checkpoint;
  const first = await proveTransfer(chain.api(), { ...args, fromBlock: 9, onCheckpoint: (v) => { checkpoint = v; } });
  assert.equal(first.complete, true); assert.equal(checkpoint.block, 10);
  chain.event(11, 'balances', 'Transfer', { from: ACCT.faucet, to: ACCT.agent, amount: UNIT.toString() });
  const second = await proveTransfer(chain.api(), { ...args, fromBlock: 9, checkpoint });
  assert.equal(second.found, true); assert.equal(second.finalized, false);
  await assert.rejects(proveTransfer(chain.api(), { ...args, fromBlock: 9, checkpoint: { block: 10, hash: 'wrong' } }), /checkpoint/);
});

test('a reorganization or read failure cannot report a complete scan', async () => {
  const chain = new FakeChain({ head: 12, fin: 10 });
  const api = chain.api(); let reads = 0; const original = api.rpc.chain.getBlockHash;
  api.rpc.chain.getBlockHash = async (n) => { if (n === 12 && ++reads > 1) return 'changed'; return original(n); };
  await assert.rejects(proveTransfer(api, { ...args, fromBlock: 9 }), /reorganized/);
  const broken = chain.api(); broken.rpc.chain.getBlockHash = async () => { throw Error('RPC down'); };
  await assert.rejects(proveTransfer(broken, args), /RPC down/);
  assert.equal((await proveTransfer(chain.api(), { ...args, fromBlock: undefined })).complete, false);
});

test('transaction hash must match the extrinsic containing the transfer', async () => {
  const chain = new FakeChain({ head: 12, fin: 10 });
  chain.extrinsic(11, hex('a')); chain.event(11, 'balances', 'Transfer', { from: ACCT.faucet, to: ACCT.agent, amount: UNIT.toString() });
  assert.equal((await proveTransfer(chain.api(), { ...args, fromBlock: 9, txHash: hex('b') })).found, false);
  assert.equal((await proveTransfer(chain.api(), { ...args, fromBlock: 9, txHash: hex('a') })).found, true);
});

test('cancellation during a stalled RPC stops without advancing the checkpoint', async () => {
  const chain = new FakeChain({ head: 12, fin: 10 });
  const api = chain.api(); const controller = new AbortController(); let checkpoints = 0;
  api.rpc.chain.getFinalizedHead = () => new Promise(() => {});
  const pending = proveTransfer(api, { ...args, signal: controller.signal, onCheckpoint: () => { checkpoints++; } });
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.equal(checkpoints, 0);
});

test('aborted scan cannot save a checkpoint after pending RPC results return', async () => {
  const chain = new FakeChain({ head: 12, fin: 10 });
  const api = chain.api(); const controller = new AbortController(); let saved = 0;
  const original = api.rpc.chain.getBlockHash;
  let unblock;
  api.rpc.chain.getBlockHash = async (n) => { if (n === 9) await new Promise((r) => { unblock = r; }); return original(n); };
  const pending = proveTransfer(api, { ...args, fromBlock: 9, signal: controller.signal, onCheckpoint: () => { saved++; } });
  while (!unblock) await new Promise((r) => setImmediate(r));
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  unblock(); await new Promise((r) => setImmediate(r));
  assert.equal(saved, 0);
});
