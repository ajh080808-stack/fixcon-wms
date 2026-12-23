/* 공용 스마트 검색 매칭 (순수 함수)

   [재고] 탭 · 재고 일괄 라벨 발급 · 예비 스티커 발급 화면이 모두 이 함수를 쓴다.

   규칙
   1) 검색어를 공백 기준 토큰으로 쪼개고, 모든 토큰이 대상 텍스트에 포함되면 매칭한다(순서 무관).
      예) "블랙 15 프로" → "아이폰 15 프로 액정 블랙" 매칭
   2) 띄어쓰기 차이 흡수: 토큰이 원문에 그대로 없으면 공백을 제거한 haystack(compact)에서
      공백을 제거한 토큰을 찾는다.
      예) "아이폰15 액정" ↔ "아이폰 15 액정", "15프로" ↔ "15 프로", "15pro" ↔ "15 Pro"
   3) compact haystack 은 필드 경계를 SEARCH_FIELD_SEP 로 끊는다. 그래서 옵션 끝 "15" 와
      다른 필드 앞 "프로…" 가 공백 제거로 이어 붙어 생기는 오탐을 막는다.
   4) 빈 검색어(공백만 포함)는 모든 행을 통과시킨다. 영문 대소문자는 구분하지 않는다. */

export const SEARCH_FIELD_SEP = '\u0001';

/* 검색어 정리: 소문자 · 연속 공백을 한 칸으로 · 앞뒤 공백 제거 */
export function normalizeSearchQuery(q) {
  return String(q == null ? '' : q).toLowerCase().replace(/\s+/g, ' ').trim();
}

/* 검색어 → 토큰 배열. 빈 검색어면 [] */
export function searchTokens(q) {
  const s = normalizeSearchQuery(q);
  return s ? s.split(' ').filter(Boolean) : [];
}

/* 검색 대상 필드 배열 → { text, compact } 색인 */
export function buildSearchIndex(fields) {
  const parts = (Array.isArray(fields) ? fields : [fields])
    .map((v) => String(v == null ? '' : v).toLowerCase())
    .filter((v) => v.trim() !== '');
  return {
    text: parts.join(' '),
    compact: parts.map((p) => p.replace(/\s+/g, '')).join(SEARCH_FIELD_SEP)
  };
}

/* 색인 하나에 대한 매칭 */
export function matchesSearchIndex(index, q) {
  const tokens = searchTokens(q);
  if (!tokens.length) return true;
  const text = (index && index.text) || '';
  const compact = (index && index.compact) || '';
  for (const tok of tokens) {
    if (text.includes(tok)) continue;
    const tc = tok.replace(/\s+/g, '');
    if (tc && compact.includes(tc)) continue;
    return false;
  }
  return true;
}

/* 필드 배열(또는 문자열 하나)을 바로 매칭 */
export function matchesSearch(fields, q) {
  if (!searchTokens(q).length) return true;
  return matchesSearchIndex(buildSearchIndex(Array.isArray(fields) ? fields : [fields]), q);
}

/* 품목(v_fc_item_stock 행) 공용 검색 필드: SKU · 품목명 · 상품명 · 옵션 · 모델 · 분류경로 */
export function stockItemSearchFields(s) {
  if (!s) return [];
  return [s.sku, s.display_name, s.product_name, s.option_name, s.model, s.category_path];
}

/* 품목 행 하나가 검색어에 맞는지 */
export function matchesStockItem(s, q) {
  if (!searchTokens(q).length) return true;
  return matchesSearchIndex(buildSearchIndex(stockItemSearchFields(s)), q);
}
