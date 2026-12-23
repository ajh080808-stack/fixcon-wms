import assert from 'node:assert/strict';
import { CARRIER_KO, carrierKind, carrierLabel, carrierBadgeClass, manualShipInfo,
  HANDOFF_METHODS, handoffLabel, defaultHandoffMethod, handoffBadgeClass } from '../assets/lib/carrier.js';

// 배송방법 5종 + 기타 라벨
assert.equal(carrierLabel('ROGEN'), '로젠택배');
assert.equal(carrierLabel('SAME_DAY_ADD'), '당일 추가');
assert.equal(carrierLabel('QUICK'), '퀵배송');
assert.equal(carrierLabel('VISIT'), '방문 수령');
assert.equal(carrierLabel('FIXCON'), '픽스콘 자체배송');
assert.equal(carrierLabel('OTHER'), '기타');
// 소문자·공백·알 수 없는 코드는 정규화/원래 이름으로 폴백
assert.equal(carrierKind(' quick '), 'QUICK');
assert.equal(carrierLabel('', '직접배송'), '직접배송');
assert.equal(carrierLabel('pickup', '픽업'), '픽업');
assert.equal(carrierLabel(null, ''), '기타');

// 배지 클래스는 배송방법마다 다르고 모두 carrier-badge (참고 배지 전용)
const kinds = ['ROGEN', 'SAME_DAY_ADD', 'QUICK', 'VISIT', 'FIXCON'];
const classes = kinds.map((k) => carrierBadgeClass(k));
classes.forEach((c) => assert.match(c, /^carrier-badge ck-[a-z_]+$/));
assert.equal(new Set(classes).size, kinds.length);
assert.equal(carrierBadgeClass(null), 'carrier-badge ck-other');
assert.deepEqual(Object.keys(CARRIER_KO).sort(), ['FIXCON', 'OTHER', 'QUICK', 'ROGEN', 'SAME_DAY_ADD', 'VISIT']);

// 무송장 출고 완료 안내 — 배송방법과 무관하게 주문 1장/묶음 N장으로만 갈린다
const one = manualShipInfo([{ order_id: 'A', carrier_kind: 'ROGEN' }]);
assert.equal(one.group, false);
assert.equal(one.count, 1);
assert.match(one.text, /주문서를 무송장 출고 완료/);
const two = manualShipInfo([
  { order_id: 'A', carrier_kind: 'ROGEN' },
  { order_id: 'B', carrier_kind: 'QUICK' },
  { order_id: 'C', carrier_kind: 'FIXCON' },
]);
assert.equal(two.group, true);
assert.equal(two.count, 3);
assert.match(two.text, /3장을 한 번에 무송장 출고 완료/);
assert.deepEqual(manualShipInfo([]), { group: false, count: 0, text: '이 주문서를 무송장 출고 완료합니다. 송장 입력·2차 검수 없이 출고 확정됩니다.' });

// v2.9: 발송 대기의 실제 출고 방식 선택 — 방문 수령 / 퀵배송 / 픽스콘 자체배송 / 기타
assert.deepEqual(HANDOFF_METHODS.map((m) => m.value), ['VISIT', 'QUICK', 'FIXCON', 'OTHER']);
assert.deepEqual(HANDOFF_METHODS.map((m) => m.label), ['방문 수령', '퀵배송', '픽스콘 자체배송', '기타']);
assert.equal(handoffLabel('VISIT'), '방문 수령');
assert.equal(handoffLabel('quick'), '퀵배송');
assert.equal(handoffLabel('FIXCON'), '픽스콘 자체배송');
assert.equal(handoffLabel('OTHER'), '기타');
assert.equal(handoffLabel(''), '');
// 주문서 carrier_kind 는 참고 기본값 — VISIT/QUICK/FIXCON 만 그대로, 로젠·당일추가는 기타
assert.equal(defaultHandoffMethod('VISIT'), 'VISIT');
assert.equal(defaultHandoffMethod('QUICK'), 'QUICK');
assert.equal(defaultHandoffMethod('FIXCON'), 'FIXCON');
assert.equal(defaultHandoffMethod('ROGEN'), 'OTHER');
assert.equal(defaultHandoffMethod('SAME_DAY_ADD'), 'OTHER');
assert.equal(defaultHandoffMethod(null), 'OTHER');
assert.match(handoffBadgeClass('VISIT'), /^handoff-badge hm-visit$/);
assert.match(handoffBadgeClass(null), /^handoff-badge hm-other$/);

console.log('carrier-test OK');
