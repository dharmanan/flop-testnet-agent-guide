'use strict';
// Test helpers: a small in memory blockchain, a fake HTTP layer and fake FLOP CLI scripts.
// Nothing here talks to the network, and nothing touches ~/.flop.
const fs = require('fs');
const os = require('os');
const path = require('path');

const GEN = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const UNIT = 10n ** 18n;
const flop = (s) => { const [w, f = ''] = String(s).split('.'); return BigInt(w) * UNIT + BigInt(f.padEnd(18, '0')); };
const hex = (c, n = 64) => '0x' + c.repeat(n).slice(0, n);

function tmpDir(prefix = 'guide-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(d, 0o700);
  return d;
}

// Public example accounts. None of them is a real wallet of anyone.
const ACCT = {
  agent: '5CtsF3DiD62V1Ed8iugkz2WMZiqfdAiJXJAcQ99Um1fKdbZA',
  faucet: '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw',
  tmMiner: '5FCWtR2RoEmTdgbuapEoJd9bjwL6o5Sj1qSUN1c5T8twonuC',
  tmMiner2: '5FkEZn3AVi7GMmD9qXqofzhWcjKHhbm2HBqHL3mZBKAbyu5M',
  tyMiner: '5GdiJAZLRpB4Ps3N8XsXCALwLgyrsSb5beV9xuZQsKevZmA3',
  other: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
};
const MODEL14 = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const VOUCHER = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';

const opt = (v) => (v === null || v === undefined ? { isSome: false } : { isSome: true, unwrap: () => v });
const num = (n) => ({ toNumber: () => n, toString: () => String(n) });

// A chain with numbered blocks. Tests add events and channels, and move head and fin to simulate time.
class FakeChain {
  constructor({ head = 1000, fin = 990 } = {}) {
    this.head = head; this.fin = fin;
    this.blocks = new Map();
    this.channels = new Map();
    this.channelHistory = new Map();
    this.accounts = new Map();
    this.miners = new Map();
    this.models = new Map();
    this.caps = new Map();
    this.rates = new Map();
    this.tariff = 41335978835n;
    this.ed = flop('0.01');
    this.genesis = GEN;
    this.calls = [];
    this.submitted = [];
    this.fail = null;
    this.finReads = 0;
    this.jump = null;
    this.nonces = new Map();
    this.nextIdx = new Map();
    this.liveness = new Map();
    this.stats = { getBlock: 0, events: 0, nonceReads: 0 };
  }
  // A wallet's account nonce over time: setNonces(addr, [[fromBlock, nonce], ...]). Without it the fake chain
  // reports no nonce at all, like a node that cannot answer, so older tests keep the slow path.
  setNonces(addr, history) { this.nonces.set(addr, history); }
  setNextIndex(addr, n) { this.nextIdx.set(addr, n); }
  // Whether the account exists over time: setLiveness(addr, [[fromBlock, true|false], ...]). A reaped account reads as empty.
  setLiveness(addr, history) { this.liveness.set(addr, history); }
  aliveAt(addr, n) {
    const h = this.liveness.get(addr);
    if (!h) return true;
    let v = h[0][1];
    for (const [from, x] of h) if (n >= from) v = x;
    return v;
  }
  nonceAt(addr, n) {
    const h = this.nonces.get(addr);
    if (!h) return undefined;
    let v = h[0][1];
    for (const [from, nonce] of h) if (n >= from) v = nonce;
    return v;
  }
  // After `after` reads of the finalized header, the finalized block jumps to `fin` (and head follows).
  // This lets a test place events after the block where a session started.
  jumpAfterReads(after, fin) { this.jump = { after, fin }; }
  block(n) { if (!this.blocks.has(n)) this.blocks.set(n, { events: [], extrinsics: [] }); return this.blocks.get(n); }
  event(n, section, method, data, idx = 0) { this.block(n).events.push({ idx, section, method, data }); }
  extrinsic(n, hash) { const b = this.block(n); b.extrinsics.push(hash); return b.extrinsics.length - 1; }
  setBalance(addr, free, latest = free) { this.accounts.set(addr, { free, latest }); }
  setChannel(id, c) { this.channels.set(id, c); }
  setChannelHistory(id, history) { this.channelHistory.set(id, history); }
  channelAt(id, n) {
    const history = this.channelHistory.get(String(id).toLowerCase());
    if (!history) return this.channels.get(String(id).toLowerCase());
    let state = null;
    for (const [from, value] of history) if (n >= from) state = value;
    return state;
  }
  addMiner(account, { active = true, cap = 75553n, rate = 4722n } = {}) {
    this.miners.set(account, { isActive: active });
    if (cap !== null) this.caps.set(account, cap);
    if (rate !== null) this.rates.set(account, rate);
  }
  addModel(hash, name, status = 'Verified') { this.models.set(hash, { modelHash: hash, modelName: name, status }); }

