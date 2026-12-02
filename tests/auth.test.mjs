// 登入／session 的回歸測試（純 Node，不碰網路、不碰真 KV／DO）
// 跑法：cd /Users/angiehu/Claude/tarot && node --test tests/auth.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { AuthGate } from '../worker.js';

const W = 'https://tarot-worker.test';
const PAID = 'paid@example.com';
const SALE = 'sale_abc123==';
const SELLER = 'seller_1';

function fakeKV() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) }; },
  };
}

// 假的 Durable Object namespace：每個 name 一個 AuthGate 實例，請求照真 DO 的 input gate 一樣逐一排隊；
// storage 每個操作都真的 await（讓沒排隊的版本會交錯），好驗證「同時打進來」的情況
function fakeDO() {
  const objs = new Map();
  return {
    objs,
    idFromName: (name) => ({ name }),
    get(id) {
      if (!objs.has(id.name)) {
        const store = new Map();
        const storage = {
          async get(k) { await new Promise(r => setTimeout(r, 1)); return store.has(k) ? store.get(k) : undefined; },
          async put(k, v) { await new Promise(r => setTimeout(r, 1)); store.set(k, v); },
          async delete(k) { await new Promise(r => setTimeout(r, 1)); (Array.isArray(k) ? k : [k]).forEach(x => store.delete(x)); },
        };
        const inst = new AuthGate({ storage }, {});
        let chain = Promise.resolve();
        objs.set(id.name, {
          store,
          fetch(url, init) { const p = chain.then(() => inst.fetch(new Request(url, init))); chain = p.catch(() => {}); return p; },
        });
      }
      return objs.get(id.name);
    },
  };
}

// 攔截 worker 往外打的 fetch：Resend 收驗證碼、Telegram 收通知、Gemini 回假解讀
function fakeNet(opts = {}) {
  const sent = { emails: [], telegram: [], gemini: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.resend.com/')) {
      if (opts.resendFails) return new Response('{"message":"boom"}', { status: 500 });
      sent.emails.push(JSON.parse(init.body));
      return new Response('{"id":"x"}', { status: 200 });
    }
    if (u.includes('api.telegram.org')) {
      sent.telegram.push(JSON.parse(init.body).text);
      return new Response('{}', { status: 200 });
    }
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      sent.gemini++;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
    }
    throw new Error('unexpected fetch ' + u);
  };
  return sent;
}

function env(kv, extra = {}) {
  return { TAROT_KV: kv, AUTH_GATE: fakeDO(), GEMINI_KEY: 'g', GUMROAD_SELLER_ID: SELLER, RESEND_API_KEY: 'r', EMAIL_FROM: 'Tarot <no-reply@example.com>', ...extra };
}
async function seedPaid(kv, email = PAID) {
  await kv.put(`email:${email}`, JSON.stringify({ verified: true, saleId: SALE, plan: 'lifetime' }));
}
async function call(e, path, body, token, ip = '9.9.9.9') {
  const headers = { 'Content-Type': 'application/json', Origin: 'https://tarot.angiehu.com', 'CF-Connecting-IP': ip };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(W + path, { method: 'POST', headers, body: JSON.stringify(body || {}) }), e);
  return { status: res.status, data: await res.json().catch(() => ({})), res };
}
// 點數帳本（AuthGate `credit:<email>`）：讀餘額、直接加減（取代以前讀寫 KV credits:）
async function led(e, email, payload) {
  return e.AUTH_GATE.get(e.AUTH_GATE.idFromName(`credit:${email}`)).fetch('https://auth-gate/', { method: 'POST', body: JSON.stringify(payload) }).then(r => r.json());
}
async function balOf(e, email) { return (await led(e, email, { op: 'credit_get' })).bal; }
function codeFrom(mail) { return /(\d{6})/.exec(mail.subject)[1]; }
function otherCode(code) { return code === '000000' ? '111111' : '000000'; }
async function login(e, net, email = PAID) {
  const s = await call(e, '/auth/start', { email });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const v = await call(e, '/auth/verify', { email, code: codeFrom(net.emails.at(-1)) });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  return v.data.token;
}
// 模擬 Gumroad ping（form-encoded）
async function webhook(e, params) {
  const res = await worker.fetch(new Request(W + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ seller_id: SELLER, ...params }).toString() }), e);
  return res.status;
}

test('只知道付費者 email 再也拿不到東西：/sync、/credits、/gemini 沒 token 一律 401', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  await seedPaid(kv);
  await kv.put(`hist:${PAID}`, JSON.stringify({ readings: [{ id: 1, q: 'secret' }], full: [] }));
  for (const [path, body] of [
    ['/sync', { email: PAID, action: 'pull' }],
    ['/sync', { email: PAID, action: 'push', readings: [] }],
    ['/credits', { email: PAID }],
    ['/gemini', { email: PAID, body: { contents: [] } }],
  ]) {
    const r = await call(e, path, body);
    assert.equal(r.status, 401, path);
    assert.equal(r.data.needLogin, true, path);
  }
  assert.match(kv.m.get(`hist:${PAID}`), /secret/); // 雲端記錄沒被清空
});

test('/check 與 /auth/start 都不透露「這個 email 有沒有付費」', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  assert.deepEqual((await call(e, '/check', { email: PAID })).data, { verified: false, needLogin: true });
  assert.deepEqual((await call(e, '/check', { email: 'nobody@example.com' })).data, { verified: false, needLogin: true });
  const a = await call(e, '/auth/start', { email: PAID });
  const b = await call(e, '/auth/start', { email: 'nobody@example.com' });
  const c = await call(e, '/auth/start', { email: PAID }); // 冷卻中
  assert.equal(a.status, 200); assert.deepEqual(a.data, b.data); assert.deepEqual(a.data, c.data);
  // 2026-11-23 起新手也能收碼（送 3 次體驗），所以兩個都寄；冷卻中不重寄
  assert.equal(net.emails.length, 2);
  assert.deepEqual(net.emails.map(m => m.to[0]).sort(), ['nobody@example.com', PAID].sort());
});

