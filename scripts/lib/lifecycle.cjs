'use strict';
const { spawn } = require('node:child_process');

// A deadline is never evidence that an on-chain operation failed.
function bounded(promise, ms, label = 'Operation') {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} exceeded its time limit.`), { code: 'GUIDE_TIMEOUT' })), ms);
  })]).finally(() => clearTimeout(timer));
}

// Locate a monotone transition using finalized blocks only. Save the bracket after each
// successful read; an interrupted or failed read must not move either boundary.
async function transition({ lo, hi, read, checkpoint = () => {}, progress = () => {} }) {
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 0 || hi <= lo) throw Error('Invalid transition bracket.');
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    progress(`Checking finalized block ${mid} (range ${lo}–${hi})...`);
    const value = await read(mid);
    if (typeof value !== 'boolean') throw Error('Historical state unavailable; bracket preserved.');
    if (value) hi = mid; else lo = mid;
    checkpoint({ lo, hi });
  }
  return hi;
}

// Preserve the JSON response for validation; do not stream arbitrary remote strings or
// the environment to the terminal. Heartbeats report liveness, not invented chain stages.
function childRun(command, args, { env = process.env, timeoutMs = 300000, signal, onProgress, graceMs = 5000, heartbeatMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, args, { env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, interrupted = false, done = false, killTimer;
    const max = 2 * 1024 * 1024;
    const kill = (sig) => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch {} };
    const stop = () => { if (killTimer) return; kill('SIGINT'); killTimer = setTimeout(() => kill('SIGKILL'), graceMs); };
    const abort = () => { interrupted = true; stop(); };
    const limit = timeoutMs > 0 ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs) : null;
    const beat = onProgress ? setInterval(() => onProgress(`CLI active: ${Math.floor((Date.now() - started) / 1000)} seconds elapsed. Awaiting the official result.`), heartbeatMs) : null;
    const finish = (code, error = '') => {
      if (done) return;
      done = true;
      clearTimeout(limit); clearTimeout(killTimer); clearInterval(beat);
      signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, stderr: stderr + error, timedOut, interrupted });
    };
    child.stdout.on('data', c => { stdout = (stdout + c).slice(-max); });
    child.stderr.on('data', c => { stderr = (stderr + c).slice(-max); });
    child.on('error', e => finish(1, e.message));
    child.on('close', code => finish(code));
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
}
module.exports = { bounded, transition, childRun };
