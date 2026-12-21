import assert from 'node:assert/strict';
import { hasHangul, decodeTwoBeolsik, scanCandidates, scanKey, norm, detectModel } from '../assets/lib/parse.js';
import { decodeSerialScan } from '../assets/lib/serial.js';

assert.equal(hasHangul('FC000123459'), false);
assert.equal(hasHangul('ㄹㅊ000123459'), true);
assert.equal(decodeTwoBeolsik('ㄹㅊ'), 'fc');
assert.equal(decodeTwoBeolsik('ㅁㄴㅇ'), 'asd');
assert.equal(decodeTwoBeolsik('ABC'), 'ABC'); // 한글 없으면 그대로
// 조합된 음절도 자모로 풀어 원래 키 순서로: '한글' = gksrmf
assert.equal(decodeTwoBeolsik('한글'), 'gksrmf');

const cands = scanCandidates('ㄹㅊ000123459');
assert.equal(cands[0], 'ㄹㅊ000123459');
assert.equal(cands[1], 'fc000123459');
assert.equal(scanCandidates('FC000123459').length, 1);
assert.equal(scanKey(' fc-0001 2345 9 '), 'fc000123459');
assert.equal(norm('아이폰 (A급)'), '아이폰a급');
assert.equal(detectModel('아이폰 15 Pro'), '15PRO');

// 한글 입력 상태로 고유번호를 찍어도 두벌식 변환으로 살린다
const r = decodeSerialScan('ㄹㅊ000000171');
assert.equal(r.valid, true);
assert.equal(r.serial, 'FC000000171');
assert.equal(r.hadHangul, true);
console.log('parse-test OK');
