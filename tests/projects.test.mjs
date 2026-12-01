// 專案合併（mergeProjects）回歸案例：從 app.js 把函式抽出來跑，不載入整個前端
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const endSan = src.indexOf('\n', src.indexOf('function sanitizeRecs('));
const body = src.slice(src.indexOf('function sanitizeRec('), endSan) + '\n' + cut('function mvWins(', 'async function syncPull');
const { mergeProjects, recContentKey } = new Function(body + '; return { mergeProjects, recContentKey };')();

const rec = (id, interp = '', chat = []) => ({ id, q: 'q', cards: [{ cid: 0, rev: false }], pos: [], interp, chat });
const proj = (id, readings, name = 'P') => ({ id, name, desc: '', color: '#fff', createdAt: 'x', readings });

test('兩台各自把不同占卜加入同一專案 → 聯集、照 id 排序', () => {
  const out = mergeProjects([proj(1, [rec(20, 'b')])], [proj(1, [rec(10, 'a')])]);
  assert.deepEqual(out[0].readings.map(r => r.id), [10, 20]);
});

test('同一筆：雲端是空解讀、本機有解讀 → 留本機', () => {
  const out = mergeProjects([proj(1, [rec(10, '完整解讀')])], [proj(1, [rec(10, '')])]);
  assert.equal(out[0].readings[0].interp, '完整解讀');
});

test('同一筆：本機是空解讀、雲端有解讀 → 留雲端，不被舊的蓋掉', () => {
  const out = mergeProjects([proj(1, [rec(10, '')])], [proj(1, [rec(10, '完整解讀')])]);
  assert.equal(out[0].readings[0].interp, '完整解讀');
  assert.equal(out[0].readings.length, 1);
});

test('同一筆：追問比較多的那邊留下', () => {
  const more = [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }];
  const out = mergeProjects([proj(1, [rec(10, 'x')])], [proj(1, [rec(10, 'x', more)])]);
  assert.equal(out[0].readings[0].chat.length, 2);
});

test('一樣完整 → 留本機；專案名稱以本機為準', () => {
  const out = mergeProjects([proj(1, [rec(10, '本機版')], '新名字')], [proj(1, [rec(10, '雲端版')], '舊名字')]);
  assert.equal(out[0].readings[0].interp, '本機版');
  assert.equal(out[0].name, '新名字');
});

// 有更新時間（upd）的記錄：留比較新的，不看誰比較長
const recU = (id, upd, interp, chat = []) => ({ ...rec(id, interp, chat), upd });
const chat2 = [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }];

test('重新解析後（新解讀、追問清空）不會被另一台追問比較多的舊副本蓋回去', () => {
  const fresh = recU(10, 2000, '重新解析的新解讀');
  const stale = recU(10, 1000, '舊解讀比較長比較長比較長', chat2);
  assert.equal(mergeProjects([proj(1, [fresh])], [proj(1, [stale])])[0].readings[0].interp, '重新解析的新解讀');
  assert.equal(mergeProjects([proj(1, [stale])], [proj(1, [fresh])])[0].readings[0].interp, '重新解析的新解讀');
});

test('重送成功的回答比較短，也不會被舊的失敗問答蓋回去', () => {
  const ok = recU(10, 3000, 'x', [{ role: 'user', text: 'q' }, { role: 'model', text: '好' }]);
  const failed = recU(10, 1000, 'x', [{ role: 'user', text: 'q' }, { role: 'model', text: '連線失敗，請再試一次，這段很長很長' }, { role: 'user', text: 'q' }]);
  const out = mergeProjects([proj(1, [failed])], [proj(1, [ok])]);
  assert.equal(out[0].readings[0].chat[1].text, '好');
});

test('一邊是舊資料（沒有 upd）、一邊有 upd → 留有 upd 的', () => {
  const out = mergeProjects([proj(1, [rec(10, '舊資料很長很長很長', chat2)])], [proj(1, [recU(10, 500, '新版存的')])]);
  assert.equal(out[0].readings[0].interp, '新版存的');
});

test('內容指紋：沒改內容就一樣（不會只因為再存一次就算更新），改了解讀或追問就不同', () => {
  const a = recU(10, 1000, '解讀', chat2);
  assert.equal(recContentKey(a), recContentKey({ ...a, upd: 9999, date: '別的日期' }));
  assert.notEqual(recContentKey(a), recContentKey({ ...a, interp: '重新解析' }));
  assert.notEqual(recContentKey(a), recContentKey({ ...a, chat: [] }));
});

test('舊副本沒改內容再存一次（upd 不變）→ 不會蓋掉另一台重新解析的新版', () => {
  const stale = recU(10, 1000, '舊解讀', chat2);       // B 裝置：只是再按一次儲存，upd 沿用 1000
  const fresh = recU(10, 2000, '重新解析的新解讀');   // A 裝置：重新解析
  assert.equal(mergeProjects([proj(1, [stale])], [proj(1, [fresh])])[0].readings[0].interp, '重新解析的新解讀');
});

// 加入／移出紀錄（mv）
const projMv = (id, readings, mv) => ({ ...proj(id, readings), mv });

