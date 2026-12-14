#!/usr/bin/env node
/* OpenSky Network の中継(12/14。テスト環境のためだけ)。
   OpenSky は Cloudflare からの接続を通さないので、この中継が OpenSky から日本のまわりの飛行機の位置を取り、
   飛行機の位置のつなぎの Worker に送る。判定・30分ごとの置き場所は Worker がする。
   - Worker の /osk/todo に「どの時刻を取るか」を聞き(90秒の区切り。止まっていた分は55分前までさかのぼる)、
     OpenSky の /api/states/all をその時刻で呼んで、答えをそのまま(gzip で)/osk/put に送る
   - OpenSky のクレジットが切れたら(429)、言われた秒数だけ待つ
   動かし方は2つ:
   - 自宅の機械でずっと動かす: 30秒ごとに聞く。通信の失敗は1分おいてやり直す
   - GitHub Actions の定期実行(12/15。10分ごと): --drain で、取る時刻がなくなるまで取って終わる
   要るもの: Node.js 18 以上(ほかのパッケージは要らない。この1ファイルだけで動く)
   設定(どちらか。鍵や OpenSky の秘密・送り先は画面に出さない):
   - 環境変数(GitHub Actions の Secrets から): OSKY_RELAY_URL(送り先)・OSKY_RELAY_KEY(中継の鍵)・OSKY_CLIENT_ID・OSKY_CLIENT_SECRET
   - 設定ファイル(~/.osky_relay.json。場所は環境変数 OSKY_RELAY_CONF でも変えられる):
     { "url": "(送り先)", "key": "(中継の鍵)", "credentials": "(OpenSky の credentials.json の場所)" }
   OpenSky の秘密がなければ認証なし(いまの位置だけ・15分ごと)
   使い方: node osky-relay.mjs          … ずっと動く
           node osky-relay.mjs --drain  … 取る時刻がなくなるまで取って終わる(GitHub Actions)
           node osky-relay.mjs --check  … 設定・OpenSky の認証・Worker への接続を確かめるだけ(何も取らない)
           node osky-relay.mjs --once   … 1回だけ取って終わる */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const OSKY_API = 'https://opensky-network.org/api/states/all';
export const OSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const POLL_MS = 30e3, RETRY_MS = 60e3, BURST_MS = 5e3, TIMEOUT_MS = 30e3;
// --drain: 長くてこれだけ動いて終わる(GitHub Actions の1回は8分まで)。上空の格子の準備を待つのは10秒ずつ6回まで
export const DRAIN_MS = 6 * 60e3, DRAIN_AIR_WAIT_MS = 10e3, DRAIN_AIR_TRIES = 6;

// 環境変数の設定(OSKY_RELAY_URL・OSKY_RELAY_KEY のどちらかがあれば、こちらを使う。なければ null)
export function configFromEnv(env = process.env) {
  if (!('OSKY_RELAY_URL' in env) && !('OSKY_RELAY_KEY' in env)) return null;
  const v = k => String(env[k] || '').trim();
  const miss = ['OSKY_RELAY_URL', 'OSKY_RELAY_KEY'].filter(k => !v(k));
  if (miss.length) throw new Error('環境変数がない: ' + miss.join('・'));
  const cfg = { url: v('OSKY_RELAY_URL').replace(/\/+$/, ''), key: v('OSKY_RELAY_KEY'), clientId: v('OSKY_CLIENT_ID'), clientSecret: v('OSKY_CLIENT_SECRET') };
  if (!!cfg.clientId !== !!cfg.clientSecret) throw new Error('環境変数 OSKY_CLIENT_ID と OSKY_CLIENT_SECRET は両方要る');
  return cfg;
}

