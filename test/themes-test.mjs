// v2.11.0 화면 테마 6종(기본 + 시안 A~E) — 순수 모듈 검증 + 정적 배선 검사
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import {
  THEME_KEY, MASCOT_KEY, MASCOT_IMG_KEY, MASCOT_MAX_BYTES, DEFAULT_MASCOT_SRC, DEFAULT_THEME_ID,
  THEMES, THEME_IDS, isThemeId, normalizeThemeId, themeById, getStoredTheme, applyTheme, themeToastText,
  getMascotVisible, applyMascotVisible, validateMascotFile, getCustomMascot, setCustomMascot, clearCustomMascot,
  mascotStateText, themeGridHtml, renderThemeGrid, renderThemeSettings
} from '../assets/lib/themes.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/app.js');
const css = read('../assets/themes.css');
const baseCss = read('../assets/styles.css');
const html = read('../index.html');
const cfg = read('../assets/config.js');
const guide = read('../assets/lib/guide.js');
const doc = read('../docs/V2_11_0_20261224.md');

/* ---------- 1. 테마 목록: 6종 · 기본이 첫 번째 ---------- */
assert.equal(THEMES.length, 6, '테마 6종');
assert.deepEqual(THEME_IDS, ['default', 'clean-light', 'studio-neutral', 'pro-dark', 'cobalt-erp', 'pink-cat']);
assert.equal(DEFAULT_THEME_ID, 'default');
assert.equal(THEME_KEY, 'fc_wms_theme_v1');
assert.equal(MASCOT_KEY, 'fc_wms_theme_mascot_v1');
assert.equal(MASCOT_IMG_KEY, 'fc_wms_theme_mascot_img_v1');
assert.equal(THEMES[0].name, '기본 (현재 그대로)');
assert.equal(THEMES[1].name, '클린 라이트');
assert.equal(THEMES[2].name, '스튜디오 뉴트럴');
assert.equal(THEMES[3].name, '프로 다크');
assert.equal(THEMES[4].name, '인더스트리얼 코발트 ERP');
assert.equal(THEMES[5].name, '딸기우유 핑크 리본 캣');
assert.equal(THEME_IDS.filter((id) => THEMES.find((t) => t.id === id).mascot).length, 1, '마스코트 테마는 pink-cat 하나');
assert.equal(themeById('pink-cat').mascot, true);
assert.equal(DEFAULT_MASCOT_SRC, 'assets/img/pink-cat-mascot.png');

/* ---------- 2. 정규화·저장·적용 ---------- */
assert.equal(isThemeId('pro-dark'), true);
assert.equal(isThemeId('nope'), false);
assert.equal(normalizeThemeId('nope'), 'default');
assert.equal(normalizeThemeId(null), 'default');
assert.equal(normalizeThemeId('cobalt-erp'), 'cobalt-erp');

const makeStorage = (init) => {
  const m = new Map(Object.entries(init || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _m: m
  };
};
const makeDoc = () => {
  const attrs = new Map();
  const meta = { attrs: new Map(), setAttribute(k, v) { this.attrs.set(k, v); } };
  return {
    documentElement: {
      dataset: {},
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); }
    },
    querySelector(sel) { return sel === 'meta[name="theme-color"]' ? meta : null; },
    _attrs: attrs, _meta: meta
  };
};

const st = makeStorage();
const d1 = makeDoc();
assert.equal(getStoredTheme(st), 'default', '저장값 없으면 기본');
assert.equal(getStoredTheme(makeStorage({ [THEME_KEY]: 'garbage' })), 'default', '잘못된 값이면 기본');
assert.equal(getStoredTheme(makeStorage({ [THEME_KEY]: 'pro-dark' })), 'pro-dark');

const applied = applyTheme('clean-light', d1, st);
assert.equal(applied, 'clean-light');
assert.equal(d1.documentElement.getAttribute('data-theme'), 'clean-light');
assert.equal(d1.documentElement.dataset.theme, 'clean-light');
assert.equal(st.getItem(THEME_KEY), 'clean-light', 'localStorage 저장');
assert.equal(d1._meta.attrs.get('content'), '#F5F6F8', 'meta theme-color 갱신');

