import assert from 'node:assert/strict';
import { formatPhoneKR } from '../assets/lib/phone.js';

// v2.9.2 주문서 연락처 하이픈 포맷
assert.equal(formatPhoneKR('01083740109'), '010-8374-0109');
assert.equal(formatPhoneKR('010-8374-0109'), '010-8374-0109');
assert.equal(formatPhoneKR(' 010 8374 0109 '), '010-8374-0109');
assert.equal(formatPhoneKR('0108374010'), '010-837-4010');

// 서울 02: 2-4-4 / 2-3-4
assert.equal(formatPhoneKR('0212345678'), '02-1234-5678');
assert.equal(formatPhoneKR('021234567'), '02-123-4567');

// 기타 지역번호: 3-3-4 / 3-4-4
assert.equal(formatPhoneKR('0311234567'), '031-123-4567');
assert.equal(formatPhoneKR('03112345678'), '031-1234-5678');
assert.equal(formatPhoneKR('051-123-4567'), '051-123-4567');

// 대표번호 8자리 · 안심번호 050x 12자리(4-4-4)
assert.equal(formatPhoneKR('15881234'), '1588-1234');
assert.equal(formatPhoneKR('1600-0000'), '1600-0000');
assert.equal(formatPhoneKR('050712345678'), '0507-1234-5678');
assert.equal(formatPhoneKR('0507-1234-5678'), '0507-1234-5678');

// 빈 값·비표준·해외번호는 원문 유지
assert.equal(formatPhoneKR(''), '');
assert.equal(formatPhoneKR(null), '');
assert.equal(formatPhoneKR(undefined), '');
assert.equal(formatPhoneKR('   '), '');
assert.equal(formatPhoneKR('abc'), 'abc');
assert.equal(formatPhoneKR('010-12'), '010-12');
assert.equal(formatPhoneKR('12345'), '12345');
assert.equal(formatPhoneKR('+82 10-8374-0109'), '+82 10-8374-0109');
assert.equal(formatPhoneKR('021234'), '021234');

console.log('phone-test passed');