  records(n) {
    this.stats.events++;
    const b = this.blocks.get(n) || { events: [] };
    return b.events.map((e) => ({
      phase: { isApplyExtrinsic: e.idx !== null, asApplyExtrinsic: num(e.idx) },
      event: { section: e.section, method: e.method, data: { toHuman: () => e.data } },
    }));
  }
  api() {
    const self = this;
    const count = (name) => self.calls.push(name);
    const acct = (addr) => self.accounts.get(addr) || { free: 0n, latest: 0n };
    return {
      genesisHash: { toHex: () => self.genesis },
      registry: { findMetaError: () => ({ section: 'computeChannel', name: 'NotYet' }) },
      rpc: {
        system: { accountNextIndex: async (a) => { if (!self.nextIdx.has(a) && self.nonces.get(a) === undefined) throw Error('no nonce data'); return { toString: () => String(self.nextIdx.has(a) ? self.nextIdx.get(a) : self.nonceAt(a, self.head)) }; } },
        chain: {
        getFinalizedHead: async () => `h${self.fin}`,
        getHeader: async (h) => {
          if (h === undefined) return { number: num(self.head) };
          self.finReads++;
          if (self.jump && self.finReads > self.jump.after) { self.fin = self.jump.fin; self.head = Math.max(self.head, self.fin + 10); }
          return { number: num(self.fin) };
        },
        getBlockHash: async (n) => `h${n}`,
        getBlock: async (h) => { self.stats.getBlock++; const n = Number(String(h).slice(1)); return { block: { header: { hash: h }, extrinsics: self.block(n).extrinsics.map((x) => ({ hash: { toHex: () => x } })) } }; },
      } },
      at: async (h) => ({ query: { ...self.api().query, computeChannel: { ...self.api().query.computeChannel, channels: async id => { const c = self.channelAt(id, Number(String(h).slice(1))); return c ? opt({ toJSON: () => c }) : opt(null); } }, system: {
        events: async () => self.records(Number(String(h).slice(1))),
        account: async (a) => {
          const nonce = self.nonceAt(a, Number(String(h).slice(1)));
          if (nonce !== undefined) self.stats.nonceReads++;
          return { ...(nonce === undefined ? {} : { nonce: { toString: () => String(nonce) } }), data: { free: { toString: () => String(!self.aliveAt(a, Number(String(h).slice(1))) ? 0n : (h === `h${self.fin}` ? acct(a).free : acct(a).latest)) } } };
        },
      } } }),
      consts: { balances: { existentialDeposit: { toString: () => String(self.ed) } }, computeChannel: { unconsentedReservationTariff: { toString: () => String(self.tariff) } } },
      query: {
        system: { account: async (a) => ({ data: { free: { toString: () => String(acct(a).latest) } } }) },
        computeChannel: {
          channels: async (id) => { count('channels'); const c = self.channels.get(String(id).toLowerCase()); return c ? opt({ toJSON: () => c }) : opt(null); },
          minerCapacityReservationRate: async (m) => (self.rates.has(m) ? opt({ toString: () => String(self.rates.get(m)) }) : opt(null)),
        },
        minerStaking: { miners: async (m) => (self.miners.has(m) ? opt({ toHuman: () => self.miners.get(m) }) : opt(null)) },
        hwCalibration: { benchmarkBurstCaps: async (m) => (self.caps.has(m) ? opt({ capGflopsPerSec: { toString: () => String(self.caps.get(m)) } }) : opt(null)) },
        modelRegistry: { models: Object.assign(async (h) => (self.models.has(h) ? opt({ toHuman: () => self.models.get(h) }) : opt(null)), { entries: async () => [...self.models.entries()].map(([h, m]) => [h, opt({ toHuman: () => m })]) }) },
      },
      tx: { computeChannel: new Proxy({}, { get: (_, call) => (id) => ({
        paymentInfo: async () => ({ partialFee: { toString: () => String(flop('0.008')) } }),
        signAndSend: async (pair, cb) => {
          self.submitted.push({ call, id });
          setImmediate(() => cb(self.fail || {
            status: { isInBlock: true, isFinalized: true },
            txHash: { toHex: () => hex('e') },
            events: [{ event: { section: 'computeChannel', method: call === 'expireForceOpen' ? 'ForceOpenExpired' : 'TimedOutRefunded', data: { toHuman: () => ({ channelId: id }) } } }],
          }));
          return () => {};
        },
      }) }) },
      disconnect: async () => {},
    };
  }
}

