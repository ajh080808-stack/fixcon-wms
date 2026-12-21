/* 픽스콘 출고 검수 WMS — 정적 웹앱 (fixcon-wms)
   8개 탭: 출고 검수(합포장 박스·스캔) / 입고 / 라벨 인쇄 / 재고 / 고유번호·반품 / 입출고 내역 / 계정·권한 / 설정
   데이터: Supabase 직접 RLS 조회 + security definer RPC / 발송처리 등은 fixcon-sync API(Bearer JWT). */

import {
  createWmsClient, fetchPermissions, loginErrorMessage, forbiddenMessage, PERMISSION_KEYS, PERMISSION_LABELS
} from './lib/auth.js';
import {
  decodeSerialScan, isValidSerial, normSerial, makeSerial, luhnCheck
} from './lib/serial.js';
import {
  buildLogenRows, buildLogenWorkbook, logenFileName, parseTrackingPaste, matchTrackingPaste,
  normalizeTracking, formatLogenPhone, buildLogenAoa, LOGEN_COLUMN_COUNT
} from './lib/logenexcel.js';
import {
  LABEL_PRESETS, createLabelPrinter, clampStartSlot, exactSheetSize
} from './lib/labels.js';
import { GUIDE_SECTIONS, hasSeenGuide, markGuideSeen, resetGuideSeen } from './lib/guide.js';
import { TOUR_STEPS, computeTourLayout } from './lib/tour.js';
import {
  buildCategoryIndex, cascadeOptions, deepestSelected, itemMatchesCategory, categoryNames
} from './lib/categories.js';
import { buildStockExcelAoa, buildStockExcelWorkbook, stockExcelFileName } from './lib/stockexcel.js';

const CFG = window.FIXCON_CONFIG || {};
const sb = createWmsClient(CFG.url, CFG.key);
const printer = createLabelPrinter({ toast: (m, k, ms) => toast(m, k, ms) });

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtNum(n) { return Number(n || 0).toLocaleString('ko-KR'); }
function kstDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function kstDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
}
function todayKst() { return kstDate(new Date().toISOString()); }
function debounce(fn, ms) {
  let t = 0;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* ---------------- toast / flash / sound / settings ---------------- */
function toast(message, kind, ms) {
  const wrap = $('#toastWrap');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : kind === 'ok' ? ' ok' : '');
  el.textContent = String(message == null ? '' : message);
  wrap.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, ms || (kind === 'err' ? 3600 : 2200));
}

let flashTimer = 0;
function flash(kind, title, sub) {
  const el = $('#flash');
  if (!el) return;
  el.className = 'flash show ' + (kind || 'info');
  el.innerHTML = '<div class="flash-mark">' + (kind === 'ok' ? '✓' : kind === 'err' ? '✕' : 'i') + '</div>' +
    '<div class="flash-title">' + esc(title || '') + '</div>' + (sub ? '<div class="flash-sub">' + sub + '</div>' : '');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.classList.remove('show'); el.classList.add('out'); }, kind === 'err' ? 900 : 650);
  setTimeout(() => el.classList.remove('out'), 1300);
}

const SETTINGS_KEY = 'fixcon.settings.v1';
const DEFAULT_DEVICE = { sound: true, volume: 0.6, autoFocus: true, vibe: true, autoNext: true };
let device = { ...DEFAULT_DEVICE };
function loadDevice() {
  try { device = Object.assign({}, DEFAULT_DEVICE, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
  catch (e) { device = { ...DEFAULT_DEVICE }; }
}
function saveDevice() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(device)); } catch (e) {}
}

let audioCtx = null;
function beep(freqs, dur) {
  if (!device.sound) { if (device.vibe && navigator.vibrate) navigator.vibrate(freqs > 400 ? 30 : [40, 50, 40]); return; }
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    let t = audioCtx.currentTime;
    freqs.forEach((f) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      g.gain.value = Math.max(0.0001, Number(device.volume || 0.6) * 0.25);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t); o.stop(t + dur);
      t += dur + 0.02;
    });
  } catch (e) {}
  if (device.vibe && navigator.vibrate) navigator.vibrate(freqs[0] > 400 ? 30 : [40, 50, 40]);
}
function playOk() { beep([880, 1320], 0.07); }
function playErr() { beep([300, 220], 0.13); }

/* ---------------- state ---------------- */
const state = {
  session: null,
  user: null,
  perms: null,
  items: [],
  itemMap: new Map(),
  stockView: [],
  stockMap: new Map(),
  categories: [],
  view: 'outbound',
  out: { ships: [], links: [], orders: [], orderItems: [], serials: [], manual: [], filter: 'all', search: '', loaded: false },
  jobs: [],
  loaded: { inbound: false, labels: false, returns: false, logs: false, accounts: false, settings: false },
  in: { selectedSku: '', page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', rows: [] },
  stock: { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', part: '', migration: '', onlyStock: false },
  catIndex: null,
  labels: { unprinted: [], qty: {}, batches: [], batchRows: {}, page: 1, convFilter: 'todo', convSearch: '', printSearch: '' },
  logs: { page: 1, group: '', from: '', to: '', search: '', rows: [], total: 0 },
  retCard: null,
  accounts: [],
  health: null
};

function can(perm) {
  if (!state.perms || !state.perms.is_active) return false;
  if (!perm) return true;
  return !!state.perms[perm];
}
function itemName(sku) {
  const it = state.itemMap.get(String(sku || ''));
  return it ? (it.display_name || it.product_name || it.sku) : String(sku || '');
}
function itemOption(sku) {
  const it = state.itemMap.get(String(sku || ''));
  return it ? (it.option_name || '') : '';
}

/* ---------------- Supabase helpers ---------------- */
async function rpc(name, args) {
  const { data, error } = await sb.rpc(name, args || {});
  if (error) throw new Error(error.message || '서버 오류');
  if (data && typeof data === 'object' && data.ok === false) {
    const err = new Error(data.message || data.error || '처리하지 못했습니다');
    err.code = data.error;
    err.data = data;
    throw err;
  }
  return data;
}

async function api(path, opts) {
  const token = state.session && state.session.access_token;
  if (!token) throw new Error('로그인이 필요합니다');
  const res = await fetch((CFG.syncUrl || '').replace(/\/$/, '') + path, {
    method: (opts && opts.method) || 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined
  });
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (!res.ok) {
    const err = new Error((body && (body.message || body.detail)) || ('HTTP ' + res.status));
    err.status = res.status; err.body = body;
    throw err;
  }
  return body;
}

async function fetchAll(table, select, opts) {
  const o = opts || {};
  const pageSize = o.pageSize || 1000;
  const maxRows = o.maxRows || 20000;
  const out = [];
  for (let from = 0; from < maxRows; from += pageSize) {
    let q = sb.from(table).select(select);
    if (o.filter) q = o.filter(q);
    if (o.order) q = q.order(o.order, { ascending: o.asc !== false });
    const { data, error } = await q.range(from, from + pageSize - 1);
    if (error) throw new Error(error.message || '조회 실패');
    const rows = data || [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

async function fetchIn(table, select, col, values, opts) {
  const o = opts || {};
  const chunk = o.chunk || 80;
  const out = [];
  const list = Array.from(new Set((values || []).filter((v) => v != null && v !== '')));
  for (let i = 0; i < list.length; i += chunk) {
    const part = list.slice(i, i + chunk);
    let q = sb.from(table).select(select).in(col, part);
    if (o.filter) q = o.filter(q);
    if (o.order) q = q.order(o.order, { ascending: o.asc !== false });
    const { data, error } = await q.limit(o.limit || 1000);
    if (error) throw new Error(error.message || '조회 실패');
    out.push(...(data || []));
  }
  return out;
}

/* ---------------- modal helpers ---------------- */
let modalStack = [];
function showModal(opts) {
  const root = $('#modalRoot');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = 'modal' + (opts.wide ? ' wide' : '') + (opts.narrow ? ' narrow' : '') + (opts.cls ? ' ' + opts.cls : '');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML =
    '<div class="modal-head"><div><div class="modal-title">' + esc(opts.title || '') + '</div>' +
    (opts.subHtml ? '<div class="modal-sub">' + opts.subHtml + '</div>' : (opts.sub ? '<div class="modal-sub">' + esc(opts.sub) + '</div>' : '')) + '</div>' +
    '<button class="modal-x" type="button" aria-label="닫기">✕</button></div>' +
    '<div class="modal-body">' + (opts.bodyHtml || '') + '</div>' +
    (opts.footHtml ? '<div class="modal-foot">' + opts.footHtml + '</div>' : '');
  backdrop.appendChild(modal);
  root.appendChild(backdrop);
  function close() {
    if (!backdrop.parentNode) return;
    if (opts.onClose) { try { opts.onClose(); } catch (e) {} }
    backdrop.parentNode.removeChild(backdrop);
    modalStack = modalStack.filter((m) => m !== ctl);
  }
  $('.modal-x', modal).addEventListener('click', close);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop && opts.dismissable !== false) close(); });
  const ctl = { backdrop, modal, body: $('.modal-body', modal), foot: $('.modal-foot', modal), close,
    setBody(html) { $('.modal-body', modal).innerHTML = html; } };
  modalStack.push(ctl);
  return ctl;
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalStack.length) {
    const top = modalStack[modalStack.length - 1];
    if (top.close) top.close();
  }
});

function formModal(opts) {
  const fields = opts.fields || [];
  const html = '<form class="fixcon-form">' + fields.map((f) => {
    const id = 'fm_' + f.name;
    let input;
    if (f.type === 'select') {
      input = '<select class="select" id="' + id + '" name="' + esc(f.name) + '">' +
        (f.options || []).map((o) => '<option value="' + esc(o.value) + '"' + (String(o.value) === String(f.value || '') ? ' selected' : '') + '>' + esc(o.label) + '</option>').join('') + '</select>';
    } else if (f.type === 'textarea') {
      input = '<textarea class="input" id="' + id + '" name="' + esc(f.name) + '" rows="' + (f.rows || 3) + '" placeholder="' + esc(f.placeholder || '') + '">' + esc(f.value || '') + '</textarea>';
    } else if (f.type === 'checkbox') {
      input = '<label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" id="' + id + '" name="' + esc(f.name) + '"' + (f.value ? ' checked' : '') + ' /> ' + esc(f.label || '') + '</label>';
    } else {
      input = '<input class="input' + (f.mono ? ' mono' : '') + '" id="' + id + '" name="' + esc(f.name) + '" type="' + (f.type || 'text') + '" value="' + esc(f.value == null ? '' : f.value) + '" placeholder="' + esc(f.placeholder || '') + '"' + (f.min != null ? ' min="' + f.min + '"' : '') + (f.max != null ? ' max="' + f.max + '"' : '') + ' />';
    }
    if (f.type === 'checkbox') return '<label class="field span2" for="' + id + '">' + input + (f.hint ? '<span class="dim small">' + esc(f.hint) + '</span>' : '') + '</label>';
    return '<label class="field' + (f.span2 || f.type === 'textarea' ? ' span2' : '') + '" for="' + id + '"><span>' + esc(f.label || '') + '</span>' + input +
      (f.hint ? '<span class="dim small">' + esc(f.hint) + '</span>' : '') + '</label>';
  }).join('') + '<div class="form-error error-box span2" hidden></div>' +
    '<div class="form-actions span2"><button class="btn primary" type="submit">' + esc(opts.submitText || '확인') + '</button>' +
    '<button class="btn ghost" type="button" data-cancel>취소</button></div></form>';
  const ctl = showModal({ title: opts.title, sub: opts.sub, bodyHtml: html, narrow: opts.narrow !== false });
  const form = $('form', ctl.body);
  const errBox = $('.form-error', ctl.body);
  $('[data-cancel]', form).addEventListener('click', ctl.close);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = {};
    fields.forEach((f) => {
      const el = form.elements[f.name];
      if (!el) return;
      values[f.name] = f.type === 'checkbox' ? !!el.checked : el.value;
    });
    const btn = $('button[type="submit"]', form);
    btn.disabled = true;
    errBox.hidden = true;
    try {
      await opts.onSubmit(values);
      ctl.close();
    } catch (err) {
      errBox.textContent = (err && err.message) || '처리하지 못했습니다';
      errBox.hidden = false;
      btn.disabled = false;
    }
  });
  const first = $('input,select,textarea', form);
  if (first) setTimeout(() => { try { first.focus(); } catch (e) {} }, 30);
  return ctl;
}

/* ---------------- auth ---------------- */
function showAuthError(msg) {
  const el = $('#authError');
  el.textContent = msg; el.hidden = !msg;
}

async function enterApp(session) {
  state.session = session;
  state.user = session.user;
  let perms = null;
  try { perms = await fetchPermissions(sb, session.user.id); }
  catch (err) { showAuthError(err.message || '권한을 읽지 못했습니다'); await sb.auth.signOut(); return; }
  if (!perms || !perms.is_active) {
    await sb.auth.signOut();
    showAuthError('사용할 수 없는 계정입니다. 관리자에게 문의하세요.');
    return;
  }
  state.perms = perms;
  $('#authGate').hidden = true;
  document.body.classList.remove('auth-locked');
  $('#userChip').hidden = false;
  $('#userName').textContent = perms.display_name || perms.email;
  $('#userEmail').textContent = perms.email || '';
  $('#connChip').textContent = '연결됨';
  $('#connChip').classList.add('cloud');
  applyPermissions();
  try {
    await loadCore();
  } catch (err) {
    toast(err.message || '데이터를 불러오지 못했습니다', 'err', 4000);
  }
  const firstView = can('can_outbound') ? 'outbound' : (can('can_inbound') ? 'inbound' : 'stock');
  await switchView(firstView);
  // 최초 로그인 1회 자동 인터랙티브 투어 (화면 요소를 짚어 주며 진행)
  const sesKey = 'fixcon.guide.session.' + session.user.id;
  if (!hasSeenGuide(session.user.id) && !sessionStorage.getItem(sesKey)) {
    sessionStorage.setItem(sesKey, '1');
    startTour({ auto: true });
  }
  refreshHealth();
}

function applyPermissions() {
  $$('#tabs .tab, #tabbar .tabbtn, .sheet-item[data-perm]').forEach((el) => {
    const perm = el.dataset.perm;
    if (perm && !can(perm)) el.hidden = true;
    else if (perm) el.hidden = false;
  });
  const accTab = $('#tabs .tab[data-view="accounts"]');
  if (accTab) accTab.hidden = !can('is_admin');
  const ops = $('#opsPanel');
  if (ops) ops.hidden = !can('is_admin');
  const sheetAcc = $('.sheet-item[data-view-sheet="accounts"]');
  if (sheetAcc) sheetAcc.hidden = !can('is_admin');
}

async function doLogout() {
  try { await sb.auth.signOut(); } catch (e) {}
  location.reload();
}

/* ---------------- navigation ---------------- */
const VIEW_LOADERS = {
  outbound: () => loadOutbound(),
  inbound: () => loadInbound(),
  labels: () => loadLabels(),
  stock: () => loadStock(),
  returns: () => loadReturns(),
  logs: () => loadLogs(),
  accounts: () => loadAccounts(),
  settings: () => loadSettings()
};

function closeMobileMenu() {
  $('#mobileMenu').hidden = true;
  $('#btnMobileMenu').setAttribute('aria-expanded', 'false');
}

async function switchView(view) {
  if (!VIEW_LOADERS[view]) view = 'outbound';
  state.view = view;
  $$('.view').forEach((v) => { v.hidden = v.id !== 'view-' + view; });
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('#tabbar .tabbtn[data-view]').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  closeMobileMenu();
  try {
    await VIEW_LOADERS[view]();
  } catch (err) {
    toast(err.message || '화면을 불러오지 못했습니다', 'err', 3800);
  }
}

/* ---------------- core data ---------------- */
async function loadCore() {
  const [items, stock, cats] = await Promise.all([
    fetchAll('fc_items', 'sku,cafe24_product_no,cafe24_variant_code,product_name,option_name,display_name,category_no,category_path,model,part_group,use_inventory,migration_status', { order: 'sku' }),
    fetchAll('v_fc_item_stock', '*', { order: 'sku' }),
    fetchAll('fc_categories', 'category_no,name,parent_no,depth,path,sort_order', { order: 'sort_order', pageSize: 500 })
  ]);
  state.items = items;
  state.itemMap = new Map(items.map((i) => [i.sku, i]));
  state.stockView = stock;
  state.stockMap = new Map(stock.map((s) => [s.sku, s]));
  state.categories = cats;
  state.catIndex = buildCategoryIndex(cats);
  populateCategorySelects();
}

/* 대분류 → 중분류 → 소분류 → 세분류 연동 드롭다운 (prefix: 'in' | 'stock') */
function renderCategoryCascade(prefix, sel) {
  if (!state.catIndex) state.catIndex = buildCategoryIndex(state.categories || []);
  const keys = ['cat1', 'cat2', 'cat3', 'cat4'];
  const levels = cascadeOptions(state.catIndex, sel);
  keys.forEach((key, i) => {
    const el = document.getElementById(prefix + 'Cat' + (i + 1));
    if (!el) return;
    const def = levels[i];
    el.innerHTML = def.options.map((o) => '<option value="' + esc(o.value) + '"' + (o.disabled ? ' disabled' : '') + '>' + esc(o.label) + '</option>').join('');
    el.disabled = !!def.disabled;
    const want = sel[key] || '';
    el.value = want;
    if (el.value !== want) { sel[key] = ''; el.value = ''; }
  });
}

function bindCategoryCascade(prefix, sel, onChange) {
  for (let lvl = 1; lvl <= 4; lvl++) {
    const el = document.getElementById(prefix + 'Cat' + lvl);
    if (!el) continue;
    el.addEventListener('change', (e) => {
      sel['cat' + lvl] = e.target.value || '';
      for (let d = lvl + 1; d <= 4; d++) sel['cat' + d] = '';
      renderCategoryCascade(prefix, sel);
      onChange();
    });
  }
}

function populateCategorySelects() {
  renderCategoryCascade('in', state.in);
  renderCategoryCascade('stock', state.stock);
  const parts = Array.from(new Set(state.items.map((i) => i.part_group).filter(Boolean))).sort();
  const partEl = $('#stockPart');
  if (partEl) {
    const prev = partEl.value;
    partEl.innerHTML = '<option value="">부품군 전체</option>' + parts.map((p) => '<option value="' + esc(p) + '">' + esc(p) + '</option>').join('');
    partEl.value = prev;
  }
  const lp = $('#lblPreset');
  if (lp && !lp.options.length) {
    lp.innerHTML = LABEL_PRESETS.map((p) => '<option value="' + p.id + '">' + esc(p.label) + '</option>').join('');
    lp.value = 'ILABEL880';
  }
}

async function refreshCoreStock() {
  const stock = await fetchAll('v_fc_item_stock', '*', { order: 'sku' });
  state.stockView = stock;
  state.stockMap = new Map(stock.map((s) => [s.sku, s]));
  const mig = await fetchAll('fc_items', 'sku,migration_status', { order: 'sku' });
  mig.forEach((m) => { const it = state.itemMap.get(m.sku); if (it) it.migration_status = m.migration_status; });
}

/* =====================================================================
   출고 검수
   ===================================================================== */
const OUT_FILTERS = [
  ['all', '전체'], ['wait_tracking', '송장 대기'], ['open', '합포장 박스(OPEN)'], ['packed', '출고 완료'],
  ['error', '예외·취소 경고'], ['manual', '수동 출고'], ['done', '발송 완료']
];

