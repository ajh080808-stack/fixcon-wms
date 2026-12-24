// v2.10.7 정적 검증 — 인쇄 머리글/바닥글(주소) 제거 CSS · 목록 상한 잘림 안내 · 죽은 batchRows 제거 · 연타 방지
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/app.js');
const css = read('../assets/styles.css');
const html = read('../index.html');
const cfg = read('../assets/config.js');
const labels = read('../assets/lib/labels.js');
const printsheet = read('../assets/lib/printsheet.js');

assert.ok(cfg.includes("version: '2.11.0'"), 'config version 2.10.7');
assert.ok(html.includes('assets/app.js?v=20261224l') && html.includes('assets/styles.css?v=20261224l'), 'cache busting 20261224l');
assert.ok(printsheet.includes('v2.10.7'), 'printsheet v2.10.7 주석');

// ① 인쇄: @page 여백 0 (Chromium 머리글/바닥글은 @page 여백에만 찍힌다) + .print-sheet padding 10mm
assert.match(css, /@media print \{[\s\S]*@page \{ size: A4; margin: 0; \}/, '@page margin 0');
assert.ok(!/@page \{ size: A4; margin: 10mm; \}/.test(css), '기존 @page 10mm 제거');
assert.match(css, /\.print-sheet \{[\s\S]*width: 210mm;[\s\S]*padding: 10mm;[\s\S]*box-sizing: border-box;/, '.print-sheet padding 10mm');
assert.match(css, /-webkit-box-decoration-break: clone;[\s\S]*box-decoration-break: clone;/, 'box-decoration-break clone (다중 페이지 여백 유지)');
assert.match(css, /\.print-items thead \{ display: table-header-group; \}/, '다중 페이지 thead 반복');
assert.ok(css.includes('page-break-inside: auto;'), '.print-sheet 다중 페이지 허용');
// 라벨 인쇄 @page 규칙(labels.js 주입)은 그대로 — body.label-open 은 #labelPageCss 가 덮어쓴다
assert.ok(labels.includes("'@page { size: A4 portrait; margin: 10mm; }'"), '라벨 A4 @page 유지');
assert.ok(labels.includes("margin: 0; }'"), '라벨 정밀 규격 @page margin 0 유지');

// ② ready-group-head 우측 여백
assert.match(css, /\.ready-group-head > div\[style\*="margin-left:auto"\] \{ padding-right: 4px; \}/, 'ready-group-head 우측 여백 4px');

// ③ 목록 상한 도달 시 잘림 안내
for (const v of ['PICK_LIMIT = 200', 'PACK_LIMIT = 500', 'READY_LIMIT = 300', 'DONE_LIMIT = 300']) assert.ok(app.includes(v), v);
assert.ok(app.includes('.limit(PICK_LIMIT)') && app.includes('state.pick.truncated = (orders || []).length >= PICK_LIMIT'), 'pick 상한');
assert.ok(app.includes('.limit(PACK_LIMIT)') && app.includes('state.pack.truncated = (orders || []).length >= PACK_LIMIT'), 'pack 상한');
assert.ok(app.includes('.limit(READY_LIMIT)') && app.includes('state.ready.truncated = (orders || []).length >= READY_LIMIT'), 'ready 상한');
assert.ok(app.includes('.limit(DONE_LIMIT)') && app.includes('state.done.truncated = (orders || []).length >= DONE_LIMIT'), 'done 상한');
assert.ok(app.includes("' · 상한 ' + PICK_LIMIT + '장 도달"), 'pick 잘림 문구');
assert.ok(app.includes("' · 상한 ' + PACK_LIMIT + '장 도달"), 'pack 잘림 문구');
assert.ok(app.includes("' · 상한 ' + READY_LIMIT + '장 도달"), 'ready 잘림 문구');
assert.ok(app.includes("' · 상한 ' + DONE_LIMIT + '건 도달"), 'done 잘림 문구');

// ④ loadUnprinted 상한 2000 → 5000 + 잘림 안내
assert.ok(app.includes('const UNPRINTED_MAX = 5000;') && app.includes('maxRows: UNPRINTED_MAX'), 'unprinted 5000');
assert.ok(app.includes('state.labels.unprintedTruncated = serials.length >= UNPRINTED_MAX'), 'unprinted 잘림 플래그');
assert.ok(app.includes("' · 상한 ' + UNPRINTED_MAX + '개 도달"), 'unprinted 잘림 문구');

// ⑤ loadBatches 죽은 .limit(1000) + state.labels.batchRows 제거
assert.ok(!app.includes('batchRows: {}'), 'state.labels.batchRows 초기값 제거');
assert.ok(!app.includes('state.labels.batchRows =') && !app.includes('state.labels.batchRows['), 'state.labels.batchRows 사용 제거');
assert.ok(!app.includes(".select('batch_id,serial_no,sku,cell_no').in('batch_id', ids)"), 'loadBatches 죽은 조회 제거');
assert.ok(app.includes('async function batchRowsFor(batchId)'), '배치별 조회 batchRowsFor 유지');

// ⑥ actCancelAck / actReadyRevert 확인 직후 버튼 disabled 연타 방지
assert.ok(app.includes('cancelAckInFlight') && app.includes('readyRevertInFlight'), 'in-flight 가드');
assert.ok(app.includes('actCancelAck(ca.dataset.cancelAck, ca.dataset.cancelKind, ca.dataset.cancelSig || null, ca.dataset.cancelFrom || \'\', ca)'), '취소 확인 버튼 전달');
assert.ok(app.includes('actReadyRevert(Number(rv.dataset.readyRevert), rv)'), '되돌리기 버튼 전달');
assert.ok(app.includes('if (btn) btn.disabled = true;') && app.includes('if (btn) btn.disabled = false;'), '버튼 disabled 토글');
console.log('v2107-test passed');
