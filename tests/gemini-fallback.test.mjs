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
