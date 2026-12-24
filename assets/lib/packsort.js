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
   입력 카드는 renderPack() 이 만드는 { kind, ship, links, orders } 모양 그대로다. */

function toMs(v) {
  if (v == null || v === '') return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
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