assert.equal(applyTheme('bogus', makeDoc(), st), 'default', '잘못된 id 는 default 로');
assert.equal(st.getItem(THEME_KEY), 'default', '기본으로 되돌아가면 그것도 저장');

assert.equal(themeToastText('clean-light'), '클린 라이트 테마로 바꿨어요');
assert.equal(themeToastText('studio-neutral'), '스튜디오 뉴트럴 테마로 바꿨어요');
assert.equal(themeToastText('pro-dark'), '프로 다크 테마로 바꿨어요');
assert.equal(themeToastText('cobalt-erp'), '인더스트리얼 코발트 ERP 테마로 바꿨어요');
assert.equal(themeToastText('pink-cat'), '딸기우유 핑크 리본 캣 테마로 바꿨어요');
assert.equal(themeToastText('default'), '기본 테마로 바꿨어요');

/* ---------- 3. 핑크 캣 코너 마스코트 설정 ---------- */
assert.equal(getMascotVisible(makeStorage()), true, '기본 보이기');
assert.equal(getMascotVisible(makeStorage({ [MASCOT_KEY]: '0' })), false, '숨기기 저장값');
const d2 = makeDoc(); const st2 = makeStorage();
applyMascotVisible(false, d2, st2);
assert.equal(d2.documentElement.getAttribute('data-theme-mascot'), 'off');
assert.equal(st2.getItem(MASCOT_KEY), '0');
applyMascotVisible(true, d2, st2);
assert.equal(d2.documentElement.getAttribute('data-theme-mascot'), null, '켜면 속성 제거');
assert.equal(st2.getItem(MASCOT_KEY), '1');

assert.deepEqual(validateMascotFile(null), { ok: false, error: '이미지 파일을 고르세요' });
assert.equal(validateMascotFile({ type: 'text/plain', size: 10 }).ok, false, '이미지가 아니면 거부');
assert.equal(validateMascotFile({ type: 'image/png', size: 0 }).ok, false, '빈 파일 거부');
assert.equal(validateMascotFile({ type: 'image/png', size: MASCOT_MAX_BYTES + 1 }).ok, false, '1MB 초과 거부');
assert.match(validateMascotFile({ type: 'image/png', size: MASCOT_MAX_BYTES + 1 }).error, /1MB 이하/);
assert.equal(validateMascotFile({ type: 'image/png', size: 100 * 1024 }).ok, true, '1MB 이하 이미지 허용');
assert.equal(validateMascotFile({ type: 'image/webp', size: 10 }).ok, true);

const st3 = makeStorage();
assert.equal(getCustomMascot(st3), '', '처음엔 커스텀 없음');
assert.equal(setCustomMascot('javascript:alert(1)', st3), false, 'data:image 만 저장');
assert.equal(setCustomMascot('data:image/png;base64,AAAA', st3), true);
assert.equal(getCustomMascot(st3), 'data:image/png;base64,AAAA');
assert.equal(mascotStateText(st3), '내 이미지 사용 중 (이 브라우저에만 저장)');
clearCustomMascot(st3);
assert.equal(getCustomMascot(st3), '');
assert.equal(mascotStateText(st3), '기본 마스코트 사용 중');

/* ---------- 4. [설정] 테마 카드 HTML ---------- */
const grid = themeGridHtml('pro-dark');
assert.equal((grid.match(/class="theme-opt(?: on)?"/g) || []).length, 6, '카드 6장');
assert.equal((grid.match(/role="radio"/g) || []).length, 6);
for (const id of THEME_IDS) assert.ok(grid.includes('data-theme-id="' + id + '"'), 'data-theme-id ' + id);
assert.equal((grid.match(/aria-checked="true"/g) || []).length, 1, '현재 선택 하나');
assert.ok(/class="theme-opt on" data-theme-id="pro-dark" role="radio" aria-checked="true"/.test(grid), '현재 선택 강조');
assert.equal((grid.match(/class="theme-opt-badge"/g) || []).length, 6, '사용 중 배지(선택 카드에서만 CSS 로 표시)');
assert.equal((grid.match(/tp-peek/g) || []).length, 1, '핑크 캣 프리뷰에만 마스코트');
assert.ok(grid.includes('기본 (현재 그대로)') && grid.includes('딸기우유 핑크 리본 캣'));
assert.ok(!/undefined|null/.test(grid), '빈 값 없음');

