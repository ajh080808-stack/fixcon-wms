/* 상품 포장(PACKED 대기 = PICKED) 카드 정렬 — 순수 함수 (node test/packsort-test.mjs 로 검증)
   v2.9.9: 1차 피킹을 "먼저 찍은 순(FIFO)"으로 보여 주고, 추가 주문이 합쳐진 묶음만 맨 위로 올린다.
   v2.10.1 (현장 수정 요청 #16 · 윤민주 "밑에서부터 위로"): 방금 찍은 게 위로 오는 내림차순(DESC)으로 뒤집는다.
   v2.10.3 (재혁 님): "추가해서 합쳐져서 맨 위로 올라가던거 하지말고 완전 고정" —
     Tier 0(합쳐진 묶음 맨 위)을 완전히 없앤다. 모든 카드(단건 · 1장짜리 송장 패키지 · 2장 이상 합쳐진 묶음)를
     똑같은 기준 하나로 정렬한다.
   - 카드 기준 시각 `cardAnchorTimeMs(card)` = 카드에 들어 있는 주문들의 피킹 시각
       `pickSortTimeMs(o)` = picked_at → stage_updated_at → ordered_at 중
     **가장 이른(min) 시각**. (그 카드가 포장으로 처음 넘어온 시각)
       · 주문 A(14:00) + 추가 주문 C(14:20)가 한 묶음이 되어도 기준 시각 = min(14:00, 14:20) = 14:00
       · 송장 입력(fc_shipments.updated_at) · linked_at(짝짓기 링크 생성) · 추가 주문 편입 · 2차 검수 초기화
         어느 것도 기준 시각에 들어가지 않으므로 자리가 1픽셀도 바뀌지 않는다.
   - 카드 기준 주문 `cardAnchorOrderId(card)` = 기준 시각이 가장 이른 주문(동률이면 order_id 최소)의 order_id.
   - 정렬 방향: 기준 시각 **내림차순(DESC)** — 방금 피킹한 게 위, 먼저 포장으로 넘어간 게 아래(v2.10.1 "밑에서부터 위로").
     시각이 없는 카드는 맨 뒤, 동률은 기준 order_id DESC.

   v2.10.4 (재혁 님): "발송대기까지 넘긴 물건이 또 추가가 들어와서 ... 대기에 있는게 다시 포장으로 오고
     합쳐지고 송장번호도 동일하게 들어가 있는 상태로 ... 얘는 순서를 맨 위로" —
     DB 013 이 발송 대기(PACKED · READY_NO_TRACKING)에서 자동 복귀시킨 묶음에만
       fc_shipments.reopened_reason = 'AUTO_MERGE' · reopened_at = 복귀 시각
     을 찍는다.
   - **Tier 0 (자동 복귀 건만!)**: `isAutoReopenedCard(card)` 가 true 인 카드만 맨 위.
       순서는 reopened_at DESC (동률 shipment_id DESC).
   - **Tier 1 (나머지 전부 — 단건 · 1장짜리 송장 · 일반 OPEN 합쳐짐 · 수동 [상품 포장으로 되돌리기] 건)**:
       v2.10.3 그대로 `cardAnchorTimeMs(card)` = min(picked_at) DESC → 추가 주문이 합쳐져도 첫 주문 자리 고정.
     · 수동 되돌리기(fc_reopen_packed_shipment)는 reopened_* 를 찍지 않으므로 Tier 1(원래 자리) 그대로다.
     · 재포장(PACKED · READY_NO_TRACKING)을 마치면 DB 가 reopened_* 를 NULL 로 비우므로 자동으로 Tier 1 로 내려간다.
   입력 카드는 renderPack() 이 만드는 { kind, ship, links, orders } 모양 그대로다. */