async function loadOutbound() {
  renderOutChips();
  const today = todayKst();
  const { data: ships, error } = await sb.from('fc_shipments').select('*')
    .in('status', ['OPEN', 'PACKED', 'DISPATCH_PENDING', 'DISPATCHED', 'PARTIAL_DISPATCHED', 'VOIDED'])
    .order('shipment_id', { ascending: false }).limit(400);
  if (error) throw new Error(error.message);
  const allShips = ships || [];
  const shipIds = allShips.map((s) => s.shipment_id);
  let links = [];
  let serials = [];
  if (shipIds.length) {
    links = await fetchIn('fc_shipment_orders', '*', 'shipment_id', shipIds, { limit: 1000 });
    serials = await fetchIn('fc_shipment_serials', '*', 'shipment_id', shipIds, { filter: (q) => q.is('released_at', null), limit: 1000 });
  }
  const activeLinks = links.filter((l) => !l.removed_at);
  const boxOrderIds = Array.from(new Set(activeLinks.map((l) => l.order_id)));
  const { data: recentOrders } = await sb.from('fc_orders').select('*')
    .eq('paid', 'T').eq('canceled', false).order('ordered_at', { ascending: false }).limit(200);
  const orderMap = new Map();
  (recentOrders || []).forEach((o) => orderMap.set(o.order_id, o));
  const missingIds = boxOrderIds.filter((id) => !orderMap.has(id));
  if (missingIds.length) {
    const extra = await fetchIn('fc_orders', '*', 'order_id', missingIds, { limit: 500 });
    extra.forEach((o) => orderMap.set(o.order_id, o));
  }
  const allOrderIds = Array.from(orderMap.keys());
  let items = [];
  if (allOrderIds.length) {
    items = await fetchIn('fc_order_items', '*', 'order_id', allOrderIds, { chunk: 40, limit: 2000 });
  }
  // 열려 있거나 오늘 변동이 있는 박스만 화면에 남긴다
  const visibleShips = allShips.filter((s) => {
    if (['OPEN', 'PACKED', 'DISPATCH_PENDING', 'PARTIAL_DISPATCHED'].includes(s.status)) return true;
    if (s.status === 'VOIDED') return kstDate(s.voided_at || s.updated_at) === today;
    if (s.status === 'DISPATCHED') return kstDate(s.dispatched_at || s.updated_at) === today;
    return false;
  });
  state.out.ships = visibleShips;
  state.out.links = activeLinks.filter((l) => visibleShips.some((s) => s.shipment_id === l.shipment_id));
  state.out.serials = serials;
  state.out.orders = Array.from(orderMap.values());
  state.out.orderItems = items;
  // 수동 출고 대상(퀵/방문/픽스콘 등) — 활성 박스에 연결되지 않은 입금완료 주문
  const linkedOrders = new Set(state.out.links.map((l) => l.order_id));
  const manualKinds = ['QUICK', 'VISIT', 'FIXCON', 'OTHER'];
  state.out.manual = state.out.orders.filter((o) => {
    if (linkedOrders.has(o.order_id)) return false;
    if (!manualKinds.includes(o.carrier_kind)) return false;
    const oi = state.out.orderItems.filter((it) => it.order_id === o.order_id && it.item_status !== 'CANCELED');
    return oi.some((it) => Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0)) > 0);
  });
  state.out.loaded = true;
  renderOutbound();
}

function renderOutChips() {
  const wrap = $('#outChips');
  if (!wrap) return;
  wrap.innerHTML = OUT_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (state.out.filter === k ? ' on' : '') + '" type="button" data-out-filter="' + k + '">' + esc(label) + '</button>'
  ).join('');
}

function boxItems(shipId) {
  const links = state.out.links.filter((l) => l.shipment_id === shipId);
  const orderIds = links.map((l) => l.order_id);
  const orderItems = state.out.orderItems.filter((it) => orderIds.includes(it.order_id));
  let needed = 0, boxed = 0;
  orderItems.forEach((it) => {
    const n = Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0));
    needed += n;
    boxed += Math.min(it.boxed_qty || 0, n);
    // 취소됐지만 박스에 남아 회수 대기 중인 수량도 진행률엔 빼고 표시
  });
  const ss = state.out.serials.filter((s) => s.shipment_id === shipId);
  const unpick = ss.filter((s) => s.unpick_requested).length;
  return { links, orderIds, orderItems, needed, boxed, remaining: Math.max(0, needed - boxed), unpick, serialCount: ss.length };
}

function renderOutbound() {
  const o = state.out;
  const stats = { wait: 0, open: 0, packed: 0, error: 0 };
  o.ships.forEach((s) => {
    const info = boxItems(s.shipment_id);
    if (s.status === 'OPEN' && !s.tracking_no) stats.wait += 1;
    else if (s.status === 'OPEN' && s.tracking_no) stats.open += 1;
    else if (s.status === 'PACKED' || s.status === 'DISPATCH_PENDING') stats.packed += 1;
    if (s.dispatch_status === 'FAILED' || s.status === 'PARTIAL_DISPATCHED' || info.unpick > 0) stats.error += 1;
  });
  $('#kpiWait').textContent = String(stats.wait);
  $('#kpiOpen').textContent = String(stats.open);
  $('#kpiPacked').textContent = String(stats.packed);
  $('#kpiError').textContent = String(stats.error);

  // 취소 경고 패널: 모든 박스의 UNPICK_REQUESTED 시리얼
  const unpickRows = [];
  o.ships.forEach((s) => {
    o.serials.filter((ss) => ss.shipment_id === s.shipment_id && ss.unpick_requested).forEach((ss) => {
      unpickRows.push({ ship: s, ss });
    });
  });
  const up = $('#unpickPanel');
  if (unpickRows.length) {
    up.hidden = false;
    up.innerHTML = '<b>취소로 박스에서 빼야 할 고유번호 ' + unpickRows.length + '개</b> — 실물을 꺼낸 뒤 [실물 회수 확인]을 누르세요' +
      unpickRows.map(({ ship, ss }) =>
        '<div style="margin-top:6px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
        '<span class="badge err">' + esc(ss.serial_no) + '</span>' +
        '<span class="dim small">' + esc(ship.box_label || ship.recipient_name || '') + ' · 박스 #' + ship.shipment_id + '</span>' +
        '<button class="btn small" type="button" data-open-scan="' + ship.shipment_id + '">박스 열기</button></div>'
      ).join('');
  } else {
    up.hidden = true; up.innerHTML = '';
  }

  const filter = o.filter;
  const q = (o.search || '').trim().toLowerCase();
  let boxes = o.ships.filter((s) => {
    const info = boxItems(s.shipment_id);
    if (filter === 'wait_tracking') return s.status === 'OPEN' && !s.tracking_no;
    if (filter === 'open') return s.status === 'OPEN' && !!s.tracking_no;
    if (filter === 'packed') return s.status === 'PACKED' || s.status === 'DISPATCH_PENDING';
    if (filter === 'error') return s.dispatch_status === 'FAILED' || s.status === 'PARTIAL_DISPATCHED' || info.unpick > 0;
    if (filter === 'done') return s.status === 'DISPATCHED';
    if (filter === 'manual') return false;
    return s.status !== 'DISPATCHED';
  });
  if (q) {
    boxes = boxes.filter((s) => {
      const info = boxItems(s.shipment_id);
      const hay = [s.box_label, s.recipient_name, s.tracking_no, s.recipient_phone, s.recipient_address, ...info.orderIds].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }
  // 송장 대기는 shipment_id 오름차순(로젠 엑셀·송장 붙여넣기 순서와 같게)
  if (filter === 'wait_tracking') boxes.sort((a, b) => a.shipment_id - b.shipment_id);
  else boxes.sort((a, b) => b.shipment_id - a.shipment_id);

  const showManual = filter === 'all' || filter === 'manual';
  $('#manualListWrap').hidden = !(showManual && o.manual.length > 0);
  if (showManual) renderManualList();

  const list = $('#boxList');
  if (boxes.length === 0) {
    list.innerHTML = '<div class="panel panel-pad dim" style="grid-column:1/-1">보여 줄 박스가 없습니다.' +
      (filter === 'wait_tracking' ? ' 모든 박스에 송장번호가 입력됐습니다.' : '') + '</div>';
  } else {
    list.innerHTML = boxes.map(boxCardHtml).join('');
  }
  $('#outCount').textContent = '박스 ' + boxes.length + '개' + (o.manual.length ? ' · 수동 출고 ' + o.manual.length + '건' : '');
}

function boxCardHtml(s) {
  const info = boxItems(s.shipment_id);
  const cls = info.unpick ? 'warn' : (s.status === 'PACKED' || s.status === 'DISPATCH_PENDING') ? 'packed' : (s.status === 'DISPATCHED' || s.status === 'PARTIAL_DISPATCHED') ? 'done' : '';
  const pct = info.needed ? Math.round((info.boxed / info.needed) * 100) : 0;
  const linkBadges = info.links.map((l) => {
    const lt = l.link_type === 'PRIMARY' ? '대표' : l.link_type === 'MERGED_ADDITION' ? '합포장' : '분리';
    const cn = l.link_type === 'PRIMARY' ? '' : ' blue';
    return '<span class="badge' + cn + '">' + lt + ' ' + esc(l.order_id.slice(-6)) + '</span>';
  }).join('');
  const statusBadge = s.status === 'OPEN'
    ? (s.tracking_no ? '<span class="badge blue">OPEN · 합포장 가능</span>' : '<span class="badge warn">송장 대기</span>')
    : s.status === 'PACKED' ? '<span class="badge ok">출고 완료 · 발송 대기</span>'
    : s.status === 'DISPATCH_PENDING' ? '<span class="badge blue">발송처리 중</span>'
    : s.status === 'DISPATCHED' ? '<span class="badge ok">발송 완료</span>'
    : s.status === 'PARTIAL_DISPATCHED' ? '<span class="badge err">부분 발송 — 확인 필요</span>'
    : s.status === 'VOIDED' ? '<span class="badge gray">무효(VOIDED)</span>' : '<span class="badge">' + esc(s.status) + '</span>';
  const failBadge = s.dispatch_status === 'FAILED'
    ? '<span class="badge err">발송 실패' + (s.dispatch_refusal_code ? ' · ' + esc(s.dispatch_refusal_code) : '') + '</span>' : '';
  const actions = [];
  if (s.status !== 'VOIDED') actions.push('<button class="btn small' + (s.status === 'OPEN' ? ' primary' : '') + '" type="button" data-open-scan="' + s.shipment_id + '">' + (s.status === 'OPEN' ? '박스 열기(스캔)' : '박스 보기') + '</button>');
  if (s.status === 'OPEN') actions.push('<button class="btn small" type="button" data-track-edit="' + s.shipment_id + '" title="' + (s.tracking_no ? '이 박스의 송장번호를 바꿉니다' : '이 박스에만 송장번호를 넣습니다') + '">' + (s.tracking_no ? '송장 수정' : '송장 입력') + '</button>');
  if (s.status === 'OPEN' && info.links.length >= 2) actions.push('<button class="btn small" type="button" data-split-box="' + s.shipment_id + '">새 박스로 분리</button>');
  if (s.status === 'OPEN' && info.remaining === 0 && info.needed > 0 && info.unpick === 0 && s.tracking_no) actions.push('<button class="btn small" type="button" data-pack-box="' + s.shipment_id + '">출고 완료</button>');
  if ((s.status === 'PACKED' || s.status === 'DISPATCH_PENDING') && s.tracking_no) actions.push('<button class="btn small primary" type="button" data-dispatch-box="' + s.shipment_id + '">카페24 발송처리</button>');
  if (s.status === 'PACKED' || s.status === 'DISPATCH_PENDING') actions.push('<button class="btn small ghost" type="button" data-unpack-box="' + s.shipment_id + '">박스 열기(되돌리기)</button>');
  if (s.status === 'OPEN' && info.links.length === 0) actions.push('<button class="btn small danger" type="button" data-void-box="' + s.shipment_id + '">무효 처리</button>');
  return '<div class="box-card ' + cls + '" data-box-card="' + s.shipment_id + '">' +
    '<h3>' + esc(s.box_label || s.recipient_name || '박스') + ' <span class="dim small mono">#' + s.shipment_id + '</span> ' + statusBadge + failBadge + '</h3>' +
    '<div class="box-track' + (s.tracking_no ? '' : ' none') + '">' + (s.tracking_no ? esc(s.tracking_no) : '송장번호 없음') + '</div>' +
    '<div class="box-addr">' + esc(s.recipient_phone || '') + (s.recipient_address ? ' · ' + esc(s.recipient_address) : '') + (s.shipping_memo ? '<br>메모: ' + esc(s.shipping_memo) : '') + '</div>' +
    '<div class="box-orders">' + linkBadges + '</div>' +
    (info.unpick ? '<div class="badge err">박스에서 빼세요 · 고유번호 ' + info.unpick + '개</div>' : '') +
    '<div class="box-prog"><span class="mono">' + info.boxed + ' / ' + info.needed + '</span><div class="bar' + (info.remaining === 0 && info.needed > 0 ? ' done' : '') + '"><i style="width:' + pct + '%"></i></div><span class="dim small">주문 ' + info.orderIds.length + '건</span></div>' +
    '<div class="box-actions">' + actions.join('') + '</div>' +
  '</div>';
}

function renderManualList() {
  const wrap = $('#manualList');
  const rows = state.out.manual;
  if (!rows.length) { wrap.innerHTML = '<div class="dim small">수동 출고 대상 주문이 없습니다.</div>'; return; }
  const kindLabel = { QUICK: '퀵배송', VISIT: '방문 수령', FIXCON: '픽스콘(자체배송)', OTHER: '기타(수동)' };
  wrap.innerHTML = rows.map((o) => {
    const items = state.out.orderItems.filter((it) => it.order_id === o.order_id && it.item_status !== 'CANCELED' &&
      Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0)) > 0);
    return '<div class="manual-card">' +
      '<div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap"><b>' + esc(o.receiver_name || '') + '</b>' +
      '<span class="badge warn">' + esc(kindLabel[o.carrier_kind] || o.carrier_kind || '') + '</span></div>' +
      '<div class="dim small mono">' + esc(o.order_id) + ' · ' + esc(kstDateTime(o.ordered_at)) + '</div>' +
      '<div class="dim small">' + esc(o.receiver_phone || '') + ' ' + esc(o.receiver_address || '') + '</div>' +
      '<ul style="margin:6px 0 0;padding-left:16px;list-style:disc">' + items.map((it) =>
        '<li>' + esc(itemName(it.sku)) + ' × ' + Math.max(0, it.ordered_qty - it.canceled_qty - it.shipped_qty) + '</li>').join('') + '</ul>' +
    '</div>';
  }).join('');
}

/* ---------- 박스 동작 ---------- */
async function actPack(shipmentId) {
  try {
    const res = await rpc('fc_pack_shipment', { p_shipment_id: shipmentId });
    toast('출고 완료(PACKED) — 주문 ' + res.order_count + '건 / 시리얼 ' + res.serial_count + '개', 'ok');
    await loadOutbound();
    return true;
  } catch (err) { toast(err.message, 'err', 3600); return false; }
}

async function actUnpack(shipmentId) {
  const reason = prompt('박스를 다시 열 이유 (선택)', '');
  if (reason === null) return;
  try {
    await rpc('fc_unpack_shipment', { p_shipment_id: shipmentId, p_reason: reason || '' });
    toast('박스를 OPEN 으로 되돌렸습니다', 'ok');
    await loadOutbound();
  } catch (err) { toast(err.message, 'err', 3600); }
}

async function actVoid(shipmentId) {
  if (!confirm('활성 주문이 없는 박스를 무효(VOIDED) 처리할까요? 송장번호는 다시 쓰지 않습니다.')) return;
  try {
    await rpc('fc_void_shipment', { p_shipment_id: shipmentId, p_reason: 'WMS 수동 무효' });
    toast('박스를 무효 처리했습니다', 'ok');
    await loadOutbound();
  } catch (err) { toast(err.message, 'err', 3600); }
}

async function actDispatchShipment(shipmentId) {
  try {
    toast('카페24 발송처리 중…', '', 1200);
    const res = await api('/wms/dispatch/shipment', { method: 'POST', body: { shipment_id: shipmentId } });
    showDispatchResult(res);
    await loadOutbound();
  } catch (err) { toast(err.message, 'err', 3800); }
}

function showDispatchResult(res) {
  const dry = res.dry_run;
  const lines = [];
  lines.push('<div class="kv">' +
    '<div><span>잡</span><b>' + esc(res.job_id) + '</b></div>' +
    '<div><span>처리 항목</span><b>' + esc(res.processed || 0) + '</b></div>' +
    '<div><span>성공(SENT)</span><b>' + esc(res.sent || 0) + '</b></div>' +
    '<div><span>이미 발송(ALREADY_SENT)</span><b>' + esc(res.already || 0) + '</b></div>' +
    '<div><span>거절(REFUSED)</span><b>' + esc(res.refused || 0) + '</b></div>' +
    '<div><span>실패(FAILED)</span><b>' + esc(res.failed || 0) + '</b></div>' +
    '<div><span>DRY_RUN(생략)</span><b>' + esc(res.dry_run || 0) + '</b></div>' +
    '</div>');
  if (dry) lines.push('<p class="muted" style="margin-top:10px">안전 모드(DRY_RUN)입니다. 카페24로 실제 발송처리 POST 는 보내지 않았고, 보낼 내용만 기록했습니다.</p>');
  if (res.final) lines.push('<p class="dim small" style="margin-top:8px">잡 상태: ' + esc(res.final.status) + ' (성공 ' + esc(res.final.success_count) + ' / 실패 ' + esc(res.final.fail_count) + ')</p>');
  showModal({ title: '발송처리 결과', sub: '잡 #' + (res.job_id || ''), bodyHtml: lines.join(''), footHtml: '<button class="btn primary" type="button" data-close-modal>확인</button>' });
  const ctl = modalStack[modalStack.length - 1];
  $('[data-close-modal]', ctl.modal).addEventListener('click', ctl.close);
}

async function openDispatchJobs() {
  let jobs = [];
  try {
    const res = await api('/wms/dispatch/jobs?limit=20');
    jobs = res.jobs || [];
  } catch (err) { toast(err.message, 'err'); return; }
  const rows = jobs.length ? jobs.map((j) => {
    const stCls = j.status === 'DONE' ? 'ok' : j.status === 'FAILED' ? 'err' : j.status === 'PARTIAL' ? 'warn' : 'blue';
    return '<div class="queue-row">' +
      '<div class="q-main"><div class="q-name">잡 #' + j.job_id + ' <span class="badge ' + stCls + '">' + esc(j.status) + '</span></div>' +
      '<div class="dim small">' + esc(j.trigger_type) + ' · 요청 ' + esc(j.requested_by || '-') + ' · ' + esc(kstDateTime(j.requested_at)) +
      ' · 박스 ' + (j.shipment_count || 0) + ' / 주문 ' + (j.order_count || 0) + ' · 성공 ' + (j.success_count || 0) + ' · 실패 ' + (j.fail_count || 0) + '</div></div>' +
      '<div class="q-actions"><button class="btn small" type="button" data-job-view="' + j.job_id + '">항목 보기</button>' +
      (['FAILED', 'PARTIAL', 'SKIPPED'].includes(j.status) || j.fail_count > 0 ? '<button class="btn small" type="button" data-job-retry="' + j.job_id + '">재시도</button>' : '') +
      '</div></div>';
  }).join('') : '<div class="dim small">발송처리 기록이 없습니다.</div>';
  const ctl = showModal({ title: '발송처리 잡 (최근 20건)', wide: true, bodyHtml: '<div id="jobList">' + rows + '</div><div id="jobDetail"></div>' });
  ctl.modal.addEventListener('click', async (e) => {
    const viewBtn = e.target.closest('[data-job-view]');
    if (viewBtn) {
      try {
        const res = await api('/wms/dispatch/jobs/' + viewBtn.dataset.jobView);
        const items = res.items || [];
        $('#jobDetail', ctl.modal).innerHTML = '<h3 style="margin:12px 0 6px;font-size:14px">잡 #' + res.job.job_id + ' 항목</h3>' +
          '<div class="table-wrap"><table class="table"><thead><tr><th>박스</th><th>주문</th><th>송장</th><th>상태</th><th>거절</th><th>메시지</th></tr></thead><tbody>' +
          items.map((it) => '<tr><td class="mono">#' + it.shipment_id + '</td><td class="mono">' + esc(it.order_id) + '</td><td class="mono">' + esc(it.tracking_no || '') + '</td><td>' + esc(it.status) + '</td><td>' + esc(it.refusal_code || '') + '</td><td class="small">' + esc(it.message || '') + '</td></tr>').join('') +
          '</tbody></table></div>';
      } catch (err) { toast(err.message, 'err'); }
    }
    const retryBtn = e.target.closest('[data-job-retry]');
    if (retryBtn) {
      retryBtn.disabled = true;
      try {
        const res = await api('/wms/dispatch/jobs/' + retryBtn.dataset.jobRetry + '/retry', { method: 'POST' });
        showDispatchResult(res);
        await loadOutbound();
      } catch (err) { toast(err.message, 'err'); retryBtn.disabled = false; }
    }
  });
}

