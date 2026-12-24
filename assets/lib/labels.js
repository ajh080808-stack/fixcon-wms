/* 픽스콘 고유번호 라벨 인쇄 — 아이라벨 880(280칸) / CL923(230칸) / 열전사 40×20·50×30·60×40.

   analo-wms labels.js 의 도면·인쇄 구조를 고유번호(FC…) 라벨용으로 옮겼다.
   - exact 규격(아이라벨)은 CSS 그리드 대신 칸마다 도면 좌표(mm)로 절대 배치해 누적 오차를 없앤다.
     위치는 transform:translate 로 잡는다(Chromium 인쇄 반올림 오차 회피).
   - 시작 칸(빈 칸 이어찍기), -10~+10mm 용지 여백 보정(규격별 localStorage 기억, .label-grid 전체 이동),
     품목 경계 구분 라벨(칸 안에 SKU·품목명·옵션·`총 N개`를 자동 글자 크기로 꽉 채우고,
     너무 길면 인접 2칸 병합 또는 `1/2`·`2/2` 이어쓰기로 넘친 글자를 자르지 않는다).
   - 특정 페이지만 인쇄(전체 / `2` / `2-3`): 고른 쪽만 화면·인쇄(PDF)에 나온다.
   - 품목 목차(화면 전용) — 품목별 시작 쪽·칸 번호.
   - 12×12mm 칸은 기본이 QR(2D). 열전사 롤은 Code128 + 글자 병행 가능.
   - [인쇄 완료 확인] 은 호출자(onConfirm)가 fc_label_batch_confirm 등을 호출해 처리한다.
   - 대량 인쇄 큐의 [인쇄 완료 → 다음 배치 열기](onNext/nextLabel)를 지원한다.
   - preview: true 로 열면 샘플 고유번호로 도면·칸 선택만 보여 준다(기록·확인 버튼 없음).
     닫을 때 onClose({ preset, startSlot, format, preview }) 로 고른 값을 돌려준다. */

const SVG_NS = 'http://www.w3.org/2000/svg';
const PX_PER_MM = 96 / 25.4;
const PT_MM = 25.4 / 72;
export const MAX_LABELS = 2000; // 재고 일괄 발급(006) 단일 배치 최대 2,000장과 동일(fc_label_batch_create 일반 배치는 800장 유지)
export const MAX_OFFSET_MM = 10; // 용지 여백 보정 가로/세로 ±10mm
const OFF_KEY = 'fixcon.label.offset.v1';
const SET_KEY = 'fixcon.label.set.v1';

export const LABEL_PRESETS = [
  {
    id: 'ILABEL880', kind: 'sheet', exact: true, radius: 1,
    label: '아이라벨 880 (12×12mm, 280칸)',
    w: 210, h: 297, cols: 14, rows: 20,
    cellW: 12, cellH: 12, padX: 8, padY: 9.5, gapX: 2, gapY: 2
  },
  {
    id: 'CL923', kind: 'sheet', exact: true,
    label: '아이라벨 CL923 (18×12mm, 230칸)',
    w: 210, h: 297, cols: 10, rows: 23,
    cellW: 18, cellH: 12, padX: 6, padY: 10.5, gapX: 2, gapY: 0
  },
  { id: 'THERMAL_40x20', kind: 'roll', label: '열전사 40 × 20mm', w: 40, h: 20 },
  { id: 'THERMAL_50x30', kind: 'roll', label: '열전사 50 × 30mm', w: 50, h: 30 },
  { id: 'THERMAL_60x40', kind: 'roll', label: '열전사 60 × 40mm', w: 60, h: 40 }
];

export const PRESET_IDS = LABEL_PRESETS.map((p) => p.id);

export function getPreset(id) {
  return LABEL_PRESETS.find((p) => p.id === id) || LABEL_PRESETS[0];
}

const DEFAULT_SET = {
  preset: 'ILABEL880',
  format: 'qr',
  showName: false,
  showSku: false,
  cutline: false,
  boundary: true,
  pageHeader: false,
  startSlot: 1,
  singleCellBoundary: false
};

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function num(v, fallback) {
  const n = Number(v);
  return isFinite(n) ? n : fallback;
}
/* 용지 여백 보정: -10 ~ +10mm, 0.1mm 단위 저장(화면 입력은 0.5mm 스텝). */
export function clampOffset(v) {
  const n = Math.round(num(v, 0) * 10) / 10;
  return Math.max(-MAX_OFFSET_MM, Math.min(MAX_OFFSET_MM, n));
}
const clampOff = clampOffset;

/* ---------- 도면 계산(테스트 대상) ---------- */
export function exactSlotRect(p, index) {
  const col = index % p.cols;
  const row = Math.floor(index / p.cols);
  return {
    col: col, row: row,
    left: p.padX + col * (p.cellW + p.gapX),
    top: p.padY + row * (p.cellH + p.gapY),
    width: p.cellW, height: p.cellH
  };
}

export function exactSheetSize(p) {
  return {
    count: p.cols * p.rows,
    right: Math.round((p.padX + p.cols * p.cellW + (p.cols - 1) * p.gapX) * 100) / 100,
    bottom: Math.round((p.padY + p.rows * p.cellH + (p.rows - 1) * p.gapY) * 100) / 100
  };
}

export function clampStartSlot(slot, count) {
  const max = Math.max(1, Math.floor(num(count, 1)));
  const n = Math.floor(num(slot, 1));
  if (!(n >= 1)) return 1;
  return Math.min(max, n);
}

export function paginateExact(seq, perPage, startIndex) {
  const per = Math.max(1, Math.floor(num(perPage, 1)));
  const start = Math.max(0, Math.min(per - 1, Math.floor(num(startIndex, 0))));
  const out = [];
  if (!seq || !seq.length) return out;
  const head = seq.slice(0, per - start);
  out.push({ start: start, items: head });
  for (let i = head.length; i < seq.length; i += per) out.push({ start: 0, items: seq.slice(i, i + per) });
  return out;
}

/* ---------- 글자 폭 추정(경계 칸 자동 글자 크기·줄 수) ---------- */
function charUnits(ch) {
  if (ch === ' ' || ch === '\u00a0') return 0.34;
  if (/[\uac00-\ud7af\u3130-\u318f\u1100-\u11ff]/.test(ch)) return 1.0;
  if (ch === '/') return 0.42;
  if (/[A-Z]/.test(ch)) return 0.68;
  if (/[0-9]/.test(ch)) return 0.58;
  if (/[a-z]/.test(ch)) return 0.54;
  if (/[.,:;!?'"()\[\]{}·+\-]/.test(ch)) return 0.34;
  if (/[^\u0000-\u007f]/.test(ch)) return 0.88;
  return 0.56;
}
/* 글자 폭 단위(한글 1.0em 기준). */
export function textUnits(text) {
  let u = 0;
  for (const ch of String(text == null ? '' : text)) u += charUnits(ch);
  return Math.round(u * 100) / 100;
}

function splitTokenForWrap(tok, maxUnits) {
  const pieces = String(tok).split(/(?<=\/)/).filter(Boolean);
  const out = [];
  for (const piece of pieces) {
    let seg = piece;
    while (textUnits(seg) > maxUnits && seg.length > 1) {
      let cut = 1;
      let acc = charUnits(seg[0]);
      for (let i = 1; i < seg.length; i++) {
        const c = charUnits(seg[i]);
        if (acc + c > maxUnits) break;
        acc += c; cut = i + 1;
      }
      out.push(seg.slice(0, cut));
      seg = seg.slice(cut);
    }
    if (seg) out.push(seg);
  }
  return out;
}
/* CSS(word-break: keep-all; overflow-wrap: anywhere)와 같은 규칙으로 줄 수를 추정한다. */
export function estimateWrapLines(text, fontPt, widthMm) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!s) return 0;
  const em = Math.max(0.05, num(fontPt, 4) * PT_MM);
  const maxUnits = Math.max(0.8, Math.max(0.1, num(widthMm, 10)) / em);
  const tokens = s.split(' ');
  let lines = 1;
  let lineUnits = 0;
  for (const tok of tokens) {
    const tokUnits = textUnits(tok);
    const space = lineUnits > 0 ? 0.34 : 0;
    if (lineUnits > 0 && lineUnits + space + tokUnits <= maxUnits) {
      lineUnits += space + tokUnits;
      continue;
    }
    if (lineUnits > 0) { lines += 1; lineUnits = 0; }
    if (tokUnits <= maxUnits) { lineUnits = tokUnits; continue; }
    const chunks = splitTokenForWrap(tok, maxUnits);
    for (let i = 0; i < chunks.length; i++) {
      const cu = textUnits(chunks[i]);
      if (i > 0) { lines += 1; lineUnits = 0; }
      if (lineUnits > 0 && lineUnits + cu > maxUnits) { lines += 1; lineUnits = 0; }
      lineUnits += cu;
    }
  }
  return Math.max(1, lines);
}

/* ---------- 품목 경계(구분) 라벨 — 칸 안에 풀네임을 자동 크기로 ---------- */
const BD_STEPS = [6.5, 5.5, 4.8, 4.4, 4.0, 3.8, 3.6, 3.4];
const BD_PAD_X = 0.55;
const BD_PAD_Y = 0.45;

/* 경계 라벨에 넣을 품목명 텍스트: 표시 이름(display_name)에 옵션이 빠져 있으면 옵션을 덧붙인다. */
export function boundaryNameText(item) {
  let name = String((item && item.name) || '').trim();
  const product = String((item && item.product) || '').trim();
  const option = String((item && item.option) || '').trim();
  if (!name) name = [product, option].filter(Boolean).join(' / ');
  if (option && !name.includes(option)) name = name ? (name + ' / ' + option) : option;
  return name || String((item && item.sku) || '');
}