test('驗證碼登入：寄碼 → 錯碼被擋 → 對碼拿 token → 付費端點通（email 以 token 為準）', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  const s = await call(e, '/auth/start', { email: ' Paid@Example.com ' });
  assert.equal(s.status, 200);
  const code = codeFrom(net.emails[0]);
  assert.match(net.emails[0].text, new RegExp(code));
  const wrong = await call(e, '/auth/verify', { email: PAID, code: otherCode(code) });
  assert.equal(wrong.status, 401); assert.equal(wrong.data.wrong, true); assert.equal(wrong.data.left, 4);
  const ok = await call(e, '/auth/verify', { email: PAID, code });
  assert.equal(ok.status, 200); assert.match(ok.data.token, /^[a-f0-9]{64}$/); assert.equal(ok.data.email, PAID);
  assert.equal((await call(e, '/auth/verify', { email: PAID, code })).status, 401); // 同一組碼不能用第二次
  const tok = ok.data.token;
  const push = await call(e, '/sync', { email: 'victim@example.com', action: 'push', readings: [{ id: 1 }], full: [], projects: [] }, tok);
  assert.equal(push.status, 200);
  assert.ok(kv.m.has(`hist:${PAID}`)); assert.ok(!kv.m.has('hist:victim@example.com'));
  assert.equal((await call(e, '/sync', { action: 'pull' }, tok)).data.readings.length, 1);
  await led(e, PAID, { op: 'credit_add', n: 7 });
  assert.equal((await call(e, '/credits', {}, tok)).data.balance, 7);
  const g = await call(e, '/gemini', { body: { contents: [{ parts: [{ text: 'hi' }] }] } }, tok);
  assert.equal(g.status, 200); assert.equal(net.gemini, 1);
  assert.equal(kv.m.get(`ucount:${PAID}:${new Date().toISOString().slice(0, 10)}`), '1');
  assert.equal((await call(e, '/gemini', { body: { contents: [] }, spend: true }, tok)).data.__creditBalance, 6);
  assert.deepEqual((await call(e, '/check', {}, tok)).data, { verified: true, email: PAID });
  assert.equal((await call(e, '/sync', { action: 'pull' }, 'f'.repeat(64))).status, 401); // 假 token
  assert.equal((await call(e, '/auth/logout', {}, tok)).status, 200);
  assert.equal((await call(e, '/sync', { action: 'pull' }, tok)).status, 401); // 登出後作廢
});

test('同時打 5 個錯碼：tries 正好算到 5、碼作廢，之後對的碼也沒用', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  await call(e, '/auth/start', { email: PAID });
  const code = codeFrom(net.emails[0]);
  const rs = await Promise.all([0, 1, 2, 3, 4].map(() => call(e, '/auth/verify', { email: PAID, code: otherCode(code) })));
  const lefts = rs.map(r => r.data.left).filter(x => x != null).sort();
  assert.deepEqual(lefts, [1, 2, 3, 4]);              // 四次 wrong，left 各不相同（沒互相蓋掉）
  assert.equal(rs.filter(r => r.data.expired).length, 1); // 第五次作廢
  assert.equal((await call(e, '/auth/verify', { email: PAID, code })).status, 401);
});

test('對碼與錯碼同時到：對碼只拿到一個 token，錯碼不能讓作廢的碼復活', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  await call(e, '/auth/start', { email: PAID });
  const code = codeFrom(net.emails[0]);
  const rs = await Promise.all([
    call(e, '/auth/verify', { email: PAID, code: otherCode(code) }),
    call(e, '/auth/verify', { email: PAID, code }),
    call(e, '/auth/verify', { email: PAID, code: otherCode(code) }),
    call(e, '/auth/verify', { email: PAID, code }),
  ]);
  assert.equal(rs.filter(r => r.status === 200 && r.data.token).length, 1); // 重放只成功一次
  assert.equal((await call(e, '/auth/verify', { email: PAID, code })).status, 401);
  const obj = e.AUTH_GATE.objs.get(`email:${PAID}`);
  assert.equal(obj.store.has('otp'), false); // 錯碼晚到也沒把 otp 寫回去
});

test('錯 5 次驗證碼就作廢；同一個 email 10 分鐘內猜超過 10 次直接 429', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  await call(e, '/auth/start', { email: PAID });
  const code = codeFrom(net.emails[0]);
  let last;
  for (let i = 0; i < 5; i++) last = await call(e, '/auth/verify', { email: PAID, code: otherCode(code) });
  assert.equal(last.data.expired, true);
  assert.equal((await call(e, '/auth/verify', { email: PAID, code })).status, 401); // 對的碼也沒用了
  // 第 6～10 次 expired，第 11 次起限流（跟有沒有新碼無關，換 IP 也一樣）
  for (let i = 0; i < 4; i++) await call(e, '/auth/verify', { email: PAID, code }, undefined, `1.1.1.${i}`);
  const r11 = await call(e, '/auth/verify', { email: PAID, code }, undefined, '2.2.2.2');
  assert.equal(r11.status, 429); assert.equal(r11.data.rateLimited, true);
});