async function openLogenExcel() {
  // 송장 없는 OPEN 박스만 (shipment_id 오름차순)
  const targets = state.out.ships.filter((s) => s.status === 'OPEN' && !s.tracking_no).sort((a, b) => a.shipment_id - b.shipment_id);
  if (!targets.length) { toast('로젠 엑셀로 내보낼 송장 대기 박스가 없습니다', 'err'); return; }
  const rich = targets.map((s) => ({
    ...s,
    order_ids: state.out.links.filter((l) => l.shipment_id === s.shipment_id).map((l) => l.order_id)
  }));
  const rows = buildLogenRows(rich, state.out.orders, state.out.orderItems, state.items);
  if (!rows.length) { toast('엑셀에 넣을 주문 품목이 없습니다', 'err'); return; }
  try {
    const wb = buildLogenWorkbook(XLSX, rows);
    XLSX.writeFile(wb, logenFileName());
  } catch (err) { toast('엑셀 생성 실패: ' + err.message, 'err'); return; }
  const missing = rows.filter((r) => r.missing_address || r.missing_phone || r.missing_item).length;
  toast('로젠 일괄등록 엑셀 ' + rows.length + '행을 저장했습니다 (박스 ' + targets.length + '개)' + (missing ? ' · 확인 필요 ' + missing + '행' : ''), missing ? '' : 'ok', 3600);
}

function openTrackingPaste() {
  const targets = state.out.ships.filter((s) => s.status === 'OPEN' && !s.tracking_no).sort((a, b) => a.shipment_id - b.shipment_id);
  if (!targets.length) { toast('송장번호를 넣을 박스가 없습니다', 'err'); return; }
  const body =
    '<p class="muted">송장 대기 박스를 순번(#shipment_id 오름차순, 로젠 엑셀 행 순서와 같음)대로 보여 줍니다. 로젠에서 받은 송장번호를 줄 단위로 붙여넣으세요.</p>' +
    '<div class="table-wrap" style="max-height:180px;overflow:auto;margin:8px 0"><table class="table"><thead><tr><th>#</th><th>박스</th><th>수하인</th><th>주소</th><th>현재 송장</th></tr></thead><tbody>' +
    targets.map((s, i) => '<tr><td class="mono">' + (i + 1) + '</td><td class="mono">#' + s.shipment_id + '</td><td>' + esc(s.recipient_name || '') + '</td><td class="small">' + esc(s.recipient_address || '') + '</td><td class="mono">' + esc(s.tracking_no || '-') + '</td></tr>').join('') +
    '</tbody></table></div>' +
    '<label class="field"><span>송장번호 목록 (줄마다 하나, 또는 탭/쉼표 구분)</span>' +
    '<textarea id="tpInput" class="input mono" rows="6" placeholder="458412345678&#10;458412345679"></textarea></label>' +
    '<div id="tpPreview" style="margin-top:8px"></div>';
  const ctl = showModal({ title: '송장번호 일괄 입력', sub: '대상 박스 ' + targets.length + '개', wide: true, bodyHtml: body,
    footHtml: '<button class="btn" type="button" id="tpPreviewBtn">미리보기</button><button class="btn primary" type="button" id="tpApplyBtn" disabled>반영</button>' });
  let matched = null;
  function preview() {
    const parsed = parseTrackingPaste($('#tpInput', ctl.body).value);
    matched = matchTrackingPaste(targets, parsed);
    const html = [];
    if (matched.errors.length) {
      html.push('<div class="error-box"><b>반영할 수 없습니다</b><ul style="margin:6px 0 0;padding-left:16px;list-style:disc">' + matched.errors.map((e) => '<li>' + esc(e) + '</li>').join('') + '</ul></div>');
    } else {
      html.push('<div class="warn-box" style="background:var(--ok-soft);color:var(--ok)">검증 통과 — ' + matched.matches.length + '개 박스에 송장을 넣습니다</div>');
    }
    html.push('<div class="table-wrap" style="max-height:200px;overflow:auto;margin-top:8px"><table class="table"><thead><tr><th>#</th><th>박스</th><th>수하인</th><th>송장번호</th></tr></thead><tbody>' +
      matched.matches.map((m, i) => '<tr><td class="mono">' + (i + 1) + '</td><td class="mono">#' + m.shipment_id + '</td><td>' + esc(m.label || '') + '</td><td class="mono">' + esc(m.tracking_no || '(빈칸)') + (m.valid ? '' : ' <span class="badge err">오류</span>') + '</td></tr>').join('') + '</tbody></table></div>');
    $('#tpPreview', ctl.body).innerHTML = html.join('');
    $('#tpApplyBtn', ctl.modal).disabled = !matched.ok;
  }
  $('#tpPreviewBtn', ctl.modal).addEventListener('click', preview);
  $('#tpInput', ctl.body).addEventListener('input', debounce(() => { if ($('#tpInput', ctl.body).value.trim()) preview(); }, 250));
  $('#tpApplyBtn', ctl.modal).addEventListener('click', async () => {
    if (!matched || !matched.ok) return;
    const items = matched.matches.map((m) => ({ shipment_id: m.shipment_id, tracking_no: m.tracking_no }));
    try {
      const res = await rpc('fc_issue_tracking', { p_items: items });
      toast('송장번호 ' + res.count + '개를 반영했습니다', 'ok');
      ctl.close();
      await loadOutbound();
    } catch (err) {
      toast(err.message, 'err', 4200);
    }
  });
}

/* ---------- 송장번호 개별 입력·수정 (OPEN 박스 1개) ---------- */
function findShipForTracking(shipmentId) {
  if (scanCtx && scanCtx.detail && scanCtx.detail.ship && Number(scanCtx.detail.ship.shipment_id) === Number(shipmentId)) return scanCtx.detail.ship;
  return state.out.ships.find((s) => Number(s.shipment_id) === Number(shipmentId)) || null;
}

function trackingBtnHtml(ship, extraCls) {
  if (!ship || ship.status !== 'OPEN') return '';
  return '<button class="btn small' + (extraCls ? ' ' + extraCls : '') + '" type="button" data-track-edit="' + ship.shipment_id + '" title="' +
    (ship.tracking_no ? '이 박스의 송장번호를 바꿉니다' : '이 박스에만 송장번호를 넣습니다') + '">' +
    (ship.tracking_no ? '송장 수정' : '송장 입력') + '</button>';
}

function scanMetaHtml(ship) {
  const track = ship.tracking_no ? '송장 ' + esc(ship.tracking_no) : '송장 미입력';
  const st = ship.status === 'OPEN' ? 'OPEN' : ship.status;
  return '<span class="scan-meta-text">' + track + ' · ' + esc(st) + '</span>' + trackingBtnHtml(ship, 'scan-meta-track');
}

function openTrackingModal(shipmentId) {
  const ship = findShipForTracking(shipmentId);
  if (!ship) { toast('박스를 찾을 수 없습니다', 'err'); return; }
  if (ship.status !== 'OPEN') { toast('OPEN 상태의 박스에만 송장을 넣을 수 있습니다', 'err', 3200); return; }
  const current = ship.tracking_no || '';
  formModal({
    title: current ? '송장번호 수정' : '송장번호 입력',
    sub: '박스 #' + shipmentId + (ship.box_label || ship.recipient_name ? ' · ' + (ship.box_label || ship.recipient_name) : '') + (current ? ' · 현재 송장 ' + current : ' · 송장 미입력'),
    narrow: true,
    fields: [{
      name: 'tracking_no', label: '송장번호 (숫자 8~14자리)', value: current, mono: true, span2: true,
      placeholder: '예: 458412345678',
      hint: '로젠에서 받은 송장번호를 그대로 넣습니다. 공백·하이픈은 자동으로 지워집니다.'
    }],
    submitText: current ? '송장번호 수정' : '송장번호 입력',
    onSubmit: async (v) => {
      const tracking = normalizeTracking(v.tracking_no);
      if (!/^[0-9]{8,14}$/.test(tracking)) throw new Error('송장번호는 숫자 8~14자리여야 합니다.');
      if (tracking === current) throw new Error('지금 송장번호와 같습니다.');
      const dup = state.out.ships.find((s) => Number(s.shipment_id) !== Number(shipmentId) && s.tracking_no === tracking);
      if (dup) throw new Error('다른 박스 #' + dup.shipment_id + ' 에 이미 쓰인 송장번호입니다.');
      let res;
      try {
        res = await rpc('fc_issue_tracking', { p_items: [{ shipment_id: Number(shipmentId), tracking_no: tracking }] });
      } catch (err) {
        const det = err && err.data && Array.isArray(err.data.errors) ? err.data.errors.map((x) => x.message).filter(Boolean).join(' / ') : '';
        throw new Error(det || (err && err.message) || '송장번호를 반영하지 못했습니다');
      }
      if (!res || res.count !== 1) throw new Error('송장번호를 반영하지 못했습니다');
      toast((current ? '송장번호를 수정했습니다 · ' : '송장번호를 입력했습니다 · ') + tracking, 'ok', 3200);
      await loadOutbound();
      if (scanCtx && Number(scanCtx.shipmentId) === Number(shipmentId)) await reloadScanDetail();
    }
  });
}

async function openSplitModal(shipmentId) {
  const info = boxItems(shipmentId);
  if (info.links.length < 2) { toast('분리할 주문이 없습니다(박스에 주문 1건)', 'err'); return; }
  const ship = state.out.ships.find((s) => s.shipment_id === shipmentId);
  const body = '<p class="muted">새 OPEN 박스로 떼어낼 주문을 고르세요. 박스의 모든 주문은 나눌 수 없습니다(하나 이상 남아야 합니다).</p>' +
    info.links.map((l) => {
      const o = state.out.orders.find((x) => x.order_id === l.order_id) || {};
      const ois = state.out.orderItems.filter((it) => it.order_id === l.order_id && it.item_status !== 'CANCELED');
      return '<label style="display:flex;gap:8px;align-items:flex-start;padding:8px;border:1px solid var(--line-soft);border-radius:4px;margin-bottom:6px">' +
        '<input type="checkbox" data-split-order value="' + esc(l.order_id) + '" style="margin-top:3px" />' +
        '<span><b class="mono">' + esc(l.order_id) + '</b> <span class="badge">' + esc(l.link_type) + '</span>' +
        '<div class="dim small">' + esc(o.receiver_name || '') + ' · ' + ois.map((it) => esc(itemName(it.sku)) + ' × ' + Math.max(0, it.ordered_qty - it.canceled_qty - it.shipped_qty)).join(', ') + '</div></span></label>';
    }).join('');
  const ctl = showModal({ title: '새 박스로 분리', sub: '박스 #' + shipmentId + ' · ' + (ship.tracking_no ? '송장 ' + ship.tracking_no : '송장 대기'), bodyHtml: body,
    footHtml: '<button class="btn primary" type="button" id="splitGo">분리</button>' });
  $('#splitGo', ctl.modal).addEventListener('click', async () => {
    const ids = $$('[data-split-order]:checked', ctl.body).map((c) => c.value);
    if (!ids.length) { toast('분리할 주문을 고르세요', 'err'); return; }
    try {
      const res = await rpc('fc_split_box', { p_shipment_id: shipmentId, p_order_ids: ids });
      toast('새 박스 #' + res.new_shipment_id + ' 로 주문 ' + ids.length + '건을 분리했습니다', 'ok');
      ctl.close();
      await loadOutbound();
    } catch (err) { toast(err.message, 'err', 4000); }
  });
}

/* ---------- 박스 스캔 화면 ---------- */
async function loadBoxDetail(shipmentId) {
  const { data: ship, error } = await sb.from('fc_shipments').select('*').eq('shipment_id', shipmentId).single();
  if (error) throw new Error(error.message);
  const { data: links } = await sb.from('fc_shipment_orders').select('*').eq('shipment_id', shipmentId).is('removed_at', null).order('linked_at', { ascending: true });
  const orderIds = (links || []).map((l) => l.order_id);
  const orders = orderIds.length ? await fetchIn('fc_orders', '*', 'order_id', orderIds, { limit: 100 }) : [];
  const orderItems = orderIds.length ? await fetchIn('fc_order_items', '*', 'order_id', orderIds, { limit: 500 }) : [];
  const { data: serials } = await sb.from('fc_shipment_serials').select('*').eq('shipment_id', shipmentId).is('released_at', null).order('scanned_at', { ascending: true });
  const shipOrderMap = new Map(orders.map((o) => [o.order_id, o]));
  return { ship, links: links || [], orders, shipOrderMap, orderItems, serials: serials || [] };
}

let scanCtx = null; // { shipmentId, detail, modal, alert, jitSerials }

async function openScan(shipmentId) {
  let detail;
  try { detail = await loadBoxDetail(shipmentId); } catch (err) { toast(err.message, 'err'); return; }
  const ship = detail.ship;
  const ctl = showModal({ title: (ship.box_label || ship.recipient_name || '박스') + ' · 박스 #' + shipmentId, wide: true, cls: 'scan-modal',
    subHtml: scanMetaHtml(ship),
    bodyHtml: '<div id="scanBody"></div>', onClose: () => { scanCtx = null; } });
  ctl.modal.addEventListener('click', (e) => {
    const tb = e.target.closest('[data-track-edit]');
    if (tb) { e.preventDefault(); openTrackingModal(Number(tb.dataset.trackEdit)); }
  });
  scanCtx = { shipmentId, detail, modal: ctl, alert: null, jitSerials: [] };
  renderScanModal();
}

function renderScanModal() {
  if (!scanCtx) return;
  const { shipmentId, detail, alert } = scanCtx;
  const ship = detail.ship;
  const isOpen = ship.status === 'OPEN';
  const subEl = $('.modal-sub', scanCtx.modal.modal);
  if (subEl) subEl.innerHTML = scanMetaHtml(ship);
  const body = $('#scanBody', scanCtx.modal.modal);
  // 품목 줄
  const lines = [];
  detail.orderItems.forEach((it) => {
    const needed = Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0));
    const serials = detail.serials.filter((ss) => ss.order_item_id === it.order_item_id);
    if (it.item_status === 'CANCELED' && serials.length === 0 && (it.boxed_qty || 0) === 0) return;
    const boxed = serials.length;
    const done = needed > 0 && boxed >= needed;
    const hasUnpick = serials.some((ss) => ss.unpick_requested);
    const st = state.stockMap.get(it.sku) || {};
    const canJit = isOpen && it.sku && needed > boxed && it.item_status !== 'CANCELED' && (st.unlabeled_qty || 0) > 0;
    const order = detail.shipOrderMap.get(it.order_id) || {};
    const link = detail.links.find((l) => l.order_id === it.order_id);
    const cls = hasUnpick ? 'unpick' : done ? 'done' : '';
    lines.push('<div class="scan-item ' + cls + '" data-line="' + esc(it.order_item_id) + '">' +
      '<div class="scan-item-head"><div>' +
        '<div class="scan-item-name">' + esc(itemName(it.sku) || it.product_name || it.sku) + '</div>' +
        '<div class="scan-item-meta">SKU <span class="mono">' + esc(it.sku || '(미매핑)') + '</span> · 주문 <span class="mono">' + esc(it.order_id) + '</span>' +
        (link ? ' <span class="badge' + (link.link_type === 'PRIMARY' ? '' : ' blue') + '">' + (link.link_type === 'PRIMARY' ? '대표' : link.link_type === 'MERGED_ADDITION' ? '합포장' : '분리') + '</span>' : '') +
        (it.item_status === 'CANCELED' ? ' <span class="badge err">취소됨</span>' : '') + '</div>' +
      '</div><div class="scan-item-count">' + boxed + ' / ' + needed + '</div></div>' +
      '<div class="serial-chips">' + serials.map((ss) =>
        '<span class="serial-chip' + (ss.unpick_requested ? ' unpick' : '') + '">' + esc(ss.serial_no) +
        (ss.unpick_requested
          ? ' <button type="button" data-unpick="' + esc(ss.serial_no) + '" title="박스에서 꺼낸 뒤 누르세요">실물 회수 확인</button>'
          : (isOpen ? ' <button type="button" data-unscan="' + esc(ss.serial_no) + '" title="스캔 취소">✕</button>' : '')) +
        '</span>').join('') + '</div>' +
      (hasUnpick ? '<div class="dim small" style="color:var(--err);margin-top:4px">주문이 취소·변경되어 박스에서 빼야 합니다. 실물을 꺼낸 뒤 [실물 회수 확인]을 누르세요.</div>' : '') +
      (canJit ? '<div style="margin-top:6px"><button class="btn small" type="button" data-jit="' + esc(it.order_item_id) + '" data-jit-qty="' + (needed - boxed) + '">출고분 즉석 발행 (' + (needed - boxed) + '개 · 미부착 재고 ' + (st.unlabeled_qty || 0) + ')</button></div>' : '') +
    '</div>');
  });
  if (!lines.length) lines.push('<div class="dim">이 박스에 연결된 활성 주문 품목이 없습니다.</div>');
  const totalNeeded = detail.orderItems.reduce((a, it) => a + (it.item_status === 'CANCELED' ? 0 : Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0))), 0);
  const totalBoxed = detail.serials.length;
  const unpickCount = detail.serials.filter((s) => s.unpick_requested).length;
  const allBoxed = totalNeeded > 0 && totalBoxed >= totalNeeded && unpickCount === 0;

  body.innerHTML =
    (isOpen ? '<input id="scanInput" class="scan-input" type="text" inputmode="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="고유번호 바코드를 스캔하세요 (FC…)" aria-label="고유번호 스캔" />' : '') +
    '<div id="scanAlert">' + (alert ? '<div class="scan-alert ' + alert.kind + '">' + esc(alert.text) + (alert.extraHtml || '') + '</div>' : '') + '</div>' +
    '<div class="scan-grid">' +
      '<div><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px"><b>품목 · 스캔한 고유번호</b><span class="mono dim small">' + totalBoxed + ' / ' + totalNeeded + '</span></div>' + lines.join('') + '</div>' +
      '<div>' +
        '<div class="scan-side-box"><div class="kv">' +
          '<div><span>수하인</span><b>' + esc(ship.recipient_name || '') + '</b></div>' +
          '<div><span>전화</span><b>' + esc(ship.recipient_phone || '') + '</b></div>' +
          '<div><span>주소</span><b>' + esc(ship.recipient_address || '') + '</b></div>' +
          '<div><span>송장</span><b class="mono">' + esc(ship.tracking_no || '미입력') + '</b></div>' +
          '<div><span>메모</span><b>' + esc(ship.shipping_memo || '-') + '</b></div>' +
          '<div><span>주문</span><b class="mono">' + detail.links.map((l) => esc(l.order_id)).join(', ') + '</b></div>' +
        '</div></div>' +
        '<div class="scan-side-box"><div class="kv">' +
          '<div><span>진행률</span><b>' + totalBoxed + ' / ' + totalNeeded + '</b></div>' +
          '<div><span>남은 수량</span><b>' + Math.max(0, totalNeeded - totalBoxed) + '</b></div>' +
          '<div><span>회수 대기</span><b style="color:' + (unpickCount ? 'var(--err)' : 'inherit') + '">' + unpickCount + '</b></div>' +
        '</div></div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          (isOpen ? '<button class="btn primary" type="button" id="scanPackBtn"' + (allBoxed && ship.tracking_no ? '' : ' disabled') + ' title="' + (ship.tracking_no ? '' : '송장번호를 먼저 입력하세요') + '">출고 완료</button>' : '') +
          (isOpen ? '<button class="btn" type="button" id="scanTrackBtn" data-track-edit="' + shipmentId + '">' + (ship.tracking_no ? '송장 수정' : '송장 입력') + '</button>' : '') +
          (isOpen && detail.links.length >= 2 ? '<button class="btn" type="button" id="scanSplitBtn">새 박스로 분리</button>' : '') +
          ((ship.status === 'PACKED' || ship.status === 'DISPATCH_PENDING') ? '<button class="btn" type="button" id="scanUnpackBtn">박스 열기(되돌리기)</button>' : '') +
          ((ship.status === 'PACKED' || ship.status === 'DISPATCH_PENDING') ? '<button class="btn primary" type="button" id="scanDispatchBtn">카페24 발송처리</button>' : '') +
          (isOpen ? '<button class="btn ghost" type="button" id="scanCloseBtn">닫기</button>' : '') +
        '</div>' +
      '</div>' +
    '</div>';

  const input = $('#scanInput', body);
  if (input) {
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); handleScanInput(); }
    });
    input.addEventListener('change', () => { if (input.value.trim().length >= 11) handleScanInput(); });
  }
  const scanBodyClick = (e) => {
    const unscanBtn = e.target.closest('[data-unscan]');
    const unpickBtn = e.target.closest('[data-unpick]');
    const jitBtn = e.target.closest('[data-jit]');
    const jitLabelBtn = e.target.closest('[data-jit-label]');
    if (unscanBtn) doUnscan(unscanBtn.dataset.unscan);
    else if (unpickBtn) doUnpick(unpickBtn.dataset.unpick);
    else if (jitBtn) doJit(jitBtn.dataset.jit, Number(jitBtn.dataset.jitQty || 1));
    else if (jitLabelBtn) printJitLabels();
  };
  const scanGridEl = body.querySelector('.scan-grid');
  if (scanGridEl) scanGridEl.addEventListener('click', scanBodyClick);
  const scanAlertEl = body.querySelector('#scanAlert');
  if (scanAlertEl) scanAlertEl.addEventListener('click', scanBodyClick);
  const packBtn = $('#scanPackBtn', body);
  if (packBtn) packBtn.addEventListener('click', doScanPack);
  const unpackBtn = $('#scanUnpackBtn', body);
  if (unpackBtn) unpackBtn.addEventListener('click', async () => { await actUnpack(shipmentId); scanCtx.modal.close(); });
  const splitBtn = $('#scanSplitBtn', body);
  if (splitBtn) splitBtn.addEventListener('click', () => { scanCtx.modal.close(); openSplitModal(shipmentId); });
  const dispatchBtn = $('#scanDispatchBtn', body);
  if (dispatchBtn) dispatchBtn.addEventListener('click', async () => { scanCtx.modal.close(); await actDispatchShipment(shipmentId); });
  const closeBtn = $('#scanCloseBtn', body);
  if (closeBtn) closeBtn.addEventListener('click', () => scanCtx.modal.close());
}

