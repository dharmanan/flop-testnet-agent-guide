'use strict';
// Fast verification: transaction hash proofs, wallet nonce evidence, explorer hints, pinned miners and argument parsing.
// Everything runs against an in memory chain. Nothing here touches the network or ~/.flop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir, FakeChain, ACCT, UNIT, MODEL14, hex, flop, fakeHttp } = require('./helpers.cjs');
process.env.GUIDE_DIR = tmpDir();
const c = require('../scripts/chain.cjs');
const CH = require('../scripts/lib/channel.cjs');
const M = require('../scripts/lib/miners.cjs');
const { proveTransfer, QUICK_BACK_BLOCKS } = require('../scripts/lib/transfer.cjs');

const TX = hex('a');
const base = { to: ACCT.agent, from: ACCT.faucet, minAmount: UNIT, fromBlock: 0, txHash: TX };
const putTransfer = (chain, n, tx = TX, to = ACCT.agent) => { chain.extrinsic(n, tx); chain.event(n, 'balances', 'Transfer', { from: ACCT.faucet, to, amount: UNIT.toString() }, 0); };

// ---- proof of a faucet transfer from its transaction hash ----

test('hash proof: an explorer hint is verified against the block and needs a handful of requests', async () => {
  const chain = new FakeChain({ head: 5000, fin: 4990 });
  putTransfer(chain, 4995);
  const r = await proveTransfer(chain.api(), { ...base, hint: async (tx) => { assert.equal(tx, TX); return 4995; } });
  assert.equal(r.found, true); assert.equal(r.block, 4995); assert.equal(r.finalized, false); assert.equal(r.finalizedBlock, 4990);
  assert.ok(chain.stats.getBlock <= 2, `read ${chain.stats.getBlock} block bodies`);
  assert.ok(chain.stats.events <= 2);
});

test('hash proof: without a hint the newest blocks are read first, not every block since the start', async () => {
  const chain = new FakeChain({ head: 5000, fin: 4990 });
  putTransfer(chain, 4985);
  const r = await proveTransfer(chain.api(), base);
  assert.equal(r.found, true); assert.equal(r.block, 4985); assert.equal(r.finalized, true);
  assert.ok(chain.stats.getBlock < 40, `read ${chain.stats.getBlock} block bodies; a forward scan from block 0 needs thousands`);
});

test('hash proof: a hint that is wrong, out of range, failing or for another transaction is ignored', async () => {
  for (const hint of [async () => 100, async () => 99999, async () => { throw Error('explorer down'); }, async () => null, async () => 'abc', async () => 4996]) {
    const chain = new FakeChain({ head: 5000, fin: 4990 });
    putTransfer(chain, 4985);
    chain.extrinsic(4996, hex('b'));
    const r = await proveTransfer(chain.api(), { ...base, hint });
    assert.equal(r.found, true); assert.equal(r.block, 4985);
  }
});

test('hash proof: the block must hold the hash and a transfer to this wallet from the faucet', async () => {
  const chain = new FakeChain({ head: 100, fin: 90 });
  putTransfer(chain, 95, TX, ACCT.other);
  const r = await proveTransfer(chain.api(), { ...base, hint: async () => 95 });
  assert.equal(r.found, false); assert.equal(r.complete, true);
  const other = new FakeChain({ head: 100, fin: 90 });
  putTransfer(other, 95, hex('b'));
  assert.equal((await proveTransfer(other.api(), { ...base, hint: async () => 95 })).found, false);
  const small = new FakeChain({ head: 100, fin: 90 });
  putTransfer(small, 95); small.event(95, 'balances', 'Transfer', { from: ACCT.faucet, to: ACCT.agent, amount: '1' }, 5);
  assert.equal((await proveTransfer(small.api(), { ...base, minAmount: UNIT * 2n, hint: async () => 95 })).found, false);
});

test('hash proof: a hint below the starting block is ignored', async () => {
  const chain = new FakeChain({ head: 100, fin: 90 });
  putTransfer(chain, 50);
  assert.equal((await proveTransfer(chain.api(), { ...base, fromBlock: 60, hint: async () => 50 })).found, false);
});

