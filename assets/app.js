/* 픽스콘 출고센터 v2.9 — 정적 웹앱 (fixcon-wms)
   상단 4탭: 신규·피킹 / 상품 포장 / 발송 대기 / 완료·발송내역 (+ 재고 / 입고·라벨 / 고유번호·반품 / 입출고 내역 / 설정)
   데이터: Supabase RLS 조회 + security definer RPC / 카페24 발송처리·재고 반영은 fixcon-sync API(Bearer JWT). */

import {
  createWmsClient, fetchPermissions, loginErrorMessage, PERMISSION_KEYS, PERMISSION_LABELS
} from './lib/auth.js';
import { decodeSerialScan, isValidSerial, normSerial, makeSerial } from './lib/serial.js';
import { LABEL_PRESETS, getPreset, createLabelPrinter } from './lib/labels.js';
import { GUIDE_SECTIONS, hasSeenGuide, markGuideSeen, resetGuideSeen } from './lib/guide.js';
import { TOUR_STEPS, computeTourLayout } from './lib/tour.js';
import {
  buildCategoryIndex, cascadeOptions, deepestSelected, itemMatchesCategory
} from './lib/categories.js';
import { matchesStockItem } from './lib/search.js';
import { buildStockExcelWorkbook, stockExcelFileName } from './lib/stockexcel.js';
import { cancelTabOf, cancelKindTitle, cancelKindBadge, isCancelPending, cancelBadgeCounts, isPackedCancel } from './lib/cancel.js';
import { carrierLabel, carrierBadgeClass, manualShipInfo,
  HANDOFF_METHODS, handoffLabel, defaultHandoffMethod, handoffBadgeClass } from './lib/carrier.js';
import { installGlobalScanner, classifyScan } from './lib/scanner.js';
import {
  clampIssueQty, clampSplitQty, bulkFilterRows, bulkSummary, presetShortName, stockFilterToBulk, newBulkRequestKey,
  splitBulkQueue, queueBatchToRpcItems, perPageFor,
  BULK_HARD_MAX, BULK_MAX_ITEMS, BULK_SPLIT_OPTIONS, BULK_SPLIT_DEFAULT, BULK_SPLIT_LABELS,
  PP_UNITS, PP_UNIT_DEFAULT, ppUnitInfo, clampPreprintQty, preprintFilterRows, preprintRowQty,
  planPreprintBatches, buildPreprintQueueBatches, preprintSummary, newPreprintRequestKey,
  PP_PER_SHEET, PP_SAFE_PRINT_MAX, PP_SAFE_PRINT_SHEETS, takeNextPreprintChunk, preprintChunkRequestKey
} from './lib/bulklabel.js';
import { listPrefixOptions, matchesNamePrefix } from './lib/nameprefix.js';
import { buildPrintSheetHtml as buildPrintSheetHtmlLib } from './lib/printsheet.js';
import { formatSeqBadge, formatGroupSeqBadge, isAddonOrder, orderSeqNo, seqSearchMatch } from './lib/orderseq.js';
import { dispatchDetailStats, dispatchProgressText, dispatchResultFromDetail, isNetworkError } from './lib/dispatchprogress.js';
import { sortPackCards, isAutoReopenedCard, isAutoReopenedShip } from './lib/packsort.js';
import { buildPackRecipientHtml } from './lib/packrecipient.js';
import { orderHeadsSignature, nextBackoffMs, diffFreshOrders, countUnprinted } from './lib/orderwatch.js';
import { PACK_WAIT_BADGE_TITLE, PACK_WAIT_PULSE_MS, normalizePackWaitCount, packWaitTransition, countPackWaitingWithoutTracking } from './lib/packwait.js';
import { createSoundEngine, listSounds, soundLabel, countVoiceLabel } from './lib/soundpack.js';
import {
  THEME_KEY, MASCOT_KEY, MASCOT_IMG_KEY, THEMES, THEME_IDS, DEFAULT_THEME_ID,
  normalizeThemeId, themeById, getStoredTheme, applyTheme, themeToastText,
  getMascotVisible, applyMascotVisible, validateMascotFile, getCustomMascot, setCustomMascot, clearCustomMascot,
  applyMascotImage, renderThemeSettings, initTheme, syncSidebar
} from './lib/themes.js';
import {
  CR_IMAGE_BUCKET, CR_MAX_IMAGES, CR_CATEGORIES, CR_PRIORITIES, CR_TAB_OPTIONS, CR_FILTERS,
  CR_DEFAULT_PRIORITY, CR_AUTHOR_KEY, CR_OPEN_STATUSES,
  escapeHtml as crEsc, statusInfo, openCount, filterRequests, filterCounts,
  validateChangeRequest, buildSubmitArgs, buildImagePath, acceptImageFiles, clipboardImageFiles,
  formatKstDateTime, resolvedMeta, collectImagePaths
} from './lib/changerequests.js';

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
function kstDateTimeFull(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}
function todayKst() { return kstDate(new Date().toISOString()); }
function debounce(fn, ms) {
  let t = 0;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* ---------------- toast / flash / settings / sound ---------------- */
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

const SETTINGS_KEY = 'fixcon.settings.v2';
const DEFAULT_DEVICE = { sound: true, volume: 0.6, autoFocus: true, vibe: true, orderAlert: true };
let device = { ...DEFAULT_DEVICE };
function loadDevice() {
  try { device = Object.assign({}, DEFAULT_DEVICE, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
  catch (e) { device = { ...DEFAULT_DEVICE }; }
}
function saveDevice() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(device)); } catch (e) {}
}

let audioCtx = null;
let audioUnlocked = false;
function getAudioCtx() {
  if (!audioCtx) {
    try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { audioCtx = null; }
  }
  return audioCtx;
}
function unlockAudio() {
  const ctx = getAudioCtx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf; src.connect(ctx.destination); src.start(0);
    audioUnlocked = ctx.state === 'running';
  } catch (e) {}
  preloadSoundsOnce(); // MP3 목소리 미리 디코딩(첫 스캔부터 지연 없이)
  updateAlertButton();
}
function updateAlertButton() {
  const btn = $('#btnAlertSound'); const label = $('#alertSoundLabel');
  if (!btn || !label) return;
  btn.classList.toggle('off', !device.orderAlert);
  btn.classList.toggle('need-click', device.orderAlert && !audioUnlocked);
  label.textContent = !device.orderAlert ? '알림음 꺼짐' : (audioUnlocked ? '알림음 켜짐' : '소리 켜기(클릭)');
}
/* v2.10.8: 스캔 알림 소리 선택기(soundpack.js) — 초록색(정상)·검수 완료·빨간색(오류)마다
   작업자가 고른 합성 효과음/한국어 목소리 MP3 를 낸다. 설정은 이 PC 브라우저(localStorage)에만 저장. */
let soundPreloaded = false;
const soundPack = createSoundEngine({ getCtx: () => getAudioCtx() });
function resumeAudioCtx() {
  const ctx = getAudioCtx();
  if (ctx) { try { if (ctx.state === 'suspended') ctx.resume(); } catch (e) {} }
  return ctx;
}
function preloadSoundsOnce() {
  if (soundPreloaded) return;
  soundPreloaded = true;
  try { Promise.resolve(soundPack.preload()).catch(() => {}); } catch (e) {}
  // v2.11.3: 건수 음성 MP3(cnt-1~20 · cnt-add-1~20 · cnt-done)도 조용히 비동기로 미리 디코딩
  try { Promise.resolve(soundPack.preloadCountVoices()).catch(() => {}); } catch (e) {}
}
function playOk() {
  if (!device.sound) { if (device.vibe && navigator.vibrate) navigator.vibrate(30); return; }
  resumeAudioCtx();
  soundPack.play('ok');
  if (device.vibe && navigator.vibrate) navigator.vibrate(30);
}
/* v2.10.8: [상품 포장] 2차 최종 검수 완료(1/1 · N/N 완성) 순간 전용 */
function playDone() {
  if (!device.sound) { if (device.vibe && navigator.vibrate) navigator.vibrate([30, 40, 30]); return; }
  resumeAudioCtx();
  soundPack.play('done');
  if (device.vibe && navigator.vibrate) navigator.vibrate([30, 40, 30]);
}
function playErr() {
  if (!device.sound) { if (device.vibe && navigator.vibrate) navigator.vibrate([200, 80, 200, 80, 300]); return; }
  resumeAudioCtx();
  soundPack.play('err'); // 진행 중인 ok/done/건수 음성은 엔진이 즉시 끊고 오류 소리를 최우선 재생
  if (device.vibe && navigator.vibrate) navigator.vibrate([200, 80, 200, 80, 300]);
}
/* v2.11.3/v2.11.4: 송장 스캔 시 주문서 건수 음성 안내("한 건"~"스무 건" · "이미 완료" / 기존 검수가 있으면 "추가 한 건"~"추가 스무 건" · 21건 이상은 자동 TTS).
   건수 음성이 실제로 나갔으면 true — startVerify() 는 true 면 playOk() 를 생략해 소리 겹침을 막는다. */
function playCountVoice(total, allVerified, verifiedCount) {
  if (!device.sound) return false; // 효과음 꺼짐 → 기존 playOk() 진동 폴백에 맡긴다
  resumeAudioCtx();
  const played = soundPack.playCountVoice(total, allVerified, verifiedCount);
  if (played && device.vibe && navigator.vibrate) navigator.vibrate(30);
  return played;
}

/* ---------------- 스캔 알림 소리 설정 카드([설정] 탭) ---------------- */
const SOUND_SECTIONS = [
  { slot: 'ok', title: '🟢 초록색: 정상 스캔', desc: '물건·주문서·송장을 정상 스캔했을 때' },
  { slot: 'done', title: '✅ 검수 완료', desc: '[상품 포장] 2차 최종 검수(1/1 · N/N)를 마쳤을 때' },
  { slot: 'err', title: '🔴 빨간색: 오류·오스캔·오류 송장', desc: '오스캔·잘못된 송장·검수 거절 경고' }
];
function renderSoundSettings() {
  const prefs = soundPack.getPrefs();
  const vol = $('#soundVolume');
  if (vol) vol.value = String(prefs.volume);
  const volVal = $('#soundVolumeVal');
  if (volVal) volVal.textContent = prefs.volume + '%';
  const mute = $('#soundMuted');
  if (mute) mute.checked = !!prefs.muted;
  const countVoice = $('#soundCountVoice');
  if (countVoice) countVoice.checked = prefs.countVoice !== false;
  const wrap = $('#soundOptionSections');
  if (!wrap) return;
  wrap.innerHTML = SOUND_SECTIONS.map((sec) => {
    const opts = listSounds(sec.slot);
    const chips = opts.map((o) => {
      const on = prefs[sec.slot] === o.id;
      return '<div class="sound-opt' + (on ? ' active' : '') + '">' +
        '<button type="button" class="sound-chip' + (on ? ' active' : '') + '" data-sound-slot="' + sec.slot + '" data-sound-id="' + esc(o.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '" title="' + esc(o.label) + '">' +
          '<span class="sound-chip-mark">' + (on ? '●' : '○') + '</span>' + esc(o.label) +
        '</button>' +
        '<button type="button" class="sound-listen" data-sound-preview-slot="' + sec.slot + '" data-sound-preview-id="' + esc(o.id) + '" title="미리듣기" aria-label="' + esc(o.label) + ' 미리듣기">▶</button>' +
      '</div>';
    }).join('');
    return '<div class="sound-section" data-sound-section="' + sec.slot + '">' +
      '<div class="sound-sec-head"><h3 class="sound-sec-title">' + sec.title + '</h3><span class="dim small">' + esc(sec.desc) + '</span></div>' +
      '<div class="sound-grid">' + chips + '</div></div>';
  }).join('');
}
function selectSoundSetting(slot, id) {
  soundPack.updatePrefs({ [slot]: id });
  renderSoundSettings();
  resumeAudioCtx();
  soundPack.preview(slot, id);
  const label = slot === 'done' && id === 'same' ? soundLabel('ok', soundPack.getPrefs().ok) : soundLabel(slot, id);
  toast('알림 소리 저장 · ' + label, 'ok', 1600);
}
async function openSoundSettingsFromPack() {
  await switchView('settings');
  renderSoundSettings();
  const card = $('#soundSettingCard');
  if (!card) return;
  // 상단 고정 헤더(앱바·탭)에 카드 제목이 가리지 않도록 그 높이만큼 띄워 스크롤
  try {
    const head = $('.appbar');
    const tabsEl = $('#tabs');
    const off = (head ? head.offsetHeight : 0) + (tabsEl && tabsEl.offsetParent ? tabsEl.offsetHeight : 0) + 12;
    const top = card.getBoundingClientRect().top + window.scrollY - off;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  } catch (e) { try { card.scrollIntoView({ block: 'start' }); } catch (e2) {} }
  card.classList.remove('sound-card-flash');
  void card.offsetWidth;
  card.classList.add('sound-card-flash');
  setTimeout(() => card.classList.remove('sound-card-flash'), 1900);
}

function dingDong() {
  if (!device.orderAlert) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    if (ctx.state !== 'running') { updateAlertButton(); return; }
    audioUnlocked = true; updateAlertButton();
    const now = ctx.currentTime;
    const vol = Math.max(0.05, Number(device.volume || 0.6) * 0.5);
    [[880, 0], [1174.66, 0.24]].forEach(([f, off]) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + off);
      g.gain.exponentialRampToValueAtTime(vol, now + off + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + off + 0.55);
      o.connect(g); g.connect(ctx.destination);
      o.start(now + off); o.stop(now + off + 0.6);
    });
  } catch (e) {}
  if (device.vibe && navigator.vibrate) navigator.vibrate([60, 50, 80]);
}

document.addEventListener('pointerdown', () => { if (!audioUnlocked) unlockAudio(); }, { capture: true });

/* ---------------- state ---------------- */
const state = {
  session: null, user: null, perms: null,
  items: [], itemMap: new Map(), stockView: [], stockMap: new Map(), categories: [], catIndex: null,
  view: 'pick',
  loaded: { inbound: false, labels: false, returns: false, logs: false, accounts: false, settings: false },
  inboundSubtab: 'in',
  pick: { orders: [], items: [], cancels: [], filter: 'all', search: '', loaded: false, ctx: null },
  pack: { orders: [], items: [], links: [], shipments: new Map(), selected: new Set(), cancels: [], filter: 'all', search: '', verify: null, movedCount: 0, reopenedSeen: null, reopenedBaseline: false },
  ready: { orders: [], items: [], links: [], shipments: new Map(), cancels: [], filter: 'all', search: '', selected: new Set(), handoff: {}, cycle: null },
  done: { orders: [], items: [], links: [], shipments: new Map(), filter: 'all', range: '7d', search: '', packedCount: 0, cancels: [], cycle: null },
  stock: { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '', part: '', migration: '', onlyStock: false },
  stockDetail: false,   // v2.11.5: [바코드 상세 보기] 토글(localStorage fc_wms_stock_detail_v1, 기본 꺼짐)
  catalogStatus: null,  // v2.11.6: GET /wms/catalog/status 마지막 확인(서버 메모리 · DB 조회 없음 · 수동 전용)
  in: { selectedSku: '', page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '' },
  labels: { unprinted: [], qty: {}, batches: [], page: 1, convFilter: 'todo', convSearch: '', printSearch: '' },
  bulk: { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '', onlyUnlabeled: true, selected: new Set(), qty: {}, issuing: false, queue: null, splitQty: BULK_SPLIT_DEFAULT, queueRows: {} },
  preprint: { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '', unit: PP_UNIT_DEFAULT, boundary: false, selected: new Set(), qty: {}, issuing: false, queue: null, queueRows: {}, queuePage: 1 },
  logs: { page: 1, group: '', from: '', to: '', search: '', rows: [], total: 0 },
  req: { rows: [], filter: 'all', loaded: false, loading: false, busy: false, images: [], signed: {}, openCount: 0 },
  retCard: null, accounts: [], health: null,
  knownOrders: new Set(), knownReady: false,
  orderSig: null, pickDirty: false,
  cancelPending: [], knownCancels: new Set(), knownCancelsReady: false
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
function itemImage(sku) {
  const it = state.itemMap.get(String(sku || ''));
  return (it && it.image_url) || '';
}
/* 라벨 인쇄기로 넘기는 행: 표시 이름(품목명+옵션)과 품목명·옵션을 따로 담아 경계 칸에 풀네임을 넣는다. */
function labelRowFromSerial(serialNo, sku) {
  const it = state.itemMap.get(String(sku || '')) || {};
  return {
    serial_no: serialNo, sku: sku || '', name: itemName(sku),
    product: it.product_name || '', option: it.option_name || ''
  };
}

function thumbHtml(sku, cls, urlOverride) {
  const url = urlOverride || itemImage(sku);
  if (url) {
    return '<span class="thumb' + (cls ? ' ' + cls : '') + '"><img loading="lazy" src="' + esc(url) + '" alt="" onerror="this.parentNode.classList.add(\'empty\');this.parentNode.removeChild(this);" /></span>';
  }
  return '<span class="thumb empty' + (cls ? ' ' + cls : '') + '"></span>';
}

/* v2.8: 배송방법은 참고 배지 전용 — 자동 짝짓기·버튼 노출·출고 경로의 조건으로 쓰지 않는다(assets/lib/carrier.js) */
function carrierBadge(kind, name) {
  return '<span class="badge ' + carrierBadgeClass(kind) + '" title="배송방법(참고 표시) — 자동 짝짓기·무송장 출고는 사람이 직접 선택합니다">' + esc(carrierLabel(kind, name)) + '</span>';
}
const STAGE_KO = { NEW: '신규', PICKING: '피킹 중', PICKED: '상품 포장', PACKED: '발송 대기', READY_NO_TRACKING: '무송장 포장 완료', SHIPPED: '발송됨', CLOSED: '마감', CANCELED: '취소' };
const STAGE_CLS = { NEW: 'blue', PICKING: 'blue', PICKED: 'warn', PACKED: 'purple', READY_NO_TRACKING: 'ok', SHIPPED: 'ok', CLOSED: 'gray', CANCELED: 'err' };
function stageBadge(stage) {
  return '<span class="badge ' + (STAGE_CLS[stage] || 'gray') + '">' + esc(STAGE_KO[stage] || stage || '') + '</span>';
}
/* v2.10.5 (DB 014): 출고 회차 주문서 번호 배지 — '#1' / '#1 추가'(검은 반전). 번호 없는 옛 주문은 그리지 않는다. */
function seqBadgeHtml(order) {
  const text = formatSeqBadge(order);
  if (!text) return '';
  return '<span class="seq-badge' + (isAddonOrder(order) ? ' is-addon' : '') + '" data-seq-badge="' + esc(orderSeqNo(order)) + '" title="주문서 번호 ' + esc(text) + ' · 출고 회차 #' + esc(order.seq_cycle_id || '') + '">' + esc(text) + '</span>';
}
function groupSeqBadgeHtml(orders) {
  const g = formatGroupSeqBadge(orders);
  if (!g) return '';
  return '<span class="seq-badge group' + (g.hasAddon ? ' is-addon' : '') + '" data-group-seq-badge="' + esc(g.seqNos.join(',')) + '" title="이 묶음의 주문서 번호">' + esc(g.text) + '</span>';
}
function closeReasonKo(r) {
  if (!r) return '';
  const map = {
    CAFE24_N30: '카페24 배송중(N30)', CAFE24_N40: '카페24 배송완료(N40)', CAFE24_N50: '카페24 구매확정(N50)',
    CAFE24_CANCELED: '카페24 취소', MANUAL_NO_TRACKING: '무송장 출고 완료', DISPATCHED: '카페24 발송처리 완료',
    LEGACY_CANCELED: '이전 취소', LEGACY_STATUS: '이전 발송건'
  };
  return map[r] || r;
}

/* ---------------- Supabase helpers ---------------- */
async function rpc(name, args) {
  const { data, error } = await sb.rpc(name, args || {});
  if (error) throw new Error(error.message || '서버 오류');
  if (data && typeof data === 'object' && data.ok === false) {
    const err = new Error(data.message || data.error || '처리하지 못했습니다');
    err.code = data.error; err.data = data;
    throw err;
  }
  return data;
}

/* v2.9.8: Supabase 세션 토큰 자동 갱신(401 대비). refreshSession() 1회 성공하면 새 access_token 을 돌려준다. */
async function refreshApiSession() {
  try {
    const { data, error } = await sb.auth.refreshSession();
    const session = data && data.session;
    if (error || !session || !session.access_token) return '';
    state.session = session;
    if (session.user) state.user = session.user;
    return session.access_token;
  } catch (e) { return ''; }
}

async function api(path, opts) {
  let token = state.session && state.session.access_token;
  if (!token) throw new Error('로그인이 필요합니다');
  const url = (CFG.syncUrl || '').replace(/\/$/, '') + path;
  const method = (opts && opts.method) || 'GET';
  const send = (tk) => fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tk },
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined
  });
  let res = await send(token);
  if (res.status === 401) {
    // v2.9.8: 만료 토큰 401 → refreshSession() 1회 후 같은 요청을 한 번만 다시 보낸다.
    // fixcon-sync 는 401 을 인증 단계에서 돌려주므로 잡이 만들어지기 전 상태가 확정 — POST /wms/dispatch/** 재호출도 안전(중복 전송 없음).
    const fresh = await refreshApiSession();
    if (fresh) res = await send(fresh);
  }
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
  const chunk = o.chunk || 60;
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

/* v2.9.6: 입금 전(paid !== 'T') 주문은 화면의 어떤 목록·알림에도 내보내지 않는다 */
const isPaidOrder = (o) => !!o && String(o.paid == null ? '' : o.paid).trim().toUpperCase() === 'T';

/* 취소 확인 대기 주문(전체·부분 취소 감지 후 [취소 확인] 전) — 입금 전 주문은 제외 */
async function fetchCancelPending() {
  const { data, error } = await sb.from('fc_orders').select('*')
    .eq('paid', 'T')
    .not('cancel_kind', 'is', null).is('cancel_ack_at', null)
    .order('cancel_detected_at', { ascending: true }).limit(100);
  if (error) throw new Error(error.message);
  return (data || []).filter(isPaidOrder);
}

function cancelItemsFor(orderId) {
  return [...state.pick.items, ...state.pack.items, ...state.ready.items, ...state.done.items].filter((it) => it.order_id === orderId);
}

/* 탭 이름 옆에 취소 알림 배지(신규 주문 배지와 구분되는 빨간 배지) 표시 */
function applyCancelTabBadges(pending) {
  const counts = cancelBadgeCounts(pending || []);
  ['pick', 'pack', 'ready', 'done'].forEach((view) => {
    const n = counts[view] || 0;
    const sels = ['#tabs .tab[data-view="' + view + '"]', '#tabbar .tabbtn[data-view="' + view + '"]'];
    $$(sels.join(',')).forEach((el) => {
      const host = el.classList.contains('tabbtn') ? (el.querySelector('.tabbtn-label') || el) : el;
      let b = host.querySelector('[data-cancel-badge]');
      if (!n) { if (b) b.remove(); return; }
      if (!b) {
        b = document.createElement('span');
        b.className = 'tab-badge cancel';
        b.setAttribute('data-cancel-badge', '1');
        host.appendChild(b);
      }
      b.textContent = String(n);
    });
  });
}

/* 탭 상단 빨간 취소 경고 배너/카드 */
function renderCancelBanner(el, rows) {
  if (!el) return;
  if (!rows || !rows.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  const cards = rows.map((o) => {
    const full = o.cancel_kind === 'FULL';
    const fromPacked = isPackedCancel(o);
    const items = cancelItemsFor(o.order_id);
    const canceledLines = items.filter((it) => (it.canceled_qty || 0) > 0).map((it) =>
      '<span class="cancel-item">' + esc(it.product_name || itemName(it.sku) || it.sku) + ' <b>× ' + fmtNum(it.canceled_qty) + '</b></span>').join('');
    const picked = items.some((it) => (it.picked_qty || 0) > 0 || (it.boxed_qty || 0) > 0 || (it.shipped_qty || 0) > 0 || (it.manual_picked_qty || 0) > 0);
    return '<div class="cancel-card ' + (full ? 'full' : 'partial') + (fromPacked ? ' packed' : '') + '" data-cancel-card="' + esc(o.order_id) + '" data-cancel-from="' + esc(o.cancel_from_stage || '') + '">' +
      '<div class="cancel-card-head">' +
        '<span class="cancel-mark">' + (full ? '!' : '△') + '</span>' +
        '<span class="cancel-title">' + esc(cancelKindTitle(o.cancel_kind)) + '</span>' +
        '<span class="oid">' + esc(o.order_id) + '</span>' +
        '<span class="dim small">' + esc(kstDateTime(o.cancel_detected_at)) + ' 감지</span>' +
      '</div>' +
      '<div class="cancel-card-body">' +
        '<div class="dim small">' + esc(o.receiver_name || '') + ' · ' + esc(o.receiver_phone || '') + (o.receiver_address ? ' · ' + esc(o.receiver_address) : '') + '</div>' +
        (canceledLines ? '<div class="cancel-items">취소 품목: ' + canceledLines + '</div>' : '') +
        ((picked || fromPacked) ? '<div class="cancel-pick-note">' + (fromPacked
          ? '검수 완료(포장 완료)된 묶음입니다 — <b>박스에서 ' + esc(o.order_id) + ' 주문 물건을 빼세요!</b>'
          : '이미 찍은 물건이 있습니다 — 박스에서 빼세요.') + ' [취소 확인]을 누르면 정리됩니다.</div>' : '') +
        '<div class="dim small">' + (full
          ? (fromPacked
            ? '[취소 확인]을 누르면 이 주문을 빼고, 남은 주문은 [상품 포장]으로 되돌려 재검수합니다. 남은 주문이 없으면 묶음을 정리하고 송장을 해제합니다.'
            : '[취소 확인]을 누르면 완료·발송내역으로 넘어갑니다.')
          : (fromPacked
            ? '[취소 확인]을 누르면 초과 피킹분을 정리하고 묶음 전체를 [상품 포장]으로 되돌려 재검수합니다.'
            : '[취소 확인]을 누르면 경고가 꺼지고 수정된 수량으로 계속 진행합니다.')) + '</div>' +
      '</div>' +
      '<div class="cancel-card-actions"><button class="btn small danger" type="button" data-cancel-ack="' + esc(o.order_id) + '" data-cancel-kind="' + esc(o.cancel_kind) + '" data-cancel-sig="' + esc(o.cancel_sig || '') + '" data-cancel-from="' + esc(o.cancel_from_stage || '') + '">취소 확인</button></div>' +
    '</div>';
  }).join('');
  el.innerHTML = '<div class="cancel-banner-head">취소 확인 필요 <b>' + rows.length + '건</b> — 카페24에서 취소된 주문입니다. [취소 확인]을 눌러야 정리됩니다.</div>' +
    '<div class="cancel-cards">' + cards + '</div>';
}

async function refreshAfterCancel() {
  try {
    const pend = await fetchCancelPending();
    state.cancelPending = pend;
    applyCancelTabBadges(pend);
  } catch (e) {}
  if (state.view === 'pick') { try { await loadPick(); } catch (e) {} }
  else if (state.view === 'pack') { try { await loadPack(); } catch (e) {} }
  else if (state.view === 'ready') { try { await loadReady(); } catch (e) {} }
  else if (state.view === 'done') { try { await loadDone(); } catch (e) {} }
}

const cancelAckInFlight = new Set(); // v2.10.7: 확인 클릭 직후 연타(중복 RPC) 방지
async function actCancelAck(orderId, kind, sig, fromStage, btn) {
  if (cancelAckInFlight.has(orderId)) return;
  const full = kind === 'FULL';
  const fromPacked = fromStage === 'PACKED';
  let msg;
  if (full) {
    msg = '주문서 ' + orderId + ' 전체 취소를 확인할까요?\n' + (fromPacked
      ? '이미 포장(2차 검수)된 묶음입니다. 박스에서 ' + orderId + ' 주문 물건을 빼세요!\n남은 주문은 [상품 포장]으로 되돌려 재검수합니다. 남은 주문이 없으면 묶음을 정리하고 송장을 해제합니다.'
      : '이미 찍은 물건이 있으면 박스에서 빼고 정리한 뒤 완료·발송내역으로 넘어갑니다.');
  } else {
    msg = '주문서 ' + orderId + ' 부분 취소를 확인할까요?\n' + (fromPacked
      ? '이미 포장된 묶음입니다. 초과 피킹분은 박스에서 빼고, 묶음 전체를 [상품 포장]으로 되돌려 다시 검수합니다.'
      : '초과로 찍은 물건이 있으면 박스에서 빼고 정리한 뒤, 수정된 수량으로 계속 진행합니다.');
  }
  if (!confirm(msg)) return;
  cancelAckInFlight.add(orderId);
  if (btn) btn.disabled = true;
  try {
    const res = await rpc('fc_cancel_ack', { p_order_id: orderId, p_expected_cancel_sig: sig || null });
    if (res.action === 'ALREADY' || res.action === 'NOOP') {
      toast('이미 처리된 취소입니다 — 화면을 새로고침합니다', '', 2200);
      await refreshAfterCancel();
      return;
    }
    playOk();
    if (res.cancel_kind === 'FULL') {
      const pull = !!res.pull_from_box || fromPacked;
      let tail = '';
      if (res.reverted_to_ready) tail = ' · 남은 주문 ' + res.remaining_orders + '장 → 상품 포장으로 되돌림(재검수)';
      else if (res.shipment_status === 'VOIDED') tail = ' · 묶음 정리(송장 해제)';
      flash(pull ? 'err' : 'ok', pull ? '박스에서 주문 물건을 빼세요!' : '취소 확인 완료', esc(orderId) + tail);
      toast('취소 확인 — ' + orderId +
        (res.released_serials ? ' · 고유번호 ' + res.released_serials + '개 회수' : '') +
        (res.cleared_manual ? ' · 수동 수량 ' + res.cleared_manual + '개 정리' : '') + tail, pull ? 'err' : 'ok', 4200);
    } else {
      let tail = '';
      if (res.reverted_to_ready) tail = ' · 묶음 #' + res.shipment_id + ' → 상품 포장(재검수)';
      else if (res.shipment_status === 'VOIDED') tail = ' · 묶음 정리(송장 해제)';
      flash(fromPacked || res.pull_from_box ? 'err' : 'ok', fromPacked || res.pull_from_box ? '박스에서 뺄 물건을 확인하세요' : '취소 확인 완료',
        esc(orderId) + ' · 수정된 수량으로 계속' + tail);
      toast('부분 취소 확인 — ' + orderId + ' 수정된 수량으로 계속 진행합니다' +
        (res.stage === 'PICKED' ? ' (상품 포장)' : ' (피킹 중으로 되돌림)') + tail, 'ok', 3800);
    }
    await refreshAfterCancel();
  } catch (err) {
    playErr();
    toast(err.message || '취소 확인을 처리하지 못했습니다', 'err', 4200);
  } finally {
    cancelAckInFlight.delete(orderId);
    if (btn) btn.disabled = false;
  }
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
      input = '<input class="input' + (f.mono ? ' mono' : '') + '" id="' + id + '" name="' + esc(f.name) + '" type="' + (f.type || 'text') + '" value="' + esc(f.value == null ? '' : f.value) + '" placeholder="' + esc(f.placeholder || '') + '"' + (f.min != null ? ' min="' + f.min + '"' : '') + (f.max != null ? ' max="' + f.max + '"' : '') + (f.scan ? ' data-scan-input' : '') + ' />';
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
    btn.disabled = true; errBox.hidden = true;
    try { await opts.onSubmit(values); ctl.close(); }
    catch (err) { errBox.textContent = (err && err.message) || '처리하지 못했습니다'; errBox.hidden = false; btn.disabled = false; }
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
  loadDevice();
  updateAlertButton();
  applyPermissions();
  try { await loadCore(); } catch (err) { toast(err.message || '데이터를 불러오지 못했습니다', 'err', 4000); }
  const firstView = can('can_outbound') ? 'pick' : (can('can_inbound') ? 'inbound' : 'stock');
  await switchView(firstView);
  await refreshReqBadge();
  await primeOrderWatch();
  const sesKey = 'fixcon.guide.session.' + session.user.id;
  if (!hasSeenGuide(session.user.id) && !sessionStorage.getItem(sesKey)) {
    sessionStorage.setItem(sesKey, '1');
    startTour({ auto: true });
  }
  refreshHealth();
}

function applyPermissions() {
  $$('#tabs .tab, #tabbar .tabbtn, .sheet-item[data-perm], #fcSidebar .fc-sb-item[data-perm]').forEach((el) => {
    const perm = el.dataset.perm;
    if (perm && !can(perm)) el.hidden = true;
    else if (perm) el.hidden = false;
  });
  syncSidebar(); // v2.11.0: 코발트 ERP 좌측 사이드바도 탭과 같은 권한으로 맞춘다
  const acc = $('#accountsSec');
  if (acc) acc.hidden = !can('is_admin');
  const ops = $('#opsPanel');
  if (ops) ops.hidden = !can('is_admin');
}

async function doLogout() {
  try { await sb.auth.signOut(); } catch (e) {}
  location.reload();
}

/* ---------------- navigation ---------------- */
const VIEW_LOADERS = {
  pick: () => loadPick(),
  pack: () => loadPack(),
  ready: () => loadReady(),
  done: () => loadDone(),
  stock: () => loadStock(),
  inbound: () => loadInboundView(),
  returns: () => loadReturns(),
  logs: () => loadLogs(),
  settings: () => loadSettings(),
  requests: () => loadRequests()
};

function closeMobileMenu() {
  $('#mobileMenu').hidden = true;
  $('#btnMobileMenu').setAttribute('aria-expanded', 'false');
}

async function switchView(view) {
  if (!VIEW_LOADERS[view]) view = 'pick';
  state.view = view;
  $$('.view').forEach((v) => { v.hidden = v.id !== 'view-' + view; });
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('#tabbar .tabbtn[data-view]').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  syncSidebar(); // v2.11.0: 코발트 ERP 좌측 사이드바 활성 항목·배지 동기화
  closeMobileMenu();
  refreshPackWaitBadge().catch(() => {}); // v2.11.1: 탭 전환 시 상품 포장 대기 건수 즉시 반영
  try { await VIEW_LOADERS[view](); }
  catch (err) { toast(err.message || '화면을 불러오지 못했습니다', 'err', 3800); }
}

/* ---------------- core data ---------------- */
async function loadCore() {
  const [items, stock, cats] = await Promise.all([
    fetchAll('fc_items', 'sku,cafe24_product_no,cafe24_variant_code,cafe24_product_code,product_name,option_name,display_name,category_no,category_path,model,part_group,use_inventory,migration_status,image_url', { order: 'sku' }),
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
/* v2.10.1: 이름 접두어((정) (정-인증) (카) …) 필터 선택상자 채우기.
   baseRows = 카테고리·검색(·미부착만)까지 거르고 접두어만 빼고 본 목록.
   - 기본 옵션 '구분 전체' + baseRows 에 실제 있는 접두어를 건수 내림차순으로
   - 지금 고른 접두어가 더 이상 없으면 자동으로 전체('')로 되돌린다. */
function renderPrefixSelect(elId, sel, baseRows) {
  const el = document.getElementById(elId);
  if (!el) return;
  const opts = listPrefixOptions(baseRows);
  el.innerHTML = '<option value="">구분 전체</option>' + opts.map((o) =>
    '<option value="' + esc(o.value) + '">' + esc(o.label) + ' · ' + fmtNum(o.count) + '개</option>').join('');
  const want = sel.prefix || '';
  el.value = want;
  if (el.value !== want) { sel.prefix = ''; el.value = ''; }
}
function bindPrefixSelect(elId, sel, onChange) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.addEventListener('change', (e) => {
    sel.prefix = e.target.value || '';
    onChange();
  });
}
function populateCategorySelects() {
  renderCategoryCascade('in', state.in);
  renderCategoryCascade('stock', state.stock);
  renderCategoryCascade('bulk', state.bulk);
  renderCategoryCascade('pp', state.preprint);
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
  const [stock, mig] = await Promise.all([
    fetchAll('v_fc_item_stock', '*', { order: 'sku' }),
    fetchAll('fc_items', 'sku,migration_status,image_url', { order: 'sku' })
  ]);
  state.stockView = stock;
  state.stockMap = new Map(stock.map((s) => [s.sku, s]));
  mig.forEach((m) => { const it = state.itemMap.get(m.sku); if (it) { it.migration_status = m.migration_status; it.image_url = m.image_url; } });
}

/* =====================================================================
   신규 주문 감지 · 알림 (Realtime + 20초 폴링)
   ===================================================================== */
let orderChannel = null;
let realtimeStatus = 'CLOSED';
let realtimeRetry = 0;
let realtimeRetryTimer = 0;
let orderFetchFails = 0;
let orderConnWarned = false;
let orderScanInFlight = false;
let orderScanQueued = false;
let orderFocusTimer = 0;
function claimDing(key) {
  try {
    const now = Date.now();
    const last = JSON.parse(localStorage.getItem('fixcon.ding.v2') || '{}');
    if (last.key === key && now - (last.at || 0) < 4000) return false;
    localStorage.setItem('fixcon.ding.v2', JSON.stringify({ key, at: now }));
  } catch (e) {}
  return true;
}
async function fetchActiveHeads() {
  const { data, error } = await sb.from('fc_orders')
    .select('order_id,stage,printed_at,canceled,paid,cancel_kind,cancel_ack_at,ordered_at')
    .in('stage', ['NEW', 'PICKING'])
    .eq('paid', 'T').eq('canceled', false)
    .order('ordered_at', { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  return (data || []).filter(isPaidOrder);
}
/* v2.10.2: 신규·피킹 탭(데스크톱 #tabs · 모바일 #tabbar)에 미출력 신규 주문 건수 배지.
   기존 취소 빨간 배지(.tab-badge.cancel)와는 같은 줄의 일반 흐름에 나란히 놓여 겹치지 않는다. */
function applyPickNewBadge(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  ['#tabs .tab[data-view="pick"]', '#tabbar .tabbtn[data-view="pick"]'].forEach((sel) => {
    $$(sel).forEach((el) => {
      const host = el.classList.contains('tabbtn') ? (el.querySelector('.tabbtn-label') || el) : el;
      let b = host.querySelector('.pick-new-badge');
      if (!b) {
        b = document.createElement('span');
        b.className = 'pick-new-badge';
        b.setAttribute('data-pick-new-badge', '1');
        b.title = '미출력 신규 주문';
        host.appendChild(b);
      }
      b.textContent = String(n);
      b.hidden = n === 0;
    });
  });
}
/* v2.11.1: 상품 포장 탭(데스크톱 #tabs · 모바일 #tabbar)에 대기 건수 배지.
   v2.11.2(#22): 집계 = fc_orders stage='PICKED' · paid='T' · canceled=false 중 송장번호 미입력 주문 건수
   (송장번호가 입력된 활성 묶음 소속 주문은 제외 · VOIDED/빈 송장 묶음·미연결 단건은 포함).
   loadPack 목록(PACK_LIMIT 500)과 무관하게 fetchAll 페이징 · fetchIn 청크 조회로 센다.
   기존 취소 빨간 배지(.tab-badge.cancel) 옆 같은 줄의 일반 흐름에 나란히 놓여 겹치지 않는다.
   실시간은 기존 fc-orders-v2 구독 → scanNewOrders · 20초 폴링 · loadPick/loadPack/탭 전환에서 갱신한다(새 채널 없음).
   오알람 방지: 첫 기준값(packWaitPrev === null)에는 펄스/토스트 없음. 이후 늘어난 경우에만 펄스(+다른 탭이면 toast). */
let packWaitPrev = null;
let packWaitFetchInFlight = false;
let packWaitFetchQueued = false;
function applyPackWaitBadge(count) {
  const n = normalizePackWaitCount(count);
  ['#tabs .tab[data-view="pack"]', '#tabbar .tabbtn[data-view="pack"]'].forEach((sel) => {
    $$(sel).forEach((el) => {
      const host = el.classList.contains('tabbtn') ? (el.querySelector('.tabbtn-label') || el) : el;
      let b = host.querySelector('[data-pack-wait-badge]');
      if (!b) {
        b = document.createElement('span');
        b.className = 'tab-badge pack-wait-badge';
        b.setAttribute('data-pack-wait-badge', '1');
        host.appendChild(b);
      }
      b.title = PACK_WAIT_BADGE_TITLE;
      b.textContent = String(n);
      b.hidden = n === 0;
      if (n === 0) b.classList.remove('is-pulse');
    });
  });
  return n;
}
function pulsePackWaitBadge() {
  const list = $$('#tabs .tab[data-view="pack"] [data-pack-wait-badge], #tabbar .tabbtn[data-view="pack"] [data-pack-wait-badge]');
  list.forEach((b) => {
    if (b.hidden) return;
    b.classList.remove('is-pulse');
    void b.offsetWidth; // 같은 클래스 재적용에도 애니메이션이 처음부터 다시 돌도록
    b.classList.add('is-pulse');
    clearTimeout(b._packWaitPulseTimer);
    b._packWaitPulseTimer = setTimeout(() => { b.classList.remove('is-pulse'); }, PACK_WAIT_PULSE_MS);
  });
  const sbItem = document.querySelector('#fcSidebar .fc-sb-item[data-theme-view="pack"]');
  if (sbItem) {
    sbItem.classList.remove('is-wait-pulse');
    void sbItem.offsetWidth;
    sbItem.classList.add('is-wait-pulse');
    clearTimeout(sbItem._packWaitPulseTimer);
    sbItem._packWaitPulseTimer = setTimeout(() => { sbItem.classList.remove('is-wait-pulse'); }, PACK_WAIT_PULSE_MS);
  }
}
async function fetchPackWaitCount() {
  // v2.11.2(#22): 송장번호 미입력 건만 — PICKED·입금·미취소 주문 전체(order_id)를 페이징으로 읽는다(500건 상한 없음)
  const orders = await fetchAll('fc_orders', 'order_id', {
    order: 'order_id',
    filter: (q) => q.eq('stage', 'PICKED').eq('paid', 'T').eq('canceled', false)
  });
  if (!orders.length) return 0;
  const ids = orders.map((o) => o.order_id);
  const links = await fetchIn('fc_shipment_orders', 'shipment_id,order_id,removed_at', 'order_id', ids, {
    filter: (q) => q.is('removed_at', null), limit: 1000
  });
  const shipIds = Array.from(new Set(links.map((l) => l.shipment_id).filter((v) => v != null)));
  let ships = [];
  if (shipIds.length) {
    ships = await fetchIn('fc_shipments', 'shipment_id,tracking_no,status', 'shipment_id', shipIds, {
      filter: (q) => q.neq('status', 'VOIDED'), limit: 1000
    });
  }
  return normalizePackWaitCount(countPackWaitingWithoutTracking(orders, links, ships));
}
async function refreshPackWaitBadge() {
  if (!state.session) return null;
  if (packWaitFetchInFlight) { packWaitFetchQueued = true; return null; }
  packWaitFetchInFlight = true;
  try {
    let count;
    try { count = await fetchPackWaitCount(); } catch (e) { return null; }
    const t = packWaitTransition(packWaitPrev, count, state.view);
    packWaitPrev = t.count;
    applyPackWaitBadge(t.count);
    if (t.pulse) pulsePackWaitBadge();
    if (t.toast && t.toastText) toast(t.toastText, '', 3200);
    return t;
  } finally {
    packWaitFetchInFlight = false;
    if (packWaitFetchQueued) {
      packWaitFetchQueued = false;
      setTimeout(() => { refreshPackWaitBadge().catch(() => {}); }, 0);
    }
  }
}
/* v2.10.2: Realtime 안정화 — 끊김(CLOSED/CHANNEL_ERROR/TIMED_OUT) 시 백오프로 자동 재구독,
   SUBSCRIBED 면 카운터 리셋 + 1회 조용한 동기화. */
function subscribeOrderChannel() {
  const old = orderChannel;
  orderChannel = null;
  if (old) { try { sb.removeChannel(old); } catch (e) {} }
  try {
    realtimeStatus = 'joining';
    const ch = sb.channel('fc-orders-v2');
    orderChannel = ch;
    ch.on('postgres_changes', { event: '*', schema: 'public', table: 'fc_orders' }, () => { scheduleOrderScan(); });
    ch.subscribe((status) => {
      if (orderChannel !== ch) return; // 이미 교체된 옛 채널 콜백은 무시
      realtimeStatus = status;
      if (status === 'SUBSCRIBED') {
        realtimeRetry = 0;
        if (realtimeRetryTimer) { clearTimeout(realtimeRetryTimer); realtimeRetryTimer = 0; }
        scheduleOrderScan(); // 구독(재)성공 후 1회 조용한 동기화
      } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        scheduleRealtimeReconnect();
      }
    });
  } catch (e) {
    realtimeStatus = 'CHANNEL_ERROR';
    scheduleRealtimeReconnect();
  }
}
function scheduleRealtimeReconnect() {
  if (!state.session || realtimeRetryTimer) return;
  const ms = nextBackoffMs(realtimeRetry);
  realtimeRetry += 1;
  realtimeRetryTimer = setTimeout(() => {
    realtimeRetryTimer = 0;
    if (state.session) subscribeOrderChannel();
  }, ms);
}
function ensureOrderChannel() {
  if (!state.session) return;
  if (realtimeStatus === 'SUBSCRIBED' || realtimeStatus === 'joining' || realtimeRetryTimer) return;
  subscribeOrderChannel();
}
/* 탭 복귀 · 창 포커스 · 네트워크 복구: 즉시 주문 스캔 + 끊긴 Realtime 이면 재구독. */
function wakeOrderWatch() {
  if (!state.session || !state.perms) return;
  scanNewOrders(false);
  ensureOrderChannel();
}
function bindOrderWatchEvents() {
  if (window.__fcOrderWatchBound) return;
  window.__fcOrderWatchBound = true;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wakeOrderWatch();
  });
  window.addEventListener('focus', () => {
    clearTimeout(orderFocusTimer);
    orderFocusTimer = setTimeout(() => { wakeOrderWatch(); }, 250);
  });
  window.addEventListener('online', () => { wakeOrderWatch(); });
}
async function scanNewOrders(initial) {
  if (!state.session) return;
  if (orderScanInFlight) { orderScanQueued = true; return; }
  orderScanInFlight = true;
  let pickReloaded = false;
  try {
    let heads;
    try {
      heads = await fetchActiveHeads();
      orderFetchFails = 0;
      if (orderConnWarned) {
        orderConnWarned = false;
        const chip = $('#connChip');
        if (chip) { chip.textContent = '연결됨'; chip.className = 'conn-chip cloud'; }
      }
    } catch (e) {
      orderFetchFails += 1;
      if (orderFetchFails >= 3) {
        orderConnWarned = true;
        console.warn('주문 목록을 연속 ' + orderFetchFails + '회 불러오지 못했습니다 — 재연결 중…', e && e.message);
        const chip = $('#connChip');
        if (chip) { chip.textContent = '재연결 중…'; chip.className = 'conn-chip off'; }
      }
      return;
    }
    const sig = orderHeadsSignature(heads);
    const sigChanged = state.orderSig !== null && sig !== state.orderSig;
    state.orderSig = sig;
    const fresh = diffFreshOrders(heads, state.knownOrders);
    heads.forEach((o) => state.knownOrders.add(o.order_id));
    applyPickNewBadge(countUnprinted(heads));
    // v2.11.1: 상품 포장 대기 건수 배지 — 피킹 완료로 옮겨진 주문을 기존 스캔 흐름에서 함께 감지
    try { await refreshPackWaitBadge(); } catch (e) {}
    // 취소(전체·부분) 확인 대기 감지 → 탭 배지 + 경고
    try {
      const pend = await fetchCancelPending();
      state.cancelPending = pend;
      applyCancelTabBadges(pend);
      const keyOf = (o) => o.order_id + '@' + (o.cancel_detected_at || '');
      const freshCancel = pend.filter((o) => !state.knownCancels.has(keyOf(o)));
      pend.forEach((o) => state.knownCancels.add(keyOf(o)));
      if (!initial && state.knownCancelsReady && freshCancel.length) {
        const c = freshCancel[0];
        flash('err', c.cancel_kind === 'FULL' ? '카페24 전체 취소 발생' : '카페24 부분 취소 발생',
          esc(c.order_id) + ' — [취소 확인]이 필요합니다');
        playErr();
        toast((c.cancel_kind === 'FULL' ? '전체 취소' : '부분 취소') + ' 감지: ' + c.order_id + ' — 탭 상단 경고에서 취소 확인하세요', 'err', 4200);
        if (state.view === 'pick') { try { await loadPick(); pickReloaded = true; } catch (e) {} }
        else if (state.view === 'pack') { try { await loadPack(); } catch (e) {} }
        else if (state.view === 'ready') { try { await loadReady(); } catch (e) {} }
      }
      state.knownCancelsReady = true;
    } catch (e) {}
    if (initial || !state.knownReady) { state.knownReady = true; return; }
    if (fresh.length) {
      const key = fresh.map((o) => o.order_id).join(',');
      if (claimDing(key)) {
        dingDong();
        flash('ok', '새 주문 ' + fresh.length + '건', fresh.slice(0, 3).map((o) => esc(o.order_id)).join(' · ') + (fresh.length > 3 ? ' 외' : ''));
        toast('새 주문이 들어왔습니다: ' + fresh[0].order_id + (fresh.length > 1 ? ' 외 ' + (fresh.length - 1) + '건' : ''), 'ok', 3600);
      }
    }
    // 신규 주문이 없어도 시그니처가 바뀌었으면(다른 PC 인쇄·피킹 이동·취소 등) 피킹 목록을 다시 불러온다.
    // 상품 포장/발송 대기 탭에서는 작업 중 카드가 튀지 않게 목록을 건드리지 않고 배지만 갱신한다.
    if ((fresh.length || sigChanged) && !pickReloaded) {
      if (state.view === 'pick') {
        if (state.pick.ctx) state.pickDirty = true;
        else { try { await loadPick(); } catch (e) {} }
      }
    }
  } finally {
    orderScanInFlight = false;
    if (orderScanQueued) { orderScanQueued = false; scheduleOrderScan(); }
  }
}
async function primeOrderWatch() {
  bindOrderWatchEvents();
  await scanNewOrders(true);
  subscribeOrderChannel();
  if (!window.__fcOrderPoll) {
    window.__fcOrderPoll = setInterval(() => {
      if (!document.hidden && state.session) scheduleOrderScan();
    }, 20000);
  }
}
const scheduleOrderScan = debounce(() => { scanNewOrders(false); }, 500);

/* =====================================================================
   1. 신규·피킹
   ===================================================================== */
const PICK_FILTERS = [['all', '전체'], ['unprinted', '신규·미출력'], ['printed', '인쇄됨'], ['picking', '피킹 중']];

const PICK_LIMIT = 200;
async function loadPick() {
  const { data: orders, error } = await sb.from('fc_orders').select('*')
    .in('stage', ['NEW', 'PICKING']).eq('paid', 'T').eq('canceled', false)
    .order('ordered_at', { ascending: false }).limit(PICK_LIMIT);
  if (error) throw new Error(error.message);
  const list = (orders || []).filter(isPaidOrder);
  state.pick.truncated = (orders || []).length >= PICK_LIMIT; // v2.10.7: 상한 도달 시 잘림 안내
  let pending = [];
  try { pending = await fetchCancelPending(); } catch (e) { pending = state.cancelPending || []; }
  state.cancelPending = pending;
  applyCancelTabBadges(pending);
  const pickCancels = pending.filter((c) => cancelTabOf(c) === 'pick');
  const ids = list.map((o) => o.order_id);
  const extraIds = pickCancels.map((c) => c.order_id).filter((id) => !ids.includes(id));
  const allIds = ids.concat(extraIds);
  const items = allIds.length ? await fetchIn('fc_order_items', '*', 'order_id', allIds, { chunk: 40, limit: 2000 }) : [];
  state.pick.orders = list;
  state.pick.items = items;
  state.pick.cancels = pickCancels;
  state.pick.loaded = true;
  state.pickDirty = false;
  state.orderSig = orderHeadsSignature(list);
  applyPickNewBadge(countUnprinted(list));
  refreshPackWaitBadge().catch(() => {}); // v2.11.1: 피킹 완료 후 상품 포장 대기 건수 즉시 반영
  renderPick();
}

function pickStats() {
  const o = state.pick.orders;
  let unprinted = 0, printed = 0, picking = 0;
  o.forEach((x) => {
    if (!x.printed_at) unprinted += 1;
    else if (x.stage === 'PICKING') picking += 1;
    else printed += 1;
  });
  return { all: o.length, unprinted, printed, picking };
}

function pickItemsOf(orderId) {
  return state.pick.items.filter((it) => it.order_id === orderId);
}
function pickItemRowsHtml(orderId) {
  const items = pickItemsOf(orderId).filter((it) => it.item_status !== 'CANCELED');
  return items.map((it) => {
    const need = Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0));
    return '<div class="order-item-row">' + thumbHtml(it.sku, 'sm') +
      '<div class="oi-name"><b>' + esc(itemName(it.sku) || it.product_name || it.sku) + '</b>' +
      '<span class="dim small">' + esc(it.option_name || itemOption(it.sku) || '') + (it.sku ? ' · ' + esc(it.sku) : '') + '</span></div>' +
      '<span class="oi-qty">× ' + fmtNum(need) + '</span></div>';
  }).join('') || '<div class="dim small">품목이 없습니다</div>';
}

function renderPick() {
  const st = pickStats();
  $('#kpiPickAll').textContent = String(st.all);
  $('#kpiPickNew').textContent = String(st.unprinted);
  $('#kpiPickPrinted').textContent = String(st.printed);
  $('#kpiPickPicking').textContent = String(st.picking);
  const chips = $('#pickChips');
  if (chips) chips.innerHTML = PICK_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (state.pick.filter === k ? ' on' : '') + '" type="button" data-pick-filter="' + k + '">' + esc(label) + '</button>').join('');

  renderCancelBanner($('#pickCancelBanner'), state.pick.cancels || []);

  const q = (state.pick.search || '').trim().toLowerCase();
  let list = state.pick.orders.filter((o) => {
    if (state.pick.filter === 'unprinted') return !o.printed_at;
    if (state.pick.filter === 'printed') return !!o.printed_at && o.stage !== 'PICKING';
    if (state.pick.filter === 'picking') return o.stage === 'PICKING';
    return true;
  });
  if (q) {
    list = list.filter((o) => [o.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo].join(' ').toLowerCase().includes(q) || seqSearchMatch(o, q));
  }
  // 취소 확인 대기 부분취소 → 미출력 신규 → 최신 주문
  const cancelPending = (o) => isCancelPending(o);
  list.sort((a, b) => {
    const ac = cancelPending(a) ? 0 : 1, bc = cancelPending(b) ? 0 : 1;
    if (ac !== bc) return ac - bc;
    const an = a.printed_at ? 1 : 0, bn = b.printed_at ? 1 : 0;
    if (an !== bn) return an - bn;
    return String(b.ordered_at || '').localeCompare(String(a.ordered_at || ''));
  });
  const wrap = $('#pickList');
  if (!list.length) {
    wrap.innerHTML = '<div class="panel panel-pad dim" style="grid-column:1/-1">대기 중인 주문서가 없습니다. 새 주문이 들어오면 여기에 펄스와 소리로 알려줍니다.</div>';
  } else {
    wrap.innerHTML = list.map(pickCardHtml).join('');
  }
  $('#pickCount').textContent = '주문서 ' + list.length + '장' + (st.unprinted ? ' · 신규 ' + st.unprinted + '장' : '') +
    ((state.pick.cancels || []).length ? ' · 취소 확인 필요 ' + state.pick.cancels.length + '건' : '') +
    (state.pick.truncated ? ' · 상한 ' + PICK_LIMIT + '장 도달 — 최신 ' + PICK_LIMIT + '장만 표시(이후 잘림)' : '');
}

function pickCardHtml(o) {
  const isNew = !o.printed_at;
  const cancelWait = isCancelPending(o);
  const cls = (isNew ? ' is-new' : '') + (o.stage === 'PICKING' ? ' is-picking' : '') + (cancelWait ? ' is-cancel' : '');
  const total = pickItemsOf(o.order_id).reduce((a, it) => a + (it.item_status === 'CANCELED' ? 0 : Math.max(0, it.ordered_qty - it.canceled_qty - it.shipped_qty)), 0);
  const hold = String(o.cafe24_status || '').toUpperCase() === 'N22';
  return '<div class="order-card' + cls + '" data-order-card="' + esc(o.order_id) + '">' +
    '<div class="order-head"><span class="order-oid">' + esc(o.order_id) + '</span>' +
      seqBadgeHtml(o) +
      (isNew ? '<span class="badge new">신규 · 미출력</span>' : '<span class="badge printed">인쇄됨</span>') +
      (o.stage === 'PICKING' ? '<span class="badge blue">피킹 중</span>' : '') +
      (cancelWait ? '<span class="badge err">' + esc(cancelKindBadge(o.cancel_kind)) + '</span>' : '') +
      carrierBadge(o.carrier_kind, o.carrier_name) +
      (hold ? '<span class="badge err">배송보류 N22</span>' : '') +
    '</div>' +
    '<div class="order-sub"><span>' + esc(kstDateTime(o.ordered_at)) + '</span><span>·</span><span>총 ' + fmtNum(total) + '개</span></div>' +
    '<div class="order-recv"><b>' + esc(o.receiver_name || '-') + '</b><span class="mono small">' + esc(o.receiver_phone || '') + '</span></div>' +
    (o.receiver_address ? '<div class="order-addr">' + esc(o.receiver_address) + '</div>' : '') +
    (o.shipping_memo ? '<div class="order-addr"><b>메모:</b> ' + esc(o.shipping_memo) + '</div>' : '') +
    '<div class="order-items">' + pickItemRowsHtml(o.order_id) + '</div>' +
    '<div class="order-actions">' +
      (cancelWait ? '<button class="btn small danger" type="button" data-cancel-ack="' + esc(o.order_id) + '" data-cancel-kind="' + esc(o.cancel_kind) + '" data-cancel-sig="' + esc(o.cancel_sig || '') + '" data-cancel-from="' + esc(o.cancel_from_stage || '') + '">취소 확인</button>' : '') +
      '<button class="btn small primary" type="button" data-open-pick="' + esc(o.order_id) + '">피킹 열기</button>' +
      '<button class="btn small" type="button" data-print-order="' + esc(o.order_id) + '">' + (o.printed_at ? '주문서 재인쇄' : '주문서 인쇄') + '</button>' +
      (o.printed_at ? '<button class="btn small ghost" type="button" data-unprint-order="' + esc(o.order_id) + '" title="미출력으로 되돌려 신규 펄스를 다시 켭니다">미출력으로</button>' : '') +
    '</div>' +
  '</div>';
}

/* ---------- 피킹 모달 ---------- */
function normalizeOrderCode(raw) {
  return String(raw || '').trim().replace(/\s+/g, '');
}
function orderIdFromCode(raw) {
  const v = normalizeOrderCode(raw).replace(/^[-]+|[-]+$/g, '');
  if (/^\d{8}-\d{5,9}$/.test(v)) return v;
  return '';
}

async function openPick(orderId, alert) {
  let res;
  try { res = await rpc('fc_pick_open_order', { p_order_id: orderId }); }
  catch (err) {
    playErr();
    flash('err', '열 수 없음', esc(err.message || ''));
    toast(err.message || '주문서를 열 수 없습니다', 'err', 3600);
    return;
  }
  const serials = await fetchIn('fc_pick_serials', '*', 'order_id', [orderId], { filter: (q) => q.is('released_at', null), limit: 200 });
  const ctl = showModal({
    title: '피킹 · ' + res.order_id, wide: true, cls: 'pick-modal',
    subHtml: '<span>' + esc(res.receiver_name || '') + '</span> · ' + carrierBadge(res.carrier_kind, res.carrier_name) +
      ' · ' + (res.printed_at ? '주문서 인쇄됨' : '<span class="badge new">미출력</span>') +
      (res.already_picked ? ' · <span class="badge ok">1차 피킹 완료</span>' : ''),
    bodyHtml: '<div id="pickModalBody"></div>',
    onClose: () => {
      state.pick.ctx = null;
      // 모달이 열려 있는 동안 도착한 주문 변경은 닫은 직후에 한 번 반영한다.
      if (state.pickDirty) {
        state.pickDirty = false;
        if (state.view === 'pick') loadPick().catch(() => {});
      }
    }
  });
  state.pick.ctx = { orderId, res, serials: serials || [], alert: alert || null, ctl, busy: false };
  renderPickModal();
  if (state.view === 'pick') loadPick().catch(() => {});
}

function reloadPickCtx() {
  const ctx = state.pick.ctx;
  if (!ctx) return Promise.resolve();
  return Promise.all([
    rpc('fc_pick_open_order', { p_order_id: ctx.orderId }).catch((err) => ({ ok: false, error: err.code || 'error', message: err.message })),
    fetchIn('fc_pick_serials', '*', 'order_id', [ctx.orderId], { filter: (q) => q.is('released_at', null), limit: 200 })
  ]).then(([res, serials]) => {
    if (!state.pick.ctx) return;
    state.pick.ctx.res = res;
    if (Array.isArray(serials)) state.pick.ctx.serials = serials;
  });
}

/* 피킹 모달 본문(#pickModalBody) 클릭 위임 핸들러.
   v2.9.1 핫픽스: 예전에는 renderPickModal() 이 호출될 때마다 body.addEventListener('click', ...) 를 새로 등록해서
   수동 확인 1회 후 리스너가 2개 → 3개 → 4개로 쌓이고, 같은 버튼 클릭 한 번에 RPC가 여러 번 나갔다.
   이제 이 핸들러는 모달이 만들어진 body 에 딱 한 번만 등록되고(ctx.ctl.modal 은 모달당 1개), ctx.busy 로 연타·중복 호출도 막는다. */
async function onPickModalBodyClick(e) {
  const ctx = state.pick.ctx;
  if (!ctx || !ctx.ctl) return;
  if (!ctx.ctl.modal.contains(e.currentTarget)) return;
  const un = e.target.closest('[data-pick-unscan-serial]');
  const ui = e.target.closest('[data-pick-undo-item]');
  const pm = e.target.closest('[data-pick-manual]');
  const ma = e.target.closest('#pickManualAllBtn');
  const cl = e.target.closest('[data-pick-close]');
  const pr = e.target.closest('#pickPrintBtn');
  if (cl) { ctx.ctl.close(); return; }
  if (pr) { printOrderSheet(ctx.orderId); return; }
  if (pm) { await manualPickLine(pm.dataset.oi, pm.dataset.pickManual); return; }
  if (ma) { await manualPickAll(); return; }
  if (!un && !ui) return;
  if (ctx.busy) return;
  ctx.busy = true;
  try {
    if (un) {
      try {
        await rpc('fc_pick_unscan', { p_order_id: ctx.orderId, p_order_item_id: un.dataset.oi, p_serial_no: un.dataset.pickUnscanSerial });
        playOk(); ctx.alert = { kind: 'info', text: '스캔을 취소했습니다: ' + un.dataset.pickUnscanSerial };
        await reloadPickCtx(); renderPickModal(); if (state.view === 'pick') loadPick().catch(() => {});
      } catch (err) { playErr(); ctx.alert = { kind: 'err', text: err.message }; renderPickModal(); }
    } else if (ui) {
      try {
        await rpc('fc_pick_unscan', { p_order_id: ctx.orderId, p_order_item_id: ui.dataset.pickUndoItem, p_serial_no: null });
        playOk(); ctx.alert = { kind: 'info', text: '수량을 1 되돌렸습니다' };
        await reloadPickCtx(); renderPickModal(); if (state.view === 'pick') loadPick().catch(() => {});
      } catch (err) { playErr(); ctx.alert = { kind: 'err', text: err.message }; renderPickModal(); }
    }
  } finally { ctx.busy = false; }
}

function renderPickModal() {
  const ctx = state.pick.ctx;
  if (!ctx || !ctx.ctl) return;
  const body = $('#pickModalBody', ctx.ctl.modal);
  if (!body) return;
  // 위임 클릭 리스너는 이 body 에 1회만 등록한다(가드). renderPickModal 이 여러 번 불려도 누적되지 않는다.
  if (body.dataset.pickBound !== '1') {
    body.dataset.pickBound = '1';
    body.addEventListener('click', onPickModalBodyClick);
  }
  const res = ctx.res || {};
  if (res.ok === false) {
    body.innerHTML = '<div class="pick-alert err">' + esc(res.message || '주문서를 열 수 없습니다') + '</div>' +
      '<div style="display:flex;gap:6px"><button class="btn" type="button" data-pick-close>닫기</button></div>';
    return;
  }
  const items = res.items || [];
  const totalNeed = items.reduce((a, it) => a + (it.item_status === 'CANCELED' ? 0 : Math.max(0, it.needed || 0)), 0);
  const totalPicked = items.reduce((a, it) => a + Math.min(Math.max(0, it.needed || 0), it.picked_qty || 0), 0);
  const allDone = totalNeed > 0 && totalPicked >= totalNeed;
  const alreadyPicked = !!res.already_picked;
  const canManual = !alreadyPicked && !allDone;
  const lines = items.map((it) => {
    const need = Math.max(0, it.needed || 0);
    const picked = Math.max(0, it.picked_qty || 0);
    const manual = Math.max(0, it.manual_picked_qty || 0);
    const canceled = it.item_status === 'CANCELED' || need === 0;
    const done = !canceled && picked >= need && need > 0;
    const pct = need ? Math.min(100, Math.round((picked / need) * 100)) : (canceled ? 100 : 0);
    const chips = (ctx.serials || []).filter((s) => s.order_item_id === it.order_item_id).map((s) =>
      '<span class="pick-serial-chip">' + esc(s.serial_no) + ' <button type="button" data-pick-unscan-serial="' + esc(s.serial_no) + '" data-oi="' + esc(it.order_item_id) + '" title="스캔 취소">✕</button></span>').join('');
    return '<div class="pick-line' + (done ? ' done' : '') + (canceled ? ' zero' : '') + '" data-pick-line="' + esc(it.order_item_id) + '">' +
      thumbHtml(it.sku, 'lg', it.image_url) +
      '<div class="pick-line-main">' +
        '<div class="pick-line-name">' + esc(it.product_name || itemName(it.sku) || it.sku) + '</div>' +
        '<div class="pick-line-meta">' + esc(it.option_name || '') + (it.option_name ? ' · ' : '') + 'SKU ' + esc(it.sku || '-') +
          (it.cafe24_variant_code ? ' · <span class="mono">' + esc(it.cafe24_variant_code) + '</span>' : '') +
          (canceled ? ' · <span class="badge gray">취소</span>' : '') + '</div>' +
        '<div class="pick-bar"><i style="width:' + pct + '%"></i></div>' +
        (chips ? '<div class="pick-serial-chips">' + chips + '</div>' : '') +
      '</div>' +
      '<div class="pick-line-side">' +
        '<div class="pick-line-count' + (done ? ' done' : '') + '">' + fmtNum(picked) + ' / ' + fmtNum(need) + '</div>' +
        (manual > 0 ? '<div class="pick-manual-tag">수동 확인 ' + fmtNum(manual) + '</div>' : '') +
        (!canceled ? '<div class="pick-manual-btns">' +
          (canManual && picked < need ? '<button class="btn small" type="button" data-pick-manual="+1" data-oi="' + esc(it.order_item_id) + '">+1 수동 확인</button>' : '') +
          (canManual && picked < need ? '<button class="btn small primary" type="button" data-pick-manual="all" data-oi="' + esc(it.order_item_id) + '">수량 전부 확인</button>' : '') +
          (canManual && manual > 0 ? '<button class="btn small ghost" type="button" data-pick-manual="-1" data-oi="' + esc(it.order_item_id) + '" title="수동 확인으로 올린 수량 1개를 되돌립니다">−1 수동 취소</button>' : '') +
          (!alreadyPicked && picked > 0 ? '<button class="btn small ghost" type="button" data-pick-undo-item="' + esc(it.order_item_id) + '" title="마지막으로 올린 수량(수동 확인 → 품목 스캔) 1개를 되돌립니다">되돌리기</button>' : '') +
        '</div>' : '') +
      '</div>' +
    '</div>';
  }).join('') || '<div class="dim">품목이 없습니다.</div>';

  const alert = ctx.alert;
  body.innerHTML =
    '<div class="pick-summary">' +
      '<div><b>피킹 진행</b> <span class="mono">' + fmtNum(totalPicked) + ' / ' + fmtNum(totalNeed) + '</span> ' +
        (allDone ? '<span class="badge ok">피킹 완료</span>' : '') + '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        (canManual ? '<button class="btn small primary" type="button" id="pickManualAllBtn" title="스캔 없이 남은 수량을 전부 수동 확인으로 채웁니다">전체 수동 확인</button>' : '') +
        '<button class="btn small" type="button" id="pickPrintBtn">' + (res.printed_at ? '주문서 재인쇄' : '주문서 인쇄') + '</button>' +
        '<button class="btn small ghost" type="button" data-pick-close>닫기</button>' +
      '</div>' +
    '</div>' +
    (res.already_picked
      ? '<div class="pick-alert info">이미 1차 피킹이 끝난 주문서입니다. <b>상품 포장</b> 탭에서 송장 입력·2차 검수(또는 무송장 포장 완료)를 진행하세요.</div>'
      : '<div class="pick-scanbar">' +
          '<input id="pickItemInput" data-scan-input class="scan-input" type="text" inputmode="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" ' +
            'placeholder="물건 바코드 스캔 (고유번호 FC… 또는 품목코드 P…)" aria-label="물건 바코드 스캔" />' +
          '<button class="btn primary" type="button" id="pickItemScanBtn">스캔</button>' +
        '</div>' +
        '<div class="pick-manual-hint">라벨이 아직 없는 물건은 <b>[수량 전부 확인]</b>·<b>[+1 수동 확인]</b>으로 스캔 없이 확인할 수 있습니다. 수동 확인은 수량만 기록하고 고유번호를 만들지 않습니다.</div>' +
        (res.cancel_kind && !res.cancel_ack_at ? '<div class="pick-alert err">이 주문서는 ' + (res.cancel_kind === 'FULL' ? '전체 취소' : '부분 취소') + ' 확인 대기 중입니다. [취소 확인] 후 진행하세요.</div>' : '')) +
    '<div id="pickAlert">' + (alert ? '<div class="pick-alert ' + alert.kind + '">' + esc(alert.text) + '</div>' : '') + '</div>' +
    '<div class="pick-lines">' + lines + '</div>';

  const input = $('#pickItemInput', body);
  if (input) {
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitPickItemScan(); }
    });
    const btn = $('#pickItemScanBtn', body);
    // 클릭 이벤트 객체가 submitPickItemScan(rawOverride) 로 넘어가 "[object PointerEvent]" 를 스캔값으로 쓰던 문제도 함께 수정
    if (btn) btn.addEventListener('click', () => submitPickItemScan());
  }
  // 닫기·주문서 인쇄·수동 확인·스캔 취소·되돌리기는 body 에 1회 등록된 위임 핸들러(onPickModalBodyClick)가 처리한다.
}

/* 1차 피킹 완료: 모달만 닫고 [신규·피킹] 탭에 그대로 머무른다(탭 자동 전환 없음).
   목록을 새로 고치고 전역 스캔 대기 상태로 돌아가 다음 주문서 바코드를 클릭 없이 바로 찍게 한다. */
function finishPickModal() {
  const ctx = state.pick.ctx;
  const ctl = ctx && ctx.ctl;
  setTimeout(() => {
    try { if (ctl) ctl.close(); } catch (e) {}
    if (state.view === 'pick') loadPick().catch(() => {});
    try { if (globalScanner) globalScanner.emitState(); } catch (e) {}
  }, 400);
}

async function manualPickLine(orderItemId, mode) {
  const ctx = state.pick.ctx;
  if (!ctx || ctx.busy) return;
  const it = ((ctx.res || {}).items || []).find((x) => x.order_item_id === orderItemId);
  if (!it) return;
  const delta = mode === 'all' ? Math.max(1, Math.max(0, it.needed || 0) - Math.max(0, it.picked_qty || 0))
    : (mode === '-1' ? -1 : 1);
  ctx.busy = true; // 연타·중복 호출 가드: 이 호출이 끝날 때까지 같은 모달에서 다른 피킹 RPC 를 다시 보내지 않는다
  let holdBusy = false;
  try {
    const res = await rpc('fc_manual_pick_item', { p_order_id: ctx.orderId, p_order_item_id: orderItemId, p_delta: delta });
    playOk();
    if (res.all_done) {
      holdBusy = true; // 피킹 완료 → 모달이 닫히는 400ms 사이에 다시 눌러도 RPC 가 나가지 않게 busy 유지
      ctx.alert = { kind: 'ok', text: '전체 수량을 확인했습니다 — 피킹 완료' };
      flash('ok', '수동 확인 완료', '<span class="mono">' + esc(res.display_name || res.sku) + '</span> · ' + res.picked_qty + '/' + res.needed);
      renderPickModal();
      toast('피킹 완료(수동 확인) · ' + ctx.orderId + ' — 다음 주문서를 바로 찍으세요', 'ok', 2600);
      finishPickModal();
      return;
    }
    flash('ok', '수동 확인', '<span class="mono">' + esc(res.display_name || res.sku) + '</span> · ' + res.picked_qty + '/' + res.needed);
    ctx.alert = { kind: 'ok', text: '수동 확인 · ' + (res.display_name || res.sku) + ' (' + res.picked_qty + '/' + res.needed + ')' };
    await reloadPickCtx(); renderPickModal(); if (state.view === 'pick') loadPick().catch(() => {});
  } catch (err) {
    playErr();
    flash('err', '수동 확인 거절', esc(err.message || ''));
    ctx.alert = { kind: 'err', text: err.message || '수동 확인할 수 없습니다' };
    renderPickModal();
  } finally {
    if (!holdBusy) ctx.busy = false;
  }
}

async function manualPickAll() {
  const ctx = state.pick.ctx;
  if (!ctx || ctx.busy) return;
  ctx.busy = true;
  let holdBusy = false;
  try {
    const res = await rpc('fc_manual_pick_order', { p_order_id: ctx.orderId });
    playOk();
    if (!res.all_done) {
      ctx.alert = { kind: 'info', text: '남은 수량을 수동 확인했습니다 (' + res.lines + '줄 · ' + res.added_qty + '개)' };
      await reloadPickCtx(); renderPickModal(); if (state.view === 'pick') loadPick().catch(() => {});
      return;
    }
    holdBusy = true; // 피킹 완료 → 모달이 닫히는 동안 재클릭 차단
    ctx.alert = { kind: 'ok', text: '모든 품목을 수동으로 확인했습니다 (' + res.lines + '줄 · ' + res.added_qty + '개) — 피킹 완료' };
    flash('ok', '전체 수동 확인 완료', esc(ctx.orderId));
    renderPickModal();
    toast('전체 수동 확인 · ' + ctx.orderId + ' — 다음 주문서를 바로 찍으세요', 'ok', 2600);
    finishPickModal();
  } catch (err) {
    playErr();
    flash('err', '수동 확인 거절', esc(err.message || ''));
    ctx.alert = { kind: 'err', text: err.message || '전체 수동 확인을 할 수 없습니다' };
    renderPickModal();
  } finally {
    if (!holdBusy) ctx.busy = false;
  }
}

async function submitPickItemScan(rawOverride) {
  const ctx = state.pick.ctx;
  if (!ctx || ctx.busy) return;
  const input = $('#pickItemInput', ctx.ctl && ctx.ctl.modal);
  const raw = rawOverride != null ? String(rawOverride).trim() : (input ? input.value.trim() : '');
  if (!raw) return;
  if (input) input.value = '';
  const dec = decodeSerialScan(raw);
  // 고유번호 형태(FC...)인데 체크섬이 틀리면 거절. 그 외는 품목코드로 시도.
  if (dec.looksSerial && !dec.valid) {
    playErr();
    ctx.alert = { kind: 'err', text: '고유번호 체크섬이 맞지 않습니다: ' + (dec.serial || raw) };
    renderPickModal(); return;
  }
  const code = dec.valid ? dec.serial : raw;
  ctx.busy = true;
  let holdBusy = false;
  try {
    const res = await rpc('fc_pick_scan', { p_order_id: ctx.orderId, p_code: code });
    playOk();
    flash('ok', res.all_done ? '피킹 완료' : '통과', '<span class="mono">' + esc(res.display_name || res.sku) + '</span> · ' + res.picked_qty + '/' + res.needed);
    if (res.all_done) {
      holdBusy = true; // 피킹 완료 → 모달이 닫히는 동안 재스캔 차단
      ctx.alert = { kind: 'ok', text: '모든 수량을 채웠습니다 — 피킹 완료' };
      renderPickModal();
      toast('피킹 완료 · ' + ctx.orderId + ' — 다음 주문서를 바로 찍으세요', 'ok', 2600);
      finishPickModal();
      return;
    }
    ctx.alert = { kind: 'ok', text: '통과 · ' + (res.display_name || res.sku) + ' (' + res.picked_qty + '/' + res.needed + ')' };
    await reloadPickCtx(); renderPickModal();
    if (state.view === 'pick') loadPick().catch(() => {});
  } catch (err) {
    playErr();
    flash('err', '거절', esc(err.message || '스캔 실패'));
    ctx.alert = { kind: 'err', text: err.message || '스캔할 수 없습니다' };
    renderPickModal();
  } finally {
    if (!holdBusy) ctx.busy = false;
  }
}

/* =====================================================================
   2. 상품 포장 — 1차 피킹 완료(PICKED) 주문: 짝짓기 · 송장 · 2차 검수 · 무송장 포장 완료 → 발송 대기
   ===================================================================== */
const PACK_FILTERS = [['all', '전체'], ['single', '단건'], ['grouped', '짝짓기 묶음'], ['verified', '검수·포장 완료']];

async function reloadActiveTab() {
  if (state.view === 'pack') { try { await loadPack(); } catch (e) {} }
  else if (state.view === 'ready') { try { await loadReady(); } catch (e) {} }
  else if (state.view === 'done') { try { await loadDone(); } catch (e) {} }
  else if (state.view === 'pick') { try { await loadPick(); } catch (e) {} }
}

const PACK_LIMIT = 500;
async function loadPack() {
  // v2.8: 정규화 수령인 이름만 같은 주문이 2장 이상이면 자동으로 한 묶음으로 묶는다(배송방법 무관 · 멱등).
  // v2.10.4(DB 013) → v2.11.4(DB 017): 발송 대기(PACKED · READY_NO_TRACKING)까지 넘어간 묶음과 같은 수령인 이름의 추가 주문이
  //   들어오면 fc_auto_pair_scan 이 그 묶음을 상품 포장(OPEN)으로 자동 복귀시킨다(송장 유지 · 기존 검수 유지 · 추가분만 스캔).
  //   반환 reopened = 이번 스캔에서 자동 복귀시킨 건수. (pick 트리거가 먼저 복귀시키면 0 일 수 있다)
  let pairRes = null;
  try { pairRes = await rpc('fc_auto_pair_scan', {}); } catch (e) {}
  const scanReopened = Math.max(0, Number(pairRes && pairRes.reopened) || 0);
  // v2.10.1 → v2.10.3: 방금 찍은 주문이 위로 오도록 내림차순(LIFO)으로 500장까지 읽는다(현장 수정 요청 #16·재혁 님 자리 고정)
  //   화면 순서는 renderPack() 의 sortPackCards 가 카드별 '첫 주문 피킹 시각(min)' 내림차순으로 고정한다.
  //   v2.10.4: DB 013 이 자동 복귀시킨 묶음(reopened_reason='AUTO_MERGE' · reopened_at)만 맨 위(Tier 0)로 올린다.
  //   fc_shipments 는 select('*') 라 reopened_at · reopened_reason 이 그대로 내려온다.
  const { data: orders, error } = await sb.from('fc_orders').select('*')
    .eq('stage', 'PICKED').eq('paid', 'T').eq('canceled', false)
    .order('picked_at', { ascending: false, nullsFirst: false })
    .order('stage_updated_at', { ascending: false, nullsFirst: false })
    .order('order_id', { ascending: false }).limit(PACK_LIMIT);
  if (error) throw new Error(error.message);
  const list = (orders || []).filter(isPaidOrder);
  state.pack.truncated = (orders || []).length >= PACK_LIMIT; // v2.10.7: 상한 도달 시 잘림 안내
  let pending = [];
  try { pending = await fetchCancelPending(); } catch (e) { pending = state.cancelPending || []; }
  state.cancelPending = pending;
  applyCancelTabBadges(pending);
  const packCancels = pending.filter((c) => cancelTabOf(c) === 'pack');
  const ids = list.map((o) => o.order_id);
  const extraIds = packCancels.map((c) => c.order_id).filter((id) => !ids.includes(id));
  const allIds = ids.concat(extraIds);
  const items = allIds.length ? await fetchIn('fc_order_items', '*', 'order_id', allIds, { chunk: 40, limit: 2000 }) : [];
  let links = [];
  if (ids.length) {
    links = await fetchIn('fc_shipment_orders', '*', 'order_id', ids, { filter: (q) => q.is('removed_at', null), limit: 1000 });
  }
  const shipIds = Array.from(new Set(links.map((l) => l.shipment_id)));
  let ships = [];
  if (shipIds.length) {
    ships = await fetchIn('fc_shipments', '*', 'shipment_id', shipIds, { filter: (q) => q.neq('status', 'VOIDED'), limit: 500 });
  }
  const { count } = await sb.from('fc_orders').select('order_id', { count: 'exact', head: true })
    .in('stage', ['PACKED', 'READY_NO_TRACKING']).eq('paid', 'T').eq('canceled', false);
  state.pack.orders = list;
  state.pack.items = items;
  state.pack.links = links;
  state.pack.cancels = packCancels;
  state.pack.shipments = new Map(ships.map((s) => [s.shipment_id, s]));
  state.pack.movedCount = count || 0;
  // 없어진 주문은 선택에서 제거
  const idSet = new Set(ids);
  state.pack.selected = new Set(Array.from(state.pack.selected).filter((id) => idSet.has(id)));
  // v2.10.4: 발송 대기 자동 복귀 토스트 — 딱 1회
  //   · 카드 키 = shipment_id + ':' + reopened_at (같은 복귀는 한 번만 알림 · 재포장 뒤 다시 복귀하면 새 시각이라 다시 알림)
  //   · 첫 로드 때 이미 남아 있던 복귀 카드는 baseline 으로 Set 에 넣기만 하고 토스트는 띄우지 않는다(카드 배지만).
  //   · fc_auto_pair_scan 이 reopened > 0 으로 잡은 건은 같은 Set 에 미리 넣어 중복 토스트를 막는다.
  const reopenedKeys = ships.filter((s) => isAutoReopenedShip(s)).map((s) => s.shipment_id + ':' + s.reopened_at);
  const seenReopened = state.pack.reopenedSeen || (state.pack.reopenedSeen = new Set());
  let reopenToast = 0;
  if (!state.pack.reopenedBaseline) {
    state.pack.reopenedBaseline = true;
    reopenedKeys.forEach((k) => seenReopened.add(k));
    if (scanReopened > 0) reopenToast = scanReopened;
  } else {
    const fresh = reopenedKeys.filter((k) => !seenReopened.has(k));
    reopenedKeys.forEach((k) => seenReopened.add(k));
    reopenToast = Math.max(fresh.length, scanReopened);
  }
  renderPack();
  refreshPackWaitBadge().catch(() => {}); // v2.11.1: 상품 포장 탭 대기 건수 배지 갱신
  if (reopenToast > 0) {
    toast('발송 대기 ' + reopenToast + '건이 추가 주문과 합쳐져 맨 위로 복귀했어요 (송장 유지 · 기존 검수 유지 · 추가분만 스캔)', 'ok', 5200);
  }
}

function packGroupData() {
  const o = state.pack;
  const linkByOrder = new Map();
  o.links.forEach((l) => { if (o.shipments.has(l.shipment_id)) linkByOrder.set(l.order_id, l); });
  const groups = new Map(); // shipment_id -> {ship, links:[link], orders:[order]}
  const singles = [];
  o.orders.forEach((ord) => {
    const l = linkByOrder.get(ord.order_id);
    if (l) {
      const g = groups.get(l.shipment_id) || { ship: o.shipments.get(l.shipment_id), links: [], orders: [] };
      g.links.push(l); g.orders.push(ord);
      groups.set(l.shipment_id, g);
    } else {
      singles.push(ord);
    }
  });
  // 한 주문만 들어있는 그룹도 묶음 카드(1장)로 표시(송장만 있는 단건 패키지)
  return { groups: Array.from(groups.values()), singles, linkByOrder };
}

function renderPack() {
  const o = state.pack;
  renderCancelBanner($('#packCancelBanner'), o.cancels || []);
  const { groups, singles } = packGroupData();
  const groupedOrderCount = groups.reduce((a, g) => a + g.orders.length, 0);
  $('#kpiPackAll').textContent = String(o.orders.length);
  $('#kpiPackSingle').textContent = String(singles.length);
  $('#kpiPackGrouped').textContent = String(groups.length);
  $('#kpiPackMoved').textContent = String(o.movedCount);
  const chips = $('#packChips');
  if (chips) chips.innerHTML = PACK_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (o.filter === k ? ' on' : '') + '" type="button" data-pack-filter="' + k + '">' + esc(label) + '</button>').join('');

  const q = (o.search || '').trim().toLowerCase();
  const shipMatch = (ship, ordList) => {
    if (!q) return true;
    if (ordList.some((x) => seqSearchMatch(x, q))) return true; // v2.10.5: 번호 검색(#1 · 1 추가)
    const hay = [ship && ship.tracking_no, ship && ship.recipient_name, ...ordList.map((x) => [x.order_id, x.receiver_name, x.receiver_phone, x.receiver_address, formatSeqBadge(x)].join(' '))].join(' ').toLowerCase();
    return hay.includes(q);
  };
  let cards = [];
  groups.forEach((g) => {
    const someVerified = g.links.some((l) => l.verified_at);
    const allVerified = g.ship && g.ship.status === 'PACKED';
    if (o.filter === 'single') return;
    if (o.filter === 'grouped' && g.orders.length < 2) return;
    if (o.filter === 'verified' && !someVerified) return;
    if (!shipMatch(g.ship, g.orders)) return;
    cards.push({ kind: 'group', ship: g.ship, links: g.links, orders: g.orders, someVerified, allVerified });
  });
  singles.forEach((ord) => {
    if (o.filter === 'grouped' || o.filter === 'verified') return;
    if (!shipMatch(null, [ord])) return;
    cards.push({ kind: 'single', orders: [ord], links: [] });
  });
  // v2.10.3: 첫 주문 피킹 순 고정 — 추가 주문이 합쳐져도 맨 위로 올라가지 않고 원래 자리 유지 (기준 = 카드 안 주문들의 picked_at 최소값) — assets/lib/packsort.js
  cards = sortPackCards(cards);

  const wrap = $('#packList');
  if (!cards.length) {
    wrap.innerHTML = '<div class="panel panel-pad dim">상품 포장할 주문서가 없습니다. 1차 피킹을 마치면 여기로 옵니다.</div>';
  } else {
    wrap.innerHTML = cards.map(packCardHtml).join('');
  }
  $('#packCount').textContent = '주문서 ' + o.orders.length + '장 · 묶음 ' + groups.length + '개' +
    (o.truncated ? ' · 상한 ' + PACK_LIMIT + '장 도달 — 최신 ' + PACK_LIMIT + '장만 표시(이후 잘림)' : '');
  updatePackBulkBar();
}

function packOrderRowHtml(ord, links, ship, hideNoTrack) {
  const o = state.pack;
  const link = links.find((l) => l.order_id === ord.order_id);
  const verified = !!(link && link.verified_at);
  const sel = o.selected.has(ord.order_id);
  const items = o.items.filter((it) => it.order_id === ord.order_id && it.item_status !== 'CANCELED' && Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0)) > 0);
  const itemChips = items.map((it) => '<span class="ready-item">' + thumbHtml(it.sku, 'sm') +
    '<span>' + esc(itemName(it.sku) || it.product_name || it.sku) + ' <b class="mono">× ' + Math.max(0, it.ordered_qty - it.canceled_qty - it.shipped_qty) + '</b></span></span>').join('');
  return '<div class="ready-order' + (verified ? ' verified' : '') + (sel ? ' sel' : '') + '" data-pack-order="' + esc(ord.order_id) + '">' +
    '<input type="checkbox" data-pack-check="' + esc(ord.order_id) + '"' + (sel ? ' checked' : '') + ' aria-label="' + esc(ord.order_id) + ' 선택" />' +
    '<div class="ready-order-main">' +
      '<div class="ready-order-head">' +
        '<span class="oid">' + esc(ord.order_id) + '</span>' +
        seqBadgeHtml(ord) +
        carrierBadge(ord.carrier_kind, ord.carrier_name) +
        '<span class="dim small">' + esc(kstDateTime(ord.ordered_at)) + '</span>' +
        (ord.cancel_kind && !ord.cancel_ack_at ? '<span class="badge err">' + esc(cancelKindBadge(ord.cancel_kind)) + '</span>' : '') +
        (verified ? '<span class="badge ok">2차 검수 완료</span>' : '') +
      '</div>' +
      buildPackRecipientHtml(ord) +
      '<div class="ready-items">' + itemChips + '</div>' +
      '<div class="ready-actions">' +
        (ord.cancel_kind && !ord.cancel_ack_at ? '<button class="btn small danger" type="button" data-cancel-ack="' + esc(ord.order_id) + '" data-cancel-kind="' + esc(ord.cancel_kind) + '" data-cancel-sig="' + esc(ord.cancel_sig || '') + '" data-cancel-from="' + esc(ord.cancel_from_stage || '') + '">취소 확인</button>' : '') +
        '<button class="btn small ghost" type="button" data-print-order="' + esc(ord.order_id) + '">주문서 재인쇄</button>' +
        (hideNoTrack ? '' : '<button class="btn small" type="button" data-pack-no-tracking="' + esc(ord.order_id) + '" title="이 주문서(묶음이면 묶음 전체)를 무송장 포장 완료하고 [발송 대기]로 보냅니다">무송장 포장 완료</button>') +
        (ship && ship.shipment_id ? '<button class="btn small ghost" type="button" data-pack-remove-order="' + esc(ord.order_id) + '" data-pack-remove-ship="' + esc(ship.shipment_id) + '" title="이 주문서만 묶음에서 빼서 단건으로 돌립니다. 남은 묶음은 재검수됩니다">이 주문 빼기</button>' : '') +
      '</div>' +
    '</div>' +
  '</div>';
}

function packCardHtml(c) {
  if (c.kind === 'single') {
    const ord = c.orders[0];
    return '<div class="ready-group ungrouped" data-pack-card="single:' + esc(ord.order_id) + '">' +
      '<div class="ready-group-head"><span class="badge gray">단건</span><span class="track-pill none">송장 미입력</span>' +
        '<div style="margin-left:auto;display:flex;gap:5px;flex-wrap:wrap">' +
          '<button class="btn small" type="button" data-order-track="' + esc(ord.order_id) + '">송장 입력</button>' +
          '<button class="btn small" type="button" data-pack-no-tracking="' + esc(ord.order_id) + '" title="이 주문서를 무송장 포장 완료하고 [발송 대기]로 보냅니다">무송장 포장 완료</button>' +
        '</div></div>' +
      packOrderRowHtml(ord, [], null, true) +
    '</div>';
  }
  const ship = c.ship || {};
  const cls = 'grp-c' + (Number(ship.shipment_id || 0) % 8);
  // v2.10.4 → v2.11.4: 발송 대기에서 자동 복귀한 묶음 — 눈에 띄는 테두리 + 상단 배지(송장 유지 · 기존 검수 유지 · 추가분만 스캔)
  const reopened = isAutoReopenedCard(c);
  const reopenedBanner = reopened
    ? '<div class="auto-reopened-banner" data-auto-reopened-banner="1">🔄 발송 대기에서 복귀 · 추가 주문 합쳐짐 (송장 유지 · 기존 검수 유지 · 추가분만 스캔)</div>'
    : '';
  const verifiedCount = c.links.filter((l) => l.verified_at).length;
  const total = c.orders.length;
  const st = ship.status === 'PACKED' ? '<span class="badge ok">검수 완료</span>' : (verifiedCount ? '<span class="badge blue">검수 ' + verifiedCount + '/' + total + '</span>' : '<span class="badge warn">검수 전</span>');
  const pairBadge = ship.pair_mode === 'AUTO'
    ? '<span class="badge auto" title="정규화된 수령인 이름만으로 자동 짝짓기 — 연락처·주소가 달라도 묶일 수 있으니 확인 후 필요하면 [짝짓기 해제]">수령인 이름 자동 짝짓기</span>'
    : '<span class="badge manual" title="체크박스로 직접 선택해 짝지은 묶음입니다">수동 짝짓기</span>';
  return '<div class="ready-group ' + cls + (reopened ? ' auto-reopened' : '') + '" data-pack-card="ship:' + esc(ship.shipment_id) + '" data-pair-mode="' + esc(ship.pair_mode || 'MANUAL') + '"' + (reopened ? ' data-auto-reopened="1"' : '') + '>' +
    reopenedBanner +
    '<div class="ready-group-head">' +
      '<span class="grp-chip">묶음 #' + esc(ship.shipment_id) + ' · ' + total + '장</span>' +
      groupSeqBadgeHtml(c.orders) +
      pairBadge +
      '<span class="track-pill' + (ship.tracking_no ? '' : ' none') + '">' + (ship.tracking_no ? esc(ship.tracking_no) : '송장 미입력') + '</span>' +
      st +
      '<div style="margin-left:auto;display:flex;gap:5px;flex-wrap:wrap">' +
        '<button class="btn small primary" type="button" data-group-track="' + esc(ship.shipment_id) + '">' + (ship.tracking_no ? '송장 수정' : '송장 입력') + '</button>' +
        (ship.tracking_no ? '<button class="btn small ghost" type="button" data-group-clear="' + esc(ship.shipment_id) + '" title="송장번호를 지우고 미입력으로 되돌립니다(검수 초기화 · 짝짓기 유지)">송장 삭제</button>' : '') +
        '<button class="btn small" type="button" data-pack-no-tracking-group="' + esc(ship.shipment_id) + '" title="이 묶음의 주문서 전체를 무송장 포장 완료하고 [발송 대기]로 보냅니다">무송장 포장 완료</button>' +
        '<button class="btn small" type="button" data-unpair="' + esc(ship.shipment_id) + '">짝짓기 해제</button>' +
      '</div>' +
    '</div>' +
    c.orders.map((ord) => packOrderRowHtml(ord, c.links, ship)).join('') +
  '</div>';
}

function updatePackBulkBar() {
  const sel = Array.from(state.pack.selected);
  $('#packSelInfo').textContent = '선택 ' + sel.length + '장';
  $('#btnPairSelected').disabled = sel.length < 2;
  const { linkByOrder } = packGroupData();
  const canUnpair = sel.some((id) => linkByOrder.has(id));
  $('#btnUnpairSelected').disabled = !canUnpair;
  const all = state.pack.orders.length;
  const cb = $('#packSelectAll');
  if (cb) { cb.checked = all > 0 && sel.length === all; cb.indeterminate = sel.length > 0 && sel.length < all; }
}

async function actPairSelected() {
  const ids = Array.from(state.pack.selected);
  if (ids.length < 2) return;
  try {
    const res = await rpc('fc_pair_orders', { p_order_ids: ids });
    playOk();
    toast('주문서 ' + ids.length + '장을 묶음 #' + res.shipment_id + ' 로 짝지었습니다', 'ok');
    state.pack.selected.clear();
    await loadPack();
  } catch (err) { playErr(); toast(err.message || '짝짓기 실패', 'err', 4200); }
}

async function actUnpair(shipmentId) {
  if (!confirm('묶음 #' + shipmentId + ' 의 짝짓기를 해제할까요?\n해제하면 입력된 송장·2차 검수는 초기화됩니다.')) return;
  try {
    await rpc('fc_unpair_shipment', { p_shipment_id: Number(shipmentId) });
    toast('묶음 #' + shipmentId + ' 짝짓기를 해제했습니다', 'ok');
    await loadPack();
  } catch (err) { playErr(); toast(err.message || '해제 실패', 'err', 4000); }
}

function openTrackingModal(shipmentId, info) {
  const ship = info || state.pack.shipments.get(Number(shipmentId)) || state.ready.shipments.get(Number(shipmentId)) || state.done.shipments.get(Number(shipmentId)) || {};
  const current = ship.tracking_no || '';
  formModal({
    title: current ? '송장번호 수정' : '송장번호 입력',
    sub: (ship.shipment_id ? '묶음 #' + ship.shipment_id : '') + (ship.recipient_name ? ' · ' + ship.recipient_name : '') + (current ? ' · 현재 ' + current : ''),
    narrow: true,
    fields: [{
      name: 'tracking_no', label: '송장번호 (숫자 8~14자리)', value: current, mono: true, span2: true, scan: true,
      placeholder: '예: 458412345678',
      hint: '송장번호를 바꾸면 이미 시작된 2차 검수는 초기화됩니다(재검수 필요). 이미 발송 완료된 송장은 쓸 수 없습니다.'
    }],
    submitText: current ? '송장번호 수정' : '송장번호 입력',
    onSubmit: async (v) => {
      const tracking = String(v.tracking_no || '').replace(/[^0-9]/g, '');
      if (!/^[0-9]{8,14}$/.test(tracking)) throw new Error('송장번호는 숫자 8~14자리여야 합니다.');
      let res;
      try {
        res = await rpc('fc_set_tracking', { p_shipment_id: Number(shipmentId), p_tracking_no: tracking });
      } catch (err) {
        if (err.code === 'tracking_in_mutable_shipment') {
          // 이미 다른 미발송 묶음에 등록된 송장 → 확인 후 그 묶음에 합친다
          const orderIds = activeOrderIdsForShipment(shipmentId);
          openMergeConfirmModal({ sourceShipmentId: Number(shipmentId), orderIds, tracking, target: err.data || {} });
          return;
        }
        if (err.code === 'tracking_already_dispatched') {
          throw new Error('이미 발송 완료된 송장입니다. 새 송장번호를 발급해 주세요');
        }
        throw err;
      }
      if (res.no_change) { toast('같은 송장번호입니다 — 변경 없음', '', 1800); return; }
      toast((current ? '송장번호를 수정했습니다 · ' : '송장번호를 입력했습니다 · ') + tracking + (res.reset_verification ? ' (검수 초기화 — 다시 검수하세요)' : ''), 'ok', 3200);
      if (state.pack.verify && state.pack.verify.tracking !== tracking) { state.pack.verify = null; renderVerifyPanel(); }
      await reloadActiveTab();
    }
  });
}

async function openOrderTracking(orderId) {
  try {
    const res = await rpc('fc_ensure_order_shipment', { p_order_id: orderId });
    if (state.view === 'pack') await loadPack(); else if (state.view === 'ready') await loadReady(); else await reloadActiveTab();
    openTrackingModal(res.shipment_id);
  } catch (err) { playErr(); toast(err.message || '송장 입력을 열 수 없습니다', 'err', 3800); }
}

/* 상품 포장에서 주문이 들어 있는 활성 묶음 찾기 — 없으면 null(단건) */
function packShipmentForOrder(orderId) {
  const link = (state.pack.links || []).find((l) => l.order_id === orderId && state.pack.shipments.has(l.shipment_id));
  return link ? state.pack.shipments.get(link.shipment_id) : null;
}

/* v2.9 [무송장 포장 완료]: 상품 포장 → 발송 대기(READY_NO_TRACKING). 묶음 그대로 유지, 아직 출고 아님 */
async function actPackNoTrackingGroup(shipmentId, shipOpt) {
  const sid = Number(shipmentId);
  const ship = shipOpt || state.pack.shipments.get(sid) || {};
  const members = (state.pack.orders || []).filter((o) => {
    const l = (state.pack.links || []).find((x) => x.order_id === o.order_id);
    return l && Number(l.shipment_id) === sid;
  });
  const count = members.length || 1;
  const msg = '묶음 #' + sid + ' (주문서 ' + count + '장)을 무송장 포장 완료할까요?\n' +
    '→ [발송 대기] 탭으로 이동합니다. 그곳에서 실제 출고 방식(방문 수령 / 퀵배송 / 픽스콘 자체배송 / 기타)을 고르고 [출고 완료]를 누르세요.' +
    (ship.tracking_no ? '\n입력돼 있던 송장번호 ' + ship.tracking_no + ' 는 기록(note)만 남기고 지웁니다.' : '');
  if (!confirm(msg)) return;
  try {
    const res = await rpc('fc_shipment_ready_no_tracking', { p_shipment_id: sid });
    playOk();
    flash('ok', '무송장 포장 완료', '묶음 #' + esc(sid) + ' · ' + esc(res.count || count) + '장 → 발송 대기');
    toast('무송장 포장 완료 — [발송 대기] 탭에서 출고 방식을 고르고 [출고 완료]를 누르세요', 'ok', 3600);
    await loadPack();
  } catch (err) { playErr(); toast(err.message || '무송장 포장 완료 실패', 'err', 4200); }
}

async function actPackNoTracking(orderId) {
  // 묶음에 들어 있는 주문서를 누르면 묶음 전체를 한 번에 무송장 포장 완료한다
  const ship = packShipmentForOrder(orderId);
  if (ship) { await actPackNoTrackingGroup(ship.shipment_id, ship); return; }
  if (!confirm('주문서 ' + orderId + ' 를 무송장 포장 완료할까요?\n→ [발송 대기] 탭으로 이동합니다. 그곳에서 실제 출고 방식을 고르고 [출고 완료]를 누르세요.')) return;
  try {
    const res = await rpc('fc_order_ready_no_tracking', { p_order_id: orderId });
    if (res && res.mode === 'GROUP') { toast('무송장 포장 완료 — 묶음 전체 ' + (res.count || '') + '장 → 발송 대기', 'ok', 3200); await loadPack(); return; }
    playOk(); flash('ok', '무송장 포장 완료', esc(orderId) + ' → 발송 대기');
    toast('무송장 포장 완료 — [발송 대기] 탭에서 출고 방식을 고르고 [출고 완료]를 누르세요', 'ok', 3200);
    await loadPack();
  } catch (err) { playErr(); toast(err.message || '무송장 포장 완료 실패', 'err', 4200); }
}

/* ---------- 2차 검수 (상품 포장: 송장 → 주문서 바코드) ---------- */
async function startVerify(trackingRaw, opts) {
  const tracking = String(trackingRaw || '').replace(/[^0-9]/g, '');
  if (!/^[0-9]{8,14}$/.test(tracking)) { playErr(); toast('송장번호는 숫자 8~14자리여야 합니다', 'err'); return; }
  try {
    const res = await rpc('fc_lookup_tracking', { p_tracking_no: tracking });
    state.pack.verify = { tracking, data: res };
    renderVerifyPanel();
    // v2.11.3: 송장 스캔 건수 음성 — renderVerifyPanel() 과 같은 기준(total · all_verified · verified)으로 읽는다.
    // v2.11.4(DB 017): 기존 검수가 유지된 추가 주문 묶음(예: 10/11 완료)은 남은 추가분만 "추가 한 건" 등으로 알려 준다.
    // 주문서 바코드로 패널을 연 경우(opts.countVoice === false)에는 건수 음성을 내지 않는다("송장 찍을 때만").
    const total = Math.max(0, Number(res.total != null ? res.total : (Array.isArray(res.orders) ? res.orders.length : 0)) || 0);
    const verified = Math.max(0, Number(res.verified != null ? res.verified : (Array.isArray(res.orders) ? res.orders.filter((o) => o.verified_at).length : 0)) || 0);
    const countOn = !(opts && opts.countVoice === false);
    if (res.all_verified) {
      if (countOn) playCountVoice(total, true, verified); // "이미 완료"
      toast('이 송장은 이미 2차 검수 완료된 묶음입니다', 'ok', 2600);
    } else {
      const counted = countOn ? playCountVoice(total, false, verified) : false; // "한 건"~"스무 건" · 기존 검수 있으면 "추가 N건"(21건 이상은 TTS)
      if (!counted) playOk(); // 건수 음성이 나갔으면 정상 스캔음은 생략(겹침 방지)
      flash('ok', '송장 확인', '<span class="mono">' + esc(tracking) + '</span> · 주문서 ' + res.total + '장 중 ' + (res.total - res.verified) + '장 남음');
    }
    const input = $('#verifyScanInput'); if (input) input.focus();
  } catch (err) {
    playErr(); flash('err', '송장 조회 실패', esc(err.message || ''));
    toast(err.message || '이 송장번호로 등록된 묶음이 없습니다', 'err', 3600);
    state.pack.verify = null; renderVerifyPanel();
  }
}

function renderVerifyPanel() {
  const panel = $('#verifyPanel');
  const v = state.pack.verify;
  if (!v) {
    panel.hidden = true; panel.innerHTML = ''; panel.className = 'verify-panel';
    const h = $('#verifyScanHint');
    if (h) h.textContent = '상품 포장 주문서를 체크박스로 골라 [짝짓기]·[송장 입력]을 한 뒤, 상단에 송장번호를 찍고 이어서 각 주문서의 주문서 바코드를 차례대로 찍으면 2차 검수 완료 → [발송 대기]로 이동합니다. 송장 없이 나가면 [무송장 포장 완료]를 누르세요.';
    return;
  }
  const d = v.data || {};
  const orders = d.orders || [];
  const total = Math.max(0, Number(d.total != null ? d.total : orders.length) || 0);
  const verified = Math.max(0, Number(d.verified != null ? d.verified : orders.filter((o) => o.verified_at).length) || 0);
  const all = !!d.all_verified || (total > 0 && verified >= total);
  const remain = Math.max(0, total - verified);
  const pct = total > 0 ? Math.min(100, Math.round((verified / total) * 100)) : 0;
  const lastAt = orders.map((o) => o.verified_at).filter(Boolean).sort().pop() || '';
  const err = v.lastError || null;
  const trackNo = d.shipment ? d.shipment.tracking_no : v.tracking;
  const shipId = d.shipment ? d.shipment.shipment_id : '';

  panel.hidden = false;
  panel.className = 'verify-panel ' + (all ? 'is-complete' : 'is-progress');

  /* v2.9.7: 상태별로 확 튀는 상단 요약 — 완료는 초록 테마 + 큰 ✅ 검수 완료!, 진행 중은 큰 카운터 + 굵은 진행 바 */
  let summary;
  if (all) {
    summary =
      '<div class="vp-big vp-big-ok">✅ 검수 완료! <span class="vp-count">(' + esc(verified) + '/' + esc(total) + ')</span></div>' +
      '<div class="vp-move">[발송 대기] 탭으로 이동됨</div>' +
      (lastAt ? '<div class="vp-stamp">검수 완료 시각 · ' + esc(kstDateTime(lastAt)) + '</div>' : '');
  } else {
    summary =
      '<div class="vp-big vp-big-wait">' + esc(verified) + ' / ' + esc(total) + ' 완료 · 남은 ' + esc(remain) + '장</div>' +
      '<div class="vp-progress" role="progressbar" aria-valuemin="0" aria-valuemax="' + esc(total) + '" aria-valuenow="' + esc(verified) + '"><div class="vp-progress-fill" style="width:' + pct + '%"></div></div>' +
      '<div class="vp-next">' + (verified === 0
        ? '아직 확인된 주문서가 없습니다 — 첫 주문서 바코드를 찍으세요'
        : '남은 ' + esc(remain) + '장 — 아래 노란 테두리 주문서를 찍으세요') + '</div>';
  }

  const cards = orders.map((o) => {
    const done = !!o.verified_at;
    return '<div class="vp-order ' + (done ? 'verified' : 'pending') + '">' +
      '<div class="vp-card-top">' +
        '<div class="vp-oid">' + esc(o.order_id) + '</div>' +
        '<div class="vp-badge ' + (done ? 'ok' : 'wait') + '">' + (done ? '✅ 확인됨' : '대기 · 이 주문서를 찍으세요') + '</div>' +
      '</div>' +
      '<div class="vp-recv"><b>' + esc(o.receiver_name || '') + '</b>' +
        (o.receiver_phone ? ' · ' + esc(o.receiver_phone) : '') +
        (o.total_qty ? ' · ' + Math.max(0, o.total_qty) + '개' : '') + '</div>' +
      (o.receiver_address ? '<div class="vp-addr" title="' + esc(o.receiver_address) + '">' + esc(o.receiver_address) + '</div>' : '') +
      '<div class="vp-status">' + (done
        ? '검수 완료 ' + esc(kstDateTime(o.verified_at))
        : '주문서 바코드를 스캔하면 확인됩니다') + '</div>' +
    '</div>';
  }).join('');
  const colsCls = orders.length <= 1 ? ' cols-1' : (orders.length === 2 ? ' cols-2' : ' cols-many');

  panel.innerHTML =
    '<div class="vp-head">' +
      '<div class="vp-id">' +
        '<div class="vp-title">2차 최종 검수' + (all ? ' · 완료' : ' 진행 중') + '</div>' +
        '<div class="vp-track"><span class="vp-track-k">송장</span><span class="vp-track-v">' + esc(trackNo) + '</span></div>' +
        '<div class="vp-sub">묶음 #' + esc(shipId) + ' · 주문서 ' + esc(verified) + ' / ' + esc(total) + ' 검수</div>' +
      '</div>' +
      '<div class="vp-summary">' + summary + '</div>' +
      '<button class="vp-close" type="button" id="verifyCloseBtn" title="검수 패널 닫기">닫기 ✕</button>' +
    '</div>' +
    (err ? '<div class="vp-error">❌ 오스캔 — ' + esc(err.text) + '</div>' : '') +
    '<div class="vp-orders' + colsCls + '">' + cards + '</div>';
  const b = $('#verifyCloseBtn', panel);
  if (b) b.addEventListener('click', closeVerify);
  const hint = $('#verifyScanHint');
  if (hint) hint.textContent = all
    ? '검수 완료 — [발송 대기] 탭에서 카페24로 전송하거나 무송장 출고하세요. 다음 송장을 찍으면 새 검수가 시작되고, [닫기]를 누르면 이 패널이 닫힙니다.'
    : '주문서 바코드(주문번호, 예: 20261222-0000054)를 스캔하세요.';
}

function closeVerify() { state.pack.verify = null; renderVerifyPanel(); const i = $('#verifyScanInput'); if (i) i.focus(); }

async function handleVerifyScanInput(rawOverride) {
  const input = $('#verifyScanInput');
  const raw = rawOverride != null ? String(rawOverride).trim() : (input ? input.value.trim() : '');
  if (!raw) return;
  if (input) input.value = '';
  const v = state.pack.verify;
  const oid = orderIdFromCode(raw);
  if (oid && v) {
    try {
      const res = await rpc('fc_verify_order_in_shipment', { p_tracking_no: v.tracking, p_order_id: oid });
      if (res.already) {
        toast('이미 검수 완료된 주문서입니다: ' + oid, '', 2000); playOk();
      } else {
        // v2.10.8: 2차 최종 검수 완료(1/1 · N/N 완성) 순간에는 [검수 완료] 소리, 개별 통과는 정상 스캔 소리
        if (res.all_verified) playDone(); else playOk();
        flash('ok', res.all_verified ? '2차 검수 완료' : '검수 통과', esc(oid) + (res.all_verified ? ' · 묶음 전체 검수 완료' : ' · ' + res.verified_count + '/' + res.total_count));
      }
      const fresh = await rpc('fc_lookup_tracking', { p_tracking_no: v.tracking });
      state.pack.verify = { tracking: v.tracking, data: fresh };
      renderVerifyPanel();
      await loadPack();
      if (res.all_verified) {
        toast('2차 검수 완료(PACKED) — [발송 대기] 탭으로 이동했습니다. 다음 송장을 찍거나 [닫기]를 누를 때까지 결과가 표시됩니다', 'ok', 3600);
        // v2.9.7: 기존 1.2초 자동 닫힘 제거 — 직원이 잘 찍혔는지 눈으로 확인할 수 있도록
        // 완료 패널은 다음 송장을 찍거나 [닫기]를 누를 때까지 유지한다.
      }
    } catch (err) {
      if (state.pack.verify) {
        state.pack.verify.lastError = { text: err.message || '검수할 수 없습니다', at: Date.now() };
        renderVerifyPanel();
      }
      playErr(); flash('err', '검수 거절', esc(err.message || ''));
      toast(err.message || '검수할 수 없습니다', 'err', 3600);
    }
    return;
  }
  if (oid && !v) {
    toast('먼저 송장번호를 스캔하세요. 그 다음 주문서 바코드를 찍습니다.', 'err', 3200);
    playErr(); return;
  }
  // 숫자 = 송장번호
  await startVerify(raw);
}

/* =====================================================================
   3. 발송 대기 — 상품 포장 완료(송장 건 PACKED · 무송장 건 READY_NO_TRACKING) 최종 출고 대기실
      · 무송장 건: 출고 방식 선택(방문 수령 / 퀵배송 / 픽스콘 자체배송 / 기타) → [출고 완료] → 완료·발송내역
      · 송장 건: [카페24 송장번호 일괄 전송] → 2단계 확인 모달 [확인 후 실제 카페24 전송] → 실제 API 호출
   ===================================================================== */
const READY_FILTERS = [['all', '전체'], ['tracked', '송장 대기'], ['no_tracking', '무송장 대기'], ['failed', '전송 실패']];

/* 카페24 일괄 전송 대상: 검수 완료(PACKED) · 송장 있음 · 발송처리 전(NONE/FAILED) */
function readyIsEligible(ship) {
  return !!ship && ship.status === 'PACKED' && !!ship.tracking_no
    && ['NONE', 'FAILED'].includes(String(ship.dispatch_status || 'NONE'));
}

const READY_LIMIT = 300;
async function loadReady() {
  const { data: orders, error } = await sb.from('fc_orders').select('*')
    .in('stage', ['PACKED', 'READY_NO_TRACKING']).eq('paid', 'T').eq('canceled', false)
    .order('ordered_at', { ascending: false }).limit(READY_LIMIT);
  if (error) throw new Error(error.message);
  const list = (orders || []).filter(isPaidOrder);
  state.ready.truncated = (orders || []).length >= READY_LIMIT; // v2.10.7: 상한 도달 시 잘림 안내
  let pending = [];
  try { pending = await fetchCancelPending(); } catch (e) { pending = state.cancelPending || []; }
  state.cancelPending = pending;
  applyCancelTabBadges(pending);
  const readyCancels = pending.filter((c) => cancelTabOf(c) === 'ready');
  const ids = list.map((o) => o.order_id);
  const extraIds = readyCancels.map((c) => c.order_id).filter((id) => !ids.includes(id));
  const allIds = ids.concat(extraIds);
  const items = allIds.length ? await fetchIn('fc_order_items', '*', 'order_id', allIds, { chunk: 40, limit: 2000 }) : [];
  let links = [];
  if (ids.length) links = await fetchIn('fc_shipment_orders', '*', 'order_id', ids, { filter: (q) => q.is('removed_at', null), limit: 1000 });
  const shipIds = Array.from(new Set(links.map((l) => l.shipment_id)));
  let ships = [];
  if (shipIds.length) ships = await fetchIn('fc_shipments', '*', 'shipment_id', shipIds, { filter: (q) => q.neq('status', 'VOIDED'), limit: 500 });
  state.ready.orders = list;
  state.ready.items = items;
  state.ready.links = links;
  state.ready.cancels = readyCancels;
  state.ready.shipments = new Map(ships.map((s) => [s.shipment_id, s]));
  // 선택 정리 — 송장 전송 가능한 묶음만 선택 상태로 남긴다
  const eligible = new Set(ships.filter(readyIsEligible).map((s) => Number(s.shipment_id)));
  state.ready.selected = new Set(Array.from(state.ready.selected).map(Number).filter((id) => eligible.has(id)));
  // 출고 방식 선택값 유지(없으면 renderReady 에서 주문서 carrier_kind 참고 기본값으로 채운다)
  const nextHandoff = {};
  ships.forEach((s) => {
    if (s.status !== 'READY_NO_TRACKING') return;
    const sid = Number(s.shipment_id);
    if (state.ready.handoff && state.ready.handoff[sid]) nextHandoff[sid] = state.ready.handoff[sid];
  });
  state.ready.handoff = nextHandoff;
  state.ready.cycle = await fetchActiveCycle(); // v2.10.5: 현재 출고 회차(칩 · 회차 마감 버튼)
  renderReady();
}

/* v2.10.5: 현재 활성 출고 회차(fc_order_cycles.closed_at is null) — 비어 있으면 null */
async function fetchActiveCycle() {
  try {
    const { data, error } = await sb.from('fc_order_cycles')
      .select('cycle_id,started_at,next_seq,closed_at')
      .is('closed_at', null).order('cycle_id', { ascending: false }).limit(1);
    if (error) throw error;
    return (data && data[0]) || null;
  } catch (e) { return null; }
}

/* v2.10.5: [출시 대기]·[완료·발송내역] 상단 칩 '현재 회차 #N' + 다음 번호 */
function renderCycleBar(tab) {
  const c = (state[tab] && state[tab].cycle) || null;
  const chip = $('#' + tab + 'CycleChip');
  const next = $('#' + tab + 'CycleNext');
  const btn = $('#' + (tab === 'ready' ? 'btnReadyCycleClose' : 'btnDoneCycleClose'));
  if (chip) chip.textContent = c ? ('현재 회차 #' + c.cycle_id) : '현재 회차 -';
  if (next) next.textContent = c ? ('다음 번호 #' + (c.next_seq || 1)) : '';
  if (btn) {
    btn.disabled = !c;
    btn.title = c ? ('지금 회차 #' + c.cycle_id + ' 를 마감하고 다음 주문부터 1번으로 다시 시작합니다 (기존 주문서 번호는 그대로)') : '활성 회차가 없습니다';
  }
}

/* v2.10.5: [회차 마감 (다음 1번부터)] — 상단 칩 오른쪽 버튼 → 확인 모달 1회 → fc_close_order_cycle RPC */
function openCycleCloseModal() {
  const c = (state.ready && state.ready.cycle) || (state.done && state.done.cycle) || null;
  const body = '<div class="cycle-close-body">' +
    '<p class="cycle-close-lead">지금 회차' + (c ? ' <b>#' + esc(c.cycle_id) + '</b>' : '') + '를 마감하고 <b>새 회차</b>를 시작합니다.</p>' +
    '<p>이미 발급된 주문서 번호는 <b>그대로 남습니다</b>(인쇄된 주문서 보호).<br />다음에 들어오는 주문부터 <b>1번</b>으로 다시 시작합니다.</p>' +
    '<p class="dim small">지금 열려 있는 주문이 남아 있어도 번호는 바뀌지 않습니다. 보통은 발송 마감이 끝나면 자동으로 마감되니, 필요할 때만 눌러 주세요.</p>' +
    '</div>';
  const ctl = showModal({
    title: '회차 마감 — 다음 1번부터',
    sub: c ? ('현재 회차 #' + c.cycle_id + ' · 다음 번호 #' + (c.next_seq || 1)) : '',
    bodyHtml: body, narrow: true,
    footHtml: '<button class="btn primary" type="button" id="cycleCloseConfirmBtn">회차 마감</button>' +
              '<button class="btn ghost" type="button" id="cycleCloseCancelBtn">취소</button>'
  });
  const cancelBtn = $('#cycleCloseCancelBtn', ctl.modal);
  if (cancelBtn) cancelBtn.addEventListener('click', ctl.close);
  const okBtn = $('#cycleCloseConfirmBtn', ctl.modal);
  okBtn.addEventListener('click', async () => {
    okBtn.disabled = true; okBtn.textContent = '마감 중…';
    try {
      const res = await rpc('fc_close_order_cycle', {});
      ctl.close();
      playOk();
      toast('회차 마감 완료! 다음 주문부터 1번으로 시작합니다' + (res && res.new_cycle_id ? ' (새 회차 #' + res.new_cycle_id + ')' : ''), 'ok', 4600);
      if (state.view === 'ready') await loadReady();
      else if (state.view === 'done') await loadDone();
      else await reloadActiveTab();
    } catch (err) {
      playErr();
      okBtn.disabled = false; okBtn.textContent = '회차 마감';
      toast(err.message || '회차를 마감하지 못했습니다', 'err', 4200);
    }
  });
}

function readyGroupData() {
  const o = state.ready;
  const linkByOrder = new Map();
  o.links.forEach((l) => { if (o.shipments.has(l.shipment_id)) linkByOrder.set(l.order_id, l); });
  const groups = new Map();
  o.orders.forEach((ord) => {
    const l = linkByOrder.get(ord.order_id);
    const key = l ? String(l.shipment_id) : 'order:' + ord.order_id;
    const g = groups.get(key) || { ship: l ? o.shipments.get(l.shipment_id) : null, links: [], orders: [] };
    if (l) g.links.push(l);
    g.orders.push(ord);
    groups.set(key, g);
  });
  return { groups: Array.from(groups.values()), linkByOrder };
}

function renderReady() {
  const o = state.ready;
  renderCancelBanner($('#readyCancelBanner'), o.cancels || []);
  const { groups, linkByOrder } = readyGroupData();
  const tracked = groups.filter((g) => g.ship && g.ship.status === 'PACKED');
  const noTrack = groups.filter((g) => g.ship && g.ship.status === 'READY_NO_TRACKING');
  const failed = groups.filter((g) => g.ship && g.ship.status === 'PACKED' && String(g.ship.dispatch_status || '') === 'FAILED');
  $('#kpiReadyAll').textContent = String(groups.length);
  $('#kpiReadyTracked').textContent = String(tracked.length);
  $('#kpiReadyNoTracking').textContent = String(noTrack.length);
  $('#kpiReadyFailed').textContent = String(failed.length);
  const chips = $('#readyChips');
  if (chips) chips.innerHTML = READY_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (o.filter === k ? ' on' : '') + '" type="button" data-ready-filter="' + k + '">' + esc(label) + '</button>').join('');

  const q = (o.search || '').trim().toLowerCase();
  const matchGroup = (g) => {
    if (!q) return true;
    if (g.orders.some((x) => seqSearchMatch(x, q))) return true; // v2.10.5: 번호 검색(#1 · 1 추가)
    const sh = g.ship || {};
    const hay = [sh.shipment_id, sh.tracking_no, ...g.orders.map((x) => [x.order_id, x.receiver_name, x.receiver_phone, x.receiver_address, formatSeqBadge(x)].join(' '))].join(' ').toLowerCase();
    return hay.includes(q);
  };
  let cards = groups.filter((g) => {
    if (!matchGroup(g)) return false;
    const kind = g.ship ? g.ship.status : '';
    if (o.filter === 'tracked') return kind === 'PACKED';
    if (o.filter === 'no_tracking') return kind === 'READY_NO_TRACKING';
    if (o.filter === 'failed') return kind === 'PACKED' && String(g.ship.dispatch_status || '') === 'FAILED';
    return true;
  });
  const tsOf = (g) => Math.max(...g.orders.map((x) => new Date(x.verified_at || x.ordered_at || 0).getTime()));
  // 취소 확인 대기·전송 실패를 위로
  const pendIds = new Set((o.cancels || []).map((c) => c.order_id));
  cards.sort((a, b) => {
    const ap = (a.orders.some((x) => pendIds.has(x.order_id)) || String((a.ship && a.ship.dispatch_status) || '') === 'FAILED') ? 1 : 0;
    const bp = (b.orders.some((x) => pendIds.has(x.order_id)) || String((b.ship && b.ship.dispatch_status) || '') === 'FAILED') ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return tsOf(b) - tsOf(a);
  });

  const wrap = $('#readyList');
  if (!cards.length) {
    wrap.innerHTML = '<div class="panel panel-pad dim">발송 대기 중인 묶음이 없습니다. [상품 포장]에서 2차 검수를 마치거나 [무송장 포장 완료]를 누르면 여기로 옵니다.</div>';
  } else {
    wrap.innerHTML = cards.map(readyCardHtml).join('');
  }
  const orderCount = groups.reduce((a, g) => a + g.orders.length, 0);
  $('#readyCount').textContent = '묶음 ' + groups.length + '개 · 주문 ' + orderCount + '장 · 송장 대기 ' + tracked.length + ' · 무송장 대기 ' + noTrack.length +
    (state.ready.truncated ? ' · 상한 ' + READY_LIMIT + '장 도달 — 최신 ' + READY_LIMIT + '장만 표시(이후 잘림)' : '');
  renderCycleBar('ready');
  updateReadyBulkBar();
}

function readyHandoffValue(sid, ord0) {
  const saved = state.ready.handoff && state.ready.handoff[sid];
  if (saved) return saved;
  return defaultHandoffMethod(ord0 && ord0.carrier_kind ? ord0.carrier_kind : '');
}

function readyOrderRowHtml(ord, links, ship) {
  const o = state.ready;
  const link = links.find((l) => l.order_id === ord.order_id);
  const items = o.items.filter((it) => it.order_id === ord.order_id && it.item_status !== 'CANCELED' && Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0)) > 0);
  const itemChips = items.map((it) => '<span class="ready-item">' + thumbHtml(it.sku, 'sm') +
    '<span>' + esc(itemName(it.sku) || it.product_name || it.sku) + ' <b class="mono">× ' + Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0) - (it.shipped_qty || 0)) + '</b></span></span>').join('');
  return '<div class="ready-order" data-ready-order="' + esc(ord.order_id) + '">' +
    '<div class="ready-order-main">' +
      '<div class="ready-order-head">' +
        '<span class="oid">' + esc(ord.order_id) + '</span>' +
        seqBadgeHtml(ord) +
        carrierBadge(ord.carrier_kind, ord.carrier_name) +
        '<span class="dim small">' + esc(kstDateTime(ord.ordered_at)) + '</span>' +
        (ord.cancel_kind && !ord.cancel_ack_at ? '<span class="badge err">' + esc(cancelKindBadge(ord.cancel_kind)) + '</span>' : '') +
      '</div>' +
      '<div class="dim small">' + esc(ord.receiver_name || '') + ' · ' + esc(ord.receiver_phone || '') + (ord.receiver_address ? ' · ' + esc(ord.receiver_address) : '') + (ord.shipping_memo ? ' · 메모: ' + esc(ord.shipping_memo) : '') + '</div>' +
      '<div class="ready-items">' + itemChips + '</div>' +
      '<div class="ready-actions">' +
        (ord.cancel_kind && !ord.cancel_ack_at ? '<button class="btn small danger" type="button" data-cancel-ack="' + esc(ord.order_id) + '" data-cancel-kind="' + esc(ord.cancel_kind) + '" data-cancel-sig="' + esc(ord.cancel_sig || '') + '" data-cancel-from="' + esc(ord.cancel_from_stage || '') + '">취소 확인</button>' : '') +
        '<button class="btn small ghost" type="button" data-print-order="' + esc(ord.order_id) + '">주문서 재인쇄</button>' +
        (ship && ship.shipment_id ? '<button class="btn small ghost" type="button" data-ready-remove-order="' + esc(ord.order_id) + '" data-ready-remove-ship="' + esc(ship.shipment_id) + '" title="이 주문서만 묶음에서 빼서 [상품 포장] 단건으로 돌립니다. 남은 묶음은 재검수됩니다">이 주문 빼기(분리)</button>' : '') +
      '</div>' +
    '</div>' +
  '</div>';
}

function readyCardHtml(g) {
  const ship = g.ship;
  if (!ship) {
    const ord = g.orders[0];
    return '<div class="ready-group ungrouped" data-ready-card="order:' + esc(ord.order_id) + '">' +
      '<div class="ready-group-head"><span class="badge gray">묶음 정보 없음</span>' +
        '<div style="margin-left:auto"><button class="btn small ghost" type="button" data-print-order="' + esc(ord.order_id) + '">주문서 재인쇄</button></div></div>' +
      readyOrderRowHtml(ord, [], null) +
    '</div>';
  }
  const sid = Number(ship.shipment_id);
  const isNoTrack = ship.status === 'READY_NO_TRACKING';
  const failed = ship.status === 'PACKED' && String(ship.dispatch_status || '') === 'FAILED';
  const eligible = readyIsEligible(ship);
  const sel = state.ready.selected.has(sid);
  const cls = 'grp-c' + (sid % 8);
  const total = g.orders.length;
  const pairBadge = ship.pair_mode === 'AUTO'
    ? '<span class="badge auto" title="정규화된 수령인 이름만으로 자동 짝짓기 — 연락처·주소가 달라도 묶일 수 있으니 확인 후 필요하면 [이 주문 빼기(분리)]">수령인 이름 자동 짝짓기</span>'
    : '<span class="badge manual" title="체크박스로 직접 선택해 짝지은 묶음입니다">수동 짝짓기</span>';
  const stateBadge = isNoTrack
    ? '<span class="badge ok">무송장 포장 완료 · 출고 대기</span>'
    : (failed ? '<span class="badge err">전송 실패 · 재전송 대기</span>' : '<span class="badge purple">검수 완료 · 송장 대기</span>');
  const actions = [];
  if (eligible) actions.push('<label class="ready-pick"><input type="checkbox" data-ready-check="' + esc(sid) + '"' + (sel ? ' checked' : '') + ' aria-label="묶음 #' + esc(sid) + ' 일괄 전송 선택" title="카페24 일괄 전송에 포함할 묶음 선택" /> 선택</label>');
  if (!isNoTrack) actions.push('<button class="btn small primary" type="button" data-ready-track="' + esc(sid) + '">' + (ship.tracking_no ? '송장 수정' : '송장 입력') + '</button>');
  if (!isNoTrack && ship.tracking_no) actions.push('<button class="btn small ghost" type="button" data-ready-clear-track="' + esc(sid) + '" title="송장번호를 지우고 미입력으로 되돌립니다(검수 초기화)">송장 삭제</button>');
  actions.push('<button class="btn small" type="button" data-ready-revert="' + esc(sid) + '" title="검수·포장을 초기화하고 [상품 포장]으로 되돌립니다">상품 포장으로 되돌리기</button>');
  actions.push('<button class="btn small" type="button" data-ready-merge-add="' + esc(sid) + '" title="상품 포장의 주문서를 이 묶음에 추가합니다 (기존 검수 유지 · 추가분만 스캔)">+ 주문 추가 합치기</button>');
  let handoff = '';
  if (isNoTrack) {
    const ord0 = g.orders[0] || {};
    const cur = readyHandoffValue(sid, ord0);
    state.ready.handoff[sid] = cur;
    const def = defaultHandoffMethod(ord0.carrier_kind || '');
    handoff = '<div class="handoff-row">' +
      '<span class="handoff-label">실제 출고 방식</span>' +
      '<select class="select handoff-select" data-handoff-select="' + esc(sid) + '" aria-label="묶음 #' + esc(sid) + ' 실제 출고 방식">' +
        HANDOFF_METHODS.map((m) => '<option value="' + esc(m.value) + '"' + (m.value === cur ? ' selected' : '') + '>' + esc(m.label) + '</option>').join('') +
      '</select>' +
      (ord0.carrier_kind ? '<span class="dim small">주문서 배송방법 참고: ' + esc(carrierLabel(ord0.carrier_kind, ord0.carrier_name)) + ' → 기본 ' + esc(handoffLabel(def)) + '</span>' : '') +
      '<button class="btn small primary" type="button" data-handoff-complete="' + esc(sid) + '">출고 완료</button>' +
    '</div>';
  }
  return '<div class="ready-group ' + cls + (isNoTrack ? ' no-tracking' : ' tracked') + (sel ? ' sel' : '') + '" data-ready-group="ship:' + esc(sid) + '" data-ready-kind="' + (isNoTrack ? 'no_tracking' : 'tracked') + '">' +
    '<div class="ready-group-head">' +
      '<span class="grp-chip">묶음 #' + esc(sid) + ' · ' + total + '장</span>' +
      groupSeqBadgeHtml(g.orders) +
      pairBadge + stateBadge +
      '<span class="track-pill' + (ship.tracking_no ? '' : ' none') + '">' + (isNoTrack ? '송장 없음' : (ship.tracking_no ? esc(ship.tracking_no) : '송장 미입력')) + '</span>' +
      '<div style="margin-left:auto;display:flex;gap:5px;flex-wrap:wrap">' + actions.join('') + '</div>' +
    '</div>' +
    handoff +
    g.orders.map((ord) => readyOrderRowHtml(ord, g.links, ship)).join('') +
  '</div>';
}

function updateReadyBulkBar() {
  const { groups } = readyGroupData();
  const eligible = groups.filter((g) => readyIsEligible(g.ship)).map((g) => Number(g.ship.shipment_id));
  const eligibleSet = new Set(eligible);
  const sel = Array.from(state.ready.selected).map(Number).filter((id) => eligibleSet.has(id));
  state.ready.selected = new Set(sel);
  const btn = $('#btnDispatchConfirm');
  const selOrders = groups.filter((g) => sel.includes(Number(g.ship && g.ship.shipment_id))).reduce((a, g) => a + g.orders.length, 0);
  const info = $('#readySelInfo');
  if (info) info.textContent = sel.length ? ('선택 ' + sel.length + '묶음 · 주문 ' + selOrders + '장 / 전송 가능 ' + eligible.length + '묶음') : ('전송 가능 ' + eligible.length + '묶음');
  if (btn) {
    btn.disabled = eligible.length === 0;
    btn.textContent = sel.length ? ('카페24 송장번호 일괄 전송 (' + sel.length + '묶음)') : ('카페24 송장번호 일괄 전송 (전체 ' + eligible.length + '묶음)');
  }
  const cb = $('#readySelectAll');
  if (cb) {
    cb.disabled = eligible.length === 0;
    cb.checked = eligible.length > 0 && sel.length === eligible.length;
    cb.indeterminate = sel.length > 0 && sel.length < eligible.length;
  }
}

/* [상품 포장으로 되돌리기] — PACKED·READY_NO_TRACKING 묶음 → OPEN/PICKED (재검수) */
const readyRevertInFlight = new Set(); // v2.10.7: 확인 클릭 직후 연타(중복 RPC) 방지
async function actReadyRevert(shipmentId, btn) {
  if (readyRevertInFlight.has(Number(shipmentId))) return;
  if (!confirm('묶음 #' + shipmentId + ' 을(를) [상품 포장]으로 되돌릴까요?\n검수·포장 완료가 초기화되어 다시 검수해야 합니다. 송장번호는 그대로 유지됩니다.')) return;
  readyRevertInFlight.add(Number(shipmentId));
  if (btn) btn.disabled = true;
  try {
    const res = await rpc('fc_reopen_packed_shipment', { p_shipment_id: Number(shipmentId) });
    playOk();
    flash('ok', '상품 포장으로 되돌렸습니다', '묶음 #' + esc(shipmentId) + ' · ' + (res.order_ids || []).length + '장 · 재검수 필요');
    toast('묶음 #' + shipmentId + ' → 상품 포장으로 되돌렸습니다 (송장 ' + (res.tracking_no || '-') + ' 유지 · 재검수)', 'ok', 3400);
    if (state.pack.verify) { state.pack.verify = null; renderVerifyPanel(); }
    await loadReady();
  } catch (err) { playErr(); toast(err.message || '되돌리지 못했습니다', 'err', 4000); }
  finally { readyRevertInFlight.delete(Number(shipmentId)); if (btn) btn.disabled = false; }
}

/* [출고 완료] — 무송장 묶음: 선택한 실제 출고 방식(handoff_method)을 기록하고 완료·발송내역으로 */
async function actHandoffComplete(shipmentId) {
  const sid = Number(shipmentId);
  const sel = document.querySelector('[data-handoff-select="' + sid + '"]');
  const method = sel ? String(sel.value || '') : ((state.ready.handoff && state.ready.handoff[sid]) || '');
  if (!method) { playErr(); toast('출고 방식을 먼저 고르세요', 'err', 2600); return; }
  state.ready.handoff[sid] = method;
  const ship = state.ready.shipments.get(sid) || {};
  const members = (state.ready.orders || []).filter((o) => (state.ready.links || []).some((l) => l.order_id === o.order_id && Number(l.shipment_id) === sid));
  const count = members.length || 1;
  const label = handoffLabel(method);
  const doSubmit = async (note) => {
    try {
      const res = await rpc('fc_shipment_outbound', { p_shipment_id: sid, p_handoff_method: method, p_handoff_note: note || '' });
      playOk();
      flash('ok', '출고 완료', '묶음 #' + esc(sid) + ' · ' + esc(label) + ' · ' + esc(res.count || count) + '장');
      toast('출고 완료(' + label + ') — 묶음 #' + sid + ' · ' + (res.count || count) + '장 → 완료·발송내역', 'ok', 3400);
      await loadReady();
    } catch (err) { playErr(); toast(err.message || '출고 완료 실패', 'err', 4200); }
  };
  if (method === 'OTHER') {
    formModal({
      title: '출고 완료 — 기타', sub: '묶음 #' + sid + ' · 주문서 ' + count + '장 · 출고 방식: 기타',
      narrow: true,
      fields: [{ name: 'note', label: '출고 방식 메모 (선택)', value: '', span2: true, placeholder: '예: 직접 전달 / 택배사 미지정' }],
      submitText: '출고 완료',
      onSubmit: async (v) => { await doSubmit(String(v.note || '').trim()); }
    });
    return;
  }
  if (!confirm('묶음 #' + sid + ' (주문서 ' + count + '장)을 [' + label + ']으로 출고 완료할까요?\n→ [완료·발송내역]으로 이동합니다. 묶음은 그대로 유지됩니다.')) return;
  await doSubmit('');
}

/* ---------- 카페24 송장번호 일괄 전송 — 2단계 확인 모달 ---------- */
function readyDispatchTargets(useSelection) {
  const { groups } = readyGroupData();
  const eligible = groups.filter((g) => readyIsEligible(g.ship));
  if (useSelection && state.ready.selected && state.ready.selected.size) {
    const sel = new Set(Array.from(state.ready.selected).map(Number));
    const picked = eligible.filter((g) => sel.has(Number(g.ship.shipment_id)));
    if (picked.length) return picked;
  }
  return eligible;
}

/* ---------- v2.9.8: 비동기 발송처리 잡 진행률 폴링 ----------
   POST /wms/dispatch/batch 는 이제 즉시 {ok, job_id, status, started} 만 돌려주고 실행은 서버 백그라운드가 맡는다.
   여기서는 1.5초 간격 GET /wms/dispatch/jobs/{job_id} 로 진행률을 그리고 DONE/PARTIAL/FAILED 에서 결과 모달을 띄운다. */
const DISPATCH_POLL_MS = 1500;
const DISPATCH_POLL_MAX_MS = 10 * 60 * 1000;

function dispatchProgressHtml() {
  return '<div class="dispatch-progress" id="dispatchProgress" hidden>' +
    '<div class="dp-head"><span class="dp-spin" aria-hidden="true"></span><b id="dispatchProgressText">전송 중… 0 / 0장 (성공 0 · 실패 0)</b></div>' +
    '<div class="dp-bar" id="dispatchProgressBar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="dispatchProgressFill"></span></div>' +
    '<div class="dp-note small" id="dispatchProgressNote">카페24로 전송 중입니다… 결과가 나오면 자동으로 표시됩니다.</div>' +
  '</div>';
}

/* GET /wms/dispatch/jobs/{job_id} 응답(job + items) → 진행률 계산(assets/lib/dispatchprogress.js) */
function renderDispatchProgress(ctl, stats) {
  const box = $('#dispatchProgress', ctl.modal);
  if (!box) return;
  box.hidden = false;
  const pct = stats.total ? Math.min(100, Math.round((stats.done / stats.total) * 100)) : 0;
  const text = $('#dispatchProgressText', ctl.modal);
  if (text) text.textContent = dispatchProgressText(stats);
  const fill = $('#dispatchProgressFill', ctl.modal);
  if (fill) fill.style.width = pct + '%';
  const bar = $('#dispatchProgressBar', ctl.modal);
  if (bar) bar.setAttribute('aria-valuenow', String(pct));
  const note = $('#dispatchProgressNote', ctl.modal);
  if (note) note.textContent = '카페24로 전송 중입니다… 결과가 나오면 자동으로 표시됩니다.';
}

function showDispatchProgressInModal(ctl, show) {
  const box = $('#dispatchProgress', ctl.modal);
  if (box) box.hidden = !show;
  ['.dispatch-table', '.dispatch-warn'].forEach((sel) => {
    $$(sel, ctl.modal).forEach((el) => { el.hidden = !!show; });
  });
}

function setDispatchModalBusy(ctl, btnId, busy, busyText) {
  const btn = $('#' + btnId, ctl.modal);
  if (btn) { btn.disabled = !!busy; if (busyText) btn.textContent = busyText; }
  const cancel = $('.modal-foot .btn.ghost', ctl.modal);
  if (cancel) cancel.disabled = !!busy;
}

function markDispatchChecking(ctl, message) {
  showDispatchProgressInModal(ctl, true);
  const text = $('#dispatchProgressText', ctl.modal);
  if (text) text.textContent = '전송 결과를 확인 중입니다…';
  const note = $('#dispatchProgressNote', ctl.modal);
  if (note && message) note.textContent = message;
}

/* 1.5초 간격 GET /wms/dispatch/jobs/{job_id}. DONE/PARTIAL/FAILED 도착 시 detail 반환.
   폴링 중 일시적인 Failed to fetch 는 '전송 결과를 확인 중입니다…' 로 안내하고 재시도한다. */
async function watchDispatchJob(jobId, onProgress) {
  const started = Date.now();
  let netFails = 0;
  for (;;) {
    let detail;
    try {
      detail = await api('/wms/dispatch/jobs/' + jobId);
      netFails = 0;
    } catch (err) {
      if (isNetworkError(err) && netFails < 8) {
        netFails += 1;
        if (onProgress) onProgress(null);
        await new Promise((r) => setTimeout(r, DISPATCH_POLL_MS));
        continue;
      }
      throw err;
    }
    const stats = dispatchDetailStats(detail);
    if (onProgress) onProgress(stats);
    if (stats.finished) return detail;
    if (Date.now() - started > DISPATCH_POLL_MAX_MS) {
      const err = new Error('전송 결과를 확인 중입니다… 결과가 늦어지면 [카페24 발송처리 잡]에서 확인해 주세요.');
      err.status = 0; err.pollTimeout = true; err.jobId = jobId;
      throw err;
    }
    await new Promise((r) => setTimeout(r, DISPATCH_POLL_MS));
  }
}

/* POST 가 Failed to fetch 로 끊겼을 때: GET /wms/dispatch/jobs?limit=1 로 방금 만든 잡을 찾는다 */
async function findRecentDispatchJob(sinceMs) {
  try {
    const res = await api('/wms/dispatch/jobs?limit=1');
    const job = (res && res.jobs && res.jobs[0]) || null;
    if (!job || !job.job_id) return null;
    const t = new Date(job.requested_at || 0).getTime();
    if (!Number.isFinite(t) || t < sinceMs - 15000) return null;
    return job;
  } catch (e) { return null; }
}

/* 비동기 잡을 모달에서 추적 → DONE/PARTIAL/FAILED 면 결과 모달 + 목록 갱신 */
async function runDispatchJobInModal(ctl, jobId, opts) {
  showDispatchProgressInModal(ctl, true);
  setDispatchModalBusy(ctl, opts.btnId, true, opts.busyText || '전송 중…');
  const detail = await watchDispatchJob(jobId, (stats) => {
    if (!stats) { markDispatchChecking(ctl, '연결이 잠시 끊겼습니다. 전송 결과를 확인 중입니다…'); return; }
    renderDispatchProgress(ctl, stats);
  });
  ctl.close();
  showDispatchResult(dispatchResultFromDetail(detail));
  await opts.after();
}

function handleDispatchWatchError(ctl, err, btnId, errEl) {
  const msg = (err && err.message) || '전송 결과를 확인 중입니다…';
  markDispatchChecking(ctl, (err && err.pollTimeout) ? msg : '전송 결과를 확인 중입니다… 잠시 후 [카페24 발송처리 잡]에서 최근 잡을 확인해 주세요.');
  setDispatchModalBusy(ctl, btnId, true, '전송 결과 확인 중…');
  const cancel = $('.modal-foot .btn.ghost', ctl.modal);
  if (cancel) cancel.disabled = false;
  if (errEl) { errEl.textContent = msg; errEl.hidden = false; }
  if (!(err && err.pollTimeout)) { playErr(); toast('전송 결과를 확인 중입니다…', 'err', 4200); }
}

function openDispatchConfirmModal() {
  const useSel = !!(state.ready.selected && state.ready.selected.size);
  const targets = readyDispatchTargets(true);
  if (!targets.length) { toast('카페24로 전송할 송장 대기 묶음이 없습니다', 'err', 3000); return; }
  const rows = [];
  targets.forEach((g) => {
    const sh = g.ship || {};
    const shipLabel = '묶음 #' + sh.shipment_id + ' · ' + g.orders.length + '장';
    g.orders.forEach((ord, i) => {
      rows.push('<tr>' +
        (i === 0 ? '<td class="mono" rowspan="' + g.orders.length + '">' + esc(shipLabel) + '</td>' : '') +
        '<td class="mono">' + esc(ord.order_id) + '</td>' +
        '<td>' + esc(ord.receiver_name || '') + '</td>' +
        '<td class="mono">' + esc(sh.tracking_no || '') + '</td>' +
      '</tr>');
    });
  });
  const orderCount = targets.reduce((a, g) => a + g.orders.length, 0);
  const body = '<div class="dispatch-confirm">' +
    '<div class="dispatch-summary">' +
      '<div><span>전송 대상 묶음</span><b>' + targets.length + '개</b></div>' +
      '<div><span>주문서</span><b>' + orderCount + '장</b></div>' +
      '<div><span>선택 방식</span><b>' + (useSel ? '체크박스 선택' : '전체 송장 대기') + '</b></div>' +
    '</div>' +
    '<div class="dispatch-warn">이 확인창에서 <b>[확인 후 실제 카페24 전송]</b>을 눌러야만 카페24로 발송처리(POST)가 실제로 전송됩니다. 한 번 전송되면 되돌릴 수 없습니다.</div>' +
    '<div class="table-wrap dispatch-table"><table class="table"><thead><tr><th>묶음</th><th>주문번호</th><th>수령인</th><th>송장번호</th></tr></thead><tbody>' +
      rows.join('') +
    '</tbody></table></div>' +
    dispatchProgressHtml() +
    '<div class="form-error error-box" id="dispatchConfirmError" hidden></div>' +
  '</div>';
  const ctl = showModal({
    title: '카페24 송장번호 일괄 전송 — 최종 확인', sub: '대상 ' + targets.length + '묶음 · 주문 ' + orderCount + '장',
    bodyHtml: body, wide: true,
    footHtml: '<button class="btn primary" type="button" id="dispatchConfirmBtn">확인 후 실제 카페24 전송</button>' +
              '<button class="btn ghost" type="button" id="dispatchCancelBtn">취소</button>',
    onClose: () => { delete document.body.dataset.scanBlock; }
  });
  document.body.dataset.scanBlock = 'true';
  const cancelBtn = $('#dispatchCancelBtn', ctl.modal);
  if (cancelBtn) cancelBtn.addEventListener('click', ctl.close);
  const confirmBtn = $('#dispatchConfirmBtn', ctl.modal);
  confirmBtn.addEventListener('click', async () => {
    const errEl = $('#dispatchConfirmError', ctl.modal);
    if (errEl) errEl.hidden = true;
    const sinceMs = Date.now();
    setDispatchModalBusy(ctl, 'dispatchConfirmBtn', true, '카페24 전송 중…');
    let res;
    try {
      // ★ 오직 이 버튼([확인 후 실제 카페24 전송])을 눌렀을 때만 confirmed:true 로 실제 전송 API 를 호출한다.
      res = await api('/wms/dispatch/batch', {
        method: 'POST',
        body: { shipment_ids: targets.map((g) => Number(g.ship.shipment_id)), scope: 'ready', confirmed: true }
      });
    } catch (err) {
      if (isNetworkError(err)) {
        // v2.9.8: 504/CORS 누락·네트워크 끊김은 TypeError(Failed to fetch)로 온다 — 겁주는 영문 대신 확인 중 안내
        markDispatchChecking(ctl, '전송 결과를 확인 중입니다… 카페24 전송은 서버에서 계속 진행 중일 수 있습니다.');
        setDispatchModalBusy(ctl, 'dispatchConfirmBtn', true, '전송 결과 확인 중…');
        const job = await findRecentDispatchJob(sinceMs);
        if (job) {
          try {
            await runDispatchJobInModal(ctl, job.job_id, { btnId: 'dispatchConfirmBtn', busyText: '전송 결과 확인 중…', after: loadReady });
          } catch (err2) { handleDispatchWatchError(ctl, err2, 'dispatchConfirmBtn', errEl); }
          return;
        }
        setDispatchModalBusy(ctl, 'dispatchConfirmBtn', false, '확인 후 실제 카페24 전송');
        if (errEl) {
          errEl.textContent = '전송 결과를 확인 중입니다… 잠시 후 [카페24 발송처리 잡]에서 최근 잡을 확인해 주세요. (다시 누르지 마세요)';
          errEl.hidden = false;
        }
        return;
      }
      playErr();
      if (errEl) { errEl.textContent = err.message || '전송하지 못했습니다'; errEl.hidden = false; }
      setDispatchModalBusy(ctl, 'dispatchConfirmBtn', false, '확인 후 실제 카페24 전송');
      toast(err.message || '카페24 전송 실패', 'err', 4200);
      return;
    }
    try {
      if (res && res.job_id && res.started) {
        // v2.9.8: 비동기 잡 → 1.5초 폴링하며 진행률 표시 후 결과 모달
        await runDispatchJobInModal(ctl, res.job_id, { btnId: 'dispatchConfirmBtn', busyText: '카페24 전송 중…', after: loadReady });
      } else {
        // 구버전 서버(동기 응답) 호환
        ctl.close();
        showDispatchResult(res);
        await loadReady();
      }
    } catch (err) { handleDispatchWatchError(ctl, err, 'dispatchConfirmBtn', errEl); }
  });
}

/* ---------- 실패 항목 재전송 — 2단계 확인 모달 ---------- */
function openRetryConfirmModal(jobId) {
  const body = '<div class="dispatch-warn">잡 #' + esc(jobId) + ' 의 실패·거절 항목을 다시 카페24로 실제 전송합니다. 실패 항목만 다시 시도하며, 이미 발송된 항목은 건너뜁니다.</div>' +
    dispatchProgressHtml() +
    '<div class="form-error error-box" id="dispatchConfirmError" hidden></div>';
  const ctl = showModal({
    title: '실패 항목 재전송 — 최종 확인', bodyHtml: body, narrow: true,
    footHtml: '<button class="btn primary" type="button" id="retryConfirmBtn">확인 후 재전송</button><button class="btn ghost" type="button" id="retryCancelBtn">취소</button>',
    onClose: () => { delete document.body.dataset.scanBlock; }
  });
  document.body.dataset.scanBlock = 'true';
  $('#retryCancelBtn', ctl.modal).addEventListener('click', ctl.close);
  const btn = $('#retryConfirmBtn', ctl.modal);
  btn.addEventListener('click', async () => {
    const errEl = $('#dispatchConfirmError', ctl.modal);
    if (errEl) errEl.hidden = true;
    setDispatchModalBusy(ctl, 'retryConfirmBtn', true, '재전송 중…');
    let res;
    try {
      res = await api('/wms/dispatch/jobs/' + jobId + '/retry', { method: 'POST', body: { confirmed: true } });
    } catch (err) {
      if (isNetworkError(err)) {
        markDispatchChecking(ctl, '전송 결과를 확인 중입니다… 재전송은 서버에서 계속 진행 중일 수 있습니다.');
        try {
          await runDispatchJobInModal(ctl, jobId, { btnId: 'retryConfirmBtn', busyText: '재전송 중…', after: reloadActiveTab });
        } catch (err2) { handleDispatchWatchError(ctl, err2, 'retryConfirmBtn', errEl); }
        return;
      }
      playErr();
      if (errEl) { errEl.textContent = err.message || '재전송하지 못했습니다'; errEl.hidden = false; }
      setDispatchModalBusy(ctl, 'retryConfirmBtn', false, '확인 후 재전송');
      toast(err.message || '재전송 실패', 'err', 4000);
      return;
    }
    try {
      if (res && res.job_id && res.started) {
        await runDispatchJobInModal(ctl, res.job_id, { btnId: 'retryConfirmBtn', busyText: '재전송 중…', after: reloadActiveTab });
      } else {
        ctl.close();
        showDispatchResult(res);
        await reloadActiveTab();
      }
    } catch (err) { handleDispatchWatchError(ctl, err, 'retryConfirmBtn', errEl); }
  });
}

/* =====================================================================
   3. 완료·발송내역
   ===================================================================== */
const DONE_FILTERS = [['all', '전체'], ['shipped', '발송됨'], ['closed', '카페24 마감'], ['canceled', '취소']];

function handoffBadgeHtml(ship) {
  if (!ship || ship.status !== 'MANUAL_SHIPPED') return '';
  const m = ship.handoff_method || '';
  if (!m) return '<span class="badge ok">무송장 출고 완료</span>';
  return '<span class="badge ok ' + handoffBadgeClass(m) + '" title="무송장 출고 완료 시 선택한 실제 출고 방식">무송장 출고 · ' + esc(handoffLabel(m)) + '</span>';
}

const DONE_LIMIT = 300;
async function loadDone() {
  const range = state.done.range || '7d';
  const nowMs = Date.now();
  const fromMs = range === 'today' ? new Date(todayKst() + 'T00:00:00+09:00').getTime()
    : range === 'yesterday' ? new Date(todayKst() + 'T00:00:00+09:00').getTime() - 24 * 3600 * 1000
    : range === '7d' ? nowMs - 7 * 24 * 3600 * 1000 : 0;
  // v2.9: 완료·발송내역은 실제 출고된 주문만 — SHIPPED / CLOSED / CANCELED (PACKED·READY_NO_TRACKING 은 발송 대기 탭)
  const { data: orders, error } = await sb.from('fc_orders').select('*')
    .in('stage', ['SHIPPED', 'CLOSED', 'CANCELED']).eq('paid', 'T')
    .order('updated_at', { ascending: false }).limit(DONE_LIMIT);
  if (error) throw new Error(error.message);
  let list = (orders || []).filter(isPaidOrder);
  state.done.truncated = (orders || []).length >= DONE_LIMIT; // v2.10.7: 상한 도달 시 잘림 안내
  if (range !== 'all') {
    list = list.filter((o) => {
      const t = new Date(o.closed_at || o.verified_at || o.updated_at || o.ordered_at || 0).getTime();
      if (range === 'today') return t >= fromMs;
      if (range === 'yesterday') return t >= fromMs && t < fromMs + 24 * 3600 * 1000;
      return t >= fromMs;
    });
  }
  let pending = [];
  try { pending = await fetchCancelPending(); } catch (e) { pending = state.cancelPending || []; }
  state.cancelPending = pending;
  applyCancelTabBadges(pending);
  const ids = list.map((o) => o.order_id);
  const extraIds = pending.filter((c) => cancelTabOf(c) === 'done').map((c) => c.order_id).filter((id) => !ids.includes(id));
  const allIds = ids.concat(extraIds);
  const items = allIds.length ? await fetchIn('fc_order_items', '*', 'order_id', allIds, { chunk: 40, limit: 2000 }) : [];
  let links = [];
  if (ids.length) links = await fetchIn('fc_shipment_orders', '*', 'order_id', ids, { filter: (q) => q.is('removed_at', null), limit: 1000 });
  const shipIds = Array.from(new Set(links.map((l) => l.shipment_id)));
  let ships = [];
  if (shipIds.length) {
    ships = await fetchIn('fc_shipments', '*', 'shipment_id', shipIds, { filter: (q) => q.neq('status', 'VOIDED'), limit: 500 });
  }
  // 취소 확인 대기 중인 CANCELED 주문이 최근 300건·기간 밖이어도 배너에는 보이도록 합친다
  const doneCancels = pending.filter((c) => cancelTabOf(c) === 'done');
  doneCancels.forEach((c) => { if (!list.some((x) => x.order_id === c.order_id)) list = list.concat([c]); });
  state.done.orders = list;
  state.done.items = items;
  state.done.links = links;
  state.done.shipments = new Map(ships.map((s) => [s.shipment_id, s]));
  state.done.cancels = doneCancels;
  state.done.cycle = await fetchActiveCycle(); // v2.10.5: 현재 출고 회차(칩 · 회차 마감 버튼)
  renderDone();
}

function doneActMs(x) {
  return Math.max(new Date(x.verified_at || 0).getTime(), new Date(x.closed_at || 0).getTime(), new Date(x.updated_at || 0).getTime(), new Date(x.ordered_at || 0).getTime());
}

function doneRowHtml(ord, linkByOrder, pendingIds) {
  const o = state.done;
  const link = linkByOrder.get(ord.order_id);
  const ship = link ? o.shipments.get(link.shipment_id) : null;
  const items = o.items.filter((it) => it.order_id === ord.order_id && it.item_status !== 'CANCELED');
  const itemChips = items.map((it) => '<span class="ready-item">' + thumbHtml(it.sku, 'sm') +
    '<span>' + esc(itemName(it.sku) || it.product_name || it.sku) + ' <b class="mono">× ' + Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0)) + '</b></span></span>').join('');
  const pending = pendingIds.has(ord.order_id);
  return '<div class="done-row" data-done-order="' + esc(ord.order_id) + '">' +
    '<div class="done-main">' +
      '<div class="done-head"><span class="oid">' + esc(ord.order_id) + '</span>' + stageBadge(ord.stage) + seqBadgeHtml(ord) + carrierBadge(ord.carrier_kind, ord.carrier_name) +
        (ship && ship.tracking_no ? '<span class="track-pill">' + esc(ship.tracking_no) + '</span>' : '') +
        handoffBadgeHtml(ship) +
        (pending ? '<span class="badge err">' + esc(cancelKindBadge(ord.cancel_kind)) + '</span>' : '') +
      '</div>' +
      '<div class="done-meta">' + esc(ord.receiver_name || '') + ' · ' + esc(kstDateTime(ord.ordered_at)) +
        (ord.close_reason ? ' · ' + esc(closeReasonKo(ord.close_reason)) : '') +
        (ord.verified_at ? ' · 검수 ' + esc(kstDateTime(ord.verified_at)) : '') +
        (ord.closed_at ? ' · 마감 ' + esc(kstDateTime(ord.closed_at)) : '') +
        (ship && ship.status === 'MANUAL_SHIPPED' && ship.handoff_note ? ' · 메모: ' + esc(ship.handoff_note) : '') +
        (ord.cancel_kind ? (ord.cancel_ack_at
          ? ' · 취소 확인 ' + esc(kstDateTime(ord.cancel_ack_at)) + (ord.cancel_ack_by ? ' (' + esc(String(ord.cancel_ack_by).split('(')[0]) + ')' : '')
          : ' · 취소 확인 대기') : '') + '</div>' +
      '<div class="done-items">' + itemChips + '</div>' +
    '</div>' +
    '<div class="done-actions">' +
      (pending ? '<button class="btn small danger" type="button" data-cancel-ack="' + esc(ord.order_id) + '" data-cancel-kind="' + esc(ord.cancel_kind) + '" data-cancel-sig="' + esc(ord.cancel_sig || '') + '" data-cancel-from="' + esc(ord.cancel_from_stage || '') + '">취소 확인</button>' : '') +
      '<button class="btn small ghost" type="button" data-print-order="' + esc(ord.order_id) + '">주문서 재인쇄</button>' +
    '</div>' +
  '</div>';
}

/* v2.8/v2.9: 무송장 출고 완료된 묶음(2장 이상) 카드 — 묶음이 풀리지 않고 그대로 남는다(송장 없음 · 실제 출고 방식 배지) */
function doneManualGroupCardHtml(g) {
  const o = state.done;
  const ship = g.ship || {};
  const shipId = ship.shipment_id;
  const rows = g.orders.map((ord) => {
    const items = o.items.filter((it) => it.order_id === ord.order_id && it.item_status !== 'CANCELED');
    const itemChips = items.map((it) => '<span class="ready-item">' + thumbHtml(it.sku, 'sm') +
      '<span>' + esc(itemName(it.sku) || it.product_name || it.sku) + ' <b class="mono">× ' + Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0)) + '</b></span></span>').join('');
    return '<div class="done-group-order" data-done-order="' + esc(ord.order_id) + '">' +
      '<div class="done-main">' +
        '<div class="done-head"><span class="oid">' + esc(ord.order_id) + '</span>' + stageBadge(ord.stage) + seqBadgeHtml(ord) + carrierBadge(ord.carrier_kind, ord.carrier_name) +
          '<span class="badge ok">무송장 출고 완료</span>' +
          '<button class="btn small ghost" type="button" data-print-order="' + esc(ord.order_id) + '">주문서 재인쇄</button>' +
        '</div>' +
        '<div class="done-meta">' + esc(ord.receiver_name || '') + ' · ' + esc(ord.receiver_phone || '') + (ord.receiver_address ? ' · ' + esc(ord.receiver_address) : '') + ' · ' + esc(kstDateTime(ord.ordered_at)) +
          (ord.closed_at ? ' · 출고 ' + esc(kstDateTime(ord.closed_at)) : '') + '</div>' +
        '<div class="done-items">' + itemChips + '</div>' +
      '</div></div>';
  }).join('');
  return '<div class="done-group packed-card manual-shipped" data-done-group="ship:' + esc(shipId) + '" data-done-group-id="' + esc(shipId) + '">' +
    '<div class="done-group-head">' +
      '<span class="grp-chip">묶음 #' + esc(shipId) + ' · ' + g.orders.length + '장</span>' +
      groupSeqBadgeHtml(g.orders) +
      handoffBadgeHtml(ship) +
      '<span class="track-pill none">송장 없음</span>' +
      (ship.pair_mode === 'AUTO' ? '<span class="badge auto" title="정규화된 수령인 이름만으로 자동 짝짓기된 묶음입니다">수령인 이름 자동 짝짓기</span>' : '<span class="badge manual">수동 짝짓기</span>') +
      (ship.manual_shipped_at ? '<span class="dim small">' + esc(kstDateTime(ship.manual_shipped_at)) + (ship.manual_shipped_by ? ' · ' + esc(String(ship.manual_shipped_by).split('(')[0]) : '') + '</span>' : '') +
      (ship.handoff_note ? '<span class="dim small">메모: ' + esc(ship.handoff_note) + '</span>' : '') +
    '</div>' +
    rows +
  '</div>';
}

function renderDone() {
  const o = state.done;
  const counts = { SHIPPED: 0, CLOSED: 0, CANCELED: 0 };
  o.orders.forEach((x) => { if (counts[x.stage] != null) counts[x.stage] += 1; });
  $('#kpiDoneShipped').textContent = String(counts.SHIPPED);
  $('#kpiDoneClosed').textContent = String(counts.CLOSED);
  $('#kpiDoneCanceled').textContent = String(counts.CANCELED);
  const chips = $('#doneChips');
  if (chips) chips.innerHTML = DONE_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (o.filter === k ? ' on' : '') + '" type="button" data-done-filter="' + k + '">' + esc(label) + '</button>').join('');

  renderCancelBanner($('#doneCancelBanner'), o.cancels || []);

  const q = (o.search || '').trim().toLowerCase();
  const linkByOrder = new Map(o.links.map((l) => [l.order_id, l]));
  const pendingIds = new Set((o.cancels || []).map((c) => c.order_id));
  const wantStage = String(o.filter || 'all').toUpperCase();
  const matchSearch = (ord, ship) => !q || [ord.order_id, ord.receiver_name, ord.receiver_phone, ord.receiver_address, ship && ship.tracking_no, formatSeqBadge(ord)].join(' ').toLowerCase().includes(q) || seqSearchMatch(ord, q);

  // 무송장 출고 완료(MANUAL_SHIPPED, 2장 이상)는 묶음 카드로, 나머지(발송됨·마감·취소)는 개별 행으로
  const linkCountByShip = new Map();
  o.links.forEach((l) => { if (o.shipments.has(l.shipment_id)) linkCountByShip.set(l.shipment_id, (linkCountByShip.get(l.shipment_id) || 0) + 1); });
  const byManualShip = new Map();
  const plain = [];
  o.orders.forEach((x) => {
    if (o.filter === 'all' || x.stage === wantStage) {
      const l = linkByOrder.get(x.order_id);
      const ship = l ? o.shipments.get(l.shipment_id) : null;
      if (l && ship && ship.status === 'MANUAL_SHIPPED' && (linkCountByShip.get(l.shipment_id) || 0) >= 2) {
        const g = byManualShip.get(l.shipment_id) || { ship, orders: [], links: [] };
        g.orders.push(x); g.links.push(l); byManualShip.set(l.shipment_id, g);
        return;
      }
    }
    if (o.filter !== 'all' && x.stage !== wantStage) return;
    plain.push(x);
  });
  const groupSearchMatch = (g) => {
    if (!q) return true;
    if (g.orders.some((x) => seqSearchMatch(x, q))) return true; // v2.10.5: 번호 검색
    const hay = [g.ship.tracking_no, g.ship.handoff_method, ...g.orders.map((x) => [x.order_id, x.receiver_name, x.receiver_phone, x.receiver_address, formatSeqBadge(x)].join(' '))].join(' ').toLowerCase();
    return hay.includes(q);
  };
  const manualGroups = Array.from(byManualShip.values()).filter(groupSearchMatch);
  manualGroups.sort((a, b) => Math.max(...b.orders.map(doneActMs)) - Math.max(...a.orders.map(doneActMs)));
  const plainFiltered = plain.filter((x) => {
    const l = linkByOrder.get(x.order_id);
    const ship = l ? o.shipments.get(l.shipment_id) : null;
    return matchSearch(x, ship) || pendingIds.has(x.order_id);
  }).sort((a, b) => {
    const ap = pendingIds.has(a.order_id) ? 1 : 0, bp = pendingIds.has(b.order_id) ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return doneActMs(b) - doneActMs(a);
  });

  const wrap = $('#doneList');
  const html = manualGroups.map((g) => doneManualGroupCardHtml(g))
    .concat(plainFiltered.map((ord) => doneRowHtml(ord, linkByOrder, pendingIds)));
  if (!html.length) {
    wrap.innerHTML = '<div class="panel panel-pad dim">조건에 맞는 주문이 없습니다.</div>';
  } else {
    wrap.innerHTML = html.join('');
  }
  const nOrders = manualGroups.reduce((a, g) => a + g.orders.length, 0) + plainFiltered.length;
  $('#doneCount').textContent = '주문 ' + nOrders + '건' + (manualGroups.length ? ' · 무송장 출고 묶음 ' + manualGroups.length + '개' : '') +
    (o.truncated ? ' · 상한 ' + DONE_LIMIT + '건 도달 — 최신 ' + DONE_LIMIT + '건만 표시(이후 잘림)' : '');
  renderCycleBar('done');
  // 스캔 검색 직후 자동 새로고침으로 다시 그려져도 3초 동안은 강조를 유지한다
  const hit = o.scanHit;
  if (hit && Date.now() - hit.at < 3000 && q === String(hit.q).toLowerCase()) highlightDoneSearch(hit.q);
}

function highlightScanTarget(sel) {
  const el = document.querySelector(sel);
  if (!el) return false;
  el.classList.add('scan-hit');
  try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
  setTimeout(() => { try { el.classList.remove('scan-hit'); } catch (e) {} }, 2800);
  return true;
}

function highlightDoneSearch(q) {
  const lq = String(q || '').toLowerCase();
  if (!lq) return false;
  const els = $$('#doneList [data-done-order], #doneList [data-done-group]');
  for (const el of els) {
    if ((el.textContent || '').toLowerCase().includes(lq) || (el.getAttribute('data-done-group') || '').toLowerCase().includes(lq)) {
      el.classList.add('scan-hit');
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
      setTimeout(() => { try { el.classList.remove('scan-hit'); } catch (e) {} }, 2800);
      return true;
    }
  }
  return false;
}

/* ---------- 발송 대기·완료 공통 동작 ---------- */
async function actClearTracking(shipmentId, prevTracking) {
  if (!confirm('묶음 #' + shipmentId + ' 의 송장번호를 삭제할까요?\n(송장 미입력 상태로 돌아가며 2차 검수는 초기화됩니다. 짝짓기는 그대로 유지됩니다.)')) return;
  try {
    const res = await rpc('fc_clear_tracking', { p_shipment_id: Number(shipmentId) });
    playOk();
    if (res.no_change) toast('이미 송장이 없는 묶음입니다', '', 1800);
    else toast('송장 삭제 완료 — 미입력으로 되돌렸습니다 (검수 초기화)', 'ok', 3200);
    if (state.pack.verify && (state.pack.verify.tracking === res.previous_tracking_no || state.pack.verify.tracking === prevTracking)) {
      state.pack.verify = null; renderVerifyPanel();
    }
    await reloadActiveTab();
  } catch (err) { playErr(); toast(err.message || '송장을 삭제하지 못했습니다', 'err', 4000); }
}

async function actRemoveOrderFromShipment(shipmentId, orderId) {
  if (!confirm('주문서 ' + orderId + ' 를 묶음 #' + shipmentId + ' 에서 뺄까요?\n이 주문서는 [상품 포장] 단건으로 돌아가고, 남은 묶음은 재검수(검수 초기화)가 필요합니다.')) return;
  try {
    const res = await rpc('fc_remove_order_from_shipment', { p_shipment_id: Number(shipmentId), p_order_id: orderId });
    playOk();
    if (res.shipment_status === 'VOIDED') flash('ok', '묶음 정리 · 송장 해제', esc(orderId) + ' → 상품 포장');
    else flash('ok', '주문 분리 완료', esc(orderId) + ' → 상품 포장 · 남은 ' + res.remaining_orders + '장 재검수');
    toast('주문서 ' + orderId + ' 를 묶음에서 뺐습니다' + (res.shipment_status === 'VOIDED' ? ' · 묶음 정리(송장 해제)' : ' · 남은 묶음 재검수 필요'), 'ok', 3600);
    await reloadActiveTab();
  } catch (err) { playErr(); toast(err.message || '주문을 분리하지 못했습니다', 'err', 4000); }
}

function activeOrderIdsForShipment(shipmentId) {
  const id = Number(shipmentId);
  for (const key of ['pack', 'ready', 'done']) {
    const st = state[key];
    const ids = (st.links || []).filter((l) => Number(l.shipment_id) === id).map((l) => l.order_id);
    if (ids.length) return ids;
  }
  return [];
}

async function openAddOrdersModal(shipmentId) {
  let orders = [];
  let links = [];
  try {
    const { data } = await sb.from('fc_orders').select('*').eq('stage', 'PICKED').eq('paid', 'T').eq('canceled', false)
      .order('ordered_at', { ascending: false }).limit(100);
    orders = (data || []).filter(isPaidOrder);
    const ids = orders.map((o) => o.order_id);
    if (ids.length) links = await fetchIn('fc_shipment_orders', '*', 'order_id', ids, { filter: (q) => q.is('removed_at', null), limit: 500 });
  } catch (err) { toast(err.message || '상품 포장 주문을 불러오지 못했습니다', 'err', 3800); return; }
  const ship = state.ready.shipments.get(Number(shipmentId)) || state.done.shipments.get(Number(shipmentId)) || {};
  const linkShip = new Map(links.map((l) => [l.order_id, l.shipment_id]));
  const rowsHtml = orders.length ? orders.map((o) => {
    const otherShip = linkShip.get(o.order_id);
    const inTarget = otherShip != null && Number(otherShip) === Number(shipmentId);
    const pend = isCancelPending(o);
    return '<label class="merge-order-row' + (inTarget ? ' dim' : '') + '">' +
      '<input type="checkbox" data-merge-cand="' + esc(o.order_id) + '"' + (inTarget || pend ? ' disabled' : '') + ' />' +
      '<span class="oid">' + esc(o.order_id) + '</span>' +
      '<span class="small">' + esc(o.receiver_name || '') + '</span>' +
      (otherShip != null ? '<span class="badge ' + (inTarget ? 'gray' : 'warn') + '">' + (inTarget ? '이 묶음' : '묶음 #' + esc(otherShip)) + '</span>' : '<span class="badge blue">단건 대기</span>') +
      (pend ? '<span class="badge err">취소 확인 대기</span>' : '') +
    '</label>';
  }).join('') : '<div class="dim small">상품 포장(PICKED) 주문서가 없습니다.</div>';
  const body = '<div class="dim small" style="margin-bottom:8px">묶음 #' + esc(shipmentId) + (ship.tracking_no ? ' · 송장 ' + esc(ship.tracking_no) : '') +
    ' 에 추가할 [상품 포장] 주문서를 고르거나 주문번호를 직접 넣으세요.<br/>합치면 기존 묶음은 <b>상품 포장</b>으로 내려가고, 이미 검수한 주문은 검수 기록을 그대로 두고 <b>새로 합친 주문만</b> 다시 스캔합니다.</div>' +
    '<label class="field span2"><span>주문번호 직접 입력 (쉼표·줄바꿈 구분)</span>' +
    '<input class="input mono" id="mergeDirectInput" data-scan-input type="text" placeholder="20261222-0000054" autocomplete="off" /></label>' +
    '<div class="merge-order-list">' + rowsHtml + '</div>' +
    '<div class="form-error error-box" id="mergeError" hidden></div>';
  const ctl = showModal({
    title: '+ 주문 추가 합치기', sub: '묶음 #' + shipmentId + ' → 상품 포장(추가분만 스캔)', bodyHtml: body, wide: true,
    footHtml: '<button class="btn primary" type="button" id="mergeAddBtn">선택 주문 합치기</button><button class="btn ghost" type="button" id="mergeAddCancel">취소</button>',
    onClose: () => { delete document.body.dataset.scanBlock; }
  });
  document.body.dataset.scanBlock = 'true';
  $('#mergeAddCancel', ctl.modal).addEventListener('click', ctl.close);
  $('#mergeAddBtn', ctl.modal).addEventListener('click', async () => {
    const picked = $$('[data-merge-cand]:checked', ctl.modal).map((el) => el.dataset.mergeCand);
    const typed = ($('#mergeDirectInput', ctl.modal).value || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    const ids = Array.from(new Set([...picked, ...typed]));
    const errEl = $('#mergeError', ctl.modal);
    errEl.hidden = true;
    if (!ids.length) { errEl.textContent = '합칠 주문서를 고르거나 주문번호를 입력하세요.'; errEl.hidden = false; return; }
    const btn = $('#mergeAddBtn', ctl.modal); btn.disabled = true;
    try {
      const res = await rpc('fc_merge_into_shipment', { p_target_shipment_id: Number(shipmentId), p_order_ids: ids });
      playOk();
      flash('ok', '주문 합치기 완료', '묶음 #' + esc(shipmentId) + ' → 상품 포장 · 추가분만 스캔');
      toast('주문서 ' + (res.added || 0) + '장을 묶음 #' + shipmentId + ' 에 합쳤습니다 · 상품 포장으로 내려갔습니다(기존 검수 유지 · 추가분만 스캔)', 'ok', 3800);
      ctl.close();
      if (state.pack.verify) { state.pack.verify = null; renderVerifyPanel(); }
      await reloadActiveTab();
    } catch (err) { errEl.textContent = err.message || '합치지 못했습니다'; errEl.hidden = false; btn.disabled = false; }
  });
}

function openMergeConfirmModal(opt) {
  const t = opt.target || {};
  const targetShip = Number(t.shipment_id);
  const statusLabel = t.target_status === 'PACKED' ? '검수 완료(발송 대기)' : (t.target_status === 'READY_NO_TRACKING' ? '무송장 포장 완료(발송 대기)' : '상품 포장');
  const members = (t.order_ids || []).length || t.members || 0;
  const ask = t.message || '이미 [발송 대기]에 등록된 송장입니다. 이 묶음에 추가 주문을 합칠까요?';
  const body = '<div class="merge-confirm">' +
    '<div class="merge-tracking mono">송장 ' + esc(opt.tracking) + '</div>' +
    '<div class="dim small">기존 묶음 #' + esc(targetShip) + ' · ' + esc(statusLabel) + ' · 주문서 ' + esc(members) + '장' + (t.recipient_name ? ' · ' + esc(t.recipient_name) : '') + '</div>' +
    '<div class="merge-ask">' + esc(ask) + '</div>' +
    '<div class="merge-warn">합치면 기존 묶음은 <b>상품 포장</b>으로 내려갑니다. 이미 검수한 주문은 검수 기록이 유지되고 <b>새로 합친 주문만</b> 스캔하면 됩니다.</div>' +
    (opt.orderIds && opt.orderIds.length ? '<div class="dim small">합칠 주문서: ' + opt.orderIds.map(esc).join(', ') + '</div>' : '') +
    '</div>';
  const ctl = showModal({
    title: '기존 송장에 주문 합치기', bodyHtml: body, narrow: true,
    footHtml: '<button class="btn primary" type="button" id="mergeConfirmBtn">기존 송장에 합치기</button><button class="btn ghost" type="button" data-merge-cancel>취소</button>',
    onClose: () => { delete document.body.dataset.scanBlock; }
  });
  document.body.dataset.scanBlock = 'true';
  $('[data-merge-cancel]', ctl.modal).addEventListener('click', ctl.close);
  $('#mergeConfirmBtn', ctl.modal).addEventListener('click', async () => {
    const btn = $('#mergeConfirmBtn', ctl.modal); btn.disabled = true;
    try {
      const res = await rpc('fc_merge_into_shipment', { p_target_shipment_id: targetShip, p_order_ids: opt.orderIds || [] });
      playOk();
      flash('ok', '기존 송장에 합쳤습니다', '묶음 #' + esc(targetShip) + ' → 상품 포장 · 추가분만 스캔');
      toast('기존 송장 묶음 #' + targetShip + ' 에 주문서 ' + (res.added || 0) + '장을 합쳤습니다 · 기존 검수는 유지되고 추가분만 스캔하면 됩니다', 'ok', 3800);
      ctl.close();
      if (state.pack.verify) { state.pack.verify = null; renderVerifyPanel(); }
      await reloadActiveTab();
    } catch (err) { playErr(); toast(err.message || '합치지 못했습니다', 'err', 4200); btn.disabled = false; }
  });
}

/* ---------- 카페24 발송처리 결과 ---------- */
function showDispatchResult(res) {
  const dry = res.dry_run;
  const lines = ['<div class="kv">' +
    '<div><span>잡</span><b>' + esc(res.job_id) + '</b></div>' +
    '<div><span>처리 항목</span><b>' + esc(res.processed || 0) + '</b></div>' +
    '<div><span>성공(SENT)</span><b>' + esc(res.sent || 0) + '</b></div>' +
    '<div><span>이미 발송(ALREADY_SENT)</span><b>' + esc(res.already || 0) + '</b></div>' +
    '<div><span>거절(REFUSED)</span><b>' + esc(res.refused || 0) + '</b></div>' +
    '<div><span>실패(FAILED)</span><b>' + esc(res.failed || 0) + '</b></div>' +
    (res.skipped ? '<div><span>DRY_RUN 기록(SKIPPED)</span><b>' + esc(res.skipped) + '</b></div>' : '') +
    '<div><span>DRY_RUN(안전모드)</span><b>' + esc(res.dry_run === true ? '예 — 실제 전송 안 함' : (res.dry_run || 0)) + '</b></div>' +
    '</div>'];
  if (dry) lines.push('<p class="muted" style="margin-top:10px">서버 안전 모드(DISPATCH_DRY_RUN=true)입니다. 카페24로 실제 발송처리 POST 는 보내지 않았고, 보낼 내용만 기록했습니다.</p>');
  else lines.push('<p class="muted" style="margin-top:10px">확인 모달 승인으로 카페24 발송처리를 실행했습니다. 성공(SENT) 항목은 [완료·발송내역]으로 이동했습니다.</p>');
  if (res.final) lines.push('<p class="dim small" style="margin-top:8px">잡 상태: ' + esc(res.final.status) + ' (성공 ' + esc(res.final.success_count) + ' / 실패 ' + esc(res.final.fail_count) + ')</p>');
  const ctl = showModal({ title: '카페24 발송처리 결과', sub: '잡 #' + (res.job_id || ''), bodyHtml: lines.join(''), footHtml: '<button class="btn primary" type="button" data-close-modal>확인</button>' });
  $('[data-close-modal]', ctl.modal).addEventListener('click', ctl.close);
}

async function openDispatchJobs() {
  let jobs = [];
  try { const res = await api('/wms/dispatch/jobs?limit=20'); jobs = res.jobs || []; }
  catch (err) { toast(err.message, 'err'); return; }
  const rows = jobs.length ? jobs.map((j) => {
    const stCls = j.status === 'DONE' ? 'ok' : j.status === 'FAILED' ? 'err' : j.status === 'PARTIAL' ? 'warn' : 'blue';
    return '<div class="queue-row"><div class="q-main"><div class="q-name">잡 #' + j.job_id + ' <span class="badge ' + stCls + '">' + esc(j.status) + '</span>' +
      (j.confirmed_at ? ' <span class="badge ok" title="확인 모달 승인 기록">승인됨</span>' : ' <span class="badge gray">미승인</span>') + '</div>' +
      '<div class="dim small">' + esc(j.trigger_type) + ' · 요청 ' + esc(j.requested_by || '-') + ' · ' + esc(kstDateTime(j.requested_at)) +
      (j.confirmed_by ? ' · 승인 ' + esc(j.confirmed_by) : '') +
      ' · 묶음 ' + (j.shipment_count || 0) + ' / 주문 ' + (j.order_count || 0) + ' · 성공 ' + (j.success_count || 0) + ' · 실패 ' + (j.fail_count || 0) + '</div></div>' +
      '<div class="q-actions"><button class="btn small" type="button" data-job-view="' + j.job_id + '">항목 보기</button>' +
      (j.fail_count > 0 ? '<button class="btn small" type="button" data-job-retry="' + j.job_id + '">재시도</button>' : '') +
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
          '<div class="table-wrap"><table class="table"><thead><tr><th>묶음</th><th>주문</th><th>송장</th><th>상태</th><th>거절</th><th>메시지</th></tr></thead><tbody>' +
          items.map((it) => '<tr><td class="mono">#' + it.shipment_id + '</td><td class="mono">' + esc(it.order_id) + '</td><td class="mono">' + esc(it.tracking_no || '') + '</td><td>' + esc(it.status) + '</td><td>' + esc(it.refusal_code || '') + '</td><td class="small">' + esc(it.message || '') + '</td></tr>').join('') +
          '</tbody></table></div>';
      } catch (err) { toast(err.message, 'err'); }
    }
    const retryBtn = e.target.closest('[data-job-retry]');
    if (retryBtn) {
      // 재전송도 확인 모달([확인 후 재전송])을 눌러야만 실제 API 를 호출한다
      openRetryConfirmModal(Number(retryBtn.dataset.jobRetry));
    }
  });
}

/* =====================================================================
   주문서 A4 인쇄 (QR + Code128 + 품목 썸네일)
   ===================================================================== */
async function fetchOrderWithItems(orderId) {
  let order = [...state.pick.orders, ...state.pack.orders, ...state.ready.orders, ...state.done.orders].find((o) => o.order_id === orderId);
  if (!order) {
    const { data } = await sb.from('fc_orders').select('*').eq('order_id', orderId).maybeSingle();
    order = data;
  }
  if (!order) throw new Error('주문서를 찾을 수 없습니다');
  if (!isPaidOrder(order)) throw new Error('입금 전 주문서는 열 수 없습니다: ' + orderId);
  let items = [...state.pick.items, ...state.pack.items, ...state.ready.items, ...state.done.items].filter((it) => it.order_id === orderId);
  if (!items.length) {
    const { data } = await sb.from('fc_order_items').select('*').eq('order_id', orderId).order('order_item_id', { ascending: true });
    items = data || [];
  }
  return { order, items };
}

function qrSvg(text, cell) {
  try {
    const q = qrcode(0, 'M'); q.addData(text); q.make();
    return q.createSvgTag({ cellSize: cell || 5, margin: 4, scalable: true });
  } catch (e) { return '<div class="mono" style="font-size:14pt">' + esc(text) + '</div>'; }
}
function code128Svg(text) {
  try {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    JsBarcode(svg, text, { format: 'CODE128', displayValue: false, margin: 0, width: 2, height: 70 });
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    return svg.outerHTML;
  } catch (e) { return ''; }
}

/* v2.9.2: 주문서 빌더는 assets/lib/printsheet.js 로 분리(순수 함수 · Node 테스트·미리보기 렌더 공용).
   app.js 의 기존 도우미(esc·포맷·QR/바코드·품목명)를 그대로 넘겨준다. */
function buildPrintSheetHtml(order, items) {
  return buildPrintSheetHtmlLib(order, items, {
    esc, fmtNum, kstDateTimeFull, carrierLabel, itemImage, itemName, itemOption, qrSvg, code128Svg
  });
}

async function printOrderSheet(orderId) {
  try {
    const { order, items } = await fetchOrderWithItems(orderId);
    $('#printRoot').innerHTML = buildPrintSheetHtml(order, items);
    // 인쇄 기록(printed_at 첫 인쇄, last_printed_at/print_count 갱신)
    try {
      const res = await rpc('fc_mark_order_printed', { p_order_id: orderId });
      const target = [...state.pick.orders, ...state.pack.orders, ...state.ready.orders, ...state.done.orders].find((o) => o.order_id === orderId);
      if (target) { target.printed_at = res.printed_at; target.last_printed_at = res.last_printed_at; target.print_count = res.print_count; }
    } catch (e) { console.warn('print mark failed', e); }
    await new Promise((r) => setTimeout(r, 80)); // QR·이미지 렌더 대기
    window.print();
    if (state.view === 'pick') { loadPick().catch(() => {}); }
    if (state.pick.ctx && state.pick.ctx.orderId === orderId) { reloadPickCtx().then(renderPickModal).catch(() => {}); }
    toast('주문서 인쇄 창을 열었습니다 · ' + orderId, 'ok', 2200);
  } catch (err) { toast(err.message || '주문서를 인쇄할 수 없습니다', 'err', 3600); }
}

/* =====================================================================
   4. 재고
   ===================================================================== */
/* v2.11.5: 재고 화면 단순화 — 기본은 【품목 · 재고(카페24) · 바코드 전환】 3칸 + 요약 4개(품목·총 재고·품절·마지막 확인)만 크게.
   [바코드 상세 보기] 토글(localStorage fc_wms_stock_detail_v1, 기본 false)을 켜면 종전 바코드 내부 숫자 10칸을 그대로 보여 준다.
   cafe24_qty · cafe24_qty_synced_at 은 v_fc_item_stock 끝에 붙은 읽기 전용 스냅샷(DB 018 · fixcon-sync 0.8.5/0.8.6 가 카페24 GET 로만 갱신 · 값이 바뀐 품목만).
   v2.11.6(0.8.6): 동기화는 수동 전용 — [신상품·재고 가져오기] 버튼을 누를 때만 카페24를 확인한다(10분 자동 주기 없음). */
const STOCK_DETAIL_KEY = 'fc_wms_stock_detail_v1';
function loadStockDetailPref() { try { return localStorage.getItem(STOCK_DETAIL_KEY) === '1'; } catch (e) { return false; } }
function saveStockDetailPref(on) { try { localStorage.setItem(STOCK_DETAIL_KEY, on ? '1' : '0'); } catch (e) {} }
function initStockDetailToggle() {
  state.stockDetail = loadStockDetailPref();
  const el = $('#stockDetailToggle');
  if (el) el.checked = !!state.stockDetail;
}
function stockCafe24QtyHtml(s) {
  const q = s.cafe24_qty;
  if (q == null) return '<span class="stk-qty is-null" title="카페24에서 이 품목을 찾지 못했어요 (미연동)">미연동</span>';
  const n = Number(q) || 0;
  if (n === 0) return '<span class="stk-qty is-zero" title="카페24 재고 0 — 품절">0</span>';
  return '<span class="stk-qty">' + fmtNum(n) + '</span>';
}
async function loadStock() {
  if (!state.stockView.length) await refreshCoreStock();
  ensureStockAuditPanel();
  renderStock();
  loadAuditPending();
  // v2.11.6: 마지막 확인 시각은 서버 메모리 상태(GET /wms/catalog/status · DB 조회 없음)에서 읽는다 — 실패해도 화면은 그대로
  loadCatalogStatus().then((st) => { if (st && state.view === 'stock') renderStock(); }).catch(() => {});
}
function ensureStockAuditPanel() {
  if ($('#stockAuditPending')) return;
  const view = $('#view-stock');
  const div = document.createElement('div');
  div.className = 'warn-box'; div.id = 'stockAuditPending'; div.hidden = true; div.style.marginTop = '12px';
  view.appendChild(div);
}
/* 재고 탭 공통 필터(접두어 제외) — 접두어 드롭다운 옵션 계산에도 쓴다. */
function stockBaseFiltered() {
  const f = state.stock;
  const q = (f.search || '').trim();
  const catSel = deepestSelected(f);
  return state.stockView.filter((s) => {
    if (!itemMatchesCategory(s, catSel, state.catIndex)) return false;
    if (f.part && s.part_group !== f.part) return false;
    if (f.migration && s.migration_status !== f.migration) return false;
    // v2.11.5: 기본(단순) 화면은 눈에 보이는 카페24 재고 기준, 상세 화면은 종전 바코드 실물 기준
    if (f.onlyStock) {
      const has = state.stockDetail ? ((s.physical_qty || 0) > 0 || (s.available_qty || 0) > 0) : (s.cafe24_qty != null && Number(s.cafe24_qty) > 0);
      if (!has) return false;
    }
    // 공용 스마트 검색: 공백 토큰 순서 무관 + 띄어쓰기 무관(SKU·품목명·상품명·옵션·모델·분류경로)
    if (q && !matchesStockItem(s, q)) return false;
    return true;
  }).sort((a, b) => a.sku.localeCompare(b.sku));
}
function stockFiltered() {
  // v2.10.2: 이름 접두어((정) (정-인증) (카) …) 필터도 적용
  return stockBaseFiltered().filter((s) => matchesNamePrefix(s, state.stock.prefix));
}
function downloadStockExcel() {
  if (typeof XLSX === 'undefined') { toast('엑셀 라이브러리를 불러오지 못했습니다', 'err', 3600); return; }
  const rows = stockFiltered();
  if (!rows.length) { toast('내려받을 재고가 없습니다', 'err'); return; }
  try {
    const wb = buildStockExcelWorkbook(XLSX, rows, state.catIndex, { formatTime: kstDateTimeFull });
    const name = stockExcelFileName(todayKst());
    XLSX.writeFile(wb, name);
    toast('재고 엑셀을 저장했습니다 · ' + rows.length + '개 품목 · ' + name, 'ok', 3600);
  } catch (err) { toast('재고 엑셀을 만들지 못했습니다: ' + ((err && err.message) || ''), 'err', 4200); }
}
/* v2.11.4: [신상품 가져오기] → v2.11.5 [신상품·재고 가져오기] — fixcon-sync POST /wms/catalog/sync 로
   카페24 신상품·신규 옵션과 실제 재고 수량(fc_items.cafe24_qty 스냅샷)을 지금 바로 가져온다.
   서버는 카페24 GET 읽기 전용 + fc_items insert-only(기존 행은 cafe24_qty·cafe24_qty_synced_at 스냅샷만 갱신).
   v2.11.6(0.8.6): 수동 전용 — 자동 주기는 OFF 라서 이 버튼을 누를 때만 확인한다. 값이 바뀐 품목만 서버가 UPDATE 한다. */
/* v2.11.6: 마지막 확인 시각 — 서버 메모리 상태(DB 조회 없음 · 권한은 활성 계정이면 충분)에서 읽는다. */
async function loadCatalogStatus() {
  try {
    const res = await api('/wms/catalog/status', { method: 'GET' });
    if (res && res.ok) { state.catalogStatus = res; return res; }
  } catch (e) { /* 상태 조회 실패는 재고 화면을 막지 않는다 */ }
  return null;
}
async function syncCatalogNow() {
  const btn = $('#btnCatalogSync');
  if (btn && btn.disabled) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '가져오는 중...'; }
  try {
    const res = await api('/wms/catalog/sync', { method: 'POST' });
    if (res && res.already_running) {
      toast('지금 신상품을 확인 중이에요. 잠시 후 다시 눌러 주세요.', '', 3400);
      return;
    }
    if (res && res.ok === false) {
      toast('신상품 확인 실패 — ' + ((res && res.error) || '잠시 후 다시 시도해 주세요'), 'err', 4600);
      return;
    }
    // v2.11.6: 방금 확인한 시각(ran_at)을 서버 last_run 으로 반영 — 상세/요약의 '마지막 확인' 이 바로 바뀐다
    if (res && res.ok && res.ran_at) {
      state.catalogStatus = Object.assign({}, state.catalogStatus || {}, { ok: true, running: false, auto_enabled: false, manual_only: true, last_run: res.ran_at });
    }
    const added = Math.max(0, Number(res && res.added) || 0);
    const changed = Math.max(0, Number(res && res.qty_changed) || 0);
    const checked = Math.max(0, Number((res && (res.existing != null ? res.existing : res.variants)) || 0));
    if (added > 0) {
      toast('신상품 ' + added + '개 추가, 재고 ' + changed + '개 갱신했어요!', 'ok', 4200);
      try { await loadCore(); } catch (e) { await refreshCoreStock(); }
      await loadStock();
    } else if (changed > 0) {
      toast('재고 수량 ' + changed + '개 최신화했어요! (신상품 없음)', 'ok', 4200);
      await refreshCoreStock();
      await loadStock();
    } else {
      toast('모두 최신이에요! (전체 ' + checked + '개 확인)', 'ok', 3400);
      renderStock();  // v2.11.6: 값은 그대로라도 '마지막 확인' 시각은 갱신해서 보여 준다
    }
  } catch (err) {
    toast((err && err.message) || '신상품을 가져오지 못했습니다', 'err', 4200);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label || '신상품·재고 가져오기'; }
  }
}
function renderStock() {
  renderPrefixSelect('stockPrefix', state.stock, stockBaseFiltered());
  const rows = stockFiltered();
  const detail = !!state.stockDetail;
  const sum = rows.reduce((a, s) => {
    a.physical += s.physical_qty || 0; a.available += s.available_qty || 0; a.reserved += s.reserved_qty || 0;
    a.boxed += s.boxed_qty || 0; a.unlabeled += s.unlabeled_qty || 0; a.discarded += s.discarded_qty || 0; a.inStock += s.in_stock_qty || 0;
    if (s.cafe24_qty != null) { const q = Number(s.cafe24_qty) || 0; a.cafe24 += q; a.cafe24Known += 1; if (q === 0) a.soldout += 1; }
    if (s.cafe24_qty_synced_at && (!a.syncedAt || s.cafe24_qty_synced_at > a.syncedAt)) a.syncedAt = s.cafe24_qty_synced_at;
    return a;
  }, { physical: 0, available: 0, reserved: 0, boxed: 0, unlabeled: 0, discarded: 0, inStock: 0, cafe24: 0, cafe24Known: 0, soldout: 0, syncedAt: '' });
  const stats = $('#stockStats');
  if (stats) {
    const cell = (label, val) => '<div class="stat"><b>' + fmtNum(val) + '</b><span>' + label + '</span></div>';
    if (detail) {
      // 바코드 상세 보기 ON — 종전 8개 숫자 그대로
      stats.classList.remove('is-simple');
      stats.innerHTML = cell('품목', rows.length) + cell('총 실물', sum.physical) + cell('가용', sum.available) + cell('예약', sum.reserved) +
        cell('박스 작업중', sum.boxed) + cell('창고재고', sum.inStock) + cell('미부착', sum.unlabeled) + cell('폐기', sum.discarded);
    } else {
      // 기본(단순) — 품목 · 총 재고(카페24 기준) · 품절 · 마지막 확인 4개만 크게
      // v2.11.6: '마지막 확인' = 서버 last_run(버튼을 눌러 확인한 시각), 없으면 값이 마지막으로 바뀐 시각(cafe24_qty_synced_at 최신)
      stats.classList.add('is-simple');
      const lastCheck = (state.catalogStatus && state.catalogStatus.last_run) || sum.syncedAt;
      const synced = lastCheck ? kstDateTime(lastCheck) : '—';
      const syncedTip = '마지막 확인 ' + (lastCheck ? kstDateTimeFull(lastCheck) : '아직 없음')
        + ' · 재고 값이 바뀐 마지막 시각 ' + (sum.syncedAt ? kstDateTimeFull(sum.syncedAt) : '아직 없음')
        + ' · [신상품·재고 가져오기] 버튼을 누를 때만 카페24를 확인합니다';
      stats.innerHTML =
        '<div class="stat"><b>' + fmtNum(rows.length) + '</b><span>품목</span></div>' +
        '<div class="stat stat-cafe24"><b>' + fmtNum(sum.cafe24) + '</b><span>총 재고 (카페24 기준)</span></div>' +
        '<div class="stat' + (sum.soldout ? ' warn' : '') + '"><b>' + fmtNum(sum.soldout) + '</b><span>품절</span></div>' +
        '<div class="stat stat-synced" title="' + esc(syncedTip) + '"><b>' + esc(synced) + '</b><span>마지막 확인</span></div>';
    }
  }
  const pageSize = 80;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.stock.page = Math.min(Math.max(1, state.stock.page), pages);
  const pageRows = rows.slice((state.stock.page - 1) * pageSize, state.stock.page * pageSize);
  const tbl = $('#stockTable');
  if (!tbl) return;
  const migCls = (s) => s.migration_status === 'CONVERTED' ? 'ok' : s.migration_status === 'LABELING' ? 'blue' : s.migration_status === 'AUDITED' ? 'warn' : 'gray';
  const itemCell = (s) => '<td><div style="display:flex;gap:8px;align-items:center">' + thumbHtml(s.sku) +
          '<div style="min-width:0"><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div>' +
          '<div class="dim small mono">' + esc(s.sku) + (s.option_name ? ' · ' + esc(s.option_name) : '') + ' · ' + esc(s.model || '') + (s.part_group ? ' / ' + esc(s.part_group) : '') + '</div></div></div></td>';
  if (!detail) {
    // 기본(단순) — 【품목 | 재고 (카페24) | 바코드 전환】 3칸만. 재고 숫자는 크고 굵게, 0 이면 품절 빨강, null 이면 미연동.
    tbl.classList.add('stock-simple');
    tbl.innerHTML = '<thead><tr><th>품목</th><th class="stk-qty-col">재고 (카페24)</th><th class="stk-conv-col">바코드 전환</th></tr></thead><tbody>' +
      (pageRows.length ? pageRows.map((s) =>
        '<tr data-stock-sku="' + esc(s.sku) + '" style="cursor:pointer">' + itemCell(s) +
        '<td class="mono stk-qty-col">' + stockCafe24QtyHtml(s) + '</td>' +
        '<td class="stk-conv-col"><span class="badge ' + migCls(s) + '">' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</span></td></tr>'
      ).join('') : '<tr><td colspan="3" class="dim">조건에 맞는 품목이 없습니다.</td></tr>') + '</tbody>';
  } else {
    // 바코드 상세 보기 ON — 종전 10칸 그대로(가용 · 예약 · 박스 · 총 실물 · 창고 · 미부착 · 폐기 · 전환 · 카페24 push)
    tbl.classList.remove('stock-simple');
    tbl.innerHTML = '<thead><tr><th>품목</th><th>가용</th><th>예약</th><th>박스</th><th>총 실물</th><th>창고</th><th>미부착</th><th>폐기</th><th>전환</th><th>카페24 push</th></tr></thead><tbody>' +
      (pageRows.length ? pageRows.map((s) => {
        const mcls = migCls(s);
        return '<tr data-stock-sku="' + esc(s.sku) + '" style="cursor:pointer">' + itemCell(s) +
          '<td class="mono"><b>' + fmtNum(s.available_qty) + '</b></td><td class="mono">' + fmtNum(s.reserved_qty) + '</td><td class="mono">' + fmtNum(s.boxed_qty) + '</td>' +
          '<td class="mono">' + fmtNum(s.physical_qty) + '</td><td class="mono">' + fmtNum(s.in_stock_qty) + '</td><td class="mono">' + fmtNum(s.unlabeled_qty) + '</td><td class="mono">' + fmtNum(s.discarded_qty) + '</td>' +
          '<td><span class="badge ' + mcls + '">' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</span>' + (s.push_locked ? ' <span class="badge warn">잠김</span>' : '') + '</td>' +
          '<td class="mono small">' + (s.last_pushed_qty == null ? '-' : fmtNum(s.last_pushed_qty)) + '</td></tr>';
      }).join('') : '<tr><td colspan="10" class="dim">조건에 맞는 품목이 없습니다.</td></tr>') + '</tbody>';
  }
  const countEl = $('#stockCount');
  if (countEl) {
    const searching = !!(state.stock.search || '').trim();
    countEl.textContent = searching ? (fmtNum(rows.length) + '건') : (fmtNum(rows.length) + '개 품목');
    countEl.classList.toggle('is-hit', searching);
  }
  renderPager($('#stockPager'), state.stock.page, pages, (p) => { state.stock.page = p; renderStock(); });
}
const SERIAL_STATUS_KO = { IN_STOCK: '재고', RESERVED: '피킹됨', SHIPPED: '출고완료', RETURNED: '반품됨', DISCARDED: '폐기', VOID: '무효', PREPRINTED: '예비(미사용)' };
const SERIAL_STATUS_CLS = { IN_STOCK: 'ok', RESERVED: 'blue', SHIPPED: 'gray', RETURNED: 'warn', DISCARDED: 'err', VOID: 'gray', PREPRINTED: 'purple' };

async function openStockDetail(sku) {
  const s = state.stockMap.get(sku);
  if (!s) { toast('품목을 찾을 수 없습니다', 'err'); return; }
  const { data: serials } = await sb.from('fc_serials')
    .select('serial_no,status,origin,label_printed_at,label_attached_at,received_at,last_order_id,last_tracking_no')
    .eq('sku', sku).order('serial_no', { ascending: false }).limit(300);
  const list = serials || [];
  const counts = {};
  list.forEach((x) => { counts[x.status] = (counts[x.status] || 0) + 1; });
  // v2.11.5: 맨 위에 카페24 재고를 크게. 바코드 내부 숫자(가용·박스·총 실물·폐기·카페24 push)와 시리얼 목록은 접힌 <details> 안에 그대로 유지.
  const c24 = s.cafe24_qty;
  const c24Html = c24 == null
    ? '<span class="stk-qty is-null" title="카페24에서 이 품목을 찾지 못했어요 (미연동)">미연동</span>'
    : '<span class="stk-qty' + (Number(c24) === 0 ? ' is-zero' : '') + '">' + fmtNum(c24) + (Number(c24) === 0 ? ' <small>품절</small>' : '') + '</span>';
  const body =
    '<div class="sd-cafe24">' +
      '<div class="sd-cafe24-label">카페24 재고</div>' +
      '<div class="sd-cafe24-qty">' + c24Html + '</div>' +
      '<div class="sd-cafe24-when dim small">마지막 변경 ' + (s.cafe24_qty_synced_at ? esc(kstDateTimeFull(s.cafe24_qty_synced_at)) : '아직 없음') + ' · 수동 확인 (버튼 클릭 시 갱신)</div>' +
    '</div>' +
    '<div style="display:flex;gap:12px;align-items:flex-start">' + thumbHtml(sku, 'lg') +
      '<div class="kv" style="flex:1">' +
      '<div><span>품목</span><b>' + esc(s.display_name || s.product_name) + '</b></div>' +
      '<div><span>SKU</span><b class="mono">' + esc(s.sku) + '</b></div>' +
      '<div><span>옵션</span><b>' + esc(s.option_name || '-') + '</b></div>' +
      '<div><span>분류</span><b>' + esc(s.category_path || '-') + '</b></div>' +
      '</div></div>' +
    '<div style="display:flex;gap:6px;margin:10px 0;flex-wrap:wrap">' +
      (can('can_adjust_stock') ? '<button class="btn primary" type="button" id="sdAdjust">실사 조정</button>' : '') +
      (can('can_adjust_stock') ? '<button class="btn" type="button" id="sdAudit">초기 실사 입력</button>' : '') +
    '</div>' +
    '<details class="sd-inner"><summary>바코드 내부 상세 보기</summary>' +
      '<div class="kv" style="margin-top:8px">' +
      '<div><span>가용 = 미부착 + 창고 − 예약</span><b class="mono">' + fmtNum(s.available_qty) + ' = ' + fmtNum(s.unlabeled_qty) + ' + ' + fmtNum(s.in_stock_qty) + ' − ' + fmtNum(s.reserved_qty) + '</b></div>' +
      '<div><span>박스 작업중 / 총 실물 / 폐기</span><b class="mono">' + fmtNum(s.boxed_qty) + ' / ' + fmtNum(s.physical_qty) + ' / ' + fmtNum(s.discarded_qty) + '</b></div>' +
      '<div><span>카페24 push</span><b>' + (s.last_pushed_qty == null ? '-' : fmtNum(s.last_pushed_qty)) + (s.push_locked ? ' (잠김 · 초기 미전환)' : '') + ' · version ' + esc(s.version) + '</b></div>' +
      '</div>' +
      '<div class="dim small" style="margin:10px 0 6px">시리얼 최근 300개' + (list.length >= 300 ? ' (300개 상한)' : '') + ' · 상태별: ' +
        Object.keys(SERIAL_STATUS_KO).map((k) => k + ' ' + (counts[k] || 0)).join(' · ') + '</div>' +
      '<div class="table-wrap" style="max-height:280px;overflow:auto"><table class="table"><thead><tr><th>고유번호</th><th>상태</th><th>원산지</th><th>라벨 인쇄/부착</th><th>입고일</th><th>최근 송장</th></tr></thead><tbody>' +
      (list.length ? list.map((x) => '<tr><td class="mono">' + esc(x.serial_no) + '</td><td><span class="badge ' + (SERIAL_STATUS_CLS[x.status] || 'gray') + '">' + esc(SERIAL_STATUS_KO[x.status] || x.status) + '</span></td>' +
        '<td class="small">' + esc(x.origin) + '</td><td class="small">' + (x.label_printed_at ? '인쇄' : '미인쇄') + ' / ' + (x.label_attached_at ? '부착' : '미부착') + '</td>' +
        '<td class="small mono">' + esc(kstDate(x.received_at)) + '</td><td class="mono small">' + esc(x.last_tracking_no || '-') + '</td></tr>').join('') : '<tr><td colspan="6" class="dim">시리얼이 아직 없습니다(미부착 버킷 상태).</td></tr>') +
      '</tbody></table></div>' +
    '</details>';
  const ctl = showModal({ title: '재고 상세 · ' + s.sku, wide: true, bodyHtml: body });
  const adjustBtn = $('#sdAdjust', ctl.body); if (adjustBtn) adjustBtn.addEventListener('click', () => { ctl.close(); openStockAdjustModal(sku); });
  const auditBtn = $('#sdAudit', ctl.body); if (auditBtn) auditBtn.addEventListener('click', () => { ctl.close(); openAuditSubmitModal(sku); });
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
   5. 입고·라벨
   ===================================================================== */
function setInboundSubtab(name) {
  state.inboundSubtab = name === 'labels' ? 'labels' : 'in';
  $$('#inboundSubtabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.subtab === state.inboundSubtab));
  $('#sub-inbound').hidden = state.inboundSubtab !== 'in';
  $('#sub-labels').hidden = state.inboundSubtab !== 'labels';
  if (state.inboundSubtab === 'labels') loadLabels().catch((e) => toast(e.message, 'err'));
  else loadInbound().catch((e) => toast(e.message, 'err'));
}
function loadInboundView() {
  return state.inboundSubtab === 'labels' ? loadLabels() : loadInbound();
}

const MIG_KO = { UNLABELED: '미착수', AUDITED: '실사완료', LABELING: '부착중', CONVERTED: '전환완료' };

async function loadInbound() {
  state.loaded.inbound = true;
  await Promise.all([loadInboundItems(), loadInboundRecent()]);
}
function inboundBaseRows() {
  const q = (state.in.search || '').trim().toLowerCase();
  const catSel = deepestSelected(state.in);
  return state.stockView.filter((s) => {
    if (!itemMatchesCategory(s, catSel, state.catIndex)) return false;
    if (q && !(s.sku + ' ' + (s.display_name || '') + ' ' + (s.product_name || '') + ' ' + (s.option_name || '')).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a.sku.localeCompare(b.sku));
}
function inboundFiltered() {
  return inboundBaseRows().filter((s) => matchesNamePrefix(s, state.in.prefix));
}
async function loadInboundItems() { state.in.page = 1; renderInboundItems(); }
function renderInboundItems() {
  const base = inboundBaseRows();
  renderPrefixSelect('inPrefix', state.in, base);
  const rows = base.filter((s) => matchesNamePrefix(s, state.in.prefix));
  const pageSize = 30;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.in.page = Math.min(Math.max(1, state.in.page), pages);
  const pageRows = rows.slice((state.in.page - 1) * pageSize, state.in.page * pageSize);
  const tbl = $('#inItemTable');
  if (!tbl) return;
  tbl.innerHTML = '<thead><tr><th>품목</th><th>SKU</th><th>가용</th><th>미부착</th><th>창고</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) =>
      '<tr data-in-sku="' + esc(s.sku) + '" style="cursor:pointer' + (state.in.selectedSku === s.sku ? ';background:#eaf1fd' : '') + '">' +
      '<td><div style="display:flex;gap:8px;align-items:center">' + thumbHtml(s.sku, 'sm') +
        '<div style="min-width:0"><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div><div class="dim small">' + esc(s.option_name || '') + '</div></div></div></td>' +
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
  const KIND_KO = { RECEIVE: '입고', JIT: '즉석 발급', INITIAL_LOAD: '초기 적재', ADJUST: '조정', RETURN_RESTOCK: '반품 복귀' };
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
    const box = $('#inResult');
    box.hidden = false;
    box.innerHTML = '<b>고유번호 ' + res.qty + '개를 발급했습니다</b> · 접수 #' + res.receipt_id +
      '<div class="serial-list">' + res.serials.map((s) => '<span class="badge ok mono">' + esc(s) + '</span>').join('') + '</div>' +
      '<button class="btn primary small" type="button" id="btnInLabelPrint">라벨 출력 (' + res.qty + '매)</button>';
    $('#btnInLabelPrint').addEventListener('click', async () => {
      const rows = res.serials.map((s) => labelRowFromSerial(s, sku));
      try { await printSerialsFlow(rows, { preset: $('#lblPreset').value || 'ILABEL880', startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'RECEIVE', title: '입고 라벨 · ' + itemName(sku) }); }
      catch (err) { toast(err.message, 'err'); }
    });
    $('#inNote').value = '';
    await refreshCoreStock();
    await Promise.all([loadInboundRecent(), loadInboundItems()]);
  } catch (err) { toast(err.message, 'err', 4000); }
  finally { btn.disabled = false; }
}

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
  const pOpts = {
    preset: o.preset, format: o.format, startSlot: o.startSlot || 1,
    title: o.title || ('고유번호 라벨 · 배치 #' + batchId),
    confirmText: '인쇄 완료 확인',
    lockBoundary: !!o.lockBoundary, boundary: o.lockBoundary ? false : o.boundary,
    pageHeader: o.pageHeader != null ? !!o.pageHeader : undefined,
    preview: !!o.preview, onChange: o.onChange, onClose: o.onClose,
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
  };
  if (o.nextLabel) pOpts.nextLabel = o.nextLabel;
  if (typeof o.onNext === 'function') pOpts.onNext = o.onNext;
  printer.open(rows, pOpts);
}

function labelPreviewRows() {
  return [
    { serial_no: makeSerial('00000097'), sku: 'FCV-EX-001', name: '아이폰 11 액정 모듈 · 순정급 부품 교체용 / 블랙', product: '아이폰 11 액정 모듈 · 순정급 부품 교체용', option: '블랙' },
    { serial_no: makeSerial('00000098'), sku: 'FCV-EX-001', name: '아이폰 11 액정 모듈 · 순정급 부품 교체용 / 블랙', product: '아이폰 11 액정 모듈 · 순정급 부품 교체용', option: '블랙' },
    { serial_no: makeSerial('00000099'), sku: 'FCV-EX-001', name: '아이폰 11 액정 모듈 · 순정급 부품 교체용 / 블랙', product: '아이폰 11 액정 모듈 · 순정급 부품 교체용', option: '블랙' },
    { serial_no: makeSerial('00000100'), sku: 'FCV-EX-002', name: '예시 품목 · 배터리', product: '예시 품목', option: '배터리' },
    { serial_no: makeSerial('00000101'), sku: 'FCV-EX-002', name: '예시 품목 · 배터리', product: '예시 품목', option: '배터리' }
  ];
}
function applyPreviewLabelSettings(info) {
  if (!info) return;
  const lp = $('#lblPreset'); if (lp && info.preset) lp.value = info.preset;
  const ls = $('#lblStart'); if (ls && info.startSlot != null) ls.value = String(info.startSlot);
  const lf = $('#lblFormat'); if (lf && info.format) lf.value = info.format;
}
function openLabelPreview(opts) {
  const o = opts || {};
  const preset = o.preset || ($('#lblPreset') && $('#lblPreset').value) || 'ILABEL880';
  const startSlot = Number(o.startSlot || ($('#lblStart') && $('#lblStart').value) || 1);
  const format = o.format || ($('#lblFormat') && $('#lblFormat').value) || 'qr';
  return printer.open(labelPreviewRows(), {
    preset, startSlot, format, title: '라벨 도면 미리보기 · 칸 선택', preview: true,
    onChange: (info) => applyPreviewLabelSettings(info), onClose: (info) => applyPreviewLabelSettings(info)
  });
}

async function loadLabels() {
  ensureLabelBatchHandlers();
  ensureBulkQueueLoaded();
  ensurePreprintQueueLoaded();
  state.loaded.labels = true;
  await refreshCoreStock();
  await Promise.all([loadUnprinted(), loadBatches(), loadAuditPending()]);
  renderConvProgress(); renderConvTable();
  renderBulkLabels({ sync: true });
  renderBulkQueue();
  renderPreprintTable({ sync: true });
  renderPreprintQueue();
}
const UNPRINTED_MAX = 5000; // v2.10.7: 2000 → 5000 상향(오늘 아침 미출력 2,452개에서 잘리던 것)
async function loadUnprinted() {
  const serials = await fetchAll('fc_serials', 'serial_no,sku,status,received_at,label_printed_at', {
    filter: (q) => q.is('label_printed_at', null).in('status', ['IN_STOCK', 'RESERVED']),
    order: 'serial_no', maxRows: UNPRINTED_MAX, pageSize: 1000
  });
  state.labels.unprintedTruncated = serials.length >= UNPRINTED_MAX; // 상한 도달 시 잘림 안내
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
  if (info) info.textContent = '품목 ' + groups.length + '개 · 미출력 고유번호 ' + total + '개' +
    (state.labels.unprintedTruncated ? ' · 상한 ' + UNPRINTED_MAX + '개 도달 — 이후 잘림(라벨 발행 후 새로고침)' : '');
  if (!groups.length) { wrap.innerHTML = '<div class="dim small">미출력 고유번호가 없습니다.</div>'; return; }
  wrap.innerHTML = groups.slice(0, 400).map((g) => {
    const qty = Math.min(g.serials.length, Math.max(0, Number(state.labels.qty[g.sku] || 0)));
    return '<div class="lbl-group-row" data-unp-sku="' + esc(g.sku) + '">' +
      '<div class="lg-main"><div class="lg-sku">' + esc(g.sku) + ' · 미출력 ' + g.serials.length + '개</div><div class="lg-name">' + esc(g.name) + '</div></div>' +
      '<div class="lg-side"><input class="input mono" type="number" min="0" max="' + g.serials.length + '" value="' + qty + '" data-unp-qty="' + esc(g.sku) + '" aria-label="출력 매수" />' +
      '<button class="btn small ghost" type="button" data-unp-max="' + esc(g.sku) + '">최대</button></div></div>';
  }).join('');
}
function ensureLabelBatchHandlers() {
  if (ensureLabelBatchHandlers.done) return;
  ensureLabelBatchHandlers.done = true;
  const list = $('#batchList');
  if (!list) return;
  list.addEventListener('click', async (e) => {
    const confirmBtn = e.target.closest('[data-batch-confirm]');
    const attachBtn = e.target.closest('[data-batch-attach]');
    const reopenBtn = e.target.closest('[data-batch-reopen]');
    const reprintBtn = e.target.closest('[data-batch-reprint]');
    const pagesBtn = e.target.closest('[data-batch-pages]');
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
        await refreshCoreStock(); await Promise.all([loadBatches(), loadAuditPending()]);
        renderConvProgress(); renderConvTable();
      } else if (reopenBtn) {
        const batchId = Number(reopenBtn.dataset.batchReopen);
        const info = await batchInfoFor(batchId);
        const rows = await batchRowsFor(batchId);
        const isPre = !!(info && info.kind === 'PREPRINTED');
        printer.open(rows, {
          preset: (info && info.preset) || reopenBtn.dataset.preset || 'ILABEL880',
          startSlot: Number((info && info.start_cell) || 1),
          title: '라벨 배치 #' + batchId, confirmText: '인쇄 완료 확인',
          pageHeader: isPre || undefined, boundary: isPre ? false : undefined,
          onConfirm: async () => { await rpc('fc_label_batch_confirm', { p_batch_id: batchId }); toast('인쇄 완료로 기록했습니다', 'ok'); await Promise.all([loadBatches(), loadUnprinted()]); }
        });
      } else if (pagesBtn) {
        // 기존 배치 다시 인쇄(고유번호 새로 만들지 않음 · DB 쓰기 없음) — 열고 페이지를 골라 뽑는다
        const batchId = Number(pagesBtn.dataset.batchPages);
        const info = await batchInfoFor(batchId);
        const rows = await batchRowsFor(batchId);
        if (!rows.length) { toast('배치 #' + batchId + '의 고유번호가 없습니다', 'err'); return; }
        const isPre = !!(info && info.kind === 'PREPRINTED');
        printer.open(rows, {
          preset: (info && info.preset) || pagesBtn.dataset.preset || 'ILABEL880',
          startSlot: Number((info && info.start_cell) || 1),
          title: '라벨 배치 #' + batchId + ' 다시 인쇄 · 페이지 선택',
          pageHeader: isPre || undefined, boundary: isPre ? false : undefined
        });
      } else if (reprintBtn) {
        const batchId = Number(reprintBtn.dataset.batchReprint);
        const info = await batchInfoFor(batchId);
        const rows = await batchRowsFor(batchId);
        const isPre = !!(info && info.kind === 'PREPRINTED');
        await printSerialsFlow(rows, { preset: reprintBtn.dataset.preset || $('#lblPreset').value, kind: 'REPRINT', title: '재출력 (원 배치 #' + batchId + ')', pageHeader: isPre || undefined, boundary: isPre ? false : undefined });
      }
    } catch (err) { toast(err.message, 'err', 3800); if (confirmBtn) confirmBtn.disabled = false; if (attachBtn) attachBtn.disabled = false; }
  });
}
async function batchRowsFor(batchId) {
  const { data } = await sb.from('fc_label_batch_serials').select('serial_no,sku,cell_no').eq('batch_id', batchId).order('cell_no', { ascending: true });
  return (data || []).map((r) => labelRowFromSerial(r.serial_no, r.sku));
}
async function batchInfoFor(batchId) {
  const cached = (state.labels.batches || []).find((b) => Number(b.batch_id) === Number(batchId));
  if (cached && cached.start_cell != null) return cached;
  try {
    const { data } = await sb.from('fc_label_batches').select('batch_id,preset,start_cell,cell_count,status,kind').eq('batch_id', batchId).maybeSingle();
    return data || null;
  } catch (e) { return null; }
}
async function loadBatches() {
  const { data: batches } = await sb.from('fc_label_batches').select('*').order('batch_id', { ascending: false }).limit(12);
  const list = batches || [];
  state.labels.batches = list;
  // v2.10.7: 아무 데서도 읽지 않던 fc_label_batch_serials .limit(1000) 조회와 state.labels.batchRows 제거
  //   (배치 행은 열 때마다 batchRowsFor(batchId) 로 그 배치만 불러온다)
  renderBatches();
  await syncQueueStatuses();
  try { await syncPreprintQueueStatuses(); } catch (e) {}
}
const BATCH_KIND_KO = { RECEIVE: '입고', INITIAL_BULK: '초기 벌크', JIT: '즉석 발급', REPRINT: '재출력', PREPRINTED: '예비 스티커' };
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
    if (b.status === 'PRINTED' && b.kind !== 'PREPRINTED') actions.push('<button class="btn small primary" type="button" data-batch-attach="' + b.batch_id + '">부착 완료</button>');
    if (b.status === 'PRINTED' || b.status === 'ATTACHED') actions.push('<button class="btn small" type="button" data-batch-pages="' + b.batch_id + '" data-preset="' + esc(b.preset) + '" title="고유번호를 새로 만들지 않고 기존 배치를 열어 특정 페이지만 다시 뽑습니다">페이지 골라 재인쇄</button>');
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
    unlabeled += s.unlabeled_qty || 0; inStock += s.in_stock_qty || 0;
    if (s.push_locked) locked += 1;
  });
  const cell = (label, val, cls) => '<div class="stat ' + (cls || '') + '"><b>' + val + '</b><span>' + label + '</span></div>';
  wrap.innerHTML = cell('전체 품목', fmtNum(sv.length)) + cell('미착수 UNLABELED', fmtNum(counts.UNLABELED || 0), counts.UNLABELED ? 'warn' : '') +
    cell('실사완료 AUDITED', fmtNum(counts.AUDITED || 0)) + cell('부착중 LABELING', fmtNum(counts.LABELING || 0)) +
    cell('전환완료 CONVERTED', fmtNum(counts.CONVERTED || 0), 'ok') + cell('미부착 잔여 수량', fmtNum(unlabeled), unlabeled ? 'warn' : 'ok') +
    cell('창고재고 시리얼', fmtNum(inStock)) + cell('push 잠금 품목', fmtNum(locked));
  const info = $('#convInfo');
  if (info) info.textContent = '품목 실사 → 라벨 발행 → 부착 완료 순서로 전환합니다 (미부착 0 + 부착 안 된 시리얼 0 이면 CONVERTED)';
}
function convRows() {
  const f = state.labels.convFilter;
  const q = (state.labels.convSearch || '').trim();
  let rows = state.stockView.filter((s) => {
    if (f === 'todo') return s.migration_status !== 'CONVERTED' && ((s.unlabeled_qty || 0) > 0 || ['UNLABELED', 'AUDITED', 'LABELING'].includes(s.migration_status));
    if (f === 'unlabeled') return (s.unlabeled_qty || 0) > 0;
    return true;
  });
  if (q) rows = rows.filter((s) => matchesStockItem(s, q));
  return rows;
}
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
        '<td><div style="display:flex;gap:8px;align-items:center">' + thumbHtml(s.sku, 'sm') +
        '<div style="min-width:0"><div class="mono small">' + esc(s.sku) + '</div><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div></div></div></td>' +
        '<td><span class="badge ' + mcls + '">' + esc(MIG_KO[s.migration_status] || s.migration_status) + '</span></td>' +
        '<td class="mono">' + fmtNum(s.unlabeled_qty) + '</td><td class="mono">' + fmtNum(s.in_stock_qty) + '</td><td class="mono">' + fmtNum(s.boxed_qty) + '</td>' +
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
  if (!window.__auditHandlersBound) {
    window.__auditHandlersBound = true;
    document.addEventListener('click', async (e) => {
      const ap = e.target.closest('[data-audit-approve]');
      const rj = e.target.closest('[data-audit-reject]');
      if (ap) {
        formModal({
          title: '초기 실사 차액 승인', sub: '확인 문구를 그대로 입력해야 승인됩니다: 초기실사 승인',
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
          toast('실사 기록을 반려했습니다', 'ok'); await loadAuditPending();
        } catch (err) { toast(err.message, 'err'); }
      }
    });
  }
}

/* ---------- 재고 일괄 라벨 발급·인쇄 ([입고·라벨] → [라벨 인쇄 · 초기 전환] 맨 위 패널) ---------- */
const BULK_PAGE_SIZE = 40;
const BULK_QUEUE_KEY = 'fixcon.bulk.queue.v1';
const BULK_SPLIT_KEY = 'fixcon.bulk.split.v1';
let bulkQueueLoaded = false;
function bulkPreset() {
  const id = ($('#lblPreset') && $('#lblPreset').value) || 'ILABEL880';
  return getPreset(id);
}
function readSavedSplit() {
  try {
    const v = Number(localStorage.getItem(BULK_SPLIT_KEY));
    return BULK_SPLIT_OPTIONS.includes(v) ? v : BULK_SPLIT_DEFAULT;
  } catch (e) { return BULK_SPLIT_DEFAULT; }
}
function bulkSplitQty() {
  const sel = $('#bulkSplitUnit');
  if (sel && sel.value) return clampSplitQty(sel.value);
  return clampSplitQty(state.bulk.splitQty || BULK_SPLIT_DEFAULT);
}
/* 라벨 인쇄기 설정(fixcon.label.set.v1)에 저장된 "경계 칸 포함"(기본 ON). */
function savedBoundarySetting() {
  try {
    const s = JSON.parse(localStorage.getItem('fixcon.label.set.v1') || '{}');
    return !(s && s.boundary === false);
  } catch (e) { return true; }
}
function loadBulkQueue() {
  try {
    const raw = JSON.parse(localStorage.getItem(BULK_QUEUE_KEY) || 'null');
    state.bulk.queue = (raw && Array.isArray(raw.batches) && raw.batches.length) ? raw : null;
  } catch (e) { state.bulk.queue = null; }
  state.bulk.splitQty = readSavedSplit();
  const sel = $('#bulkSplitUnit');
  if (sel) sel.value = String(state.bulk.splitQty);
  return state.bulk.queue;
}
function ensureBulkQueueLoaded() {
  if (bulkQueueLoaded) return;
  bulkQueueLoaded = true;
  loadBulkQueue();
}
function saveBulkQueue() {
  try {
    if (state.bulk.queue) localStorage.setItem(BULK_QUEUE_KEY, JSON.stringify(state.bulk.queue));
    else localStorage.removeItem(BULK_QUEUE_KEY);
  } catch (e) {}
}
function bulkFilteredRows() { return bulkFilterRows(state.stockView, state.bulk, state.catIndex); }
function bulkRow(sku) { return state.stockMap.get(sku) || null; }
function pruneBulkSelection(rows) {
  // 현재 필터에 없거나 미부착 수량이 0이 된 품목은 선택에서 뺀다.
  const ok = new Set(rows.filter((r) => (r.unlabeled_qty || 0) > 0).map((r) => r.sku));
  Array.from(state.bulk.selected).forEach((sku) => { if (!ok.has(sku)) state.bulk.selected.delete(sku); });
}
function bulkQtyFor(sku) {
  const r = bulkRow(sku); if (!r) return 0;
  const raw = state.bulk.qty[sku] != null ? state.bulk.qty[sku] : r.unlabeled_qty;
  const v = clampIssueQty(raw, r.unlabeled_qty);
  state.bulk.qty[sku] = v;
  return v;
}
function syncBulkFilterInputs() {
  renderCategoryCascade('bulk', state.bulk);
  const s = $('#bulkSearch'); if (s && document.activeElement !== s) s.value = state.bulk.search || '';
  const cb = $('#bulkSearchClear'); if (cb) cb.hidden = !(s && s.value);
  const c = $('#bulkOnlyUnlabeled'); if (c) c.checked = !!state.bulk.onlyUnlabeled;
}
function updateBulkSummary() {
  const el = $('#bulkSummary');
  const btn = $('#btnBulkIssue');
  const note = $('#bulkGuardNote');
  const rows = bulkFilteredRows();
  const preset = bulkPreset();
  const sum = bulkSummary(rows, state.bulk.selected, state.bulk.qty, preset);
  const name = presetShortName(preset);
  if (el) el.textContent = '선택 ' + fmtNum(sum.count) + '품목 · 총 ' + fmtNum(sum.total) + '장 (' + name + ' 기준 약 ' + fmtNum(sum.pages) + '페이지)';
  let msg = '', cls = '';
  let plan = null;
  if (sum.queueMode) {
    const splitQty = bulkSplitQty();
    plan = splitBulkQueue(sum.items, { maxQty: splitQty, maxItems: BULK_MAX_ITEMS, preset, boundary: savedBoundarySetting() });
    msg = '총 ' + fmtNum(sum.total) + '장(' + fmtNum(sum.count) + '품목) — 한 번에 최대 ' + fmtNum(BULK_HARD_MAX) + '장·' + fmtNum(BULK_MAX_ITEMS) + '품목을 넘어 분할 단위 ' + fmtNum(splitQty) + '장 기준 ' + fmtNum(plan.length) + '개 배치 대기 큐로 자동 분할합니다. 버튼을 누르면 바로 발급하지 않고 배치 카드가 만들어지며, [이 배치 발급 + 미리보기]로 배치 1부터 차례로 발급·인쇄합니다.';
    cls = 'warn';
  } else if (sum.overConfirm) {
    msg = '총 ' + fmtNum(sum.total) + '장(' + name + ' 기준 약 ' + fmtNum(sum.pages) + '페이지) — 1,000장을 넘어서 발급 버튼을 누르면 한 번 더 확인합니다. 한 번에 최대 ' + fmtNum(BULK_HARD_MAX) + '장까지 가능합니다. 더 잘게 나누려면 분할 단위를 고르고 2,000장을 넘겨 선택하세요.'; cls = 'warn';
  } else if (sum.overPage) {
    msg = '총 ' + fmtNum(sum.total) + '장 — ' + name + ' 1페이지(' + fmtNum(sum.perPage) + '칸)를 넘어 약 ' + fmtNum(sum.pages) + '페이지로 인쇄됩니다.'; cls = 'info';
  }
  if (note) { note.hidden = !msg; note.className = 'bulk-guard ' + (cls || 'info'); note.textContent = msg; }
  if (btn) {
    btn.disabled = !sum.actionable || !!state.bulk.issuing;
    btn.textContent = sum.queueMode
      ? ('자동으로 배치 나누어 발급·인쇄 (' + fmtNum(plan ? plan.length : 0) + '개 배치)')
      : '선택분 일괄 발급 + 라벨 미리보기';
    btn.classList.toggle('queue-mode', !!sum.queueMode);
  }
  return sum;
}
function renderBulkLabels(opts) {
  const o = opts || {};
  const tbl = $('#bulkLabelTable');
  if (!tbl) return;
  if (o.sync) syncBulkFilterInputs();
  renderPrefixSelect('bulkPrefix', state.bulk, bulkFilterRows(state.stockView, { ...state.bulk, prefix: '' }, state.catIndex));
  const rows = bulkFilteredRows();
  pruneBulkSelection(rows);
  const totalUnlabeled = rows.reduce((a, s) => a + (s.unlabeled_qty || 0), 0);
  const countEl = $('#bulkListCount');
  if (countEl) countEl.textContent = fmtNum(rows.length) + '품목 · 미부착 ' + fmtNum(totalUnlabeled) + '개';
  const pages = Math.max(1, Math.ceil(rows.length / BULK_PAGE_SIZE));
  state.bulk.page = Math.min(Math.max(1, state.bulk.page), pages);
  const pageRows = rows.slice((state.bulk.page - 1) * BULK_PAGE_SIZE, state.bulk.page * BULK_PAGE_SIZE);
  tbl.innerHTML = '<thead><tr><th style="width:40px">선택</th><th style="width:52px">사진</th><th>SKU</th><th>품목명 · 옵션</th><th>총 재고</th><th>미부착</th><th>발급 매수</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) => {
      const unl = s.unlabeled_qty || 0;
      const checked = unl > 0 && state.bulk.selected.has(s.sku);
      const q = clampIssueQty(state.bulk.qty[s.sku] != null ? state.bulk.qty[s.sku] : unl, unl);
      const dis = unl <= 0 ? ' disabled' : '';
      return '<tr data-bulk-sku="' + esc(s.sku) + '"' + (checked ? ' class="bulk-row-on"' : '') + '>' +
        '<td><input type="checkbox" data-bulk-check="' + esc(s.sku) + '"' + (checked ? ' checked' : '') + dis + ' aria-label="' + esc(s.sku) + ' 선택" /></td>' +
        '<td>' + thumbHtml(s.sku, 'sm') + '</td>' +
        '<td class="mono small">' + esc(s.sku) + '</td>' +
        '<td><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div><div class="dim small">' + esc(s.option_name || '') + '</div></td>' +
        '<td class="mono">' + fmtNum(s.physical_qty) + '</td>' +
        '<td class="mono"><b>' + fmtNum(unl) + '</b></td>' +
        '<td><input class="input mono bulk-qty" type="number" min="0" max="' + unl + '" step="1" value="' + q + '" data-bulk-qty="' + esc(s.sku) + '"' + dis + ' aria-label="' + esc(s.sku) + ' 발급 매수" /></td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="7" class="dim">조건에 맞는 품목이 없습니다. 분류를 넓히거나 “미부착 수량 있는 품목만”을 해제해 보세요.</td></tr>') +
    '</tbody>';
  renderPager($('#bulkPager'), state.bulk.page, pages, (p) => { state.bulk.page = p; renderBulkLabels(); });
  updateBulkSummary();
}
function syncBulkRowSelection(inp, v) {
  const sku = inp.dataset.bulkQty;
  if (v > 0) state.bulk.selected.add(sku); else state.bulk.selected.delete(sku);
  const tr = inp.closest('tr');
  const cb = tr && tr.querySelector('[data-bulk-check]');
  if (cb) cb.checked = v > 0;
  if (tr) tr.classList.toggle('bulk-row-on', v > 0);
  updateBulkSummary();
}
function bulkConfirmModal(sum, presetName) {
  return new Promise((resolve) => {
    let decided = false;
    const body = '<div class="bulk-confirm-body">' +
      '<p>총 <b>' + fmtNum(sum.total) + '장</b>(' + fmtNum(sum.count) + '품목)을 한 번에 발급합니다. ' + esc(presetName) + ' 기준 약 <b>' + fmtNum(sum.pages) + '페이지</b>를 인쇄하게 됩니다.</p>' +
      '<p class="dim small">한 번에 최대 <b>' + fmtNum(BULK_HARD_MAX) + '장</b>까지 안전하게 발급할 수 있습니다. ' + fmtNum(BULK_HARD_MAX) + '장을 넘거나 ' + fmtNum(BULK_MAX_ITEMS) + '품목을 넘으면 나눠서 진행해야 합니다. 발급 즉시 이 화면의 [미출력 고유번호]에 반영되고 라벨 도면 미리보기가 열립니다.</p>' +
      '</div>' +
      '<div class="form-actions"><button class="btn primary" type="button" id="bulkConfirmOk">발급 계속</button><button class="btn ghost" type="button" id="bulkConfirmCancel">취소</button></div>';
    const ctl = showModal({ title: '1,000장 초과 일괄 발급 확인', sub: '한 번 더 확인해 주세요', bodyHtml: body, narrow: true,
      onClose: () => { if (!decided) resolve(false); } });
    $('#bulkConfirmOk', ctl.modal).addEventListener('click', () => { decided = true; ctl.close(); resolve(true); });
    $('#bulkConfirmCancel', ctl.modal).addEventListener('click', () => { decided = true; ctl.close(); resolve(false); });
  });
}
/* ---------- 대량 인쇄 대기 큐 (2,000장·500품목 초과 시 자동 분할) ---------- */
function bulkQueueStatusKo(st) { return st === 'printed' ? '인쇄 완료' : st === 'issued' ? '발급됨' : st === 'failed' ? '발급 실패' : '대기'; }
function bulkQueueStatusCls(st) { return st === 'printed' ? 'ok' : st === 'issued' ? 'warn' : st === 'failed' ? 'err' : 'gray'; }
function nextPendingQueueBatch(afterIndex) {
  const q = state.bulk.queue; if (!q) return null;
  return q.batches.find((x) => x.index > (afterIndex || 0) && (x.status === 'pending' || x.status === 'failed')) || null;
}
function renderBulkQueue() {
  const panel = $('#bulkQueuePanel');
  const list = $('#bulkQueueList');
  if (!panel || !list) return;
  const q = state.bulk.queue;
  if (!q || !Array.isArray(q.batches) || !q.batches.length) { panel.hidden = true; list.innerHTML = ''; return; }
  panel.hidden = false;
  const preset = getPreset(q.preset);
  const done = q.batches.filter((b) => b.status === 'printed').length;
  const issued = q.batches.filter((b) => b.status === 'issued').length;
  const pending = q.batches.filter((b) => b.status === 'pending' || b.status === 'failed').length;
  const info = $('#bulkQueueInfo');
  if (info) {
    info.textContent = '총 ' + fmtNum(q.totalQty) + '장 · ' + fmtNum(q.totalItems) + '품목 → ' + q.batches.length + '개 배치 · ' +
      presetShortName(preset) + ' · 분할 ' + fmtNum(q.splitQty) + '장 · 인쇄 완료 ' + done + ' / 발급됨 ' + issued + ' / 대기 ' + pending;
  }
  const hint = $('#bulkQueueHint');
  if (hint) {
    hint.hidden = false;
    if (done === q.batches.length) hint.textContent = '대량 인쇄 큐를 모두 마쳤습니다. 이미 발급된 고유번호는 [최근 라벨 배치]에서 언제든 페이지를 골라 다시 뽑을 수 있습니다.';
    else hint.textContent = '대기 중인 배치는 아직 발급하지 않았습니다. [이 배치 발급 + 미리보기]를 누르면 그 배치만 한 트랜잭션으로 발급되고 라벨 미리보기가 열립니다(배치마다 최대 2,000장·500품목). 미리보기 위 [인쇄 완료 → 다음 배치 열기]로 이어서 진행하세요.';
  }
  list.innerHTML = q.batches.map((b) => {
    const names = b.items.slice(0, 4).map((x) => x.sku + ' ' + x.qty + '개' + (x.parts ? ' (' + x.part + '/' + x.parts + ')' : '')).join(' · ');
    const more = b.items.length > 4 ? ' 외 ' + (b.items.length - 4) + '품목' : '';
    let actions = '';
    if (b.status === 'pending' || b.status === 'failed') {
      actions = '<button class="btn small primary" type="button" data-queue-issue="' + b.index + '"' + (state.bulk.issuing ? ' disabled' : '') + '>' + (b.status === 'failed' ? '다시 시도 · 이 배치 발급 + 미리보기' : '이 배치 발급 + 미리보기') + '</button>';
    } else if (b.status === 'issued') {
      actions = '<button class="btn small primary" type="button" data-queue-open="' + b.index + '">미리보기 열기</button>';
    } else if (b.status === 'printed') {
      actions = '<button class="btn small" type="button" data-queue-open="' + b.index + '">다시 열기 · 페이지 선택</button>';
    }
    return '<div class="queue-card st-' + esc(b.status || 'pending') + '" data-queue-idx="' + b.index + '">' +
      '<div class="qc-main">' +
        '<div class="qc-title"><b>배치 ' + b.index + ' / ' + q.batches.length + '</b>' +
          '<span class="badge ' + bulkQueueStatusCls(b.status) + '">' + esc(bulkQueueStatusKo(b.status)) + '</span>' +
          (b.batchId ? ' <span class="dim small mono">배치 #' + b.batchId + '</span>' : '') + '</div>' +
        '<div class="qc-meta">' + fmtNum(b.itemCount) + '품목 · ' + fmtNum(b.total) + '장 · ' + esc(presetShortName(preset)) + ' 약 ' + fmtNum(b.pages) + '쪽 · 시작 칸 ' + (b.startCell || 1) + '</div>' +
        '<div class="qc-items">' + esc(names + more) + '</div>' +
        (b.error ? '<div class="qc-error">' + esc(b.error) + '</div>' : '') +
      '</div>' +
      '<div class="qc-actions">' + actions + '</div>' +
    '</div>';
  }).join('');
}
function rebuildQueueWithItems(q, items, splitQty) {
  const preset = getPreset(q.preset);
  const raw = splitBulkQueue(items, { maxQty: splitQty, maxItems: BULK_MAX_ITEMS, preset, boundary: q.boundary !== false });
  if (!raw.length) return false;
  q.splitQty = splitQty;
  q.batches = raw.map((b, i) => ({
    index: b.index, items: b.items, total: b.total, itemCount: b.itemCount, pages: b.pages,
    status: 'pending', batchId: null, requestKey: newBulkRequestKey(), error: '',
    startCell: i === 0 ? Math.max(1, Number(q.startCell || 1)) : 1
  }));
  saveBulkQueue();
  renderBulkQueue();
  return true;
}
function buildBulkQueueFromSelection() {
  const preset = bulkPreset();
  const sum = bulkSummary(bulkFilteredRows(), state.bulk.selected, state.bulk.qty, preset);
  if (!sum.count || sum.total <= 0) { toast('발급할 품목을 체크하고 매수를 1 이상 넣으세요', 'err'); return null; }
  const splitQty = bulkSplitQty();
  const startCell = Math.max(1, Number($('#lblStart').value || 1));
  const format = $('#lblFormat').value || 'qr';
  const boundary = savedBoundarySetting();
  const rawBatches = splitBulkQueue(sum.items, { maxQty: splitQty, maxItems: BULK_MAX_ITEMS, preset, boundary });
  if (!rawBatches.length) { toast('나눌 배치가 없습니다', 'err'); return null; }
  const queue = {
    v: 1, createdAt: Date.now(), preset: preset.id, format, startCell, boundary, splitQty,
    totalQty: sum.total, totalItems: sum.count, perPage: perPageFor(preset),
    batches: rawBatches.map((b, i) => ({
      index: b.index, items: b.items, total: b.total, itemCount: b.itemCount, pages: b.pages,
      status: 'pending', batchId: null, requestKey: newBulkRequestKey(), error: '',
      startCell: i === 0 ? startCell : 1
    }))
  };
  state.bulk.queue = queue;
  saveBulkQueue();
  state.bulk.selected.clear();
  state.bulk.qty = {};
  renderBulkLabels();
  renderBulkQueue();
  const st = $('#bulkIssueStatus');
  if (st) st.textContent = '대량 인쇄 대기 큐 ' + queue.batches.length + '개 배치를 만들었습니다 — 배치 1부터 [이 배치 발급 + 미리보기]를 누르세요';
  toast(fmtNum(sum.total) + '장을 ' + queue.batches.length + '개 배치로 나눴습니다 · 대기 큐에서 차례로 발급하세요', 'ok', 3600);
  const panel = $('#bulkQueuePanel');
  if (panel && panel.scrollIntoView) { try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
  return queue;
}
async function syncQueueStatuses() {
  const q = state.bulk.queue;
  if (!q || !Array.isArray(q.batches)) return;
  const ids = q.batches.filter((b) => b.batchId).map((b) => b.batchId);
  if (!ids.length) return;
  try {
    const { data } = await sb.from('fc_label_batches').select('batch_id,status').in('batch_id', ids);
    let changed = false;
    (data || []).forEach((row) => {
      const b = q.batches.find((x) => Number(x.batchId) === Number(row.batch_id));
      if (!b) return;
      if ((row.status === 'PRINTED' || row.status === 'ATTACHED') && b.status !== 'printed') { b.status = 'printed'; b.error = ''; changed = true; }
      else if (row.status === 'CREATED' && b.status === 'pending') { b.status = 'issued'; changed = true; }
    });
    if (changed) { saveBulkQueue(); renderBulkQueue(); }
  } catch (e) {}
}
function rowsFromIssueResult(res, batch) {
  const items = batch ? queueBatchToRpcItems(batch) : [];
  if (res && Array.isArray(res.rows) && res.rows.length) return res.rows.map((r) => labelRowFromSerial(r.serial_no, r.sku));
  const serials = (res && res.serials) || [];
  const firstSku = items.length ? items[0].sku : '';
  return serials.map((sn) => labelRowFromSerial(sn, firstSku));
}
async function confirmQueueBatch(b) {
  const q = state.bulk.queue;
  if (!q || !b || !b.batchId) return true;
  if (b.status === 'printed') return true;
  await rpc('fc_label_batch_confirm', { p_batch_id: b.batchId });
  b.status = 'printed';
  b.error = '';
  saveBulkQueue();
  const remaining = q.batches.filter((x) => x.status === 'pending' || x.status === 'failed').length;
  const doneAll = remaining === 0 && q.batches.every((x) => x.status === 'printed');
  toast(doneAll ? ('대량 인쇄 큐를 모두 마쳤습니다 · 배치 ' + q.batches.length + '개 인쇄 완료')
    : ('배치 ' + b.index + '/' + q.batches.length + ' 인쇄 완료로 기록했습니다' + (remaining ? ' · 다음 배치 ' + remaining + '개 대기' : '')), 'ok', 3600);
  if (state.loaded.labels) { await Promise.all([loadUnprinted(), loadBatches()]).catch(() => {}); }
  renderBulkQueue(); renderBulkLabels();
  try { await refreshCoreStock(); } catch (e) {}
  renderConvProgress(); renderConvTable();
  return true;
}
function openQueueBatchPrinter(b, rows) {
  const q = state.bulk.queue;
  if (!q) return;
  const next = nextPendingQueueBatch(b.index);
  const nextLabel = next ? ('다음 배치 ' + next.index + '/' + q.batches.length + ' · ' + fmtNum(next.itemCount) + '품목 ' + fmtNum(next.total) + '장') : '';
  printer.open(rows, {
    preset: q.preset, format: q.format, startSlot: b.startCell || 1,
    title: '대량 라벨 · 배치 ' + b.index + '/' + q.batches.length + ' · ' + fmtNum(b.itemCount) + '품목 ' + fmtNum(b.total) + '매 (배치 #' + b.batchId + ')',
    confirmText: '인쇄 완료 확인',
    boundary: q.boundary,
    nextLabel: next ? nextLabel : '',
    onNext: next ? async () => {
      await confirmQueueBatch(b);
      const nx = nextPendingQueueBatch(b.index);
      if (!nx) return false;
      const ok = await issueQueueBatch(nx.index);
      return ok === false ? false : true;
    } : null,
    onConfirm: async () => { await confirmQueueBatch(b); }
  });
}
async function issueQueueBatch(idx) {
  const q = state.bulk.queue;
  if (!q) return false;
  const b = q.batches.find((x) => x.index === idx);
  if (!b) return false;
  if (b.status === 'issued' && b.batchId) { await openQueueBatch(idx); return true; }
  if (b.status === 'printed' && b.batchId) { await openQueueBatch(idx); return true; }
  if (state.bulk.issuing) return false;
  state.bulk.issuing = true;
  updateBulkSummary();
  renderBulkQueue();
  const st = $('#bulkIssueStatus');
  if (st) st.textContent = '대량 큐 배치 ' + idx + '/' + q.batches.length + ' 발급 중… ' + fmtNum(b.itemCount) + '품목 · ' + fmtNum(b.total) + '장';
  try {
    if (!b.requestKey) b.requestKey = newBulkRequestKey();
    const res = await rpc('fc_initial_bulk_generate_batch', {
      p_items: queueBatchToRpcItems(b), p_preset: q.preset, p_start_cell: b.startCell || 1,
      p_note: '재고 일괄 라벨 ' + b.itemCount + '품목 ' + b.total + '장 (대량 큐 ' + idx + '/' + q.batches.length + ')',
      p_request_key: b.requestKey
    });
    b.batchId = Number(res.batch_id);
    b.status = 'issued';
    b.error = '';
    b.qtyIssued = Number(res.qty || b.total);
    saveBulkQueue();
    playOk();
    state.bulk.issuing = false;
    await refreshCoreStock();
    if (state.loaded.labels) { await Promise.all([loadUnprinted(), loadBatches()]).catch(() => {}); }
    renderBulkLabels(); renderConvProgress(); renderConvTable(); renderBulkQueue();
    const printRows = rowsFromIssueResult(res, b);
    state.bulk.queueRows = state.bulk.queueRows || {};
    state.bulk.queueRows[b.batchId] = printRows;
    if (st) st.textContent = '배치 #' + res.batch_id + ' · ' + fmtNum(b.qtyIssued) + '장 발급 완료 (대량 큐 ' + idx + '/' + q.batches.length + ')' + (res.idempotent ? ' (기존 배치)' : '') + ' — 미리보기에서 인쇄하고 [인쇄 완료 → 다음 배치 열기]를 누르세요';
    toast('대량 큐 배치 ' + idx + '/' + q.batches.length + ' · 고유번호 ' + fmtNum(b.qtyIssued) + '장을 발급했습니다 · 배치 #' + res.batch_id, 'ok', 3400);
    openQueueBatchPrinter(b, printRows);
    return true;
  } catch (err) {
    playErr();
    state.bulk.issuing = false;
    b.status = 'failed';
    b.error = (err && err.message) || '발급에 실패했습니다';
    saveBulkQueue();
    if (st) st.textContent = '';
    updateBulkSummary(); renderBulkQueue();
    toast('배치 ' + idx + ' 발급 실패: ' + b.error, 'err', 4200);
    return false;
  }
}
async function openQueueBatch(idx) {
  const q = state.bulk.queue;
  if (!q) return;
  const b = q.batches.find((x) => x.index === idx);
  if (!b || !b.batchId) return;
  if (state.bulk.issuing) return;
  try {
    state.bulk.issuing = true;
    renderBulkQueue();
    let rows = state.bulk.queueRows && state.bulk.queueRows[b.batchId];
    if (!rows || !rows.length) {
      rows = await batchRowsFor(b.batchId);
      state.bulk.queueRows = state.bulk.queueRows || {};
      state.bulk.queueRows[b.batchId] = rows;
    }
    state.bulk.issuing = false;
    renderBulkQueue();
    if (!rows.length) { toast('배치 #' + b.batchId + '의 고유번호를 불러오지 못했습니다', 'err'); return; }
    if (b.status === 'issued') {
      openQueueBatchPrinter(b, rows);
    } else {
      // 이미 인쇄 완료한 배치: 고유번호를 새로 만들지 않고 기존 배치를 열어 페이지만 골라 다시 뽑는다(DB 쓰기 0)
      printer.open(rows, {
        preset: q.preset, format: q.format, startSlot: b.startCell || 1,
        title: '라벨 배치 #' + b.batchId + ' 다시 인쇄 · 페이지 선택 (대량 큐 배치 ' + b.index + '/' + q.batches.length + ')',
        boundary: q.boundary
      });
    }
  } catch (err) {
    state.bulk.issuing = false;
    renderBulkQueue();
    toast((err && err.message) || '배치를 열지 못했습니다', 'err', 3800);
  }
}

async function actBulkIssue() {
  if (state.bulk.issuing) return;
  const preset = bulkPreset();
  const name = presetShortName(preset);
  const sum = bulkSummary(bulkFilteredRows(), state.bulk.selected, state.bulk.qty, preset);
  if (!sum.count || sum.total <= 0) { toast('발급할 품목을 체크하고 매수를 1 이상 넣으세요', 'err'); return; }
  if (sum.queueMode) {
    // 2,000장·500품목 초과: 막지 않고 "대량 인쇄 대기 큐"로 자동 분할한다(DB INSERT 없음)
    buildBulkQueueFromSelection();
    return;
  }
  if (sum.overConfirm) {
    const ok = await bulkConfirmModal(sum, name);
    if (!ok) return;
  } else if (sum.overPage) {
    toast('총 ' + fmtNum(sum.total) + '장 — ' + name + ' 기준 약 ' + fmtNum(sum.pages) + '페이지로 인쇄됩니다(1페이지 초과)', '', 3200);
  }
  const items = sum.items.map((x) => ({ sku: x.sku, qty: x.qty }));
  const startCell = Math.max(1, Number($('#lblStart').value || 1));
  const format = $('#lblFormat').value || 'qr';
  const status = $('#bulkIssueStatus');
  state.bulk.issuing = true;
  updateBulkSummary();
  if (status) status.textContent = '고유번호 발급 중… ' + fmtNum(sum.count) + '품목 · ' + fmtNum(sum.total) + '장';
  try {
    const res = await rpc('fc_initial_bulk_generate_batch', {
      p_items: items, p_preset: preset.id, p_start_cell: startCell,
      p_note: '재고 일괄 라벨 ' + sum.count + '품목 ' + sum.total + '장',
      p_request_key: newBulkRequestKey()
    });
    playOk();
    state.bulk.issuing = false;
    state.bulk.selected.clear();
    state.bulk.qty = {};
    await refreshCoreStock();
    if (state.loaded.labels) { await Promise.all([loadUnprinted(), loadBatches()]).catch(() => {}); }
    renderBulkLabels();
    renderConvProgress(); renderConvTable();
    const printRows = rowsFromIssueResult(res, { items });
    const qty = Number(res.qty || sum.total);
    if (status) status.textContent = '배치 #' + res.batch_id + ' · ' + fmtNum(qty) + '장 발급 완료' + (res.idempotent ? ' (기존 배치)' : '') + ' — 라벨 미리보기에서 인쇄하고 [인쇄 완료 확인]을 누르세요';
    toast('고유번호 ' + fmtNum(qty) + '장을 발급했습니다 · 배치 #' + res.batch_id + (res.idempotent ? ' (이미 발급된 요청)' : ''), 'ok', 3400);
    openPrinterForBatch(res.batch_id, printRows, {
      preset: preset.id, startSlot: startCell, format,
      title: '재고 일괄 라벨 · ' + fmtNum(sum.count) + '품목 ' + fmtNum(qty) + '매 (배치 #' + res.batch_id + ')',
      kind: 'INITIAL_BULK',
      onDone: async () => { try { await refreshCoreStock(); } catch (e) {} renderBulkLabels(); renderConvProgress(); renderConvTable(); }
    });
  } catch (err) {
    playErr();
    state.bulk.issuing = false;
    if (status) status.textContent = '';
    updateBulkSummary();
    toast((err && err.message) || '일괄 발급에 실패했습니다', 'err', 4200);
  }
}

/* =====================================================================
   5-B. 예비 스티커 발급·인쇄 (PREPRINTED · 재고 수량 무변경)
   ===================================================================== */
const PP_QUEUE_KEY = 'fixcon.preprint.queue.v1';
const PP_QUEUE_PAGE_SIZE = 60;
let ppQueueLoaded = false;

function ppUnit() {
  const sel = $('#ppUnit');
  const raw = sel && sel.options.length && sel.value ? sel.value : (state.preprint.unit || PP_UNIT_DEFAULT);
  return ppUnitInfo(raw).id;
}
/* v2.10.2: 노란 구분 칸 포함 체크박스 — 켜면 1장 279매·2장 559매(1칸 자동 차감) */
function ppBoundary() {
  const cb = $('#ppBoundary');
  return cb ? !!cb.checked : !!state.preprint.boundary;
}
function ppFilteredRows() {
  return preprintFilterRows(state.stockView, state.preprint, state.catIndex);
}
function ppSummaryNow() {
  return preprintSummary(ppFilteredRows(), state.preprint.selected, state.preprint.qty, ppUnit(), ppBoundary());
}
/* 단위 select 옵션 라벨을 체크 상태에 맞춰 279매↔280매 · 559매↔560매로 즉시 바꾼다. */
function syncPpUnitSelect() {
  const u = $('#ppUnit'); if (!u) return;
  const bd = ppBoundary();
  const opts = PP_UNITS.map((x) => ppUnitInfo(x.id, bd));
  if (u.options.length !== opts.length) {
    u.innerHTML = opts.map((x) => '<option value="' + x.id + '">' + esc(x.label) + '</option>').join('');
  } else {
    opts.forEach((x, i) => { if (u.options[i] && u.options[i].textContent !== x.label) u.options[i].textContent = x.label; });
  }
  const cur = ppUnitInfo(state.preprint.unit || PP_UNIT_DEFAULT).id;
  if (u.value !== cur) u.value = cur;
}
function loadPreprintQueue() {
  try {
    const raw = JSON.parse(localStorage.getItem(PP_QUEUE_KEY) || 'null');
    state.preprint.queue = (raw && Array.isArray(raw.batches) && raw.batches.length) ? raw : null;
  } catch (e) { state.preprint.queue = null; }
  return state.preprint.queue;
}
function ensurePreprintQueueLoaded() {
  if (ppQueueLoaded) return;
  ppQueueLoaded = true;
  loadPreprintQueue();
}
function savePreprintQueue() {
  try {
    if (state.preprint.queue) localStorage.setItem(PP_QUEUE_KEY, JSON.stringify(state.preprint.queue));
    else localStorage.removeItem(PP_QUEUE_KEY);
  } catch (e) {}
}
function syncPpFilterInputs() {
  renderCategoryCascade('pp', state.preprint);
  const s = $('#ppSearch'); if (s && document.activeElement !== s) s.value = state.preprint.search || '';
  const cb = $('#ppSearchClear'); if (cb) cb.hidden = !(s && s.value);
  syncPpUnitSelect();
}
function updatePpSummary() {
  const el = $('#ppSummary'); const btn = $('#btnPpQueue'); const note = $('#ppGuardNote');
  const unit = ppUnit();
  const boundary = ppBoundary();
  const sum = ppSummaryNow();
  let text = '';
  if (unit === '280') text = '선택 ' + fmtNum(sum.count) + '품목 → ' + fmtNum(sum.batchCount) + '개 배치 (1품목 = 1장 = ' + (boundary ? '노란 구분 1칸 + 스티커 279매 = 280칸' : '280칸') + ')';
  else if (unit === '560') text = '선택 ' + fmtNum(sum.count) + '품목 → ' + fmtNum(sum.batchCount) + '개 배치 (1품목 = 2장 = ' + (boundary ? '노란 구분 1칸 + 스티커 559매 = 560칸' : '560매') + ')';
  else text = '선택 ' + fmtNum(sum.count) + '품목 · 총 ' + fmtNum(sum.total) + '매 → ' + fmtNum(sum.batchCount) + '개 배치 (배치당 최대 2,800매 · 500품목)' + (boundary ? ' · 품목마다 노란 구분 1칸 포함' : '');
  if (el) el.textContent = text;
  if (note) {
    note.hidden = false;
    note.className = 'bulk-guard info';
    note.textContent = '현재 재고는 1도 바뀌지 않습니다 — 예비 스티커만 미리 발급합니다. 버튼을 누르면 DB에 쓰지 않고 대기 큐 카드만 만들고, 각 카드의 [이 배치 발급 + 미리보기]로 한 배치씩 발급·인쇄합니다.';
  }
  if (btn) {
    btn.disabled = !sum.actionable || !!state.preprint.issuing;
    btn.textContent = sum.batchCount ? ('예비 스티커 대기 큐 만들기 (' + fmtNum(sum.batchCount) + '개 배치 · DB 쓰기 0)') : '예비 스티커 대기 큐 만들기';
  }
  return sum;
}
function renderPreprintTable(opts) {
  const o = opts || {};
  const tbl = $('#ppTable');
  if (!tbl) return;
  if (o.sync) syncPpFilterInputs();
  renderPrefixSelect('ppPrefix', state.preprint, preprintFilterRows(state.stockView, { ...state.preprint, prefix: '' }, state.catIndex));
  const rows = ppFilteredRows();
  const unit = ppUnit();
  const boundary = ppBoundary();
  const sel = state.preprint.selected;
  Array.from(sel).forEach((sku) => { if (!state.stockMap.has(sku)) sel.delete(sku); });
  const countEl = $('#ppListCount');
  if (countEl) countEl.textContent = fmtNum(rows.length) + '품목 (전체 재고 기준)';
  const pages = Math.max(1, Math.ceil(rows.length / BULK_PAGE_SIZE));
  state.preprint.page = Math.min(Math.max(1, state.preprint.page), pages);
  const pageRows = rows.slice((state.preprint.page - 1) * BULK_PAGE_SIZE, state.preprint.page * BULK_PAGE_SIZE);
  tbl.innerHTML = '<thead><tr><th style="width:40px">선택</th><th style="width:52px">사진</th><th>SKU</th><th>품목명 · 옵션</th><th>현재 재고</th><th>발급 매수</th></tr></thead><tbody>' +
    (pageRows.length ? pageRows.map((s) => {
      const checked = sel.has(s.sku);
      const qtyCell = unit === 'direct'
        ? '<input class="input mono bulk-qty" type="number" min="1" max="2800" step="1" value="' + preprintRowQty(s.sku, 'direct', state.preprint.qty) + '" data-pp-qty="' + esc(s.sku) + '" aria-label="' + esc(s.sku) + ' 예비 매수" />'
        : '<b class="mono">' + fmtNum(ppUnitInfo(unit, boundary).qty) + '매</b> <span class="dim small">' + (unit === '560' ? '2장' : '1장') + (boundary ? ' + 노란 칸 1' : '') + '</span>';
      return '<tr data-pp-sku="' + esc(s.sku) + '"' + (checked ? ' class="bulk-row-on"' : '') + '>' +
        '<td><input type="checkbox" data-pp-check="' + esc(s.sku) + '"' + (checked ? ' checked' : '') + ' aria-label="' + esc(s.sku) + ' 선택" /></td>' +
        '<td>' + thumbHtml(s.sku, 'sm') + '</td>' +
        '<td class="mono small">' + esc(s.sku) + '</td>' +
        '<td><div class="item-name">' + esc(s.display_name || s.product_name || '') + '</div><div class="dim small">' + esc(s.option_name || '') + '</div></td>' +
        '<td class="mono">' + fmtNum(s.physical_qty) + '</td>' +
        '<td>' + qtyCell + '</td></tr>';
    }).join('') : '<tr><td colspan="6" class="dim">조건에 맞는 품목이 없습니다. 분류를 넓히거나 검색어를 지워 보세요.</td></tr>') + '</tbody>';
  renderPager($('#ppPager'), state.preprint.page, pages, (p) => { state.preprint.page = p; renderPreprintTable(); });
  updatePpSummary();
}
function buildPreprintQueueFromSelection() {
  const unit = ppUnit();
  const boundary = ppBoundary();
  const batches = buildPreprintQueueBatches(ppFilteredRows(), state.preprint.selected, state.preprint.qty, unit, boundary);
  if (!batches.length) { toast('예비 스티커로 뽑을 품목을 체크하세요', 'err'); return null; }
  const queue = {
    v: 1, createdAt: Date.now(), unit, preset: 'ILABEL880', format: 'qr', boundary, pageHeader: true,
    totalQty: batches.reduce((a, b) => a + b.total, 0),
    batches: batches.map((b) => ({
      index: b.index, items: b.items, total: b.total, itemCount: b.itemCount, pages: b.pages,
      status: 'pending', batchId: null, requestKey: newPreprintRequestKey(), error: ''
    }))
  };
  state.preprint.queue = queue;
  state.preprint.queuePage = 1;
  savePreprintQueue();
  state.preprint.selected.clear();
  state.preprint.qty = {};
  renderPreprintTable();
  renderPreprintQueue();
  const st = $('#ppStatus');
  if (st) st.textContent = '예비 스티커 대기 큐 ' + fmtNum(batches.length) + '개 배치를 만들었습니다 (DB 쓰기 0) — 배치 1부터 [이 배치 발급 + 미리보기]를 누르세요';
  toast(fmtNum(queue.totalQty) + '매를 ' + fmtNum(batches.length) + '개 배치로 나눴습니다 · 재고 수량은 그대로입니다', 'ok', 3400);
  const panel = $('#ppQueuePanel'); if (panel && panel.scrollIntoView) { try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
  return queue;
}
function ppQueueStatusKo(st) { return st === 'printed' ? '인쇄 완료' : st === 'issued' ? '발급됨' : st === 'failed' ? '발급 실패' : '대기'; }
function ppQueueStatusCls(st) { return st === 'printed' ? 'ok' : st === 'issued' ? 'warn' : st === 'failed' ? 'err' : 'gray'; }
function ppPendingAfter(index) {
  const q = state.preprint.queue; if (!q) return null;
  return q.batches.find((x) => x.index > (index || 0) && (x.status === 'pending' || x.status === 'failed')) || null;
}
/* v2.10.1: 대기 큐 한 번에 발급 + 인쇄 버튼 · 안내 (최대 7장 = 1,960매씩 자동 묶음) */
function ppPendingBatches(q) {
  return ((q && q.batches) || []).filter((b) => b.status === 'pending' || b.status === 'failed');
}
function updatePreprintQueueBulkBar(q) {
  const bar = $('#ppQueueBulkBar');
  const btn = $('#btnPpQueueBulkIssue');
  const hint = $('#ppQueueBulkHint');
  if (!bar || !btn) return;
  const chunk = takeNextPreprintChunk(q && q.batches, null, null, !!(q && q.boundary));
  if (!chunk) { bar.hidden = true; return; }
  bar.hidden = false;
  const pend = ppPendingBatches(q);
  const pendQty = pend.reduce((a, b) => a + (Math.floor(Number(b.total)) || 0), 0);
  const moreCount = pend.length - chunk.batches.length;
  btn.textContent = moreCount > 0
    ? ('대기 큐 한 번에 발급 + 인쇄 (이번 묶음 ' + fmtNum(chunk.pages) + '장 · ' + fmtNum(chunk.total) + '매)')
    : ('대기 큐 한 번에 발급 + 인쇄 (' + fmtNum(chunk.pages) + '장 · ' + fmtNum(chunk.total) + '매)');
  btn.disabled = !!state.preprint.issuing;
  if (hint) {
    hint.textContent = moreCount > 0
      ? ('대기 ' + fmtNum(pend.length) + '개 배치 · ' + fmtNum(pendQty) + '매 → 이번에 ' + fmtNum(chunk.batches.length) + '개 배치 ' + fmtNum(chunk.total) + '매(' + fmtNum(chunk.pages) + '장)를 한 번에 뽑고, 나머지 ' + fmtNum(moreCount) + '개 배치 ' + fmtNum(pendQty - chunk.total) + '매는 인쇄 완료 후 다음 묶음으로 이어집니다.')
      : ('대기 ' + fmtNum(pend.length) + '개 배치 · ' + fmtNum(pendQty) + '매를 한 번에 발급하고 미리보기 한 번으로 인쇄합니다.');
  }
}
function renderPreprintQueue() {
  const panel = $('#ppQueuePanel'); const list = $('#ppQueueList'); const pager = $('#ppQueuePager');
  if (!panel || !list) return;
  const q = state.preprint.queue;
  if (!q || !Array.isArray(q.batches) || !q.batches.length) { panel.hidden = true; list.innerHTML = ''; if (pager) pager.innerHTML = ''; updatePreprintQueueBulkBar(null); return; }
  panel.hidden = false;
  const total = q.batches.length;
  const done = q.batches.filter((b) => b.status === 'printed').length;
  const issued = q.batches.filter((b) => b.status === 'issued').length;
  const pending = q.batches.filter((b) => b.status === 'pending' || b.status === 'failed').length;
  const info = $('#ppQueueInfo');
  if (info) info.textContent = '총 ' + fmtNum(q.totalQty) + '매 · ' + fmtNum(total) + '개 배치' + (q.boundary ? ' · 노란 구분 칸 포함(1장 279매·2장 559매)' : '') + ' · 예비 스티커(PREPRINTED) · 재고 무변경 · 인쇄 완료 ' + done + ' / 발급됨 ' + issued + ' / 대기 ' + pending;
  const hint = $('#ppQueueHint');
  if (hint) {
    hint.hidden = false;
    if (done === total) hint.textContent = '예비 스티커 큐를 모두 마쳤습니다. 이미 발급된 예비 스티커는 [최근 라벨 배치]에서 페이지를 골라 다시 뽑거나, 피킹 화면에서 그 고유번호를 스캔해 바로 쓸 수 있습니다.';
    else hint.textContent = '대기 중인 배치는 아직 발급하지 않았습니다(DB 쓰기 0). 위 [대기 큐 한 번에 발급 + 인쇄]를 누르면 최대 7장(1,960칸' + (q.boundary ? ' = 7품목 × (1칸 + 279매)' : ' = 1,960매') + ')씩 묶어 한 번에 발급하고 미리보기를 엽니다. 품목 1개만 뽑으려면 카드의 [이 배치 발급 + 미리보기]를 누르세요(배치당 최대 2,800매·500품목).';
  }
  updatePreprintQueueBulkBar(q);
  const pages = Math.max(1, Math.ceil(total / PP_QUEUE_PAGE_SIZE));
  state.preprint.queuePage = Math.min(Math.max(1, state.preprint.queuePage || 1), pages);
  const start = (state.preprint.queuePage - 1) * PP_QUEUE_PAGE_SIZE;
  const pageBatches = q.batches.slice(start, start + PP_QUEUE_PAGE_SIZE);
  list.innerHTML = pageBatches.map((b) => {
    const first = b.items && b.items[0];
    const meta = (b.itemCount === 1 && first)
      ? ('<span class="mono">' + esc(first.sku) + '</span> · ' + esc(itemName(first.sku)) + ' · ' + fmtNum(b.total) + '매 (' + fmtNum(b.pages) + '장)')
      : ((b.items || []).slice(0, 3).map((x) => esc(x.sku) + ' ' + fmtNum(x.qty) + '매').join(' · ') + (b.itemCount > 3 ? ' 외 ' + (b.itemCount - 3) + '품목' : ''));
    let actions = '';
    if (b.status === 'pending' || b.status === 'failed') {
      actions = '<button class="btn small primary" type="button" data-ppq-issue="' + b.index + '"' + (state.preprint.issuing ? ' disabled' : '') + '>' + (b.status === 'failed' ? '다시 시도 · 이 배치 발급 + 미리보기' : '이 배치 발급 + 미리보기') + '</button>';
    } else if (b.status === 'issued') {
      actions = '<button class="btn small primary" type="button" data-ppq-open="' + b.index + '">미리보기 열기</button>';
    } else if (b.status === 'printed') {
      actions = '<button class="btn small" type="button" data-ppq-open="' + b.index + '">다시 열기 · 페이지 선택</button>';
    }
    return '<div class="queue-card st-' + esc(b.status || 'pending') + '" data-ppq-idx="' + b.index + '">' +
      '<div class="qc-main">' +
        '<div class="qc-title"><b>배치 ' + b.index + ' / ' + total + '</b>' +
          '<span class="badge ' + ppQueueStatusCls(b.status) + '">' + esc(ppQueueStatusKo(b.status)) + '</span>' +
          (b.batchId ? ' <span class="dim small mono">배치 #' + b.batchId + '</span>' : '') + '</div>' +
        '<div class="qc-meta">' + meta + '</div>' +
        (b.error ? '<div class="qc-error">' + esc(b.error) + '</div>' : '') +
      '</div>' +
      '<div class="qc-actions">' + actions + '</div></div>';
  }).join('');
  renderPager($('#ppQueuePager'), state.preprint.queuePage, pages, (p) => { state.preprint.queuePage = p; renderPreprintQueue(); });
}
async function syncPreprintQueueStatuses() {
  const q = state.preprint.queue;
  if (!q || !Array.isArray(q.batches)) return;
  const ids = q.batches.filter((b) => b.batchId).map((b) => b.batchId);
  if (!ids.length) return;
  try {
    const { data } = await sb.from('fc_label_batches').select('batch_id,status').in('batch_id', ids);
    let changed = false;
    (data || []).forEach((row) => {
      q.batches.forEach((b) => {
        if (b.batchId == null || Number(b.batchId) !== Number(row.batch_id)) return;
        if ((row.status === 'PRINTED' || row.status === 'ATTACHED') && b.status !== 'printed') { b.status = 'printed'; b.error = ''; changed = true; }
        else if (row.status === 'CREATED' && b.status === 'pending') { b.status = 'issued'; changed = true; }
      });
    });
    if (changed) { savePreprintQueue(); renderPreprintQueue(); }
  } catch (e) {}
}
function ppRowsFromResult(res) {
  if (res && Array.isArray(res.rows) && res.rows.length) return res.rows.map((r) => labelRowFromSerial(r.serial_no, r.sku));
  const serials = (res && res.serials) || [];
  return serials.map((sn) => labelRowFromSerial(sn, ''));
}
async function confirmPreprintQueueBatch(b) {
  const q = state.preprint.queue;
  if (!q || !b || !b.batchId) return true;
  if (b.status === 'printed') return true;
  await rpc('fc_label_batch_confirm', { p_batch_id: b.batchId });
  b.status = 'printed';
  b.error = '';
  savePreprintQueue();
  const remaining = q.batches.filter((x) => x.status === 'pending' || x.status === 'failed').length;
  toast(remaining ? ('예비 스티커 배치 ' + b.index + '/' + q.batches.length + ' 인쇄 완료 · 다음 배치 ' + remaining + '개 대기') : ('예비 스티커 큐를 모두 마쳤습니다 · 배치 ' + q.batches.length + '개 인쇄 완료'), 'ok', 3400);
  renderPreprintQueue();
  if (state.loaded.labels) { await loadBatches().catch(() => {}); }
  return true;
}
/* v2.10.1: 묶음 발급된 대기 큐 배치들(같은 DB 배치 #batchId 를 공유하는 카드들) */
function ppChunkMembers(q, batchId) {
  if (!q || batchId == null) return [];
  return q.batches.filter((x) => x.batchId != null && Number(x.batchId) === Number(batchId) && (x.status === 'issued' || x.status === 'printed'));
}
function ppChunkInfo(members, boundary) {
  const total = members.reduce((a, b) => a + (Math.floor(Number(b.total)) || 0), 0);
  const skus = new Set();
  members.forEach((b) => (b.items || []).forEach((x) => { if (x && x.sku) skus.add(x.sku); }));
  // 노란 구분 칸 포함이면 품목마다 1칸씩 더해 페이지를 센다(279매 + 1칸 = 280칸 1장).
  const bdCells = boundary ? members.reduce((a, b) => a + (Math.floor(Number(b.itemCount)) || 1), 0) : 0;
  return { count: members.length, total, cells: total + bdCells, pages: Math.max(1, Math.ceil((total + bdCells) / PP_PER_SHEET)), itemCount: skus.size };
}
async function confirmPreprintChunk(members, batchId) {
  const q = state.preprint.queue;
  if (!q || !members || !members.length || batchId == null) return true;
  const pending = members.filter((b) => b.status !== 'printed');
  if (!pending.length) return true;
  await rpc('fc_label_batch_confirm', { p_batch_id: batchId });
  pending.forEach((b) => { b.status = 'printed'; b.error = ''; });
  savePreprintQueue();
  const info = ppChunkInfo(members, !!q.boundary);
  const remaining = ppPendingBatches(q);
  const remainQty = remaining.reduce((a, b) => a + (Math.floor(Number(b.total)) || 0), 0);
  toast(remaining.length
    ? ('예비 스티커 묶음 ' + fmtNum(info.count) + '개 배치(' + fmtNum(info.total) + '매) 인쇄 완료 · 다음 묶음 ' + fmtNum(remaining.length) + '개 배치 ' + fmtNum(remainQty) + '매 대기')
    : ('예비 스티커 큐를 모두 마쳤습니다 · 배치 ' + q.batches.length + '개 인쇄 완료'), 'ok', 3400);
  renderPreprintQueue();
  if (state.loaded.labels) { await loadBatches().catch(() => {}); }
  return true;
}
function openPreprintChunkPrinter(members, batchId, rows) {
  const q = state.preprint.queue;
  if (!q) return;
  const boundary = !!q.boundary;
  const info = ppChunkInfo(members, boundary);
  const next = takeNextPreprintChunk(q.batches, null, null, boundary);
  const nextLabel = next ? ('다음 묶음 · ' + fmtNum(next.batches.length) + '개 배치 · ' + fmtNum(next.total) + '매 (' + fmtNum(next.pages) + '장)') : '';
  printer.open(rows, {
    preset: 'ILABEL880', format: 'qr', startSlot: 1,
    title: '예비 스티커 묶음 · ' + fmtNum(info.count) + '개 배치 · ' + fmtNum(info.total) + '매 (' + fmtNum(info.pages) + '장, 배치 #' + batchId + ')',
    confirmText: '인쇄 완료 확인',
    boundary, singleCellBoundary: boundary, pageHeader: true,
    nextLabel: next ? nextLabel : '',
    nextText: '인쇄 완료 → 다음 묶음 열기',
    onNext: next ? async () => {
      await confirmPreprintChunk(members, batchId);
      const ok = await actPreprintQueueBulkIssue();
      return ok === false ? false : true;
    } : null,
    onConfirm: async () => { await confirmPreprintChunk(members, batchId); }
  });
}
async function actPreprintQueueBulkIssue() {
  if (state.preprint.issuing) return false;
  const q = state.preprint.queue;
  if (!q || !Array.isArray(q.batches)) return false;
  const chunk = takeNextPreprintChunk(q.batches, null, null, !!q.boundary);
  if (!chunk) { toast('한 번에 발급할 대기 배치가 없습니다', 'err'); return false; }
  state.preprint.issuing = true;
  renderPreprintQueue();
  const st = $('#ppStatus');
  if (st) st.textContent = '예비 스티커 묶음 ' + chunk.batches.length + '개 배치 발급 중… ' + fmtNum(chunk.total) + '매 (' + fmtNum(chunk.pages) + '장)';
  try {
    chunk.batches.forEach((b) => { if (!b.requestKey) b.requestKey = newPreprintRequestKey(); });
    const chunkKey = preprintChunkRequestKey(chunk.batches);
    const res = await rpc('fc_preprint_generate_batch', {
      p_items: chunk.items, p_preset: 'ILABEL880', p_start_cell: 1,
      p_note: '예비 스티커 묶음 ' + chunk.itemCount + '품목 ' + chunk.total + '매 (' + chunk.batches.length + '개 배치 일괄)',
      p_request_key: chunkKey
    });
    const batchId = Number(res.batch_id);
    chunk.batches.forEach((b) => {
      b.batchId = batchId;
      b.status = 'issued';
      b.error = '';
      b.qtyIssued = Math.floor(Number(b.total)) || 0;
    });
    savePreprintQueue();
    playOk();
    state.preprint.issuing = false;
    if (state.loaded.labels) { await loadBatches().catch(() => {}); }
    renderPreprintQueue();
    const printRows = ppRowsFromResult(res);
    state.preprint.queueRows = state.preprint.queueRows || {};
    state.preprint.queueRows[batchId] = printRows;
    if (st) st.textContent = '배치 #' + res.batch_id + ' · 예비 스티커 ' + fmtNum(chunk.total) + '매(' + chunk.batches.length + '개 배치 · ' + chunk.pages + '장) 발급 완료' + (res.idempotent ? ' (기존 배치)' : '') + ' — 재고 수량은 그대로입니다';
    toast('예비 스티커 묶음 ' + chunk.batches.length + '개 배치 · ' + fmtNum(chunk.total) + '매(' + chunk.pages + '장) 발급 완료 · 배치 #' + res.batch_id, 'ok', 3400);
    openPreprintChunkPrinter(chunk.batches, batchId, printRows);
    return true;
  } catch (err) {
    playErr();
    state.preprint.issuing = false;
    chunk.batches.forEach((b) => {
      if (b.status === 'pending' || b.status === 'failed') { b.status = 'failed'; b.error = (err && err.message) || '발급에 실패했습니다'; }
    });
    savePreprintQueue();
    if (st) st.textContent = '';
    renderPreprintQueue();
    toast('예비 스티커 묶음 발급 실패: ' + ((err && err.message) || '발급에 실패했습니다'), 'err', 4200);
    return false;
  }
}
function openPreprintBatchPrinter(b, rows) {
  const q = state.preprint.queue;
  if (!q) return;
  const boundary = !!q.boundary;
  const next = ppPendingAfter(b.index);
  const nextLabel = next ? ('다음 배치 ' + next.index + '/' + q.batches.length + ' · ' + fmtNum(next.total) + '매') : '';
  printer.open(rows, {
    preset: 'ILABEL880', format: 'qr', startSlot: 1,
    title: '예비 스티커 · 배치 ' + b.index + '/' + q.batches.length + ' · ' + fmtNum(b.total) + '매 (배치 #' + b.batchId + ')',
    confirmText: '인쇄 완료 확인',
    boundary, singleCellBoundary: boundary, pageHeader: true,
    nextLabel: next ? nextLabel : '',
    onNext: next ? async () => {
      await confirmPreprintQueueBatch(b);
      const nx = ppPendingAfter(b.index);
      if (!nx) return false;
      const ok = await issuePreprintBatch(nx.index);
      return ok === false ? false : true;
    } : null,
    onConfirm: async () => { await confirmPreprintQueueBatch(b); }
  });
}
async function issuePreprintBatch(idx) {
  const q = state.preprint.queue;
  if (!q) return false;
  const b = q.batches.find((x) => x.index === idx);
  if (!b) return false;
  if ((b.status === 'issued' || b.status === 'printed') && b.batchId) { await openPreprintBatch(idx); return true; }
  if (state.preprint.issuing) return false;
  state.preprint.issuing = true;
  renderPreprintQueue();
  const st = $('#ppStatus');
  if (st) st.textContent = '예비 스티커 배치 ' + idx + '/' + q.batches.length + ' 발급 중… ' + fmtNum(b.total) + '매';
  try {
    if (!b.requestKey) b.requestKey = newPreprintRequestKey();
    const res = await rpc('fc_preprint_generate_batch', {
      p_items: b.items.map((x) => ({ sku: x.sku, qty: x.qty })), p_preset: 'ILABEL880', p_start_cell: 1,
      p_note: '예비 스티커 ' + b.itemCount + '품목 ' + b.total + '매 (큐 ' + idx + '/' + q.batches.length + ')',
      p_request_key: b.requestKey
    });
    b.batchId = Number(res.batch_id);
    b.status = 'issued';
    b.error = '';
    b.qtyIssued = Number(res.qty || b.total);
    savePreprintQueue();
    playOk();
    state.preprint.issuing = false;
    if (state.loaded.labels) { await loadBatches().catch(() => {}); }
    renderPreprintQueue();
    const printRows = ppRowsFromResult(res);
    state.preprint.queueRows = state.preprint.queueRows || {};
    state.preprint.queueRows[b.batchId] = printRows;
    if (st) st.textContent = '배치 #' + res.batch_id + ' · 예비 스티커 ' + fmtNum(b.qtyIssued) + '매 발급 완료 (큐 ' + idx + '/' + q.batches.length + ')' + (res.idempotent ? ' (기존 배치)' : '') + ' — 재고 수량은 그대로입니다';
    toast('예비 스티커 배치 ' + idx + '/' + q.batches.length + ' · ' + fmtNum(b.qtyIssued) + '매 발급 완료 · 배치 #' + res.batch_id, 'ok', 3200);
    openPreprintBatchPrinter(b, printRows);
    return true;
  } catch (err) {
    playErr();
    state.preprint.issuing = false;
    b.status = 'failed';
    b.error = (err && err.message) || '발급에 실패했습니다';
    savePreprintQueue();
    if (st) st.textContent = '';
    renderPreprintQueue();
    toast('예비 스티커 배치 ' + idx + ' 발급 실패: ' + b.error, 'err', 4200);
    return false;
  }
}
async function openPreprintBatch(idx) {
  const q = state.preprint.queue;
  if (!q) return;
  const b = q.batches.find((x) => x.index === idx);
  if (!b || !b.batchId) return;
  if (state.preprint.issuing) return;
  try {
    state.preprint.issuing = true;
    renderPreprintQueue();
    let rows = state.preprint.queueRows && state.preprint.queueRows[b.batchId];
    if (!rows || !rows.length) {
      rows = await batchRowsFor(b.batchId);
      state.preprint.queueRows = state.preprint.queueRows || {};
      state.preprint.queueRows[b.batchId] = rows;
    }
    state.preprint.issuing = false;
    renderPreprintQueue();
    if (!rows.length) { toast('배치 #' + b.batchId + '의 예비 스티커가 없습니다', 'err'); return; }
    const members = ppChunkMembers(q, b.batchId);
    if (b.status === 'issued') {
      if (members.length > 1) openPreprintChunkPrinter(members, b.batchId, rows);
      else openPreprintBatchPrinter(b, rows);
    } else if (members.length > 1) {
      const boundary = !!q.boundary;
      const info = ppChunkInfo(members, boundary);
      printer.open(rows, {
        preset: 'ILABEL880', format: 'qr', startSlot: 1,
        title: '예비 스티커 묶음 #' + b.batchId + ' 다시 인쇄 · 페이지 선택 (' + fmtNum(info.count) + '개 배치 · ' + fmtNum(info.total) + '매)',
        boundary, singleCellBoundary: boundary, pageHeader: true
      });
    } else {
      const boundary = !!q.boundary;
      printer.open(rows, {
        preset: 'ILABEL880', format: 'qr', startSlot: 1,
        title: '예비 스티커 배치 #' + b.batchId + ' 다시 인쇄 · 페이지 선택 (큐 ' + b.index + '/' + q.batches.length + ')',
        boundary, singleCellBoundary: boundary, pageHeader: true
      });
    }
  } catch (err) {
    state.preprint.issuing = false;
    renderPreprintQueue();
    toast((err && err.message) || '배치를 열지 못했습니다', 'err', 3800);
  }
}
function actPreprintQueueBuild() {
  if (state.preprint.issuing) return;
  updatePpSummary();
  buildPreprintQueueFromSelection();
}

/* =====================================================================
   6. 고유번호 · 반품
   ===================================================================== */
const EVENT_LABELS = {
  RECEIVED: '입고', JIT_ISSUED: '즉석 발급', PREPRINTED: '예비 스티커 발급', LABEL_PRINTED: '라벨 인쇄', LABEL_REPRINTED: '라벨 재출력',
  LABEL_ATTACHED: '라벨 부착', BOX_BOUND: '박스 스캔', PICK_SCANNED: '1차 피킹 스캔', UNSCAN: '스캔 취소',
  UNPICK_REQUESTED: '빼기 요청', UNPICK_CONFIRMED: '실물 회수 확인', SHIPPED: '출고 확정', RETURN_ARRIVED: '반품 도착',
  RETURN_INSPECT_GOOD: '반품 검수 양품', RETURN_INSPECT_DISCARD: '반품 검수 폐기', DISCARDED: '폐기',
  ADJUST_IN: '조정 복구', ADJUST_OUT: '조정 차감', VOIDED: '무효', INITIAL_AUDIT_DIFF: '초기 실사 차액', INITIAL_SURPLUS: '초기 실사 초과', NOTE: '메모'
};
const EVENT_GROUPS = {
  inbound: ['RECEIVED', 'JIT_ISSUED', 'PREPRINTED'],
  outbound: ['BOX_BOUND', 'PICK_SCANNED', 'UNSCAN', 'UNPICK_REQUESTED', 'UNPICK_CONFIRMED', 'SHIPPED'],
  return: ['RETURN_ARRIVED', 'RETURN_INSPECT_GOOD'],
  discard: ['DISCARDED', 'RETURN_INSPECT_DISCARD'],
  label: ['LABEL_PRINTED', 'LABEL_REPRINTED', 'LABEL_ATTACHED'],
  adjust: ['ADJUST_IN', 'ADJUST_OUT', 'INITIAL_AUDIT_DIFF', 'INITIAL_SURPLUS', 'VOIDED']
};
async function loadReturns() {
  state.loaded.returns = true;
  await loadReturnQueue();
  const input = $('#retScanInput'); if (input) input.focus();
}
async function lookupSerial(raw) {
  const dec = decodeSerialScan(raw);
  if (!dec.valid) {
    playErr(); $('#retScanHint').textContent = '바코드를 잘못 읽었습니다: ' + (dec.serial || raw);
    toast('바코드를 잘못 읽었습니다', 'err'); return;
  }
  try {
    const res = await rpc('fc_return_scan', { p_serial_no: dec.serial });
    if (!res || res.ok === false) {
      playErr();
      const msg = (res && res.message) || '고유번호를 조회하지 못했습니다';
      const hint = $('#retScanHint'); if (hint) hint.textContent = msg;
      toast(msg, 'err', 3600);
      return;
    }
    state.retCard = res; renderSerialCard(res); playOk(); await loadReturnQueue();
  } catch (err) { playErr(); toast(err.message, 'err', 3600); }
}
function won(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (!isFinite(n)) return esc(String(v));
  return n.toLocaleString('ko-KR') + '원';
}
function priceCompareHtml(res) {
  const p = res.price || {};
  const hasP = p.purchase_price != null;
  const hasC = p.current_price != null;
  let diffText = '가격 정보 없음';
  let diffCls = 'gray';
  if (hasP && hasC) {
    const d = Number(p.current_price) - Number(p.purchase_price);
    if (d > 0) { diffText = '현재가가 ' + d.toLocaleString('ko-KR') + '원 더 비쌈'; diffCls = 'up'; }
    else if (d < 0) { diffText = '현재가가 ' + Math.abs(d).toLocaleString('ko-KR') + '원 더 저렴함'; diffCls = 'down'; }
    else { diffText = '변동 없음'; diffCls = 'same'; }
  } else if (!hasP && hasC) diffText = '구매 이력 없음 (미판매 재고)';
  else if (hasP && !hasC) diffText = '현재 판매가 동기화 전';
  return '<div class="price-compare" data-dir="' + esc(p.direction || 'UNKNOWN') + '">' +
    '<div class="pc-cell"><span>당시 구매가</span><b data-pc="purchase">' + (hasP ? won(p.purchase_price) : '-') + '</b></div>' +
    '<div class="pc-cell"><span>현재 판매가</span><b data-pc="current">' + (hasC ? won(p.current_price) : '-') + '</b></div>' +
    '<div class="pc-cell pc-diff ' + diffCls + '"><span>차액</span><b data-pc="diff">' + esc(diffText) + '</b></div>' +
    '</div>';
}
function renderSerialCard(res) {
  const wrap = $('#serialCard');
  wrap.hidden = false;
  const s = res.serial || {}; const q = res.queue; const o = res.order || null;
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
  const buyer = o ? (o.buyer_name || '') : (s.sold_buyer_name || '');
  const member = o ? (o.member_id || '') : (s.sold_member_id || '');
  const receiver = o ? (o.receiver_name || '') : (s.sold_receiver_name || '');
  const orderId = o ? o.order_id : (s.sold_order_id || s.last_order_id || '');
  const orderedAt = o ? o.ordered_at : null;
  wrap.innerHTML = '<div class="panel panel-pad">' +
    '<div class="panel-head"><h2 class="panel-title mono">' + esc(s.serial_no) + ' <span class="badge ' + (SERIAL_STATUS_CLS[s.status] || 'gray') + '" data-ser-status="' + esc(s.status) + '">' + esc(SERIAL_STATUS_KO[s.status] || s.status) + '</span></h2>' +
      '<span class="dim small">' + esc(s.origin) + ' · 출고 ' + (s.ship_count || 0) + '회</span></div>' +
    '<div class="serial-card-grid"><div>' +
      '<div class="serial-item-row">' + thumbHtml(s.sku, 'md', s.image_url) +
        '<div class="serial-item-text"><div class="serial-item-name">' + esc(s.display_name || s.product_name || '') + (s.option_name ? ' / ' + esc(s.option_name) : '') + '</div>' +
        '<div class="dim small mono">' + esc(s.sku) + '</div></div></div>' +
      priceCompareHtml(res) +
      '<div class="kv">' +
      '<div><span>언제</span><b>주문 ' + (orderedAt ? esc(kstDateTime(orderedAt)) : '-') + ' · 출고 ' + (s.shipped_at ? esc(kstDateTime(s.shipped_at)) : '-') + (s.sold_at ? ' · 피킹 ' + esc(kstDateTime(s.sold_at)) : '') + '</b></div>' +
      '<div><span>어디 업체</span><b>구매자 ' + (buyer ? esc(buyer) : '-') + ' · 회원 ' + (member ? esc(member) : '-') + ' · 수령인 ' + (receiver ? esc(receiver) : '-') + '</b></div>' +
      '<div><span>어떤 물건</span><b>' + esc(s.sku) + ' · ' + esc(s.display_name || s.product_name || '') + (s.option_name ? ' / ' + esc(s.option_name) : '') + '</b></div>' +
      '<div><span>주문번호</span><b class="mono">' + (orderId ? esc(orderId) : '-') + '</b></div>' +
      '<div><span>입고일</span><b>' + esc(kstDateTime(s.received_at)) + '</b></div>' +
      '<div><span>라벨 인쇄 / 부착</span><b>' + (s.label_printed_at ? kstDateTime(s.label_printed_at) : '미인쇄') + ' / ' + (s.label_attached_at ? kstDateTime(s.label_attached_at) : '미부착') + '</b></div>' +
      '<div><span>최근 출고</span><b>' + (s.last_order_id ? esc(s.last_order_id) + ' · 송장 ' + esc(s.last_tracking_no || '-') + ' · ' + esc(kstDateTime(s.shipped_at)) : '출고 이력 없음') + '</b></div>' +
      '<div><span>반품 도착</span><b>' + (s.returned_at ? esc(kstDateTime(s.returned_at)) : '-') + '</b></div>' +
    '</div><div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">' + actions.join('') + '</div>' +
    (q ? '<div class="scan-side-box" style="margin-top:10px"><b>반품 큐 #' + q.id + '</b> <span class="badge warn">' + esc(q.status) + '</span>' +
      '<div class="dim small">' + esc(q.product_name || '') + ' · 주문 ' + esc(q.order_id || '-') + ' · claim ' + esc(q.claim_code || '-') + ' · ' + esc(q.quantity || q.qty || 1) + '개 · ' + esc(kstDateTime(q.detected_at)) + '</div></div>' : '') +
    '</div><div><b>전체 타임라인</b><div class="timeline" style="margin-top:8px">' + timeline + '</div></div></div></div>';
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
  const wrap = $('#returnQueue'); const info = $('#retQueueInfo');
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
   7. 입출고 내역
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
  const pageSize = 100; const page = state.logs.page; const base = logQueryBase();
  let q = sb.from('fc_serial_events').select('*', { count: 'exact' });
  q = base(q);
  const { data, error, count } = await q.order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);
  if (error) throw new Error(error.message);
  state.logs.rows = data || []; state.logs.total = count || 0;
  renderLogs();
}
async function loadLogSummary() {
  const start = kstDayStartIso(todayKst()); const end = kstDayEndIso(todayKst());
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
  } catch (e) { $('#logStats').innerHTML = ''; }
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
        '<td class="mono"><button class="btn small ghost log-serial-btn" type="button" data-log-serial="' + esc(e.serial_no) + '" title="고유번호 이력·가격 조회">' + esc(e.serial_no) + '</button></td><td class="small">' + esc(itemName((state.itemMap.get(e.serial_no) || {}).sku || '')) + '</td>' +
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
    let q = sb.from('fc_serial_events').select('*'); q = base(q);
    const { data, error } = await q.order('created_at', { ascending: false }).limit(3000);
    if (error) throw new Error(error.message);
    const rows = data || [];
    const head = ['created_at', 'event_type', 'serial_no', 'order_id', 'tracking_no', 'actor', 'note'];
    const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [head.join(',')].concat(rows.map((e) => head.map((h) => csvCell(e[h])).join(',')));
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url;
    a.download = 'fixcon_입출고내역_' + state.logs.from + '_' + state.logs.to + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('CSV ' + rows.length + '행을 저장했습니다', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* =====================================================================
   8. 설정 · 계정/권한
   ===================================================================== */
const PERM_TITLE = { is_admin: '관리자', can_outbound: '출고 검수', can_inbound: '입고 처리', can_print_label: '라벨 출력', can_adjust_stock: '재고 수정', can_manage_products: '상품 관리', is_active: '활성' };

async function loadAccounts() {
  state.loaded.accounts = true;
  await refreshAccounts();
}
async function refreshAccounts() {
  try { const res = await rpc('wms_admin_list_users', {}); state.accounts = res.users || []; }
  catch (err) { toast(err.message, 'err'); state.accounts = []; }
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
        const u = state.accounts.find((x) => x.user_id === uid); if (u) u[perm] = el.checked;
        toast(PERM_TITLE[perm] + ' ' + (el.checked ? '켜짐' : '꺼짐') + ' 저장', 'ok', 1400);
      } catch (err) { el.checked = !el.checked; toast(err.message || '저장하지 못했습니다', 'err', 3600); }
    });
  });
  tbl.querySelectorAll('[data-set-pass]').forEach((btn) => {
    btn.addEventListener('click', () => {
      formModal({
        title: '비밀번호 지정', sub: btn.dataset.email,
        fields: [{ name: 'password', label: '새 비밀번호 (6자 이상)', type: 'password', value: '', span2: true }],
        submitText: '지정',
        onSubmit: async (v) => { await rpc('wms_admin_set_password', { p_user_id: btn.dataset.setPass, p_password: v.password }); toast('비밀번호를 지정했습니다', 'ok'); }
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
      toast('직원 계정을 추가했습니다', 'ok'); await refreshAccounts();
    }
  });
}

async function loadSettings() {
  state.loaded.settings = true;
  $('#setOrderAlert').checked = !!device.orderAlert;
  $('#setSound').checked = !!device.sound;
  $('#setVolume').value = String(device.volume);
  $('#setAutoFocus').checked = !!device.autoFocus;
  $('#setVibe').checked = !!device.vibe;
  renderSoundSettings();
  renderThemeSettings(); // v2.11.0: 🎨 화면 테마 설정 카드
  updateAlertButton();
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
  if (can('is_admin')) loadAccounts().catch(() => {});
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
      const rc = lp && lp.result && lp.result.recheck;
      di.innerHTML = '<div><span>워커</span><b class="small">' + esc((h.workers_started || []).join(', ') || '없음') + '</b></div>' +
        '<div><span>드라이런</span><b>DRY_RUN ' + (h.dry_run ? '켜짐' : '꺼짐') + ' · 발송처리 ' + (h.dispatch && h.dispatch.dry_run ? 'DRY_RUN' : '실발송') + ' · 재고push ' + (h.fc_stock_push && h.fc_stock_push.dry_run ? 'DRY_RUN' : '실PUT') + '</b></div>' +
        '<div><span>마지막 주문 폴링</span><b>' + (lp ? esc(kstDateTime(lp.at)) + ' · 적용 ' + esc((lp.result && lp.result.applied) || 0) + '건' : '아직 없음') + '</b></div>' +
        '<div><span>활성 주문 재확인(자동 마감)</span><b class="small">' + (rc ? esc(JSON.stringify(rc)) : '-') + '</b></div>' +
        '<div><span>재고 outbox</span><b class="small">' + esc(JSON.stringify((h.outbox && h.outbox.summary) || {})) + '</b></div>' +
        '<div><span>발송처리 큐</span><b class="small">' + esc(JSON.stringify((h.dispatch && h.dispatch.queue) || {})) + '</b></div>';
    }
  } catch (err) {
    $('#connChip').textContent = '서버 연결 안 됨'; $('#connChip').className = 'conn-chip off';
    $('#connChip2').textContent = '서버 연결 안 됨'; $('#connChip2').className = 'conn-chip off';
  }
}

/* =====================================================================
   사용 가이드 · 인터랙티브 스포트라이트 투어
   ===================================================================== */
const TOUR_HOOKS = {
  labelsTabOpen: () => { if (state.inboundSubtab !== 'labels') setInboundSubtab('labels'); },
  labelsTabClose: () => { if (state.view === 'inbound' && state.inboundSubtab !== 'in') setInboundSubtab('in'); },
  labelPreviewOpen: () => {
    if (!document.querySelector('#labelView')) { openLabelPreview(); tour.previewOpened = true; }
  },
  labelPreviewClose: () => {
    if (tour.previewOpened) { tour.previewOpened = false; try { printer.close(); } catch (e) {} }
  }
};
const tour = {
  active: false, index: 0, step: null, lastStep: null, targetEl: null,
  root: null, spot: null, bubble: null, pointer: null, observer: null,
  previewOpened: false, token: 0, raf: 0, guardsBound: false, noAnimTimer: 0
};
function tourNextFrame() { return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); }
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
  root.id = 'tourRoot'; root.className = 'tour-root'; root.hidden = true;
  root.innerHTML =
    '<div class="tour-spot" id="tourSpot" aria-hidden="true"></div>' +
    '<div class="tour-bubble" id="tourBubble" role="dialog" aria-modal="true" aria-labelledby="tourTitle">' +
      '<div class="tour-pointer" id="tourPointer" aria-hidden="true"><span>여기 눌러 보세요</span></div>' +
      '<div class="tour-top"><span class="tour-stepno" id="tourStepNo"></span><span class="tour-dots" id="tourDots"></span></div>' +
      '<div class="tour-title" id="tourTitle"></div><div class="tour-text" id="tourText"></div>' +
      '<div class="tour-foot"><label class="tour-never"><input type="checkbox" id="tourNever" /> 다시 보지 않기</label>' +
        '<div class="tour-actions"><button class="btn small ghost" type="button" id="tourPrev">이전</button>' +
        '<button class="btn small primary" type="button" id="tourNext">다음</button>' +
        '<button class="btn small ghost" type="button" id="tourEnd">투어 끝내기</button></div></div></div>';
  document.body.appendChild(root);
  tour.root = root; tour.spot = root.querySelector('#tourSpot'); tour.bubble = root.querySelector('#tourBubble'); tour.pointer = root.querySelector('#tourPointer');
  root.querySelector('#tourPrev').addEventListener('click', () => { if (tour.index > 0) tourGo(tour.index - 1); });
  root.querySelector('#tourNext').addEventListener('click', () => { if (tour.index >= TOUR_STEPS.length - 1) tourEnd(); else tourGo(tour.index + 1); });
  root.querySelector('#tourEnd').addEventListener('click', tourEnd);
  root.querySelector('#tourNever').addEventListener('change', (e) => { const uid = state.user && state.user.id; if (e.target.checked) markGuideSeen(uid); else resetGuideSeen(uid); });
  return root;
}
function onTourClick(e) {
  if (!tour.active) return;
  if (tour.bubble && tour.bubble.contains(e.target)) return;
  e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
  if (!tour.targetEl) return;
  const r = tour.targetEl.getBoundingClientRect();
  const inside = e.clientX >= r.left - 6 && e.clientX <= r.right + 6 && e.clientY >= r.top - 6 && e.clientY <= r.bottom + 6;
  if (inside || tour.targetEl.contains(e.target)) { if (tour.index >= TOUR_STEPS.length - 1) tourEnd(); else tourGo(tour.index + 1); }
}
function onTourMouseDown(e) { if (!tour.active) return; if (tour.bubble && tour.bubble.contains(e.target)) return; e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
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
    window.addEventListener('click', onTourClick, true); window.addEventListener('mousedown', onTourMouseDown, true);
    window.addEventListener('keydown', onTourKey, true); window.addEventListener('resize', onTourResize); window.addEventListener('scroll', onTourResize, true);
  } else {
    window.removeEventListener('click', onTourClick, true); window.removeEventListener('mousedown', onTourMouseDown, true);
    window.removeEventListener('keydown', onTourKey, true); window.removeEventListener('resize', onTourResize); window.removeEventListener('scroll', onTourResize, true);
  }
}
function scheduleTourLayout(animate) { if (!tour.active) return; cancelAnimationFrame(tour.raf); tour.raf = requestAnimationFrame(() => { layoutTour(!!animate); }); }
function layoutTour(animate) {
  if (!tour.active || !tour.targetEl || !tour.bubble || !tour.spot) return;
  if (!animate) { tour.root.classList.add('no-anim'); clearTimeout(tour.noAnimTimer); tour.noAnimTimer = setTimeout(() => { if (tour.root) tour.root.classList.remove('no-anim'); }, 80); }
  else { clearTimeout(tour.noAnimTimer); tour.root.classList.remove('no-anim'); }
  const vw = window.innerWidth, vh = window.innerHeight;
  const r = tour.targetEl.getBoundingClientRect(); const pad = 6;
  const sl = Math.max(0, Math.min(vw - 1, r.left - pad)); const st = Math.max(0, Math.min(vh - 1, r.top - pad));
  const sr = Math.max(sl + 1, Math.min(vw, r.right + pad)); const sb = Math.max(st + 1, Math.min(vh, r.bottom + pad));
  const sw = sr - sl, sh = sb - st;
  tour.spot.style.left = sl + 'px'; tour.spot.style.top = st + 'px'; tour.spot.style.width = sw + 'px'; tour.spot.style.height = sh + 'px';
  const anchor = { left: sl, top: st, right: sr, bottom: sb, width: sw, height: sh };
  const bw = tour.bubble.offsetWidth, bh = tour.bubble.offsetHeight;
  const lay = computeTourLayout(anchor, { width: bw, height: bh }, { width: vw, height: vh }, { gap: 22, margin: 10 });
  tour.bubble.style.left = lay.left + 'px'; tour.bubble.style.top = lay.top + 'px'; tour.bubble.dataset.place = lay.placement;
  tour.pointer.dataset.side = lay.pointerSide; tour.pointer.style.display = lay.pointerSide === 'hidden' ? 'none' : '';
  if (lay.pointerSide === 'top' || lay.pointerSide === 'bottom') { tour.pointer.style.left = lay.pointerOffset + 'px'; tour.pointer.style.top = ''; }
  else if (lay.pointerSide === 'left' || lay.pointerSide === 'right') { tour.pointer.style.top = lay.pointerOffset + 'px'; tour.pointer.style.left = ''; }
  tour.root.dataset.step = (tour.step && tour.step.id) || '';
}
function renderTourBubble(step, idx) {
  const total = TOUR_STEPS.length;
  $('#tourStepNo').textContent = 'STEP ' + (idx + 1) + ' / ' + total;
  $('#tourDots').innerHTML = TOUR_STEPS.map((_, i) => '<i class="' + (i === idx ? 'on' : '') + '"></i>').join('');
  $('#tourTitle').textContent = step.title || ''; $('#tourText').textContent = step.text || '';
  const ptr = tour.pointer && tour.pointer.querySelector('span'); if (ptr) ptr.textContent = step.pointer || '여기 눌러 보세요';
  $('#tourPrev').disabled = idx === 0; $('#tourNext').textContent = idx === total - 1 ? '투어 완료' : '다음';
  tour.bubble.classList.remove('pop'); void tour.bubble.offsetWidth; tour.bubble.classList.add('pop');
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
    const t0 = performance.now(); let lastKey = null, stable = 0;
    const tick = () => {
      if (!tour.active || !tour.targetEl) { resolve(); return; }
      scheduleTourLayout(false);
      const r = el.getBoundingClientRect(); const key = Math.round(r.top) + ',' + Math.round(r.bottom) + ',' + Math.round(r.left);
      if (key === lastKey) stable += 1; else stable = 0; lastKey = key;
      if (stable >= 3 || performance.now() - t0 > 700) resolve(); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
async function runTourHook(name) { const fn = TOUR_HOOKS[name]; if (!fn) return; try { await fn(); } catch (e) { console.warn('tour hook failed:', name, e); } }
async function startTour() {
  if (modalStack.length) modalStack.slice().forEach((m) => { try { m.close(); } catch (e) {} });
  closeMobileMenu();
  if ($('#labelView')) { try { printer.close(); } catch (e) {} }
  ensureTourRoot(); tour.active = true; tour.index = 0; tour.step = null; tour.lastStep = null; tour.targetEl = null; tour.previewOpened = false;
  tour.root.hidden = false; document.body.classList.add('tour-open');
  const never = $('#tourNever'); if (never) never.checked = hasSeenGuide(state.user && state.user.id);
  bindTourGuards(true); await tourGo(0);
}
function tourEnd() {
  if (!tour.active) return;
  tour.token += 1;
  const leaveHook = tour.lastStep && tour.lastStep.after;
  tour.active = false;
  if (leaveHook) runTourHook(leaveHook);
  if (tour.previewOpened) { tour.previewOpened = false; try { printer.close(); } catch (e) {} }
  if (tour.observer) { tour.observer.disconnect(); tour.observer = null; }
  bindTourGuards(false); cancelAnimationFrame(tour.raf);
  if (tour.root) tour.root.hidden = true;
  document.body.classList.remove('tour-open');
  tour.targetEl = null; tour.step = null; tour.lastStep = null;
  const never = $('#tourNever'); if (never && never.checked) markGuideSeen(state.user && state.user.id);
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
    if (step.view && state.view !== step.view) {
      await switchView(step.view);
      if (token !== tour.token || !tour.active) return;
      await tourNextFrame();
    }
    if (step.before) await runTourHook(step.before);
    if (token !== tour.token || !tour.active) return;
    const el = tourVisibleTarget(step);
    if (!el) {
      if (step.after) await runTourHook(step.after);
      if (idx >= total - 1) { tourEnd(); return; }
      idx += 1; continue;
    }
    tour.index = idx; tour.step = step; tour.lastStep = step; tour.targetEl = el;
    renderTourBubble(step, idx); tourObserveTarget(el);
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
      '<button class="btn primary" type="button" id="btnGuideTour">화면 짚어주는 투어 다시 시작</button>' +
      '<span class="dim small">실제 화면 위의 버튼·도면을 하나씩 짚어 주며 안내합니다. 투어 중에는 실제로 기록되지 않습니다.</span></div>' +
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
  $('#guideNav', ctl.body).addEventListener('click', (e) => { const b = e.target.closest('[data-guide-sec]'); if (!b) return; cur = b.dataset.guideSec; renderGuide(); });
  $('#btnGuideTour', ctl.body).addEventListener('click', () => { ctl.close(); startTour(); });
  renderGuide();
}

/* =====================================================================
   전역 HID 스캐너 — 클릭 없이 바로 찍으면 화면/모달 맥락에 맞게 라우팅
   ===================================================================== */
let globalScanner = null;
function topModalCtl() { return modalStack.length ? modalStack[modalStack.length - 1] : null; }
function isPickModalOpen() {
  const ctx = state.pick.ctx;
  const top = topModalCtl();
  return !!(ctx && ctx.ctl && ctx.ctl === top && document.body.contains(ctx.ctl.modal));
}
function scanBlocked() {
  const top = topModalCtl();
  if (!top) return false;
  if (isPickModalOpen()) return false;
  return true;
}
function updateScanBadge(st) {
  const el = $('#scanReadyBadge');
  if (!el) return;
  el.hidden = st === 'off';
  el.classList.toggle('paused', st === 'paused' || st === 'blocked');
  el.classList.toggle('ready', st === 'ready');
  const long = el.querySelector('.sr-long');
  const short = el.querySelector('.sr-short');
  if (st === 'paused') { if (long) long.textContent = '입력 중 · 스캔 일시 정지'; if (short) short.textContent = '입력 중'; }
  else if (st === 'blocked') { if (long) long.textContent = '창을 닫고 스캔하세요'; if (short) short.textContent = '대기'; }
  else { if (long) long.textContent = '스캔 대기 중 · 클릭 없이 바로 찍으세요'; if (short) short.textContent = '스캔 대기'; }
}

async function routePackOrderScan(oid) {
  // 검수 패널이 열려 있으면 주문서 바코드 → 즉시 2차 검수
  if (state.pack.verify) { await handleVerifyScanInput(oid); return; }
  const { linkByOrder } = packGroupData();
  const link = linkByOrder.get(oid);
  const ordExists = (state.pack.orders || []).some((x) => x.order_id === oid);
  if (link) {
    const ship = state.pack.shipments.get(link.shipment_id);
    highlightScanTarget('[data-pack-order="' + oid + '"]');
    if (ship && ship.tracking_no) {
      const wasVerified = !!(link.verified_at);
      // v2.11.3: 주문서 바코드로 패널을 여는 것이므로 건수 음성은 생략("송장 찍을 때만")
      await startVerify(ship.tracking_no, { countVoice: false });
      if (!state.pack.verify) return;
      if (wasVerified) { toast('이미 검수 완료된 주문서입니다: ' + oid, '', 2200); return; }
      // 이 주문서를 바로 검수할지 안내 — 패널에서 주문서를 한 번 더 찍어도 된다
      playOk();
      toast('송장 ' + ship.tracking_no + ' 2차 검수 패널을 열었습니다 — 주문서 바코드를 찍으면 검수됩니다', 'ok', 2600);
    } else {
      playErr();
      toast('주문서 ' + oid + ' — 아직 송장이 없습니다. [송장 입력] 후 검수하거나 [무송장 포장 완료]를 누르세요', 'err', 3200);
    }
    return;
  }
  if (ordExists) {
    highlightScanTarget('[data-pack-order="' + oid + '"]');
    playErr();
    toast('주문서 ' + oid + ' — 아직 송장이 없습니다. [송장 입력] 후 검수하세요', 'err', 3200);
    return;
  }
  playErr();
  toast('상품 포장 목록에 없는 주문서입니다: ' + oid + ' ([발송 대기]·[완료·발송내역]에 있을 수 있습니다)', 'err', 3200);
}

function routeReadyTabScan(q) {
  // 발송 대기: 검색어로 찾아 카드 강조(검증·전송은 버튼으로만)
  state.ready.search = q;
  const inp = $('#readySearch'); if (inp) inp.value = q;
  renderReady();
  const sel = '[data-ready-order="' + (window.CSS && CSS.escape ? CSS.escape(q) : q) + '"]';
  let ok = false;
  try { ok = highlightScanTarget('#readyList ' + sel); } catch (e) { ok = false; }
  if (!ok) {
    const ship = Array.from(state.ready.shipments.values()).find((s) => String(s.tracking_no || '') === String(q) || String(s.shipment_id) === String(q));
    if (ship) { try { ok = highlightScanTarget('#readyList [data-ready-group="ship:' + ship.shipment_id + '"]'); } catch (e) { ok = false; } }
  }
  if (ok) { playOk(); toast('발송 대기에서 찾았습니다: ' + q, 'ok', 2200); }
  else { playErr(); toast('발송 대기에서 찾지 못했습니다: ' + q, 'err', 2600); }
}

async function routeGlobalScan(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return;
  const c = classifyScan(text);
  if (c.kind === 'empty') return;
  // 1) 1차 피킹 모달이 열려 있음 → 물건 바코드(FC… / 품목코드 / 숫자 품목코드)
  if (isPickModalOpen()) {
    if (c.kind === 'order') {
      toast('피킹 모달이 열려 있습니다 — 물건 바코드를 찍으세요', '', 2200);
      return;
    }
    await submitPickItemScan(c.value || text);
    return;
  }
  if (topModalCtl()) return; // 다른 모달이 열려 있으면 건드리지 않는다
  if (!state.session) return;

  if (state.view === 'pick') {
    if (c.kind === 'order') { await openPick(c.order_id); return; }
    if (c.kind === 'serial' || c.kind === 'number' || c.kind === 'item') {
      playErr();
      toast('주문서 바코드(주문번호)를 먼저 찍으세요 — 피킹 모달에서 물건 바코드를 찍습니다', 'err', 2600);
    }
    return;
  }
  if (state.view === 'pack') {
    if (c.kind === 'order') { await routePackOrderScan(c.order_id); return; }
    if (c.kind === 'number') { await startVerify(c.tracking); return; }
    if (c.kind === 'serial' || c.kind === 'item') {
      playErr();
      toast('상품 포장 탭에서는 송장번호(숫자) 또는 주문서 바코드를 찍으세요', 'err', 2400);
    }
    return;
  }
  if (state.view === 'ready') {
    if (c.kind === 'order') { routeReadyTabScan(c.order_id); return; }
    if (c.kind === 'number') { routeReadyTabScan(c.tracking); return; }
    if (c.kind === 'serial' || c.kind === 'item') {
      playErr();
      toast('발송 대기 탭에서는 송장번호(숫자) 또는 주문서 바코드로 검색합니다', 'err', 2400);
    }
    return;
  }
  if (state.view === 'done') {
    if (c.kind === 'number' || c.kind === 'order' || c.kind === 'serial') {
      const q = c.kind === 'order' ? c.order_id : c.value;
      state.done.search = q;
      state.done.scanHit = { q, at: Date.now() };
      const inp = $('#doneSearch'); if (inp) inp.value = q;
      renderDone();
      const found = highlightDoneSearch(q);
      if (found) {
        playOk();
        const blockPending = (state.done.cancels || []).some((x) => x.order_id === q);
        toast('완료·발송내역에서 찾았습니다: ' + q + (blockPending ? ' — [취소 확인]이 필요합니다 (박스에서 물건을 빼세요)' : ''), blockPending ? 'err' : 'ok', 2600);
      } else { playErr(); toast('완료·발송내역에서 찾지 못했습니다: ' + q, 'err', 2600); }
    }
    return;
  }
  if (state.view === 'returns') {
    if (c.kind === 'serial') { await lookupSerial(c.serial); return; }
    playErr();
    toast('고유번호(FC…) 바코드를 찍으세요', 'err', 2200);
    return;
  }
  // 재고·입고·내역·설정 탭에서는 전역 라우팅 없음
}

function simulateScan(code, gapMs) {
  const gap = gapMs == null ? 8 : Number(gapMs);
  const keyFor = (ch) => {
    if (ch === '-') return 'Minus';
    if (/[0-9]/.test(ch)) return 'Digit' + ch;
    if (/[a-zA-Z]/.test(ch)) return 'Key' + ch.toUpperCase();
    return 'Unidentified';
  };
  return new Promise((resolve) => {
    const target = document.activeElement || document.body;
    let i = 0;
    const fire = (key, code) => {
      const ev = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
    };
    const step = () => {
      if (i < code.length) { fire(code[i], keyFor(code[i])); i += 1; setTimeout(step, gap); }
      else { fire('Enter', 'Enter'); setTimeout(resolve, 60); }
    };
    step();
  });
}

function initGlobalScanner() {
  if (globalScanner) return globalScanner;
  globalScanner = installGlobalScanner({
    enabled: () => !!state.session && !tour.active,
    blocked: () => scanBlocked(),
    onScan: (code) => { routeGlobalScan(code); },
    onStateChange: (st) => updateScanBadge(st)
  });
  window.__simulateScan = simulateScan;
  window.__fcScanner = globalScanner;
  return globalScanner;
}

/* =====================================================================
   이벤트 연결
   ===================================================================== */
/* 스마트 검색창 공통 바인딩 (재고 · 일괄 라벨 · 예비 스티커)
   - 입력: [×] 버튼은 즉시 보이고, 필터는 180ms 기다렸다가 다시 그린다(debounce).
   - [×] 클릭(또는 Esc): 기다리지 않고 바로 지우고 다시 그린다. */
function bindSmartSearch(inputSel, clearSel, onApply) {
  const inp = $(inputSel);
  const btn = $(clearSel);
  if (!inp) return null;
  let timer = 0;
  const syncClear = () => { if (btn) btn.hidden = !inp.value; };
  const apply = () => { clearTimeout(timer); onApply(inp.value); };
  inp.addEventListener('input', () => {
    syncClear();
    clearTimeout(timer);
    timer = setTimeout(apply, 180);
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && inp.value) { e.preventDefault(); clearNow(); }
  });
  const clearNow = () => { inp.value = ''; syncClear(); apply(); inp.focus(); };
  if (btn) btn.addEventListener('click', clearNow);
  syncClear();
  return { syncClear, clearNow };
}
function bindStaticEvents() {
  // 대량 인쇄 대기 큐: 분할 단위 선택지를 채우고 저장된 큐를 불러온다.
  const splitSel = $('#bulkSplitUnit');
  if (splitSel) {
    splitSel.innerHTML = BULK_SPLIT_OPTIONS.map((v) => '<option value="' + v + '">' + esc(BULK_SPLIT_LABELS[v] || (fmtNum(v) + '장')) + '</option>').join('');
  }
  ensureBulkQueueLoaded();
  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthError('');
    const email = $('#authEmail').value.trim(); const pass = $('#authPass').value;
    if (!email || !pass) { showAuthError('이메일과 비밀번호를 입력하세요.'); return; }
    const btn = $('#authSubmit'); btn.disabled = true;
    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) throw error;
      await enterApp(data.session);
    } catch (err) { showAuthError(loginErrorMessage(err)); }
    finally { btn.disabled = false; }
  });

  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('.tab'); if (b) switchView(b.dataset.view); });
  /* v2.11.0: 코발트 ERP 좌측 사이드바 클릭 → 같은 화면 전환 */
  const sideNav = $('#fcSidebar');
  if (sideNav) sideNav.addEventListener('click', (e) => { const b = e.target.closest('.fc-sb-item'); if (b && b.dataset.themeView) switchView(b.dataset.themeView); });
  /* v2.11.0: 🎨 화면 테마 선택기 — 클릭 즉시 data-theme 교체 + localStorage 저장 + 짧은 토스트 (API 호출 0 · 리로드 0) */
  const themeGrid = $('#themeGrid');
  if (themeGrid) {
    themeGrid.addEventListener('click', (e) => {
      const opt = e.target.closest('.theme-opt');
      if (!opt) return;
      const id = applyTheme(opt.dataset.themeId, document, localStorage);
      renderThemeSettings();
      playOk();
      toast(themeToastText(id), '', 1600);
    });
  }
  const mascotShow = $('#themeMascotShow');
  if (mascotShow) mascotShow.addEventListener('change', (e) => {
    const on = applyMascotVisible(!!e.target.checked, document, localStorage);
    toast(on ? '코너 마스코트를 보여요' : '코너 마스코트를 숨겼어요', '', 1400);
  });
  const mascotFile = $('#themeMascotFile');
  if (mascotFile) mascotFile.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    const v = validateMascotFile(f);
    if (!v.ok) { if (f) toast(v.error, 'err', 2600); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      if (!/^data:image\//i.test(url)) { toast('이미지 파일만 쓸 수 있어요 (PNG·JPG·WEBP)', 'err', 2400); return; }
      if (!setCustomMascot(url, localStorage)) { toast('이 브라우저에 저장하지 못했어요 (저장 공간 부족)', 'err', 2600); return; }
      applyMascotImage(url, document);
      renderThemeSettings();
      toast('내 이미지로 마스코트를 바꿨어요', 'ok', 1800);
    };
    reader.onerror = () => toast('이미지를 읽지 못했어요', 'err', 2400);
    reader.readAsDataURL(f);
  });
  const mascotReset = $('#themeMascotReset');
  if (mascotReset) mascotReset.addEventListener('click', () => {
    clearCustomMascot(localStorage);
    applyMascotImage('', document);
    renderThemeSettings();
    toast('기본 마스코트로 되돌렸어요', '', 1600);
  });
  $('#tabbar').addEventListener('click', (e) => {
    const b = e.target.closest('.tabbtn'); if (!b) return;
    if (b.id === 'btnMobileMenu') { const m = $('#mobileMenu'); m.hidden = !m.hidden; b.setAttribute('aria-expanded', String(!m.hidden)); return; }
    switchView(b.dataset.view);
  });
  $('#mobileMenu').addEventListener('click', (e) => {
    if (e.target === $('#mobileMenu')) { closeMobileMenu(); return; }
    const b = e.target.closest('.sheet-item'); if (!b) return;
    if (b.id === 'sheetGuide') { closeMobileMenu(); showGuide('start'); return; }
    if (b.id === 'sheetLogout') { doLogout(); return; }
    if (b.dataset.viewSheet) switchView(b.dataset.viewSheet);
  });
  $('#brandHome').addEventListener('click', () => switchView('pick'));
  $('#btnGuide').addEventListener('click', () => showGuide('start'));
  // 취소 확인 버튼 — 경고 배너·주문 카드 어디서든 동작
  document.addEventListener('click', (e) => {
    const ca = e.target.closest('[data-cancel-ack]');
    if (ca) { e.preventDefault(); actCancelAck(ca.dataset.cancelAck, ca.dataset.cancelKind, ca.dataset.cancelSig || null, ca.dataset.cancelFrom || '', ca); }
  });
  // v2.10.5: [회차 마감 (다음 1번부터)] — [발송 대기]·[완료·발송내역] 상단 버튼 → 확인 모달 1회
  document.addEventListener('click', (e) => {
    const cc = e.target.closest('[data-cycle-close]');
    if (cc) { e.preventDefault(); openCycleCloseModal(); }
  });
  $('#btnLogout').addEventListener('click', doLogout);
  $('#btnMyLogout').addEventListener('click', doLogout);

  // 알림음 토글
  $('#btnAlertSound').addEventListener('click', () => {
    if (!audioUnlocked) { unlockAudio(); if (device.orderAlert) { dingDong(); return; } }
    device.orderAlert = !device.orderAlert; saveDevice(); updateAlertButton();
    toast(device.orderAlert ? '새 주문 알림음 켜짐' : '새 주문 알림음 꺼짐', 'ok', 1600);
  });

  // ---- 1. 신규·피킹 ----
  $('#pickKpi').addEventListener('click', (e) => { const k = e.target.closest('[data-pick-filter]'); if (!k) return; state.pick.filter = k.dataset.pickFilter; renderPick(); });
  $('#pickChips').addEventListener('click', (e) => { const c = e.target.closest('[data-pick-filter]'); if (!c) return; state.pick.filter = c.dataset.pickFilter; renderPick(); });
  $('#pickSearch').addEventListener('input', debounce((e) => { state.pick.search = e.target.value; renderPick(); }, 180));
  $('#btnPickRefresh').addEventListener('click', async () => { await loadPick(); toast('신규·피킹 새로고침', 'ok', 1200); });
  $('#btnOrderRefresh').addEventListener('click', async () => {
    try {
      const res = await api('/wms/orders/refresh', { method: 'POST', body: { minutes: 180 } });
      toast('카페24 주문 재조회 — 적용 ' + (res.applied || 0) + '건' + (res.recheck ? ' · 마감 ' + (res.recheck.closed_shipped || 0) + '/' + (res.recheck.canceled || 0) : ''), 'ok', 3200);
      state.knownReady = true;
      await loadPick();
    } catch (err) { toast(err.message, 'err', 3800); }
  });
  $('#pickList').addEventListener('click', async (e) => {
    const open = e.target.closest('[data-open-pick]');
    const pr = e.target.closest('[data-print-order]');
    const un = e.target.closest('[data-unprint-order]');
    if (open) openPick(open.dataset.openPick);
    else if (pr) printOrderSheet(pr.dataset.printOrder);
    else if (un) {
      try { await rpc('fc_unmark_order_printed', { p_order_id: un.dataset.unprintOrder }); toast('미출력으로 되돌렸습니다', 'ok'); await loadPick(); }
      catch (err) { toast(err.message, 'err'); }
    }
  });
  const pickScanGo = () => {
    const input = $('#pickScanInput'); const raw = input.value.trim(); input.value = '';
    if (!raw) return;
    const ctx = state.pick.ctx;
    // 피킹 모달이 열려 있고 입력값이 주문번호 형태가 아니면 물건 스캔으로 처리
    if (ctx && ctx.ctl && document.body.contains(ctx.ctl.modal) && !orderIdFromCode(raw)) {
      const mi = $('#pickItemInput', ctx.ctl.modal);
      if (mi) { mi.value = raw; submitPickItemScan(); return; }
    }
    const oid = orderIdFromCode(raw);
    if (oid) { openPick(oid); return; }
    // 혹시 주문번호 하이픈 없이 15자리로 들어온 경우 시도
    const digits = raw.replace(/[^0-9]/g, '');
    if (/^[0-9]{15}$/.test(digits)) { openPick(digits.slice(0, 8) + '-' + digits.slice(8)); return; }
    if (ctx) {
      // 주문번호가 아니고 모달도 입력창이 없는 경우 → 새 조회로 시도
      toast('주문서 바코드(주문번호)를 스캔하세요', 'err'); playErr();
    } else {
      toast('주문서 바코드(주문번호)를 스캔하세요', 'err'); playErr();
    }
  };
  $('#btnPickScanGo').addEventListener('click', pickScanGo);
  $('#pickScanInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); pickScanGo(); } });
  $('#pickScanInput').addEventListener('change', () => { const v = $('#pickScanInput').value.trim(); if (v) pickScanGo(); });

  // ---- 2. 상품 포장 (짝짓기 · 송장 · 2차 검수 · 무송장 포장 완료) ----
  $('#packKpi').addEventListener('click', (e) => { const k = e.target.closest('[data-pack-filter]'); if (!k) return; state.pack.filter = k.dataset.packFilter; renderPack(); });
  $('#packChips').addEventListener('click', (e) => { const c = e.target.closest('[data-pack-filter]'); if (!c) return; state.pack.filter = c.dataset.packFilter; renderPack(); });
  $('#packSearch').addEventListener('input', debounce((e) => { state.pack.search = e.target.value; renderPack(); }, 180));
  $('#btnPackRefresh').addEventListener('click', async () => { await loadPack(); toast('상품 포장 새로고침', 'ok', 1200); });
  $('#packSelectAll').addEventListener('change', (e) => {
    if (e.target.checked) state.pack.orders.forEach((o) => state.pack.selected.add(o.order_id));
    else state.pack.selected.clear();
    renderPack();
  });
  $('#btnPairSelected').addEventListener('click', actPairSelected);
  $('#btnUnpairSelected').addEventListener('click', async () => {
    const { linkByOrder } = packGroupData();
    const shipIds = Array.from(new Set(Array.from(state.pack.selected).map((id) => (linkByOrder.get(id) || {}).shipment_id).filter(Boolean)));
    if (!shipIds.length) { toast('짝짓기를 해제할 묶음이 선택에 없습니다', 'err'); return; }
    if (shipIds.length > 1) { toast('한 번에 하나의 묶음만 해제할 수 있습니다. 묶음별로 선택하세요', 'err', 3200); return; }
    await actUnpair(shipIds[0]);
  });
  $('#packList').addEventListener('change', (e) => {
    const cb = e.target.closest('[data-pack-check]');
    if (!cb) return;
    if (cb.checked) state.pack.selected.add(cb.dataset.packCheck);
    else state.pack.selected.delete(cb.dataset.packCheck);
    renderPack();
  });
  $('#packList').addEventListener('click', (e) => {
    const pr = e.target.closest('[data-print-order]');
    const ot = e.target.closest('[data-order-track]');
    const gt = e.target.closest('[data-group-track]');
    const un = e.target.closest('[data-unpair]');
    const nt = e.target.closest('[data-pack-no-tracking]');
    const ng = e.target.closest('[data-pack-no-tracking-group]');
    const gc = e.target.closest('[data-group-clear]');
    const ro = e.target.closest('[data-pack-remove-order]');
    if (pr) printOrderSheet(pr.dataset.printOrder);
    else if (ot) openOrderTracking(ot.dataset.orderTrack);
    else if (gt) openTrackingModal(Number(gt.dataset.groupTrack));
    else if (un) actUnpair(Number(un.dataset.unpair));
    else if (ng) actPackNoTrackingGroup(Number(ng.dataset.packNoTrackingGroup));
    else if (nt) actPackNoTracking(nt.dataset.packNoTracking);
    else if (gc) actClearTracking(Number(gc.dataset.groupClear));
    else if (ro) actRemoveOrderFromShipment(Number(ro.dataset.packRemoveShip), ro.dataset.packRemoveOrder);
  });
  const verifyScanGo = async () => handleVerifyScanInput();
  $('#btnVerifyScanGo').addEventListener('click', verifyScanGo);
  $('#verifyScanInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); verifyScanGo(); } });
  $('#verifyScanInput').addEventListener('change', () => { const v = $('#verifyScanInput').value.trim(); if (v) verifyScanGo(); });

  // ---- 3. 발송 대기 (무송장 출고 방식 → 출고 완료 · 카페24 송장번호 일괄 전송 2단계 확인) ----
  $('#readyKpi').addEventListener('click', (e) => { const k = e.target.closest('[data-ready-filter]'); if (!k) return; state.ready.filter = k.dataset.readyFilter; renderReady(); });
  $('#readyChips').addEventListener('click', (e) => { const c = e.target.closest('[data-ready-filter]'); if (!c) return; state.ready.filter = c.dataset.readyFilter; renderReady(); });
  $('#readySearch').addEventListener('input', debounce((e) => { state.ready.search = e.target.value; renderReady(); }, 180));
  $('#btnReadyRefresh').addEventListener('click', async () => { await loadReady(); toast('발송 대기 새로고침', 'ok', 1200); });
  $('#readySelectAll').addEventListener('change', (e) => {
    const { groups } = readyGroupData();
    const eligible = groups.filter((g) => readyIsEligible(g.ship)).map((g) => Number(g.ship.shipment_id));
    if (e.target.checked) eligible.forEach((id) => state.ready.selected.add(id));
    else state.ready.selected.clear();
    renderReady();
  });
  $('#readyList').addEventListener('change', (e) => {
    const cb = e.target.closest('[data-ready-check]');
    if (cb) {
      const sid = Number(cb.dataset.readyCheck);
      if (cb.checked) state.ready.selected.add(sid); else state.ready.selected.delete(sid);
      renderReady();
      return;
    }
    const hs = e.target.closest('[data-handoff-select]');
    if (hs) state.ready.handoff[Number(hs.dataset.handoffSelect)] = hs.value;
  });
  $('#readyList').addEventListener('click', (e) => {
    const pr = e.target.closest('[data-print-order]');
    const rt = e.target.closest('[data-ready-track]');
    const rc = e.target.closest('[data-ready-clear-track]');
    const rv = e.target.closest('[data-ready-revert]');
    const ma = e.target.closest('[data-ready-merge-add]');
    const ro = e.target.closest('[data-ready-remove-order]');
    const hc = e.target.closest('[data-handoff-complete]');
    if (pr) printOrderSheet(pr.dataset.printOrder);
    else if (rt) openTrackingModal(Number(rt.dataset.readyTrack), state.ready.shipments.get(Number(rt.dataset.readyTrack)));
    else if (rc) actClearTracking(Number(rc.dataset.readyClearTrack));
    else if (rv) actReadyRevert(Number(rv.dataset.readyRevert), rv);
    else if (ma) openAddOrdersModal(Number(ma.dataset.readyMergeAdd));
    else if (ro) actRemoveOrderFromShipment(Number(ro.dataset.readyRemoveShip), ro.dataset.readyRemoveOrder);
    else if (hc) actHandoffComplete(Number(hc.dataset.handoffComplete));
  });
  $('#btnDispatchConfirm').addEventListener('click', openDispatchConfirmModal);
  $('#btnDispatchJobs').addEventListener('click', openDispatchJobs);

  // ---- 4. 완료·발송내역 ----
  $('#doneKpi').addEventListener('click', (e) => { const k = e.target.closest('[data-done-filter]'); if (!k) return; state.done.filter = k.dataset.doneFilter; renderDone(); });
  $('#doneChips').addEventListener('click', (e) => { const c = e.target.closest('[data-done-filter]'); if (!c) return; state.done.filter = c.dataset.doneFilter; renderDone(); });
  $('#doneSearch').addEventListener('input', debounce((e) => { state.done.search = e.target.value; renderDone(); }, 180));
  $('#doneRange').addEventListener('change', async (e) => { state.done.range = e.target.value; await loadDone(); });
  $('#btnDoneRefresh').addEventListener('click', async () => { await loadDone(); toast('완료 내역 새로고침', 'ok', 1200); });
  $('#doneList').addEventListener('click', (e) => {
    const pr = e.target.closest('[data-print-order]');
    if (pr) printOrderSheet(pr.dataset.printOrder);
  });

  // ---- 5. 입고·라벨 ----
  $('#inboundSubtabs').addEventListener('click', (e) => { const b = e.target.closest('.subtab'); if (b) setInboundSubtab(b.dataset.subtab); });
  bindCategoryCascade('in', state.in, () => { state.in.page = 1; renderInboundItems(); });
  bindPrefixSelect('inPrefix', state.in, () => { state.in.page = 1; renderInboundItems(); });
  $('#inSearch').addEventListener('input', debounce((e) => { state.in.search = e.target.value; state.in.page = 1; renderInboundItems(); }, 200));
  $('#inItemTable').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-in-sku]'); if (!tr) return;
    state.in.selectedSku = tr.dataset.inSku; renderInboundItems(); $('#inQty').focus();
  });
  $('#btnInSubmit').addEventListener('click', submitInbound);
  $('#btnLabelPreview').addEventListener('click', () => openLabelPreview());
  $('#unprintedSearch').addEventListener('input', debounce((e) => { state.labels.printSearch = e.target.value; renderUnprinted(); }, 200));
  $('#btnUnprintedRefresh').addEventListener('click', async () => { await loadUnprinted(); toast('미출력 목록 새로고침', 'ok', 1200); });
  $('#btnUnprintedAll').addEventListener('click', () => { state.labels.unprinted.forEach((g) => { state.labels.qty[g.sku] = 1; }); renderUnprinted(); toast('모든 품목 1매씩으로 맞췄습니다', '', 1500); });
  $('#unprintedList').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-unp-qty]'); if (!inp) return;
    const sku = inp.dataset.unpQty; let v = Math.max(0, Math.floor(Number(inp.value || 0)));
    const g = state.labels.unprinted.find((x) => x.sku === sku);
    if (g && v > g.serials.length) { v = g.serials.length; inp.value = String(v); }
    state.labels.qty[sku] = v;
  });
  $('#unprintedList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unp-max]'); if (!b) return;
    const g = state.labels.unprinted.find((x) => x.sku === b.dataset.unpMax);
    if (g) { state.labels.qty[g.sku] = g.serials.length; renderUnprinted(); }
  });
  $('#btnPrintSelected').addEventListener('click', async () => {
    const rows = [];
    state.labels.unprinted.forEach((g) => {
      const n = Math.min(g.serials.length, Math.max(0, Math.floor(Number(state.labels.qty[g.sku] || 0))));
      for (let i = 0; i < n; i++) rows.push(labelRowFromSerial(g.serials[i], g.sku));
    });
    if (!rows.length) { toast('출력 매수를 1 이상 입력하세요', 'err'); return; }
    if (rows.length > 800) { toast('한 배치는 800매까지입니다', 'err'); return; }
    try { await printSerialsFlow(rows, { preset: $('#lblPreset').value, startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'RECEIVE', title: '고유번호 라벨' }); }
    catch (err) { toast(err.message, 'err', 4000); }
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
      const rows = serials.map((s) => labelRowFromSerial(s, map.get(s)));
      await printSerialsFlow(rows, { preset: $('#lblPreset').value, startCell: Number($('#lblStart').value || 1), format: $('#lblFormat').value, kind: 'REPRINT', title: '재출력 (REPRINT)' });
    } catch (err) { toast(err.message, 'err', 4000); }
  });
  $('#btnBatchRefresh').addEventListener('click', async () => { await loadBatches(); toast('라벨 배치 새로고침', 'ok', 1200); });
  $('#convFilter').addEventListener('change', (e) => { state.labels.convFilter = e.target.value; state.labels.page = 1; renderConvTable(); });
  $('#convSearch').addEventListener('input', debounce((e) => { state.labels.convSearch = e.target.value; state.labels.page = 1; renderConvTable(); }, 200));
  $('#convTable').addEventListener('click', (e) => {
    const auditBtn = e.target.closest('[data-conv-audit]'); const labelBtn = e.target.closest('[data-conv-label]');
    if (auditBtn) openAuditSubmitModal(auditBtn.dataset.convAudit);
    else if (labelBtn) openBulkLabelModal(labelBtn.dataset.convLabel);
  });

  // ---- 재고 일괄 라벨 발급·인쇄 ----
  bindCategoryCascade('bulk', state.bulk, () => { state.bulk.page = 1; renderBulkLabels(); });
  bindPrefixSelect('bulkPrefix', state.bulk, () => { state.bulk.page = 1; renderBulkLabels(); });
  bindSmartSearch('#bulkSearch', '#bulkSearchClear', (v) => { state.bulk.search = v; state.bulk.page = 1; renderBulkLabels(); });
  $('#bulkOnlyUnlabeled').addEventListener('change', (e) => { state.bulk.onlyUnlabeled = e.target.checked; state.bulk.page = 1; renderBulkLabels(); });
  $('#lblPreset').addEventListener('change', () => updateBulkSummary());
  $('#btnBulkSelectAll').addEventListener('click', () => {
    const rows = bulkFilteredRows().filter((r) => (r.unlabeled_qty || 0) > 0);
    rows.forEach((r) => {
      state.bulk.selected.add(r.sku);
      if (!(Number(state.bulk.qty[r.sku]) > 0)) state.bulk.qty[r.sku] = r.unlabeled_qty;
    });
    renderBulkLabels();
    toast(rows.length ? ('현재 목록 ' + rows.length + '품목을 선택했습니다') : '현재 목록에 미부착 수량이 있는 품목이 없습니다', rows.length ? 'ok' : 'err', 1800);
  });
  $('#btnBulkClear').addEventListener('click', () => { state.bulk.selected.clear(); renderBulkLabels(); });
  $('#btnBulkOne').addEventListener('click', () => {
    if (!state.bulk.selected.size) { toast('먼저 품목을 체크하세요', 'err'); return; }
    let n = 0;
    Array.from(state.bulk.selected).forEach((sku) => {
      const r = bulkRow(sku);
      if (r && (r.unlabeled_qty || 0) > 0) { state.bulk.qty[sku] = 1; n += 1; } else state.bulk.selected.delete(sku);
    });
    renderBulkLabels();
    toast('선택 ' + n + '품목을 1매씩으로 맞췄습니다', 'ok', 1600);
  });
  $('#btnBulkFull').addEventListener('click', () => {
    if (!state.bulk.selected.size) { toast('먼저 품목을 체크하세요', 'err'); return; }
    let n = 0;
    Array.from(state.bulk.selected).forEach((sku) => {
      const r = bulkRow(sku);
      if (r && (r.unlabeled_qty || 0) > 0) { state.bulk.qty[sku] = r.unlabeled_qty; n += 1; } else state.bulk.selected.delete(sku);
    });
    renderBulkLabels();
    toast('선택 ' + n + '품목을 미부착 전량으로 맞췄습니다', 'ok', 1600);
  });
  $('#bulkLabelTable').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-bulk-qty]'); if (!inp) return;
    const sku = inp.dataset.bulkQty; const row = bulkRow(sku); if (!row) return;
    const raw = inp.value === '' ? 0 : Number(inp.value);
    const v = clampIssueQty(raw, row.unlabeled_qty);
    state.bulk.qty[sku] = v;
    syncBulkRowSelection(inp, v);
  });
  $('#bulkLabelTable').addEventListener('change', (e) => {
    const qInp = e.target.closest('[data-bulk-qty]');
    if (qInp) {
      const sku = qInp.dataset.bulkQty; const row = bulkRow(sku); if (!row) return;
      const v = clampIssueQty(qInp.value, row.unlabeled_qty);
      qInp.value = String(v);
      state.bulk.qty[sku] = v;
      syncBulkRowSelection(qInp, v);
      return;
    }
    const cb = e.target.closest('[data-bulk-check]'); if (!cb) return;
    const sku = cb.dataset.bulkCheck; const row = bulkRow(sku);
    if (!row || !((row.unlabeled_qty || 0) > 0)) { cb.checked = false; return; }
    if (cb.checked) {
      state.bulk.selected.add(sku);
      if (!(Number(state.bulk.qty[sku]) > 0)) state.bulk.qty[sku] = row.unlabeled_qty;
    } else state.bulk.selected.delete(sku);
    const tr = cb.closest('tr');
    if (tr) {
      tr.classList.toggle('bulk-row-on', cb.checked);
      const qi = tr.querySelector('[data-bulk-qty]');
      if (qi && cb.checked) qi.value = String(clampIssueQty(state.bulk.qty[sku], row.unlabeled_qty));
    }
    updateBulkSummary();
  });
  $('#btnBulkIssue').addEventListener('click', actBulkIssue);
  // ---- 대량 인쇄 대기 큐 ----
  $('#bulkSplitUnit').addEventListener('change', (e) => {
    const v = clampSplitQty(e.target.value);
    state.bulk.splitQty = v;
    try { localStorage.setItem(BULK_SPLIT_KEY, String(v)); } catch (err) {}
    const q = state.bulk.queue;
    if (q && Array.isArray(q.batches) && q.batches.length) {
      if (q.batches.every((b) => b.status === 'pending')) {
        // 아직 아무 배치도 발급하지 않았으면 새 분할 단위로 다시 나눈다.
        const merged = [];
        q.batches.forEach((b) => (b.items || []).forEach((x) => {
          const hit = merged.find((m) => m.sku === x.sku);
          if (hit) hit.qty += x.qty; else merged.push({ sku: x.sku, qty: x.qty });
        }));
        if (rebuildQueueWithItems(q, merged, v)) toast('분할 단위 ' + fmtNum(v) + '장으로 대기 큐를 다시 나눴습니다 (' + q.batches.length + '개 배치)', 'ok', 2600);
      } else {
        toast('이미 발급된 배치가 있어 새 분할 단위는 다음 대기 큐부터 적용됩니다', '', 2800);
      }
    }
    updateBulkSummary();
  });
  $('#btnQueueClear').addEventListener('click', () => {
    const q = state.bulk.queue;
    if (!q) return;
    if (!confirm('대량 인쇄 대기 큐를 비울까요?\n이미 발급된 고유번호와 [최근 라벨 배치] 기록은 그대로 남습니다.')) return;
    state.bulk.queue = null;
    state.bulk.queueRows = {};
    saveBulkQueue();
    renderBulkQueue();
    const st = $('#bulkIssueStatus'); if (st) st.textContent = '';
    toast('대량 인쇄 대기 큐를 비웠습니다', 'ok', 2000);
  });
  $('#bulkQueueList').addEventListener('click', async (e) => {
    const issueBtn = e.target.closest('[data-queue-issue]');
    const openBtn = e.target.closest('[data-queue-open]');
    if (issueBtn) await issueQueueBatch(Number(issueBtn.dataset.queueIssue));
    else if (openBtn) await openQueueBatch(Number(openBtn.dataset.queueOpen));
  });

  // ---- 예비 스티커 발급·인쇄 (PREPRINTED · 재고 수량 무변경) ----
  bindCategoryCascade('pp', state.preprint, () => { state.preprint.page = 1; renderPreprintTable(); });
  bindPrefixSelect('ppPrefix', state.preprint, () => { state.preprint.page = 1; renderPreprintTable(); });
  {
    const pb = $('#ppBoundary');
    if (pb) {
      pb.checked = !!state.preprint.boundary;
      pb.addEventListener('change', () => {
        state.preprint.boundary = !!pb.checked;
        state.preprint.page = 1;
        renderPreprintTable({ sync: true });
      });
    }
    syncPpUnitSelect();
  }
  $('#ppUnit').addEventListener('change', (e) => { state.preprint.unit = ppUnitInfo(e.target.value).id; state.preprint.page = 1; renderPreprintTable(); });
  bindSmartSearch('#ppSearch', '#ppSearchClear', (v) => { state.preprint.search = v; state.preprint.page = 1; renderPreprintTable(); });
  $('#btnPpSelectAll').addEventListener('click', () => {
    const rows = ppFilteredRows();
    rows.forEach((r) => state.preprint.selected.add(r.sku));
    renderPreprintTable();
    toast(rows.length ? ('현재 목록 ' + fmtNum(rows.length) + '품목을 선택했습니다' + (ppUnit() === 'direct' ? ' · 발급 매수는 기본 1매입니다' : '')) : '선택할 품목이 없습니다', rows.length ? 'ok' : 'err', 2200);
  });
  $('#btnPpClear').addEventListener('click', () => { state.preprint.selected.clear(); renderPreprintTable(); });
  $('#ppTable').addEventListener('change', (e) => {
    const cb = e.target.closest('[data-pp-check]');
    const qi = e.target.closest('[data-pp-qty]');
    if (qi) {
      const sku = qi.dataset.ppQty; const v = clampPreprintQty(qi.value); qi.value = String(v);
      state.preprint.qty[sku] = v; updatePpSummary(); return;
    }
    if (!cb) return;
    const sku = cb.dataset.ppCheck;
    if (cb.checked) { state.preprint.selected.add(sku); if (ppUnit() === 'direct' && !state.preprint.qty[sku]) state.preprint.qty[sku] = 1; }
    else state.preprint.selected.delete(sku);
    const tr = cb.closest('tr'); if (tr) tr.classList.toggle('bulk-row-on', cb.checked);
    updatePpSummary();
  });
  $('#ppTable').addEventListener('input', (e) => {
    const qi = e.target.closest('[data-pp-qty]'); if (!qi) return;
    state.preprint.qty[qi.dataset.ppQty] = clampPreprintQty(qi.value === '' ? 1 : qi.value);
    updatePpSummary();
  });
  $('#btnPpQueue').addEventListener('click', actPreprintQueueBuild);
  $('#btnPpQueueBulkIssue').addEventListener('click', actPreprintQueueBulkIssue);
  $('#btnPpQueueClear').addEventListener('click', () => {
    const q = state.preprint.queue; if (!q) return;
    if (!confirm('예비 스티커 인쇄 대기 큐를 비울까요?\n이미 발급된 예비 스티커와 [최근 라벨 배치] 기록은 그대로 남습니다.')) return;
    state.preprint.queue = null; state.preprint.queueRows = {};
    savePreprintQueue(); renderPreprintQueue();
    const st = $('#ppStatus'); if (st) st.textContent = '';
    toast('예비 스티커 대기 큐를 비웠습니다', 'ok', 2000);
  });
  $('#ppQueueList').addEventListener('click', async (e) => {
    const issueBtn = e.target.closest('[data-ppq-issue]');
    const openBtn = e.target.closest('[data-ppq-open]');
    if (issueBtn) await issuePreprintBatch(Number(issueBtn.dataset.ppqIssue));
    else if (openBtn) await openPreprintBatch(Number(openBtn.dataset.ppqOpen));
  });

  // ---- 4. 재고 ----
  bindCategoryCascade('stock', state.stock, () => { state.stock.page = 1; renderStock(); });
  bindPrefixSelect('stockPrefix', state.stock, () => { state.stock.page = 1; renderStock(); });
  $('#stockPart').addEventListener('change', (e) => { state.stock.part = e.target.value; state.stock.page = 1; renderStock(); });
  $('#stockMigration').addEventListener('change', (e) => { state.stock.migration = e.target.value; state.stock.page = 1; renderStock(); });
  $('#stockOnlyStock').addEventListener('change', (e) => { state.stock.onlyStock = e.target.checked; state.stock.page = 1; renderStock(); });
  // v2.11.5: [바코드 상세 보기] 토글 — 켜면 종전 10칸·8개 숫자, 꺼지면 단순 3칸·4개 숫자. 선택은 이 브라우저에 저장.
  $('#stockDetailToggle').addEventListener('change', (e) => { state.stockDetail = !!e.target.checked; saveStockDetailPref(state.stockDetail); state.stock.page = 1; renderStock(); });
  bindSmartSearch('#stockSearch', '#stockSearchClear', (v) => { state.stock.search = v; state.stock.page = 1; renderStock(); });
  $('#btnStockExcel').addEventListener('click', downloadStockExcel);
  $('#btnCatalogSync').addEventListener('click', syncCatalogNow);
  $('#btnStockLabelPick').addEventListener('click', async () => {
    const b = stockFilterToBulk(state.stock);
    state.bulk.cat1 = b.cat1; state.bulk.cat2 = b.cat2; state.bulk.cat3 = b.cat3; state.bulk.cat4 = b.cat4;
    state.bulk.search = b.search;
    state.bulk.prefix = b.prefix || '';
    state.bulk.onlyUnlabeled = true;
    state.bulk.page = 1;
    state.bulk.selected.clear();
    state.bulk.qty = {};
    state.inboundSubtab = 'labels';
    $$('#inboundSubtabs .subtab').forEach((x) => x.classList.toggle('active', x.dataset.subtab === 'labels'));
    $('#sub-inbound').hidden = true;
    $('#sub-labels').hidden = false;
    const st = $('#bulkIssueStatus'); if (st) st.textContent = '';
    renderBulkLabels({ sync: true }); // 넘어오자마자 승계된 필터·목록·요약을 먼저 보여 준다(이어서 loadLabels 가 최신 재고로 다시 그린다)
    await switchView('inbound');
    const n = bulkFilteredRows().length;
    const panel = $('#bulkLabelPanel'); if (panel && panel.scrollIntoView) { try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
    toast(n ? ('현재 재고 분류·검색어를 그대로 가져왔습니다 · 미부착 ' + n + '품목')
      : '이 조건에 미부착 수량이 있는 품목이 없습니다 — 분류를 넓히거나 “미부착 수량 있는 품목만”을 해제해 보세요', n ? 'ok' : '', 3200);
  });
  $('#btnStockReset').addEventListener('click', () => {
    // 바인딩된 리스너들이 state.stock 객체 참조를 들고 있으므로 새 객체로 교체하지 않고 제자리에서 비운다.
    Object.assign(state.stock, { page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '', part: '', migration: '', onlyStock: false });
    renderCategoryCascade('stock', state.stock);
    $('#stockPart').value = ''; $('#stockMigration').value = ''; $('#stockOnlyStock').checked = false; $('#stockSearch').value = '';
    const sc = $('#stockSearchClear'); if (sc) sc.hidden = true;
    renderStock();
  });
  $('#stockTable').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-stock-sku]'); if (tr) openStockDetail(tr.dataset.stockSku); });

  // ---- 6. 반품 ----
  $('#btnRetScanGo').addEventListener('click', () => { const v = $('#retScanInput').value.trim(); if (v) { $('#retScanInput').value = ''; lookupSerial(v); } });
  $('#retScanInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); const v = e.target.value.trim(); if (v) { e.target.value = ''; lookupSerial(v); } } });
  $('#btnReturnSync').addEventListener('click', syncReturns);

  // ---- 7. 내역 ----
  $('#btnLogSearch').addEventListener('click', async () => {
    state.logs.from = $('#logFrom').value; state.logs.to = $('#logTo').value; state.logs.group = $('#logGroup').value; state.logs.search = $('#logSearch').value.trim(); state.logs.page = 1;
    await Promise.all([loadLogRows(), loadLogSummary()]);
  });
  $('#btnLogToday').addEventListener('click', async () => {
    const t = todayKst(); $('#logFrom').value = t; $('#logTo').value = t; state.logs.from = t; state.logs.to = t; state.logs.page = 1;
    await Promise.all([loadLogRows(), loadLogSummary()]);
  });
  $('#logSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnLogSearch').click(); });
  $('#logTable').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-log-serial]'); if (!b) return;
    const sn = b.dataset.logSerial;
    await switchView('returns');
    const inp = $('#retScanInput'); if (inp) inp.value = sn;
    lookupSerial(sn);
  });
  $('#btnLogCsv').addEventListener('click', downloadLogsCsv);

  // ---- 8. 설정 ----
  $('#setOrderAlert').addEventListener('change', (e) => {
    device.orderAlert = e.target.checked; saveDevice(); updateAlertButton();
    if (device.orderAlert) { unlockAudio(); dingDong(); }
  });
  $('#btnTestAlert').addEventListener('click', () => { unlockAudio(); dingDong(); toast(device.orderAlert ? '딩동 — 새 주문 알림 소리입니다' : '알림음이 꺼져 있습니다. 위 스위치를 켜세요', device.orderAlert ? 'ok' : ''); });
  $('#btnTestSiren').addEventListener('click', () => {
    unlockAudio();
    if (!device.sound) { toast('효과음이 꺼져 있습니다. 위 [효과음] 스위치를 켜세요', '', 2600); return; }
    soundPack.stopAll(); playErr();
    toast('오류 알림음 — 지금 고른 빨간색 소리입니다', 'err', 2200);
  });
  $('#setSound').addEventListener('change', (e) => { device.sound = e.target.checked; saveDevice(); });
  $('#setVolume').addEventListener('input', (e) => { device.volume = Number(e.target.value); saveDevice(); });
  $('#setAutoFocus').addEventListener('change', (e) => { device.autoFocus = e.target.checked; saveDevice(); });
  $('#setVibe').addEventListener('change', (e) => { device.vibe = e.target.checked; saveDevice(); });
  /* v2.10.8: 🔔 스캔 알림 소리 설정 카드 — 클릭 즉시 선택+저장+미리듣기 */
  $('#soundVolume').addEventListener('input', (e) => {
    const v = Math.max(0, Math.min(100, Number(e.target.value) || 0));
    soundPack.updatePrefs({ volume: v });
    const volVal = $('#soundVolumeVal'); if (volVal) volVal.textContent = v + '%';
  });
  $('#soundVolume').addEventListener('change', () => { unlockAudio(); soundPack.preview('ok'); });
  $('#soundMuted').addEventListener('change', (e) => {
    soundPack.updatePrefs({ muted: !!e.target.checked });
    if (!e.target.checked) { unlockAudio(); soundPack.preview('ok'); }
    toast(e.target.checked ? '스캔 알림음 음소거됨' : '스캔 알림음 켜짐', '', 1500);
  });
  $('#btnSoundReset').addEventListener('click', () => {
    soundPack.resetPrefs(); renderSoundSettings();
    toast('알림 소리를 전체 기본값으로 되돌렸습니다', 'ok', 1800);
  });
  $('#btnSoundTestOk').addEventListener('click', () => { unlockAudio(); soundPack.preview('ok'); toast('🟢 정상 스캔 소리 테스트', '', 1200); });
  $('#btnSoundTestDone').addEventListener('click', () => { unlockAudio(); soundPack.preview('done'); toast('✅ 검수 완료 소리 테스트', '', 1200); });
  $('#btnSoundTestErr').addEventListener('click', () => { unlockAudio(); soundPack.preview('err'); toast('🔴 오류 소리 테스트', 'err', 1200); });
  /* v2.11.3: 송장 스캔 건수 음성 안내 토글 · [미리 듣기: 세 건] */
  $('#soundCountVoice').addEventListener('change', (e) => {
    soundPack.updatePrefs({ countVoice: !!e.target.checked });
    if (e.target.checked) unlockAudio();
    toast(e.target.checked ? '송장 스캔 건수 음성 안내 켜짐' : '송장 스캔 건수 음성 안내 꺼짐', '', 1500);
  });
  $('#btnCountVoicePreview').addEventListener('click', () => {
    unlockAudio();
    soundPack.previewCountVoice(3, false);
    toast('건수 음성 미리듣기 · ' + countVoiceLabel(3, false), '', 1400);
  });
  /* v2.11.4: [미리 듣기: 추가 한 건] — 기존 검수가 유지된 추가 주문 건(11/11 중 10 완료 → 추가 1건) 음성 */
  $('#btnCountAddVoicePreview').addEventListener('click', () => {
    unlockAudio();
    soundPack.previewCountVoice(11, false, 10);
    toast('건수 음성 미리듣기 · ' + countVoiceLabel(11, false, 10), '', 1400);
  });
  $('#soundOptionSections').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-sound-slot]');
    if (chip) { unlockAudio(); selectSoundSetting(chip.dataset.soundSlot, chip.dataset.soundId); return; }
    const listen = e.target.closest('[data-sound-preview-slot]');
    if (listen) {
      unlockAudio();
      soundPack.preview(listen.dataset.soundPreviewSlot, listen.dataset.soundPreviewId);
      toast('미리듣기 · ' + soundLabel(listen.dataset.soundPreviewSlot, listen.dataset.soundPreviewId), '', 1400);
    }
  });
  $('#btnPackSoundLink').addEventListener('click', () => { openSoundSettingsFromPack(); });
  $('#btnMyPassword').addEventListener('click', () => {
    formModal({
      title: '비밀번호 변경',
      fields: [{ name: 'password', label: '새 비밀번호 (6자 이상)', type: 'password', value: '', span2: true }],
      submitText: '변경',
      onSubmit: async (v) => { await rpc('wms_change_my_password', { p_password: v.password }); toast('비밀번호를 변경했습니다', 'ok'); }
    });
  });
  $('#btnTutorialAgain').addEventListener('click', () => { startTour(); });
  $('#btnGoAccounts').addEventListener('click', () => { const el = $('#accountsSec'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  $('#btnOpsOrderRefresh').addEventListener('click', () => $('#btnOrderRefresh').click());
  $('#btnOpsReturnSync').addEventListener('click', syncReturns);
  $('#btnOpsHealth').addEventListener('click', refreshHealth);
  $('#btnAccountsRefresh').addEventListener('click', refreshAccounts);
  $('#btnUserNew').addEventListener('click', openUserNewModal);

  loadDevice();
  renderSoundSettings();

  // ---- 9. 수정 요청 게시판 (v2.10.0) ----
  initReqForm();
  $('#reqForm').addEventListener('submit', (e) => { e.preventDefault(); submitChangeRequest(); });
  $('#reqFiles').addEventListener('change', (e) => { addReqImages(e.target.files); e.target.value = ''; });
  $('#reqPreviews').addEventListener('click', (e) => {
    const b = e.target.closest('[data-req-img-remove]'); if (!b) return;
    const i = Number(b.dataset.reqImgRemove);
    const im = state.req.images[i];
    if (!im) return;
    try { URL.revokeObjectURL(im.url); } catch (err) {}
    state.req.images.splice(i, 1); renderReqPreviews(); showReqError('');
  });
  $('#reqChips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-req-filter]'); if (!c) return;
    state.req.filter = c.dataset.reqFilter; renderRequests();
  });
  $('#btnReqRefresh').addEventListener('click', async () => {
    try { await loadRequests(); toast('수정 요청 새로고침', 'ok', 1200); }
    catch (err) { toast(err.message || '불러오지 못했어요', 'err', 3200); }
  });
  $('#reqList').addEventListener('click', (e) => {
    const t = e.target.closest('[data-req-image]'); if (t) openReqImage(t.dataset.reqImage);
  });
  $('#reqAuthor').addEventListener('change', (e) => saveReqAuthor(e.target.value));
}

/* =====================================================================
   v2.10.0: 수정 요청 게시판 — fc_change_requests · 비공개 Storage fixcon-request-images
   ===================================================================== */
const CR_IMG_URL_TTL = 3600;

function randToken(n) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  try {
    const arr = new Uint32Array(n); crypto.getRandomValues(arr);
    for (let i = 0; i < n; i++) s += chars[arr[i] % chars.length];
  } catch (e) {
    for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  }
  return s;
}

function loadReqAuthor() {
  try { return localStorage.getItem(CR_AUTHOR_KEY) || ''; } catch (e) { return ''; }
}
function saveReqAuthor(name) {
  try { localStorage.setItem(CR_AUTHOR_KEY, String(name == null ? '' : name).trim().slice(0, 40)); } catch (e) {}
}

function applyReqBadge(n) {
  const count = Math.max(0, Number(n) || 0);
  $$('[data-req-badge]').forEach((el) => {
    if (count > 0) { el.hidden = false; el.textContent = String(count); }
    else { el.hidden = true; el.textContent = ''; }
  });
  state.req.openCount = count;
}

/* 상단 [수정 요청] 탭 배지: 미완료(접수됨·확인 중·진행 중) 건수 */
async function refreshReqBadge() {
  try {
    const { data, error } = await sb.from('fc_change_requests').select('id,status').in('status', CR_OPEN_STATUSES).limit(500);
    if (error) return;
    applyReqBadge(openCount(data || []));
  } catch (e) {}
}

/* 첨부 사진은 비공개 버킷 → createSignedUrl(1시간) 로만 볼 수 있다 */
async function ensureReqSignedUrls(rows) {
  const paths = collectImagePaths(rows).filter((p) => !(p in state.req.signed));
  if (!paths.length) return;
  await Promise.all(paths.map(async (p) => {
    try {
      const { data, error } = await sb.storage.from(CR_IMAGE_BUCKET).createSignedUrl(p, CR_IMG_URL_TTL);
      state.req.signed[p] = (!error && data && data.signedUrl) ? data.signedUrl : '';
    } catch (e) { state.req.signed[p] = ''; }
  }));
}

async function loadRequests() {
  state.req.loading = true;
  state.req.signed = {};
  renderRequests();
  try {
    const rows = await fetchAll('fc_change_requests', '*', { order: 'created_at', asc: false, maxRows: 500 });
    state.req.rows = rows;
    state.req.loaded = true;
    applyReqBadge(openCount(rows));
    renderRequests();
    await ensureReqSignedUrls(rows);
    renderRequests();
  } finally { state.req.loading = false; }
}

function initReqForm() {
  const tabSel = $('#reqTab');
  if (tabSel && !tabSel.options.length) {
    tabSel.innerHTML = CR_TAB_OPTIONS.map((t) => '<option value="' + crEsc(t) + '">' + crEsc(t || '선택 없음') + '</option>').join('');
  }
  const catSel = $('#reqCategory');
  if (catSel && !catSel.options.length) {
    catSel.innerHTML = CR_CATEGORIES.map((c) => '<option value="' + crEsc(c) + '">' + crEsc(c) + '</option>').join('');
  }
  const prSel = $('#reqPriority');
  if (prSel && !prSel.options.length) {
    prSel.innerHTML = CR_PRIORITIES.map((p) => '<option value="' + crEsc(p) + '">' + crEsc(p) + '</option>').join('');
  }
  if (prSel) prSel.value = CR_DEFAULT_PRIORITY;
  const author = $('#reqAuthor');
  if (author && !author.value) author.value = loadReqAuthor();
  renderReqPreviews();
}

function showReqError(msg) {
  const el = $('#reqFormError'); if (!el) return;
  el.textContent = msg || ''; el.hidden = !msg;
}

function renderReqPreviews() {
  const wrap = $('#reqPreviews'); if (!wrap) return;
  const imgs = state.req.images;
  if (!imgs.length) { wrap.innerHTML = ''; wrap.hidden = true; return; }
  wrap.hidden = false;
  wrap.innerHTML = imgs.map((im, i) =>
    '<span class="req-preview" data-req-preview="' + i + '">' +
      '<img src="' + crEsc(im.url) + '" alt="첨부 미리보기" />' +
      '<button class="req-preview-x" type="button" data-req-img-remove="' + i + '" aria-label="사진 빼기" title="사진 빼기">&times;</button>' +
    '</span>').join('');
}

function clearReqImages() {
  state.req.images.forEach((im) => { try { URL.revokeObjectURL(im.url); } catch (e) {} });
  state.req.images = [];
  renderReqPreviews();
  const fi = $('#reqFiles'); if (fi) fi.value = '';
}

function addReqImages(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const { accepted, rejected } = acceptImageFiles(files, state.req.images.length, CR_MAX_IMAGES);
  accepted.forEach((f) => {
    state.req.images.push({ file: f, name: f.name || 'capture.png', url: URL.createObjectURL(f) });
  });
  renderReqPreviews();
  if (rejected.length) { showReqError(rejected[0].message); toast(rejected[0].message, 'err', 3200); }
  else showReqError('');
}

/* 화면 어디서나 Ctrl+V — 이미지가 있으면 사진으로, 글 붙여넣기는 그대로 둔다 */
document.addEventListener('paste', (e) => {
  if (state.view !== 'requests' || !state.session) return;
  const cd = e.clipboardData; if (!cd) return;
  const files = clipboardImageFiles(cd);
  if (!files.length) return;
  let text = '';
  try { text = cd.getData('text/plain') || ''; } catch (err) { text = ''; }
  const t = e.target && e.target.closest ? e.target : null;
  const editable = !!(t && t.closest('input:not([type=file]):not([type=checkbox]):not([type=radio]), textarea, [contenteditable="true"]'));
  if (text && editable) return;
  e.preventDefault();
  addReqImages(files);
});

async function submitChangeRequest() {
  if (state.req.busy) return;
  showReqError('');
  const payload = validateChangeRequest({
    title: $('#reqTitle').value,
    body: $('#reqBody').value,
    category: $('#reqCategory').value,
    priority: $('#reqPriority').value,
    tab_name: $('#reqTab').value,
    author_name: $('#reqAuthor').value,
    image_paths: state.req.images.map((im) => im.name)
  });
  if (!payload.ok) {
    showReqError(payload.message);
    toast(payload.message, 'err', 3200);
    const f = payload.field === 'body' ? $('#reqBody') : payload.field === 'title' ? $('#reqTitle') : null;
    if (f) f.focus();
    return;
  }
  const btn = $('#btnReqSubmit');
  state.req.busy = true;
  if (btn) { btn.disabled = true; btn.textContent = '등록 중…'; }
  const uploaded = [];
  try {
    const uid = state.user.id;
    const pending = state.req.images.slice();
    for (let i = 0; i < pending.length; i++) {
      const im = pending[i];
      const path = buildImagePath(uid, im.name, Date.now(), randToken(12));
      const { error } = await sb.storage.from(CR_IMAGE_BUCKET).upload(path, im.file, { contentType: im.file.type || 'image/png', cacheControl: '3600', upsert: false });
      if (error) throw new Error('사진 업로드에 실패했어요. ' + (error.message || ''));
      uploaded.push(path);
    }
    const res = await rpc('fc_submit_change_request', buildSubmitArgs({ ...payload.value, image_paths: uploaded }));
    if (!res || res.ok !== true) throw new Error((res && res.message) || '요청을 접수하지 못했어요');
    saveReqAuthor(payload.value.author_name);
    $('#reqTitle').value = ''; $('#reqBody').value = ''; $('#reqTab').value = '';
    clearReqImages();
    toast('요청이 접수됐어요. 확인 후 반영 여부를 안내드립니다.', 'ok', 3600);
    await loadRequests();
    const listEl = $('#reqList');
    if (listEl && listEl.scrollIntoView) { try { listEl.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
  } catch (err) {
    if (uploaded.length) { try { await sb.storage.from(CR_IMAGE_BUCKET).remove(uploaded); } catch (e2) {} }
    showReqError(err.message || '요청을 접수하지 못했어요');
    toast(err.message || '요청을 접수하지 못했어요', 'err', 4000);
  } finally {
    state.req.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '요청 등록'; }
  }
}

function renderReqChips() {
  const el = $('#reqChips'); if (!el) return;
  const c = filterCounts(state.req.rows);
  el.innerHTML = CR_FILTERS.map(([k, label]) =>
    '<button class="fc-chip' + (state.req.filter === k ? ' on' : '') + '" type="button" role="tab" aria-selected="' + (state.req.filter === k ? 'true' : 'false') + '" data-req-filter="' + k + '">' +
    crEsc(label) + '<span class="n">' + (c[k] || 0) + '</span></button>').join('');
}

function reqThumbHtml(path) {
  const url = state.req.signed[path];
  if (!url) return '<span class="req-thumb req-thumb-pending" title="사진을 불러오지 못했어요">' + (path in state.req.signed ? '사진 없음' : '불러오는 중') + '</span>';
  return '<button class="req-thumb" type="button" data-req-image="' + crEsc(path) + '" title="눌러서 크게 보기">' +
    '<img src="' + crEsc(url) + '" alt="첨부 사진" loading="lazy" /></button>';
}

function reqCardHtml(r) {
  const st = statusInfo(r.status);
  const meta = resolvedMeta(r);
  const imgs = (Array.isArray(r.image_paths) ? r.image_paths : []).map(reqThumbHtml).join('');
  const urgent = r.priority === '급함' ? '<span class="badge req-urgent">급함</span>' : '';
  const cat = r.category ? '<span class="badge neutral">' + crEsc(r.category) + '</span>' : '';
  const tab = r.tab_name ? '<span class="badge gray req-tabtag">화면 · ' + crEsc(r.tab_name) + '</span>' : '';
  const author = String(r.author_name || '').trim() || '이름 없음';
  return '<article class="req-card" data-req-card="' + crEsc(r.id) + '" data-req-status="' + crEsc(r.status) + '">' +
    '<div class="req-card-head">' +
      '<span class="badge ' + crEsc(st.cls) + '" data-req-status-badge="' + crEsc(r.status) + '">' + crEsc(st.label) + '</span>' + urgent + cat + tab +
      '<span class="req-no">#' + crEsc(r.id) + '</span>' +
    '</div>' +
    '<h3 class="req-title">' + crEsc(r.title) + '</h3>' +
    '<div class="req-body">' + crEsc(r.body) + '</div>' +
    (imgs ? '<div class="req-thumbs">' + imgs + '</div>' : '') +
    (meta.show ? '<div class="req-note">' +
      '<div class="req-note-head">처리 메모' + (meta.hasVersion ? '<span class="req-version">반영 버전 ' + crEsc(meta.version) + '</span>' : '') + '</div>' +
      (meta.hasNote ? '<div class="req-note-text">' + crEsc(meta.note) + '</div>' : '') +
      '</div>' : '') +
    '<div class="req-meta"><span>' + crEsc(author) + '</span><span>' + crEsc(formatKstDateTime(r.created_at)) + ' 등록</span>' +
      (r.status === 'DONE' && r.resolved_at ? '<span>' + crEsc(formatKstDateTime(r.resolved_at)) + ' 완료</span>' : '') +
    '</div>' +
  '</article>';
}

function renderRequests() {
  renderReqChips();
  const c = filterCounts(state.req.rows);
  const cnt = $('#reqCount');
  if (cnt) cnt.textContent = '전체 ' + c.all + '건 · 접수 대기 ' + c.pending + ' · 진행 중 ' + c.active + ' · 완료 ' + c.done + ' · 보류 ' + c.rejected;
  const wrap = $('#reqList'); if (!wrap) return;
  const list = filterRequests(state.req.rows, state.req.filter);
  if (!list.length) {
    const msg = state.req.loading ? '불러오는 중…'
      : (state.req.rows.length ? '이 상태의 수정 요청이 없습니다.' : '아직 접수된 수정 요청이 없습니다. [수정 요청 남기기]에서 첫 요청을 남겨 주세요.');
    wrap.innerHTML = '<div class="req-empty dim">' + msg + '</div>';
    return;
  }
  wrap.innerHTML = list.map(reqCardHtml).join('');
}

function openReqImage(path) {
  const url = state.req.signed[path];
  if (!url) { toast('사진을 불러오지 못했어요', 'err'); return; }
  showModal({
    title: '첨부 사진', sub: '수정 요청에 붙인 사진입니다', cls: 'req-img-modal',
    bodyHtml: '<div class="req-img-large"><img src="' + crEsc(url) + '" alt="첨부 사진 크게 보기" /></div>'
  });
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
      const res = await rpc('fc_initial_bulk_generate', { p_sku: sku, p_qty: Number(v.qty), p_preset: preset, p_start_cell: Number(v.start || 1), p_note: '초기 벌크 라벨' });
      await refreshCoreStock();
      if (state.loaded.labels) { renderConvProgress(); renderConvTable(); await loadBatches(); }
      const rows = res.serials.map((sn) => labelRowFromSerial(sn, sku));
      openPrinterForBatch(res.batch_id, rows, { preset, startSlot: Number(v.start || 1), format: 'qr', title: '초기 벌크 라벨 · ' + itemName(sku), kind: 'INITIAL_BULK' });
    }
  });
}

/* =====================================================================
   시작
   ===================================================================== */
async function init() {
  bindStaticEvents();
  initStockDetailToggle(); // v2.11.5: 재고 [바코드 상세 보기] 저장값(localStorage fc_wms_stock_detail_v1, 기본 꺼짐)
  initTheme(); // v2.11.0: 저장된 화면 테마·마스코트·코발트 ERP 사이드바 (첫 페인트 전 적용은 head 인라인 스크립트)
  initGlobalScanner();
  try {
    const { data } = await sb.auth.getSession();
    if (data && data.session) await enterApp(data.session);
    else document.body.classList.add('auth-locked');
  } catch (err) {
    console.error(err);
    document.body.classList.add('auth-locked');
  }
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' && state.session) {
      state.session = null; state.user = null; state.perms = null;
      if (realtimeRetryTimer) { clearTimeout(realtimeRetryTimer); realtimeRetryTimer = 0; }
      realtimeStatus = 'CLOSED';
      const old = orderChannel; orderChannel = null;
      if (old) { try { sb.removeChannel(old); } catch (e) {} }
      return;
    }
    // v2.10.2: 토큰 갱신·재로그인 시 세션·Realtime 인증을 새 값으로 바꾸고 즉시 스캔
    if ((event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') && session) {
      state.session = session;
      try {
        if (sb.realtime && typeof sb.realtime.setAuth === 'function') sb.realtime.setAuth(session.access_token);
      } catch (e) {}
      if (state.perms) scanNewOrders(false);
    }
  });
}

init();