function scanFeedback(alert) {
  if (!scanCtx) return;
  scanCtx.alert = alert;
  renderScanModal();
}

async function reloadScanDetail() {
  if (!scanCtx) return;
  scanCtx.detail = await loadBoxDetail(scanCtx.shipmentId);
  renderScanModal();
}

async function handleScanInput() {
  const input = $('#scanInput', scanCtx.modal.modal);
  if (!input) return;
  const raw = input.value.trim();
  if (!raw) return;
  input.value = '';
  const dec = decodeSerialScan(raw);
  if (!dec.valid) {
    playErr();
    flash('err', '잘못된 바코드', '<span class="mono">' + esc(dec.serial || raw) + '</span><br>고유번호 체크섬이 맞지 않습니다');
    scanFeedback({ kind: 'err', text: '바코드를 잘못 읽었습니다. 고유번호를 확인하세요: ' + (dec.serial || raw) });
    return;
  }
  try {
    const res = await rpc('fc_scan_serial_to_box', { p_shipment_id: scanCtx.shipmentId, p_serial_no: dec.serial });
    playOk();
    flash('ok', res.display_name || '통과', '<span class="mono">' + esc(res.serial_no) + '</span> · ' + res.boxed_qty + '/' + res.needed + (res.all_boxed ? ' · 전부 스캔 완료!' : ''));
    await reloadScanDetail();
    scanCtx.alert = { kind: 'ok', text: '통과 · ' + res.serial_no + ' · ' + (res.display_name || res.sku) + ' (' + res.boxed_qty + '/' + res.needed + ')' };
    renderScanModal();
  } catch (err) {
    playErr();
    flash('err', '거절', esc(err.message || '스캔 실패'));
    const extra = err.code === 'already_shipped' ? '<br><button class="btn small" type="button" data-goto-returns="' + esc(dec.serial) + '">고유번호·반품에서 이력 보기</button>' : '';
    scanFeedback({ kind: 'err', text: err.message || '스캔할 수 없습니다', extraHtml: extra });
    const gotoBtn = $('[data-goto-returns]', scanCtx.modal.modal);
    if (gotoBtn) gotoBtn.addEventListener('click', () => { const s = gotoBtn.dataset.gotoReturns; scanCtx.modal.close(); switchView('returns').then(() => lookupSerial(s)); });
  }
}

async function doUnscan(serialNo) {
  try {
    const res = await rpc('fc_unscan_serial', { p_shipment_id: scanCtx.shipmentId, p_serial_no: serialNo });
    playOk();
    await reloadScanDetail();
    scanCtx.alert = { kind: 'info', text: '스캔 취소 · ' + res.serial_no + ' → 창고재고(IN_STOCK)로 되돌렸습니다' };
    renderScanModal();
  } catch (err) { playErr(); scanFeedback({ kind: 'err', text: err.message }); }
}

async function doUnpick(serialNo) {
  try {
    const res = await rpc('fc_unpick_confirm', { p_shipment_id: scanCtx.shipmentId, p_serial_no: serialNo });
    playOk();
    await reloadScanDetail();
    scanCtx.alert = { kind: 'info', text: '실물 회수 확인 · ' + res.serial_no + ' → 창고재고(IN_STOCK)로 복귀했습니다' };
    renderScanModal();
  } catch (err) { playErr(); scanFeedback({ kind: 'err', text: err.message }); }
}

async function doJit(orderItemId, qty) {
  try {
    const res = await rpc('fc_jit_issue', { p_shipment_id: scanCtx.shipmentId, p_order_item_id: orderItemId, p_qty: Math.max(1, qty) });
    playOk();
    scanCtx.jitSerials = res.serials || [];
    await reloadScanDetail();
    scanCtx.alert = { kind: 'ok', text: '출고분 즉석 발급 ' + res.qty + '개 · ' + scanCtx.jitSerials.join(', ') + ' — 라벨을 인쇄해 붙이세요',
      extraHtml: ' <button class="btn small" type="button" data-jit-label>JIT 라벨 인쇄 (열전사 40×20)</button>' };
    renderScanModal();
  } catch (err) { playErr(); scanFeedback({ kind: 'err', text: err.message }); }
}

async function printJitLabels() {
  const serials = scanCtx && scanCtx.jitSerials ? scanCtx.jitSerials : [];
  if (!serials.length) { toast('인쇄할 즉석 발급 고유번호가 없습니다', 'err'); return; }
  const detail = scanCtx.detail;
  const sku = (detail.orderItems.find((it) => serials.length && it.sku) || {}).sku || '';
  const rows = serials.map((s) => ({ serial_no: s, sku, name: itemName(sku) }));
  try {
    await printSerialsFlow(rows, { preset: 'THERMAL_40x20', format: 'code128', kind: 'JIT', title: '출고분 즉석 발급 라벨', boundary: false, lockBoundary: true, autoAttach: true });
  } catch (err) { toast(err.message, 'err'); }
}

async function doScanPack() {
  if (!scanCtx) return;
  const shipmentId = scanCtx.shipmentId;
  const ok = await actPack(shipmentId);
  if (!ok) return;
  playOk();
  flash('ok', '출고 완료', '박스 #' + shipmentId);
  scanCtx.modal.close();
  if (device.autoNext) {
    const next = state.out.ships.filter((s) => s.status === 'OPEN' && s.shipment_id !== shipmentId).sort((a, b) => a.shipment_id - b.shipment_id)[0];
    if (next) { await openScan(next.shipment_id); return; }
  }
  toast('출고 완료(PACKED). 막판에 [일괄 카페24 발송처리]를 누르세요', 'ok', 3200);
}

/* =====================================================================
   라벨 인쇄 · 초기 벌크 전환
   ===================================================================== */
async function printSerialsFlow(serials, opts) {
  const o = opts || {};
  if (!serials || !serials.length) { toast('인쇄할 고유번호가 없습니다', 'err'); return; }
  const preset = o.preset || $('#lblPreset').value || 'ILABEL880';
  const startCell = Math.max(1, Number(o.startCell || $('#lblStart').value || 1));
  const kind = o.kind || 'RECEIVE';
  const batch = await rpc('fc_label_batch_create', {
    p_serials: serials.map((s) => s.serial_no), p_preset: preset, p_start_cell: startCell, p_kind: kind, p_note: o.note || ''
  });
  openPrinterForBatch(batch.batch_id, serials, { ...o, preset, startSlot: startCell, kind });
}

function openPrinterForBatch(batchId, rows, o) {
  printer.open(rows, {
    preset: o.preset, format: o.format, startSlot: o.startSlot || 1,
    title: o.title || ('고유번호 라벨 · 배치 #' + batchId),
    confirmText: '인쇄 완료 확인',
    lockBoundary: !!o.lockBoundary, boundary: o.lockBoundary ? false : undefined,
    onConfirm: async () => {
      await rpc('fc_label_batch_confirm', { p_batch_id: batchId });
      let attached = false;
      if (o.autoAttach && can('can_inbound')) {
        try { await rpc('fc_label_batch_attach', { p_batch_id: batchId }); attached = true; } catch (e) {}
      }
      toast(attached ? '인쇄·부착 완료로 기록했습니다' : '인쇄 완료로 기록했습니다. 붙인 뒤 [최근 라벨 배치]에서 [부착 완료]를 누르세요', 'ok', 3600);
      if (state.loaded.labels) { await Promise.all([loadUnprinted(), loadBatches()]).catch(() => {}); }
      if (o.onDone) { try { o.onDone(); } catch (e) {} }
    }
  });
}

/* ---------- 라벨 도면 미리보기·칸 선택 (입고·배치 생성 전에도 도면을 바로 본다) ---------- */
function labelPreviewRows() {
  return [
    { serial_no: makeSerial('00000097'), sku: 'FCV-EX-001', name: '예시 품목 · 액정 모듈' },
    { serial_no: makeSerial('00000098'), sku: 'FCV-EX-001', name: '예시 품목 · 액정 모듈' },
    { serial_no: makeSerial('00000099'), sku: 'FCV-EX-001', name: '예시 품목 · 액정 모듈' },
    { serial_no: makeSerial('00000100'), sku: 'FCV-EX-002', name: '예시 품목 · 배터리' },
    { serial_no: makeSerial('00000101'), sku: 'FCV-EX-002', name: '예시 품목 · 배터리' }
  ];
}

function applyPreviewLabelSettings(info) {
  if (!info) return;
  const lp = $('#lblPreset');
  if (lp && info.preset) lp.value = info.preset;
  const ls = $('#lblStart');
  if (ls && info.startSlot != null) ls.value = String(info.startSlot);
  const lf = $('#lblFormat');
  if (lf && info.format) lf.value = info.format;
}

function openLabelPreview(opts) {
  const o = opts || {};
  const preset = o.preset || ($('#lblPreset') && $('#lblPreset').value) || 'ILABEL880';
  const startSlot = Number(o.startSlot || ($('#lblStart') && $('#lblStart').value) || 1);
  const format = o.format || ($('#lblFormat') && $('#lblFormat').value) || 'qr';
  return printer.open(labelPreviewRows(), {
    preset, startSlot, format,
    title: '라벨 도면 미리보기 · 칸 선택',
    preview: true,
    onChange: (info) => applyPreviewLabelSettings(info),
    onClose: (info) => applyPreviewLabelSettings(info)
  });
}

async function loadLabels() {
  ensureLabelBatchHandlers();
  state.loaded.labels = true;
  await refreshCoreStock();
  await Promise.all([loadUnprinted(), loadBatches(), loadAuditPending()]);
  renderConvProgress();
  renderConvTable();
}

async function loadUnprinted() {
  const serials = await fetchAll('fc_serials', 'serial_no,sku,status,received_at,label_printed_at', {
    filter: (q) => q.is('label_printed_at', null).in('status', ['IN_STOCK', 'RESERVED']),
    order: 'serial_no', maxRows: 2000, pageSize: 1000
  });
  const map = new Map();
  serials.forEach((s) => {
    if (!map.has(s.sku)) map.set(s.sku, { sku: s.sku, name: itemName(s.sku), serials: [] });
    map.get(s.sku).serials.push(s.serial_no);
  });
  state.labels.unprinted = Array.from(map.values()).sort((a, b) => a.sku.localeCompare(b.sku));
  state.labels.unprinted.forEach((g) => { if (state.labels.qty[g.sku] == null) state.labels.qty[g.sku] = 1; });
  renderUnprinted();
}

function renderUnprinted() {
  const wrap = $('#unprintedList');
  if (!wrap) return;
  const q = (state.labels.printSearch || '').trim().toLowerCase();
  const groups = state.labels.unprinted.filter((g) => !q || (g.sku + ' ' + g.name).toLowerCase().includes(q));
  const total = groups.reduce((a, g) => a + g.serials.length, 0);
  const info = $('#unprintedInfo');
  if (info) info.textContent = '품목 ' + groups.length + '개 · 미출력 고유번호 ' + total + '개';
  if (!groups.length) { wrap.innerHTML = '<div class="dim small">미출력 고유번호가 없습니다.</div>'; return; }
  wrap.innerHTML = groups.slice(0, 400).map((g) => {
    const qty = Math.min(g.serials.length, Math.max(0, Number(state.labels.qty[g.sku] || 0)));
    return '<div class="lbl-group-row" data-unp-sku="' + esc(g.sku) + '">' +
      '<div class="lg-main"><div class="lg-sku">' + esc(g.sku) + ' · 미출력 ' + g.serials.length + '개</div><div class="lg-name">' + esc(g.name) + '</div></div>' +
      '<div class="lg-side"><input class="input mono" type="number" min="0" max="' + g.serials.length + '" value="' + qty + '" data-unp-qty="' + esc(g.sku) + '" aria-label="출력 매수" />' +
      '<button class="btn small ghost" type="button" data-unp-max="' + esc(g.sku) + '">최대</button></div>' +
    '</div>';
  }).join('');
}

function ensureLabelBatchHandlers() {
  if (ensureLabelBatchHandlers.done) return;
  ensureLabelBatchHandlers.done = true;
  const list = $('#batchList');
  if (list) {
    list.addEventListener('click', async (e) => {
      const confirmBtn = e.target.closest('[data-batch-confirm]');
      const attachBtn = e.target.closest('[data-batch-attach]');
      const reopenBtn = e.target.closest('[data-batch-reopen]');
      const reprintBtn = e.target.closest('[data-batch-reprint]');
      try {
        if (confirmBtn) {
          confirmBtn.disabled = true;
          await rpc('fc_label_batch_confirm', { p_batch_id: Number(confirmBtn.dataset.batchConfirm) });
          toast('인쇄 완료로 기록했습니다', 'ok');
          await Promise.all([loadBatches(), loadAuditPending()]);
        } else if (attachBtn) {
          attachBtn.disabled = true;
          const res = await rpc('fc_label_batch_attach', { p_batch_id: Number(attachBtn.dataset.batchAttach) });
          toast('부착 완료 — 전환완료 품목 ' + ((res.converted_skus || []).length) + '개', 'ok');
          await refreshCoreStock();
          await Promise.all([loadBatches(), loadAuditPending()]);
          renderConvProgress(); renderConvTable();
        } else if (reopenBtn) {
          const batchId = Number(reopenBtn.dataset.batchReopen);
          const rows = await batchRowsFor(batchId);
          printer.open(rows, {
            preset: reopenBtn.dataset.preset || 'ILABEL880', title: '라벨 배치 #' + batchId, confirmText: '인쇄 완료 확인',
            onConfirm: async () => {
              await rpc('fc_label_batch_confirm', { p_batch_id: batchId });
              toast('인쇄 완료로 기록했습니다', 'ok');
              await Promise.all([loadBatches(), loadUnprinted()]);
            }
          });
        } else if (reprintBtn) {
          const batchId = Number(reprintBtn.dataset.batchReprint);
          const rows = await batchRowsFor(batchId);
          await printSerialsFlow(rows, { preset: reprintBtn.dataset.preset || $('#lblPreset').value, kind: 'REPRINT', title: '재출력 (원 배치 #' + batchId + ')' });
        }
      } catch (err) { toast(err.message, 'err', 3800); if (confirmBtn) confirmBtn.disabled = false; if (attachBtn) attachBtn.disabled = false; }
    });
  }
}

async function batchRowsFor(batchId) {
  const { data } = await sb.from('fc_label_batch_serials').select('serial_no,sku,cell_no').eq('batch_id', batchId).order('cell_no', { ascending: true });
  return (data || []).map((r) => ({ serial_no: r.serial_no, sku: r.sku || '', name: itemName(r.sku) }));
}

async function loadBatches() {
  const { data: batches } = await sb.from('fc_label_batches').select('*').order('batch_id', { ascending: false }).limit(12);
  const list = batches || [];
  state.labels.batches = list;
  const ids = list.map((b) => b.batch_id);
  let rows = [];
  if (ids.length) {
    const res = await sb.from('fc_label_batch_serials').select('batch_id,serial_no,sku,cell_no').in('batch_id', ids).limit(1000);
    rows = res.data || [];
  }
  state.labels.batchRows = {};
  rows.forEach((r) => { (state.labels.batchRows[r.batch_id] = state.labels.batchRows[r.batch_id] || []).push(r); });
  renderBatches();
}

const BATCH_KIND_KO = { RECEIVE: '입고', INITIAL_BULK: '초기 벌크', JIT: '즉석 발급', REPRINT: '재출력' };
const BATCH_STATUS_KO = { CREATED: '인쇄 전', PRINTED: '인쇄 완료', ATTACHED: '부착 완료', CANCELED: '취소' };

function renderBatches() {
  const wrap = $('#batchList');
  if (!wrap) return;
  const list = state.labels.batches;
  if (!list.length) { wrap.innerHTML = '<div class="dim small">라벨 배치 기록이 없습니다.</div>'; return; }
  wrap.innerHTML = list.map((b) => {
    const cls = b.status === 'ATTACHED' ? 'ok' : b.status === 'PRINTED' ? 'blue' : b.status === 'CREATED' ? 'warn' : 'gray';
    const actions = [];
    if (b.status === 'CREATED') actions.push('<button class="btn small primary" type="button" data-batch-reopen="' + b.batch_id + '" data-preset="' + esc(b.preset) + '">열어서 인쇄</button>');
    if (b.status === 'CREATED') actions.push('<button class="btn small" type="button" data-batch-confirm="' + b.batch_id + '">인쇄 완료 확인</button>');
    if (b.status === 'PRINTED') actions.push('<button class="btn small primary" type="button" data-batch-attach="' + b.batch_id + '">부착 완료</button>');
    if (b.status === 'PRINTED' || b.status === 'ATTACHED') actions.push('<button class="btn small ghost" type="button" data-batch-reprint="' + b.batch_id + '" data-preset="' + esc(b.preset) + '">재출력</button>');
    return '<div class="batch-row"><div class="b-main"><b>#' + b.batch_id + '</b> ' + esc(BATCH_KIND_KO[b.kind] || b.kind) + ' · ' + esc(b.preset) + ' · ' + (b.cell_count || 0) + '매 ' +
      '<span class="badge ' + cls + '">' + esc(BATCH_STATUS_KO[b.status] || b.status) + '</span>' +
      '<div class="dim small">' + esc(kstDateTime(b.created_at)) + (b.created_by ? ' · ' + esc(b.created_by) : '') + '</div></div>' +
      '<div class="b-actions">' + actions.join('') + '</div></div>';
  }).join('');
}

