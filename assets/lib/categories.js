/* 픽스콘 카테고리 트리 (fc_categories) — 대분류 → 중분류 → 소분류 → 세분류 연동 필터

   실제 DB 컬럼: category_no, name, parent_no, depth(1~4), path(' > ' 로 이은 전체 이름), sort_order.
   - buildCategoryIndex: 트리 색인(부모→자식 목록 정렬, 루트 목록).
   - childrenOf / descendantNos: 연동 드롭다운·하위 분류 전체 판정.
   - itemMatchesCategory: 품목(v_fc_item_stock 행)이 고른 분류(및 하위 분류)에 속하는지.
   - categoryNames: 엑셀 열(대분류·중분류·소분류·세분류)용 이름 4칸. */

export const CATEGORY_LEVEL_KO = ['대분류', '중분류', '소분류', '세분류'];

function nameCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'ko');
}

function sortSiblings(list) {
  return list.slice().sort((a, b) => (Number(a.sort_order) - Number(b.sort_order)) || nameCompare(a.name, b.name));
}

export function buildCategoryIndex(categories) {
  const byNo = new Map();
  const children = new Map();
  (categories || []).forEach((c) => {
    if (!c || c.category_no == null || c.category_no === '') return;
    byNo.set(String(c.category_no), c);
  });
  byNo.forEach((c) => {
    const p = c.parent_no == null ? '' : String(c.parent_no);
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(c);
  });
  children.forEach((list, key) => children.set(key, sortSiblings(list)));
  return { byNo, children, roots: children.get('') || [] };
}

export function childrenOf(index, parentNo) {
  if (!index || !index.children) return [];
  return index.children.get(parentNo == null ? '' : String(parentNo)) || [];
}

/* 선택한 분류와 그 하위 분류 전체의 category_no 집합 */
export function descendantNos(index, categoryNo) {
  const out = new Set();
  if (!index || !index.byNo || categoryNo == null || categoryNo === '') return out;
  const start = index.byNo.get(String(categoryNo));
  if (!start) return out;
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    const key = String(cur.category_no);
    if (out.has(key)) continue;
    out.add(key);
    (index.children.get(key) || []).forEach((ch) => stack.push(ch));
  }
  return out;
}

/* category_no 의 조상 체인을 [대분류, 중분류, 소분류, 세분류] 이름 4칸으로.
   category_no 가 없으면 category_path 문자열('A > B > C')을 대신 나눠 쓴다. */
export function categoryNames(index, categoryNo, fallbackPath) {
  const out = ['', '', '', ''];
  const chain = [];
  const seen = new Set();
  let cur = (index && index.byNo && categoryNo != null && categoryNo !== '') ? index.byNo.get(String(categoryNo)) : null;
  while (cur && !seen.has(String(cur.category_no)) && chain.length < 8) {
    seen.add(String(cur.category_no));
    chain.unshift(cur);
    cur = (cur.parent_no != null && cur.parent_no !== '' && index.byNo.get(String(cur.parent_no))) || null;
  }
  if (chain.length) {
    chain.forEach((c, i) => { if (i < out.length) out[i] = String(c.name || '').trim(); });
    return out;
  }
  if (fallbackPath) {
    String(fallbackPath).split('>').map((s) => s.trim()).filter(Boolean).forEach((n, i) => {
      if (i < out.length) out[i] = n;
    });
  }
  return out;
}

/* 고른 분류(selectedNo)와 그 하위 분류에 속하는 품목인지. selectedNo 가 비면 모두 통과. */
export function itemMatchesCategory(row, selectedNo, index) {
  if (selectedNo == null || selectedNo === '') return true;
  const wanted = descendantNos(index, selectedNo);
  if (!wanted.size) return true; // 트리에 없는 분류값이면 필터하지 않는다
  if (row && row.category_no != null && wanted.has(String(row.category_no))) return true;
  const sel = index && index.byNo ? index.byNo.get(String(selectedNo)) : null;
  if (sel && sel.path && row && row.category_path) {
    const p = String(row.category_path);
    const sp = String(sel.path);
    return p === sp || p.startsWith(sp + ' > ');
  }
  return false;
}

/* 대분류/중분류/소분류/세분류 4단계 중 가장 깊게 고른 값 */
export function deepestSelected(sel) {
  const s = sel || {};
  return String(s.cat4 || s.cat3 || s.cat2 || s.cat1 || '');
}

/* 연동 드롭다운 옵션 만들기.
   sel: { cat1, cat2, cat3, cat4 }
   반환: [{ value, label, disabled }] × 4단계.
   - 1단계: 대분류 전체 + 루트
   - 2단계: 1단계를 골랐을 때만 그 자식들
   - 3단계: 2단계를 골랐을 때만 그 자식들
   - 4단계: 3단계를 골랐고 자식이 있을 때만 그 자식들 */
export function cascadeOptions(index, sel) {
  const s = sel || {};
  const all = CATEGORY_LEVEL_KO.map((k) => k + ' 전체');
  const lvl = (list, placeholder, enabled) => {
    const opts = [{ value: '', label: placeholder, disabled: false }];
    if (!enabled) return { options: opts, disabled: true };
    list.forEach((c) => opts.push({ value: String(c.category_no), label: String(c.name || c.category_no), disabled: false }));
    return { options: opts, disabled: false };
  };
  const list1 = childrenOf(index, '');
  const list2 = s.cat1 ? childrenOf(index, s.cat1) : [];
  const list3 = s.cat2 ? childrenOf(index, s.cat2) : [];
  const list4 = s.cat3 ? childrenOf(index, s.cat3) : [];
  return [
    lvl(list1, all[0], true),
    lvl(list2, all[1], !!s.cat1),
    lvl(list3, all[2], !!s.cat2),
    lvl(list4, all[3], !!s.cat3 && list4.length > 0)
  ];
}