test('hash proof: a reorganization while verifying is an error, never a result', async () => {
  const chain = new FakeChain({ head: 5000, fin: 4990 });
  putTransfer(chain, 4995);
  const api = chain.api(); const original = api.rpc.chain.getBlockHash; let tipReads = 0;
  api.rpc.chain.getBlockHash = async (n) => (n === 5000 && ++tipReads > 1 ? 'changed' : original(n));
  await assert.rejects(proveTransfer(api, { ...base, hint: async () => 4995 }), /reorganized/);
  const api2 = chain.api(); let reads = 0;
  api2.rpc.chain.getBlockHash = async (n) => (n === 4995 && ++reads > 1 ? 'other' : original(n));
  await assert.rejects(proveTransfer(api2, { ...base, hint: async () => 4995 }), /reorganized/);
});

test('hash proof: reading every block from the start to the head newest first is a complete answer, a partial one is not', async () => {
  const none = new FakeChain({ head: 100, fin: 90 });
  const r = await proveTransfer(none.api(), base);
  assert.equal(r.found, false); assert.equal(r.complete, true); assert.equal(r.scannedTo, 100);
  const far = new FakeChain({ head: 5000, fin: 4990 });
  putTransfer(far, 300);
  const first = await proveTransfer(far.api(), base);
  assert.equal(first.found, true, 'the forward scan still finds an old transfer');
  const missing = new FakeChain({ head: 5000, fin: 4990 });
  const second = await proveTransfer(missing.api(), base);
  assert.equal(second.found, false); assert.equal(second.complete, false, 'a window smaller than the range is never reported as complete');
  assert.ok(QUICK_BACK_BLOCKS < 5000);
});

test('hash proof: a saved block number is checked directly', async () => {
  const chain = new FakeChain({ head: 5000, fin: 4990 });
  putTransfer(chain, 4000);
  const r = await proveTransfer(chain.api(), { ...base, txBlock: 4000 });
  assert.equal(r.found, true); assert.equal(r.block, 4000); assert.ok(chain.stats.getBlock <= 2);
});

test('hash proof: without a transaction hash the forward scan is unchanged', async () => {
  const chain = new FakeChain({ head: 5000, fin: 4990 });
  chain.event(1500, 'balances', 'Transfer', { from: ACCT.faucet, to: ACCT.agent, amount: UNIT.toString() });
  const r = await proveTransfer(chain.api(), { to: ACCT.agent, from: ACCT.faucet, minAmount: UNIT, fromBlock: 0, hint: async () => assert.fail('no hint without a hash') });
  assert.equal(r.found, true); assert.equal(r.block, 1500);
});

// ---- explorer hint ----

const EXP = 'https://testnet.flopscan.io/api/transactions/';
test('explorer hint: only a matching hash with a sane block number is used, and every failure means no hint', async () => {
  const run = async (answer) => { c.hooks.fetchJson = fakeHttp({ [EXP]: answer }); return c.explorerTxBlock(TX); };
  assert.equal(await run({ hash: TX, blockNumber: 483163, blockHash: hex('c') }), 483163);
  assert.equal(await run({ hash: TX.toUpperCase().replace('0X', '0x'), blockNumber: 7 }), 7);
  for (const bad of [{ hash: hex('b'), blockNumber: 5 }, { hash: TX, blockNumber: -1 }, { hash: TX, blockNumber: 1.5 }, { hash: TX, blockNumber: '5' }, { hash: TX }, { __status: 404, body: {} }, { __status: 500, body: { hash: TX, blockNumber: 5 } }, new Error('down')]) {
    assert.equal(await run(bad), null);
  }
  assert.equal(await c.explorerTxBlock('not a hash'), null);
  const seen = [];
  c.hooks.fetchJson = async (u) => { seen.push(u); throw Error('x'); };
  await c.explorerTxBlock(TX);
  assert.deepEqual(seen, [EXP + TX], 'one lookup, hash in lower case, nothing else is sent');
});

test('explorer hint: a slow explorer is cut off after a few seconds', async () => {
  c.hooks.fetchJson = () => new Promise(() => {});
  const t0 = Date.now();
  const p = c.explorerTxBlock(TX);
  const r = await Promise.race([p, new Promise((res) => setTimeout(() => res('slow'), 9000))]);
  assert.equal(r, null); assert.ok(Date.now() - t0 < 8000);
});

