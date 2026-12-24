/* 품목 이름 접두어((정) (정-인증) (카) (공재-인증) …) 분류 필터 — 순수 모듈 (v2.10.1)

   실제 운영 DB 실측(총 2,776품목):
     (접두어 없음) 1447 · (삼) 336 · (카) 178 · (일반형) 129 · (뒷유리) 94 · (베젤형) 66 ·
     (패드+케이블) 61 · (자석+뒷유리) 59 · (재) 52 · (정) 46 · (일) 42 · (정품급) 33 · (고) 25 ·
     (일체형) 24 · (셀) 24 · (정-인증) 22 · (카-인증) 20 · (공) 18 · (인증-정품) 15 · (카피) 15 ·
     (인증-중고) 15 · (무) 12 · (공재-인증) 9 · (A시리즈) 8 · (JCID) 8 · (파격세일) 6 · (폐업) 4 ·
     (인증) 4 · (정품) 2 · (OEM) 2

   - 품목 이름은 display_name(없으면 product_name)의 맨 앞 "(...)" 로 등급·구분을 표시한다.
   - [입고·라벨] 안의 3곳 필터바(입고 스캔 · 일괄 라벨 · 예비 스티커)가 이 모듈을 함께 쓴다. */

/* "접두어 없음" 선택값 — 실제 접두어 문자열 '(...)' 과 겹치지 않는 sentinel */
export const PREFIX_NONE = '__NONE__';

/* 품목의 이름 접두어를 '(정)' 처럼 괄호째 돌려준다. 없으면 ''.
   - display_name || product_name 의 맨 앞에서만 본다(중간의 괄호는 접두어가 아니다).
   - 괄호 안 앞뒤 공백은 정리한다: '( 정 ) 액정' → '(정)'. 빈 괄호 '( )' 는 접두어 없음. */
export function extractNamePrefix(item) {
  const raw = String((item && (item.display_name || item.product_name)) || '').trimStart();
  const m = raw.match(/^\(([^)]+)\)/);
  if (!m) return '';
  const inner = m[1].trim();
  return inner ? '(' + inner + ')' : '';
}

/* 접두어 필터 일치 판정.
   prefixVal: '' = 전체 통과 · '__NONE__' = 접두어 없는 품목만 · 그 외 = 정확히 같은 접두어만 */
export function matchesNamePrefix(item, prefixVal) {
  const want = String(prefixVal == null ? '' : prefixVal);
  if (!want) return true;
  const got = extractNamePrefix(item);
  if (want === PREFIX_NONE) return got === '';
  return got === want;
}

/* 현재 목록(rows)에 실제로 있는 접두어만 건수와 함께 돌려준다.
   - 건수 내림차순, 동률은 이름순(ko), '접두어 없음'은 맨 마지막.
   - 반환: [{ value, label, count }] — label 은 접두어 표시 문자열('(정)' · '접두어 없음').
   - rows 에 접두어 없는 품목이 없으면 '접두어 없음' 항목은 넣지 않는다. */
export function listPrefixOptions(rows) {
  const counts = new Map();
  let none = 0;
  (rows || []).forEach((r) => {
    const p = extractNamePrefix(r);
    if (!p) none += 1;
    else counts.set(p, (counts.get(p) || 0) + 1);
  });
  const out = Array.from(counts.entries())
    .map(([value, count]) => ({ value, label: value, count }))
    .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label, 'ko'));
  if (none > 0) out.push({ value: PREFIX_NONE, label: '접두어 없음', count: none });
  return out;
}