/* ---------- 페이지 상단 품목 헤더 (예비 스티커 1품목 1장 등) ----------
   아이라벨 880 상단 여백(9.5mm) 안에 SKU + 품목명 풀네임 + 옵션을 크게 넣는다.
   라벨 칸은 9.5mm 아래에서 시작하므로 QR 280칸과 겹치지 않는다. */
export const HEADER_PT_STEPS = [18, 16.5, 15, 13.5, 12, 11, 10, 9, 8, 7.2, 6.5, 6, 5.5, 5, 4.6, 4.2, 3.8];
const HEADER_LINE_H = 1.16;

export function pageHeaderGroups(items) {
  const map = new Map();
  (items || []).forEach((r) => {
    if (!r || r.boundary || r.boundaryCovered) return;
    const sku = String(r.sku || '').trim();
    if (!sku) return;
    if (!map.has(sku)) map.set(sku, { sku, name: boundaryNameText(r), count: 0 });
    map.get(sku).count += 1;
  });
  return Array.from(map.values());
}

export function pageHeaderText(groups) {
  const g = groups || [];
  if (!g.length) return { sku: '', name: '' };
  if (g.length === 1) return { sku: g[0].sku, name: g[0].name };
  const total = g.reduce((a, x) => a + x.count, 0);
  return { sku: g[0].sku, name: g[0].name + ' 외 ' + (g.length - 1) + '품목 · 총 ' + total + '칸' };
}

/* 헤더 글자 계획: 한 줄에 들어가는 가장 큰 pt → 안 되면 두 줄(SKU+앞부분 / 뒷부분). */
export function planPageHeader(text, widthMm, heightMm) {
  const sku = String((text && text.sku) || '');
  const name = String((text && text.name) || '');
  const totalW = Math.max(1, num(widthMm, 194));
  const maxH = Math.max(2.5, num(heightMm, 8.3));
  const line = sku ? (sku + '  ' + name) : name;
  for (const pt of HEADER_PT_STEPS) {
    if (pt < 8) break; // 8pt 보다 작으면 한 줄을 억지로 줄이지 않고 두 줄로 나눈다
    if (textUnits(line) * pt * PT_MM <= totalW && pt * PT_MM * HEADER_LINE_H <= maxH) {
      return { pt, lines: [line], oneLine: true, sku, name };
    }
  }
  // 두 줄: 첫 줄 SKU + 이름 앞부분, 둘째 줄 이름 뒷부분
  const parts = splitBoundaryName(name);
  const lines = [sku ? (sku + '  ' + parts[0]) : parts[0], parts[1] || ''].filter((s) => String(s).trim() !== '');
  for (const pt of [7.5, 7, 6.5, 6, 5.5, 5, 4.6, 4.2, 3.8, 3.4]) {
    const wOk = lines.every((ln) => textUnits(ln) * pt * PT_MM <= totalW);
    const hOk = lines.length * pt * PT_MM * HEADER_LINE_H <= maxH;
    if (wOk && hOk) return { pt, lines, oneLine: false, sku, name };
  }
  return { pt: 3.4, lines, oneLine: false, sku, name };
}

function bdMetrics(namePt) {
  const skuPt = Math.max(3.8, Math.min(5.6, namePt - 0.4));
  const countPt = Math.max(3.8, Math.min(5.6, namePt - 0.2));
  const tagPt = 3.4;
  return {
    skuPt, countPt, tagPt,
    skuH: skuPt * PT_MM * 1.08,
    countH: countPt * PT_MM * 1.08,
    tagH: tagPt * PT_MM * 1.08,
    lineH: namePt * PT_MM * 1.14
  };
}
/* 모노스페이스 SKU("FCV-000034" 10자)가 칸 너비를 넘어 말줄임(…)되지 않도록 글자 크기를 너비에 맞춘다. */
function fitSkuPt(sku, basePt, innerW) {
  const n = String(sku || '').length;
  if (!n) return basePt;
  const maxPt = innerW / (n * 0.62 * PT_MM);
  return Math.max(3.0, Math.min(basePt, Math.floor(maxPt * 20) / 20));
}

/* 이름을 앞/뒤 두 조각으로 균형 있게 가른다(공백·'/' 경계 우선). */
export function splitBoundaryName(name) {
  const s = String(name || '');
  if (s.length < 2) return [s, ''];
  const total = textUnits(s);
  const target = total / 2;
  let bestIdx = -1;
  let bestDiff = Infinity;
  let acc = 0;
  for (let i = 1; i < s.length; i++) {
    acc += charUnits(s[i - 1]);
    const brk = s[i] === ' ' || s[i - 1] === ' ' || s[i - 1] === '/';
    if (!brk) continue;
    const d = Math.abs(acc - target);
    if (d < bestDiff) { bestDiff = d; bestIdx = i; }
  }
  if (bestIdx < 0) {
    acc = 0; bestDiff = Infinity;
    for (let i = 1; i < s.length; i++) {
      acc += charUnits(s[i - 1]);
      const d = Math.abs(acc - target);
      if (d < bestDiff) { bestDiff = d; bestIdx = i; }
    }
  }
  const a = s.slice(0, bestIdx).trim();
  const b = s.slice(bestIdx).trim();
  if (!a || !b) {
    const mid = Math.max(1, Math.round(s.length / 2));
    return [s.slice(0, mid).trim(), s.slice(mid).trim()];
  }
  return [a, b];
}

function planBoundaryContinuation(base, cellW, cellH) {
  const innerW = cellW - BD_PAD_X * 2 - 0.45;
  const innerH = cellH - BD_PAD_Y * 2 - 0.55;
  const gapV = 0.22;
  const parts = splitBoundaryName(base.name);
  if (!parts[0] || !parts[1]) return null;
  for (const namePt of BD_STEPS) {
    const ph = bdMetrics(namePt);
    const l1 = Math.max(1, estimateWrapLines(parts[0], namePt, innerW));
    const l2 = Math.max(1, estimateWrapLines(parts[1], namePt, innerW));
    const h1 = ph.tagH + 0.1 + ph.skuH + gapV + l1 * ph.lineH + gapV + ph.countH;
    const h2 = ph.tagH + 0.1 + ph.skuH + gapV + l2 * ph.lineH;
    if (h1 <= innerH && h2 <= innerH) {
      return {
        span: 2, mode: 'continue', namePt, skuPt: fitSkuPt(base.sku, ph.skuPt, innerW), countPt: ph.countPt, tagPt: ph.tagPt,
        lines: l1 + l2, name: base.name, sku: base.sku, countText: base.countText, widthMm: cellW, innerH,
        parts: [{ namePart: parts[0], lines: l1 }, { namePart: parts[1], lines: l2 }]
      };
    }
  }
  const namePt = 3.2;
  const ph = bdMetrics(namePt);
  return {
    span: 2, mode: 'continue', namePt, skuPt: fitSkuPt(base.sku, ph.skuPt, innerW), countPt: ph.countPt, tagPt: ph.tagPt,
    lines: estimateWrapLines(parts[0], namePt, innerW) + estimateWrapLines(parts[1], namePt, innerW),
    name: base.name, sku: base.sku, countText: base.countText, widthMm: cellW, innerH,
    parts: [{ namePart: parts[0] }, { namePart: parts[1] }], overflow: true
  };
}

/* 경계 라벨 도면 계획.
   item: { sku, name, product, option, count }
   opts: { w, h, gapX, canMerge, singleCell }
     - canMerge=false 이면 행 끝이라 가로 2칸 병합 대신 1/2·2/2 이어쓰기
     - singleCell=true(v2.10.2) 이면 긴 품목명이어도 병합·이어쓰기를 하지 않고 항상 정확히 1칸만 차지한다
       (노란 구분 칸 1칸 + 스티커 279매 = 280칸 1장 / 1칸 + 559매 = 560칸 2장)
   반환: span 1(single) / span 2(merge=인접 2칸 가로 병합, continue=1/2·2/2 이어쓰기) + 글자 크기(pt)·줄 수. */
