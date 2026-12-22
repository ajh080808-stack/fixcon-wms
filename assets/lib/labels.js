/* 픽스콘 고유번호 라벨 인쇄 — 아이라벨 880(280칸) / CL923(230칸) / 열전사 40×20·50×30·60×40.

   analo-wms labels.js 의 도면·인쇄 구조를 고유번호(FC…) 라벨용으로 옮겼다.
   - exact 규격(아이라벨)은 CSS 그리드 대신 칸마다 도면 좌표(mm)로 절대 배치해 누적 오차를 없앤다.
     위치는 transform:translate 로 잡는다(Chromium 인쇄 반올림 오차 회피).
   - 시작 칸(빈 칸 이어찍기), 0.2mm 위치 미세 보정(규격별 localStorage 기억),
     품목 경계 구분 라벨 옵션(SKU 가 바뀌는 첫 칸에 이름표 한 칸).
   - 12×12mm 칸은 기본이 QR(2D). 열전사 롤은 Code128 + 글자 병행 가능.
    - [인쇄 완료 확인] 은 호출자(onConfirm)가 fc_label_batch_confirm 등을 호출해 처리한다.
   - preview: true 로 열면 샘플 고유번호로 도면·칸 선택만 보여 준다(기록·확인 버튼 없음).
     닫을 때 onClose({ preset, startSlot, format, preview }) 로 고른 값을 돌려준다. */

const SVG_NS = 'http://www.w3.org/2000/svg';
const PX_PER_MM = 96 / 25.4;
export const MAX_LABELS = 2000; // 재고 일괄 발급(006) 단일 배치 최대 2,000장과 동일(fc_label_batch_create 일반 배치는 800장 유지)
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
  startSlot: 1
};

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function num(v, fallback) {
  const n = Number(v);
  return isFinite(n) ? n : fallback;
}
function clampOff(v) {
  return Math.max(-5, Math.min(5, Math.round(num(v, 0) * 10) / 10));
}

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

export function exactQrPlan(size, opts) {
  const small = Math.min(size.w, size.h) <= 13;
  const showSku = !!(opts && opts.showSku);
  const showName = !!(opts && opts.showName);
  const both = showSku && showName;
  const lines = [];
  if (showSku) lines.push({ kind: 'sku', fontPt: small ? (both ? 3.6 : 4.3) : (both ? 4.6 : 5.4) });
  if (showName) lines.push({ kind: 'name', fontPt: small ? (both ? 3.2 : 3.7) : (both ? 4.2 : 5.0) });
  const PT_MM = 25.4 / 72;
  let textH = 0;
  lines.forEach((l, i) => {
    l.heightMm = Math.round(l.fontPt * PT_MM * 1.12 * 100) / 100;
    textH += l.heightMm + (i ? 0.05 : 0);
  });
  const edge = lines.length ? 0.3 : 0.9;
  const gap = lines.length ? 0.2 : 0;
  const maxQr = Math.min(size.w - 1.8, size.h - 1.8, 10.2);
  let fit = size.h - edge * 2 - gap - textH;
  if (lines.length) fit -= 0.1;
  const qrMm = Math.max(5, Math.floor(Math.min(maxQr, fit) * 20) / 20);
  return { qrMm, gap, edge, lines, textH: Math.round(textH * 100) / 100 };
}

/* 라벨 순서 만들기. boundary=true 이면 SKU 가 바뀌는 첫 자리에 '품목 경계 구분 라벨' 한 칸을 끼운다.
   상한(MAX_LABELS=2000)은 구분 라벨 칸을 뺀 실제 라벨 수 기준이라, 구분 칸이 끼어도 마지막 라벨이 잘리지 않는다. */