function renderConvProgress() {
  const wrap = $('#convProgress');
  if (!wrap) return;
  const sv = state.stockView;
  const counts = { UNLABELED: 0, AUDITED: 0, LABELING: 0, CONVERTED: 0 };
  let unlabeled = 0, locked = 0, inStock = 0;
  sv.forEach((s) => {
    counts[s.migration_status] = (counts[s.migration_status] || 0) + 1;
    unlabeled += s.unlabeled_qty || 0;
    inStock += s.in_stock_qty || 0;
    if (s.push_locked) locked += 1;
  });
  const cell = (label, val, cls) => '<div class="stat ' + (cls || '') + '"><b>' + val + '</b><span>' + label + '</span></div>';
  wrap.innerHTML =
    cell('전체 품목', fmtNum(sv.length)) +
    cell('미착수 UNLABELED', fmtNum(counts.UNLABELED || 0), counts.UNLABELED ? 'warn' : '') +
    cell('실사완료 AUDITED', fmtNum(counts.AUDITED || 0)) +
    cell('부착중 LABELING', fmtNum(counts.LABELING || 0)) +
    cell('전환완료 CONVERTED', fmtNum(counts.CONVERTED || 0), 'ok') +
    cell('미부착 잔여 수량', fmtNum(unlabeled), unlabeled ? 'warn' : 'ok') +
    cell('창고재고 시리얼', fmtNum(inStock)) +
    cell('push 잠금 품목', fmtNum(locked));
  const info = $('#convInfo');
  if (info) info.textContent = '품목 실사 → 라벨 발행 → 부착 완료 순서로 전환합니다 (미부착 0 + 부착 안 된 시리얼 0 이면 CONVERTED)';
}

function convRows() {
  const f = state.labels.convFilter;
  const q = (state.labels.convSearch || '').trim().toLowerCase();
  let rows = state.stockView.filter((s) => {
    if (f === 'todo') return s.migration_status !== 'CONVERTED' && ((s.unlabeled_qty || 0) > 0 || ['UNLABELED', 'AUDITED', 'LABELING'].includes(s.migration_status));
    if (f === 'unlabeled') return (s.unlabeled_qty || 0) > 0;
    return true;
  });
  if (q) rows = rows.filter((s) => (s.sku + ' ' + (s.display_name || '') + ' ' + (s.product_name || '') + ' ' + (s.option_name || '')).toLowerCase().includes(q));
  return rows;
}

const MIG_KO = { UNLABELED: '미착수', AUDITED: '실사완료', LABELING: '부착중', CONVERTED: '전환완료' };

function renderConvTable() {
  const rows = convRows();
  const pageSize = 40;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.labels.page = Math.min(Math.max(1, state.labels.page), pages);
  const pageRows = rows.slice((state.labels.page - 1) * pageSize, state.labels.page * pageSize);
  const tbl = $('#convTable');
  if (!tbl) return;
  tbl.innerHTML = '<thead><tr><th>품목</th><th>전환 상태</th><th>미부착</th><th>창고</th><th>박스</th><th>push</th><th>작업</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) => {
      const mcls = s.migration_status === 'CONVERTED' ? 'ok' : s.migration_status === 'LABELING' ? 'blue' : s.migration_status === 'AUDITED' ? 'warn' : 'gray';
      return '<tr data-conv-sku="' + esc(s.sku) + '">' +
        '<td><div class="mono small">' + esc(s.sku) + '</div><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div></td>' +
        '<td><span class="badge ' + mcls + '">' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</span></td>' +
        '<td class="mono">' + fmtNum(s.unlabeled_qty) + '</td>' +
        '<td class="mono">' + fmtNum(s.in_stock_qty) + '</td>' +
        '<td class="mono">' + fmtNum(s.boxed_qty) + '</td>' +
        '<td>' + (s.push_locked ? '<span class="badge warn">잠김</span>' : '<span class="badge ok">해제</span>') + '</td>' +
        '<td><div style="display:flex;gap:4px;flex-wrap:wrap">' +
          (can('can_adjust_stock') ? '<button class="btn small" type="button" data-conv-audit="' + esc(s.sku) + '">실사 입력</button>' : '') +
          (can('can_print_label') && (s.unlabeled_qty || 0) > 0 ? '<button class="btn small primary" type="button" data-conv-label="' + esc(s.sku) + '">라벨 발행</button>' : '') +
        '</div></td></tr>';
    }).join('') : '<tr><td colspan="7" class="dim">조건에 맞는 품목이 없습니다.</td></tr>') + '</tbody>';
  $('#convCount').textContent = rows.length + '개 품목';
  renderPager($('#convPager'), state.labels.page, pages, (p) => { state.labels.page = p; renderConvTable(); });
}

function renderPager(el, page, pages, onGo) {
  if (!el) return;
  el.innerHTML = '<button class="btn small ghost" type="button" data-pg="prev"' + (page <= 1 ? ' disabled' : '') + '>이전</button>' +
    '<span class="pg-info">' + page + ' / ' + pages + '</span>' +
    '<button class="btn small ghost" type="button" data-pg="next"' + (page >= pages ? ' disabled' : '') + '>다음</button>';
  el.onclick = (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    onGo(b.dataset.pg === 'prev' ? page - 1 : page + 1);
  };
}

async function loadAuditPending() {
  const panels = [$('#auditPending'), $('#stockAuditPending')];
  let rows = [];
  try {
    const { data } = await sb.from('fc_init_audits').select('*').eq('status', 'PENDING').order('id', { ascending: false }).limit(20);
    rows = data || [];
  } catch (e) { rows = []; }
  const html = !rows.length ? '' : '<b>초기 실사 차액 승인 대기 ' + rows.length + '건</b>' + rows.map((a) =>
    '<div class="queue-row" style="margin-top:6px">' +
      '<div class="q-main"><div class="q-name">' + esc(a.sku) + ' · ' + esc(itemName(a.sku)) + '</div>' +
      '<div class="dim small">기준 ' + a.expected_qty + ' → 실사 ' + a.counted_qty + ' (차액 ' + (a.diff > 0 ? '+' : '') + a.diff + ') · 요청 ' + esc(a.requested_by || '') + ' ' + esc(kstDateTime(a.requested_at)) + (a.note ? ' · ' + esc(a.note) : '') + '</div></div>' +
      (can('is_admin') ? '<div class="q-actions"><button class="btn small primary" type="button" data-audit-approve="' + a.id + '">승인</button><button class="btn small ghost" type="button" data-audit-reject="' + a.id + '">반려</button></div>' : '<span class="badge warn">관리자 승인 대기</span>') +
    '</div>').join('');
  panels.forEach((p) => { if (!p) return; p.hidden = !rows.length; p.innerHTML = html; });
  document.onclick = document.onclick;
  if (!window.__auditHandlersBound) {
    window.__auditHandlersBound = true;
    document.addEventListener('click', async (e) => {
      const ap = e.target.closest('[data-audit-approve]');
      const rj = e.target.closest('[data-audit-reject]');
      if (ap) {
        formModal({
          title: '초기 실사 차액 승인',
          sub: '확인 문구를 그대로 입력해야 승인됩니다: 초기실사 승인',
          fields: [{ name: 'phrase', label: '확인 문구', value: '', placeholder: '초기실사 승인', span2: true }],
          submitText: '승인',
          onSubmit: async (v) => {
            const res = await rpc('fc_initial_audit_approve', { p_audit_id: Number(ap.dataset.auditApprove), p_approve: true, p_phrase: v.phrase });
            toast('실사 차액을 승인했습니다(차액 ' + res.diff + ')', 'ok');
            await refreshCoreStock(); await loadAuditPending(); renderConvProgress(); renderConvTable();
          }
        });
      } else if (rj) {
        try {
          await rpc('fc_initial_audit_approve', { p_audit_id: Number(rj.dataset.auditReject), p_approve: false, p_phrase: '' });
          toast('실사 기록을 반려했습니다', 'ok');
          await loadAuditPending();
        } catch (err) { toast(err.message, 'err'); }
      }
    });
  }
}

/* =====================================================================
   입고
   ===================================================================== */
async function loadInbound() {
  state.loaded.inbound = true;
  await Promise.all([loadInboundItems(), loadInboundRecent()]);
}

function inboundFiltered() {
  const q = (state.in.search || '').trim().toLowerCase();
  const catSel = deepestSelected(state.in);
  return state.stockView.filter((s) => {
    if (!itemMatchesCategory(s, catSel, state.catIndex)) return false;
    if (q && !(s.sku + ' ' + (s.display_name || '') + ' ' + (s.product_name || '') + ' ' + (s.option_name || '')).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a.sku.localeCompare(b.sku));
}

async function loadInboundItems() { state.in.page = 1; renderInboundItems(); }

function renderInboundItems() {
  const rows = inboundFiltered();
  const pageSize = 30;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.in.page = Math.min(Math.max(1, state.in.page), pages);
  const pageRows = rows.slice((state.in.page - 1) * pageSize, state.in.page * pageSize);
  const tbl = $('#inItemTable');
  if (!tbl) return;
  tbl.innerHTML = '<thead><tr><th>품목</th><th>SKU</th><th>가용</th><th>미부착</th><th>창고</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) =>
      '<tr data-in-sku="' + esc(s.sku) + '" style="cursor:pointer' + (state.in.selectedSku === s.sku ? ';background:#eaf1fd' : '') + '">' +
      '<td><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div><div class="dim small">' + esc(s.option_name || '') + '</div></td>' +
      '<td class="mono small">' + esc(s.sku) + '</td><td class="mono">' + fmtNum(s.available_qty) + '</td><td class="mono">' + fmtNum(s.unlabeled_qty) + '</td><td class="mono">' + fmtNum(s.in_stock_qty) + '</td></tr>'
    ).join('') : '<tr><td colspan="5" class="dim">검색 결과가 없습니다.</td></tr>') + '</tbody>';
  renderPager($('#inPager'), state.in.page, pages, (p) => { state.in.page = p; renderInboundItems(); });
  renderInChosen();
}

function renderInChosen() {
  const el = $('#inChosen');
  const s = state.in.selectedSku ? state.stockMap.get(state.in.selectedSku) : null;
  if (!s) { el.innerHTML = '<div class="dim small">왼쪽 목록에서 품목을 고르세요.</div>'; return; }
  el.innerHTML = '<div><span>품목</span><b>' + esc(s.display_name || s.product_name) + '</b></div>' +
    '<div><span>SKU</span><b class="mono">' + esc(s.sku) + '</b></div>' +
    '<div><span>카테고리</span><b>' + esc(s.category_path || '-') + '</b></div>' +
    '<div><span>현재 가용 / 창고 / 미부착</span><b class="mono">' + fmtNum(s.available_qty) + ' / ' + fmtNum(s.in_stock_qty) + ' / ' + fmtNum(s.unlabeled_qty) + '</b></div>' +
    '<div><span>전환 상태</span><b>' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</b></div>';
  $('#inSelectedInfo').textContent = '';
}

async function loadInboundRecent() {
  const { data: receipts } = await sb.from('fc_receipts').select('*').order('id', { ascending: false }).limit(30);
  const rows = receipts || [];
  const wrap = $('#inRecent');
  if (!wrap) return;
  const KIND_KO = { RECEIVE: '입고', JIT: '즉석 발급', INITIAL_LOAD: '초기 발크', ADJUST: '조정', RETURN_RESTOCK: '반품 복귀' };
  wrap.innerHTML = rows.length ? rows.map((r) =>
    '<div class="recent-row"><div><b class="mono">' + esc(r.sku) + '</b> · ' + esc(itemName(r.sku)) + '</div>' +
    '<div class="dim small">' + esc(KIND_KO[r.kind] || r.kind) + ' · ' + (r.qty > 0 ? '+' : '') + r.qty + ' · ' + esc(kstr(r.actor)) + ' · ' + esc(kstDateTime(r.created_at)) + (r.note ? ' · ' + esc(r.note) : '') + '</div></div>'
  ).join('') : '<div class="dim small">입고 내역이 없습니다.</div>';
}
function kstr(v) { return String(v == null ? '' : v); }

async function submitInbound() {
  const sku = state.in.selectedSku;
  if (!sku) { toast('품목을 먼저 고르세요', 'err'); return; }
  const qty = Math.max(1, Math.floor(Number($('#inQty').value || 1)));
  if (qty > 500) { toast('수량은 1~500 사이여야 합니다', 'err'); return; }
  const note = $('#inNote').value.trim();
  const btn = $('#btnInSubmit');
  btn.disabled = true;
  try {
    const res = await rpc('fc_receive_and_generate', { p_sku: sku, p_qty: qty, p_note: note });
    playOk();
    state.in.receiptSerials = res.serials;
    const box = $('#inResult');
    box.hidden = false;
    box.innerHTML = '<b>고유번호 ' + res.qty + '개를 발급했습니다</b> · 접수 #' + res.receipt_id +
      '<div class="serial-list">' + res.serials.map((s) => '<span class="badge ok mono">' + esc(s) + '</span>').join('') + '</div>' +
      '<button class="btn primary small" type="button" id="btnInLabelPrint">라벨 출력 (' + res.qty + '매)</button>';
    $('#btnInLabelPrint').addEventListener('click', async () => {
      const rows = res.serials.map((s) => ({ serial_no: s, sku, name: itemName(sku) }));
      try {
        await printSerialsFlow(rows, { preset: $('#lblPreset').value || 'ILABEL880', startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'RECEIVE', title: '입고 라벨 · ' + itemName(sku) });
      } catch (err) { toast(err.message, 'err'); }
    });
    $('#inNote').value = '';
    await refreshCoreStock();
    await Promise.all([loadInboundRecent(), loadInboundItems()]);
  } catch (err) {
    toast(err.message, 'err', 4000);
  } finally { btn.disabled = false; }
}

/* =====================================================================
   재고
   ===================================================================== */
async function loadStock() {
  if (!state.stockView.length) await refreshCoreStock();
  ensureStockAuditPanel();
  renderStock();
  loadAuditPending();
}

function ensureStockAuditPanel() {
  if ($('#stockAuditPending')) return;
  const view = $('#view-stock');
  const div = document.createElement('div');
  div.className = 'warn-box';
  div.id = 'stockAuditPending';
  div.hidden = true;
  div.style.marginTop = '12px';
  view.appendChild(div);
}

function stockFiltered() {
  const f = state.stock;
  const q = (f.search || '').trim().toLowerCase();
  const catSel = deepestSelected(f);
  return state.stockView.filter((s) => {
    if (!itemMatchesCategory(s, catSel, state.catIndex)) return false;
    if (f.part && s.part_group !== f.part) return false;
    if (f.migration && s.migration_status !== f.migration) return false;
    if (f.onlyStock && !((s.physical_qty || 0) > 0 || (s.available_qty || 0) > 0)) return false;
    if (q && !(s.sku + ' ' + (s.display_name || '') + ' ' + (s.product_name || '') + ' ' + (s.option_name || '') + ' ' + (s.model || '')).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a.sku.localeCompare(b.sku));
}

function kstDateTimeFull(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/* 재고 탭 [재고 엑셀 받기] — 현재 화면 필터(분류·부품군·전환상태·검색어) 결과 전체를 .xlsx 로 */
function downloadStockExcel() {
  if (typeof XLSX === 'undefined') { toast('엑셀 라이브러리를 불러오지 못했습니다', 'err', 3600); return; }
  const rows = stockFiltered();
  if (!rows.length) { toast('내려받을 재고가 없습니다', 'err'); return; }
  try {
    const wb = buildStockExcelWorkbook(XLSX, rows, state.catIndex, { formatTime: kstDateTimeFull });
    const name = stockExcelFileName(todayKst());
    XLSX.writeFile(wb, name);
    toast('재고 엑셀을 저장했습니다 · ' + rows.length + '개 품목 · ' + name, 'ok', 3600);
  } catch (err) {
    toast('재고 엑셀을 만들지 못했습니다: ' + ((err && err.message) || ''), 'err', 4200);
  }
}

function renderStock() {
  const rows = stockFiltered();
  const sum = rows.reduce((a, s) => {
    a.physical += s.physical_qty || 0; a.available += s.available_qty || 0; a.reserved += s.reserved_qty || 0;
    a.boxed += s.boxed_qty || 0; a.unlabeled += s.unlabeled_qty || 0; a.discarded += s.discarded_qty || 0; a.inStock += s.in_stock_qty || 0;
    return a;
  }, { physical: 0, available: 0, reserved: 0, boxed: 0, unlabeled: 0, discarded: 0, inStock: 0 });
  const stats = $('#stockStats');
  if (stats) {
    const cell = (label, val) => '<div class="stat"><b>' + fmtNum(val) + '</b><span>' + label + '</span></div>';
    stats.innerHTML = cell('품목', rows.length) + cell('총 실물', sum.physical) + cell('가용', sum.available) + cell('예약', sum.reserved) +
      cell('박스 작업중', sum.boxed) + cell('창고재고', sum.inStock) + cell('미부착', sum.unlabeled) + cell('폐기', sum.discarded);
  }
  const pageSize = 80;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.stock.page = Math.min(Math.max(1, state.stock.page), pages);
  const pageRows = rows.slice((state.stock.page - 1) * pageSize, state.stock.page * pageSize);
  const tbl = $('#stockTable');
  if (!tbl) return;
  tbl.innerHTML = '<thead><tr><th>품목</th><th>가용</th><th>예약</th><th>박스</th><th>총 실물</th><th>창고</th><th>미부착</th><th>폐기</th><th>전환</th><th>카페24 push</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) => {
      const mcls = s.migration_status === 'CONVERTED' ? 'ok' : s.migration_status === 'LABELING' ? 'blue' : s.migration_status === 'AUDITED' ? 'warn' : 'gray';
      return '<tr data-stock-sku="' + esc(s.sku) + '" style="cursor:pointer">' +
        '<td><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div><div class="dim small mono">' + esc(s.sku) + (s.option_name ? ' · ' + esc(s.option_name) : '') + ' · ' + esc(s.model || '') + (s.part_group ? ' / ' + esc(s.part_group) : '') + '</div></td>' +
        '<td class="mono"><b>' + fmtNum(s.available_qty) + '</b></td><td class="mono">' + fmtNum(s.reserved_qty) + '</td><td class="mono">' + fmtNum(s.boxed_qty) + '</td>' +
        '<td class="mono">' + fmtNum(s.physical_qty) + '</td><td class="mono">' + fmtNum(s.in_stock_qty) + '</td><td class="mono">' + fmtNum(s.unlabeled_qty) + '</td><td class="mono">' + fmtNum(s.discarded_qty) + '</td>' +
        '<td><span class="badge ' + mcls + '">' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</span>' + (s.push_locked ? ' <span class="badge warn">잠김</span>' : '') + '</td>' +
        '<td class="mono small">' + (s.last_pushed_qty == null ? '-' : fmtNum(s.last_pushed_qty)) + '</td></tr>';
    }).join('') : '<tr><td colspan="10" class="dim">조건에 맞는 품목이 없습니다.</td></tr>') + '</tbody>';
  $('#stockCount').textContent = rows.length + '개 품목';
  renderPager($('#stockPager'), state.stock.page, pages, (p) => { state.stock.page = p; renderStock(); });
}

const SERIAL_STATUS_KO = { IN_STOCK: '창고재고', RESERVED: '박스(출고 대기)', SHIPPED: '출고됨', RETURNED: '반품 도착', DISCARDED: '폐기', VOID: '무효' };
const SERIAL_STATUS_CLS = { IN_STOCK: 'ok', RESERVED: 'blue', SHIPPED: 'gray', RETURNED: 'warn', DISCARDED: 'err', VOID: 'gray' };

