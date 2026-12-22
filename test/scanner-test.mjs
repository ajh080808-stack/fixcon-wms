import assert from 'node:assert/strict';
import {
  SCAN_DEFAULTS, charFromKeyEvent, classifyScan, createScanBuffer,
  isEditableTarget, isScanInputTarget
} from '../assets/lib/scanner.js';

// e.code 기반 ASCII 복원 (한글 IME 상태여도 물리 키가 남는다)
assert.equal(charFromKeyEvent({ code: 'KeyF', key: 'Process', isComposing: true }), 'F');
assert.equal(charFromKeyEvent({ code: 'Digit0', key: '0' }), '0');
assert.equal(charFromKeyEvent({ code: 'Numpad7', key: '7' }), '7');
assert.equal(charFromKeyEvent({ code: 'Minus', key: '-' }), '-');
assert.equal(charFromKeyEvent({ code: 'ShiftLeft', key: 'Shift' }), '');
assert.equal(charFromKeyEvent({ key: 'a', code: '' }), 'a');
assert.equal(charFromKeyEvent({ key: 'a', code: '', shiftKey: true }), 'A');

// 코드 분류
assert.equal(classifyScan('FC000123459').kind, 'serial');
assert.equal(classifyScan('fc000123459').kind, 'serial');
assert.equal(classifyScan('20261222-0000054').kind, 'order');
assert.equal(classifyScan('20261222-0000054').order_id, '20261222-0000054');
assert.equal(classifyScan('202612220000054').kind, 'order');
assert.equal(classifyScan('202612220000054').order_id, '20261222-0000054');
assert.equal(classifyScan('45859240965').kind, 'number');   // 11자리 송장/품목 모호 → 라우터가 맥락으로 결정
assert.equal(classifyScan('45859240965').tracking, '45859240965');
assert.equal(classifyScan('P000000L000B').kind, 'item');
assert.equal(classifyScan('P000000L000B').code, 'P000000L000B');
assert.equal(classifyScan('').kind, 'empty');

// 타깃 판별
const fakeInput = (attrs = {}) => ({
  tagName: 'INPUT',
  type: attrs.type || 'text',
  isContentEditable: false,
  getAttribute: (k) => (k in attrs ? attrs[k] : null),
  closest: () => null
});
assert.equal(isEditableTarget(fakeInput()), true);
assert.equal(isEditableTarget(fakeInput({ type: 'checkbox' })), false);
assert.equal(isEditableTarget({ tagName: 'TEXTAREA', getAttribute: () => null }), true);
assert.equal(isEditableTarget({ tagName: 'BUTTON', getAttribute: () => null }), false);
assert.equal(isScanInputTarget(fakeInput({ 'data-scan-input': '' })), true);
assert.equal(isScanInputTarget(fakeInput()), false);

// 키 버스트 → Enter 로 스캔 확정
const buf = createScanBuffer();
let t = 1000;
let got = null;
for (const ch of '20261222-0000054') {
  const code = /[0-9]/.test(ch) ? 'Digit' + ch : 'Minus';
  const r = buf.handleKeydown({ key: ch, code }, t);
  assert.equal(r.scan, null);
  t += 8;
}
let r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 8);
assert.equal(r.scan, '20261222-0000054');
assert.equal(r.consumed, true);

// 사람 타이핑(간격이 느림)은 스캔으로 보지 않는다
t = 5000;
for (const ch of 'abc123') {
  buf.handleKeydown({ key: ch, code: 'Key' + ch.toUpperCase() }, t);
  t += 220;
}
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 220);
assert.equal(r.scan, null);
assert.equal(r.consumed, false);

// 글자 수 부족(minLen 4)은 스캔 아님
t = 9000;
for (const ch of '123') { buf.handleKeydown({ key: ch, code: 'Digit' + ch }, t); t += 5; }
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t);
assert.equal(r.scan, null);

// 중간에 간격이 maxGapMs 를 넘으면 앞 버퍼를 버린다
t = 12000;
for (const ch of 'FC00') { buf.handleKeydown({ key: ch, code: ch === 'F' ? 'KeyF' : ch === 'C' ? 'KeyC' : 'Digit' + ch }, t); t += 10; }
t += 300;
for (const ch of '0123459') { buf.handleKeydown({ key: ch, code: 'Digit' + ch }, t); t += 8; }
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t);
assert.equal(r.scan, '0123459');

// Ctrl / Alt 조합은 무시하고 버퍼를 비운다
t = 16000;
buf.handleKeydown({ key: 'F', code: 'KeyF', ctrlKey: true }, t);
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 10);
assert.equal(r.scan, null);

// Escape 는 무시하고 버퍼를 비운다
t = 17000;
for (const ch of 'FC00') { buf.handleKeydown({ key: ch, code: ch === 'F' ? 'KeyF' : ch === 'C' ? 'KeyC' : 'Digit' + ch }, t); t += 5; }
buf.handleKeydown({ key: 'Escape', code: 'Escape' }, t);
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 5);
assert.equal(r.scan, null);

// 한글 IME 상태(isComposing + key='Process')에서도 code 로 복원
t = 20000;
for (const ch of 'FC000123459') {
  const code = ch === 'F' ? 'KeyF' : ch === 'C' ? 'KeyC' : 'Digit' + ch;
  buf.handleKeydown({ key: 'Process', code, isComposing: true }, t);
  t += 6;
}
r = buf.handleKeydown({ key: 'Enter', code: 'Enter', isComposing: false }, t + 6);
assert.equal(r.scan, 'FC000123459');

// Shift 수정키 이벤트는 버스트를 깨지 않는다 (Playwright/실제 HID 대문자 입력)
t = 22000;
buf.handleKeydown({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }, t); t += 2;
for (const ch of 'FC123') {
  const code = ch === 'F' ? 'KeyF' : ch === 'C' ? 'KeyC' : 'Digit' + ch;
  buf.handleKeydown({ key: ch, code, shiftKey: true }, t);
  t += 6;
}
r = buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 6);
assert.equal(r.scan, 'FC123');

// 같은 코드 연타는 dupMs 안에 무시, 지나면 다시 인식
t = 25000;
const burst = (start) => {
  let x = start;
  for (const ch of '45859240965') { buf.handleKeydown({ key: ch, code: 'Digit' + ch }, x); x += 6; }
  return buf.handleKeydown({ key: 'Enter', code: 'Enter' }, x + 6);
};
assert.equal(burst(t).scan, '45859240965');
const dup = burst(t + 200);
assert.equal(dup.scan, null);
assert.equal(dup.duplicate, true);
assert.equal(burst(t + SCAN_DEFAULTS.dupMs + 500).scan, '45859240965');

// auto-repeat 는 스캐너가 아니다
t = 30000;
buf.handleKeydown({ key: '1', code: 'Digit1', repeat: true }, t);
buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 5);
assert.equal(buf.handleKeydown({ key: 'Enter', code: 'Enter' }, t + 10).scan, null);

console.log('scanner-test OK');
