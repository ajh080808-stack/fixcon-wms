import assert from 'node:assert/strict';
import { isCancelPending, cancelTabOf, cancelKindTitle, cancelKindBadge, cancelBadgeCounts, isPackedCancel } from '../assets/lib/cancel.js';

// 취소 확인 대기 판정
assert.equal(isCancelPending({ cancel_kind: 'FULL', cancel_ack_at: null }), true);
assert.equal(isCancelPending({ cancel_kind: 'PARTIAL', cancel_ack_at: '2026-12-22T04:00:00Z' }), false);
assert.equal(isCancelPending({ cancel_kind: null, cancel_ack_at: null }), false);
assert.equal(isCancelPending(null), false);

// v2.9 4탭: 취소가 감지된 단계로 배너 탭 결정 — PICKED → 상품 포장(pack), PACKED/READY_NO_TRACKING → 발송 대기(ready)
assert.equal(cancelTabOf({ cancel_from_stage: 'NEW' }), 'pick');
assert.equal(cancelTabOf({ cancel_from_stage: 'PICKING' }), 'pick');
assert.equal(cancelTabOf({ cancel_from_stage: null }), 'pick');
assert.equal(cancelTabOf({ cancel_from_stage: 'PICKED' }), 'pack');
assert.equal(cancelTabOf({ cancel_from_stage: 'PACKED' }), 'ready');
assert.equal(cancelTabOf({ cancel_from_stage: 'READY_NO_TRACKING' }), 'ready');
assert.equal(cancelTabOf({ cancel_from_stage: 'SHIPPED' }), 'done');
assert.equal(cancelTabOf({ cancel_from_stage: 'CLOSED' }), 'done');
assert.equal(isPackedCancel({ cancel_from_stage: 'PACKED' }), true);
assert.equal(isPackedCancel({ cancel_from_stage: 'READY_NO_TRACKING' }), true);
assert.equal(isPackedCancel({ cancel_from_stage: 'PICKED' }), false);

// 전체/부분 문구
assert.equal(cancelKindTitle('FULL'), '전체 취소됨 — 출고 중단');
assert.equal(cancelKindTitle('PARTIAL'), '부분 취소 발생 — 수량/물건 확인 필요');
assert.equal(cancelKindBadge('FULL'), '전체 취소 · 확인 필요');
assert.equal(cancelKindBadge('PARTIAL'), '부분 취소 · 확인 필요');

// 탭별 건수
const counts = cancelBadgeCounts([
  { cancel_from_stage: 'NEW' },
  { cancel_from_stage: 'PICKING' },
  { cancel_from_stage: 'PICKED' },
  { cancel_from_stage: 'PACKED' },
  { cancel_from_stage: 'READY_NO_TRACKING' },
  { cancel_from_stage: 'SHIPPED' },
]);
assert.deepEqual(counts, { pick: 2, pack: 1, ready: 2, done: 1 });
assert.deepEqual(cancelBadgeCounts([]), { pick: 0, pack: 0, ready: 0, done: 0 });

console.log('cancel-test OK');