async function openStockDetail(sku) {
  const s = state.stockMap.get(sku);
  if (!s) { toast('품목을 찾을 수 없습니다', 'err'); return; }
  const { data: serials } = await sb.from('fc_serials')
    .select('serial_no,status,origin,label_printed_at,label_attached_at,received_at,last_order_id,last_tracking_no')
    .eq('sku', sku).order('serial_no', { ascending: false }).limit(300);
  const list = serials || [];
  const counts = {};
  list.forEach((x) => { counts[x.status] = (counts[x.status] || 0) + 1; });
  const body =
    '<div class="kv">' +
      '<div><span>품목</span><b>' + esc(s.display_name || s.product_name) + '</b></div>' +
      '<div><span>SKU</span><b class="mono">' + esc(s.sku) + '</b></div>' +
      '<div><span>옵션</span><b>' + esc(s.option_name || '-') + '</b></div>' +
      '<div><span>분류</span><b>' + esc(s.category_path || '-') + '</b></div>' +
      '<div><span>가용 = 미부착 + 창고 − 예약</span><b class="mono">' + fmtNum(s.available_qty) + ' = ' + fmtNum(s.unlabeled_qty) + ' + ' + fmtNum(s.in_stock_qty) + ' − ' + fmtNum(s.reserved_qty) + '</b></div>' +
      '<div><span>박스 작업중 / 총 실물 / 폐기</span><b class="mono">' + fmtNum(s.boxed_qty) + ' / ' + fmtNum(s.physical_qty) + ' / ' + fmtNum(s.discarded_qty) + '</b></div>' +
      '<div><span>카페24 push</span><b>' + (s.last_pushed_qty == null ? '-' : fmtNum(s.last_pushed_qty)) + (s.push_locked ? ' (잠김 · 초기 미전환)' : '') + ' · version ' + esc(s.version) + '</b></div>' +
    '</div>' +
    '<div style="display:flex;gap:6px;margin:10px 0;flex-wrap:wrap">' +
      (can('can_adjust_stock') ? '<button class="btn primary" type="button" id="sdAdjust">실사 조정</button>' : '') +
      (can('can_adjust_stock') ? '<button class="btn" type="button" id="sdAudit">초기 실사 입력</button>' : '') +
    '</div>' +
    '<div class="dim small" style="margin-bottom:6px">시리얼 최근 300개' + (list.length >= 300 ? ' (300개 상한)' : '') + ' · 상태별: ' +
      Object.keys(SERIAL_STATUS_KO).map((k) => k + ' ' + (counts[k] || 0)).join(' · ') + '</div>' +
    '<div class="table-wrap" style="max-height:280px;overflow:auto"><table class="table"><thead><tr><th>고유번호</th><th>상태</th><th>원산지</th><th>라벨 인쇄/부착</th><th>입고일</th><th>최근 송장</th></tr></thead><tbody>' +
    (list.length ? list.map((x) => '<tr><td class="mono">' + esc(x.serial_no) + '</td><td><span class="badge ' + (SERIAL_STATUS_CLS[x.status] || 'gray') + '">' + esc(SERIAL_STATUS_KO[x.status] || x.status) + '</span></td>' +
      '<td class="small">' + esc(x.origin) + '</td><td class="small">' + (x.label_printed_at ? '인쇄' : '미인쇄') + ' / ' + (x.label_attached_at ? '부착' : '미부착') + '</td>' +
      '<td class="small mono">' + esc(kstDate(x.received_at)) + '</td><td class="mono small">' + esc(x.last_tracking_no || '-') + '</td></tr>').join('') : '<tr><td colspan="6" class="dim">시리얼이 아직 없습니다(미부착 버킷 상태).</td></tr>') +
    '</tbody></table></div>';
  const ctl = showModal({ title: '재고 상세 · ' + s.sku, wide: true, bodyHtml: body });
  const adjustBtn = $('#sdAdjust', ctl.body);
  if (adjustBtn) adjustBtn.addEventListener('click', () => { ctl.close(); openStockAdjustModal(sku); });
  const auditBtn = $('#sdAudit', ctl.body);
  if (auditBtn) auditBtn.addEventListener('click', () => { ctl.close(); openAuditSubmitModal(sku); });
}

function openStockAdjustModal(sku) {
  const s = state.stockMap.get(sku);
  formModal({
    title: '실사 조정 · ' + sku,
    sub: itemName(sku) + ' · 현재 총 실물 ' + s.physical_qty + ' (미부착 ' + s.unlabeled_qty + ' · 창고 ' + s.in_stock_qty + ' · 박스 ' + s.boxed_qty + ')',
    fields: [
      { name: 'counted', label: '실제로 센 수량', type: 'number', min: 0, value: s.physical_qty, mono: true },
      { name: 'reason', label: '사유 (필수)', value: '', placeholder: '예: 파손 1개 폐기', span2: true }
    ],
    submitText: '실사 조정 반영',
    onSubmit: async (v) => {
      const res = await rpc('fc_stock_adjust', { p_sku: sku, p_new_counted: Number(v.counted), p_reason: v.reason, p_expected_version: Number(s.version) });
      if (!res.changed) toast('수량이 같아 변경이 없습니다', 'ok');
      else toast('실사 조정 완료 · 폐기 +' + res.discarded_added + ' · 복구 ' + res.restored + ' · 미부착 변동 ' + res.unlabeled_delta, 'ok', 3200);
      await refreshCoreStock(); renderStock(); if (state.loaded.labels) { renderConvProgress(); renderConvTable(); }
    }
  });
}

function openAuditSubmitModal(sku) {
  const s = state.stockMap.get(sku);
  formModal({
    title: '초기 실사 입력 · ' + sku,
    sub: itemName(sku) + ' · 기준 수량(미부착+창고+박스) ' + s.physical_qty,
    fields: [
      { name: 'counted', label: '실사 수량', type: 'number', min: 0, value: s.physical_qty, mono: true },
      { name: 'note', label: '메모 (선택)', value: '', span2: true }
    ],
    submitText: '실사 기록',
    onSubmit: async (v) => {
      const res = await rpc('fc_initial_audit_submit', { p_sku: sku, p_counted_qty: Number(v.counted), p_note: v.note || '' });
      if (res.status === 'APPROVED') toast('실사 일치 — 실사완료(AUDITED)로 표시했습니다', 'ok');
      else toast('차액 ' + (res.diff > 0 ? '+' : '') + res.diff + ' → 관리자 승인 대기(PENDING)로 보류했습니다', '', 3600);
      await refreshCoreStock(); renderStock(); await loadAuditPending(); if (state.loaded.labels) { renderConvProgress(); renderConvTable(); }
    }
  });
}

/* =====================================================================
   고유번호 · 반품
   ===================================================================== */
const EVENT_LABELS = {
  RECEIVED: '입고', JIT_ISSUED: '즉석 발급', LABEL_PRINTED: '라벨 인쇄', LABEL_REPRINTED: '라벨 재출력',
  LABEL_ATTACHED: '라벨 부착', BOX_BOUND: '박스 스캔', UNSCAN: '스캔 취소', UNPICK_REQUESTED: '박스에서 빼기 요청',
  UNPICK_CONFIRMED: '실물 회수 확인', SHIPPED: '출고 확정', RETURN_ARRIVED: '반품 도착',
  RETURN_INSPECT_GOOD: '반품 검수 양품', RETURN_INSPECT_DISCARD: '반품 검수 폐기', DISCARDED: '폐기',
  ADJUST_IN: '조정 복구', ADJUST_OUT: '조정 차감', VOIDED: '무효', INITIAL_AUDIT_DIFF: '초기 실사 차액', INITIAL_SURPLUS: '초기 실사 초과', NOTE: '메모'
};
const EVENT_GROUPS = {
  inbound: ['RECEIVED', 'JIT_ISSUED'],
  outbound: ['BOX_BOUND', 'UNSCAN', 'UNPICK_REQUESTED', 'UNPICK_CONFIRMED', 'SHIPPED'],
  return: ['RETURN_ARRIVED', 'RETURN_INSPECT_GOOD'],
  discard: ['DISCARDED', 'RETURN_INSPECT_DISCARD'],
  label: ['LABEL_PRINTED', 'LABEL_REPRINTED', 'LABEL_ATTACHED'],
  adjust: ['ADJUST_IN', 'ADJUST_OUT', 'INITIAL_AUDIT_DIFF', 'INITIAL_SURPLUS', 'VOIDED']
};

async function loadReturns() {
  state.loaded.returns = true;
  await loadReturnQueue();
  const input = $('#retScanInput');
  if (input) input.focus();
}

async function lookupSerial(raw) {
  const dec = decodeSerialScan(raw);
  if (!dec.valid) {
    playErr();
    $('#retScanHint').textContent = '바코드를 잘못 읽었습니다: ' + (dec.serial || raw);
    toast('바코드를 잘못 읽었습니다', 'err');
    return;
  }
  try {
    const res = await rpc('fc_return_scan', { p_serial_no: dec.serial });
    state.retCard = res;
    renderSerialCard(res);
    playOk();
    await loadReturnQueue();
  } catch (err) { playErr(); toast(err.message, 'err', 3600); }
}

function renderSerialCard(res) {
  const wrap = $('#serialCard');
  wrap.hidden = false;
  const s = res.serial;
  const q = res.queue;
  const actions = [];
  if (s.status === 'SHIPPED' && !q) actions.push('<button class="btn primary" type="button" data-ret-arrive-manual="' + esc(s.serial_no) + '">수동 반품 접수</button>');
  if (q && q.status === 'OPEN') actions.push('<button class="btn primary" type="button" data-ret-arrive="' + q.id + '" data-ret-serial="' + esc(s.serial_no) + '">반품 입고</button>');
  if (q && q.status === 'RETURN_RECEIVED') {
    if (can('can_outbound')) actions.push('<button class="btn primary" type="button" data-ret-inspect="' + q.id + '" data-action="GOOD">양품 복귀</button>');
    if (can('can_adjust_stock')) actions.push('<button class="btn danger" type="button" data-ret-inspect="' + q.id + '" data-action="DISCARD">폐기</button>');
  }
  const timeline = (res.events || []).map((e) =>
    '<div class="tl-row"><div class="tl-head"><span class="tl-type">' + esc(EVENT_LABELS[e.event_type] || e.event_type) + '</span>' +
    (e.from_status || e.to_status ? '<span class="badge">' + esc(e.from_status || '·') + ' → ' + esc(e.to_status || '·') + '</span>' : '') +
    '<span class="tl-time">' + esc(kstDateTime(e.created_at)) + '</span></div>' +
    '<div class="tl-note">' + (e.order_id ? '주문 ' + esc(e.order_id) + ' · ' : '') + (e.tracking_no ? '송장 ' + esc(e.tracking_no) + ' · ' : '') +
    (e.customer_name ? esc(e.customer_name) + ' · ' : '') + esc(e.actor || '') + (e.note ? ' · ' + esc(e.note) : '') + '</div></div>'
  ).join('') || '<div class="dim small">이력이 없습니다.</div>';
  wrap.innerHTML = '<div class="panel panel-pad">' +
    '<div class="panel-head"><h2 class="panel-title mono">' + esc(s.serial_no) + ' <span class="badge ' + (SERIAL_STATUS_CLS[s.status] || 'gray') + '">' + esc(SERIAL_STATUS_KO[s.status] || s.status) + '</span></h2>' +
      '<span class="dim small">' + esc(s.origin) + ' · 출고 ' + (s.ship_count || 0) + '회</span></div>' +
    '<div class="serial-card-grid">' +
      '<div>' +
        '<div class="kv">' +
          '<div><span>품목</span><b>' + esc(s.display_name || s.product_name) + (s.option_name ? ' / ' + esc(s.option_name) : '') + '</b></div>' +
          '<div><span>SKU</span><b class="mono">' + esc(s.sku) + '</b></div>' +
          '<div><span>입고일</span><b>' + esc(kstDateTime(s.received_at)) + '</b></div>' +
          '<div><span>라벨 인쇄 / 부착</span><b>' + (s.label_printed_at ? kstDateTime(s.label_printed_at) : '미인쇄') + ' / ' + (s.label_attached_at ? kstDateTime(s.label_attached_at) : '미부착') + '</b></div>' +
          '<div><span>최근 출고</span><b>' + (s.last_order_id ? esc(s.last_order_id) + ' · 송장 ' + esc(s.last_tracking_no || '-') + ' · ' + esc(kstDateTime(s.shipped_at)) : '출고 이력 없음') + '</b></div>' +
          '<div><span>반품 도착</span><b>' + (s.returned_at ? esc(kstDateTime(s.returned_at)) : '-') + '</b></div>' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">' + actions.join('') + '</div>' +
        (q ? '<div class="scan-side-box" style="margin-top:10px"><b>반품 큐 #' + q.id + '</b> <span class="badge warn">' + esc(q.status) + '</span>' +
          '<div class="dim small">' + esc(q.product_name || '') + ' · 주문 ' + esc(q.order_id || '-') + ' · claim ' + esc(q.claim_code || '-') + ' · ' + esc(q.quantity || q.qty || 1) + '개 · ' + esc(kstDateTime(q.detected_at)) + '</div></div>' : '') +
      '</div>' +
      '<div><b>전체 타임라인</b><div class="timeline" style="margin-top:8px">' + timeline + '</div></div>' +
    '</div>' +
  '</div>';
  // 이벤트 위임
  wrap.querySelectorAll('[data-ret-arrive]').forEach((b) => b.addEventListener('click', () => doReturnArrive(Number(b.dataset.retArrive), b.dataset.retSerial)));
  wrap.querySelectorAll('[data-ret-arrive-manual]').forEach((b) => b.addEventListener('click', () => doReturnArrive(null, b.dataset.retArriveManual)));
  wrap.querySelectorAll('[data-ret-inspect]').forEach((b) => b.addEventListener('click', () => doReturnInspect(Number(b.dataset.retInspect), b.dataset.action)));
}

async function doReturnArrive(queueId, serialNo) {
  try {
    const res = await rpc('fc_return_arrive', { p_queue_id: queueId, p_serial_no: serialNo });
    toast('반품 입고 처리 — ' + res.serial_no + ' (RETURNED) → 검수 결과를 고르세요', 'ok', 3200);
    await lookupSerial(res.serial_no);
  } catch (err) { toast(err.message, 'err', 3800); }
}

async function doReturnInspect(queueId, action) {
  let note = '';
  if (action === 'DISCARD') {
    const v = prompt('폐기 사유 (선택)', '파손·불량');
    if (v === null) return;
    note = v;
  }
  try {
    const res = await rpc('fc_return_inspect', { p_queue_id: queueId, p_action: action, p_note: note || '' });
    toast(action === 'GOOD' ? '양품 복귀 완료 — 창고재고(IN_STOCK)' : '폐기 처리 완료 — DISCARDED', 'ok');
    await lookupSerial(res.serial_no);
  } catch (err) { toast(err.message, 'err', 3800); }
}

async function loadReturnQueue() {
  const { data } = await sb.from('fc_return_queue').select('*').in('status', ['OPEN', 'RETURN_RECEIVED']).order('detected_at', { ascending: false }).limit(100);
  const rows = data || [];
  const wrap = $('#returnQueue');
  const info = $('#retQueueInfo');
  if (info) info.textContent = '대기 ' + rows.length + '건';
  if (!wrap) return;
  if (!rows.length) { wrap.innerHTML = '<div class="dim small">반품 대기 항목이 없습니다. [반품 동기화]를 눌러 카페24 클레임을 다시 읽어올 수 있습니다.</div>'; return; }
  wrap.innerHTML = rows.map((q) => {
    const actions = [];
    if (q.status === 'OPEN' && q.serial_no) actions.push('<button class="btn small primary" type="button" data-rq-arrive="' + q.id + '" data-rq-serial="' + esc(q.serial_no) + '">반품 입고</button>');
    if (q.status === 'RETURN_RECEIVED' && can('can_outbound')) actions.push('<button class="btn small primary" type="button" data-rq-inspect="' + q.id + '" data-action="GOOD">양품 복귀</button>');
    if (q.status === 'RETURN_RECEIVED' && can('can_adjust_stock')) actions.push('<button class="btn small danger" type="button" data-rq-inspect="' + q.id + '" data-action="DISCARD">폐기</button>');
    return '<div class="queue-row" data-qrow="' + q.id + '">' +
      '<div class="q-main"><div class="q-name">' + esc(itemName(q.sku) || q.product_name || '(미매핑)') + ' <span class="badge ' + (q.status === 'OPEN' ? 'warn' : 'blue') + '">' + (q.status === 'OPEN' ? '반품 대기' : '검수 대기') + '</span></div>' +
      '<div class="dim small">SKU ' + esc(q.sku || '-') + ' · 주문 ' + esc(q.order_id || '-') + ' · claim ' + esc(q.claim_code || '-') + ' · ' + esc(kstDateTime(q.detected_at)) +
      (q.serial_no ? ' · 고유번호 <span class="mono">' + esc(q.serial_no) + '</span>' : ' · 고유번호 스캔 대기') + '</div></div>' +
      '<div class="q-actions">' + actions.join('') + '</div></div>';
  }).join('');
  wrap.querySelectorAll('[data-rq-arrive]').forEach((b) => b.addEventListener('click', () => doReturnArrive(Number(b.dataset.rqArrive), b.dataset.rqSerial)));
  wrap.querySelectorAll('[data-rq-inspect]').forEach((b) => b.addEventListener('click', () => doReturnInspect(Number(b.dataset.rqInspect), b.dataset.action)));
}

async function syncReturns() {
  try {
    toast('반품 클레임 동기화 중…', '', 1200);
    const res = await api('/wms/returns/sync', { method: 'POST' });
    toast('반품 동기화 — 후보 ' + (res.claim_items || 0) + '건 · 새로 추가 ' + (res.added || 0) + '건', 'ok', 3200);
    await loadReturnQueue();
  } catch (err) { toast(err.message, 'err', 3800); }
}

/* =====================================================================
   입출고 내역
   ===================================================================== */
function kstDayStartIso(dateStr) { return dateStr ? dateStr + 'T00:00:00+09:00' : null; }
function kstDayEndIso(dateStr) { return dateStr ? dateStr + 'T23:59:59.999+09:00' : null; }

async function loadLogs() {
  state.loaded.logs = true;
  const from = $('#logFrom'), to = $('#logTo');
  if (from && !from.value) from.value = todayKst();
  if (to && !to.value) to.value = todayKst();
  state.logs.from = from ? from.value : todayKst();
  state.logs.to = to ? to.value : todayKst();
  state.logs.group = $('#logGroup') ? $('#logGroup').value : '';
  state.logs.search = $('#logSearch') ? $('#logSearch').value.trim() : '';
  state.logs.page = 1;
  await Promise.all([loadLogRows(), loadLogSummary()]);
}

function logQueryBase() {
  const l = state.logs;
  return (q) => {
    let x = q;
    if (l.from) x = x.gte('created_at', kstDayStartIso(l.from));
    if (l.to) x = x.lte('created_at', kstDayEndIso(l.to));
    if (l.group && EVENT_GROUPS[l.group]) x = x.in('event_type', EVENT_GROUPS[l.group]);
    if (l.search) {
      const s = l.search.replace(/[%,()]/g, '');
      x = x.or('serial_no.ilike.%' + s + '%,order_id.ilike.%' + s + '%,tracking_no.ilike.%' + s + '%,actor.ilike.%' + s + '%,note.ilike.%' + s + '%');
    }
    return x;
  };
}

async function loadLogRows() {
  const pageSize = 100;
  const page = state.logs.page;
  const base = logQueryBase();
  let q = sb.from('fc_serial_events').select('*', { count: 'exact' });
  q = base(q);
  const { data, error, count } = await q.order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);
  if (error) throw new Error(error.message);
  state.logs.rows = data || [];
  state.logs.total = count || 0;
  renderLogs();
}

async function loadLogSummary() {
  const start = kstDayStartIso(todayKst());
  const end = kstDayEndIso(todayKst());
  const countHead = async (types) => {
    const { count } = await sb.from('fc_serial_events').select('id', { count: 'exact', head: true })
      .gte('created_at', start).lte('created_at', end).in('event_type', types);
    return count || 0;
  };
  try {
    const [inb, outb, ret, disc] = await Promise.all([
      countHead(['RECEIVED', 'JIT_ISSUED']), countHead(['SHIPPED']), countHead(['RETURN_ARRIVED']), countHead(['DISCARDED', 'RETURN_INSPECT_DISCARD'])
    ]);
    const cell = (label, val, cls) => '<div class="stat ' + (cls || '') + '"><b>' + fmtNum(val) + '</b><span>' + label + '</span></div>';
    $('#logStats').innerHTML = cell('오늘 입고·발행', inb) + cell('오늘 출고 확정', outb, 'ok') + cell('오늘 반품 도착', ret, 'warn') + cell('오늘 폐기', disc, 'err');
  } catch (e) {
    $('#logStats').innerHTML = '';
  }
}