const channelJson = ({ agent = ACCT.agent, miner = ACCT.tmMiner, escrow = flop('0.9'), openedAt = 900, state = { open: null }, maxDuration = 1200 } = {}) => ({
  agent, miner, modelHash: MODEL14, escrow: '0x' + escrow.toString(16), openedAt, sla: { maxTurns: 1, maxDuration, reattestEvery: 1 }, state,
});

// Fake HTTP: routes maps a URL prefix to a JSON body, a status, or a function.
function fakeHttp(routes) {
  const seen = [];
  const fn = async (url) => {
    seen.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    if (!key) throw Error(`${url} is not reachable right now (ENOTFOUND).`);
    let r = routes[key];
    if (typeof r === 'function') r = await r(url);
    if (r instanceof Error) throw r;
    const status = r && r.__status ? r.__status : 200;
    const body = r && r.__status ? r.body : r;
    return { status, ok: status >= 200 && status < 300, json: typeof body === 'object' ? body : null, text: JSON.stringify(body) };
  };
  fn.seen = seen;
  return fn;
}

const tmEntry = (over = {}) => ({
  miner: ACCT.tmMiner, endpoint: 'https://edge-18.f.tensormesh.app', model: 'qwen/qwen3-14b', modelHash: MODEL14,
  ready: true, minEscrowFlop: '0.9', maxTurns: 8, maxDurationSeconds: 1200, ...over,
});
const tmBody = (data) => ({ network: 'testnet', operator: 'tensormesh', updatedAt: '2026-11-30T23:00:00Z', readyCount: data.length, data });

// A fake FLOP CLI. FAKE_QUEUE holds one mode per line. Each call takes the first line.
function installFakeCli(guideDir) {
  const bin = path.join(guideDir, 'tools', 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  const script = `#!/usr/bin/env bash
echo "$*" >> "$GUIDE_DIR/cli-args.log"
echo "PW=\${FLOP_PW:+set}" >> "$GUIDE_DIR/cli-env.log"
echo "RPCT=\${FLOP_RPC_TIMEOUT_MS:-}" >> "$GUIDE_DIR/cli-rpc.log"
mode=$(head -n1 "$FAKE_QUEUE"); sed -i '1d' "$FAKE_QUEUE"
TX="0x$(printf 'cd%.0s' {1..32})"
case "$mode" in
  ok) echo "{\\"amount\\":1,\\"tx_hash\\":\\"$TX\\",\\"transfer\\":\\"finalized\\",\\"finalized\\":true}";;
  included) echo "{\\"amount\\":1,\\"tx_hash\\":\\"$TX\\",\\"transfer\\":\\"included\\",\\"finalized\\":false}";;
  unknown) echo '{"ok":false,"code":"FAUCET_OUTCOME_UNKNOWN","reason":"grant_pending","status":503,"nonce":"1"}' >&2; exit 1;;
  busy) echo '{"ok":false,"code":"FAUCET_REFUSED","reason":"faucet_busy","status":503,"nonce":"1"}' >&2; exit 1;;
  session-ok) echo "{\\"reply\\":\\"Hello from the fake miner\\",\\"miner\\":\\"x\\",\\"channel\\":\\"$FAKE_CHANNEL\\",\\"settle_tx\\":\\"$FAKE_TX\\",\\"cooperative\\":true,\\"verified_turns\\":1,\\"completion_tokens\\":\\"64\\",\\"finish_reason\\":\\"length\\"}";;
  session-402) echo "{\\"ok\\":false,\\"code\\":\\"SESSION_FAILED\\",\\"message\\":\\"$FAKE_MESSAGE\\",\\"channel\\":\\"$FAKE_CHANNEL\\",\\"recovery\\":\\"inspect finalized channel and terminal events before retrying\\"}" >&2; exit 1;;
  session-nochannel) echo '{"ok":false,"code":"SESSION_FAILED","message":"open submission outcome unknown; retain the original intent and reconcile before retrying","channel":null,"recovery":"no channel reported"}' >&2; exit 1;;
  hang) sleep 30;;
  *) echo "no mode" >&2; exit 1;;
esac
`;
  const p = path.join(bin, 'flop');
  fs.writeFileSync(p, script, { mode: 0o755 });
  // agent.sh points NODE_PATH at the guide directory, so the libraries from the test install are linked in.
  const nm = path.join(guideDir, 'tools', 'node_modules');
  for (const dir of String(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) {
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir)) {
      if (e === '.bin' || fs.existsSync(path.join(nm, e))) continue;
      fs.symlinkSync(path.join(dir, e), path.join(nm, e));
    }
  }
  return p;
}

module.exports = { GEN, UNIT, flop, hex, tmpDir, ACCT, MODEL14, VOUCHER, FakeChain, channelJson, fakeHttp, tmEntry, tmBody, installFakeCli, opt, num };
