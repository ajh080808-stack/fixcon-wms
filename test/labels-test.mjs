import assert from 'node:assert/strict';
import {
  LABEL_PRESETS, getPreset, exactSlotRect, exactSheetSize, clampStartSlot, paginateExact,
  exactQrPlan, buildLabelSequence, buildLabelPages, PRESET_IDS, clampOffset, textUnits, estimateWrapLines,
  planBoundaryLabel, layoutExactSequence, parsePageRange, seqIndexToPos, buildLabelToc, boundaryNameText
} from '../assets/lib/labels.js';

assert.deepEqual(PRESET_IDS, ['ILABEL880', 'CL923', 'THERMAL_40x20', 'THERMAL_50x30', 'THERMAL_60x40']);

// 아이라벨 880: 14×20=280칸, 도면 끝 (202, 287.5) + 우/하 여백 8/9.5 = A4 210×297
const p880 = getPreset('ILABEL880');
const s880 = exactSheetSize(p880);
assert.equal(s880.count, 280);
assert.equal(s880.right, 202);
assert.equal(s880.bottom, 287.5);
assert.ok(s880.right < 210 && s880.bottom < 297);
assert.deepEqual(exactSlotRect(p880, 0), { col: 0, row: 0, left: 8, top: 9.5, width: 12, height: 12 });
assert.deepEqual(exactSlotRect(p880, 14), { col: 0, row: 1, left: 8, top: 23.5, width: 12, height: 12 });
assert.deepEqual(exactSlotRect(p880, 279), { col: 13, row: 19, left: 8 + 13 * 14, top: 9.5 + 19 * 14, width: 12, height: 12 });

// CL923: 10×23=230칸
const p923 = getPreset('CL923');
const s923 = exactSheetSize(p923);
assert.equal(s923.count, 230);
assert.equal(s923.right, 204);
assert.equal(s923.bottom, 286.5);
assert.deepEqual(exactSlotRect(p923, 0), { col: 0, row: 0, left: 6, top: 10.5, width: 18, height: 12 });

assert.equal(clampStartSlot(0, 280), 1);
assert.equal(clampStartSlot(281, 280), 280);
assert.equal(clampStartSlot(57, 280), 57);

const pag = paginateExact(['a', 'b', 'c', 'd', 'e'], 3, 1);
assert.equal(pag.length, 2);
assert.deepEqual(pag[0], { start: 1, items: ['a', 'b'] });
assert.deepEqual(pag[1], { start: 0, items: ['c', 'd', 'e'] });
const pag2 = paginateExact(['a', 'b', 'c'], 3, 2);
assert.deepEqual(pag2, [{ start: 2, items: ['a'] }, { start: 0, items: ['b', 'c'] }]);

// exactQrPlan: 12×12 에서 글자 없으면 QR ~10.2mm, 글자 켜면 줄어든다
const planNoText = exactQrPlan({ w: 12, h: 12 }, {});
assert.equal(planNoText.lines.length, 0);
assert.ok(planNoText.qrMm >= 9 && planNoText.qrMm <= 10.2);
const planBoth = exactQrPlan({ w: 12, h: 12 }, { showSku: true, showName: true });
assert.equal(planBoth.lines.length, 2);
assert.ok(planBoth.qrMm < planNoText.qrMm);
assert.ok(planBoth.totalH === undefined || planBoth.qrMm + planBoth.gap + planBoth.textH <= 12);

// 품목 경계 구분 라벨: SKU 가 바뀌는 첫 자리에 한 칸
const seq = buildLabelSequence([
  { serial_no: 'FC000000011', sku: 'A', name: '가' },
  { serial_no: 'FC000000012', sku: 'A', name: '가' },
  { serial_no: 'FC000000013', sku: 'B', name: '나' },
  { serial_no: 'FC000000014', sku: 'B', name: '나' },
  { serial_no: 'FC000000015', sku: 'B', name: '나' }
], { boundary: true });
assert.equal(seq.length, 7);
assert.equal(seq[0].boundary, true);
assert.equal(seq[0].sku, 'A');
assert.equal(seq[0].count, 2);
assert.equal(seq[1].serial_no, 'FC000000011');
assert.equal(seq[3].boundary, true);
assert.equal(seq[3].sku, 'B');
assert.equal(seq[3].count, 3);
assert.equal(seq[4].serial_no, 'FC000000013');

const seqNoBoundary = buildLabelSequence([
  { serial_no: 'FC000000011', sku: 'A' }, { serial_no: 'FC000000012', sku: 'B' }
], { boundary: false });
assert.equal(seqNoBoundary.length, 2);
assert.equal(seqNoBoundary.every((r) => !r.boundary), true);