// ---- wallet nonce evidence ----

const A = ACCT.agent;
const ev = (chain, o = {}) => CH.walletEvidence(chain.api(), A, { startBlock: 900, finishedBlock: 905, finishedHead: 905, ...o });
// A funded wallet with the given nonce history.
const wallet = (history, { head = 1000, fin = 990 } = {}) => { const chain = new FakeChain({ head, fin }); chain.setBalance(A, flop('1')); chain.setNonces(A, history); return chain; };
const openEv = (chain, n, id = hex('7')) => chain.event(n, 'computeChannel', 'ForceOpenRequested', { channelId: id, agent: A, miner: ACCT.tmMiner, escrow: '1', ackDeadline: '1592' }, 1);

test('nonce evidence: an unchanged finalized nonce, nothing pending and an expired window prove that nothing was signed', async () => {
  const chain = wallet([[0, 3]]);
  const r = await ev(chain);
  assert.equal(r.verdict, 'none'); assert.equal(r.nonceStart, 3); assert.equal(r.nonceNow, 3); assert.equal(r.finalized, 990);
  assert.equal(chain.stats.events, 0, 'no block was scanned'); assert.equal(r.samples, 4); assert.ok(chain.stats.nonceReads <= 5, `${chain.stats.nonceReads} state reads`);
});

test('nonce evidence: a late inclusion is still possible until the 64 block era has surely passed', async () => {
  const chain = wallet([[0, 3]]);
  const r = await ev(chain, { finishedBlock: 950 });
  assert.equal(r.verdict, 'early'); assert.equal(r.waitBlocks, 40);
  assert.equal((await ev(chain, { finishedBlock: 910 })).verdict, 'none');
  assert.equal(CH.SAFE_AFTER_BLOCKS, 80);
});

test('nonce evidence: a transaction waiting in the pool, or one in an unfinalized block, blocks the conclusion', async () => {
  const chain = wallet([[0, 3]]); chain.setNextIndex(A, 4);
  assert.equal((await ev(chain)).verdict, 'pending');
  const unfinalized = wallet([[0, 3], [995, 4]]);
  assert.equal((await ev(unfinalized)).verdict, 'pending', 'the head already shows nonce 4, the finalized state does not');
});

test('nonce evidence: the wallet transactions are located by bisection and their channel is found', async () => {
  const chain = wallet([[0, 3], [950, 4]]);
  openEv(chain, 950);
  const r = await ev(chain);
  assert.equal(r.verdict, 'channels'); assert.deepEqual(r.channels, [hex('7')]); assert.deepEqual(r.blocks, [950]);
  assert.ok(chain.stats.nonceReads <= 12, `${chain.stats.nonceReads} state reads`); assert.equal(chain.stats.events, 1);
});

test('nonce evidence: several transactions in different blocks are all located', async () => {
  const chain = wallet([[0, 3], [930, 4], [970, 6]]);
  chain.event(930, 'balances', 'Transfer', { from: A, to: ACCT.other, amount: '1' }, 1);
  openEv(chain, 970, hex('8'));
  const r = await ev(chain);
  assert.equal(r.verdict, 'channels'); assert.deepEqual(r.blocks, [930, 970]); assert.deepEqual(r.channels, [hex('8')]);
});

test('nonce evidence: transactions of this wallet that opened no channel do not block, but are not ignored', async () => {
  const chain = wallet([[0, 3], [960, 4]]);
  chain.event(960, 'balances', 'Transfer', { from: A, to: ACCT.other, amount: '1' }, 1);
  chain.event(960, 'computeChannel', 'ChannelOpened', { channelId: hex('9'), agent: ACCT.other, miner: ACCT.tmMiner }, 2);
  const r = await ev(chain);
  assert.equal(r.verdict, 'none'); assert.deepEqual(r.blocks, [960]); assert.equal(chain.stats.events, 1);
});