export function planBoundaryLabel(item, opts) {
  const cellW = num(opts && opts.w, 12);
  const cellH = num(opts && opts.h, 12);
  const gapX = num(opts && opts.gapX, 2);
  const singleCell = !!(opts && opts.singleCell);
  const canMerge = !singleCell && !(opts && opts.canMerge === false);
  const name = boundaryNameText(item);
  const sku = String((item && item.sku) || '');
  const count = Math.max(0, Math.floor(num(item && item.count, 0)));
  const countText = '총 ' + count + '개';
  const innerH = cellH - BD_PAD_Y * 2 - 0.55;
  const gapV = 0.22;
  const inner1 = cellW - BD_PAD_X * 2 - 0.45;
  for (const namePt of BD_STEPS) {
    const ph = bdMetrics(namePt);
    const lines = Math.max(1, estimateWrapLines(name, namePt, inner1));
    const h = ph.skuH + gapV + lines * ph.lineH + gapV + ph.countH;
    if (h <= innerH) {
      return {
        span: 1, mode: 'single', namePt, skuPt: fitSkuPt(sku, ph.skuPt, inner1), countPt: ph.countPt, tagPt: ph.tagPt,
        lines, name, sku, count: count, countText, widthMm: cellW, innerH
      };
    }
  }
  if (singleCell) {
    // singleCellBoundary: 무조건 1칸 고정(넘치면 fitBoundaries 가 글자 크기를 줄인다)
    const namePt = 3.2;
    const ph = bdMetrics(namePt);
    return {
      span: 1, mode: 'single', namePt, skuPt: fitSkuPt(sku, ph.skuPt, inner1), countPt: ph.countPt, tagPt: ph.tagPt,
      lines: Math.max(1, estimateWrapLines(name, namePt, inner1)), name, sku, count: count, countText,
      widthMm: cellW, innerH, overflow: true, singleCell: true
    };
  }
  if (canMerge) {
    const mergedW = cellW * 2 + gapX;
    const inner2 = mergedW - BD_PAD_X * 2 - 0.6;
    for (const namePt of BD_STEPS) {
      const ph = bdMetrics(namePt);
      const lines = Math.max(1, estimateWrapLines(name, namePt, inner2));
      const h = ph.tagH + 0.12 + ph.skuH + gapV + lines * ph.lineH + gapV + ph.countH;
      if (h <= innerH) {
        return {
          span: 2, mode: 'merge', namePt, skuPt: fitSkuPt(sku, ph.skuPt, inner2), countPt: ph.countPt, tagPt: ph.tagPt,
          lines, name, sku, count: count, countText, widthMm: mergedW, innerH
        };
      }
    }
    const namePt = 3.4;
    const ph = bdMetrics(namePt);
    return {
      span: 2, mode: 'merge', namePt, skuPt: fitSkuPt(sku, ph.skuPt, inner2), countPt: ph.countPt, tagPt: ph.tagPt,
      lines: Math.max(1, estimateWrapLines(name, namePt, inner2)), name, sku, count: count, countText,
      widthMm: mergedW, innerH, overflow: true
    };
  }
  const cont = planBoundaryContinuation({ sku, name, countText, count }, cellW, cellH);
  if (cont) return cont;
  const ph = bdMetrics(3.2);
  return {
    span: 1, mode: 'single', namePt: 3.2, skuPt: fitSkuPt(sku, ph.skuPt, inner1), countPt: ph.countPt, tagPt: ph.tagPt,
    lines: estimateWrapLines(name, 3.2, inner1), name, sku, count: count, countText,
    widthMm: cellW, innerH, overflow: true
  };
}

/* 경계 라벨이 2칸을 쓰면 시퀀스에 두 번째 칸을 끼워 넣는다(merge 는 빈 covered 칸, continue 는 1/2·2/2 칸).
   opts.singleCellBoundary=true 이면(또는 품목에 singleCellBoundary 표시가 있으면) 경계 칸이 항상 딱 1칸만 차지한다. */
export function layoutExactSequence(sequence, preset, startSlot, opts) {
  const list = sequence || [];
  if (!preset || !preset.exact) return list.slice();
  const forceSingleAll = !!(opts && opts.singleCellBoundary);
  const per = Math.max(1, preset.cols * preset.rows);
  const startOff = clampStartSlot(startSlot, per) - 1;
  const out = [];
  let slotAbs = startOff;
  for (const item of list) {
    if (!item || !item.boundary) { out.push(item); slotAbs += 1; continue; }
    const cellIdx = slotAbs % per;
    const col = cellIdx % preset.cols;
    const single = forceSingleAll || !!item.singleCellBoundary;
    const plan = planBoundaryLabel(item, {
      w: preset.cellW, h: preset.cellH, gapX: preset.gapX,
      canMerge: !single && col < preset.cols - 1, singleCell: single
    });
    if (!single && plan.span === 2 && plan.mode === 'merge') {
      out.push(Object.assign({}, item, { boundarySpan: 2, boundaryMode: 'merge', boundaryPlan: plan }));
      out.push({ boundaryCovered: true, sku: item.sku || '' });
      slotAbs += 2;
    } else if (!single && plan.span === 2 && plan.mode === 'continue') {
      out.push(Object.assign({}, item, { boundarySpan: 2, boundaryMode: 'continue', boundaryPart: 1, boundaryPlan: plan }));
      out.push(Object.assign({}, item, { boundarySpan: 2, boundaryMode: 'continue', boundaryPart: 2, boundaryPlan: plan }));
      slotAbs += 2;
    } else {
      out.push(Object.assign({}, item, { boundarySpan: 1, boundaryMode: 'single', boundaryPlan: plan }));
      slotAbs += 1;
    }
  }
  return out;
}

/* ---------- 특정 페이지만 인쇄 ---------- */
/* text: ''/'전체' → all, '2' → [2], '2-3' → [2,3], '1,3' → [1,3]. 범위 밖·형식 오류는 valid:false. */
export function parsePageRange(text, pageCount) {
  const n = Math.max(1, Math.floor(num(pageCount, 1)));
  const raw = String(text == null ? '' : text).trim();
  if (!raw || /^(전체|all|\*)$/i.test(raw)) return { valid: true, all: true, pages: [], normalized: '' };
  const parts = raw.split(/[,\s]+/).filter(Boolean);
  const set = new Set();
  for (const part of parts) {
    const m = /^(\d+)(?:\s*[-~]\s*(\d+))?$/.exec(part);
    if (!m) return { valid: false, all: false, pages: [], normalized: '' };
    let a = parseInt(m[1], 10);
    let b = m[2] ? parseInt(m[2], 10) : a;
    if (a > b) { const t = a; a = b; b = t; }
    if (a < 1 || b > n) return { valid: false, all: false, pages: [], normalized: '' };
    for (let p = a; p <= b; p++) set.add(p);
  }
  if (!set.size) return { valid: false, all: false, pages: [], normalized: '' };
  const pages = Array.from(set).sort((a, b) => a - b);
  if (pages.length === n) return { valid: true, all: true, pages, normalized: '' };
  const norm = [];
  let s = pages[0];
  let prev = pages[0];
  for (let i = 1; i <= pages.length; i++) {
    const cur = pages[i];
    if (cur === prev + 1) { prev = cur; continue; }
    norm.push(s === prev ? String(s) : (s + '-' + prev));
    s = cur; prev = cur;
  }
  return { valid: true, all: false, pages, normalized: norm.join(',') };
}

/* 시퀀스 인덱스 → { page(1-based), cell(1-based) } */
export function seqIndexToPos(idx, perPage, startIndex) {
  const per = Math.max(1, Math.floor(num(perPage, 1)));
  const startOff = Math.max(0, Math.min(per - 1, Math.floor(num(startIndex, 0))));
  if (per === 1) return { page: idx + 1, cell: 1 };
  if (idx < per - startOff) return { page: 1, cell: startOff + idx + 1 };
  const rem = idx - (per - startOff);
  return { page: 2 + Math.floor(rem / per), cell: (rem % per) + 1 };
}

/* 품목 목차(화면 전용): 품목별 시작 쪽·칸 번호와 수량. expandedSeq(경계 2칸 확장 포함) 기준. */
export function buildLabelToc(sequence, preset, startSlot) {
  const list = sequence || [];
  const per = preset && preset.exact ? preset.cols * preset.rows : 1;
  const startOff = preset && preset.exact ? clampStartSlot(startSlot, per) - 1 : 0;
  const out = [];
  let prevSku = null;
  let i = 0;
  while (i < list.length) {
    const r = list[i];
    if (!r) { i += 1; continue; }
    if (r.boundaryCovered) { i += 1; continue; }
    if (r.boundary && r.boundaryPart === 2) { i += 1; continue; }
    const sku = String(r.sku || '');
    if (r.boundary) {
      const pos = seqIndexToPos(i, per, startOff);
      out.push({ sku, name: boundaryNameText(r), count: Number(r.count || 0), page: pos.page, cell: pos.cell, index: i });
      prevSku = sku;
      i += 1;
      while (i < list.length) {
        const x = list[i];
        if (!x || x.boundaryCovered) { i += 1; continue; }
        if (x.boundary) break;
        if (String(x.sku || '') === sku) { i += 1; continue; }
        break;
      }
      continue;
    }
    if (sku === prevSku) { i += 1; continue; }
    let count = 0;
    let j = i;
    while (j < list.length) {
      const x = list[j];
      if (!x || x.boundaryCovered) { j += 1; continue; }
      if (x.boundary) break;
      if (String(x.sku || '') !== sku) break;
      count += 1; j += 1;
    }
    const pos = seqIndexToPos(i, per, startOff);
    out.push({ sku, name: boundaryNameText(r), count, page: pos.page, cell: pos.cell, index: i });
    prevSku = sku;
    i += 1;
  }
  return out;
}

/* ---------- QR 칸 글자 계획 ---------- */
export function exactQrPlan(size, opts) {
  const small = Math.min(size.w, size.h) <= 13;
  const showSku = !!(opts && opts.showSku);
  const showName = !!(opts && opts.showName);
  const both = showSku && showName;
  const nameText = String((opts && opts.nameText) || '');
  const lines = [];
  if (showSku) lines.push({ kind: 'sku', fontPt: small ? (both ? 3.8 : 4.4) : (both ? 4.8 : 5.6), maxLines: 1 });
  if (showName) {
    const namePt = small ? (both ? 3.4 : 3.9) : (both ? 4.2 : 5.0);
    const maxLines = small ? 2 : 3;
    let nl = 1;
    if (nameText) nl = Math.max(1, Math.min(maxLines, estimateWrapLines(nameText, namePt, size.w - 1.0)));
    lines.push({ kind: 'name', fontPt: namePt, maxLines: nl });
  }
  let textH = 0;
  lines.forEach((l, i) => {
    l.heightMm = Math.round(l.fontPt * PT_MM * 1.12 * (l.maxLines || 1) * 100) / 100;
    textH += l.heightMm + (i ? 0.05 : 0);
  });
  textH = Math.round(textH * 100) / 100;
  const edge = lines.length ? 0.3 : 0.9;
  const gap = lines.length ? 0.15 : 0;
  const maxQr = Math.min(size.w - 1.6, size.h - 1.6, 10.2);
  let fit = size.h - edge * 2 - gap - textH;
  if (lines.length) fit -= 0.05;
  let qrMm = Math.max(5, Math.floor(Math.min(maxQr, fit) * 20) / 20);
  if (lines.length && textH + gap + qrMm > size.h) qrMm = Math.max(4.5, Math.floor((size.h - textH - gap) * 20) / 20);
  return { qrMm, gap, edge, lines, textH: Math.round(textH * 100) / 100 };
}