const fakeGrid = { innerHTML: '' };
assert.equal(renderThemeGrid(fakeGrid, 'pink-cat'), true);
assert.ok(fakeGrid.innerHTML.includes('data-theme-id="pink-cat" role="radio" aria-checked="true"'));
assert.equal(renderThemeGrid(null, 'default'), false);

const elBadge = { textContent: '' }; const elShow = { checked: false }; const elState = { textContent: '' }; const elExtra = { cls: new Set(), classList: { toggle(c, on) { on ? elExtra.cls.add(c) : elExtra.cls.delete(c); } } };
const fakeDoc = makeDoc();
fakeDoc.querySelector = (sel) => ({ '#themeGrid': fakeGrid, '#themeCurrentBadge': elBadge, '#themeMascotShow': elShow, '#themeMascotState': elState, '#themeMascotExtra': elExtra }[sel] || null);
assert.equal(renderThemeSettings(fakeDoc, makeStorage({ [THEME_KEY]: 'pro-dark', [MASCOT_KEY]: '0' })), true);
assert.equal(elBadge.textContent, '사용 중: 프로 다크');
assert.equal(elShow.checked, false, '숨기기 저장값 반영');
assert.equal(elState.textContent, '기본 마스코트 사용 중');
assert.ok(elExtra.cls.has('is-dim'), '핑크 캣이 아니면 전용 설정 줄은 살짝 흐리게');

