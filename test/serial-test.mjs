import assert from 'node:assert/strict';
import { luhnCheck, makeSerial, isValidSerial, normSerial, decodeSerialScan, SERIAL_RE } from '../assets/lib/serial.js';
import { decodeTwoBeolsik, hasHangul, scanCandidates } from '../assets/lib/parse.js';

// DB(fc_luhn_check)와 같은 Luhn 규칙 — 2026-12-21 DB 스모크 테스트에서 확인한 값과 같다.
assert.equal(luhnCheck('00012345'), '9');
assert.equal(makeSerial('00012345'), 'FC000123459');
assert.equal(makeSerial('1'), 'FC00000001' + luhnCheck('00000001'));
assert.match(makeSerial(123), SERIAL_RE);
assert.equal(isValidSerial('FC000123459'), true);
assert.equal(isValidSerial('FC000123450'), false); // 체크 자리 틀림
assert.equal(isValidSerial('FC00012345'), false); // 길이 부족
assert.equal(isValidSerial('FC00012345X'), false);
assert.equal(isValidSerial('ab000123459'), false);
assert.equal(normSerial(' fc0001-2345 9 '), 'FC000123459');

// DB 가 실제로 발급한 번호(스모크 테스트 출력에서 확인): FC000000171
assert.equal(isValidSerial('FC000000171'), true);

// 모든 일련번호 1..500 에 대해 체크섬이 스스로를 통과하고, 체크 자리를 바꾸면 거부된다
for (let i = 1; i <= 500; i++) {
  const s = makeSerial(i);
  assert.equal(s.length, 11);
  assert.equal(isValidSerial(s), true, s);
  const bad = s.slice(0, 10) + String((Number(s[10]) + 1) % 10);
  assert.equal(isValidSerial(bad), false, bad);
}

// 한글 IME 로 들어온 스캔: 'FC000123459' → 두벌식 자모 'ㄹㅊ000123459'
const kr = 'ㄹㅊ000123459';
assert.equal(hasHangul(kr), true);
assert.equal(decodeTwoBeolsik(kr), 'fc000123459'); // 두벌식 자모 → 영문 키(소문자), 고유번호는 대문자로 정규화
const dec = decodeSerialScan(kr);
assert.equal(dec.valid, true);
assert.equal(dec.serial, 'FC000123459');
assert.equal(dec.decoded, true);

const dec2 = decodeSerialScan('FC000123459');
assert.equal(dec2.valid, true);
assert.equal(dec2.serial, 'FC000123459');
const dec3 = decodeSerialScan('FC000123450');
assert.equal(dec3.valid, false);
assert.ok(scanCandidates('FC000123459').length === 1);
console.log('serial-test OK');
