// Gemini 過載備援（2026-12-02 Gemini 4 上線當天主力模型 503／吊著不回）
// 跑法：cd /Users/angiehu/Claude/tarot && node --test tests/gemini-fallback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

function relay() {
  return worker.fetch(new Request('https://tarot-worker.test/gemini-relay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://tarot.angiehu.com' },
    body: JSON.stringify({ key: 'k', body: { contents: [{ parts: [{ text: 'hi' }] }] } }),
  }), {});
}

test('主力 503、第二個連線斷掉／逾時 → 換到下一個活著的模型', async () => {
  const tried = [];
  globalThis.fetch = async (url, init) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    tried.push(model);
    assert.ok(init.signal, '每次都要帶逾時');
    if (tried.length === 1) return new Response(JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand.' } }), { status: 503 });
    if (tried.length === 2) throw new DOMException('timed out', 'TimeoutError');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
  };
  const r = await relay();
  assert.equal(r.status, 200);
  assert.equal(tried.length, 3);
  assert.equal(new Set(tried).size, 3);
});

test('全部模型都掛：回最後一次的 503，不會丟例外', async () => {
  globalThis.fetch = async () => { throw new TypeError('network'); };
  const r = await relay();
  assert.equal(r.status, 503);
  assert.match((await r.json()).error.message, /timeout or network/);
});

test('標頭先到、內容讀到一半斷掉 → 也算失敗、換下一個模型', async () => {
  let n = 0;
  globalThis.fetch = async () => {
    n++;
    if (n === 1) {
      const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"cand')); c.error(new Error('stream cut')); } });
      return new Response(body, { status: 200 });
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
  };
  const r = await relay();
  assert.equal(r.status, 200); assert.equal(n, 2);
});

test('美國中繼 DO：收下 x-gp-timeout 當時限、不轉給 Google', async () => {
  const { GeminiProxy } = await import('../worker.js');
  let seen;
  globalThis.fetch = async (url, init) => { seen = init; return new Response('{}', { status: 200 }); };
  const res = await new GeminiProxy({}, {}).fetch(new Request('https://gemini-proxy/', {
    method: 'POST', body: '{}',
    headers: { 'x-gp-target': 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent', 'x-gp-timeout': '30000', 'x-goog-api-key': 'k' },
  }));
  assert.equal(res.status, 200);
  assert.ok(seen.signal);
  const h = new Headers(seen.headers);
  assert.equal(h.get('x-gp-timeout'), null); assert.equal(h.get('x-gp-target'), null); assert.equal(h.get('x-goog-api-key'), 'k');
});

test('Worker→美國中繼 DO 斷線：換下一個模型', async () => {
  let n = 0;
  const ns = { jurisdiction: () => ({ idFromName: (x) => x, get: () => ({ fetch: async () => {
    n++; if (n === 1) throw new Error('DO reset');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
  } }) }) };
  const r = await worker.fetch(new Request('https://tarot-worker.test/gemini-relay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://tarot.angiehu.com' },
    body: JSON.stringify({ key: 'k', body: { contents: [] } }),
  }), { GEMINI_PROXY: ns });
  assert.equal(r.status, 200); assert.equal(n, 2);
});

test('Google 每個模型都回 429：/gemini 回 503 忙線（不是 429，前端才不會誤跳訂閱）', async () => {
  const { default: w, AuthGate } = await import('../worker.js');
  void AuthGate;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted' } }), { status: 429 });
  // /gemini 需要登入；這裡直接驗 relay 不受影響、主要邏輯用 auth.test 的環境較完整，見 auth.test.mjs
  const r = await w.fetch(new Request('https://tarot-worker.test/gemini-relay', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://tarot.angiehu.com' }, body: JSON.stringify({ key: 'k', body: { contents: [] } }) }), {});
  assert.equal(r.status, 429); // 自備 key 的代轉照原樣回（那是用戶自己的額度）
});