// 쪽 나누기: exact 는 시작 칸 반영, roll 은 1매 = 1쪽
const pagesExact = buildLabelPages(seq, p880, 279);
assert.equal(pagesExact.length, 2);
assert.equal(pagesExact[0].start, 278);
assert.equal(pagesExact[0].items.length, 2);
assert.equal(pagesExact[1].start, 0);
assert.equal(pagesExact[1].items.length, 5);

const roll = getPreset('THERMAL_40x20');
assert.equal(roll.kind, 'roll');
assert.equal(roll.w, 40);
assert.equal(roll.h, 20);
const rollPages = buildLabelPages(seqNoBoundary, roll, 1);
assert.equal(rollPages.length, 2);
assert.equal(rollPages[0].items.length, 1);
assert.equal(LABEL_PRESETS.length, 5);

// ---- v2.6: 용지 여백 보정 ±10mm ----
assert.equal(clampOffset(0), 0);
assert.equal(clampOffset(3.5), 3.5);
assert.equal(clampOffset(-10), -10);
assert.equal(clampOffset(15), 10);
assert.equal(clampOffset(-99), -10);
assert.equal(clampOffset('abc'), 0);

// ---- v2.6: 경계 라벨 풀네임 — 글자 폭 추정·자동 크기·2칸 병합/이어쓰기 ----
assert.ok(textUnits('아이폰') > textUnits('iPhone') / 2);
assert.equal(estimateWrapLines('', 5, 10), 0);
assert.ok(estimateWrapLines('가나다라마바사아자차', 4, 10) > 1);
const shortPlan = planBoundaryLabel({ sku: 'FCV-000001', name: '아이폰 11 액정', count: 21 }, { w: 12, h: 12, gapX: 2, canMerge: true });
assert.equal(shortPlan.span, 1);
assert.equal(shortPlan.mode, 'single');
assert.equal(shortPlan.countText, '총 21개');
assert.ok(shortPlan.namePt >= 4.8);
const longName = '(정품급) 아이폰실리콘 케이스 (11시리즈/12시리즈/13시리즈) / 11PROMAX / 아이보리';
const longPlan = planBoundaryLabel({ sku: 'FCV-000847', name: longName, count: 3 }, { w: 12, h: 12, gapX: 2, canMerge: true });
assert.equal(longPlan.span, 2);
assert.equal(longPlan.mode, 'merge');
assert.equal(longPlan.name, longName); // 잘리지 않는 풀네임
assert.ok(longPlan.namePt >= 3.4 && longPlan.namePt <= 5.5);
assert.ok(longPlan.widthMm === 26); // 12 + 2 + 12
// 행 끝(col 13)은 가로 병합 불가 → 1/2·2/2 이어쓰기
const contPlan = planBoundaryLabel({ sku: 'FCV-000847', name: longName, count: 3 }, { w: 12, h: 12, gapX: 2, canMerge: false });
assert.equal(contPlan.span, 2);
assert.equal(contPlan.mode, 'continue');
assert.equal(contPlan.parts.length, 2);
assert.equal(contPlan.parts.map((p) => p.namePart.replace(/\s+/g, '')).join(''), longName.replace(/\s+/g, ''));
assert.ok(contPlan.parts[0].namePart.length > 5 && contPlan.parts[1].namePart.length > 5);
// 옵션이 표시 이름에 없으면 덧붙인다
assert.equal(boundaryNameText({ name: '아이폰 11 액정', option: '블랙' }), '아이폰 11 액정 / 블랙');
assert.equal(boundaryNameText({ name: '아이폰 11 액정 / 블랙', option: '블랙' }), '아이폰 11 액정 / 블랙');
assert.equal(boundaryNameText({ product: '아이폰 11 액정', option: '블랙' }), '아이폰 11 액정 / 블랙');
// CL923(18×12) 은 더 넓어 같은 이름도 1칸에 들어갈 수 있다
const clPlan = planBoundaryLabel({ sku: 'FCV-000847', name: longName, count: 3 }, { w: 18, h: 12, gapX: 2, canMerge: true });
assert.ok(clPlan.span === 1 || clPlan.span === 2);