function toMs(v) {
  if (v == null || v === '') return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

/* v2.10.4: 발송 대기에서 자동 복귀한 묶음인가 — DB 013 이 찍는 두 칸(reopened_reason · reopened_at)을 함께 본다 */
export function isAutoReopenedShip(ship) {
  return Boolean(ship && ship.reopened_reason === 'AUTO_MERGE' && ship.reopened_at);
}

export function isAutoReopenedCard(card) {
  return Boolean(card && card.kind === 'group' && isAutoReopenedShip(card.ship));
}

/* 주문 1장의 피킹 시각: picked_at → stage_updated_at → ordered_at 순 fallback */
export function pickSortTimeMs(ord) {
  if (!ord) return null;
  return toMs(ord.picked_at) ?? toMs(ord.stage_updated_at) ?? toMs(ord.ordered_at);
}

/* 카드의 기준 시각 = 카드에 들어 있는 주문들의 피킹 시각 중 가장 이른(min) 값. 시각이 하나도 없으면 null */
export function cardAnchorTimeMs(card) {
  const orders = (card && card.orders) || [];
  let min = null;
  orders.forEach((o) => {
    const t = pickSortTimeMs(o);
    if (t != null && (min == null || t < min)) min = t;
  });
  return min;
}

function cmpIdsAsc(a, b) {
  const sa = String(a == null ? '' : a);
  const sb = String(b == null ? '' : b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function cmpIdsDesc(a, b) {
  const sa = String(a == null ? '' : a);
  const sb = String(b == null ? '' : b);
  return sa < sb ? 1 : sa > sb ? -1 : 0;
}

/* 숫자(묶음 번호) 내림차순 — 둘 다 유한한 숫자면 수로 비교, 아니면 문자열 비교 */
function cmpNumDesc(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
  return cmpIdsDesc(a, b);
}

/* 카드의 기준 주문 = 기준 시각이 가장 이른 주문(동률이면 order_id 최소). 주문이 없으면 '' */
export function cardAnchorOrderId(card) {
  const orders = ((card && card.orders) || []).filter(Boolean);
  if (!orders.length) return '';
  let bestT = null;
  let bestId = null;
  orders.forEach((o) => {
    const t = pickSortTimeMs(o);
    const id = o.order_id == null ? '' : String(o.order_id);
    if (bestId == null) { bestT = t; bestId = id; return; }
    if (t == null) return; // 시각 없는 주문은 기준 주문이 될 수 없다
    if (bestT == null || t < bestT || (t === bestT && cmpIdsAsc(id, bestId) < 0)) {
      bestT = t; bestId = id;
    }
  });
  return bestId == null ? '' : bestId;
}

/* 정렬 비교자: 음수 = a 먼저, 양수 = b 먼저 */
export function comparePackCards(a, b) {
  const ra = isAutoReopenedCard(a);
  const rb = isAutoReopenedCard(b);
  if (ra !== rb) return ra ? -1 : 1;  // v2.10.4 Tier 0: 자동 복귀 건만 맨 위
  if (ra && rb) {
    const ta = toMs(a.ship && a.ship.reopened_at);
    const tb = toMs(b.ship && b.ship.reopened_at);
    if (ta !== tb) {
      if (ta == null) return 1;
      if (tb == null) return -1;
      return tb - ta;                 // 최근 복귀가 위 (reopened_at DESC)
    }
    return cmpNumDesc(a.ship && a.ship.shipment_id, b.ship && b.ship.shipment_id);  // 동률: shipment_id DESC
  }
  const ta = cardAnchorTimeMs(a);
  const tb = cardAnchorTimeMs(b);
  if (ta !== tb) {
    if (ta == null) return 1;   // 기준 시각 없는 카드는 맨 뒤
    if (tb == null) return -1;
    return tb - ta;             // 최신이 위 (DESC — 먼저 넘어온 주문이 아래)
  }
  return cmpIdsDesc(cardAnchorOrderId(a), cardAnchorOrderId(b));
}

/* 카드 배열을 정렬한 새 배열을 돌려준다(원본 불변) */
export function sortPackCards(cards) {
  return (Array.isArray(cards) ? cards.slice() : []).sort(comparePackCards);
}