function renderLogs() {
  const tbl = $('#logTable');
  if (!tbl) return;
  const rows = state.logs.rows;
  tbl.innerHTML = '<thead><tr><th>시각</th><th>구분</th><th>고유번호</th><th>품목</th><th>주문 / 송장</th><th>작업자</th><th>메모</th></tr></thead><tbody>' +
    (rows.length ? rows.map((e) => {
      const gcls = e.event_type === 'SHIPPED' ? 'ok' : e.event_type.startsWith('RETURN') ? 'warn' : e.event_type.includes('DISCARD') || e.event_type === 'DISCARDED' ? 'err' : e.event_type.startsWith('LABEL') ? 'gray' : 'blue';
      return '<tr><td class="mono small">' + esc(kstDateTime(e.created_at)) + '</td>' +
        '<td><span class="badge ' + gcls + '">' + esc(EVENT_LABELS[e.event_type] || e.event_type) + '</span></td>' +
        '<td class="mono">' + esc(e.serial_no) + '</td>' +
        '<td class="small">' + esc(itemName((state.stockMap.get(e.serial_no) || {}).sku || '')) + '</td>' +
        '<td class="mono small">' + [e.order_id, e.tracking_no].filter(Boolean).map(esc).join('<br>') + '</td>' +
        '<td class="small">' + esc(e.actor || '') + '</td><td class="small">' + esc(e.note || '') + '</td></tr>';
    }).join('') : '<tr><td colspan="7" class="dim">조건에 맞는 내역이 없습니다.</td></tr>') + '</tbody>';
  $('#logCount').textContent = '전체 ' + fmtNum(state.logs.total) + '건';
  const pages = Math.max(1, Math.ceil(state.logs.total / 100));
  renderPager($('#logPager'), state.logs.page, pages, async (p) => { state.logs.page = p; await loadLogRows(); });
}

async function downloadLogsCsv() {
  try {
    const base = logQueryBase();
    let q = sb.from('fc_serial_events').select('*');
    q = base(q);
    const { data, error } = await q.order('created_at', { ascending: false }).limit(3000);
    if (error) throw new Error(error.message);
    const rows = data || [];
    const head = ['created_at', 'event_type', 'serial_no', 'sku', 'order_id', 'tracking_no', 'actor', 'note'];
    const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [head.join(',')].concat(rows.map((e) => head.map((h) => csvCell(h === 'sku' ? ((state.items.find((i) => i.sku === e.sku) || {}).sku || '') : e[h])).join(',')));
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'fixcon_입출고내역_' + state.logs.from + '_' + state.logs.to + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('CSV ' + rows.length + '행을 저장했습니다', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* =====================================================================
   계정 · 권한
   ===================================================================== */
const PERM_TITLE = { is_admin: '관리자', can_outbound: '출고 검수', can_inbound: '입고 처리', can_print_label: '라벨 출력', can_adjust_stock: '재고 수정', can_manage_products: '상품 관리', is_active: '활성' };

async function loadAccounts() {
  state.loaded.accounts = true;
  await refreshAccounts();
}

async function refreshAccounts() {
  try {
    const res = await rpc('wms_admin_list_users', {});
    state.accounts = res.users || [];
  } catch (err) { toast(err.message, 'err'); state.accounts = []; }
  renderAccounts();
}

function renderAccounts() {
  const tbl = $('#accountsTable');
  if (!tbl) return;
  const cols = ['is_admin', 'can_outbound', 'can_inbound', 'can_print_label', 'can_adjust_stock', 'can_manage_products', 'is_active'];
  tbl.innerHTML = '<thead><tr><th>직원</th>' + cols.map((c) => '<th style="text-align:center">' + PERM_TITLE[c] + '</th>').join('') + '<th>관리</th></tr></thead><tbody>' +
    state.accounts.map((u) => {
      const toggles = cols.map((c) => '<td style="text-align:center"><input type="checkbox" data-perm-toggle="' + c + '" data-uid="' + esc(u.user_id) + '"' + (u[c] ? ' checked' : '') + ' /></td>').join('');
      return '<tr><td><b>' + esc(u.display_name || '') + '</b><div class="dim small mono">' + esc(u.email) + '</div>' +
        '<div class="dim small">마지막 로그인 ' + esc(kstDateTime(u.last_sign_in_at) || '-') + '</div></td>' + toggles +
        '<td><button class="btn small" type="button" data-set-pass="' + esc(u.user_id) + '" data-email="' + esc(u.email) + '">비밀번호 지정</button></td></tr>';
    }).join('') + '</tbody>';
  tbl.querySelectorAll('[data-perm-toggle]').forEach((el) => {
    el.addEventListener('change', async () => {
      const uid = el.dataset.uid, perm = el.dataset.permToggle;
      try {
        const { error } = await sb.from('user_permissions').update({ [perm]: el.checked }).eq('user_id', uid);
        if (error) throw new Error(error.message);
        const u = state.accounts.find((x) => x.user_id === uid);
        if (u) u[perm] = el.checked;
        toast(PERM_TITLE[perm] + ' ' + (el.checked ? '켜짐' : '꺼짐') + ' 저장', 'ok', 1400);
      } catch (err) {
        el.checked = !el.checked;
        toast(err.message || '저장하지 못했습니다', 'err', 3600);
      }
    });
  });
  tbl.querySelectorAll('[data-set-pass]').forEach((btn) => {
    btn.addEventListener('click', () => {
      formModal({
        title: '비밀번호 지정', sub: btn.dataset.email,
        fields: [{ name: 'password', label: '새 비밀번호 (6자 이상)', type: 'password', value: '', span2: true }],
        submitText: '지정',
        onSubmit: async (v) => {
          await rpc('wms_admin_set_password', { p_user_id: btn.dataset.setPass, p_password: v.password });
          toast('비밀번호를 지정했습니다', 'ok');
        }
      });
    });
  });
}

function openUserNewModal() {
  formModal({
    title: '직원 추가', sub: '이메일과 초기 비밀번호를 만들고 권한을 고릅니다.',
    fields: [
      { name: 'email', label: '이메일', type: 'email', value: '', span2: true, placeholder: 'name@fixcon.co.kr' },
      { name: 'password', label: '초기 비밀번호 (6자 이상)', type: 'password', value: '', span2: true },
      { name: 'display_name', label: '이름', value: '', span2: true },
      { name: 'can_outbound', label: '출고 검수', type: 'checkbox', value: true },
      { name: 'can_inbound', label: '입고 처리', type: 'checkbox', value: true },
      { name: 'can_print_label', label: '라벨 출력', type: 'checkbox', value: true },
      { name: 'can_adjust_stock', label: '재고 수정(실사·폐기)', type: 'checkbox', value: false },
      { name: 'can_manage_products', label: '상품 관리', type: 'checkbox', value: false },
      { name: 'is_admin', label: '관리자', type: 'checkbox', value: false },
      { name: 'is_active', label: '활성', type: 'checkbox', value: true }
    ],
    submitText: '직원 추가',
    onSubmit: async (v) => {
      await rpc('wms_admin_create_user', {
        p_email: v.email, p_password: v.password, p_display_name: v.display_name,
        p_is_admin: !!v.is_admin, p_can_outbound: !!v.can_outbound, p_can_inbound: !!v.can_inbound,
        p_can_print_label: !!v.can_print_label, p_can_adjust_stock: !!v.can_adjust_stock,
        p_can_manage_products: !!v.can_manage_products, p_is_active: !!v.is_active
      });
      toast('직원 계정을 추가했습니다', 'ok');
      await refreshAccounts();
    }
  });
}

/* =====================================================================
   설정
   ===================================================================== */
async function loadSettings() {
  state.loaded.settings = true;
  $('#setSound').checked = !!device.sound;
  $('#setVolume').value = String(device.volume);
  $('#setAutoFocus').checked = !!device.autoFocus;
  $('#setVibe').checked = !!device.vibe;
  $('#setAutoNext').checked = !!device.autoNext;
  const p = state.perms || {};
  $('#myRoleInfo').textContent = p.is_admin ? '관리자' : (PERMISSION_KEYS.filter((k) => p[k]).map((k) => PERMISSION_LABELS[k]).join(' · ') || '권한 없음');
  $('#myAccount').innerHTML = '<div><span>이름</span><b>' + esc(p.display_name || '-') + '</b></div>' +
    '<div><span>이메일</span><b class="mono">' + esc(p.email || '-') + '</b></div>' +
    '<div><span>활성</span><b>' + (p.is_active ? '예' : '아니오') + '</b></div>';
  $('#appInfo').innerHTML = '<div><span>앱 버전</span><b>' + esc(CFG.version || '') + '</b></div>' +
    '<div><span>회사</span><b>' + esc(CFG.company || '픽스콘') + '</b></div>' +
    '<div><span>모드</span><b id="modeInfo">' + (state.health ? (state.health.dry_run ? '안전 모드(DRY_RUN)' : '실운영') : '확인 중') + '</b></div>' +
    '<div><span>연동 서버</span><b class="mono">' + esc(CFG.syncUrl || '') + '</b></div>';
  await refreshHealth();
}

async function refreshHealth() {
  try {
    const res = await fetch((CFG.syncUrl || '').replace(/\/$/, '') + '/health');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const h = await res.json();
    state.health = h;
    $('#connChip').textContent = h.dry_run ? '연결됨 · 안전모드' : '연결됨 · 실운영';
    $('#connChip2').textContent = h.dry_run ? '안전모드(DRY_RUN)' : '실운영';
    $('#connChip2').className = 'conn-chip ' + (h.dry_run ? 'local' : 'cloud');
    if ($('#modeInfo')) $('#modeInfo').textContent = h.dry_run ? '안전 모드(DRY_RUN)' : '실운영';
    const di = $('#dataInfo');
    if (di) {
      const lp = h.last_poll;
      di.innerHTML = '<div><span>워커</span><b class="small">' + esc((h.workers_started || []).join(', ') || '없음') + '</b></div>' +
        '<div><span>드라이런</span><b>DRY_RUN ' + (h.dry_run ? '켜짐' : '꺼짐') + ' · 발송처리 ' + (h.dispatch && h.dispatch.dry_run ? 'DRY_RUN' : '실발송') + ' · 재고push ' + (h.fc_stock_push && h.fc_stock_push.dry_run ? 'DRY_RUN' : '실PUT') + '</b></div>' +
        '<div><span>마지막 주문 폴링</span><b>' + (lp ? esc(kstDateTime(lp.at)) + ' · 적용 ' + esc((lp.result && lp.result.applied) || 0) + '건' : '아직 없음') + '</b></div>' +
        '<div><span>재고 outbox</span><b class="small">' + esc(JSON.stringify((h.outbox && h.outbox.summary) || {})) + '</b></div>' +
        '<div><span>발송처리 큐</span><b class="small">' + esc(JSON.stringify((h.dispatch && h.dispatch.queue) || {})) + '</b></div>' +
        '<div><span>자동 배송완료</span><b>' + (h.cafe24_auto_delivered && h.cafe24_auto_delivered.enabled ? '켜짐' : '꺼짐') + ' · ' + (h.cafe24_auto_delivered && h.cafe24_auto_delivered.dry_run ? 'DRY_RUN' : '실PUT') + '</b></div>';
    }
  } catch (err) {
    $('#connChip').textContent = '서버 연결 안 됨';
    $('#connChip').className = 'conn-chip off';
    $('#connChip2').textContent = '서버 연결 안 됨';
    $('#connChip2').className = 'conn-chip off';
  }
}

/* =====================================================================
   사용 가이드 · 인터랙티브 스포트라이트 투어
   ===================================================================== */
const TOUR_HOOKS = {
  labelPreviewOpen: () => {
    if (!document.querySelector('#labelView')) {
      openLabelPreview();
      tour.previewOpened = true;
    }
  },
  labelPreviewClose: () => {
    if (tour.previewOpened) {
      tour.previewOpened = false;
      try { printer.close(); } catch (e) {}
    }
  }
};

const tour = {
  active: false, index: 0, step: null, lastStep: null, targetEl: null,
  root: null, spot: null, bubble: null, pointer: null, observer: null,
  previewOpened: false, token: 0, raf: 0, guardsBound: false, noAnimTimer: 0
};

function tourNextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function tourVisibleTarget(step) {
  const list = (step && step.targets) || [];
  for (const sel of list) {
    const el = document.querySelector(sel);
    if (!el || el.hidden) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    return el;
  }
  return null;
}

function ensureTourRoot() {
  if (tour.root) return tour.root;
  const root = document.createElement('div');
  root.id = 'tourRoot';
  root.className = 'tour-root';
  root.hidden = true;
  root.innerHTML =
    '<div class="tour-spot" id="tourSpot" aria-hidden="true"></div>' +
    '<div class="tour-bubble" id="tourBubble" role="dialog" aria-modal="true" aria-labelledby="tourTitle">' +
      '<div class="tour-pointer" id="tourPointer" aria-hidden="true"><span>여기 눌러 보세요</span></div>' +
      '<div class="tour-top"><span class="tour-stepno" id="tourStepNo"></span><span class="tour-dots" id="tourDots"></span></div>' +
      '<div class="tour-title" id="tourTitle"></div>' +
      '<div class="tour-text" id="tourText"></div>' +
      '<div class="tour-foot">' +
        '<label class="tour-never"><input type="checkbox" id="tourNever" /> 다시 보지 않기</label>' +
        '<div class="tour-actions">' +
          '<button class="btn small ghost" type="button" id="tourPrev">이전</button>' +
          '<button class="btn small primary" type="button" id="tourNext">다음</button>' +
          '<button class="btn small ghost" type="button" id="tourEnd">투어 끝내기</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  document.body.appendChild(root);
  tour.root = root;
  tour.spot = root.querySelector('#tourSpot');
  tour.bubble = root.querySelector('#tourBubble');
  tour.pointer = root.querySelector('#tourPointer');
  root.querySelector('#tourPrev').addEventListener('click', () => { if (tour.index > 0) tourGo(tour.index - 1); });
  root.querySelector('#tourNext').addEventListener('click', () => {
    if (tour.index >= TOUR_STEPS.length - 1) tourEnd(); else tourGo(tour.index + 1);
  });
  root.querySelector('#tourEnd').addEventListener('click', tourEnd);
  root.querySelector('#tourNever').addEventListener('change', (e) => {
    const uid = state.user && state.user.id;
    if (e.target.checked) markGuideSeen(uid); else resetGuideSeen(uid);
  });
  return root;
}

function onTourClick(e) {
  if (!tour.active) return;
  if (tour.bubble && tour.bubble.contains(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  if (!tour.targetEl) return;
  const r = tour.targetEl.getBoundingClientRect();
  const inside = e.clientX >= r.left - 6 && e.clientX <= r.right + 6 && e.clientY >= r.top - 6 && e.clientY <= r.bottom + 6;
  if (inside || tour.targetEl.contains(e.target)) {
    if (tour.index >= TOUR_STEPS.length - 1) tourEnd(); else tourGo(tour.index + 1);
  }
}
function onTourMouseDown(e) {
  if (!tour.active) return;
  if (tour.bubble && tour.bubble.contains(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
}
function onTourKey(e) {
  if (!tour.active) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); tourEnd(); return; }
  const inBubble = tour.bubble && tour.bubble.contains(document.activeElement);
  if (!inBubble && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); return; }
  if (!inBubble && e.key === 'ArrowRight') { e.preventDefault(); if (tour.index < TOUR_STEPS.length - 1) tourGo(tour.index + 1); }
  if (!inBubble && e.key === 'ArrowLeft') { e.preventDefault(); if (tour.index > 0) tourGo(tour.index - 1); }
}
function onTourResize() { scheduleTourLayout(false); }

function bindTourGuards(add) {
  if (!!add === tour.guardsBound) return;
  tour.guardsBound = !!add;
  if (add) {
    window.addEventListener('click', onTourClick, true);
    window.addEventListener('mousedown', onTourMouseDown, true);
    window.addEventListener('keydown', onTourKey, true);
    window.addEventListener('resize', onTourResize);
    window.addEventListener('scroll', onTourResize, true);
  } else {
    window.removeEventListener('click', onTourClick, true);
    window.removeEventListener('mousedown', onTourMouseDown, true);
    window.removeEventListener('keydown', onTourKey, true);
    window.removeEventListener('resize', onTourResize);
    window.removeEventListener('scroll', onTourResize, true);
  }
}

function scheduleTourLayout(animate) {
  if (!tour.active) return;
  cancelAnimationFrame(tour.raf);
  tour.raf = requestAnimationFrame(() => { layoutTour(!!animate); });
}

function layoutTour(animate) {
  if (!tour.active || !tour.targetEl || !tour.bubble || !tour.spot) return;
  if (!animate) {
    tour.root.classList.add('no-anim');
    clearTimeout(tour.noAnimTimer);
    tour.noAnimTimer = setTimeout(() => { if (tour.root) tour.root.classList.remove('no-anim'); }, 80);
  } else {
    clearTimeout(tour.noAnimTimer);
    tour.root.classList.remove('no-anim');
  }
  const vw = window.innerWidth, vh = window.innerHeight;
  const r = tour.targetEl.getBoundingClientRect();
  const pad = 6;
  const sl = Math.max(0, Math.min(vw - 1, r.left - pad));
  const st = Math.max(0, Math.min(vh - 1, r.top - pad));
  const sr = Math.max(sl + 1, Math.min(vw, r.right + pad));
  const sb = Math.max(st + 1, Math.min(vh, r.bottom + pad));
  const sw = sr - sl, sh = sb - st;
  tour.spot.style.left = sl + 'px';
  tour.spot.style.top = st + 'px';
  tour.spot.style.width = sw + 'px';
  tour.spot.style.height = sh + 'px';
  const anchor = { left: sl, top: st, right: sr, bottom: sb, width: sw, height: sh };
  const bw = tour.bubble.offsetWidth, bh = tour.bubble.offsetHeight;
  const lay = computeTourLayout(anchor, { width: bw, height: bh }, { width: vw, height: vh }, { gap: 22, margin: 10 });
  tour.bubble.style.left = lay.left + 'px';
  tour.bubble.style.top = lay.top + 'px';
  tour.bubble.dataset.place = lay.placement;
  tour.pointer.dataset.side = lay.pointerSide;
  tour.pointer.style.display = lay.pointerSide === 'hidden' ? 'none' : '';
  if (lay.pointerSide === 'top' || lay.pointerSide === 'bottom') {
    tour.pointer.style.left = lay.pointerOffset + 'px';
    tour.pointer.style.top = '';
  } else if (lay.pointerSide === 'left' || lay.pointerSide === 'right') {
    tour.pointer.style.top = lay.pointerOffset + 'px';
    tour.pointer.style.left = '';
  }
  tour.root.dataset.step = (tour.step && tour.step.id) || '';
}

function renderTourBubble(step, idx) {
  const total = TOUR_STEPS.length;
  $('#tourStepNo').textContent = 'STEP ' + (idx + 1) + ' / ' + total;
  $('#tourDots').innerHTML = TOUR_STEPS.map((_, i) => '<i class="' + (i === idx ? 'on' : '') + '"></i>').join('');
  $('#tourTitle').textContent = step.title || '';
  $('#tourText').textContent = step.text || '';
  const ptr = tour.pointer && tour.pointer.querySelector('span');
  if (ptr) ptr.textContent = step.pointer || '여기 눌러 보세요';
  $('#tourPrev').disabled = idx === 0;
  $('#tourNext').textContent = idx === total - 1 ? '투어 완료' : '다음';
  tour.bubble.classList.remove('pop');
  void tour.bubble.offsetWidth;
  tour.bubble.classList.add('pop');
  const dim = Number(step.dim) > 0 ? Number(step.dim) : 0.68;
  tour.root.style.setProperty('--tour-dim', String(dim));
  tour.root.dataset.step = '';
}

function tourObserveTarget(el) {
  if (typeof ResizeObserver === 'undefined') return;
  if (tour.observer) tour.observer.disconnect();
  tour.observer = new ResizeObserver(() => scheduleTourLayout(false));
  try { tour.observer.observe(el); } catch (e) {}
}

function scrollTourTarget(el, block) {
  return new Promise((resolve) => {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try { el.scrollIntoView({ block: block || 'center', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' }); }
    catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    const t0 = performance.now();
    let lastKey = null, stable = 0;
    const tick = () => {
      if (!tour.active || !tour.targetEl) { resolve(); return; }
      scheduleTourLayout(false);
      const r = el.getBoundingClientRect();
      const key = Math.round(r.top) + ',' + Math.round(r.bottom) + ',' + Math.round(r.left);
      if (key === lastKey) stable += 1; else stable = 0;
      lastKey = key;
      if (stable >= 3 || performance.now() - t0 > 700) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function runTourHook(name) {
  const fn = TOUR_HOOKS[name];
  if (!fn) return;
  try { await fn(); } catch (e) { console.warn('tour hook failed:', name, e); }
}

async function startTour() {
  if (modalStack.length) modalStack.slice().forEach((m) => { try { m.close(); } catch (e) {} });
  closeMobileMenu();
  if ($('#labelView')) { try { printer.close(); } catch (e) {} }
  ensureTourRoot();
  tour.active = true;
  tour.index = 0; tour.step = null; tour.lastStep = null; tour.targetEl = null;
  tour.previewOpened = false;
  tour.root.hidden = false;
  document.body.classList.add('tour-open');
  const never = $('#tourNever');
  if (never) never.checked = hasSeenGuide(state.user && state.user.id);
  bindTourGuards(true);
  await tourGo(0);
}

function tourEnd() {
  if (!tour.active) return;
  tour.token += 1;
  const leaveHook = tour.lastStep && tour.lastStep.after;
  tour.active = false;
  if (leaveHook) runTourHook(leaveHook);
  if (tour.previewOpened) { tour.previewOpened = false; try { printer.close(); } catch (e) {} }
  if (tour.observer) { tour.observer.disconnect(); tour.observer = null; }
  bindTourGuards(false);
  cancelAnimationFrame(tour.raf);
  if (tour.root) tour.root.hidden = true;
  document.body.classList.remove('tour-open');
  tour.targetEl = null; tour.step = null; tour.lastStep = null;
  const never = $('#tourNever');
  if (never && never.checked) markGuideSeen(state.user && state.user.id);
}

async function tourGo(index) {
  if (!tour.active) return;
  const total = TOUR_STEPS.length;
  let idx = Math.max(0, Math.min(total - 1, index));
  const token = ++tour.token;
  if (tour.lastStep && tour.lastStep.after && idx !== tour.index) await runTourHook(tour.lastStep.after);
  if (tour.observer) { tour.observer.disconnect(); tour.observer = null; }
  for (let guard = 0; guard <= total; guard++) {
    if (token !== tour.token || !tour.active) return;
    const step = TOUR_STEPS[idx];
    if (step.before) await runTourHook(step.before);
    if (token !== tour.token || !tour.active) return;
    if (step.view && state.view !== step.view) {
      await switchView(step.view);
      if (token !== tour.token || !tour.active) return;
      await tourNextFrame();
    }
    const el = tourVisibleTarget(step);
    if (!el) {
      if (step.after) await runTourHook(step.after);
      if (idx >= total - 1) { tourEnd(); return; }
      idx += 1;
      continue;
    }
    tour.index = idx; tour.step = step; tour.lastStep = step; tour.targetEl = el;
    renderTourBubble(step, idx);
    tourObserveTarget(el);
    await scrollTourTarget(el, step.scrollBlock);
    if (token !== tour.token || !tour.active) return;
    layoutTour(true);
    setTimeout(() => { if (tour.active && tour.index === idx) scheduleTourLayout(false); }, 140);
    return;
  }
  tourEnd();
}

function showGuide(initial) {
  let cur = initial || 'start';
  if (!GUIDE_SECTIONS.some((s) => s.id === cur)) cur = GUIDE_SECTIONS[0].id;
  const body = '<div class="guide-tour-cta">' +
      '<button class="btn primary" type="button" id="btnGuideTour">🎯 화면 짚어주는 투어 다시 시작</button>' +
      '<span class="dim small">실제 화면 위의 버튼·도면을 하나씩 짚어 주며 안내합니다. 투어 중에는 실제로 기록되지 않습니다.</span>' +
    '</div>' +
    '<div class="guide-wrap"><div class="guide-nav" id="guideNav">' +
    GUIDE_SECTIONS.map((s) => '<button type="button" data-guide-sec="' + s.id + '" class="' + (s.id === cur ? 'on' : '') + '">' + esc(s.title) + '</button>').join('') +
    '</div><div class="guide-body" id="guideBody"></div></div>';
  const ctl = showModal({ title: '사용 가이드', sub: '탭별 조작법 · 버튼 설명 · 예외 대처 모음', bodyHtml: body, wide: true, cls: 'guide-modal' });
  function renderGuide() {
    const s = GUIDE_SECTIONS.find((x) => x.id === cur) || GUIDE_SECTIONS[0];
    $$('#guideNav button', ctl.body).forEach((b) => b.classList.toggle('on', b.dataset.guideSec === cur));
    $('#guideBody', ctl.body).innerHTML = '<h3>' + esc(s.title) + '</h3><div class="g-intro">' + esc(s.intro) + '</div>' +
      (s.blocks || []).map((b) => '<div class="guide-block">' + (b.h ? '<h4>' + esc(b.h) + '</h4>' : '') +
        '<ul>' + (b.items || []).map((it) => '<li>' + esc(it) + '</li>').join('') + '</ul></div>').join('');
    $('#guideBody', ctl.body).scrollTop = 0;
  }
  $('#guideNav', ctl.body).addEventListener('click', (e) => {
    const b = e.target.closest('[data-guide-sec]');
    if (!b) return;
    cur = b.dataset.guideSec;
    renderGuide();
  });
  $('#btnGuideTour', ctl.body).addEventListener('click', () => { ctl.close(); startTour(); });
  renderGuide();
}

/* =====================================================================
   이벤트 연결
   ===================================================================== */
function bindStaticEvents() {
  // auth
  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthError('');
    const email = $('#authEmail').value.trim();
    const pass = $('#authPass').value;
    if (!email || !pass) { showAuthError('이메일과 비밀번호를 입력하세요.'); return; }
    const btn = $('#authSubmit');
    btn.disabled = true;
    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) throw error;
      await enterApp(data.session);
    } catch (err) {
      showAuthError(loginErrorMessage(err));
    } finally { btn.disabled = false; }
  });

  // nav
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b) switchView(b.dataset.view);
  });
  $('#tabbar').addEventListener('click', (e) => {
    const b = e.target.closest('.tabbtn');
    if (!b) return;
    if (b.id === 'btnMobileMenu') {
      const m = $('#mobileMenu');
      m.hidden = !m.hidden;
      b.setAttribute('aria-expanded', String(!m.hidden));
      return;
    }
    switchView(b.dataset.view);
  });
  $('#mobileMenu').addEventListener('click', (e) => {
    if (e.target === $('#mobileMenu')) { closeMobileMenu(); return; }
    const b = e.target.closest('.sheet-item');
    if (!b) return;
    if (b.id === 'sheetGuide') { closeMobileMenu(); showGuide('start'); return; }
    if (b.id === 'sheetLogout') { doLogout(); return; }
    if (b.dataset.viewSheet) switchView(b.dataset.viewSheet);
  });
  $('#brandHome').addEventListener('click', () => switchView('outbound'));
  $('#btnGuide').addEventListener('click', () => showGuide('start'));
  $('#btnLogout').addEventListener('click', doLogout);
  $('#btnMyLogout').addEventListener('click', doLogout);

  // outbound
  $('#outKpi').addEventListener('click', (e) => {
    const k = e.target.closest('[data-filter]');
    if (!k) return;
    state.out.filter = k.dataset.filter;
    renderOutChips(); renderOutbound();
  });
  $('#outChips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-out-filter]');
    if (!c) return;
    state.out.filter = c.dataset.outFilter;
    renderOutChips(); renderOutbound();
  });
  $('#outSearch').addEventListener('input', debounce((e) => { state.out.search = e.target.value; renderOutbound(); }, 200));
  $('#btnOutRefresh').addEventListener('click', async () => { await loadOutbound(); toast('출고 목록 새로고침', 'ok', 1200); });
  $('#btnOrderRefresh').addEventListener('click', async () => {
    try {
      const res = await api('/wms/orders/refresh', { method: 'POST', body: { minutes: 180 } });
      toast('카페24 주문 재조회 — 적용 ' + (res.applied || 0) + '건', 'ok');
      await loadOutbound();
    } catch (err) { toast(err.message, 'err', 3800); }
  });
  $('#btnDispatchAll').addEventListener('click', async () => {
    if (!confirm('출고 완료(PACKED) 박스를 카페24로 일괄 발송처리할까요?\n(안전 모드에서는 실제 전송 없이 기록만 남깁니다)')) return;
    try {
      toast('일괄 발송처리 실행 중…', '', 1500);
      const res = await api('/wms/dispatch/batch', { method: 'POST', body: { scope: 'packed' } });
      showDispatchResult(res);
      await loadOutbound();
    } catch (err) { toast(err.message, 'err', 4000); }
  });
  $('#btnDispatchJobs').addEventListener('click', openDispatchJobs);
  $('#btnLogenExcel').addEventListener('click', openLogenExcel);
  $('#btnTrackingPaste').addEventListener('click', openTrackingPaste);
  $('#boxList').addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-open-scan]');
    const splitBtn = e.target.closest('[data-split-box]');
    const packBtn = e.target.closest('[data-pack-box]');
    const dispatchBtn = e.target.closest('[data-dispatch-box]');
    const unpackBtn = e.target.closest('[data-unpack-box]');
    const voidBtn = e.target.closest('[data-void-box]');
    const trackBtn = e.target.closest('[data-track-edit]');
    if (trackBtn) openTrackingModal(Number(trackBtn.dataset.trackEdit));
    else if (openBtn) openScan(Number(openBtn.dataset.openScan));
    else if (splitBtn) openSplitModal(Number(splitBtn.dataset.splitBox));
    else if (packBtn) { const ok = await actPack(Number(packBtn.dataset.packBox)); if (ok) flash('ok', '출고 완료', '박스 #' + packBtn.dataset.packBox); }
    else if (dispatchBtn) actDispatchShipment(Number(dispatchBtn.dataset.dispatchBox));
    else if (unpackBtn) actUnpack(Number(unpackBtn.dataset.unpackBox));
    else if (voidBtn) actVoid(Number(voidBtn.dataset.voidBox));
  });
  $('#unpickPanel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open-scan]');
    if (b) openScan(Number(b.dataset.openScan));
  });

  // inbound
  bindCategoryCascade('in', state.in, () => { state.in.page = 1; renderInboundItems(); });
  $('#inSearch').addEventListener('input', debounce((e) => { state.in.search = e.target.value; state.in.page = 1; renderInboundItems(); }, 200));
  $('#inItemTable').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-in-sku]');
    if (!tr) return;
    state.in.selectedSku = tr.dataset.inSku;
    renderInboundItems();
    $('#inQty').focus();
  });
  $('#btnInSubmit').addEventListener('click', submitInbound);

  // labels
  $('#btnLabelPreview').addEventListener('click', () => openLabelPreview());
  $('#unprintedSearch').addEventListener('input', debounce((e) => { state.labels.printSearch = e.target.value; renderUnprinted(); }, 200));
  $('#btnUnprintedRefresh').addEventListener('click', async () => { await loadUnprinted(); toast('미출력 목록 새로고침', 'ok', 1200); });
  $('#btnUnprintedAll').addEventListener('click', () => {
    state.labels.unprinted.forEach((g) => { state.labels.qty[g.sku] = 1; });
    renderUnprinted(); toast('모든 품목 1매씩으로 맞췄습니다', '', 1500);
  });
  $('#unprintedList').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-unp-qty]');
    if (!inp) return;
    const sku = inp.dataset.unpQty;
    let v = Math.max(0, Math.floor(Number(inp.value || 0)));
    const g = state.labels.unprinted.find((x) => x.sku === sku);
    if (g && v > g.serials.length) { v = g.serials.length; inp.value = String(v); }
    state.labels.qty[sku] = v;
  });
  $('#unprintedList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unp-max]');
    if (!b) return;
    const sku = b.dataset.unpMax;
    const g = state.labels.unprinted.find((x) => x.sku === sku);
    if (g) { state.labels.qty[sku] = g.serials.length; renderUnprinted(); }
  });
  $('#btnPrintSelected').addEventListener('click', async () => {
    const rows = [];
    state.labels.unprinted.forEach((g) => {
      const n = Math.min(g.serials.length, Math.max(0, Math.floor(Number(state.labels.qty[g.sku] || 0))));
      for (let i = 0; i < n; i++) rows.push({ serial_no: g.serials[i], sku: g.sku, name: g.name });
    });
    if (!rows.length) { toast('출력 매수를 1 이상 입력하세요', 'err'); return; }
    if (rows.length > 800) { toast('한 배치는 800매까지입니다', 'err'); return; }
    try {
      await printSerialsFlow(rows, { preset: $('#lblPreset').value, startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'RECEIVE', title: '고유번호 라벨' });
    } catch (err) { toast(err.message, 'err', 4000); }
  });
  $('#btnReprint').addEventListener('click', async () => {
    const raw = $('#reprintInput').value;
    const serials = Array.from(new Set(raw.split(/[\s,;]+/).map((s) => normSerial(s)).filter(Boolean)));
    if (!serials.length) { toast('고유번호를 입력하세요', 'err'); return; }
    const bad = serials.filter((s) => !isValidSerial(s));
    if (bad.length) { toast('형식이 맞지 않는 고유번호: ' + bad.slice(0, 3).join(', '), 'err', 3600); return; }
    try {
      const { data } = await sb.from('fc_serials').select('serial_no,sku').in('serial_no', serials);
      const map = new Map((data || []).map((r) => [r.serial_no, r.sku]));
      const missing = serials.filter((s) => !map.has(s));
      if (missing.length) { toast('등록되지 않은 고유번호: ' + missing.slice(0, 3).join(', '), 'err', 3600); return; }
      const rows = serials.map((s) => ({ serial_no: s, sku: map.get(s), name: itemName(map.get(s)) }));
      await printSerialsFlow(rows, { preset: $('#lblPreset').value, startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'REPRINT', title: '재출력 (REPRINT)' });
    } catch (err) { toast(err.message, 'err', 4000); }
  });
  $('#btnBatchRefresh').addEventListener('click', async () => { await loadBatches(); toast('라벨 배치 새로고침', 'ok', 1200); });
  $('#convFilter').addEventListener('change', (e) => { state.labels.convFilter = e.target.value; state.labels.page = 1; renderConvTable(); });
  $('#convSearch').addEventListener('input', debounce((e) => { state.labels.convSearch = e.target.value; state.labels.page = 1; renderConvTable(); }, 200));
  $('#convTable').addEventListener('click', (e) => {
    const auditBtn = e.target.closest('[data-conv-audit]');
    const labelBtn = e.target.closest('[data-conv-label]');
    if (auditBtn) openAuditSubmitModal(auditBtn.dataset.convAudit);
    else if (labelBtn) openBulkLabelModal(labelBtn.dataset.convLabel);
  });

  // stock
  bindCategoryCascade('stock', state.stock, () => { state.stock.page = 1; renderStock(); });
  $('#stockPart').addEventListener('change', (e) => { state.stock.part = e.target.value; state.stock.page = 1; renderStock(); });
  $('#stockMigration').addEventListener('change', (e) => { state.stock.migration = e.target.value; state.stock.page = 1; renderStock(); });
  $('#stockOnlyStock').addEventListener('change', (e) => { state.stock.onlyStock = e.target.checked; state.stock.page = 1; renderStock(); });
  $('#stockSearch').addEventListener('input', debounce((e) => { state.stock.search = e.target.value; state.stock.page = 1; renderStock(); }, 180));
  $('#btnStockExcel').addEventListener('click', downloadStockExcel);
  $('#btnStockReset').addEventListener('click', () => {
    state.stock = { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', part: '', migration: '', onlyStock: false };
    renderCategoryCascade('stock', state.stock);
    $('#stockPart').value = ''; $('#stockMigration').value = ''; $('#stockOnlyStock').checked = false; $('#stockSearch').value = '';
    renderStock();
  });
  $('#stockTable').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-stock-sku]');
    if (tr) openStockDetail(tr.dataset.stockSku);
  });

  // returns
  $('#btnRetScanGo').addEventListener('click', () => { const v = $('#retScanInput').value.trim(); if (v) { $('#retScanInput').value = ''; lookupSerial(v); } });
  $('#retScanInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); const v = e.target.value.trim(); if (v) { e.target.value = ''; lookupSerial(v); } } });
  $('#btnReturnSync').addEventListener('click', syncReturns);

  // logs
  $('#btnLogSearch').addEventListener('click', async () => {
    state.logs.from = $('#logFrom').value; state.logs.to = $('#logTo').value; state.logs.group = $('#logGroup').value; state.logs.search = $('#logSearch').value.trim(); state.logs.page = 1;
    await Promise.all([loadLogRows(), loadLogSummary()]);
  });
  $('#btnLogToday').addEventListener('click', async () => {
    const t = todayKst(); $('#logFrom').value = t; $('#logTo').value = t;
    state.logs.from = t; state.logs.to = t; state.logs.page = 1;
    await Promise.all([loadLogRows(), loadLogSummary()]);
  });
  $('#logSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnLogSearch').click(); });
  $('#btnLogCsv').addEventListener('click', downloadLogsCsv);

  // accounts
  $('#btnAccountsRefresh').addEventListener('click', refreshAccounts);
  $('#btnUserNew').addEventListener('click', openUserNewModal);

  // settings
  $('#setSound').addEventListener('change', (e) => { device.sound = e.target.checked; saveDevice(); });
  $('#setVolume').addEventListener('input', (e) => { device.volume = Number(e.target.value); saveDevice(); });
  $('#setAutoFocus').addEventListener('change', (e) => { device.autoFocus = e.target.checked; saveDevice(); });
  $('#setVibe').addEventListener('change', (e) => { device.vibe = e.target.checked; saveDevice(); });
  $('#setAutoNext').addEventListener('change', (e) => { device.autoNext = e.target.checked; saveDevice(); });
  $('#btnMyPassword').addEventListener('click', () => {
    formModal({
      title: '비밀번호 변경',
      fields: [{ name: 'password', label: '새 비밀번호 (6자 이상)', type: 'password', value: '', span2: true }],
      submitText: '변경',
      onSubmit: async (v) => { await rpc('wms_change_my_password', { p_password: v.password }); toast('비밀번호를 변경했습니다', 'ok'); }
    });
  });
  $('#btnTutorialAgain').addEventListener('click', () => { startTour(); });
  $('#btnGoAccounts').addEventListener('click', () => switchView('accounts'));
  $('#btnOpsOrderRefresh').addEventListener('click', () => $('#btnOrderRefresh').click());
  $('#btnOpsReturnSync').addEventListener('click', syncReturns);
  $('#btnOpsHealth').addEventListener('click', refreshHealth);

  loadDevice();
}

