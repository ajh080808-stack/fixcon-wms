/* 배송방법(carrier_kind) 참고 배지 도우미 — 순수 함수 (node test/carrier-test.mjs 로 검증)
   v2.8: 배송방법은 참고 배지로만 표시한다. 자동 짝짓기·버튼 노출·출고 경로의 조건으로 쓰지 않는다.
   - 어떤 배송방법이든 [무송장 출고 완료]를 사람이 직접 선택할 수 있다(manualShipInfo).
   - 자동 짝짓기 기준은 정규화 수령인 이름만(서버 fc_recipient_pair_key). */

export const CARRIER_KO = {
  ROGEN: '로젠택배', SAME_DAY_ADD: '당일 추가', QUICK: '퀵배송', VISIT: '방문 수령',
  FIXCON: '픽스콘 자체배송', OTHER: '기타'
};

export function carrierKind(kind) {
  const k = String(kind || '').trim().toUpperCase();
  return k || 'OTHER';
}

export function carrierLabel(kind, name) {
  const k = carrierKind(kind);
  if (k !== 'OTHER' && CARRIER_KO[k]) return CARRIER_KO[k];
  return String(name || '').trim() || CARRIER_KO[k] || '기타';
}

/* 배지 클래스 — 배송방법마다 색을 달리해 누가 봐도 눈에 띄게 (CSS: .badge.carrier-badge.ck-<kind>) */
export function carrierBadgeClass(kind) {
  return 'carrier-badge ck-' + carrierKind(kind).toLowerCase();
}

/* 무송장 출고 완료 확인 문구 — 배송방법과 무관하게 주문/묶음 단위로 사람이 직접 선택 */
export function manualShipInfo(orders) {
  const list = Array.isArray(orders) ? orders : (orders ? [orders] : []);
  const count = list.length;
  return {
    group: count > 1,
    count,
    text: count > 1
      ? ('이 묶음의 주문서 ' + count + '장을 한 번에 무송장 출고 완료합니다. 묶음은 풀리지 않고 [완료·발송내역]에 묶음 카드로 남습니다.')
      : '이 주문서를 무송장 출고 완료합니다. 송장 입력·2차 검수 없이 출고 확정됩니다.'
  };
}

/* v2.9: 발송 대기에서 무송장 묶음의 '실제 출고 방식' — 사람이 고르는 값(handoff_method)
   주문서의 carrier_kind 는 참고값으로만 기본 선택을 제안하고, 언제든 바꿀 수 있다. */
export const HANDOFF_METHODS = [
  { value: 'VISIT', label: '방문 수령' },
  { value: 'QUICK', label: '퀵배송' },
  { value: 'FIXCON', label: '픽스콘 자체배송' },
  { value: 'OTHER', label: '기타' }
];

export function handoffLabel(method) {
  const m = String(method || '').trim().toUpperCase();
  const hit = HANDOFF_METHODS.find((x) => x.value === m);
  return hit ? hit.label : (m ? m : '');
}

/* 주문서 배송방법(carrier_kind) 참고값으로 출고 방식 기본값을 고른다 — 로젠·당일추가 등은 '기타'
   (사람이 드롭다운에서 언제든 바꿀 수 있다) */
export function defaultHandoffMethod(kind) {
  const k = carrierKind(kind);
  if (k === 'VISIT' || k === 'QUICK' || k === 'FIXCON') return k;
  return 'OTHER';
}

export function handoffBadgeClass(method) {
  return 'handoff-badge hm-' + String(method || 'OTHER').trim().toLowerCase();
}
