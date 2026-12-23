import assert from 'node:assert/strict';
import { TOUR_STEPS, computeTourLayout } from '../assets/lib/tour.js';

// ---- 투어 단계 정의 ----
assert.ok(Array.isArray(TOUR_STEPS) && TOUR_STEPS.length >= 8, 'tour steps');
const ids = TOUR_STEPS.map((s) => s.id);
assert.equal(new Set(ids).size, ids.length, 'step ids unique');
TOUR_STEPS.forEach((s) => {
  assert.ok(s.title && s.text, 'title/text: ' + s.id);
  assert.ok(Array.isArray(s.targets) && s.targets.length >= 1, 'targets: ' + s.id);
  assert.ok(s.view === null || typeof s.view === 'string', 'view: ' + s.id);
});
// 브리프에서 요구한 짚어 주는 지점들
const allTargets = TOUR_STEPS.flatMap((s) => s.targets).join(' ');
['#tabs .tab', '#pickKpi', '#pickScanInput', '#pickList .order-card', '#verifyScanInput', '#btnDispatchConfirm', '#inbIssuePanel', '#btnLabelPreview', '#labelView .label-page.pickable', '#retScanInput', '#btnGuide']
  .forEach((sel) => assert.ok(allTargets.includes(sel), 'target missing: ' + sel));
// 도면 미리보기 단계는 before/after 훅으로 열고 닫는다
const sheet = TOUR_STEPS.find((s) => s.id === 'labels-sheet');
assert.equal(sheet.before, 'labelPreviewOpen');
assert.equal(sheet.after, 'labelPreviewClose');

const opts = { gap: 22, margin: 10 };

// ---- 데스크톱: 화면 위쪽 KPI 바 → 말풍선은 아래, 화면 안 ----
const vpD = { width: 1440, height: 950 };
const kpi = { left: 16, right: 800, top: 70, bottom: 140, width: 784, height: 70 };
const bubbleD = { width: 340, height: 170 };
const l1 = computeTourLayout(kpi, bubbleD, vpD, opts);
assert.equal(l1.placement, 'bottom');
assert.equal(l1.pointerSide, 'top');
assert.equal(l1.top, 140 + 22);
assert.ok(l1.left >= 10 && l1.left + 340 <= 1440 - 10);
assert.ok(l1.pointerOffset >= 26 && l1.pointerOffset <= 340 - 26);

// ---- 화면 아래쪽 대상 → 말풍선은 위 ----
const lowTarget = { left: 400, right: 600, top: 760, bottom: 840, width: 200, height: 80 };
const l2 = computeTourLayout(lowTarget, bubbleD, vpD, opts);
assert.equal(l2.placement, 'top');
assert.equal(l2.pointerSide, 'bottom');
assert.equal(l2.top, 760 - 22 - 170);

// ---- 오른쪽 가장자리 대상: 가운데 정렬하되 화면 밖으로 나가지 않는다 ----
const rightTarget = { left: 1300, right: 1420, top: 100, bottom: 140, width: 120, height: 40 };
const l3 = computeTourLayout(rightTarget, bubbleD, vpD, opts);
assert.equal(l3.placement, 'bottom');
assert.ok(l3.left + 340 <= 1440 - 10, 'right edge clamp');
assert.ok(l3.left >= 10);

// ---- 모바일 390px: 하단 탭바(화면 아래 고정) → 말풍선은 위 ----
const vpM = { width: 390, height: 844 };
const tabbar = { left: 78, right: 156, top: 788, bottom: 844, width: 78, height: 56 };
const bubbleM = { width: 370, height: 200 };
const l4 = computeTourLayout(tabbar, bubbleM, vpM, opts);
assert.equal(l4.placement, 'top');
assert.equal(l4.pointerSide, 'bottom');
assert.ok(l4.left >= 10 && l4.left + 370 <= 390 - 10, 'mobile clamp');
assert.ok(l4.top >= 10 && l4.top + 200 <= 844 - 10, 'mobile vertical fit');

// ---- 모바일에서 위아래 자리가 없는 큰 대상(라벨 도면이 화면을 꽉 채움) → 하단 고정 카드 fallback ----
const bigSheet = { left: 10, right: 380, top: 100, bottom: 844, width: 370, height: 744 };
const l5 = computeTourLayout(bigSheet, bubbleM, vpM, opts);
assert.equal(l5.placement, 'fixed-bottom');
assert.equal(l5.pointerSide, 'hidden');
assert.equal(l5.top, 844 - 200 - 10);
assert.equal(l5.left, 10);

// ---- 데스크톱 큰 도면: 위아래 자리가 없지만 왼쪽에 자리가 있으면 말풍선을 왼쪽에 둔다 ----
const sheetD = { left: 498, right: 1292, top: 56, bottom: 950, width: 794, height: 894 };
const bubbleSheet = { width: 340, height: 210 };
const l6 = computeTourLayout(sheetD, bubbleSheet, vpD, opts);
assert.equal(l6.placement, 'left');
assert.equal(l6.pointerSide, 'right');
assert.equal(l6.left, 498 - 22 - 340);
assert.ok(l6.top >= 10 && l6.top + 210 <= 950 - 10);

// ---- 모든 경우 말풍선은 화면 안에 있다 ----
[[l1, bubbleD, vpD], [l2, bubbleD, vpD], [l3, bubbleD, vpD], [l4, bubbleM, vpM], [l5, bubbleM, vpM], [l6, bubbleSheet, vpD]].forEach(([l, b, v]) => {
  assert.ok(l.left >= 10 && l.top >= 10, 'in viewport min');
  assert.ok(l.left + b.width <= v.width - 10, 'in viewport right');
  assert.ok(l.top + b.height <= v.height - 10, 'in viewport bottom');
});

console.log('tour-test OK');