function openBulkLabelModal(sku) {
  const s = state.stockMap.get(sku);
  if (!s) { toast('품목을 찾을 수 없습니다', 'err'); return; }
  formModal({
    title: '초기 벌크 라벨 발행 · ' + sku,
    sub: itemName(sku) + ' · 미부착 ' + s.unlabeled_qty + '개 · 규격 ' + ($('#lblPreset').value || 'ILABEL880'),
    fields: [
      { name: 'qty', label: '발행 수량 (1~800)', type: 'number', min: 1, max: 800, value: Math.min(Math.max(1, s.unlabeled_qty), 20), mono: true },
      { name: 'start', label: '시작 칸', type: 'number', min: 1, value: Number($('#lblStart').value || 1), mono: true }
    ],
    submitText: '고유번호 발급 + 라벨 열기',
    onSubmit: async (v) => {
      const preset = $('#lblPreset').value || 'ILABEL880';
      const res = await rpc('fc_initial_bulk_generate', {
        p_sku: sku, p_qty: Number(v.qty), p_preset: preset, p_start_cell: Number(v.start || 1), p_note: '초기 벌크 라벨'
      });
      await refreshCoreStock();
      if (state.loaded.labels) { renderConvProgress(); renderConvTable(); await loadBatches(); }
      const rows = res.serials.map((sn) => ({ serial_no: sn, sku, name: itemName(sku) }));
      openPrinterForBatch(res.batch_id, rows, { preset, startSlot: Number(v.start || 1), format: 'qr', title: '초기 벌크 라벨 · ' + itemName(sku), kind: 'INITIAL_BULK' });
    }
  });
}

/* =====================================================================
   시작
   ===================================================================== */
async function init() {
  bindStaticEvents();
  try {
    const { data } = await sb.auth.getSession();
    if (data && data.session) {
      await enterApp(data.session);
    } else {
      document.body.classList.add('auth-locked');
    }
  } catch (err) {
    console.error(err);
    document.body.classList.add('auth-locked');
  }
  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT' && state.session) {
      state.session = null; state.user = null; state.perms = null;
    }
  });
}

init();