test('信寄失敗：不回 sent、冷卻撤銷可以馬上重試；沒設寄信 → 503 叫用戶聯絡站長、碼不外流', async () => {
  const kv = fakeKV(); fakeNet({ resendFails: true }); const e = env(kv, { TG_BOT_TOKEN: 't', TG_CHAT_ID: 'c' });
  await seedPaid(kv);
  const r = await call(e, '/auth/start', { email: PAID });
  assert.equal(r.status, 503); assert.equal(r.data.mailFailed, true); assert.notEqual(r.data.sent, true);
  const obj = e.AUTH_GATE.objs.get(`email:${PAID}`);
  assert.equal(obj.store.has('otp'), false); assert.equal(obj.store.has('cooldownUntil'), false);
  // 寄件端恢復 → 不用等冷卻就能再寄
  const net2 = fakeNet();
  const r2 = await call(e, '/auth/start', { email: PAID });
  assert.equal(r2.status, 200); assert.equal(net2.emails.length, 1);
  // 完全沒設寄信
  const kv3 = fakeKV(); await seedPaid(kv3); const net3 = fakeNet();
  const r3 = await call(env(kv3, { RESEND_API_KEY: undefined, EMAIL_FROM: undefined, TG_BOT_TOKEN: 't', TG_CHAT_ID: 'c' }), '/auth/start', { email: PAID });
  assert.equal(r3.status, 503); assert.match(r3.data.error, /聯絡站長/);
  assert.equal(net3.emails.length, 0);
  assert.equal(net3.telegram.length, 1); assert.doesNotMatch(net3.telegram[0], /\d{6}/); // 通知站長但不帶碼
});

test('Cloudflare Email Sending binding（EMAIL + MAIL_FROM）有綁就優先用', async () => {
  const kv = fakeKV(); const net = fakeNet(); const sent = [];
  const e = env(kv, { EMAIL: { async send(m) { sent.push(m); return { messageId: 'm1' }; } }, MAIL_FROM: '塔羅占卜 <tarot@example.com>' });
  await seedPaid(kv);
  assert.equal((await call(e, '/auth/start', { email: PAID })).status, 200);
  assert.equal(sent.length, 1); assert.equal(net.emails.length, 0);
  assert.equal(sent[0].to, PAID); assert.deepEqual(sent[0].from, { name: '塔羅占卜', email: 'tarot@example.com' });
  const code = /(\d{6})/.exec(sent[0].subject)[1];
  assert.equal((await call(e, '/auth/verify', { email: PAID, code })).status, 200);
  // binding 丟例外 → 失敗，不回 sent
  const e2 = env(fakeKV(), { EMAIL: { async send() { throw new Error('nope'); } }, MAIL_FROM: 'tarot@example.com' });
  await seedPaid(e2.TAROT_KV);
  assert.equal((await call(e2, '/auth/start', { email: PAID })).status, 503);
});

test('訂閱到期（付費記錄被 webhook 刪掉）→ token 還在但端點回 403，不是 401', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  const tok = await login(e, net);
  await kv.delete(`email:${PAID}`);
  const r = await call(e, '/sync', { action: 'pull' }, tok);
  assert.equal(r.status, 403); assert.equal(r.data.notPaid, true);
  assert.deepEqual((await call(e, '/check', {}, tok)).data, { verified: false, email: PAID });
});

test('Gumroad 購後轉址：webhook 存的 sale_id 只能兌一次，同時兌兩次只發一個 token', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  // webhook 進來之前：對不上
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: SALE })).data, { verified: false, needLogin: true });
  assert.equal(await webhook(e, { email: PAID, sale_id: SALE }), 200);
  assert.ok(kv.m.has(`email:${PAID}`));
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: 'guess' })).data, { verified: false, needLogin: true });
  const rs = await Promise.all([call(e, '/check', { email: PAID, sale_id: SALE }), call(e, '/check', { email: PAID, sale_id: SALE })]);
  const toks = rs.filter(r => r.data.verified && r.data.token);
  assert.equal(toks.length, 1);
  assert.equal((await call(e, '/sync', { action: 'pull' }, toks[0].data.token)).status, 200);
  // 兌過的 sale_id 從網址歷史拿出來再打：沒用
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: SALE })).data, { verified: false, needLogin: true });
  // Credit 儲值商品的 webhook 不會發兌換碼
  const e2 = env(fakeKV(), { CREDIT_PRODUCTS: 'crdt100:100' });
  assert.equal(await webhook(e2, { email: PAID, sale_id: 'sale_credit', permalink: 'crdt100' }), 200);
  assert.deepEqual((await call(e2, '/check', { email: PAID, sale_id: 'sale_credit' })).data, { verified: false, needLogin: true });
});

test('同一個 IP 一小時內狂打 /auth/start 會被擋；計數是原子的', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  const rs = await Promise.all(Array.from({ length: 25 }, (_, i) => call(e, '/auth/start', { email: `u${i}@example.com` }, undefined, '1.2.3.4')));
  assert.equal(rs.filter(r => r.status === 200).length, 20);
  assert.equal(rs.filter(r => r.status === 429 && r.data.rateLimited).length, 5);
  assert.equal((await call(e, '/auth/start', { email: 'x@example.com' }, undefined, '5.6.7.8')).status, 200); // 別的 IP 不受影響
});

test('沒綁 AUTH_GATE 時登入端點回 503 說明，不會炸 500', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv, { AUTH_GATE: undefined });
  await seedPaid(kv);
  const r = await call(e, '/auth/start', { email: PAID });
  assert.equal(r.status, 503); assert.equal(r.data.unconfigured, true);
  assert.equal((await call(e, '/auth/verify', { email: PAID, code: '123456' })).status, 503);
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: SALE })).data, { verified: false, needLogin: true });
});

