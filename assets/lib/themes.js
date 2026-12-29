/* v2.11.0 — 픽스콘 출고센터 화면 테마 6종 (기본 + 시안 A~E)
   - 저장: localStorage 'fc_wms_theme_v1' (PC 브라우저마다 따로 · DB/서버/analo-* 변경 0)
   - 기본('default')은 themes.css 오버라이드가 0줄 적용된다 (기존 화면 그대로).
   - 첫 페인트 전 적용(FOUC 방지)은 index.html <head> 인라인 스크립트가 같은 키·값으로 먼저 처리하고,
     이 모듈은 그 뒤에 정규화·설정 카드 렌더·마스코트·코발트 ERP 좌측 사이드바를 맡는다.
   - 테마 전환은 <html data-theme="..."> 속성만 바꾼다 → 즉시 적용 · API 호출 0 · 리로드 0.
   - 핑크 캣 전용: 코너 마스코트 보이기/숨기기('fc_wms_theme_mascot_v1', 기본 보이기)와
     '내 이미지로 바꾸기'('fc_wms_theme_mascot_img_v1', dataURL · 1MB 이하 · 이 브라우저에만 저장). */

export const THEME_KEY = 'fc_wms_theme_v1';
export const MASCOT_KEY = 'fc_wms_theme_mascot_v1';
export const MASCOT_IMG_KEY = 'fc_wms_theme_mascot_img_v1';
export const MASCOT_MAX_BYTES = 1024 * 1024;
export const DEFAULT_MASCOT_SRC = 'assets/img/pink-cat-mascot.png';
export const DEFAULT_THEME_ID = 'default';

export const THEMES = [
  {
    id: 'default',
    name: '기본 (현재 그대로)',
    toastName: '기본',
    desc: '지금 쓰던 화면 그대로예요. 아무 색도 덧입히지 않아요.',
    themeColor: '#0e1419',
    accent: '#1a4ed8'
  },
  {
    id: 'clean-light',
    name: '클린 라이트',
    toastName: '클린 라이트',
    desc: '밝은 회색 바탕에 흰 카드, 얇은 선. 깔끔하고 또렷해요.',
    themeColor: '#F5F6F8',
    accent: '#111827'
  },
  {
    id: 'studio-neutral',
    name: '스튜디오 뉴트럴',
    toastName: '스튜디오 뉴트럴',
    desc: '따뜻한 종이빛 바탕에 차분한 차콜·에메랄드. 눈이 편해요.',
    themeColor: '#F6F5F2',
    accent: '#0F7B5F'
  },
  {
    id: 'pro-dark',
    name: '프로 다크',
    toastName: '프로 다크',
    desc: '어두운 작업실. 늦은 밤에도 눈부심 없이 또렷해요.',
    themeColor: '#0B0E14',
    accent: '#3B82F6'
  },
  {
    id: 'cobalt-erp',
    name: '인더스트리얼 코발트 ERP',
    toastName: '인더스트리얼 코발트 ERP',
    desc: '좌측 네이비 사이드바와 코발트 포인트. 업무용 느낌 그대로.',
    themeColor: '#0F172A',
    accent: '#1D4ED8'
  },
  {
    id: 'pink-cat',
    name: '딸기우유 핑크 리본 캣',
    toastName: '딸기우유 핑크 리본 캣',
    desc: '딸기우유빛 바탕에 핑크 포인트, 코너에 귀여운 고양이 마스코트.',
    themeColor: '#FFF1F5',
    accent: '#DB2777',
    mascot: true
  }
];

export const THEME_IDS = THEMES.map((t) => t.id);

function defaultStorage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; }
}

export function isThemeId(id) {
  return THEME_IDS.indexOf(String(id || '')) >= 0;
}

export function normalizeThemeId(id) {
  return isThemeId(id) ? String(id) : DEFAULT_THEME_ID;
}

export function themeById(id) {
  const want = normalizeThemeId(id);
  return THEMES.find((t) => t.id === want) || THEMES[0];
}

export function getStoredTheme(storage) {
  const s = storage || defaultStorage();
  try { return normalizeThemeId(s && s.getItem(THEME_KEY)); } catch (e) { return DEFAULT_THEME_ID; }
}

