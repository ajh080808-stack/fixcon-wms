/* 고유번호(시리얼) 형식과 체크섬 — DB 함수 fc_luhn_check / fc_serial_valid 와 같은 규칙.

   형식: 'FC' + 8자리 일련(00000001~) + Luhn mod 10 체크 1자리 = 11자  예: FC000123459
   체크 계산: 앞 8자리 숫자열을 오른쪽 끝부터 훑으며 한 칸 걸러 2배(9 초과면 9를 뺀다) 후 합계,
             (10 - 합계 % 10) % 10 이 체크 자리.
   스캔 입력은 한글 IME 로 들어올 수 있어 parse.js 의 scanCandidates(두벌식 변환)를 먼저 거친다. */

import { scanCandidates, hasHangul } from './parse.js';

export const SERIAL_RE = /^FC[0-9]{9}$/;

export function normSerial(value) {
  return String(value == null ? '' : value).replace(/[\s\-]+/g, '').toUpperCase();
}

export function luhnCheck(payload8) {
  const s = String(payload8 == null ? '' : payload8).replace(/\D/g, '');
  if (!s) return '';
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = s.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return '';
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return String((10 - (sum % 10)) % 10);
}

/* 8자리 일련 문자열('00012345') → 11자 고유번호. DB 가 발급할 때와 같은 번호를 만든다(테스트·표시용). */
export function makeSerial(seq8) {
  const payload = String(seq8 == null ? '' : seq8).replace(/\D/g, '').padStart(8, '0').slice(-8);
  return 'FC' + payload + luhnCheck(payload);
}

export function isValidSerial(serial) {
  const s = normSerial(serial);
  if (!SERIAL_RE.test(s)) return false;
  return s[10] === luhnCheck(s.slice(2, 10));
}

/* 스캔 원문 → 고유번호 후보. 한글 IME 로 들어온 경우 두벌식 변환 후보를 함께 본다.
   반환: { serial: 정리된 첫 후보, valid, candidates: [{code, serial, valid, decoded}] } */
export function decodeSerialScan(raw) {
  const list = scanCandidates(raw);
  const candidates = list.map((code, idx) => {
    const serial = normSerial(code);
    return { code, serial, valid: isValidSerial(serial), decoded: idx > 0 };
  });
  const hit = candidates.find((c) => c.valid) || candidates[0] || { serial: '', valid: false };
  return {
    serial: hit.serial,
    valid: !!hit.valid,
    decoded: !!hit.decoded,
    hadHangul: hasHangul(String(raw == null ? '' : raw)),
    candidates
  };
}

export function formatSerialDisplay(serial) {
  const s = normSerial(serial);
  return SERIAL_RE.test(s) ? s.slice(0, 2) + ' ' + s.slice(2, 6) + ' ' + s.slice(6, 10) + ' ' + s.slice(10) : s;
}