export function loadConfig(file = process.env.OSKY_RELAY_CONF || path.join(os.homedir(), '.osky_relay.json')) {
  if (!fs.existsSync(file)) throw new Error('設定ファイルがない: ' + file);
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!c.url || !c.key) throw new Error('設定ファイルに url と key が要る: ' + file);
  const cfg = { url: String(c.url).replace(/\/+$/, ''), key: String(c.key), clientId: '', clientSecret: '' };
  if (c.credentials) {
    const cp = path.resolve(path.dirname(file), String(c.credentials).replace(/^~(?=$|[\\/])/, os.homedir()));
    const k = JSON.parse(fs.readFileSync(cp, 'utf8'));
    cfg.clientId = String(k.clientId || k.client_id || ''); cfg.clientSecret = String(k.clientSecret || k.client_secret || '');
    if (!cfg.clientId || !cfg.clientSecret) throw new Error('OpenSky の credentials.json に clientId・clientSecret がない: ' + cp);
  }
  return cfg;
}

const tokenMemo = { token: null, until: 0 };
async function token(cfg, io) {
  if (tokenMemo.token && io.now() < tokenMemo.until) return tokenMemo.token;
  const r = await io.fetch(OSKY_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret }).toString() });
  if (!r.ok) { await r.arrayBuffer().catch(() => {}); throw new Error('OpenSky の認証 ' + r.status); }
  const j = await r.json();
  if (!j.access_token) throw new Error('OpenSky の認証: トークンがない');
  tokenMemo.token = j.access_token; tokenMemo.until = io.now() + Math.max(60, (+j.expires_in || 1800) - 120) * 1000;
  return tokenMemo.token;
}
export function relayReset() { tokenMemo.token = null; tokenMemo.until = 0; } // (テスト用)