test('nonce evidence: missing or inconsistent readings never clear anything', async () => {
  const none = new FakeChain({ head: 1000, fin: 990 });
  assert.equal((await ev(none)).verdict, 'unknown');
  const back = wallet([[0, 3]]);
  assert.equal((await ev(back, { startNonce: 5, startAlive: true })).verdict, 'unknown');
  const many = wallet([[0, 3], [950, 20]]);
  assert.equal((await ev(many)).verdict, 'unknown');
  const broken = new FakeChain({ head: 1000, fin: 990 }); broken.setNonces(A, [[0, 3]]);
  const api = broken.api(); api.rpc.chain.getFinalizedHead = async () => { throw Error('RPC down'); };
  const r = await CH.walletEvidence(api, A, { startBlock: 900, finishedBlock: 905 });
  assert.equal(r.verdict, 'unknown'); assert.match(r.reason, /RPC down/);
  assert.equal((await CH.walletEvidence(broken.api(), A, { startBlock: 5000, finishedBlock: 5005 })).verdict, 'unknown');
  assert.equal((await CH.walletEvidence(broken.api(), A, { startBlock: undefined })).verdict, 'unknown');
});

test('nonce evidence: the state saved at the start is used when given, the historical state otherwise', async () => {
  const chain = wallet([[0, 3], [800, 4]]);
  const r = await ev(chain);
  assert.equal(r.nonceStart, 4); assert.equal(r.verdict, 'none');
  const full = chain.stats.nonceReads;
  assert.equal((await ev(chain, { startNonce: 4, startAlive: true })).verdict, 'none');
  assert.equal(chain.stats.nonceReads - full, full - 1, 'the start sample is not read again when it was saved');
  assert.equal((await ev(chain, { startNonce: 4 })).nonceStart, 4, 'a saved nonce without the saved liveness is not trusted, the chain is read');
  assert.equal((await ev(chain, { startNonce: 9, startAlive: true })).verdict, 'unknown', 'a saved start state that the chain contradicts proves nothing');
});

// ---- the assumptions behind the nonce evidence ----

test('nonce evidence: a nonce that goes down means the account was reaped and created again, so nothing is concluded', async () => {
  for (const history of [[[0, 5], [950, 0]], [[0, 5], [950, 2]], [[0, 5], [940, 6], [950, 1]]]) {
    const chain = wallet(history);
    const r = await ev(chain);
    assert.equal(r.verdict, 'unknown', JSON.stringify(history)); assert.match(r.reason, /removed and created again/);
  }
});

test('nonce evidence: an account that disappears during the window is not trusted, even if its nonce looks unchanged', async () => {
  const chain = wallet([[0, 0]]); chain.setLiveness(A, [[0, true], [964, false], [985, true]]);
  const r = await ev(chain);
  assert.equal(r.verdict, 'unknown'); assert.match(r.reason, /disappeared/);
  const lastSample = wallet([[0, 0]]); lastSample.setLiveness(A, [[0, true], [985, false]]);
  assert.equal((await ev(lastSample)).verdict, 'unknown');
  const dead = wallet([[0, 0]]); dead.setLiveness(A, [[0, true], [989, false]]);
  assert.equal((await ev(dead)).verdict, 'unknown', 'the finalized head is checked too');
});

test('nonce evidence: a wallet that was not funded yet at the start may be funded later without making the check unknown', async () => {
  const chain = wallet([[0, 0]]); chain.setLiveness(A, [[0, false], [950, true]]);
  assert.equal((await ev(chain)).verdict, 'none');
});

test('nonce evidence: sampling is dense enough to see a short reap, and it states the one case it cannot see', async () => {
  assert.equal(CH.SAMPLE_GAP, 64);
  const chain = wallet([[0, 0]]); chain.setLiveness(A, [[0, true], [901, false], [902, true]]);
  assert.equal((await ev(chain)).verdict, 'none', 'a reap and re-creation entirely between two samples is the documented blind spot');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'channel.cjs'), 'utf8');
  assert.match(src, /can not be seen; it needs the wallet to be emptied and refilled/);
});