export function updateThemeColor(id, doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d) return;
  const m = d.querySelector && d.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', themeById(id).themeColor);
}

/* 테마 적용 — data-theme 속성 교체(+ storage 주면 저장). 반환: 정규화된 테마 id */
export function applyTheme(id, doc, storage) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  const t = normalizeThemeId(id);
  if (d && d.documentElement) {
    d.documentElement.setAttribute('data-theme', t);
    if (d.documentElement.dataset) d.documentElement.dataset.theme = t;
  }
  const s = storage || null;
  if (s) { try { s.setItem(THEME_KEY, t); } catch (e) {} }
  updateThemeColor(t, d);
  return t;
}

export function themeToastText(id) {
  return themeById(id).toastName + ' 테마로 바꿨어요';
}

/* ---------- 핑크 캣 코너 마스코트 ---------- */

export function getMascotVisible(storage) {
  const s = storage || defaultStorage();
  try { return !(s && s.getItem(MASCOT_KEY) === '0'); } catch (e) { return true; }
}

export function applyMascotVisible(visible, doc, storage) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  const on = visible !== false;
  if (d && d.documentElement) {
    if (on) d.documentElement.removeAttribute('data-theme-mascot');
    else d.documentElement.setAttribute('data-theme-mascot', 'off');
  }
  if (storage) { try { storage.setItem(MASCOT_KEY, on ? '1' : '0'); } catch (e) {} }
  return on;
}

export function validateMascotFile(file) {
  if (!file) return { ok: false, error: '이미지 파일을 고르세요' };
  const type = String(file.type || '');
  if (!/^image\//i.test(type)) return { ok: false, error: '이미지 파일만 쓸 수 있어요 (PNG·JPG·WEBP)' };
  const size = Number(file.size || 0);
  if (!(size > 0)) return { ok: false, error: '빈 파일은 쓸 수 없어요' };
  if (size > MASCOT_MAX_BYTES) return { ok: false, error: '1MB 이하 이미지만 쓸 수 있어요 (' + Math.round(size / 1024) + 'KB)' };
  return { ok: true, error: '' };
}

export function getCustomMascot(storage) {
  const s = storage || defaultStorage();
  try {
    const v = s && s.getItem(MASCOT_IMG_KEY);
    return (v && /^data:image\//i.test(v)) ? v : '';
  } catch (e) { return ''; }
}

export function setCustomMascot(dataUrl, storage) {
  const okUrl = typeof dataUrl === 'string' && /^data:image\//i.test(dataUrl) && dataUrl.length <= 4 * 1024 * 1024;
  if (!okUrl) return false;
  try { storage.setItem(MASCOT_IMG_KEY, dataUrl); return true; } catch (e) { return false; }
}

export function clearCustomMascot(storage) {
  try { storage.removeItem(MASCOT_IMG_KEY); } catch (e) {}
}

export function applyMascotImage(dataUrl, doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || !d.querySelector) return '';
  const src = (dataUrl && /^data:image\//i.test(dataUrl)) ? dataUrl : DEFAULT_MASCOT_SRC;
  ['#fcMascotImg', '#fcAvatarImg'].forEach((sel) => {
    const img = d.querySelector(sel);
    if (img) img.setAttribute('src', src);
  });
  return src;
}

export function mascotStateText(storage) {
  return getCustomMascot(storage) ? '내 이미지 사용 중 (이 브라우저에만 저장)' : '기본 마스코트 사용 중';
}

/* ---------- [설정] 테마 카드 ---------- */

export function themeGridHtml(currentId) {
  const cur = normalizeThemeId(currentId);
  return THEMES.map((t) => {
    const on = t.id === cur;
    return '<button type="button" class="theme-opt' + (on ? ' on' : '') + '" data-theme-id="' + t.id + '" role="radio" aria-checked="' + (on ? 'true' : 'false') + '">' +
      '<span class="theme-prev" aria-hidden="true">' +
        '<span class="tp-top"><i class="tp-logo"></i><i class="tp-line"></i></span>' +
        '<span class="tp-row">' +
          '<span class="tp-side"><i></i><i></i><i></i><i></i></span>' +
          '<span class="tp-main">' +
            '<span class="tp-tabs"><i class="tp-tab on"></i><i class="tp-tab"></i><i class="tp-tab"></i></span>' +
            '<span class="tp-cards"><i class="tp-card"></i><i class="tp-card"></i><i class="tp-card"></i></span>' +
          '</span>' +
        '</span>' +
        (t.mascot ? '<img class="tp-peek" src="' + DEFAULT_MASCOT_SRC + '" alt="" />' : '') +
      '</span>' +
      '<span class="theme-opt-name-row"><b class="theme-opt-name">' + t.name + '</b><span class="theme-opt-badge">사용 중</span></span>' +
      '<span class="theme-opt-desc">' + t.desc + '</span>' +
    '</button>';
  }).join('');
}

export function renderThemeGrid(gridEl, currentId) {
  if (!gridEl) return false;
  gridEl.innerHTML = themeGridHtml(currentId);
  return true;
}

export function renderThemeSettings(doc, storage) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || !d.querySelector) return false;
  const cur = getStoredTheme(storage);
  renderThemeGrid(d.querySelector('#themeGrid'), cur);
  const badge = d.querySelector('#themeCurrentBadge');
  if (badge) badge.textContent = '사용 중: ' + themeById(cur).name;
  const show = d.querySelector('#themeMascotShow');
  if (show) show.checked = getMascotVisible(storage);
  const st = d.querySelector('#themeMascotState');
  if (st) st.textContent = mascotStateText(storage);
  const extra = d.querySelector('#themeMascotExtra');
  if (extra) extra.classList.toggle('is-dim', cur !== 'pink-cat');
  return true;
}