export function buildLabelSequence(rows, opts) {
  const withBoundary = !!(opts && opts.boundary);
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
      out.push({ boundary: true, sku, count: 0, name: r.name || '' });
      prevSku = sku;
    }
    groupCount += 1;
    labelCount += 1;
    out.push({ ...r, boundary: false });
  }
  flushCount();
  return out;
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
  let state = { ...DEFAULT_SET };
  let offsets = {};
  let rows = [];
  let opt = {};
  let cache = new Map();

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
            '<div class="lv-row"><div class="lv-label">위치 미세 보정 (mm)</div><button class="btn small ghost" type="button" id="lvOffReset">0으로</button></div>' +
            '<div class="lv-grid2">' +
              '<label class="field"><span>가로</span><input class="input mono" id="lvOffX" type="number" step="0.2" min="-5" max="5" value="0" /></label>' +
              '<label class="field"><span>세로</span><input class="input mono" id="lvOffY" type="number" step="0.2" min="-5" max="5" value="0" /></label>' +
            '</div>' +
            '<div class="lv-hint">프린터가 종이를 조금 밀 때만. 양수면 오른쪽·아래로 밀립니다. 보정은 QR·글자에만 적용됩니다.</div></div>' +
          '<div class="lv-group" id="lvStartOpts">' +
            '<div class="lv-row"><div class="lv-label">시작 칸</div><button class="btn small ghost" type="button" id="lvStartReset">1번 칸으로</button></div>' +
            '<label class="field"><span>시작 칸 번호 (앞 칸 건너뛰기)</span><input class="input mono" id="lvStartSlot" type="number" step="1" min="1" value="1" /></label>' +
            '<div class="lv-start-note" id="lvStartNote"></div></div>' +
          '<div class="lv-group">' +
            '<label class="lv-check"><input type="checkbox" id="lvShowSku" /> 고유번호 글자 표시</label>' +
            '<label class="lv-check"><input type="checkbox" id="lvShowName" /> 품목명 표시</label>' +
            '<label class="lv-check"><input type="checkbox" id="lvCutline" /> 재단선</label>' +
            (opt.lockBoundary ? '' : '<label class="lv-check"><input type="checkbox" id="lvBoundary" /> 품목 경계 구분 라벨</label>') +
          '</div>' +
          '<div class="lv-group"><div class="lv-total" id="lvTotal"></div></div>' +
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
    return { preset: state.preset, startSlot: state.startSlot, format: state.format, preview: !!opt.preview };
  }
  function notifyChange() {
    if (opt && typeof opt.onChange === 'function') { try { opt.onChange(snapshot()); } catch (e) {} }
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
    ['lvShowSku', 'lvShowName', 'lvCutline', 'lvBoundary'].forEach((id) => {
      const el = $('#' + id);
      if (!el) return; // lockBoundary 모드에서는 경계 라벨 체크박스가 없다
      el.addEventListener('change', (e) => {
        const key = id === 'lvShowSku' ? 'showSku' : id === 'lvShowName' ? 'showName' : id === 'lvCutline' ? 'cutline' : 'boundary';
        state[key] = e.target.checked;
        saveSet();
        cache = new Map();
        render();
      });
    });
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
    $('#lvPrint').addEventListener('click', () => {
      applyPageCss();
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
    $('#lvClose').addEventListener('click', close);
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    });
    window.addEventListener('resize', () => { if (root) fitPaper(); });
  }

  function syncControls() {
    if (!root) return;
    root.querySelectorAll('#lvFormat button').forEach((b) => b.classList.toggle('on', b.dataset.format === state.format));
    $('#lvPreset').value = state.preset;
    $('#lvShowSku').checked = !!state.showSku;
    $('#lvShowName').checked = !!state.showName;
    $('#lvCutline').checked = !!state.cutline;
    const bEl = $('#lvBoundary');
    if (bEl) bEl.checked = !!state.boundary;
    const p = preset();
    $('#lvExactOpts').hidden = !p.exact;
    $('#lvStartOpts').hidden = !p.exact;
    if (p.exact) {
      const startInput = $('#lvStartSlot');
      startInput.max = String(p.cols * p.rows);
      if (doc.activeElement !== startInput) startInput.value = String(clampStartSlot(state.startSlot, p.cols * p.rows));
    }
    const off = p.exact ? offFor(p.id) : { x: 0, y: 0 };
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

  function exactLabelHtml(r, size) {
    const off = offFor(state.preset);
    const ox = off.x.toFixed(2) + 'mm';
    const oy = off.y.toFixed(2) + 'mm';
    const plan = exactQrPlan(size, { showSku: state.showSku, showName: state.showName });
    let tiny = '';
    plan.lines.forEach((l) => {
      const text = l.kind === 'sku' ? r.serial_no : (r.name || '');
      tiny += '<div class="lbl-tiny ' + (l.kind === 'sku' ? 'lbl-tiny-sku mono' : 'lbl-tiny-name') + '" style="font-size:' + l.fontPt + 'pt">' + esc(text) + '</div>';
    });
    const cls = 'label exact ' + (state.format === 'qr' ? 'exact-qr' : 'exact-code');
    if (state.format === 'qr') {
      const totalH = plan.qrMm + plan.gap + plan.textH;
      const topEdge = (size.h - totalH) / 2;
      const qrCy = topEdge + plan.qrMm / 2;
      const qrMove = 'transform:translate(calc(' + (size.w / 2).toFixed(2) + 'mm - 50% + ' + ox + '),calc(' + qrCy.toFixed(2) + 'mm - 50% + ' + oy + '))';
      const textTop = topEdge + plan.qrMm + plan.gap;
      return '<div class="' + cls + '">' +
        '<div class="lbl-qr-box" style="width:' + plan.qrMm.toFixed(2) + 'mm;height:' + plan.qrMm.toFixed(2) + 'mm;' + qrMove + '">' + qrMarkup(r.serial_no, true) + '</div>' +
        (tiny ? '<div class="lbl-texts" style="transform:translate(' + ox + ',' + (textTop + off.y).toFixed(2) + 'mm)">' + tiny + '</div>' : '') +
      '</div>';
    }
    const padMm = 0.6;
    const availW = size.w - padMm * 2;
    const bars = Math.max(3.5, size.h - 0.8 - (plan.lines.length ? plan.textH + 0.2 : 0));
    const totalH = bars + (plan.lines.length ? plan.gap + plan.textH : 0);
    const topEdge = (size.h - totalH) / 2;
    const codeMove = 'transform:translate(calc(' + padMm.toFixed(2) + 'mm + ' + ox + '),calc(' + topEdge.toFixed(2) + 'mm + ' + oy + '))';
    const textTop = topEdge + bars + plan.gap;
    return '<div class="' + cls + '">' +
      '<div class="lbl-code" style="width:' + availW.toFixed(2) + 'mm;height:' + bars.toFixed(2) + 'mm;' + codeMove + '">' + codeMarkup(r.serial_no, { w: availW, h: bars }, bars, 0) + '</div>' +
      (tiny ? '<div class="lbl-texts" style="transform:translate(' + ox + ',' + (textTop + off.y).toFixed(2) + 'mm)">' + tiny + '</div>' : '') +
    '</div>';
  }

  function rollLabelHtml(r, size) {
    const text = r.boundary ? (r.sku || '') : r.serial_no;
    const padMm = size.w >= 48 ? 2.4 : 1.6;
    const box = 'width:' + size.w + 'mm;height:' + size.h + 'mm;padding:' + padMm + 'mm';
    if (r.boundary) {
      return '<div class="label no-cut" style="' + box + '">' +
        '<div class="lbl-sku" style="font-size:2.8mm">품목 경계</div>' +
        '<div class="lbl-name" style="font-size:4mm;--lines:2">' + esc(r.sku || '') + (r.count ? ' · ' + r.count + '매' : '') + '</div>' +
        '<div class="lbl-name" style="font-size:2.6mm;--lines:1">' + esc(r.name || '') + '</div>' +
      '</div>';
    }
    const fsSku = size.w >= 48 ? 3.0 : 2.4;
    const texts = '<div class="lbl-text" style="--fs-sku:' + fsSku.toFixed(2) + 'mm;--fs-name:' + (fsSku * 0.8).toFixed(2) + 'mm">' +
      '<div class="lbl-sku mono">' + esc(r.serial_no) + '</div>' +
      (state.showName ? '<div class="lbl-name" style="--lines:1">' + esc(r.name || '') + '</div>' : '') +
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

  function exactPageHtml(pg, p, pageCls, pageStyle, pageIndex, pageCount) {
    const count = p.cols * p.rows;
    const pickable = pageIndex === 0;
    const size = { w: p.cellW, h: p.cellH };
    const slots = [];
    for (let idx = 0; idx < count; idx++) {
      const pos = exactSlotRect(p, idx);
      const style = 'transform:translate(' + pos.left.toFixed(2) + 'mm,' + pos.top.toFixed(2) + 'mm);width:' + pos.width + 'mm;height:' + pos.height + 'mm' + (p.radius ? ';--cell-r:' + p.radius + 'mm' : '');
      const skipped = pickable && idx < pg.start;
      const r = idx >= pg.start ? pg.items[idx - pg.start] : null;
      let cls = 'label-slot ' + (skipped ? 'skipped' : r ? 'filled' : (pickable && idx === pg.start ? 'empty start' : 'empty'));
      if (r) cls = 'label-slot filled' + (pickable && idx === pg.start ? ' start' : '');
      slots.push(r
        ? '<div class="' + cls + '" data-cell="' + idx + '" style="' + style + '">' + (r.boundary ? boundaryExactHtml(r) : exactLabelHtml(r, size)) + '</div>'
        : '<div class="' + cls + '" data-cell="' + idx + '" style="' + style + '"></div>');
    }
    return '<div class="' + pageCls + (pickable ? ' pickable' : '') + '" data-page="' + (pageIndex + 1) + '" style="' + pageStyle + '">' +
      '<span class="page-tag">' + (pageIndex + 1) + ' / ' + pageCount + '쪽' + (pickable && pg.start ? ' · ' + (pg.start + 1) + '번 칸부터' : '') + '</span>' + slots.join('') + '</div>';
  }

  function boundaryExactHtml(r) {
    return '<div class="label exact">' +
      '<div class="lbl-texts" style="transform:translate(0.3mm,0.4mm);text-align:center">' +
        '<div class="lbl-tiny" style="font-size:3.4pt;line-height:1.15">품목 경계</div>' +
        '<div class="lbl-tiny mono" style="font-size:3.4pt;line-height:1.15">' + esc(r.sku || '') + '</div>' +
        '<div class="lbl-tiny" style="font-size:3pt;line-height:1.15">' + (r.count || 0) + '매</div>' +
      '</div></div>';
  }

  function render() {
    if (!root) return;
    const p = preset();
    const finalRows = buildLabelSequence(rows, { boundary: state.boundary });
    const total = finalRows.length;
    const pages = buildLabelPages(finalRows, p, state.startSlot);
    const pageStyleExact = 'width:' + p.w + 'mm;height:' + p.h + 'mm;padding:0;position:relative';
    const pageStyleRoll = 'width:' + p.w + 'mm;height:' + p.h + 'mm;padding:0;gap:0';
    const pageCls = 'label-page' + (p.exact ? ' exact' + (state.cutline ? ' cut' : '') : '');
    if (pages.length) {
      if (p.exact) {
        paper.innerHTML = pages.map((pg, i) => exactPageHtml(pg, p, pageCls, pageStyleExact, i, pages.length)).join('');
      } else {
        const size = { w: Math.round((p.w - 0.4) * 10) / 10, h: Math.round((p.h - 0.4) * 10) / 10 };
        paper.innerHTML = pages.map((pg, i) =>
          '<div class="' + pageCls + '" style="' + pageStyleRoll + '"><span class="page-tag">' + (i + 1) + ' / ' + pages.length + '쪽</span>' +
          rollLabelHtml(pg.items[0], size) + '</div>'
        ).join('');
      }
    } else {
      paper.innerHTML = '<div class="lv-empty">인쇄할 고유번호가 없습니다</div>';
    }
    const labels = finalRows.filter((r) => !r.boundary).length;
    const boundaries = total - labels;
    $('#lvCount').textContent = labels + '매' + (boundaries ? ' (+구분 ' + boundaries + '칸)' : '') + ' · ' + pages.length + '쪽' +
      (p.exact && pages.length && pages[0].start ? ' · ' + (pages[0].start + 1) + '번 칸부터' : '');
    $('#lvSizeHint').textContent = p.kind === 'roll'
      ? '한 장에 한 매. 인쇄 대화상자에서 용지 ' + p.w + ' × ' + p.h + 'mm, 여백 없음, 배율 100%로 맞추세요.'
      : '스티커 ' + p.cellW + ' × ' + p.cellH + 'mm, A4 한 장에 ' + p.cols + '열 × ' + p.rows + '행 = ' + (p.cols * p.rows) + '칸. 인쇄 대화상자에서 A4, 배율 100%, 여백 없음으로 맞추세요.';
    $('#lvTotal').innerHTML = '총 <b>' + labels + '</b>매' + (boundaries ? ' + 구분 라벨 <b>' + boundaries + '</b>칸' : '');
    const note = $('#lvStartNote');
    if (note) {
      if (p.exact && pages.length) {
        const per = p.cols * p.rows;
        const start = pages[0].start;
        const firstCount = pages[0].items.length;
        let txt = start
          ? '<b>' + start + '</b>칸 비움 · <b>' + (start + 1) + '</b>번 칸부터 <b>' + firstCount + '</b>칸'
          : '<b>1</b>번 칸부터 <b>' + firstCount + '</b>칸';
        if (pages.length > 1) txt += ' · 다음 쪽부터 1번 칸부터 <b>' + (total - firstCount) + '</b>칸';
        note.innerHTML = txt;
      } else note.innerHTML = '';
    }
    fitPaper();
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
    doc.body.classList.remove('label-open');
    opt = {};
    if (info && typeof prevOpt.onClose === 'function') { try { prevOpt.onClose(info); } catch (e) {} }
  }

  /* open(rows, options)
     rows: [{serial_no, sku, name}]
     options: { preset, format, startSlot, title, onConfirm, confirmText, lockBoundary, boundary,
                preview, onClose, onChange } */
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
    if (!PRESET_IDS.includes(state.preset)) state.preset = DEFAULT_SET.preset;
    const p = preset();
    if (p.exact && !opt.format) state.format = 'qr';
    if (!p.exact && !opt.format && state.format === 'qr' && state.preset.startsWith('THERMAL') && !readSetForced()) state.format = 'code128';
    rows = list.map((r) => ({ serial_no: r.serial_no, sku: r.sku || '', name: r.name || '' }));
    build();
    syncControls();
    applyPageCss();
    render();
    doc.body.classList.add('label-open');
    requestAnimationFrame(fitPaper);
    return root;
  }

  function readSetForced() {
    try { return !!JSON.parse(localStorage.getItem(SET_KEY) || '{}').format; } catch (e) { return false; }
  }

  return { open, close };
}
