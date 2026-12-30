// v2.11.6 정적 검증 — 신상품·재고 동기화 수동 전용(버튼 클릭 시에만) + 마지막 확인 시각 정리
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/app.js');
const html = read('../index.html');
const cfg = read('../assets/config.js');

// ① 버전 · 캐시버스팅
assert.ok(cfg.includes("version: '2.11.6'"), 'config version 2.11.6');
assert.ok(html.includes('assets/app.js?v=20261231a') && html.includes('assets/styles.css?v=20261231a')
  && html.includes('assets/themes.css?v=20261231a'), 'cache busting 20261231a');

// ② '10분마다 자동 확인' 문구 완전 제거 — 수동(버튼 클릭) 전용
assert.ok(!app.includes('10분마다'), 'app.js 에 10분마다 자동 확인 문구 없음');
assert.ok(!html.includes('10분마다'), 'index.html 에 10분마다 자동 확인 문구 없음');
assert.ok(app.includes('수동 확인 (버튼 클릭 시 갱신)'), '모달 문구: 수동 확인 (버튼 클릭 시 갱신)');
assert.ok(html.includes('자동으로 돌지 않고 이 버튼을 누를 때만 확인합니다.'), '버튼 툴팁: 버튼 누를 때만');
assert.ok(app.includes('버튼을 누를 때만 카페24를 확인합니다'), '요약 카드 툴팁');

// ③ 마지막 확인 시각 = 서버 메모리 상태(GET /wms/catalog/status · DB 조회 없음)
assert.ok(app.includes("catalogStatus: null,"), 'state.catalogStatus');
assert.ok(app.includes("async function loadCatalogStatus()") && app.includes("api('/wms/catalog/status', { method: 'GET' })"), '상태 조회 함수');
assert.ok(app.includes('loadCatalogStatus().then('), '재고 탭 열 때 1회 상태 조회');
assert.ok(app.includes("const lastCheck = (state.catalogStatus && state.catalogStatus.last_run) || sum.syncedAt;"), '마지막 확인 = last_run 우선, 없으면 최신 synced_at');
assert.ok(app.includes("<span>마지막 확인</span>"), '요약 카드 라벨: 마지막 확인');
assert.ok(app.includes('재고 값이 바뀐 마지막 시각'), '툴팁에 변경 시각과 확인 시각 구분');
assert.ok(app.includes("if (res && res.ok && res.ran_at)") && app.includes("last_run: res.ran_at"), '수동 실행 직후 last_run 반영');

// ④ 수동 실행 경로 그대로 — POST /wms/catalog/sync · 버튼 · 토스트 유지, 값이 바뀐 품목만 갱신 안내
assert.ok(app.includes("api('/wms/catalog/sync', { method: 'POST' })"), 'POST /wms/catalog/sync 호출 유지');
assert.ok(html.includes('id="btnCatalogSync"') && html.includes('>신상품·재고 가져오기</button>'), '버튼 라벨 유지');
assert.ok(app.includes("toast('모두 최신이에요! (전체 ' + checked + '개 확인)', 'ok', 3400);"), '변동 없음 토스트 유지');
assert.ok(app.includes('renderStock();  // v2.11.6: 값은 그대로라도'), '변동 없어도 마지막 확인 시각 재렌더');

console.log('v2116-test passed');