test('本機移出、雲端還留著舊副本 → 合併後不會被補回來', () => {
  const out = mergeProjects([projMv(1, [], { 10: { t: 2000, in: 0 } })], [proj(1, [rec(10, 'a'), rec(11, 'b')])]);
  assert.deepEqual(out[0].readings.map(r => r.id), [11]);
  assert.equal(out[0].mv[10].in, 0);
});

test('雲端說移出、本機還沒更新 → 合併後也移出', () => {
  const out = mergeProjects([proj(1, [rec(10, 'a')])], [projMv(1, [], { 10: { t: 2000, in: 0 } })]);
  assert.equal(out[0].readings.length, 0);
});

test('移出後又加回來（比較新的動作是加入）→ 留在專案裡，兩個方向都一樣', () => {
  const readd = projMv(1, [rec(10, 'a')], { 10: { t: 3000, in: 1 } });
  const removed = projMv(1, [], { 10: { t: 2000, in: 0 } });
  assert.equal(mergeProjects([readd], [removed])[0].readings.length, 1);
  assert.equal(mergeProjects([removed], [readd])[0].readings.length, 1);
});

test('加入後又移出（比較新的動作是移出）→ 不在專案裡', () => {
  const added = projMv(1, [rec(10, 'a')], { 10: { t: 1000, in: 1 } });
  const removed = projMv(1, [], { 10: { t: 2000, in: 0 } });
  assert.equal(mergeProjects([added], [removed])[0].readings.length, 0);
  assert.equal(mergeProjects([removed], [added])[0].readings.length, 0);
});

test('沒有 mv 的舊專案照舊聯集，也不會長出空的 mv', () => {
  const out = mergeProjects([proj(1, [rec(10, 'a')])], [proj(1, [rec(11, 'b')])]);
  assert.equal(out[0].readings.length, 2);
  assert.equal('mv' in out[0], false);
});

test('同一毫秒一台加入、一台移出 → 兩個方向合併結果一樣（移出算數）', () => {
  const added = projMv(1, [rec(10, 'a')], { 10: { t: 2000, in: 1 } });
  const removed = projMv(1, [], { 10: { t: 2000, in: 0 } });
  const x = mergeProjects([added], [removed])[0], y = mergeProjects([removed], [added])[0];
  assert.equal(x.readings.length, 0);
  assert.equal(y.readings.length, 0);
  assert.deepEqual(x.mv, y.mv);
});

test('舊版頁面把沒有 mv、還含那筆占卜的專案整份蓋上雲端 → 移出過的裝置再同步，照樣濾掉並保住 mv', () => {
  const mine = projMv(1, [rec(11, 'b')], { 10: { t: 2000, in: 0 } });
  const overwrittenCloud = proj(1, [rec(10, 'a'), rec(11, 'b')]); // 舊版推上來的，沒有 mv
  const out = mergeProjects([mine], [overwrittenCloud])[0];
  assert.deepEqual(out.readings.map(r => r.id), [11]);
  assert.deepEqual(out.mv, { 10: { t: 2000, in: 0 } });
});

// ── 專案排序（2026-12-02 拖拉排序）：順序存在 ord／ordT，同步時同一個專案用比較新排的那次 ──
const po = (id, ord, ordT) => ({ ...proj(id, []), ...(ord != null ? { ord, ordT } : {}) });
test('本機重新排過（比較新）→ 照本機的順序，不被雲端舊順序蓋掉', () => {
  const out = mergeProjects([po(1, 2, 200), po(2, 0, 200), po(3, 1, 200)], [po(1, 0, 100), po(2, 1, 100), po(3, 2, 100)]);
  assert.deepEqual(out.map(p => p.id), [2, 3, 1]);
});
test('另一台裝置比較晚排 → 照雲端的', () => {
  const out = mergeProjects([po(1, 0, 100), po(2, 1, 100)], [po(1, 1, 300), po(2, 0, 300)]);
  assert.deepEqual(out.map(p => p.id), [2, 1]);
});
test('沒排過的（舊資料、別台新建）放最前面，其他照 ord', () => {
  const out = mergeProjects([po(1, 1, 100), po(2, 0, 100)], [po(9)]);
  assert.deepEqual(out.map(p => p.id), [9, 2, 1]);
});
test('都沒排過：新的專案在前（跟新建時放最上面一樣），兩邊誰先合併結果都一樣', () => {
  const T = 1764000000000;
  const a = [po(T + 1), po(T + 2)], b = [po(T + 3)];
  assert.deepEqual(mergeProjects(a, b).map(p => p.id), [T + 3, T + 2, T + 1]);
  assert.deepEqual(mergeProjects(b, a).map(p => p.id), [T + 3, T + 2, T + 1]);
});
test('雙向合併結果一樣：排序時間相同取 ord 小的；名次相同照 id', () => {
  const x = [po(1, 0, 500), po(2, 1, 500), po(3, 0, 100)];
  const y = [po(1, 1, 500), po(2, 1, 400), po(4, 0, 100)];
  const ab = mergeProjects(x, y).map(p => [p.id, p.ord]), ba = mergeProjects(y, x).map(p => [p.id, p.ord]);
  assert.deepEqual(ab, ba);
  assert.deepEqual(ab, [[4, 0], [3, 0], [1, 0], [2, 1]]);
});