test('nonce evidence: account_nextIndex only proves that something waits, never that nothing does', async () => {
  const chain = wallet([[0, 3]]); chain.setNextIndex(A, 3);
  const early = await ev(chain, { finishedBlock: 950, finishedHead: 950 });
  assert.equal(early.verdict, 'early', 'an equal next index does not shorten the wait for the era');
  assert.equal((await ev(chain)).verdict, 'none');
  const behind = wallet([[0, 3]]); behind.setNextIndex(A, 2);
  assert.equal((await ev(behind)).verdict, 'unknown', 'a node that is behind the finalized state is not believed');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'channel.cjs'), 'utf8');
  assert.match(src, /an equal value is never proof that nothing is/);
});

test('nonce evidence: the window ends 80 blocks after the best block at the end of the run, not after the finalized one', async () => {
  assert.equal(CH.inclusionBound({ startBlock: 900, finishedBlock: 905, finishedHead: 960 }), 1040);
  assert.equal(CH.inclusionBound({ startBlock: 900, finishedBlock: 905, finishedHead: 905 }), 985);
  assert.equal(CH.inclusionBound({ startBlock: 900, finishedBlock: 905 }), 905 + 80 + CH.LEGACY_LAG_MARGIN, 'a record without the best block gets a lag allowance');
  assert.equal(CH.inclusionBound({ startBlock: 900 }), 900 + 80 + CH.LEGACY_LAG_MARGIN);
  assert.ok(Number.isNaN(CH.inclusionBound({})));
  const chain = wallet([[0, 3]]);
  const lag = await ev(chain, { finishedBlock: 905, finishedHead: 960 });
  assert.equal(lag.verdict, 'early'); assert.equal(lag.waitBlocks, 50);
  const legacy = await ev(chain, { finishedBlock: 905, finishedHead: undefined });
  assert.equal(legacy.verdict, 'early'); assert.equal(legacy.waitBlocks, 905 + 80 + 400 - 990);
  assert.equal((await CH.walletEvidence(wallet([[0, 3]]).api(), A, { startBlock: 900, finishedBlock: undefined, finishedHead: 950 })).verdict, 'early');
});

test('nonce evidence: a window that is too long to sample safely is not decided from a few requests', async () => {
  const chain = wallet([[0, 3]], { head: 20000, fin: 19990 });
  const r = await CH.walletEvidence(chain.api(), A, { startBlock: 900, finishedBlock: 5000, finishedHead: 5000 });
  assert.equal(r.verdict, 'unknown'); assert.match(r.reason, /too long/);
  assert.equal(chain.stats.nonceReads, 0, 'nothing is read once the window is known to be too long');
  assert.ok((CH.SAMPLE_GAP * 11) >= 700);
});

test('nonce evidence: a state that cannot be read while locating the wallet transactions is unknown, not none', async () => {
  const down = wallet([[0, 3], [950, 4]]);
  const api = down.api(); const at = api.at; let n = 0;
  api.at = async (h) => { const b = Number(String(h).slice(1)); if (b !== 990 && b !== 900 && ++n > 3) throw Error('state discarded'); return at(h); };
  const r = await CH.walletEvidence(api, A, { startBlock: 900, finishedBlock: 905, finishedHead: 905 });
  assert.equal(r.verdict, 'unknown'); assert.match(r.reason, /state discarded/);
  const none = wallet([[0, 3]]);
  const api2 = none.api(); const at2 = api2.at;
  api2.at = async (h) => { const b = Number(String(h).slice(1)); if (b === 900) throw Error('state discarded'); return at2(h); };
  assert.equal((await CH.walletEvidence(api2, A, { startBlock: 900, finishedBlock: 905, finishedHead: 905 })).verdict, 'unknown', 'a pruned starting state is unknown, not none');
});

// ---- the RPC wait given to the CLI ----

test('CLI RPC timeout: 45 seconds by default, a bounded override, invalid values are refused', () => {
  assert.equal(c.cliRpcTimeoutMs({}), 45000);
  assert.equal(c.cliRpcTimeoutMs({ GUIDE_RPC_TIMEOUT_MS: ' 90000 ' }), 90000);
  assert.equal(c.cliRpcTimeoutMs({ GUIDE_RPC_TIMEOUT_MS: '5000' }), 5000);
  for (const v of ['abc', '4999', '300001', '-5', '1e5', '12.5', '0x10']) assert.throws(() => c.cliRpcTimeoutMs({ GUIDE_RPC_TIMEOUT_MS: v }), /GUIDE_RPC_TIMEOUT_MS/);
});