/* ---------- 코발트 ERP 좌측 사이드바 동기화 ---------- */

export function syncSidebar(doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || !d.querySelector) return false;
  const side = d.querySelector('#fcSidebar');
  if (!side) return false;
  const activeTab = d.querySelector('#tabs .tab.active');
  const activeView = activeTab && activeTab.dataset ? activeTab.dataset.view : null;
  side.querySelectorAll('.fc-sb-item').forEach((btn) => {
    const view = btn.dataset.themeView;
    const on = !!view && view === activeView;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
    const badge = btn.querySelector('.fc-sb-badge');
    if (badge) {
      const tab = d.querySelector('#tabs .tab[data-view="' + view + '"]');
      let n = 0;
      let red = false;
      let wait = false;
      if (tab) {
        tab.querySelectorAll('.tab-badge').forEach((b) => {
          if (!b.hidden && b.textContent.trim()) {
            n += Number(b.textContent) || 0;
            // v2.11.1: 상품 포장 대기 배지(.pack-wait-badge)는 앰버(is-wait)로 구분한다
            if (b.classList && b.classList.contains('pack-wait-badge')) wait = true; else red = true;
          }
        });
        tab.querySelectorAll('.pick-new-badge').forEach((b) => { if (!b.hidden && b.textContent.trim()) n += Number(b.textContent) || 0; });
      }
      badge.textContent = n > 0 ? String(n) : '';
      badge.hidden = n <= 0;
      badge.classList.toggle('is-new', !red && !wait);
      badge.classList.toggle('is-wait', wait && !red);
    }
  });
  const conn = d.querySelector('#connChip');
  const sConn = d.querySelector('#fcSbConn');
  if (conn && sConn) sConn.textContent = (conn.textContent || '').trim() || '연결 상태';
  const un = d.querySelector('#userName');
  const sUser = d.querySelector('#fcSbUser');
  if (un && sUser) { const v = (un.textContent || '').trim(); if (v && v !== '-') sUser.textContent = v; }
  return true;
}

export function initTheme(doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d) return;
  applyTheme(getStoredTheme(), d);
  applyMascotVisible(getMascotVisible(), d);
  applyMascotImage(getCustomMascot(), d);
  syncSidebar(d);
  if (typeof MutationObserver !== 'undefined' && d.body) {
    const obs = new MutationObserver(() => syncSidebar(d));
    ['#tabs', '#connChip', '#userName'].forEach((sel) => {
      const el = d.querySelector(sel);
      if (el) obs.observe(el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    });
  }
}
