/* 상품 포장(PACKED 대기 = PICKED) 카드 정렬 — 순수 함수 (node test/packsort-test.mjs 로 검증)
   v2.9.9: 1차 피킹을 "먼저 찍은 순(FIFO)"으로 보여 주고, 추가 주문이 합쳐진 묶음만 맨 위로 올린다.
   v2.10.1 (현장 수정 요청 #16 · 윤민주 "밑에서부터 위로"): 일반 주문을 방금 찍은 순(LIFO)으로 뒤집는다.
     피킹하면 새 주문서가 맨 위에 쌓이고, 먼저 찍은 주문은 아래로 내려간다(밑에서부터 위로 쌓이는 순서).
   - Tier 0 (합쳐진 묶음): kind === 'group' && orders.length >= 2
       · 가장 최근에 합쳐진 시각 내림차순(DESC) — 변경 없음
       · 합쳐진 시각 = max(links.linked_at, orders.picked_at || stage_updated_at || ordered_at)
       · fc_shipments.updated_at 은 송장 입력 등에서도 바뀌므로 넣지 않는다(합쳐질 때만 위로)
       · 동률: shipment_id DESC
   - Tier 1 (일반): 단건(kind === 'single') + 1장짜리 송장 패키지(kind === 'group' && orders.length === 1)
       · 방금 찍은 시각(picked_at || stage_updated_at || ordered_at) 내림차순(DESC, LIFO)
       · 동률: order_id DESC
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

/* 합쳐진 묶음의 "최근 합쳐진 시각": 링크의 linked_at + 묶인 주문들의 피킹 시각 중 가장 늦은 값 */
export function groupMergeTimeMs(card) {
  const links = (card && card.links) || [];
  const orders = (card && card.orders) || [];
  let max = null;
  links.forEach((l) => {
    const t = toMs(l && l.linked_at);
    if (t != null && (max == null || t > max)) max = t;
  });
  orders.forEach((o) => {
    const t = pickSortTimeMs(o);
    if (t != null && (max == null || t > max)) max = t;
  });
  return max;
}

/* 0 = 합쳐진 묶음(맨 위), 1 = 일반(단건 · 1장짜리 송장 패키지) */
export function packCardTier(card) {
  const n = card && Array.isArray(card.orders) ? card.orders.length : 0;
  return card && card.kind === 'group' && n >= 2 ? 0 : 1;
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

function numId(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/* 정렬 비교자: 음수 = a 먼저, 양수 = b 먼저 */
export function comparePackCards(a, b) {
  const ta = packCardTier(a);
  const tb = packCardTier(b);
  if (ta !== tb) return ta - tb;

  if (ta === 0) {
    // Tier 0: 최근 합쳐진 시각 DESC (시각 없음은 뒤로)
    const ma = groupMergeTimeMs(a);
    const mb = groupMergeTimeMs(b);
    if (ma !== mb) {
      if (ma == null) return 1;
      if (mb == null) return -1;
      return mb - ma;
    }
    return numId(b && b.ship && b.ship.shipment_id) - numId(a && a.ship && a.ship.shipment_id);
  }

  // Tier 1 (v2.10.1): 방금 찍은 시각 DESC (LIFO — 방금 찍은 게 위, 시각 없음은 뒤로) → order_id DESC
  const oa = a && a.orders && a.orders[0];
  const ob = b && b.orders && b.orders[0];
  const pa = pickSortTimeMs(oa);
  const pb = pickSortTimeMs(ob);
  if (pa !== pb) {
    if (pa == null) return 1;
    if (pb == null) return -1;
    return pb - pa;
  }
  return cmpIdsDesc(oa && oa.order_id, ob && ob.order_id);
}

/* 카드 배열을 정렬한 새 배열을 돌려준다(원본 불변) */
export function sortPackCards(cards) {
  return (Array.isArray(cards) ? cards.slice() : []).sort(comparePackCards);
}