/* 라벨 순서 만들기. boundary=true 이면 SKU 가 바뀌는 첫 자리에 '품목 경계 구분 라벨' 한 칸을 끼운다.
   singleCellBoundary=true 이면 그 경계 칸이 항상 정확히 1칸만 쓰도록 표시한다(예비 스티커 279매 = 1+279 = 280칸).
   상한(MAX_LABELS=2000)은 구분 라벨 칸을 뺀 실제 라벨 수 기준이라, 구분 칸이 끼어도 마지막 라벨이 잘리지 않는다. */
export function buildLabelSequence(rows, opts) {
  const withBoundary = !!(opts && opts.boundary);
  const singleCellBoundary = !!(opts && opts.singleCellBoundary);
  const maxLabels = Math.max(1, Math.floor(Number(opts && opts.maxLabels) || MAX_LABELS));
  const list = (rows || []).filter((r) => r && r.serial_no);
  const out = [];
  let prevSku = null;
  let groupCount = 0;
  let groupStartIdx = -1;
  let labelCount = 0;
  const flushCount = () => {
    if (groupStartIdx >= 0 && out[groupStartIdx] && out[groupStartIdx].boundary) out[groupStartIdx].count = groupCount;
  };
  for (const r of list) {
    if (labelCount >= maxLabels) break;
    const sku = String(r.sku || '');
    if (withBoundary && sku !== prevSku) {
      flushCount();
      groupCount = 0;
      groupStartIdx = out.length;
      out.push({
        boundary: true, sku, count: 0, name: r.name || '',
        product: r.product || '', option: r.option || '',
        ...(singleCellBoundary ? { singleCellBoundary: true } : {})
      });
      prevSku = sku;
    }
    groupCount += 1;
    labelCount += 1;
    out.push({ ...r, boundary: false });
  }
  flushCount();
  return out;
}

/* v2.10.2: 노란 구분 칸 밀림 경고.
   boundary 가 켜진 상태에서 preset.exact(예: 아이라벨 880 = 280칸)의 어떤 SKU 묶음 스티커 수가
   칸 수의 배수(280, 560 …)면 구분 칸 1개 때문에 그 SKU 이후가 1칸씩 밀리므로 경고를 돌려준다.
   279매/559매(경계 칸 포함 발급)는 배수가 아니라 경고가 없다. */
export function boundaryShiftGroups(sequence, preset) {
  if (!preset || !preset.exact) return [];
  const per = Math.max(1, preset.cols * preset.rows);
  const counts = new Map();
  (sequence || []).forEach((r) => {
    if (!r || r.boundary || r.boundaryCovered) return;
    const sku = String(r.sku || '').trim();
    if (!sku) return;
    counts.set(sku, (counts.get(sku) || 0) + 1);
  });
  return Array.from(counts.entries())
    .filter(([, count]) => count > 0 && count % per === 0)
    .map(([sku, count]) => ({ sku, count }));
}

export function boundaryShiftWarning(sequence, preset, boundaryOn) {
  if (!boundaryOn) return '';
  const groups = boundaryShiftGroups(sequence, preset);
  if (!groups.length) return '';
  const per = Math.max(1, preset.cols * preset.rows);
  return '⚠️ 이미 ' + per + '매 단위로 발급된 배치라 노란 구분 칸을 켜면 1칸씩 밀려요. 새 발급 때 [노란 구분 칸 포함](' + (per - 1) + '매)으로 뽑거나, 구분 칸을 꺼 주세요.';
}

/* sequence → 쪽 배열. exact 는 시작 칸(0-based)을 반영, roll 은 1매=1쪽 */
export function buildLabelPages(sequence, preset, startSlot) {
  const perPage = preset.exact ? preset.cols * preset.rows : 1;
  const start = preset.exact ? clampStartSlot(startSlot, perPage) - 1 : 0;
  if (preset.exact) {
    return paginateExact(sequence, perPage, start).map((pg) => ({ start: pg.start, items: pg.items }));
  }
  return (sequence || []).map((item) => ({ start: 0, items: [item] }));
}