test('CORS 預檢放行 Authorization header', async () => {
  const res = await worker.fetch(new Request(W + '/sync', { method: 'OPTIONS', headers: { Origin: 'https://tarot.angiehu.com' } }), env(fakeKV()));
  assert.equal(res.status, 204);
  assert.match(res.headers.get('Access-Control-Allow-Headers'), /Authorization/);
});

test('Gumroad 重送同一筆購買通知：兌過的 sale_id 不會復活、期限也不會被往後延（Codex PR #104）', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  assert.equal(await webhook(e, { email: PAID, sale_id: SALE }), 200);
  const first = await call(e, '/check', { email: PAID, sale_id: SALE });
  assert.equal(first.data.verified, true); assert.ok(first.data.token);
  // 同一筆通知重送（Gumroad 會重試）→ 再拿同一個 sale_id 來兌：沒用
  assert.equal(await webhook(e, { email: PAID, sale_id: SALE }), 200);
  assert.equal(await webhook(e, { email: PAID, sale_id: SALE }), 200);
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: SALE })).data, { verified: false, needLogin: true });
  // 同一個人的另一筆購買（續訂）是新的 sale_id：照樣能兌一次
  assert.equal(await webhook(e, { email: PAID, sale_id: 'sale_second' }), 200);
  assert.equal((await call(e, '/check', { email: PAID, sale_id: 'sale_second' })).data.verified, true);
  assert.deepEqual((await call(e, '/check', { email: PAID, sale_id: 'sale_second' })).data, { verified: false, needLogin: true });

  // 還沒兌、已經過期的：重送不會重新起算 30 分鐘
  const kv2 = fakeKV(); const e2 = env(kv2);
  const realNow = Date.now;
  try {
    assert.equal(await webhook(e2, { email: PAID, sale_id: SALE }), 200);
    Date.now = () => realNow() + 31 * 60 * 1000;
    assert.equal(await webhook(e2, { email: PAID, sale_id: SALE }), 200);
    assert.deepEqual((await call(e2, '/check', { email: PAID, sale_id: SALE })).data, { verified: false, needLogin: true });
  } finally { Date.now = realNow; }
});

