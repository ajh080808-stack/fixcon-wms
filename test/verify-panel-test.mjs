import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v2.9.7: 상품 포장 2차 최종 검수 패널 시인성 개선 정적 검증
//  · 완료(all_verified)는 초록 테마 + 큰 ✅ 검수 완료! (N/N) + [발송 대기] 탭으로 이동됨 배지 + 완료 시각
//  · 진행 중은 큰 카운터(N / M 완료 · 남은 K장) + 굵은 진행 바 + 카드별 ✅ 확인됨 / 대기 배지
//  · 1.2초 자동 닫힘 제거 — 다음 송장을 찍거나 [닫기]를 누를 때까지 유지
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'assets/styles.css'), 'utf8');

const m = app.match(/function renderVerifyPanel\(\)\s*\{[\s\S]*?\n\}/);
assert.ok(m, 'renderVerifyPanel() function missing');
const body = m[0];

// 상태별 테마 클래스
assert.ok(body.includes("'verify-panel ' + (all ? 'is-complete' : 'is-progress')"), 'panel state class toggles is-complete / is-progress');
assert.ok(body.includes('✅ 검수 완료!'), 'big complete headline ✅ 검수 완료!');
assert.ok(body.includes("(' + esc(verified) + '/' + esc(total) + ')"), 'complete count (N/N)');
assert.ok(body.includes('[발송 대기] 탭으로 이동됨'), 'move badge');
assert.ok(body.includes('검수 완료 시각'), 'verified timestamp');
assert.ok(body.includes('완료 · 남은 '), 'big progress counter N / M 완료 · 남은 K장');
assert.ok(body.includes('vp-progress-fill'), 'thick progress bar fill');
assert.ok(body.includes('role="progressbar"'), 'progressbar role');
assert.ok(body.includes('✅ 확인됨'), 'verified card badge');
assert.ok(body.includes('대기 · 이 주문서를 찍으세요'), 'pending card badge');
assert.ok(body.includes("cols-1") && body.includes("cols-2") && body.includes("cols-many"), 'responsive full-width card grid classes');
assert.ok(body.includes('vp-error'), 'inline error strip for wrong scan');
assert.ok(body.includes('id="verifyCloseBtn"'), 'close button kept');

// 1.2초 자동 닫힘 제거 — 다음 송장 스캔(startVerify) 또는 [닫기](closeVerify) 로만 닫힌다
assert.ok(!/setTimeout\([^;]*closeVerify/.test(app), 'auto-close timer on verify panel removed');
assert.ok(app.includes('function closeVerify()'), 'closeVerify helper kept');
assert.ok(app.includes("const b = $('#verifyCloseBtn', panel);\n  if (b) b.addEventListener('click', closeVerify);"), 'close button binding kept');

// 오스캔 오류는 패널에도 표시되고 다음 스캔 성공 시 초기화
assert.ok(app.includes('state.pack.verify.lastError = { text:'), 'wrong scan records inline error');
assert.ok(/state\.pack\.verify = \{ tracking: v\.tracking, data: fresh \};/.test(app), 'successful scan resets verify state (clears lastError)');

// CSS
assert.ok(css.includes('.verify-panel.is-complete { background: linear-gradient('), 'complete panel green gradient');
assert.ok(css.includes('.verify-panel.is-progress { background: linear-gradient('), 'progress panel dark blue gradient');
assert.ok(css.includes('.vp-order.pending { border: 4px solid #fbbf24'), 'pending card thick amber border');
assert.ok(css.includes('.vp-order .vp-badge.ok { background: #16a34a'), 'ok badge green');
assert.ok(css.includes('.vp-order .vp-badge.wait { background: #d97706'), 'wait badge amber');
assert.ok(css.includes('.verify-panel.is-complete .vp-big { font-size: 42px'), 'big complete typography');
assert.ok(css.includes('.verify-panel .vp-progress-fill'), 'progress bar css');
assert.ok(!css.includes('repeat(auto-fill, minmax(260px, 1fr))'), 'old auto-fill narrow grid removed');
assert.ok(css.includes('.vp-orders.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }'), '2-up grid fills width');
assert.ok(css.includes('.vp-orders.cols-many { grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }'), 'many-up grid fills width');

console.log('verify-panel-test OK');
