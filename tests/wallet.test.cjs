'use strict';
// Wallet creation, backup and restore with a fake wallet, plus checks that no password or key material leaks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { tmpDir, installFakeCli } = require('./helpers.cjs');

const REPO = path.join(__dirname, '..');
const AGENT = path.join(REPO, 'scripts', 'agent.sh');
const PW = 'pa55-word-for-tests-only';

function sandbox() {
  const d = tmpDir('guide-wallet-');
  installFakeCli(d);
  return d;
}
const bash = (d, args, input, extraEnv = {}) => spawnSync('bash', [AGENT, ...args], {
  env: { ...process.env, FLOP_GUIDE_DIR: d, HOME: d, ...extraEnv }, input, encoding: 'utf8', timeout: 60000,
});
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'tools' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));

test('agent.sh wallet creates an encrypted sr25519 keystore with strict permissions and prints only public data', () => {
  const d = sandbox();
  const r = bash(d, ['wallet'], `${PW}\n${PW}\n`);
  assert.equal(r.status, 0, r.stderr);
  const w = path.join(d, 'wallet.json');
  const json = JSON.parse(fs.readFileSync(w, 'utf8'));
  assert.equal(fs.statSync(w).mode & 0o777, 0o600); assert.equal(fs.statSync(d).mode & 0o777, 0o700);
  assert.deepEqual(json.encoding.content, ['pkcs8', 'sr25519']); assert.ok(json.encoding.type.includes('scrypt')); assert.ok(json.encoding.type.includes('xsalsa20-poly1305'));
  assert.match(r.stdout, new RegExp(json.address)); assert.match(r.stdout, /Wallet created/);
  for (const text of [r.stdout, r.stderr]) { assert.ok(!text.includes(PW)); assert.ok(!/mnemonic|seed phrase|private key/i.test(text.replace(/never shows/gi, ''))); }
});

test('the keystore holds no readable key material and decrypts only with the right password', async () => {
  const d = sandbox();
  bash(d, ['wallet'], `${PW}\n${PW}\n`);
  const text = fs.readFileSync(path.join(d, 'wallet.json'), 'utf8');
  assert.ok(!text.includes(PW)); assert.ok(!/mnemonic|seed|secretKey|privateKey/i.test(text));
  const { Keyring } = require('@polkadot/api');
  const { cryptoWaitReady } = require('@polkadot/util-crypto');
  await cryptoWaitReady();
  const json = JSON.parse(text);
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(json);
  assert.throws(() => pair.decodePkcs8('wrong-password'));
  pair.decodePkcs8(PW); assert.equal(pair.address, json.address);
});

test('password rules: a mismatch, an empty and a short password create nothing', () => {
  for (const input of [`${PW}\nsomething-else\n`, '\n\n', 'short\nshort\n']) {
    const d = sandbox();
    const r = bash(d, ['wallet'], input);
    assert.notEqual(r.status, 0, input);
    assert.equal(fs.existsSync(path.join(d, 'wallet.json')), false);
  }
});

test('an existing wallet is never overwritten, not even by the wallet code itself', () => {
  const d = sandbox();
  bash(d, ['wallet'], `${PW}\n${PW}\n`);
  const before = fs.readFileSync(path.join(d, 'wallet.json'), 'utf8');
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'chain.cjs'), 'wallet'], { env: { ...process.env, GUIDE_DIR: d, FLOP_PW: 'another-password-123' }, encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /EEXIST|file already exists/);
  assert.equal(fs.readFileSync(path.join(d, 'wallet.json'), 'utf8'), before);
});

test('every wallet is new: two runs give different addresses', () => {
  const a = sandbox(), b = sandbox();
  bash(a, ['wallet'], `${PW}\n${PW}\n`); bash(b, ['wallet'], `${PW}\n${PW}\n`);
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(a, 'wallet.json'), 'utf8')).address, JSON.parse(fs.readFileSync(path.join(b, 'wallet.json'), 'utf8')).address);
});

test('the password is not written to any file in the guide directory', () => {
  const d = sandbox();
  bash(d, ['wallet'], `${PW}\n${PW}\n`);
  for (const f of walk(d)) assert.ok(!fs.readFileSync(f).includes(PW), f);
});

