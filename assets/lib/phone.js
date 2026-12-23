/* 한국 전화번호 하이픈 포맷 — 순수 함수 (node test/phone-test.mjs 로 검증)
   v2.9.2: 주문서 연락처를 010-8374-0109 형태로 보기 좋게 표시한다.
   - 이미 하이픈·공백이 섞여 있어도 숫자만 뽑아 다시 정규화
   - 표준 형태로 만들 수 없는 값(빈 값·짧은 숫자·해외번호 등)은 원문 그대로 둔다 */

export function formatPhoneKR(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s) return '';
  const d = s.replace(/[^0-9]/g, '');
  if (!d) return s;

  // 서울 02: 9자리 2-3-4, 10자리 2-4-4
  if (d.startsWith('02')) {
    if (d.length === 9) return '02-' + d.slice(2, 5) + '-' + d.slice(5);
    if (d.length === 10) return '02-' + d.slice(2, 6) + '-' + d.slice(6);
    return s;
  }
  // 8자리 대표번호: 1588-1234
  if (d.length === 8) return d.slice(0, 4) + '-' + d.slice(4);
  // 안심번호 050x: 12자리 4-4-4
  if (d.startsWith('050') && d.length === 12) return d.slice(0, 4) + '-' + d.slice(4, 8) + '-' + d.slice(8);
  // 휴대폰 01x: 11자리 3-4-4, 10자리 3-3-4
  if (d.startsWith('01')) {
    if (d.length === 11) return d.slice(0, 3) + '-' + d.slice(3, 7) + '-' + d.slice(7);
    if (d.length === 10) return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
    return s;
  }
  // 기타 지역번호·대표번호(031, 051, 070, 15xx 등): 10자리 3-3-4, 11자리 3-4-4
  if (d.length === 10) return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
  if (d.length === 11) return d.slice(0, 3) + '-' + d.slice(3, 7) + '-' + d.slice(7);
  return s;
}