// ---- choosing a listed miner ----

const tm = (over = {}) => ({ source: 'tensormesh', name: 'edge-18', model: 'qwen/qwen3-14b', miner: ACCT.tmMiner, endpoint: 'https://edge-18.f.tensormesh.app', modelHash: MODEL14, min: flop('0.9'), maxTurns: 8, ...over });
const ty = (over = {}) => ({ source: 'tayadesu', name: 'm2', model: 'qwen/qwen3-8b', miner: ACCT.tyMiner, endpoint: 'https://m2.138-201-203-184.sslip.io', min: flop('3.5'), waiting: 0, load: 0, busy: false, ...over });
function select({ verify: custom, tm: tmList, ty: tyList, ...o } = {}) {
  const verified = [];
  const run = M.selectSession({
    free: flop('1'), getHint: async () => null, rng: () => 0.3,
    getTensormesh: async () => ({ candidates: tmList || [tm(), tm({ name: 'edge-19', miner: ACCT.tmMiner2, endpoint: 'https://edge-19.f.tensormesh.app' })] }),
    getTayadesu: async () => ({ candidates: tyList || [ty()] }),
    verify: async (cand, escrow) => { verified.push(cand.miner); return custom ? custom(cand, escrow) : { ok: true, reasons: [], modelHash: cand.modelHash || MODEL14, chainMin: null }; },
    ...o,
  });
  return run.then((r) => ({ ...r, verified }));
}

test('chosen miner: the listed miner is used, always, whatever the random order is', async () => {
  for (const rng of [() => 0, () => 0.3, () => 0.99]) {
    const r = await select({ minerArg: ACCT.tmMiner2, rng });
    assert.equal(r.pick.miner, ACCT.tmMiner2); assert.equal(r.pick.endpoint, 'https://edge-19.f.tensormesh.app'); assert.equal(r.escrow, M.STARTER);
    assert.deepEqual(r.verified, [ACCT.tmMiner2], 'only the chosen miner was checked');
  }
  const r = await select({ minerArg: ACCT.tmMiner, endpointArg: 'https://edge-18.f.tensormesh.app', modelArg: 'qwen/qwen3-14b' });
  assert.equal(r.pick.miner, ACCT.tmMiner); assert.equal(r.kind, 'starter'); assert.equal(r.check.ok, true);
});

test('chosen miner: price, availability and chain checks still decide, and nobody else is substituted', async () => {
  const r = await select({ minerArg: ACCT.tmMiner, verify: (cand) => (cand.miner === ACCT.tmMiner ? { ok: false, reasons: ['the miner is not active on chain'], chainMin: null } : { ok: true, reasons: [], modelHash: MODEL14 }) });
  assert.match(r.stop, /did not pass the checks/); assert.match(r.stop, /No other miner was used instead/);
  assert.ok(r.notes.some((n) => /not active on chain/.test(n))); assert.deepEqual(r.verified, [ACCT.tmMiner]);
  const dear = await select({ minerArg: ACCT.tmMiner, tm: [tm({ min: flop('2') })] });
  assert.match(dear.stop, /listed \(qwen\/qwen3-14b \(minimum 2 FLOP\)\)/); assert.deepEqual(dear.verified, []);
  const notListed = await select({ minerArg: ACCT.other });
  assert.match(notListed.stop, /not in the lists/); assert.deepEqual(notListed.verified, []);
  const wrongEndpoint = await select({ minerArg: ACCT.tmMiner, endpointArg: 'https://evil.example.com' });
  assert.match(wrongEndpoint.stop, /does not match the listed endpoint/); assert.deepEqual(wrongEndpoint.verified, []);
  const notReady = await select({ minerArg: ACCT.tmMiner, tm: [] });
  assert.match(notReady.stop, /not in the lists/);
});