test('backup opens the encrypted file in the editor, and a restore into a new directory works with the same password', async () => {
  const d = sandbox();
  bash(d, ['wallet'], `${PW}\n${PW}\n`);
  const stub = path.join(d, 'stubbin'); fs.mkdirSync(stub);
  fs.writeFileSync(path.join(stub, 'code'), '#!/usr/bin/env bash\necho "$@" > "$GUIDE_DIR/code-args.log"\n', { mode: 0o755 });
  const r = bash(d, ['backup'], '', { PATH: `${stub}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'code-args.log'), 'utf8').trim(), `-r ${path.join(d, 'wallet.json')}`);
  assert.match(r.stdout, /encrypted wallet file/);
  // Restore: paste the text into a new directory, then the guide must read it and the password must open it.
  const text = fs.readFileSync(path.join(d, 'wallet.json'), 'utf8');
  const fresh = sandbox();
  fs.writeFileSync(path.join(fresh, 'wallet.json'), text, { mode: 0o644 });
  process.env.GUIDE_DIR = fresh;
  delete require.cache[require.resolve('../scripts/chain.cjs')];
  const c = require('../scripts/chain.cjs');
  const pair = await c.unlock(PW);
  assert.equal(pair.address, JSON.parse(text).address);
  await assert.rejects(c.unlock('not-the-password'), /Wrong wallet password/);
  // agent.sh tightens the permissions of a restored file on its next run.
  bash(fresh, ['backup'], '', { PATH: `${stub}:${process.env.PATH}` });
  assert.equal(fs.statSync(path.join(fresh, 'wallet.json')).mode & 0o777, 0o600);
});

test('backup without an editor still names the file, and without a wallet it refuses', () => {
  const d = sandbox();
  const none = bash(d, ['backup'], '');
  assert.notEqual(none.status, 0); assert.match(none.stderr, /bash scripts\/agent.sh wallet/);
  bash(d, ['wallet'], `${PW}\n${PW}\n`);
  const r = bash(d, ['backup'], '', { PATH: '/usr/bin:/bin' });
  assert.equal(r.status, 0); assert.match(r.stdout, /wallet\.json/);
});

test('no script prints the password or passes it as a command line argument', () => {
  const sh = fs.readFileSync(AGENT, 'utf8');
  const js = ['chain.cjs', 'lib/channel.cjs', 'lib/miners.cjs', 'lib/transfer.cjs', 'lib/common.cjs'].map((f) => fs.readFileSync(path.join(REPO, 'scripts', f), 'utf8')).join('\n');
  assert.ok(!/echo[^\n]*\$\{?FLOP_PW/.test(sh), 'agent.sh never echoes the password');
  assert.ok(!/console\.(log|error)\([^)]*FLOP_PW/.test(js), 'the helper never prints the password');
  assert.ok(!/['"]--password['"]/.test(js) && !/--password[^-e]/.test(sh), 'only --password-env is used');
  assert.ok(js.includes("'--password-env', 'FLOP_PW'"));
  assert.ok(/read -rsp 'Wallet password/.test(sh) && /read -rsp 'Repeat password/.test(sh), 'passwords are read silently');
  assert.ok(/trap 'unset FLOP_PW' EXIT/.test(sh)); assert.ok(js.includes('delete process.env.FLOP_PW'));
});

test('the gitignore keeps wallets, claim and session records and archives out of Git', () => {
  for (const name of ['wallet.json', 'my-wallet.json', 'keystore.json', 'claim.json', 'claim-2.json', 'session.json', 'session-1796.json', 'last-session.json', 'plan.json', 'recover.json', 'operation.lock', 'flop-testnet-agent-guide-review.zip', '.flop/agent-guide/wallet.json', '.env', 'node_modules/x', 'seed.txt', 'password.txt', 'x.key', 'x.pem']) {
    const r = spawnSync('git', ['check-ignore', '--no-index', '-q', name], { cwd: REPO });
    assert.equal(r.status, 0, `${name} must be ignored`);
  }
  for (const name of ['README.md', 'scripts/agent.sh', 'scripts/chain.cjs', 'tests/claim.test.cjs', 'images/01-agent-environment.png']) {
    assert.notEqual(spawnSync('git', ['check-ignore', '--no-index', '-q', name], { cwd: REPO }).status, 0, `${name} must not be ignored`);
  }
});

test('all scripts pass a syntax check', () => {
  assert.equal(spawnSync('bash', ['-n', AGENT]).status, 0);
  for (const f of ['chain.cjs', 'lib/common.cjs', 'lib/miners.cjs', 'lib/channel.cjs', 'lib/transfer.cjs']) assert.equal(spawnSync('node', ['--check', path.join(REPO, 'scripts', f)]).status, 0, f);
});

test('the example command is read only and needs no wallet password (static check)', () => {
  const sh = fs.readFileSync(AGENT, 'utf8');
  const block = sh.slice(sh.indexOf('\nexample)\n'), sh.lastIndexOf('*)'));
  assert.ok(!/password/.test(block));
});