async function workerTodo(cfg, io, auth) {
  const r = await io.fetch(cfg.url + '/osk/todo?auth=' + (auth ? 1 : 0), { headers: { 'x-osk-key': cfg.key } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Worker /osk/todo ' + r.status + (j.error ? ' ' + j.error : ''));
  return j;
}

// 1回分: 取る時刻を聞いて、取って、送る。戻り値 { put: [{ t, planes, remaining }], wait, limited(秒), error }
export async function relayCycle(cfg, io) {
  const auth = !!(cfg.clientId && cfg.clientSecret), todo = await workerTodo(cfg, io, auth), out = { put: [], wait: todo.wait || '' };
  const b = todo.box;
  for (const T of todo.times || []) {
    const q = `lamin=${b.lat0}&lomin=${b.lon0}&lamax=${b.lat1}&lomax=${b.lon1}` + (T !== null ? `&time=${Math.round(T / 1000)}` : '');
    const call = async () => io.fetch(OSKY_API + '?' + q, { headers: auth ? { authorization: 'Bearer ' + await token(cfg, io) } : {} });
    let r = await call();
    if (r.status === 401 && auth) { await r.arrayBuffer().catch(() => {}); tokenMemo.token = null; r = await call(); } // (トークンの期限切れ)
    if (r.status === 429) { await r.arrayBuffer().catch(() => {}); out.limited = +r.headers.get('x-rate-limit-retry-after-seconds') || 3600; break; }
    if (!r.ok) { await r.arrayBuffer().catch(() => {}); out.error = 'OpenSky ' + r.status; break; }
    const text = await r.text(), rem = r.headers.get('x-rate-limit-remaining');
    const p = await io.fetch(cfg.url + '/osk/put?t=' + (T === null ? 0 : T), { method: 'POST', body: zlib.gzipSync(text),
      headers: { 'x-osk-key': cfg.key, 'x-osk-gzip': '1', 'content-type': 'application/json', ...(rem !== null ? { 'x-osk-remaining': rem } : {}) } });
    const pj = await p.json().catch(() => ({}));
    if (!p.ok) { out.error = 'Worker /osk/put ' + p.status + (pj.error ? ' ' + pj.error : ''); break; }
    out.put.push({ t: pj.t, planes: pj.planes, remaining: rem === null ? null : +rem });
  }
  return out;
}

// 設定の誤りなど、やり直しても直らない失敗(鍵・送り先・OpenSky の秘密が違う)。GitHub Actions では失敗(赤)にする
export const relayFatal = msg => /^Worker \/osk\/\w+ 40[134]\b|^OpenSky の認証/.test(String(msg));

// --drain: 取る時刻がなくなるまで relayCycle を繰り返す(長くて maxMs)。
// 戻り値 { put(送った数), cycles, limited(秒), error, wait('air' = 上空の格子の準備が終わらない), timeout }
export async function relayDrain(cfg, io, { maxMs = DRAIN_MS, sleep = ms => new Promise(r => setTimeout(r, ms)), onPut = () => {} } = {}) {
  const start = io.now(), out = { put: 0, cycles: 0, limited: 0, error: '', wait: '', timeout: false };
  let airTries = 0;
  for (;;) {
    if (io.now() - start > maxMs) { out.timeout = true; break; }
    out.cycles++;
    let o;
    try { o = await relayCycle(cfg, io); } catch (e) { out.error = String(e && e.message || e).slice(0, 200); break; }
    for (const p of o.put) onPut(p);
    out.put += o.put.length;
    if (o.limited) { out.limited = o.limited; break; }
    if (o.error) { out.error = o.error; break; }
    if (o.put.length) continue; // (まださかのぼる分があるかもしれない)
    if (o.wait === 'air' && airTries++ < DRAIN_AIR_TRIES) { await sleep(DRAIN_AIR_WAIT_MS); continue; } // (Worker が上空の格子を作っている)
    out.wait = o.wait || '';
    break;
  }
  return out;
}

const jst = t => new Date(t + 9 * 3600e3).toISOString().replace('T', ' ').slice(5, 19).replace('-', '/');
const io0 = { fetch: (u, init = {}) => fetch(u, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }), now: () => Date.now() };

async function main() {
  const args = process.argv.slice(2), say = s => console.log(jst(Date.now()) + ' ' + s);
  const gha = process.env.GITHUB_ACTIONS === 'true', warn = s => console.log((gha ? '::warning::' : '') + jst(Date.now()) + ' ' + s);
  const cfg = configFromEnv() || loadConfig(), auth = !!(cfg.clientId && cfg.clientSecret);
  say(`中継を始めます(OpenSky ${auth ? '認証あり' : '認証なし'})`);
  if (args.includes('--check')) {
    if (auth) { await token(cfg, io0); say('OpenSky の認証: OK'); }
    const t = await workerTodo(cfg, io0, auth);
    say(`Worker: OK(いま取る時刻 ${t.times.length} 件${t.wait ? '・上空の格子を準備中' : ''}・クレジットの残り ${t.remaining ?? '不明'})`);
    return;
  }
  const sent = p => say(`${p.t ? jst(p.t) : 'いま'} の ${p.planes} 機を送りました(クレジットの残り ${p.remaining ?? '不明'})`);
  if (args.includes('--drain')) {
    const o = await relayDrain(cfg, io0, { onPut: sent });
    say(`終わり: ${o.put} 件を送りました(${o.cycles} 回聞いた)`);
    if (o.limited) warn(`OpenSky のクレジット切れ(あと ${Math.round(o.limited / 60)} 分)。次の回に`);
    if (o.wait === 'air') warn('Worker の上空の格子の準備が終わらない。次の回に');
    if (o.timeout) warn('時間切れ。残りは次の回に');
    if (o.error) {
      if (relayFatal(o.error)) { console.log((gha ? '::error::' : '') + '失敗(設定を確かめてください): ' + o.error); process.exitCode = 1; }
      else warn('失敗: ' + o.error + '(次の回にやり直し)');
    }
    return;
  }
  for (;;) {
    let wait = POLL_MS;
    try {
      const o = await relayCycle(cfg, io0);
      for (const p of o.put) sent(p);
      if (o.limited) { wait = o.limited * 1000 + 5e3; say(`OpenSky のクレジット切れ。${Math.round(o.limited / 60)} 分待ちます`); }
      else if (o.error) { wait = RETRY_MS; say('失敗: ' + o.error + '(1分後にやり直し)'); }
      else if (o.put.length >= 3) wait = BURST_MS; // (止まっていた分をさかのぼって埋めている間は、すぐ次へ)
    } catch (e) { wait = RETRY_MS; say('失敗: ' + String(e && e.message || e).slice(0, 200) + '(1分後にやり直し)'); }
    if (args.includes('--once')) return;
    await new Promise(r => setTimeout(r, wait));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(e => { console.error(String(e && e.message || e)); process.exitCode = 1; });