// ---- v2.6: 경계 2칸 시퀀스 확장 — 라벨 수는 그대로, 칸만 늘어난다 ----
const bdRows = [];
for (let i = 0; i < 12; i++) bdRows.push({ serial_no: 'FC' + String(i + 1).padStart(9, '0'), sku: 'A', name: '아이폰 11 액정' });
for (let i = 0; i < 3; i++) bdRows.push({ serial_no: 'FC' + String(100 + i).padStart(9, '0'), sku: 'B', name: longName, product: longName, option: '' });
const bdSeq = buildLabelSequence(bdRows, { boundary: true });
assert.equal(bdSeq.length, 17);
assert.equal(bdSeq[0].boundary, true);
assert.equal(bdSeq[0].count, 12);
assert.equal(bdSeq[13].boundary, true);
assert.equal(bdSeq[13].count, 3);
const bdLayout = layoutExactSequence(bdSeq, p880, 1);
// A 경계(1칸) + A 라벨 12 = 13칸 → B 경계는 cell 13(col 13 = 행 끝) → 1/2·2/2 이어쓰기 2칸
assert.equal(bdLayout.length, 18);
assert.equal(bdLayout[13].boundaryMode, 'continue');
assert.equal(bdLayout[13].boundaryPart, 1);
assert.equal(bdLayout[14].boundaryMode, 'continue');
assert.equal(bdLayout[14].boundaryPart, 2);
assert.equal(bdLayout[15].serial_no, 'FC000000100');
assert.equal(bdLayout.filter((r) => !r.boundary && !r.boundaryCovered).length, 15);
// 시작 칸이 바뀌어 B 경계가 col 12 에 오면 가로 2칸 병합 + covered 칸
const bdLayout2 = layoutExactSequence(bdSeq, p880, 2);
const b14 = bdLayout2[13];
assert.equal(b14.boundaryMode, 'merge');
assert.equal(b14.boundarySpan, 2);
assert.equal(bdLayout2[14].boundaryCovered, true);
assert.equal(bdLayout2.filter((r) => r && !r.boundary && !r.boundaryCovered).length, 15);
const bdPages = buildLabelPages(bdLayout2, p880, 2);
assert.equal(bdPages.length, 1);

// ---- v2.6: 품목 목차 — 시작 쪽·칸 ----
const toc = buildLabelToc(bdLayout, p880, 1);
assert.deepEqual(toc.map((t) => [t.sku, t.page, t.cell, t.count]), [['A', 1, 1, 12], ['B', 1, 14, 3]]);
assert.deepEqual(seqIndexToPos(0, 280, 0), { page: 1, cell: 1 });
assert.deepEqual(seqIndexToPos(279, 280, 0), { page: 1, cell: 280 });
assert.deepEqual(seqIndexToPos(280, 280, 0), { page: 2, cell: 1 });
assert.deepEqual(seqIndexToPos(0, 280, 56), { page: 1, cell: 57 });
assert.deepEqual(seqIndexToPos(224, 280, 56), { page: 2, cell: 1 });
const tocNoBoundary = buildLabelToc(buildLabelSequence(bdRows, { boundary: false }), p880, 1);
assert.deepEqual(tocNoBoundary.map((t) => [t.sku, t.page, t.cell, t.count]), [['A', 1, 1, 12], ['B', 1, 13, 3]]);

// ---- v2.6: 특정 페이지만 인쇄 범위 파싱 ----
assert.deepEqual(parsePageRange('', 3), { valid: true, all: true, pages: [], normalized: '' });
assert.deepEqual(parsePageRange('전체', 3), { valid: true, all: true, pages: [], normalized: '' });
assert.deepEqual(parsePageRange('2', 3), { valid: true, all: false, pages: [2], normalized: '2' });
assert.deepEqual(parsePageRange('2-3', 4), { valid: true, all: false, pages: [2, 3], normalized: '2-3' });
assert.deepEqual(parsePageRange('3-2', 4).pages, [2, 3]);
assert.deepEqual(parsePageRange('1, 3', 4), { valid: true, all: false, pages: [1, 3], normalized: '1,3' });
assert.deepEqual(parsePageRange('1-3', 3), { valid: true, all: true, pages: [1, 2, 3], normalized: '' });
assert.equal(parsePageRange('5', 2).valid, false);
assert.equal(parsePageRange('0', 2).valid, false);
assert.equal(parsePageRange('abc', 2).valid, false);
assert.equal(parsePageRange('2-9', 3).valid, false);

// QR 칸 품목명 표시: 긴 이름은 2줄로 계획하고 그만큼 QR이 조금 작아진다
const qrOne = exactQrPlan({ w: 12, h: 12 }, { showName: true, nameText: '아이폰 11 액정' });
const qrLong = exactQrPlan({ w: 12, h: 12 }, { showName: true, nameText: longName });
assert.equal(qrOne.lines.find((l) => l.kind === 'name').maxLines, 1);
assert.equal(qrLong.lines.find((l) => l.kind === 'name').maxLines, 2);
assert.ok(qrLong.qrMm < qrOne.qrMm);
assert.ok(qrLong.qrMm >= 5);

console.log('labels-test OK');