/* ---------- 인쇄기 ---------- */
export function createLabelPrinter(deps) {
  const toast = (deps && deps.toast) || function () {};
  const doc = document;
  let root = null;
  let paper = null;
  let measure = null;
  let printStyle = null;
  let resizeHandler = null;
  let state = { ...DEFAULT_SET };
  let offsets = {};
  let rows = [];
  let opt = {};
  let cache = new Map();
  let pageSel = '';       // '' = 전체, '2' or '2-3' — 열 때마다 전체로 시작한다(실수 인쇄 방지)
  let pageCount = 0;
  let toc = [];
  let meta = { labels: 0, bdLabels: 0, bdSlots: 0, pages: 0, start: 0 };

  function readSet() {
    try {
      const saved = JSON.parse(localStorage.getItem(SET_KEY) || '{}');
      state = Object.assign({}, DEFAULT_SET, saved || {});
    } catch (e) { state = { ...DEFAULT_SET }; }
    readOffsets();
  }
  function saveSet() {
    try {
      const { startSlot, ...keep } = state;
      localStorage.setItem(SET_KEY, JSON.stringify(keep));
    } catch (e) {}
  }
  function readOffsets() {
    try {
      const saved = JSON.parse(localStorage.getItem(OFF_KEY) || '{}');
      offsets = saved && typeof saved === 'object' ? saved : {};
    } catch (e) { offsets = {}; }
  }
  function saveOffsets() {
    try { localStorage.setItem(OFF_KEY, JSON.stringify(offsets)); } catch (e) {}
  }
  function offFor(id) {
    const o = offsets[id];
    return { x: o ? clampOff(o.x) : 0, y: o ? clampOff(o.y) : 0 };
  }
  function setOffFor(id, x, y) {
    offsets[id] = { x: clampOff(x), y: clampOff(y) };
    saveOffsets();
  }

  function preset() { return getPreset(state.preset); }

  function build() {
    root = doc.createElement('section');
    root.className = 'label-view';
    root.id = 'labelView';
    root.setAttribute('aria-label', '고유번호 라벨 인쇄');
    const presetOpts = LABEL_PRESETS.map((p) => '<option value="' + p.id + '">' + esc(p.label) + '</option>').join('');
    root.innerHTML =
      '<div class="lv-bar">' +
        '<div class="lv-head"><b>' + esc(opt.title || '고유번호 라벨') + '</b><span class="lv-count" id="lvCount"></span>' +
          (opt.preview ? '<span class="lv-preview-tag">도면 미리보기 · 기록 안 됨</span>' : '') + '</div>' +
        '<div class="lv-actions">' +
          (opt.lockBoundary ? '' : '<label class="lv-top-toggle" title="품목이 바뀌는 첫 칸에 구분(경계) 라벨을 넣습니다"><input type="checkbox" id="lvBoundaryTop" /> <span>경계 칸 포함</span></label>') +
          (opt.nextLabel ? '<button class="btn" type="button" id="lvNext" title="' + esc(opt.nextLabel) + '">' + esc(opt.nextText || '인쇄 완료 → 다음 배치 열기') + '</button>' : '') +
          (opt.onConfirm ? '<button class="btn primary" type="button" id="lvConfirm">' + esc(opt.confirmText || '인쇄 완료 확인') + '</button>' : '') +
          '<button class="btn" type="button" id="lvPrint">' + (opt.preview ? '테스트 인쇄 / PDF' : '인쇄 / PDF') + '</button>' +
          '<button class="btn ghost on-dark icon-only" type="button" id="lvClose" aria-label="닫기">✕</button>' +
        '</div>' +
      '</div>' +
      '<div class="lv-body">' +
        '<aside class="lv-side">' +
          (opt.preview ? '<div class="lv-preview-note">샘플 고유번호로 도면만 보여 줍니다. 실제 고유번호 발급이나 라벨 배치 기록은 남지 않습니다. 도면의 칸을 누르면 시작 칸이 바뀌고, 닫으면 고른 규격과 시작 칸이 라벨 인쇄에 그대로 적용됩니다.</div>' : '') +
          '<div class="lv-group"><div class="lv-label">코드 형식</div>' +
            '<div class="seg" id="lvFormat"><button type="button" data-format="qr">QR</button><button type="button" data-format="code128">Code128</button></div>' +
            '<div class="lv-hint">12×12mm 칸은 QR을 쓰세요(1D는 스캔이 어렵습니다). 열전사는 Code128도 됩니다.</div></div>' +
          '<div class="lv-group"><div class="lv-label">라벨 규격</div>' +
            '<select class="select lv-select" id="lvPreset">' + presetOpts + '</select>' +
            '<div class="lv-hint" id="lvSizeHint"></div></div>' +
          '<div class="lv-group" id="lvExactOpts">' +
            '<div class="lv-row"><div class="lv-label">용지 여백 보정 (mm)</div><button class="btn small ghost" type="button" id="lvOffReset">0, 0 초기화</button></div>' +
            '<div class="lv-grid2">' +
              '<label class="field"><span>가로 (X)</span><input class="input mono" id="lvOffX" type="number" step="0.5" min="-10" max="10" value="0" /></label>' +
              '<label class="field"><span>세로 (Y)</span><input class="input mono" id="lvOffY" type="number" step="0.5" min="-10" max="10" value="0" /></label>' +
            '</div>' +
            '<div class="lv-hint">프린터가 라벨 칸을 종이 중앙에서 조금 밀 때 맞춥니다. -10~+10mm, 0.5mm 단위. 양수면 오른쪽·아래로 밀리고, 라벨 칸 전체(QR·글자·재단선)가 미리보기와 인쇄에서 똑같이 이동합니다. 규격별로 기억합니다.</div></div>' +
          '<div class="lv-group" id="lvStartOpts">' +
            '<div class="lv-row"><div class="lv-label">시작 칸</div><button class="btn small ghost" type="button" id="lvStartReset">1번 칸으로</button></div>' +
            '<label class="field"><span>시작 칸 번호 (앞 칸 건너뛰기)</span><input class="input mono" id="lvStartSlot" type="number" step="1" min="1" value="1" /></label>' +
            '<div class="lv-start-note" id="lvStartNote"></div></div>' +
          '<div class="lv-group" id="lvPageGroup">' +
            '<div class="lv-row"><div class="lv-label">특정 페이지만 인쇄</div><span class="dim small" id="lvPageHint"></span></div>' +
            '<select class="select lv-select" id="lvPageSel" aria-label="인쇄할 페이지"></select>' +
            '<input class="input mono" id="lvPageInput" type="text" inputmode="numeric" placeholder="직접 입력: 2 또는 2-3 (비우면 전체)" aria-label="페이지 직접 입력" style="margin-top:6px" />' +
            '<div class="lv-hint">고른 쪽만 화면에 보이고 인쇄(PDF)에도 그 쪽만 나옵니다. 예: <b>2</b> → 2쪽만 · <b>2-3</b> → 2~3쪽.</div></div>' +
          '<div class="lv-group">' +
            '<label class="lv-check"><input type="checkbox" id="lvShowSku" /> 고유번호 글자 표시</label>' +
            '<label class="lv-check"><input type="checkbox" id="lvShowName" /> 품목명 표시</label>' +
            '<label class="lv-check"><input type="checkbox" id="lvCutline" /> 재단선</label>' +
            '<label class="lv-check" title="페이지 상단 여백에 SKU·품목명 풀네임·옵션을 크게 인쇄합니다(예비 스티커 1품목 1장에 적합)"><input type="checkbox" id="lvPageHeader" /> 상단 품목 헤더 (SKU·품목명)</label>' +
            (opt.lockBoundary ? '' : '<label class="lv-check"><input type="checkbox" id="lvBoundary" /> 품목 경계 구분 라벨</label>') +
          '</div>' +
          '<div class="lv-group"><div class="lv-total" id="lvTotal"></div></div>' +
          '<div class="lv-boundary-warn" id="lvBoundaryWarn" role="status" hidden></div>' +
          '<div class="lv-group" id="lvTocGroup">' +
            '<div class="lv-row"><div class="lv-label">품목 목차 (화면 전용)</div><span class="dim small" id="lvTocCount"></span></div>' +
            '<div class="lv-toc" id="lvToc"></div>' +
            '<div class="lv-hint">품목별 시작 쪽·칸입니다. 행을 누르면 그 쪽만 보여 주고, 인쇄에는 나오지 않습니다.</div></div>' +
        '</aside>' +
        '<div class="lv-stage" id="lvStage"><div class="lv-paper" id="lvPaper"></div></div>' +
      '</div>' +
      '<div class="lv-measure" id="lvMeasure" aria-hidden="true"></div>';
    doc.body.appendChild(root);
    paper = root.querySelector('#lvPaper');
    measure = root.querySelector('#lvMeasure');
    wire();
  }

  function $(sel) { return root.querySelector(sel); }

  function snapshot() {
    return { preset: state.preset, startSlot: state.startSlot, format: state.format, boundary: !!state.boundary, singleCellBoundary: !!state.singleCellBoundary, pageHeader: !!state.pageHeader, preview: !!opt.preview };
  }
  function notifyChange() {
    if (opt && typeof opt.onChange === 'function') { try { opt.onChange(snapshot()); } catch (e) {} }
  }

  function setBoundary(v) {
    state.boundary = !!v;
    saveSet();
    cache = new Map();
    syncControls();
    render();
  }

  function wire() {
    $('#lvPreset').addEventListener('change', (e) => {
      state.preset = e.target.value;
      state.startSlot = 1;
      const p = preset();
      if (p.exact) {
        state.format = 'qr';
        state.showName = false;
        state.showSku = false;
        state.cutline = false;
      }
      pageSel = '';
      cache = new Map();
      saveSet();
      syncControls();
      render();
      applyPageCss();
      notifyChange();
    });
    ['lvOffX', 'lvOffY'].forEach((id) => {
      $('#' + id).addEventListener('input', (e) => {
        const cur = offFor(state.preset);
        const v = clampOff(num(e.target.value, 0));
        if (id === 'lvOffX') setOffFor(state.preset, v, cur.y); else setOffFor(state.preset, cur.x, v);
        render();
      });
      $('#' + id).addEventListener('change', (e) => {
        const cur = offFor(state.preset);
        e.target.value = String(id === 'lvOffX' ? cur.x : cur.y);
      });
    });
    $('#lvOffReset').addEventListener('click', () => {
      setOffFor(state.preset, 0, 0);
      $('#lvOffX').value = '0';
      $('#lvOffY').value = '0';
      render();
    });
    $('#lvStartSlot').addEventListener('input', (e) => {
      const p = preset();
      if (!p.exact) return;
      state.startSlot = clampStartSlot(num(e.target.value, 1), p.cols * p.rows);
      render();
      notifyChange();
    });
    $('#lvStartReset').addEventListener('click', () => {
      state.startSlot = 1;
      $('#lvStartSlot').value = '1';
      render();
      notifyChange();
    });
    paper.addEventListener('click', (e) => {
      const p = preset();
      if (!p || !p.exact) return;
      const slot = e.target.closest('.label-slot');
      if (!slot) return;
      const pageEl = slot.closest('.label-page');
      if (!pageEl || pageEl.dataset.page !== '1') return;
      const idx = num(slot.dataset.cell, -1);
      if (idx < 0) return;
      state.startSlot = clampStartSlot(idx + 1, p.cols * p.rows);
      render();
      syncControls();
      notifyChange();
      toast(opt.preview ? (state.startSlot + '번 칸이 시작 칸입니다 · 미리보기라 기록되지 않습니다') : (state.startSlot + '번 칸부터 인쇄합니다'), 'ok', 1500);
    });
    ['lvShowSku', 'lvShowName', 'lvCutline', 'lvBoundary', 'lvPageHeader'].forEach((id) => {
      const el = $('#' + id);
      if (!el) return; // lockBoundary 모드에서는 경계 라벨 체크박스가 없다
      el.addEventListener('change', (e) => {
        const key = id === 'lvShowSku' ? 'showSku' : id === 'lvShowName' ? 'showName' : id === 'lvCutline' ? 'cutline' : id === 'lvPageHeader' ? 'pageHeader' : 'boundary';
        if (key === 'boundary') { setBoundary(e.target.checked); return; }
        state[key] = e.target.checked;
        saveSet();
        cache = new Map();
        render();
      });
    });
    const topBoundary = $('#lvBoundaryTop');
    if (topBoundary) topBoundary.addEventListener('change', (e) => setBoundary(e.target.checked));
    $('#lvFormat').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-format]');
      if (!b || state.format === b.dataset.format) return;
      state.format = b.dataset.format;
      cache = new Map();
      saveSet();
      syncControls();
      render();
      notifyChange();
    });
    // 특정 페이지만 인쇄 — 드롭다운 + 직접 입력(2, 2-3)
    $('#lvPageSel').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === '__custom') return;
      pageSel = v || '';
      const inp = $('#lvPageInput');
      if (inp) { inp.value = pageSel; inp.classList.remove('invalid'); }
      applyPageFilter();
    });
    const pageInp = $('#lvPageInput');
    pageInp.addEventListener('input', () => {
      const parsed = parsePageRange(pageInp.value, pageCount);
      if (parsed.valid) {
        pageInp.classList.remove('invalid');
        pageSel = parsed.all ? '' : parsed.normalized;
        applyPageFilter();
      } else {
        pageInp.classList.add('invalid');
      }
    });
    pageInp.addEventListener('change', () => {
      const parsed = parsePageRange(pageInp.value, pageCount);
      if (parsed.valid) {
        pageInp.classList.remove('invalid');
        pageSel = parsed.all ? '' : parsed.normalized;
        pageInp.value = pageSel;
        applyPageFilter();
      } else {
        toast('쪽 번호는 1~' + pageCount + ' 사이 숫자 또는 2-3 범위로 입력하세요', 'err', 2800);
        pageInp.value = pageSel;
        pageInp.classList.remove('invalid');
        pageInp.blur();
      }
    });
    pageInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); pageInp.blur(); }
    });
    $('#lvToc').addEventListener('click', (e) => {
      const b = e.target.closest('[data-toc-page]');
      if (!b) return;
      const pg = String(b.dataset.tocPage || '');
      if (!pg) return;
      pageSel = pg;
      const inp = $('#lvPageInput'); if (inp) { inp.value = pg; inp.classList.remove('invalid'); }
      applyPageFilter();
      const el = paper && paper.querySelector('.label-page[data-page="' + pg + '"]');
      if (el && el.scrollIntoView) { try { el.scrollIntoView({ block: 'start', inline: 'nearest' }); } catch (err) {} }
    });
    $('#lvPrint').addEventListener('click', () => {
      applyPageCss();
      fitBoundaries();
      const run = () => { try { window.print(); } catch (e) {} };
      if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(run).catch(run);
      else setTimeout(run, 30);
    });
    if (opt.onConfirm) {
      $('#lvConfirm').addEventListener('click', async () => {
        const btn = $('#lvConfirm');
        btn.disabled = true;
        try {
          const keepOpen = await opt.onConfirm();
          if (keepOpen !== false) close();
        } catch (err) {
          toast((err && err.message) || '처리에 실패했습니다', 'err', 3600);
          btn.disabled = false;
        }
      });
    }
    const nextBtn = $('#lvNext');
    if (nextBtn && typeof opt.onNext === 'function') {
      nextBtn.addEventListener('click', async () => {
        const myRoot = root;
        nextBtn.disabled = true;
        try {
          const keepOpen = await opt.onNext();
          if (keepOpen === false) { if (nextBtn) nextBtn.disabled = false; return; }
          if (root && root === myRoot) close();
        } catch (err) {
          toast((err && err.message) || '다음 배치를 열지 못했습니다', 'err', 3800);
          if (nextBtn) nextBtn.disabled = false;
        }
      });
    }
    $('#lvClose').addEventListener('click', close);
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    });
    // 창 resize 리스너는 인쇄기가 열릴 때마다 wire() 가 다시 불리므로 1회만 등록한다(중복 등록 방지)
    if (!resizeHandler) {
      resizeHandler = () => { if (root) fitPaper(); };
      window.addEventListener('resize', resizeHandler);
    }
  }

  function syncControls() {
    if (!root) return;
    root.querySelectorAll('#lvFormat button').forEach((b) => b.classList.toggle('on', b.dataset.format === state.format));
    $('#lvPreset').value = state.preset;
    $('#lvShowSku').checked = !!state.showSku;
    $('#lvShowName').checked = !!state.showName;
    $('#lvCutline').checked = !!state.cutline;
    const phEl = $('#lvPageHeader');
    if (phEl) phEl.checked = !!state.pageHeader;
    const bEl = $('#lvBoundary');
    if (bEl) bEl.checked = !!state.boundary;
    const bTop = $('#lvBoundaryTop');
    if (bTop) bTop.checked = !!state.boundary;
    const p = preset();
    $('#lvExactOpts').hidden = false;
    $('#lvStartOpts').hidden = !p.exact;
    $('#lvPageGroup').hidden = false;
    if (p.exact) {
      const startInput = $('#lvStartSlot');
      startInput.max = String(p.cols * p.rows);
      if (doc.activeElement !== startInput) startInput.value = String(clampStartSlot(state.startSlot, p.cols * p.rows));
    }
    const off = offFor(p.id);
    if (doc.activeElement !== $('#lvOffX')) $('#lvOffX').value = String(off.x);
    if (doc.activeElement !== $('#lvOffY')) $('#lvOffY').value = String(off.y);
  }

  function qrMarkup(text, compact) {
    const key = 'q' + (compact ? 'c' : '') + '|' + text;
    if (cache.has(key)) return cache.get(key);
    let out = '';
    try {
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      out = qr.createSvgTag({ cellSize: 4, margin: compact ? 8 : 16, scalable: true })
        .replace('preserveAspectRatio="xMinYMin meet"', 'preserveAspectRatio="xMidYMid meet"')
        .replace('<svg ', '<svg style="display:block;width:100%;height:100%;stroke:none" ');
    } catch (e) {
      out = '<span class="lbl-nocode">' + esc(text) + '</span>';
    }
    cache.set(key, out);
    return out;
  }

  function codeMarkup(text, size, barsMm, padMm) {
    const key = 'c|' + text + '|' + size.w.toFixed(1) + 'x' + size.h.toFixed(1) + '|' + barsMm.toFixed(1);
    if (cache.has(key)) return cache.get(key);
    let out = '';
    try {
      const svg = doc.createElementNS(SVG_NS, 'svg');
      measure.appendChild(svg);
      JsBarcode(svg, text, { format: 'CODE128', displayValue: false, margin: 0, width: 1, height: 20 });
      const natural = svg.getBBox().width || 1;
      const availMm = size.w - padMm * 2;
      const moduleW = Math.max(0.42, (availMm * PX_PER_MM) / natural);
      JsBarcode(svg, text, { format: 'CODE128', displayValue: false, margin: 0, width: moduleW, height: Math.max(10, barsMm * PX_PER_MM) });
      const w = parseFloat(svg.getAttribute('width')) || natural * moduleW;
      const h = parseFloat(svg.getAttribute('height')) || barsMm * PX_PER_MM;
      svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.setAttribute('style', 'display:block;height:100%;width:auto;max-width:100%;stroke:none');
      out = new XMLSerializer().serializeToString(svg);
      measure.removeChild(svg);
    } catch (e) {
      out = '<span class="lbl-nocode">' + esc(text) + '</span>';
    }
    cache.set(key, out);
    return out;
  }

  /* 개별 QR/Code 칸. 여백 보정은 .label-grid(칸 전체)에만 걸므로 여기 좌표에는 넣지 않는다. */
  function exactLabelHtml(r, size) {
    const plan = exactQrPlan(size, { showSku: state.showSku, showName: state.showName, nameText: r.name || '' });
    let tiny = '';
    plan.lines.forEach((l) => {
      const text = l.kind === 'sku' ? r.serial_no : (r.name || '');
      if (l.kind === 'name') {
        tiny += '<div class="lbl-tiny lbl-tiny-name" style="font-size:' + l.fontPt + 'pt;--name-lines:' + (l.maxLines || 1) + '">' + esc(text) + '</div>';
      } else {
        tiny += '<div class="lbl-tiny lbl-tiny-sku mono" style="font-size:' + l.fontPt + 'pt">' + esc(text) + '</div>';
      }
    });
    const cls = 'label exact ' + (state.format === 'qr' ? 'exact-qr' : 'exact-code');
    if (state.format === 'qr') {
      const totalH = plan.qrMm + plan.gap + plan.textH;
      const topEdge = Math.max(0.05, (size.h - totalH) / 2);
      const qrCy = topEdge + plan.qrMm / 2;
      const qrMove = 'transform:translate(calc(' + (size.w / 2).toFixed(2) + 'mm - 50%),calc(' + qrCy.toFixed(2) + 'mm - 50%))';
      const textTop = topEdge + plan.qrMm + plan.gap;
      return '<div class="' + cls + '">' +
        '<div class="lbl-qr-box" style="width:' + plan.qrMm.toFixed(2) + 'mm;height:' + plan.qrMm.toFixed(2) + 'mm;' + qrMove + '">' + qrMarkup(r.serial_no, true) + '</div>' +
        (tiny ? '<div class="lbl-texts" style="transform:translate(0,' + textTop.toFixed(2) + 'mm)">' + tiny + '</div>' : '') +
      '</div>';
    }
    const padMm = 0.6;
    const availW = size.w - padMm * 2;
    const bars = Math.max(3.5, size.h - 0.8 - (plan.lines.length ? plan.textH + 0.2 : 0));
    const totalH = bars + (plan.lines.length ? plan.gap + plan.textH : 0);
    const topEdge = Math.max(0.05, (size.h - totalH) / 2);
    const codeMove = 'transform:translate(' + padMm.toFixed(2) + 'mm,' + topEdge.toFixed(2) + 'mm)';
    const textTop = topEdge + bars + plan.gap;
    return '<div class="' + cls + '">' +
      '<div class="lbl-code" style="width:' + availW.toFixed(2) + 'mm;height:' + bars.toFixed(2) + 'mm;' + codeMove + '">' + codeMarkup(r.serial_no, { w: availW, h: bars }, bars, 0) + '</div>' +
      (tiny ? '<div class="lbl-texts" style="transform:translate(0,' + textTop.toFixed(2) + 'mm)">' + tiny + '</div>' : '') +
    '</div>';
  }

  function rollLabelHtml(r, size) {
    const padMm = size.w >= 48 ? 2.4 : 1.6;
    const box = 'width:' + size.w + 'mm;height:' + size.h + 'mm;padding:' + padMm + 'mm';
    if (r.boundary) {
      return '<div class="label no-cut" style="' + box + '">' +
        '<div class="lbl-sku" style="font-size:2.8mm">품목 경계</div>' +
        '<div class="lbl-name" style="font-size:4mm;--lines:2">' + esc(r.sku || '') + (r.count ? ' · 총 ' + r.count + '개' : '') + '</div>' +
        '<div class="lbl-name" style="font-size:2.8mm;--lines:3">' + esc(boundaryNameText(r)) + '</div>' +
      '</div>';
    }
    const text = r.serial_no;
    const fsSku = size.w >= 48 ? 3.0 : 2.4;
    const texts = '<div class="lbl-text" style="--fs-sku:' + fsSku.toFixed(2) + 'mm;--fs-name:' + (fsSku * 0.8).toFixed(2) + 'mm">' +
      '<div class="lbl-sku mono">' + esc(text) + '</div>' +
      (state.showName ? '<div class="lbl-name" style="--lines:2">' + esc(r.name || '') + '</div>' : '') +
    '</div>';
    if (state.format === 'qr') {
      const wide = size.w / size.h >= 1.45;
      const qrMm = wide ? Math.min(size.h - padMm * 2, size.w * 0.42) : Math.min(size.w - padMm * 2, size.h * 0.55);
      return '<div class="label lbl-qr' + (wide ? ' wide' : '') + '" style="' + box + '">' +
        '<div class="lbl-qr-box" style="width:' + Math.max(6, qrMm).toFixed(2) + 'mm;height:' + Math.max(6, qrMm).toFixed(2) + 'mm">' + qrMarkup(r.serial_no) + '</div>' + texts + '</div>';
    }
    let bars = size.h - padMm * 2 - fsSku * 1.4 - (state.showName ? fsSku * 1.0 : 0);
    bars = Math.max(4, Math.min(bars, size.h * 0.6));
    return '<div class="label lbl-code128" style="' + box + '">' +
      '<div class="lbl-code" style="height:' + bars.toFixed(2) + 'mm">' + codeMarkup(r.serial_no, size, bars, padMm) + '</div>' + texts + '</div>';
  }

  function boundaryExactHtml(r, size) {
    const plan = r.boundaryPlan || planBoundaryLabel(r, { w: size.w, h: size.h, gapX: 2, canMerge: true });
    const part = r.boundaryPart || 0;
    const isMerge = plan.mode === 'merge';
    const wCss = isMerge ? ('width:' + plan.widthMm.toFixed(2) + 'mm;') : 'width:100%;';
    const style = wCss + 'height:' + size.h.toFixed(2) + 'mm;' +
      '--bd-name:' + plan.namePt + 'pt;--bd-sku:' + plan.skuPt + 'pt;--bd-count:' + plan.countPt + 'pt;--bd-tag:' + plan.tagPt + 'pt;';
    let tagText = '';
    if (isMerge) tagText = '품목 경계';
    else if (plan.mode === 'continue') tagText = '품목 경계 ' + part + '/2';
    const nameText = (plan.mode === 'continue' && plan.parts && plan.parts[part - 1]) ? plan.parts[part - 1].namePart : plan.name;
    const showCount = !(plan.mode === 'continue' && part === 2);
    return '<div class="lbl-boundary' + (isMerge ? ' bd-merge' : '') + (plan.mode === 'continue' ? ' bd-cont' : '') + '"' +
      ' data-name-pt="' + plan.namePt + '" data-sku-pt="' + plan.skuPt + '" data-count-pt="' + plan.countPt + '" data-h-mm="' + size.h + '" style="' + style + '">' +
      (tagText ? '<div class="lbl-bd-tag">' + esc(tagText) + '</div>' : '') +
      '<div class="lbl-bd-sku mono">' + esc(plan.sku || r.sku || '') + '</div>' +
      '<div class="lbl-bd-name">' + esc(nameText) + '</div>' +
      (showCount ? '<div class="lbl-bd-count">' + esc(plan.countText || '') + '</div>' : '') +
    '</div>';
  }

  function pageHeaderHtml(pg, p) {
    const groups = pageHeaderGroups(pg.items);
    if (!groups.length) return '';
    const t = pageHeaderText(groups);
    const padX = p.padX != null ? p.padX : 8;
    const widthMm = p.w - padX * 2;
    const topMm = 0.9;
    const heightMm = Math.max(4, (p.padY != null ? p.padY : 9.5) - topMm - 1.2);
    const plan = planPageHeader(t, widthMm, heightMm);
    return '<div class="page-header" data-sku="' + esc(t.sku) + '" data-pt="' + plan.pt + '" style="left:' + padX + 'mm;right:' + padX + 'mm;top:' + topMm + 'mm;height:' + heightMm.toFixed(2) + 'mm;--ph-pt:' + plan.pt + 'pt">' +
      plan.lines.map((ln, i) => '<div class="ph-line' + (i === 0 ? ' ph-main' : '') + '">' + esc(ln) + '</div>').join('') +
      '</div>';
  }

  function exactPageHtml(pg, p, pageCls, pageStyle, pageIndex, pageCountAll, gridStyle) {
    const count = p.cols * p.rows;
    const pickable = pageIndex === 0;
    const size = { w: p.cellW, h: p.cellH };
    const slots = [];
    for (let idx = 0; idx < count; idx++) {
      const pos = exactSlotRect(p, idx);
      const style = 'transform:translate(' + pos.left.toFixed(2) + 'mm,' + pos.top.toFixed(2) + 'mm);width:' + pos.width + 'mm;height:' + pos.height + 'mm' + (p.radius ? ';--cell-r:' + p.radius + 'mm' : '');
      const skipped = pickable && idx < pg.start;
      const r = idx >= pg.start ? pg.items[idx - pg.start] : null;
      let cls = 'label-slot ';
      let content = '';
      if (!r) {
        cls += skipped ? 'skipped' : (pickable && idx === pg.start ? 'empty start' : 'empty');
      } else if (r.boundaryCovered) {
        cls += 'boundary-covered';
      } else if (r.boundary) {
        cls += 'filled boundary-slot' + (r.boundarySpan === 2 ? ' bd-span2' : '') + (pickable && idx === pg.start ? ' start' : '');
        content = boundaryExactHtml(r, size);
      } else {
        cls += 'filled' + (pickable && idx === pg.start ? ' start' : '');
        content = exactLabelHtml(r, size);
      }
      slots.push('<div class="' + cls + '" data-cell="' + idx + '" style="' + style + '">' + content + '</div>');
    }
    return '<div class="' + pageCls + (pickable ? ' pickable' : '') + '" data-page="' + (pageIndex + 1) + '" style="' + pageStyle + '">' +
      '<span class="page-tag">' + (pageIndex + 1) + ' / ' + pageCountAll + '쪽' + (pickable && pg.start ? ' · ' + (pg.start + 1) + '번 칸부터' : '') + '</span>' +
      (state.pageHeader ? pageHeaderHtml(pg, p) : '') +
      '<div class="label-grid" style="' + gridStyle + '">' + slots.join('') + '</div></div>';
  }

  /* 경계 칸 내용이 실제 폰트로 칸 밖으로 넘치면 글자 크기를 조금씩 줄여 잘림을 없앤다. */
  function fitBoundaries() {
    if (!paper) return;
    const pages = Array.from(paper.querySelectorAll('.label-page'));
    pages.forEach((pg) => pg.classList.remove('lv-page-off'));
    paper.classList.remove('page-filtered');
    paper.querySelectorAll('.lbl-boundary').forEach((box) => {
      let namePt = parseFloat(box.dataset.namePt || '5') || 5;
      let skuPt = parseFloat(box.dataset.skuPt || '4.4') || 4.4;
      let countPt = parseFloat(box.dataset.countPt || '4.4') || 4.4;
      const hMm = parseFloat(box.dataset.hMm || '12') || 12;
      const rectH = box.getBoundingClientRect().height;
      const pxPerMm = rectH > 0 ? rectH / hMm : PX_PER_MM;
      const tol = Math.max(0.4, pxPerMm * 0.18);
      let guard = 0;
      while (guard++ < 48 && box.scrollHeight > box.clientHeight + tol && namePt > 2.8) {
        namePt = Math.round((namePt - 0.15) * 100) / 100;
        skuPt = Math.max(3.0, Math.round((skuPt - 0.08) * 100) / 100);
        countPt = Math.max(3.0, Math.round((countPt - 0.08) * 100) / 100);
        box.style.setProperty('--bd-name', namePt + 'pt');
        box.style.setProperty('--bd-sku', skuPt + 'pt');
        box.style.setProperty('--bd-count', countPt + 'pt');
      }
      box.dataset.fitPt = String(namePt);
    });
    applyPageFilter();
  }

  function currentPageParse() {
    const parsed = parsePageRange(pageSel, pageCount);
    if (parsed.valid) return parsed;
    return { valid: true, all: true, pages: [], normalized: '' };
  }

  function applyPageFilter() {
    if (!paper) return;
    const parsed = currentPageParse();
    pageSel = parsed.all ? '' : parsed.normalized;
    const pages = Array.from(paper.querySelectorAll('.label-page'));
    const on = new Set(parsed.all ? [] : parsed.pages);
    let lastOn = null;
    pages.forEach((pg, i) => {
      const n = i + 1;
      const off = !parsed.all && !on.has(n);
      pg.classList.toggle('lv-page-off', off);
      pg.classList.remove('lv-last-on');
      if (!off) lastOn = pg;
    });
    if (lastOn) lastOn.classList.add('lv-last-on');
    paper.classList.toggle('page-filtered', !parsed.all);
    const sel = $('#lvPageSel');
    if (sel) {
      // 직접 입력한 범위(2-3 등)도 드롭다운에 '__custom' 항목이 생기도록 선택지를 다시 맞춘다.
      syncPageControls(true);
      sel.value = parsed.all ? '' : (parsed.pages.length === 1 ? String(parsed.pages[0]) : '__custom');
    }
    const ph = $('#lvPageHint');
    if (ph) ph.textContent = parsed.all ? (pageCount + '쪽 전체') : (pageSel + '쪽만');
    root.querySelectorAll('.lv-toc-row').forEach((b) => {
      b.classList.toggle('on', !parsed.all && parsed.pages.length === 1 && b.dataset.tocPage === String(parsed.pages[0]));
    });
    updateCountText();
  }

  function syncPageControls(keepInput) {
    if (!root) return;
    const sel = $('#lvPageSel');
    const inp = $('#lvPageInput');
    if (!sel) return;
    const parsed = currentPageParse();
    let html = '<option value="">전체 페이지 (' + pageCount + '쪽)</option>';
    const pageSkus = {};
    toc.forEach((t) => { if (!pageSkus[t.page] && t.page >= 1 && t.page <= pageCount) pageSkus[t.page] = t.sku; });
    if (pageCount <= 60) {
      for (let i = 1; i <= pageCount; i++) {
        const extra = pageSkus[i] ? (' — ' + esc(pageSkus[i])) : '';
        html += '<option value="' + i + '">' + i + '쪽' + extra + '</option>';
      }
    }
    if (!parsed.all && parsed.pages.length !== 1) html += '<option value="__custom">직접 입력: ' + esc(parsed.normalized) + '</option>';
    sel.innerHTML = html;
    let val = '';
    if (!parsed.all) {
      if (parsed.pages.length === 1) val = String(parsed.pages[0]);
      else val = '__custom';
    }
    sel.value = val;
    if (inp && !keepInput) {
      inp.value = parsed.all ? '' : parsed.normalized;
      inp.classList.remove('invalid');
    }
  }

  function renderToc() {
    const wrap = $('#lvToc');
    if (!wrap) return;
    const list = toc || [];
    const cnt = $('#lvTocCount');
    if (cnt) cnt.textContent = list.length + '품목';
    if (!list.length) { wrap.innerHTML = '<div class="dim small" style="padding:8px">표시할 품목이 없습니다</div>'; return; }
    const LIMIT = 80;
    wrap.innerHTML = list.slice(0, LIMIT).map((t) =>
      '<button type="button" class="lv-toc-row" data-toc-page="' + t.page + '" title="' + esc(t.name) + '">' +
        '<span class="t-pos mono">' + t.page + '쪽 ' + t.cell + '칸</span>' +
        '<span class="t-sku mono">' + esc(t.sku) + '</span>' +
        '<span class="t-name">' + esc(t.name) + '</span>' +
        '<span class="t-count mono">' + t.count + '개</span>' +
      '</button>').join('') +
      (list.length > LIMIT ? '<div class="dim small" style="padding:6px 8px">외 ' + (list.length - LIMIT) + '품목</div>' : '');
  }

  function updateCountText() {
    if (!root) return;
    const el = $('#lvCount');
    if (!el) return;
    let txt = meta.labels + '매' + (meta.bdLabels ? ' (+구분 ' + meta.bdSlots + '칸)' : '') + ' · ' + meta.pages + '쪽';
    if (meta.start) txt += ' · ' + (meta.start + 1) + '번 칸부터';
    if (pageSel) txt += ' · ' + pageSel + '쪽만 인쇄';
    el.textContent = txt;
  }

  function render() {
    if (!root) return;
    const p = preset();
    const baseSeq = buildLabelSequence(rows, { boundary: state.boundary, singleCellBoundary: state.singleCellBoundary });
    const finalRows = p.exact ? layoutExactSequence(baseSeq, p, state.startSlot, { singleCellBoundary: state.singleCellBoundary }) : baseSeq;
    const pages = buildLabelPages(finalRows, p, state.startSlot);
    pageCount = pages.length;
    let parsed = parsePageRange(pageSel, pageCount);
    if (!parsed.valid) parsed = parsePageRange('', pageCount);
    pageSel = parsed.all ? '' : parsed.normalized;
    const off = offFor(p.id);
    const gridStyle = 'transform:translate(' + off.x.toFixed(2) + 'mm,' + off.y.toFixed(2) + 'mm)';
    const pageStyleExact = 'width:' + p.w + 'mm;height:' + p.h + 'mm;padding:0;position:relative';
    const pageStyleRoll = 'width:' + p.w + 'mm;height:' + p.h + 'mm;padding:0;gap:0';
    const pageCls = 'label-page' + (p.exact ? ' exact' + (state.cutline ? ' cut' : '') : '');
    if (pages.length) {
      if (p.exact) {
        paper.innerHTML = pages.map((pg, i) => exactPageHtml(pg, p, pageCls, pageStyleExact, i, pages.length, gridStyle)).join('');
      } else {
        const size = { w: Math.round((p.w - 0.4) * 10) / 10, h: Math.round((p.h - 0.4) * 10) / 10 };
        paper.innerHTML = pages.map((pg, i) =>
          '<div class="' + pageCls + '" style="' + pageStyleRoll + '"><span class="page-tag">' + (i + 1) + ' / ' + pages.length + '쪽</span>' +
          '<div class="label-grid" style="' + gridStyle + '">' + rollLabelHtml(pg.items[0], size) + '</div></div>'
        ).join('');
      }
    } else {
      paper.innerHTML = '<div class="lv-empty">인쇄할 고유번호가 없습니다</div>';
    }
    toc = buildLabelToc(finalRows, p, state.startSlot);
    const warnEl = $('#lvBoundaryWarn');
    if (warnEl) {
      const warning = boundaryShiftWarning(baseSeq, p, state.boundary);
      warnEl.hidden = !warning;
      warnEl.textContent = warning;
    }
    const labels = finalRows.filter((r) => r && !r.boundary && !r.boundaryCovered).length;
    const bdSlots = finalRows.filter((r) => r && (r.boundary || r.boundaryCovered)).length;
    const bdLabels = finalRows.filter((r) => r && r.boundary && r.boundaryPart !== 2).length;
    meta = { labels, bdLabels, bdSlots, pages: pages.length, start: pages.length && p.exact ? (pages[0].start || 0) : 0 };
    updateCountText();
    $('#lvSizeHint').textContent = p.kind === 'roll'
      ? '한 장에 한 매. 인쇄 대화상자에서 용지 ' + p.w + ' × ' + p.h + 'mm, 여백 없음, 배율 100%로 맞추세요.'
      : '스티커 ' + p.cellW + ' × ' + p.cellH + 'mm, A4 한 장에 ' + p.cols + '열 × ' + p.rows + '행 = ' + (p.cols * p.rows) + '칸. 인쇄 대화상자에서 A4, 배율 100%, 여백 없음으로 맞추세요. 경계(구분) 칸은 옅은 노란 바탕·진한 테두리로 표시됩니다.';
    $('#lvTotal').innerHTML = '총 <b>' + labels + '</b>매' + (bdLabels ? ' + 구분 라벨 <b>' + bdLabels + '</b>칸' : '');
    const note = $('#lvStartNote');
    if (note) {
      if (p.exact && pages.length) {
        const per = p.cols * p.rows;
        const start = pages[0].start;
        const firstCount = pages[0].items.length;
        let txt = start
          ? '<b>' + start + '</b>칸 비움 · <b>' + (start + 1) + '</b>번 칸부터 <b>' + firstCount + '</b>칸'
          : '<b>1</b>번 칸부터 <b>' + firstCount + '</b>칸';
        if (pages.length > 1) txt += ' · 다음 쪽부터 1번 칸부터 <b>' + (finalRows.length - firstCount) + '</b>칸';
        note.innerHTML = txt;
      } else note.innerHTML = '';
    }
    syncPageControls();
    renderToc();
    fitPaper();
    if (pages.length) fitBoundaries(); else applyPageFilter();
  }

  function fitPaper() {
    if (!paper) return;
    const stage = root.querySelector('#lvStage');
    if (!stage) return;
    const pagePx = preset().w * PX_PER_MM + 2;
    const avail = stage.clientWidth - 34;
    const z = pagePx > avail ? Math.max(0.32, avail / pagePx) : 1;
    paper.style.setProperty('--paper-zoom', z === 1 ? '1' : z.toFixed(3));
  }

  function applyPageCss() {
    const p = preset();
    const css = p.exact || p.kind === 'roll'
      ? '@page { size: ' + p.w + 'mm ' + p.h + 'mm; margin: 0; }'
      : '@page { size: A4 portrait; margin: 10mm; }';
    if (!printStyle) {
      printStyle = doc.getElementById('labelPageCss');
      if (!printStyle) {
        printStyle = doc.createElement('style');
        printStyle.id = 'labelPageCss';
        doc.head.appendChild(printStyle);
      }
    }
    printStyle.textContent = css;
  }

  function close() {
    const prevOpt = opt || {};
    const info = root ? snapshot() : null;
    if (printStyle && printStyle.parentNode) printStyle.parentNode.removeChild(printStyle);
    printStyle = null;
    cache = new Map();
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = null; paper = null; measure = null;
    pageSel = ''; pageCount = 0; toc = []; meta = { labels: 0, bdLabels: 0, bdSlots: 0, pages: 0, start: 0 };
    doc.body.classList.remove('label-open');
    opt = {};
    if (info && typeof prevOpt.onClose === 'function') { try { prevOpt.onClose(info); } catch (e) {} }
  }

  /* open(rows, options)
     rows: [{serial_no, sku, name, product, option}]
     options: { preset, format, startSlot, title, onConfirm, confirmText, lockBoundary, boundary,
                nextLabel, nextText, onNext, preview, onClose, onChange } */
  function open(list, options) {
    if (!list || !list.length) { toast('인쇄할 고유번호가 없습니다', 'err'); return; }
    close();
    opt = options || {};
    readSet();
    if (opt.preset) state.preset = opt.preset;
    if (opt.format) state.format = opt.format;
    if (opt.startSlot) state.startSlot = clampStartSlot(opt.startSlot, 999);
    if (opt.boundary != null) state.boundary = !!opt.boundary;
    if (opt.lockBoundary && opt.boundary === undefined) state.boundary = true;
    if (opt.pageHeader != null) state.pageHeader = !!opt.pageHeader;
    state.singleCellBoundary = !!opt.singleCellBoundary;
    if (!PRESET_IDS.includes(state.preset)) state.preset = DEFAULT_SET.preset;
    const p = preset();
    if (p.exact && !opt.format) state.format = 'qr';
    if (!p.exact && !opt.format && state.format === 'qr' && state.preset.startsWith('THERMAL') && !readSetForced()) state.format = 'code128';
    rows = list.map((r) => ({
      serial_no: r.serial_no, sku: r.sku || '', name: r.name || '',
      product: r.product || '', option: r.option || ''
    }));
    pageSel = '';
    build();
    syncControls();
    applyPageCss();
    render();
    doc.body.classList.add('label-open');
    requestAnimationFrame(fitPaper);
    if (doc.fonts && doc.fonts.ready) {
      doc.fonts.ready.then(() => { if (root) { fitBoundaries(); fitPaper(); } }).catch(() => {});
    }
    return root;
  }

  function readSetForced() {
    try { return !!JSON.parse(localStorage.getItem(SET_KEY) || '{}').format; } catch (e) { return false; }
  }

  return { open, close };
}
