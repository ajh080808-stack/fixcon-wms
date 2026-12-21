import assert from 'node:assert/strict';
import {
  LABEL_PRESETS, getPreset, exactSlotRect, exactSheetSize, clampStartSlot, paginateExact,
  exactQrPlan, buildLabelSequence, buildLabelPages, PRESET_IDS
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
console.log('labels-test OK');