/* ---------- 5. themes.css 구조 — 기본 0줄 · @media screen 전용 · 인쇄 무시 ---------- */
assert.equal((css.match(/html\[data-theme="default"\]/g) || []).length, 0, '기본(default) 테마 오버라이드 0줄');
const screenAt = css.indexOf('@media screen {');
assert.ok(screenAt > 0, '@media screen 블록 존재');
const beforeScreen = css.slice(0, screenAt);
assert.ok(!/html\[data-theme=/.test(beforeScreen), '@media screen 밖에는 테마 오버라이드가 없다');
assert.ok(!/html:is\(\[data-theme=/.test(beforeScreen), '@media screen 밖에는 :is 테마 선택자가 없다');
// @media screen 블록의 중괄호 짝이 맞아야 한다(끝까지 감싸져 있다)
const screenBlock = css.slice(screenAt);
let depth = 0, inStr = false, closedAt = -1;
for (let i = 0; i < screenBlock.length; i++) {
  const ch = screenBlock[i];
  if (ch === '"' || ch === "'") inStr = !inStr;
  if (inStr) continue;
  if (ch === '{') depth++;
  else if (ch === '}') { depth--; if (depth === 0 && closedAt < 0) closedAt = i; }
}
assert.ok(closedAt > 0, '@media screen 블록이 닫힌다');
assert.equal(depth, 0, '중괄호 짝 맞음');
// @media screen 블록 뒤에는 설명 주석만 있어야 한다
const afterScreen = screenBlock.slice(closedAt + 1).replace(/\/\*[\s\S]*?\*\//g, '').trim();
assert.equal(afterScreen, '', '@media screen 뒤에 스타일 규칙 없음');

// 테마별 핵심 규칙
assert.ok(css.includes('.fc-sidebar, .fc-mascot, .fc-mascot-avatar { display: none; }'), '테마 전용 요소 기본 숨김');
assert.match(css, /@media print \{\s*\.fc-sidebar, \.fc-mascot, \.fc-mascot-avatar \{ display: none !important; \}/, '인쇄에서 사이드바·마스코트 숨김');
assert.ok(css.includes('html[data-theme="clean-light"]') && css.includes('--bg: #F5F6F8;') && css.includes('--line: #E5E7EB;') && css.includes('--ink: #111827;'), '시안 A 토큰');
assert.ok(css.includes('html[data-theme="studio-neutral"]') && css.includes('--bg: #F6F5F2;') && css.includes('--line: #E3E1DB;') && css.includes('--ink: #1F2023;'), '시안 B 토큰');
assert.ok(css.includes('html[data-theme="pro-dark"]') && css.includes('--bg: #0B0E14;') && css.includes('--panel: #131822;') && css.includes('--line: #232A36;') && css.includes('--ink: #F1F5F9;'), '시안 C 토큰');
assert.ok(css.includes('html[data-theme="cobalt-erp"]') && css.includes('#0F172A') && css.includes('--blue: #1D4ED8;') && css.includes('--bg: #F1F5F9;'), '시안 D 토큰');
assert.ok(css.includes('html[data-theme="pink-cat"]') && css.includes('--bg: #FFF1F5;') && css.includes('--line: #FBCFE8;') && css.includes('--blue: #DB2777;') && css.includes('--ink: #3B1F2B;'), '시안 E 토큰');
assert.ok(css.includes('html[data-theme="pink-cat"][data-theme-mascot="off"] .fc-mascot { display: none; }'), '마스코트 숨기기 옵션');
assert.match(css, /html\[data-theme="pink-cat"\] \.fc-mascot \{[^}]*pointer-events: none;/, '마스코트 pointer-events: none');
assert.match(css, /html\[data-theme="pink-cat"\] \.fc-mascot img \{[^}]*pointer-events: none;/, '마스코트 이미지 pointer-events: none');
assert.ok(css.includes('@media (min-width: 1024px)') && css.includes('html[data-theme="cobalt-erp"] .fc-sidebar {') && css.includes('html[data-theme="cobalt-erp"] .tabs { display: none; }'), '코발트 ERP ≥1024 사이드바 + 탭 숨김');
assert.ok(css.includes('html[data-theme="cobalt-erp"] .main { margin-left: 232px;'), '코발트 ERP 워크스페이스 좌측 여백');
assert.ok(css.includes('.tp-peek') && css.includes('.theme-opt[data-theme-id="cobalt-erp"] .theme-prev {'), '테마 프리뷰 스와치');
// styles.css 는 기본 테마 보존 — 새 테마 색이 기존 파일에 섞이지 않았다
assert.ok(!baseCss.includes('data-theme'), 'styles.css 에 테마 규칙 없음(무변경 보존)');

/* ---------- 6. index.html 배선 — FOUC 방지 인라인 스크립트 · 리소스 ---------- */
const headInline = html.indexOf("localStorage.getItem('fc_wms_theme_v1')");
const stylesLink = html.indexOf('assets/styles.css?v=20261224l');
const themesLink = html.indexOf('assets/themes.css?v=20261224l');
assert.ok(headInline > 0 && stylesLink > 0 && themesLink > 0, '인라인 스크립트·테마 CSS 링크 존재');
assert.ok(headInline < stylesLink && stylesLink < themesLink, 'head 인라인 스크립트가 CSS 보다 먼저 실행(FOUC 방지)');
assert.ok(html.indexOf("document.documentElement.setAttribute('data-theme', t)") < stylesLink, '첫 페인트 전 data-theme 적용');
assert.ok(html.includes("if (!t || ok.indexOf(t) < 0) t = 'default';"), '잘못된 저장값은 default');
for (const id of ['clean-light', 'studio-neutral', 'pro-dark', 'cobalt-erp', 'pink-cat']) assert.ok(html.includes("'" + id + "'"), '인라인 스크립트 허용 목록 ' + id);
assert.ok(html.includes("if (localStorage.getItem('fc_wms_theme_mascot_v1') === '0') document.documentElement.setAttribute('data-theme-mascot', 'off');"), '마스코트 숨김 FOUC 방지');
assert.ok(html.includes('assets/app.js?v=20261224l'), 'app.js 캐시버스팅 l');
assert.ok(html.includes('assets/themes.css?v=20261224l'), 'themes.css 캐시버스팅 l');
assert.ok(html.includes('id="fcSidebar"') && html.includes('id="fcMascot"') && html.includes('id="fcAvatarImg"') && html.includes('id="fcMascotImg"'), '테마 전용 마크업');
assert.equal((html.match(/data-theme-view="/g) || []).length, 10, '사이드바 항목 10개(탭 10개와 동일)');
for (const v of ['pick', 'pack', 'ready', 'done', 'stock', 'inbound', 'returns', 'logs', 'settings', 'requests']) assert.ok(html.includes('data-theme-view="' + v + '"'), '사이드바 ' + v);
assert.ok(html.includes('id="themeSettingCard"') && html.includes('id="themeGrid"') && html.includes('id="themeMascotShow"') && html.includes('id="themeMascotFile"') && html.includes('id="themeMascotReset"'), '테마 설정 카드');
assert.ok(html.includes('기본값은 기존 테마 그대로예요. 설정은 이 PC 브라우저에 따로 저장되고, 주문서/라벨지 인쇄는 항상 흑백으로 나와요.'), '안내 문구');
assert.ok(html.indexOf('id="themeSettingCard"') < html.indexOf('id="soundSettingCard"'), '테마 카드는 소리 카드 바로 위');

/* ---------- 7. app.js · guide.js · config.js · docs ---------- */
assert.ok(app.includes("from './lib/themes.js'"), 'app.js 에서 themes.js import');
assert.ok(app.includes("const id = applyTheme(opt.dataset.themeId, document, localStorage);"), '클릭 즉시 적용+저장');
assert.ok(app.includes('renderThemeSettings();') && app.includes("toast(themeToastText(id), '', 1600);"), '카드 다시 그리기 + 토스트');
assert.ok(app.includes('initTheme(); // v2.11.0'), 'init 에서 테마 초기화');
assert.ok(app.includes('syncSidebar(); // v2.11.0: 코발트 ERP 좌측 사이드바 활성 항목·배지 동기화'), 'switchView 사이드바 동기화');
assert.ok(app.includes('#fcSidebar .fc-sb-item[data-perm]'), '권한 적용에 사이드바 포함');
assert.ok(app.includes("const sideNav = $('#fcSidebar');") && app.includes('switchView(b.dataset.themeView)'), '사이드바 클릭 → 화면 전환');
assert.ok(app.includes('validateMascotFile(f)') && app.includes('setCustomMascot(url, localStorage)'), '내 이미지 바꾸기(검증·저장)');
assert.ok(app.includes('clearCustomMascot(localStorage)'), '기본 마스코트 초기화');
assert.ok(app.includes('applyMascotVisible(!!e.target.checked, document, localStorage)'), '마스코트 보이기/숨기기 토글');
// 테마 전환은 로컬만 — 서버 호출(api/rpc/fetch) 없음
const themeClickBlock = app.slice(app.indexOf("const themeGrid = $('#themeGrid');"), app.indexOf("const mascotShow = $('#themeMascotShow');"));
assert.ok(themeClickBlock.length > 0 && !/fetch\(|rpc\(|api\(|sb\./.test(themeClickBlock), '테마 클릭 핸들러에 네트워크 호출 0');
assert.ok(guide.includes('🎨 화면 테마 설정 — [설정] 탭에서 기본(지금 그대로)'), 'guide.js 테마 한 줄');
assert.ok(cfg.includes("version: '2.11.0'"), 'config version 2.11.0');
assert.ok(doc.includes('v2.11.0') && doc.includes('?v=20261224l') && doc.includes('clean-light') && doc.includes('pink-cat'), 'docs/V2_11_0_20261224.md');

/* ---------- 8. 마스코트 이미지 ---------- */
const pngPath = new URL('../assets/img/pink-cat-mascot.png', import.meta.url);
assert.ok(existsSync(pngPath), 'pink-cat-mascot.png 존재');
assert.ok(statSync(pngPath).size > 100000, '마스코트 PNG 크기 정상');
const pngHead = readFileSync(pngPath).subarray(0, 8);
assert.deepEqual(Array.from(pngHead), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG 시그니처');

console.log('themes-test PASSED (v2.11.0: 테마 6종 · FOUC 방지 · 인쇄 무시 · 핑크 캣 마스코트 · 코발트 ERP 사이드바)');