// ── 好友碼（Angie 送朋友免費體驗）──
async function hashCode(c) {
  const norm = String(c).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fcode:${norm}`));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function seedFriendCode(kv, code, over = {}) {
  await kv.put(`fcode:${await hashCode(code)}`, JSON.stringify({ credits: 10, exp: Date.now() + 86400000, ...over }));
}
const FRIEND = 'friend@example.com';
const ASK = { body: { contents: [{ parts: [{ text: 'hi' }] }] } };
// 兌換（寄驗證碼）→ 貼驗證碼，回 verify 的結果
async function redeem(e, net, email, code) {
  e.AUTH_GATE.objs.get(`email:${email}`)?.store.delete('cooldownUntil'); // 測試裡不等那 1 分鐘
  const r = await call(e, '/friend/redeem', { email, code });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.sent, true);
  const mail = net.emails.filter(m => [].concat(m.to).includes(email)).at(-1);
  return call(e, '/auth/verify', { email, code: codeFrom(mail) });
}

test('好友碼：兌換只寄驗證碼，驗證碼對了才發點；之後每次 AI（不帶 spend）都扣 1 次，10 次用完回 402、不再打 Gemini', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-AB12-CD34');
  const r = await call(e, '/friend/redeem', { email: FRIEND, code: 'friend-ab12-cd34 ' }); // 小寫、多空白也認得
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.credits, 10);
  assert.equal(kv.m.get(`friend:${FRIEND}`), undefined); assert.equal(await balOf(e, FRIEND), 0); // 還沒驗證：什麼都沒給
  const v = await call(e, '/auth/verify', { email: FRIEND, code: codeFrom(net.emails.at(-1)) });
  assert.equal(v.status, 200, JSON.stringify(v.data)); assert.equal(v.data.friendCredits, 10);
  assert.equal(JSON.parse(kv.m.get(`friend:${FRIEND}`)).plan, 'friend');
  assert.equal(kv.m.get(`email:${FRIEND}`), undefined); // 好友記錄跟付費記錄分開
  const tok = v.data.token;
  for (let i = 9; i >= 0; i--) {
    const g = await call(e, '/gemini', ASK, tok);
    assert.equal(g.status, 200); assert.equal(g.data.__creditBalance, i);
  }
  const before = net.gemini;
  const over = await call(e, '/gemini', ASK, tok);
  assert.equal(over.status, 402); assert.equal(over.data.friend, true); assert.match(over.data.error, /好友體驗的次數用完了/);
  assert.equal(net.gemini, before);
});

test('好友帳號剩最後 1 次，同時送 3 個：只有 1 個拿到回答、只扣 1 次', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-LAST');
  const tok = (await redeem(e, net, FRIEND, 'FRIEND-LAST')).data.token;
  for (let i = 0; i < 9; i++) assert.equal((await call(e, '/gemini', ASK, tok)).status, 200); // 用到剩 1 次
  const before = net.gemini;
  const rs = await Promise.all([1, 2, 3].map(() => call(e, '/gemini', ASK, tok)));
  assert.equal(rs.filter(r => r.status === 200).length, 1, JSON.stringify(rs.map(r => r.status)));
  assert.ok(rs.every(r => [200, 402].includes(r.status)));
  assert.equal(net.gemini - before, 1);
  assert.equal(await balOf(e, FRIEND), 0);
});

test('好友碼一碼一人：兩個人都收到驗證碼、同時貼上，只有一個拿到點數，另一個回「被別人用掉了」', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-ONLY-ONCE');
  for (const em of ['a@example.com', 'b@example.com']) assert.equal((await call(e, '/friend/redeem', { email: em, code: 'FRIEND-ONLY-ONCE' })).status, 200);
  const codeOf = (em) => codeFrom(net.emails.filter(m => [].concat(m.to).includes(em)).at(-1));
  const [a, b] = await Promise.all(['a@example.com', 'b@example.com'].map(em => call(e, '/auth/verify', { email: em, code: codeOf(em) })));
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const loser = a.status === 200 ? 'b@example.com' : 'a@example.com';
  assert.equal(await balOf(e, loser), 0); assert.equal(kv.m.get(`friend:${loser}`), undefined);
  // 用掉之後再來兌：連驗證碼都不寄
  const n = net.emails.length;
  assert.equal((await call(e, '/friend/redeem', { email: 'c@example.com', code: 'FRIEND-ONLY-ONCE' })).status, 409);
  assert.equal(net.emails.length, n);
});

test('好友碼：email 打錯（沒驗證）碼不會廢；同一個人重兌不重複加點；過期、錯的碼什麼都不給也不寄信', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-TYPO');
  assert.equal((await call(e, '/friend/redeem', { email: 'frend@example.com', code: 'FRIEND-TYPO' })).status, 200); // 打錯、收不到信
  assert.equal((await redeem(e, net, FRIEND, 'FRIEND-TYPO')).status, 200);                                         // 對的 email 照樣兌得到
  assert.equal((await redeem(e, net, FRIEND, 'FRIEND-TYPO')).status, 200);
  assert.equal(await balOf(e, FRIEND), 10);
  // 1 分鐘內再按兌換：不重寄，告訴她用剛剛那封
  const cd = await call(e, '/friend/redeem', { email: FRIEND, code: 'FRIEND-TYPO' });
  assert.equal(cd.status, 200); assert.equal(cd.data.cooldown, true);

  const n = net.emails.length;
  await seedFriendCode(kv, 'FRIEND-OLD', { exp: Date.now() - 1000 });
  const old = await call(e, '/friend/redeem', { email: 'x@example.com', code: 'FRIEND-OLD' });
  assert.equal(old.status, 400); assert.equal(old.data.expired, true);
  const bad = await call(e, '/friend/redeem', { email: 'x@example.com', code: 'FRIEND-NOPE' });
  assert.equal(bad.status, 400); assert.equal(bad.data.badCode, true);
  assert.equal(net.emails.length, n);
  assert.equal(kv.m.get('friend:x@example.com'), undefined); assert.equal(await balOf(e, 'x@example.com'), 0);
});

test('好友碼發點中途失敗：再兌一次會補做，而且只加一次', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-RETRY');
  const put = kv.put; let failOnce = true;
  kv.put = async (k, v) => { if (failOnce && k.startsWith('friend:')) { failOnce = false; throw new Error('KV down'); } return put(k, v); };
  await assert.rejects(redeem(e, net, FRIEND, 'FRIEND-RETRY').then(r => { if (r.status !== 200) throw new Error(String(r.status)); }));
  assert.equal(await balOf(e, FRIEND), 0);
  const v = await redeem(e, net, FRIEND, 'FRIEND-RETRY');
  assert.equal(v.status, 200, JSON.stringify(v.data)); assert.equal(v.data.friendCredits, 10);
  assert.equal((await redeem(e, net, FRIEND, 'FRIEND-RETRY')).status, 200);
  assert.equal(await balOf(e, FRIEND), 10);
});

test('付費會員兌好友碼：只加點、照樣有每日免費；訂閱到期後還能登入用完好友點數', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv); await seedFriendCode(kv, 'FRIEND-PAID');
  const v = await redeem(e, net, PAID, 'FRIEND-PAID');
  assert.equal(v.status, 200); assert.equal(v.data.friendCredits, 10);
  assert.equal(JSON.parse(kv.m.get(`email:${PAID}`)).plan, 'lifetime');
  const tok = v.data.token;
  const g = await call(e, '/gemini', ASK, tok);
  assert.equal(g.status, 200); assert.equal(g.data.__creditBalance, undefined);
  assert.equal(await balOf(e, PAID), 10);
  // 訂閱結束：付費記錄被刪，好友點數還在、還能用（每次扣點）
  assert.equal(await webhook(e, { email: PAID, sale_id: SALE, subscription_ended_at: '2026-11-30' }), 200);
  assert.equal(kv.m.get(`email:${PAID}`), undefined);
  const g2 = await call(e, '/gemini', ASK, tok);
  assert.equal(g2.status, 200); assert.equal(g2.data.__creditBalance, 9);
  assert.equal((await call(e, '/auth/start', { email: PAID })).status, 200);
});

test('點數只看帳本：KV 裡殘留的舊 credits 值不算數', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-STALE');
  const tok = (await redeem(e, net, FRIEND, 'FRIEND-STALE')).data.token;
  for (let i = 0; i < 10; i++) assert.equal((await call(e, '/gemini', ASK, tok)).status, 200);
  await kv.put(`credits:${FRIEND}`, '10');
  assert.equal((await call(e, '/gemini', ASK, tok)).status, 402);
  assert.equal((await call(e, '/credits', {}, tok)).data.balance, 0);
});

test('AI 回答拖過預扣期限才回來：答案不給、點數不扣（已自動退回）', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedFriendCode(kv, 'FRIEND-SLOW');
  const tok = (await redeem(e, net, FRIEND, 'FRIEND-SLOW')).data.token;
  const realFetch = globalThis.fetch; const realNow = Date.now;
  globalThis.fetch = async (u, i) => { if (String(u).startsWith('https://generativelanguage')) Date.now = () => realNow() + 11 * 60 * 1000; return realFetch(u, i); };
  try {
    const g = await call(e, '/gemini', ASK, tok);
    assert.equal(g.status, 504); assert.equal(g.data.expiredHold, true); assert.equal(g.data.candidates, undefined);
    assert.equal(await balOf(e, FRIEND), 10);
  } finally { globalThis.fetch = realFetch; Date.now = realNow; }
});

test('帳本：同一筆加點（同一個好友碼）同時送兩次只入帳一次；預扣後當掉，10 分鐘後自動退回', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  const L = (payload) => led(e, FRIEND, payload);
  await Promise.all([L({ op: 'credit_add', n: 10, idem: 'fcode:x' }), L({ op: 'credit_add', n: 10, idem: 'fcode:x' })]);
  assert.equal((await L({ op: 'credit_get' })).bal, 10);
  assert.equal((await L({ op: 'credit_reserve', owner: 'o1' })).bal, 9);
  const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000;
  try { assert.equal((await L({ op: 'credit_get' })).bal, 10); } finally { Date.now = realNow; }
  assert.equal((await L({ op: 'credit_refund', owner: 'o1' })).bal, 10); // 已經自動退過，不會再退
});

test('Gumroad 買點數：同一筆同時到兩次只加一次、退款重送只退一次；退款比購買先到也不會留下點數', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv, { CREDIT_PRODUCTS: 'tarotcredits100:100' });
  const buy = { email: 'buyer@example.com', sale_id: 'S1', permalink: 'tarotcredits100' };
  await Promise.all([webhook(e, buy), webhook(e, buy)]);
  assert.equal(await balOf(e, 'buyer@example.com'), 100);
  await Promise.all([webhook(e, { ...buy, refunded: 'true' }), webhook(e, { ...buy, refunded: 'true' })]);
  assert.equal(await balOf(e, 'buyer@example.com'), 0);
  // 倒序：退款通知先到，之後購買通知才到 → 0 點
  const b2 = { email: 'late@example.com', sale_id: 'S2', permalink: 'tarotcredits100' };
  assert.equal(await webhook(e, { ...b2, refunded: 'true' }), 200);
  assert.equal(await webhook(e, b2), 200);
  assert.equal(await webhook(e, b2), 200);
  assert.equal(await balOf(e, 'late@example.com'), 0);
});

test('退款跟 AI 預扣交錯：預扣中的點數一起作廢，AI 失敗或逾時都不會退回多的那 1 點；成功也不會多', async () => {
  const kv = fakeKV(); fakeNet(); const e = env(kv);
  const B = 'r@example.com';
  for (const end of ['refund', 'expire', 'commit']) {
    const id = `S-${end}`;
    await led(e, B, { op: 'credit_order', id, kind: 'buy', n: 100 });
    const start = await balOf(e, B);
    for (let i = 0; i < start - 1; i++) { await led(e, B, { op: 'credit_reserve', owner: `x${end}${i}` }); await led(e, B, { op: 'credit_commit', owner: `x${end}${i}` }); } // 用到剩 1 點
    assert.equal((await led(e, B, { op: 'credit_reserve', owner: end })).bal, 0);
    await led(e, B, { op: 'credit_order', id, kind: 'refund', n: 100 });
    if (end === 'refund') await led(e, B, { op: 'credit_refund', owner: end });
    if (end === 'commit') await led(e, B, { op: 'credit_commit', owner: end });
    if (end === 'expire') { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await balOf(e, B); } finally { Date.now = realNow; } }
    assert.equal(await balOf(e, B), 0, end);
  }
});

test('沒有 sale_id 的點數包通知：不入帳，購買、退款每一則都通知站長', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv, { CREDIT_PRODUCTS: 'tarotcredits100:100', TG_BOT_TOKEN: 't', TG_CHAT_ID: 'c' });
  const n = { email: 'nosale@example.com', permalink: 'tarotcredits100' };
  assert.equal(await webhook(e, n), 200);
  assert.equal(await webhook(e, { ...n, refunded: 'true' }), 200);
  assert.equal(await balOf(e, 'nosale@example.com'), 0);
  assert.equal(net.telegram.filter(t => /沒有 sale_id/.test(t)).length, 2);
  assert.equal([...kv.m.keys()].filter(k => k.startsWith('nosale:')).length, 2); // Telegram 沒送到也查得到
  // KV 寫不進去：回 500 讓 Gumroad 重送，不會默默吞掉
  const put = kv.put; kv.put = async () => { throw new Error('KV down'); };
  try {
    // 錯往外丟＝Workers 回 500（不會回 200 讓 Gumroad 以為處理好了）
    await assert.rejects(worker.fetch(new Request(W + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ seller_id: SELLER, ...n }).toString() }), e), /KV down/);
  } finally { kv.put = put; }
});

// ── 新手體驗：第一次登入送 3 次 ──
const NEWBIE = 'newbie@example.com';
test('新手體驗：沒有任何記錄的 email 驗證後送 3 點、plan=trial；3 次用完回 402（trial）不再打 Gemini', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await call(e, '/auth/start', { email: NEWBIE });
  assert.equal(await balOf(e, NEWBIE), 0); // 只寄碼還沒驗證：什麼都沒給
  assert.equal(kv.m.get(`trial:${NEWBIE}`), undefined);
  const v = await call(e, '/auth/verify', { email: NEWBIE, code: codeFrom(net.emails.at(-1)) });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.trialCredits, 3); assert.equal(v.data.plan, 'trial');
  assert.equal(JSON.parse(kv.m.get(`trial:${NEWBIE}`)).plan, 'trial');
  const tok = v.data.token;
  assert.deepEqual((await call(e, '/credits', {}, tok)).data, { balance: 3, plan: 'trial' });
  assert.equal((await call(e, '/check', {}, tok)).data.plan, 'trial');
  for (let i = 2; i >= 0; i--) {
    const g = await call(e, '/gemini', ASK, tok);
    assert.equal(g.status, 200); assert.equal(g.data.__creditBalance, i);
  }
  const before = net.gemini;
  const over = await call(e, '/gemini', ASK, tok);
  assert.equal(over.status, 402); assert.equal(over.data.trial, true); assert.equal(over.data.friend, false);
  assert.match(over.data.error, /免費的 3 次/);
  assert.equal(net.gemini, before);
});

test('新手體驗一個 email 只送一次：再登入、同時驗兩次都不會多送', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await login(e, net, NEWBIE);
  assert.equal(await balOf(e, NEWBIE), 3);
  e.AUTH_GATE.objs.get(`email:${NEWBIE}`)?.store.delete('cooldownUntil');
  const v2 = await call(e, '/auth/start', { email: NEWBIE });
  assert.equal(v2.status, 200);
  const again = await call(e, '/auth/verify', { email: NEWBIE, code: codeFrom(net.emails.at(-1)) });
  assert.equal(again.status, 200); assert.equal(again.data.trialCredits, undefined); assert.equal(again.data.plan, 'trial');
  assert.equal(await balOf(e, NEWBIE), 3);
  // 記錄寫到一半不見（KV 被清）：重來一次帳本靠去重鍵也不會再加
  kv.m.delete(`trial:${NEWBIE}`);
  e.AUTH_GATE.objs.get(`email:${NEWBIE}`)?.store.delete('cooldownUntil');
  await call(e, '/auth/start', { email: NEWBIE });
  const redo = await call(e, '/auth/verify', { email: NEWBIE, code: codeFrom(net.emails.at(-1)) });
  assert.equal(redo.status, 200); assert.equal(redo.data.trialCredits, undefined);
  assert.equal(await balOf(e, NEWBIE), 3);
});

test('付費會員登入不送體驗；訂閱到期的老用戶（有雲端記錄）不算第一次：403、不送點', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  const s = await call(e, '/auth/start', { email: PAID });
  const v = await call(e, '/auth/verify', { email: PAID, code: codeFrom(net.emails.at(-1)) });
  assert.equal(v.status, 200); assert.equal(v.data.trialCredits, undefined); assert.equal(v.data.plan, undefined);
  assert.equal(kv.m.get(`trial:${PAID}`), undefined); assert.equal(await balOf(e, PAID), 0);
  const OLD = 'lapsed@example.com';
  await kv.put(`hist:${OLD}`, JSON.stringify({ readings: [], full: [] }));
  await call(e, '/auth/start', { email: OLD });
  const o = await call(e, '/auth/verify', { email: OLD, code: codeFrom(net.emails.at(-1)) });
  assert.equal(o.status, 403); assert.equal(o.data.lapsed, true); assert.equal(o.data.token, undefined);
  assert.equal(await balOf(e, OLD), 0); assert.equal(kv.m.get(`trial:${OLD}`), undefined);
});

test('新手體驗受全站每日上限管：額滿回 429、預扣的點數退回', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  const tok = await login(e, net, NEWBIE);
  await kv.put('count:' + new Date().toISOString().slice(0, 10), '2000');
  const before = net.gemini;
  const g = await call(e, '/gemini', ASK, tok);
  assert.equal(g.status, 429); assert.equal(g.data.capped, true);
  assert.equal(net.gemini, before);
  assert.equal(await balOf(e, NEWBIE), 3);
});

test('付過錢的（webhook 記 paidever:）訂閱到期後不算第一次：就算沒同步過記錄也不送', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  const EX = 'ex@example.com';
  assert.equal(await webhook(e, { email: EX, sale_id: 's1', subscription_id: 'sub1' }), 200);
  assert.equal(kv.m.get(`paidever:${EX}`), '1');
  assert.equal(await webhook(e, { email: EX, sale_id: 's1', subscription_id: 'sub1', subscription_ended_at: '2026-11-01' }), 200);
  assert.equal(kv.m.get(`email:${EX}`), undefined);
  await call(e, '/auth/start', { email: EX });
  const v = await call(e, '/auth/verify', { email: EX, code: codeFrom(net.emails.at(-1)) });
  assert.equal(v.status, 403); assert.equal(v.data.lapsed, true);
  assert.equal(await balOf(e, EX), 0); assert.equal(kv.m.get(`trial:${EX}`), undefined);
});

test('新手體驗每天全站最多送 200 個：同時湧入也不會超送，超過的回 429 trialFull、不開帳號', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  const day = new Date().toISOString().slice(0, 10);
  // 先把今天的計數灌到 199
  const g = e.AUTH_GATE.get(e.AUTH_GATE.idFromName(`trialgrants:${day}`));
  for (let i = 0; i < 199; i++) await g.fetch('https://auth-gate/', { method: 'POST', body: JSON.stringify({ op: 'hit', cap: 200, windowMs: 86400000 }) });
  const ems = ['p1@example.com', 'p2@example.com', 'p3@example.com'];
  for (const em of ems) await call(e, '/auth/start', { email: em }, null, '1.1.1.' + em[1]);
  const codes = ems.map(em => codeFrom(net.emails.filter(m => m.to[0] === em).at(-1)));
  const rs = await Promise.all(ems.map((em, i) => call(e, '/auth/verify', { email: em, code: codes[i] })));
  assert.equal(rs.filter(r => r.status === 200).length, 1);
  const full = rs.filter(r => r.status === 429);
  assert.equal(full.length, 2); assert.ok(full.every(r => r.data.trialFull));
  let total = 0; for (const em of ems) total += await balOf(e, em);
  assert.equal(total, 3);
});

test('新手體驗每天全站最多用 600 次 AI：攢點數也卡得住，額滿回 429、預扣退回', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  const tok = await login(e, net, NEWBIE);
  const day = new Date().toISOString().slice(0, 10);
  const g = e.AUTH_GATE.get(e.AUTH_GATE.idFromName(`trialcalls:${day}`));
  for (let i = 0; i < 600; i++) await g.fetch('https://auth-gate/', { method: 'POST', body: JSON.stringify({ op: 'hit', cap: 600, windowMs: 86400000 }) });
  const before = net.gemini;
  const r = await call(e, '/gemini', ASK, tok);
  assert.equal(r.status, 429); assert.equal(r.data.capped, true);
  assert.equal(net.gemini, before); assert.equal(await balOf(e, NEWBIE), 3);
});

test('站主（OWNER_EMAILS）：驗證碼登入就能用 AI、同步，不受每人每日上限；別人照舊；沒 token 冒充不了', async () => {
  const kv = fakeKV(); const net = fakeNet(); const OWNER = 'owner@example.com';
  const e = env(kv, { OWNER_EMAILS: ' Owner@Example.com , other-owner@example.com' });
  await kv.put(`hist:${OWNER}`, JSON.stringify({ readings: [], full: [] })); // 同步過記錄＝原本會被當訂閱到期
  // 只填 email、沒 token：一樣 401
  assert.equal((await call(e, '/gemini', { email: OWNER, body: { contents: [] } })).status, 401);
  const tok = await login(e, net, OWNER);
  assert.equal(kv.m.get(`trial:${OWNER}`), undefined); // 不送新手體驗
  assert.equal((await call(e, '/check', {}, tok)).data.verified, true);
  assert.equal((await call(e, '/credits', {}, tok)).status, 200);
  assert.equal((await call(e, '/sync', { action: 'pull' }, tok)).status, 200);
  await kv.put(`ucount:${OWNER}:${new Date().toISOString().slice(0, 10)}`, '999'); // 早超過每人每日 30 次
  const g = await call(e, '/gemini', { body: { contents: [{ parts: [{ text: 'hi' }] }] } }, tok);
  assert.equal(g.status, 200, JSON.stringify(g.data));
  // 一般人：同步過記錄、沒付費 → 照舊 403
  const OLD = 'someone@example.com';
  await kv.put(`hist:${OLD}`, JSON.stringify({ readings: [], full: [] }));
  await call(e, '/auth/start', { email: OLD });
  const o = await call(e, '/auth/verify', { email: OLD, code: codeFrom(net.emails.at(-1)) });
  assert.equal(o.status, 403); assert.equal(o.data.lapsed, true);
  // 沒設 OWNER_EMAILS：站主也是一般人
  const kv2 = fakeKV(); const net2 = fakeNet(); const e2 = env(kv2);
  await kv2.put(`hist:${OWNER}`, '{}');
  await call(e2, '/auth/start', { email: OWNER });
  assert.equal((await call(e2, '/auth/verify', { email: OWNER, code: codeFrom(net2.emails.at(-1)) })).status, 403);
});

test('Google 每個模型都 429（塞車）：/gemini 回 503 upstreamBusy，不是 429（前端把 429 當本站上限→扣點→跳訂閱）', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv);
  await seedPaid(kv);
  const tok = await login(e, net);
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).startsWith('https://generativelanguage.googleapis.com/')
    ? new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted' } }), { status: 429 })
    : orig(url, init);
  const g = await call(e, '/gemini', ASK, tok);
  assert.equal(g.status, 503); assert.equal(g.data.upstreamBusy, true);
  // 扣點的呼叫（spend）遇到 429：預扣的點數要退回
  await led(e, PAID, { op: 'credit_add', n: 2, idem: 'test-429' });
  const s2 = await call(e, '/gemini', { ...ASK, spend: true }, tok);
  assert.equal(s2.status, 503); assert.equal(await balOf(e, PAID), 2);
  globalThis.fetch = orig;
});

test('Google 402（站方預付額度用完）：/gemini 回 503 upstreamBilling、通知站長、預扣點數退回', async () => {
  const kv = fakeKV(); const net = fakeNet(); const e = env(kv, { TG_BOT_TOKEN: 't', TG_CHAT_ID: 'c' });
  await seedPaid(kv);
  const tok = await login(e, net);
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://generativelanguage.googleapis.com/')) return new Response(JSON.stringify({ error: { code: 402, message: 'Your prepayment credits are depleted.' } }), { status: 402 });
    return orig(url, init);
  };
  const g = await call(e, '/gemini', ASK, tok);
  assert.equal(g.status, 503); assert.equal(g.data.upstreamBilling, true); assert.equal(g.data.noCredits, undefined);
  await led(e, PAID, { op: 'credit_add', n: 2, idem: 'test-402' });
  const s2 = await call(e, '/gemini', { ...ASK, spend: true }, tok);
  assert.equal(s2.status, 503); assert.equal(await balOf(e, PAID), 2);
  assert.equal(net.telegram.filter(x => /預付額度/.test(x)).length, 1); // 一小時只通知一次
  // 額度用完但 Google 回 429：看訊息，也算維護中，不是忙線
  globalThis.fetch = async (url, init) => String(url).startsWith('https://generativelanguage.googleapis.com/')
    ? new Response(JSON.stringify({ error: { code: 429, message: 'Your prepayment credits are depleted.' } }), { status: 429 })
    : orig(url, init);
  const g3 = await call(e, '/gemini', ASK, tok);
  assert.equal(g3.status, 503); assert.equal(g3.data.upstreamBilling, true);
  globalThis.fetch = orig;
});