test('chosen miner: a Tayadesu miner is chosen with a regular balance, and the model follows the miner', async () => {
  const r = await select({ free: flop('5'), minerArg: ACCT.tyMiner });
  assert.equal(r.source, 'tayadesu'); assert.equal(r.pick.miner, ACCT.tyMiner); assert.equal(r.escrow, flop('3.5'));
  const bothLists = await select({ free: flop('5'), minerArg: ACCT.tmMiner });
  assert.equal(bothLists.source, 'tensormesh'); assert.equal(bothLists.escrow, M.REGULAR_MIN); assert.deepEqual(bothLists.verified, [ACCT.tmMiner]);
  const own = await select({ minerArg: ACCT.tmMiner, tm: [tm({ model: 'qwen/qwen3-4b', modelHash: hex('4') }), tm()] });
  assert.equal(own.pick.model, 'qwen/qwen3-14b', 'the default model comes first');
  const onlyOther = await select({ minerArg: ACCT.tmMiner, tm: [tm({ model: 'qwen/qwen3-4b', modelHash: hex('4') })] });
  assert.equal(onlyOther.pick.model, 'qwen/qwen3-4b');
  const wrongModel = await select({ minerArg: ACCT.tmMiner, modelArg: 'qwen/qwen3-8b' });
  assert.match(wrongModel.stop, /listed/);
  const busy = await select({ free: flop('5'), minerArg: ACCT.tyMiner, ty: [ty({ busy: true })], tm: [] });
  assert.match(busy.stop, /No other miner was used instead/);
});

test('without a chosen miner the selection is unchanged', async () => {
  const r = await select();
  assert.equal(r.source, 'tensormesh'); assert.ok(r.verified.length >= 1);
});

// ---- command line of run ----

test('run arguments: model, miner and endpoint are validated', () => {
  const p = c.parsePlanArgs(['qwen/qwen3-14b', '--miner', ACCT.tmMiner, '--endpoint', 'https://edge-18.f.tensormesh.app']);
  assert.deepEqual(p, { model: 'qwen/qwen3-14b', miner: ACCT.tmMiner, endpoint: 'https://edge-18.f.tensormesh.app' });
  assert.deepEqual(c.parsePlanArgs([`--miner=${ACCT.tmMiner}`]), { model: undefined, miner: ACCT.tmMiner, endpoint: null });
  assert.deepEqual(c.parsePlanArgs('Qwen/Qwen3-14B'), { model: 'qwen/qwen3-14b', miner: null, endpoint: null });
  assert.deepEqual(c.parsePlanArgs([]), { model: undefined, miner: null, endpoint: null });
  assert.deepEqual(c.parsePlanArgs(['--miner', ACCT.tmMiner, 'qwen/qwen3-8b']).model, 'qwen/qwen3-8b');
  for (const bad of [['--miner'], ['--miner', 'not-an-address'], ['--miner', ACCT.tmMiner, '--miner', ACCT.tmMiner2], ['--endpoint', 'https://x.tensormesh.app'],
    ['--miner', ACCT.tmMiner, '--endpoint', 'http://edge-18.f.tensormesh.app'], ['--miner', ACCT.tmMiner, '--endpoint', 'https://edge-18.f.tensormesh.app/path'],
    ['--miner', ACCT.tmMiner, '--endpoint', 'https://user@edge-18.f.tensormesh.app'], ['a', 'b'], ['--unknown'], ['bad model!'], ['--miner', '--endpoint']]) {
    assert.throws(() => c.parsePlanArgs(bad), Error, JSON.stringify(bad));
  }
});

test('usability: what a balance allows is stated per miner', () => {
  const t = tm();
  assert.equal(c.usability(flop('1'), t, 'tensormesh').ok, true);
  assert.match(c.usability(flop('0.9'), t, 'tensormesh').text, /needs at least 0\.95 FLOP, you have 0\.9/);
  assert.equal(c.usability(flop('1'), tm({ min: flop('2') }), 'tensormesh').ok, false);
  assert.equal(c.usability(flop('5'), tm({ min: flop('2') }), 'tensormesh').ok, true);
  assert.equal(c.usability(flop('1'), ty(), 'tayadesu').ok, false);
  assert.match(c.usability(flop('3.55'), ty(), 'tayadesu').text, /usable now, escrow 3\.5 FLOP/);
  assert.match(c.usability(flop('9'), ty({ busy: true }), 'tayadesu').text, /busy/);
  assert.equal(c.usability(undefined, t, 'tensormesh').ok, null);
});
