/* 픽스콘 스캔 알림 소리 팩 — v2.10.8 / v2.11.3 건수 음성 추가 / v2.11.4 추가 주문 건 분리 안내
   초록색(정상 스캔) / 검수 완료 / 빨간색(오류·오스캔·오류 송장)마다 작업자가 원하는 소리를 고른다.
   - 합성 효과음(Web Audio) + 한국어 목소리 MP3(assets/sounds/, speech CLI 생성 — 저작권 0%, 외부 링크 0)
   - 설정은 이 PC 브라우저 localStorage(fc_wms_sound_prefs_v1)에만 저장(서버·DB 무관)
   - 반복 스캔 지연을 줄이려고 MP3 는 fetch → decodeAudioData 로 AudioBuffer 캐시(프리로드)
     → 디코딩 실패/오프라인/미지원이면 <audio> 태그 → 최후에는 합성 비프 fallback (절대 throw 안 함)
   - playErr() 는 진행 중인 ok/done 소리를 즉시 끊고 오류 소리를 최우선으로 낸다. (같은 소리 겹침 방지 유지)
   - v2.11.3: 송장 스캔 시 주문서 건수 음성(cnt-1.mp3 "한 건" ~ cnt-20.mp3 "스무 건" · cnt-done.mp3 "이미 완료")을
     playCountVoice(total, allVerified, verifiedCount) 로 낸다. 21건 이상은 speechSynthesis 한국어 TTS fallback. 설정 countVoice(기본 true).
   - v2.11.4(DB 017): 추가 주문이 합쳐져 기존 검수가 유지된 묶음(예: 10/11 완료)을 찍으면
     남은 추가분만 "추가 한 건"~"추가 스무 건"(cnt-add-1~20.mp3) 로 알려 준다. 20건 초과 추가분은 TTS "추가 N건".
     처음 찍는 묶음(검수 0)은 기존처럼 "한 건"~"스무 건".
   이 파일은 node test/soundpack-test.mjs 에서 import 하므로 최상위에서 window/document/localStorage 를 건드리지 않는다. */

export const SOUND_PREFS_KEY = 'fc_wms_sound_prefs_v1';
export const SOUND_SLOTS = ['ok', 'done', 'err'];
export const DEFAULT_SOUND_PREFS = Object.freeze({ ok: 'classic', done: 'same', err: 'siren_short', volume: 90, muted: false, countVoice: true });
/* v2.11.3: 송장 건수 음성 — MP3 로 미리 만든 1~20건 + 이미 완료, 그 이상은 TTS fallback */
export const COUNT_VOICE_MAX = 20;

/* 소리 정의
   kind: 'tone'  → notes [{ f, t(시작초), d(길이초), type, v(배음세기), f2?(끝주파수 슬라이드) }]
         'siren' → step(초) × seq(주파수 배열) — 창고용 큰 싸이렌(톱니+구형+컴프레서)
         'file'  → assets/sounds/<file> MP3 (한국어 목소리 / 비프+목소리 조합)
         'same'  → done 전용: 지금 고른 초록색(ok) 소리를 그대로 사용 */
export const SOUND_CATALOG = Object.freeze({
  ok: Object.freeze([
    { id: 'classic', label: '기본 딩딩 (기존)', kind: 'tone', notes: [
      { f: 880, t: 0, d: 0.075, type: 'sine', v: 0.3 },
      { f: 1320, t: 0.09, d: 0.11, type: 'sine', v: 0.3 }
    ] },
    { id: 'pos', label: '포스기 삑 (선명한 고음)', kind: 'tone', notes: [
      { f: 1760, t: 0, d: 0.06, type: 'square', v: 0.1 },
      { f: 1760, t: 0, d: 0.06, type: 'sine', v: 0.24 },
      { f: 2349.3, t: 0.075, d: 0.12, type: 'square', v: 0.1 },
      { f: 2349.3, t: 0.075, d: 0.12, type: 'sine', v: 0.24 }
    ] },
    { id: 'doorbell', label: '딩동! (맑은 2음 벨)', kind: 'tone', notes: [
      { f: 1318.5, t: 0, d: 0.5, type: 'sine', v: 0.34 },
      { f: 2637, t: 0, d: 0.18, type: 'sine', v: 0.07 },
      { f: 1046.5, t: 0.24, d: 0.65, type: 'sine', v: 0.34 },
      { f: 2093, t: 0.24, d: 0.22, type: 'sine', v: 0.06 }
    ] },
    { id: 'marimba', label: '마림바 톡톡', kind: 'tone', notes: [
      { f: 523.25, t: 0, d: 0.24, type: 'sine', v: 0.36 },
      { f: 2093, t: 0, d: 0.05, type: 'sine', v: 0.07 },
      { f: 659.25, t: 0.13, d: 0.24, type: 'sine', v: 0.36 },
      { f: 2637, t: 0.13, d: 0.05, type: 'sine', v: 0.06 },
      { f: 783.99, t: 0.26, d: 0.34, type: 'sine', v: 0.36 },
      { f: 3136, t: 0.26, d: 0.05, type: 'sine', v: 0.05 }
    ] },
    { id: 'coin', label: '코인 획득 (아케이드)', kind: 'tone', notes: [
      { f: 987.77, t: 0, d: 0.09, type: 'square', v: 0.12 },
      { f: 1318.51, t: 0.09, d: 0.42, type: 'square', v: 0.13 },
      { f: 1318.51, t: 0.09, d: 0.42, type: 'sine', v: 0.22 }
    ] },
    { id: 'pop', label: '물방울 톡', kind: 'tone', notes: [
      { f: 920, f2: 260, t: 0, d: 0.14, type: 'sine', v: 0.4 },
      { f: 1380, f2: 520, t: 0.015, d: 0.1, type: 'sine', v: 0.14 }
    ] },
    { id: 'xylo', label: '실로폰 3단 상승', kind: 'tone', notes: [
      { f: 783.99, t: 0, d: 0.16, type: 'sine', v: 0.36 },
      { f: 2352, t: 0, d: 0.05, type: 'sine', v: 0.06 },
      { f: 987.77, t: 0.1, d: 0.16, type: 'sine', v: 0.36 },
      { f: 2963, t: 0.1, d: 0.05, type: 'sine', v: 0.06 },
      { f: 1174.66, t: 0.2, d: 0.3, type: 'sine', v: 0.36 },
      { f: 3524, t: 0.2, d: 0.06, type: 'sine', v: 0.05 }
    ] },
    { id: 'bell', label: '맑은 종 울림', kind: 'tone', notes: [
      { f: 1046.5, t: 0, d: 1.0, type: 'sine', v: 0.34 },
      { f: 2093, t: 0, d: 0.55, type: 'sine', v: 0.11 },
      { f: 2619, t: 0, d: 0.3, type: 'sine', v: 0.05 },
      { f: 523.25, t: 0, d: 1.05, type: 'sine', v: 0.12 }
    ] },
    { id: 'voice_normal_f', label: '목소리: "정상입니다" (여성 밝은톤)', kind: 'file', file: 'ok-voice-normal-f.mp3' },
    { id: 'voice_check_f', label: '목소리: "확인!" (여성 경쾌)', kind: 'file', file: 'ok-voice-check-f.mp3' },
    { id: 'voice_normal_m', label: '목소리: "정상입니다" (남성 차분)', kind: 'file', file: 'ok-voice-normal-m.mp3' },
    { id: 'voice_pass_m', label: '목소리: "통과!" (남성 경쾌)', kind: 'file', file: 'ok-voice-pass-m.mp3' }
  ]),
  done: Object.freeze([
    { id: 'same', label: '정상 스캔 소리와 같게', kind: 'same' },
    { id: 'fanfare', label: '팡파르 3화음', kind: 'tone', notes: [
      { f: 523.25, t: 0, d: 0.16, type: 'triangle', v: 0.3 },
      { f: 659.25, t: 0.11, d: 0.16, type: 'triangle', v: 0.3 },
      { f: 783.99, t: 0.22, d: 0.16, type: 'triangle', v: 0.3 },
      { f: 1046.5, t: 0.33, d: 0.6, type: 'triangle', v: 0.32 },
      { f: 783.99, t: 0.33, d: 0.6, type: 'triangle', v: 0.16 },
      { f: 659.25, t: 0.33, d: 0.6, type: 'triangle', v: 0.16 },
      { f: 523.25, t: 0.33, d: 0.6, type: 'triangle', v: 0.14 }
    ] },
    { id: 'double_ding', label: '더블 딩동!', kind: 'tone', notes: [
      { f: 1318.5, t: 0, d: 0.24, type: 'sine', v: 0.3 },
      { f: 1046.5, t: 0.13, d: 0.3, type: 'sine', v: 0.3 },
      { f: 1318.5, t: 0.42, d: 0.24, type: 'sine', v: 0.3 },
      { f: 1046.5, t: 0.55, d: 0.45, type: 'sine', v: 0.3 }
    ] },
    { id: 'voice_done_f', label: '목소리: "검수 완료!" (여성)', kind: 'file', file: 'done-voice-f.mp3' },
    { id: 'voice_done_pass_f', label: '목소리: "포장 완료! 통과!" (여성)', kind: 'file', file: 'done-voice-pass-f.mp3' },
    { id: 'voice_done_m', label: '목소리: "검수 완료되었습니다!" (남성)', kind: 'file', file: 'done-voice-m.mp3' }
  ]),
  err: Object.freeze([
    { id: 'siren_short', label: '짧은 싸이렌 0.72초 (기존 기본)', kind: 'siren', step: 0.18, seq: [880, 1450, 880, 1450] },
    { id: 'buzzer', label: '묵직한 부저 (띡-)', kind: 'tone', notes: [
      { f: 130, t: 0, d: 0.34, type: 'square', v: 0.3 },
      { f: 131.5, t: 0, d: 0.34, type: 'sawtooth', v: 0.2 }
    ] },
    { id: 'double_warn', label: '더블 삐-삐- (경고음)', kind: 'tone', notes: [
      { f: 740, t: 0, d: 0.16, type: 'square', v: 0.2 },
      { f: 740, t: 0, d: 0.16, type: 'sine', v: 0.25 },
      { f: 740, t: 0.24, d: 0.22, type: 'square', v: 0.2 },
      { f: 740, t: 0.24, d: 0.22, type: 'sine', v: 0.25 }
    ] },
    { id: 'triple_alert', label: '트리플 삐삐삐! (강한 경고)', kind: 'tone', notes: [
      { f: 988, t: 0, d: 0.12, type: 'square', v: 0.2 },
      { f: 988, t: 0, d: 0.12, type: 'sine', v: 0.26 },
      { f: 988, t: 0.16, d: 0.12, type: 'square', v: 0.2 },
      { f: 988, t: 0.16, d: 0.12, type: 'sine', v: 0.26 },
      { f: 988, t: 0.32, d: 0.2, type: 'square', v: 0.2 },
      { f: 988, t: 0.32, d: 0.2, type: 'sine', v: 0.26 }
    ] },
    { id: 'gameover', label: '하강 경고음', kind: 'tone', notes: [
      { f: 659.25, t: 0, d: 0.18, type: 'triangle', v: 0.32 },
      { f: 523.25, t: 0.16, d: 0.18, type: 'triangle', v: 0.32 },
      { f: 392, t: 0.32, d: 0.18, type: 'triangle', v: 0.32 },
      { f: 293.66, t: 0.48, d: 0.5, type: 'triangle', v: 0.32 }
    ] },
    { id: 'gong', label: '금속 땡! (차단음)', kind: 'tone', notes: [
      { f: 110, t: 0, d: 1.1, type: 'sawtooth', v: 0.38 },
      { f: 220.5, t: 0, d: 0.9, type: 'square', v: 0.13 },
      { f: 331, t: 0, d: 0.55, type: 'sine', v: 0.14 },
      { f: 442, t: 0, d: 0.35, type: 'sine', v: 0.07 }
    ] },
    { id: 'siren_long', label: '긴 싸이렌 (1.4초)', kind: 'siren', step: 0.175, seq: [880, 1450, 880, 1450, 880, 1450, 880, 1450] },
    { id: 'voice_error_f', label: '목소리: "오류입니다!" (여성)', kind: 'file', file: 'err-voice-error-f.mp3' },
    { id: 'voice_invoice_f', label: '목소리: "오류 송장입니다!" (여성)', kind: 'file', file: 'err-voice-invoice-f.mp3' },
    { id: 'voice_invoice_m', label: '목소리: "오류 송장입니다! 다시 확인!" (남성)', kind: 'file', file: 'err-voice-invoice-m.mp3' },
    { id: 'voice_wrong_f', label: '목소리: "잘못 찍혔습니다!" (여성)', kind: 'file', file: 'err-voice-wrong-f.mp3' },
    { id: 'combo_invoice_f', label: '경고음 + "오류 송장입니다!" (여성)', kind: 'file', file: 'err-combo-invoice-f.mp3' },
    { id: 'voice_dup_f', label: '목소리: "중복입니다!" (여성)', kind: 'file', file: 'err-voice-dup-f.mp3' }
  ])
});

/* 위 소리들의 대략 길이(ms) — 겹침 방지 스로틀·정리에 사용 */
export function soundDurationMs(item) {
  if (!item) return 0;
  if (item.kind === 'siren') return Math.round((item.step || 0.18) * (item.seq || []).length * 1000);
  if (item.kind === 'tone') {
    let end = 0;
    for (const n of item.notes || []) end = Math.max(end, (n.t || 0) + (n.d || 0.1));
    return Math.round(end * 1000);
  }
  if (item.kind === 'file') return item.ms || 1500;
  return 0;
}

export function listSounds(slot) {
  return (SOUND_CATALOG[slot] || []).slice();
}
export function findSound(slot, id) {
  return (SOUND_CATALOG[slot] || []).find((s) => s.id === id) || null;
}
export function soundLabel(slot, id) {
  const s = findSound(slot, id);
  return s ? s.label : '';
}
export function soundFiles() {
  const out = [];
  for (const slot of SOUND_SLOTS) {
    for (const s of SOUND_CATALOG[slot]) {
      if (s.file && !out.includes(s.file)) out.push(s.file);
    }
  }
  return out;
}
export function soundFileUrl(file) {
  // assets/lib/soundpack.js → assets/sounds/<file> (브라우저: 절대 http URL, node: file:// URL)
  return new URL('../sounds/' + file, import.meta.url).href;
}

/* v2.11.3 / v2.11.4: 송장 스캔 건수 음성
   - allVerified === true → cnt-done.mp3 ("이미 완료")
   - v(이미 검수된 수) > 0 && remain(남은 수) > 0 → 기존 검수가 유지된 추가 주문 건!
       1<=remain<=20 → cnt-add-<remain>.mp3 ("추가 한 건" ~ "추가 스무 건")
       remain > 20   → null (TTS fallback "추가 N건")
   - 그 외 (v === 0 · 처음 찍는 묶음) → 1<=n<=20 → cnt-<n>.mp3 ("한 건" ~ "스무 건"), 그 이상은 null(TTS) */
function countVoiceParts(total, verifiedCount) {
  const n = Number(total);
  const vNum = Number(verifiedCount);
  const v = Number.isInteger(vNum) && vNum > 0 ? vNum : 0;
  return { n, v, remain: Math.max(0, (Number.isFinite(n) ? Math.floor(n) : 0) - v) };
}
export function countVoiceFile(total, allVerified, verifiedCount) {
  if (allVerified === true) return 'cnt-done.mp3';
  const { n, v, remain } = countVoiceParts(total, verifiedCount);
  if (!Number.isInteger(n) || n < 1) return null;
  if (v > 0 && remain > 0) {
    if (remain <= COUNT_VOICE_MAX) return 'cnt-add-' + remain + '.mp3';
    return null;
  }
  if (n <= COUNT_VOICE_MAX) return 'cnt-' + n + '.mp3';
  return null;
}
export function countVoiceLabel(total, allVerified, verifiedCount) {
  if (allVerified === true) return '이미 완료';
  const { n, v, remain } = countVoiceParts(total, verifiedCount);
  if (!Number.isInteger(n) || n < 1) return '';
  if (v > 0 && remain > 0) return '추가 ' + remain + '건';
  return n + '건';
}
export function countVoiceFiles() {
  const out = [];
  for (let i = 1; i <= COUNT_VOICE_MAX; i++) out.push('cnt-' + i + '.mp3');
  for (let i = 1; i <= COUNT_VOICE_MAX; i++) out.push('cnt-add-' + i + '.mp3');
  out.push('cnt-done.mp3');
  return out;
}

export function defaultSoundPrefs() {
  return { ...DEFAULT_SOUND_PREFS };
}

/* 어떤 값이 들어와도 항상 쓸 수 있는 설정으로 정규화(알 수 없는 소리 id·범위 밖 볼륨은 기본값으로 폴백) */
export function normalizeSoundPrefs(raw) {
  const out = defaultSoundPrefs();
  if (!raw || typeof raw !== 'object') return out;
  for (const slot of SOUND_SLOTS) {
    const v = raw[slot];
    if (typeof v === 'string' && findSound(slot, v)) out[slot] = v;
  }
  if (raw.volume != null && raw.volume !== '' && !Number.isNaN(Number(raw.volume))) {
    const n = Number(raw.volume);
    out.volume = Math.max(0, Math.min(100, Math.round(Number.isFinite(n) ? n : DEFAULT_SOUND_PREFS.volume)));
  }
  if (typeof raw.muted === 'boolean') out.muted = raw.muted;
  // v2.11.3: countVoice — 예전 저장값(v2.10.8~2.11.2)에는 이 필드가 없으므로 없으면 기본 true
  if (typeof raw.countVoice === 'boolean') out.countVoice = raw.countVoice;
  return out;
}

function resolveStorage(storage) {
  if (storage !== undefined && storage !== null) return storage;
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
  } catch (e) {}
  return null;
}

export function loadSoundPrefs(storage) {
  try {
    const st = resolveStorage(storage);
    if (!st || typeof st.getItem !== 'function') return defaultSoundPrefs();
    const txt = st.getItem(SOUND_PREFS_KEY);
    if (!txt) return defaultSoundPrefs();
    return normalizeSoundPrefs(JSON.parse(txt));
  } catch (e) {
    return defaultSoundPrefs();
  }
}

export function saveSoundPrefs(prefs, storage) {
  const clean = normalizeSoundPrefs(prefs);
  try {
    const st = resolveStorage(storage);
    if (st && typeof st.setItem === 'function') st.setItem(SOUND_PREFS_KEY, JSON.stringify(clean));
  } catch (e) {}
  return clean;
}

/* ---------------- 재생 엔진 ---------------- */
export function createSoundEngine(options = {}) {
  const getCtx = typeof options.getCtx === 'function' ? options.getCtx : () => null;
  const storageOpt = options.storage; // undefined 면 전역 localStorage 를 그때그때 찾는다(테스트에서는 가짜 저장소 주입)
  const makeAudio = options.makeAudio || ((url) => (typeof Audio !== 'undefined' ? new Audio(url) : null));

  let prefs = loadSoundPrefs(storageOpt);
  const buffers = new Map();   // url → AudioBuffer
  const loading = new Map();   // url → Promise
  const active = { ok: new Set(), done: new Set(), err: new Set(), count: new Set() };
  let errBusyUntil = 0;
  let ttsActive = false; // v2.11.3: 21건 이상 TTS 가 울리는 중인지(오류음이 오면 cancel)
  // TTS 는 브라우저 전역 speechSynthesis — 지원 안 하면 조용히 무시(테스트에서는 options 로 주입)
  const getSpeech = typeof options.getSpeech === 'function' ? options.getSpeech : () => {
    try { return typeof window !== 'undefined' && window.speechSynthesis ? window.speechSynthesis : null; } catch (e) { return null; }
  };
  const makeUtterance = typeof options.makeUtterance === 'function' ? options.makeUtterance : (text) => {
    try { return typeof SpeechSynthesisUtterance !== 'undefined' ? new SpeechSynthesisUtterance(text) : null; } catch (e) { return null; }
  };
  function cancelSpeech() {
    if (!ttsActive) return;
    ttsActive = false;
    try { const sp = getSpeech(); if (sp && typeof sp.cancel === 'function') sp.cancel(); } catch (e) {}
  }
  function speakCount(n, vol, isAddon) {
    try {
      const sp = getSpeech();
      if (!sp || typeof sp.speak !== 'function') return false;
      const u = makeUtterance((isAddon ? '추가 ' : '') + n + '건');
      if (!u) return false;
      u.lang = 'ko-KR';
      try { u.volume = Math.max(0, Math.min(1, vol)); } catch (e) {}
      try { if (typeof sp.cancel === 'function') sp.cancel(); } catch (e) {}
      ttsActive = true;
      sp.speak(u);
      return true;
    } catch (e) { ttsActive = false; return false; }
  }

  function getPrefs() { return { ...prefs }; }
  function setPrefs(next) {
    prefs = saveSoundPrefs(next, storageOpt);
    return getPrefs();
  }
  function updatePrefs(patch) {
    return setPrefs(Object.assign({}, prefs, patch || {}));
  }
  function resetPrefs() {
    return setPrefs(defaultSoundPrefs());
  }

  function createHandle(slot) {
    const set = active[slot] || active.ok;
    const h = { done: false, stops: [], timers: [] };
    h.stop = () => {
      if (h.done) return;
      h.done = true;
      set.delete(h);
      for (const t of h.timers) { try { clearTimeout(t); } catch (e) {} }
      for (const fn of h.stops) { try { fn(); } catch (e) {} }
    };
    h.auto = (sec) => {
      try { h.timers.push(setTimeout(() => h.stop(), Math.max(0, sec) * 1000)); } catch (e) {}
    };
    set.add(h);
    return h;
  }
  function stopSlot(slot) {
    const set = active[slot];
    if (!set) return;
    for (const h of Array.from(set)) { try { h.stop(); } catch (e) {} }
  }
  function stopAll() {
    for (const slot of SOUND_SLOTS) stopSlot(slot);
    stopSlot('count');
    cancelSpeech();
    errBusyUntil = 0;
  }

  function scheduleTones(slot, notes, delay, vol) {
    const ctx = getCtx();
    if (!ctx) return 0;
    let base;
    try { base = ctx.currentTime + 0.012 + (delay || 0); } catch (e) { return 0; }
    const h = createHandle(slot);
    let end = 0;
    for (const n of notes || []) {
      try {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = n.type || 'sine';
        const at = base + (n.t || 0);
        const dur = Math.max(0.04, n.d || 0.1);
        o.frequency.setValueAtTime(Math.max(1, n.f), at);
        if (n.f2) o.frequency.exponentialRampToValueAtTime(Math.max(1, n.f2), at + dur);
        const peak = Math.max(0.0002, (n.v == null ? 0.3 : n.v) * vol);
        g.gain.setValueAtTime(0.0001, at);
        g.gain.linearRampToValueAtTime(peak, at + Math.min(0.012, dur / 3));
        g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        o.connect(g); g.connect(ctx.destination);
        o.start(at); o.stop(at + dur + 0.03);
        h.stops.push(() => { try { o.stop(); } catch (e) {} try { o.disconnect(); } catch (e) {} try { g.disconnect(); } catch (e) {} });
        end = Math.max(end, (n.t || 0) + dur);
      } catch (e) { /* 한 음 실패해도 나머지는 낸다 */ }
    }
    if (end > 0) h.auto((delay || 0) + end + 0.15); else h.stop();
    return end;
  }

  /* v2.9.7 창고용 오류 싸이렌: 880↔1450Hz 왕복(짧은 것 0.18×4=0.72초, 긴 것 0.175×8=1.4초).
     톱니파 + 구형파 이중 오실레이터를 컴프레서에 물려 클리핑 없이 크게. */
  function scheduleSiren(slot, item, delay, vol) {
    const ctx = getCtx();
    if (!ctx) return 0;
    const step = item.step || 0.18;
    const seq = item.seq || [880, 1450, 880, 1450];
    const total = step * seq.length;
    const h = createHandle(slot);
    try {
      const t0 = ctx.currentTime + 0.02 + (delay || 0);
      const peak = Math.max(0.0001, 0.95 * vol);
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, t0);
      master.gain.linearRampToValueAtTime(peak, t0 + 0.015);
      master.gain.setValueAtTime(peak, t0 + total - 0.06);
      master.gain.linearRampToValueAtTime(0.0001, t0 + total);
      const comp = ctx.createDynamicsCompressor();
      try {
        comp.threshold.value = -18; comp.knee.value = 12; comp.ratio.value = 6;
        comp.attack.value = 0.003; comp.release.value = 0.12;
      } catch (e) {}
      master.connect(comp); comp.connect(ctx.destination);
      h.stops.push(() => { try { master.disconnect(); } catch (e) {} try { comp.disconnect(); } catch (e) {} });
      const mk = (type, gain, detune) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = type;
        o.detune.value = detune || 0;
        g.gain.value = gain;
        seq.forEach((f, i) => o.frequency.setValueAtTime(f, t0 + i * step));
        o.connect(g); g.connect(master);
        o.start(t0); o.stop(t0 + total + 0.02);
        h.stops.push(() => { try { o.stop(); } catch (e) {} try { o.disconnect(); } catch (e) {} try { g.disconnect(); } catch (e) {} });
      };
      mk('sawtooth', 0.55, 0);
      mk('square', 0.45, 7);
      h.auto((delay || 0) + total + 0.15);
      return total;
    } catch (e) { h.stop(); return 0; }
  }

  function scheduleBuffer(slot, buf, delay, vol) {
    const ctx = getCtx();
    if (!ctx) return 0;
    const h = createHandle(slot);
    try {
      const src = ctx.createBufferSource();
      const g = ctx.createGain();
      src.buffer = buf;
      g.gain.value = vol;
      src.connect(g); g.connect(ctx.destination);
      const dur = buf.duration || 1;
      src.start(ctx.currentTime + 0.005 + (delay || 0));
      h.stops.push(() => { try { src.stop(); } catch (e) {} try { src.disconnect(); } catch (e) {} try { g.disconnect(); } catch (e) {} });
      h.auto((delay || 0) + dur + 0.15);
      return dur;
    } catch (e) { h.stop(); return 0; }
  }

  function loadBuffer(url) {
    if (buffers.has(url)) return Promise.resolve(buffers.get(url));
    if (loading.has(url)) return loading.get(url);
    const ctx = getCtx();
    if (!ctx || typeof fetch !== 'function' || typeof ctx.decodeAudioData !== 'function') return Promise.resolve(null);
    let p;
    try {
      p = fetch(url)
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then((ab) => new Promise((resolve, reject) => {
          let settled = false;
          const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
          const bad = (e) => { if (!settled) { settled = true; reject(e || new Error('decode')); } };
          try {
            const maybe = ctx.decodeAudioData(ab, ok, bad);
            if (maybe && typeof maybe.then === 'function') maybe.then(ok, bad);
          } catch (e) { bad(e); }
        }))
        .then((buf) => { buffers.set(url, buf); loading.delete(url); return buf; })
        .catch(() => { loading.delete(url); return null; });
    } catch (e) {
      loading.delete(url);
      return Promise.resolve(null);
    }
    loading.set(url, p);
    return p;
  }

  function synthFallback(slot, delay, vol) {
    if (slot === 'count') return; // v2.11.3: 건수 음성은 실패해도 비프 대체 없이 조용히 무시
    if (slot === 'err') { scheduleSiren('err', findSound('err', 'siren_short'), delay, vol); return; }
    if (slot === 'done') { scheduleTones('done', findSound('done', 'fanfare').notes, delay, vol); return; }
    scheduleTones('ok', findSound('ok', 'classic').notes, delay, vol);
  }

  function scheduleFile(slot, file, delay, vol) {
    const url = soundFileUrl(file);
    const ctx = getCtx();
    const buf = buffers.get(url);
    if (ctx && buf) return scheduleBuffer(slot, buf, delay, vol);
    if (ctx) loadBuffer(url); // 다음 재생부터는 AudioBuffer 로 지연 0
    let el = null;
    try { el = makeAudio(url); } catch (e) { el = null; }
    if (el) {
      const h = createHandle(slot);
      try {
        el.preload = 'auto';
        try { el.volume = Math.max(0, Math.min(1, vol)); } catch (e) {}
        const cleanup = () => { try { el.pause(); } catch (e) {} try { el.removeAttribute && el.removeAttribute('src'); } catch (e) {} };
        h.stops.push(cleanup);
        const onEnd = () => h.stop();
        const onErr = () => { const wasDone = h.done; h.stop(); if (!wasDone) synthFallback(slot, 0, vol); };
        if (el.addEventListener) {
          el.addEventListener('ended', onEnd);
          el.addEventListener('error', onErr);
        }
        h.auto((delay || 0) + 2.6); // 긴 목소리(2.5초)까지 여유
        let pr;
        try { pr = el.play(); } catch (e) { pr = null; }
        if (pr && typeof pr.catch === 'function') {
          pr.catch(() => {
            if (h.done) return;
            h.stop();
            synthFallback(slot, 0, vol);
          });
        } else if (pr === null) {
          h.stop();
          synthFallback(slot, delay, vol);
        }
        return 0.01;
      } catch (e) { h.stop(); }
    }
    // <audio> 조차 못 쓰면 합성 비프로 대체
    synthFallback(slot, delay, vol);
    return 0;
  }

  function scheduleItem(slot, item, delay, vol) {
    if (item.kind === 'tone') return scheduleTones(slot, item.notes, delay, vol);
    if (item.kind === 'siren') return scheduleSiren(slot, item, delay, vol);
    if (item.kind === 'file') return scheduleFile(slot, item.file, delay, vol);
    return 0;
  }

  /* 실제 재생. force=true(미리듣기)면 오류 스로틀·다른 소리 정리를 무시하고 즉시 낸다. */
  function start(slot, overrideId, force) {
    if (SOUND_SLOTS.indexOf(slot) < 0) return false;
    if (!force && (prefs.muted || prefs.volume <= 0)) return false;
    const wantId = overrideId || prefs[slot];
    let targetSlot = slot;
    let item = findSound(slot, wantId) || findSound(slot, DEFAULT_SOUND_PREFS[slot]);
    if (!item) return false;
    // 'same' — 검수 완료도 초록색(ok)에서 고른 소리를 그대로
    if (item.kind === 'same') {
      targetSlot = 'ok';
      item = findSound('ok', prefs.ok) || findSound('ok', DEFAULT_SOUND_PREFS.ok);
      if (!item) return false;
    }
    const now = Date.now();
    if (targetSlot === 'err') {
      // 오류 소리가 최우선 — 울리고 있는 정상/완료/건수 음성을 즉시 끊는다.
      stopSlot('ok'); stopSlot('done'); stopSlot('count'); cancelSpeech();
      if (!force) {
        if (now < errBusyUntil) return false; // 같은 오류음이 울리는 중이면 겹치지 않게 무시
        stopSlot('err');
      } else {
        stopSlot('err');
      }
      errBusyUntil = now + soundDurationMs(item) + 140;
    } else {
      if (!force && now < errBusyUntil) return false; // 오류음 우선
      stopSlot(targetSlot);
    }
    const ctx = getCtx();
    if (ctx) {
      try { if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume(); } catch (e) {}
    }
    const vol = Math.max(0, Math.min(1, Number(prefs.volume) / 100));
    scheduleItem(targetSlot, item, 0, vol);
    return true;
  }

  function play(slot) { return start(slot, null, false); }
  function preview(slot, overrideId) {
    if (SOUND_SLOTS.indexOf(slot) < 0) return false;
    if (prefs.muted || prefs.volume <= 0) return false;
    errBusyUntil = 0;
    stopAll();
    return start(slot, overrideId || null, true);
  }

  /* MP3 전부를 미리 fetch + decode 해 둔다(첫 스캔부터 지연 < 10ms). 실패는 조용히 무시. */
  function preload() {
    const ctx = getCtx();
    if (!ctx) return Promise.resolve(0);
    const list = soundFiles().map((f) => soundFileUrl(f));
    return Promise.all(list.map((u) => loadBuffer(u))).then((res) => res.filter(Boolean).length).catch(() => 0);
  }

  /* v2.11.3: 건수 음성 MP3(cnt-1~20 · cnt-add-1~20 · cnt-done)를 조용히 비동기로 미리 디코딩해 첫 스캔 지연을 줄인다. */
  function preloadCountVoices() {
    try {
      const ctx = getCtx();
      if (!ctx) return Promise.resolve(0);
      const list = countVoiceFiles().map((f) => soundFileUrl(f));
      return Promise.all(list.map((u) => loadBuffer(u))).then((res) => res.filter(Boolean).length).catch(() => 0);
    } catch (e) { return Promise.resolve(0); }
  }

  /* v2.11.3/v2.11.4: 송장 스캔 건수 음성 재생.
     - muted · volume<=0 · prefs.countVoice===false → no-op
     - 오류음(errBusyUntil)이 울리는 동안은 오류 우선으로 무시
     - 진행 중인 ok/done/이전 count 음성만 정리하고 cnt-*.mp3 를 기존 AudioBuffer 캐시 경로로 재생
     - v(verifiedCount) > 0 && 남은 수 > 0 → "추가 N건"(cnt-add-N.mp3, 21건 이상은 TTS "추가 N건")
     - 그 외 21건 이상은 TTS(ko-KR) fallback, 미지원 환경이면 조용히 false */
  function startCountVoice(total, allVerified, verifiedCount, force) {
    try {
      if (prefs.muted || Number(prefs.volume) <= 0) return false;
      if (!force && (prefs.countVoice === false || Date.now() < errBusyUntil)) return false;
      const file = countVoiceFile(total, allVerified, verifiedCount);
      const { n, v, remain } = countVoiceParts(total, verifiedCount);
      const isAddon = v > 0 && remain > 0;
      const useTts = !file && Number.isInteger(n) && n > 0 && (isAddon ? remain > COUNT_VOICE_MAX : n > COUNT_VOICE_MAX);
      if (!file && !useTts) return false;
      stopSlot('ok'); stopSlot('done'); stopSlot('count');
      cancelSpeech();
      const ctx = getCtx();
      if (ctx) {
        try { if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume(); } catch (e) {}
      }
      const vol = Math.max(0, Math.min(1, Number(prefs.volume) / 100));
      if (file) { scheduleFile('count', file, 0, vol); return true; }
      return speakCount(isAddon ? remain : n, vol, isAddon);
    } catch (e) { return false; }
  }
  function playCountVoice(total, allVerified, verifiedCount) {
    try { return startCountVoice(total, allVerified, verifiedCount, false); } catch (e) { return false; }
  }
  /* [미리 듣기: 세 건] · [미리 듣기: 추가 한 건] — countVoice 토글 OFF 여도 들려준다(음소거·볼륨 0 은 기존 preview 와 같이 무음) */
  function previewCountVoice(total, allVerified, verifiedCount) {
    try {
      if (prefs.muted || Number(prefs.volume) <= 0) return false;
      errBusyUntil = 0;
      return startCountVoice(total, allVerified, verifiedCount, true);
    } catch (e) { return false; }
  }

  return {
    getPrefs, setPrefs, updatePrefs, resetPrefs,
    play, preview, stopSlot, stopAll, preload,
    playCountVoice, previewCountVoice, preloadCountVoices,
    loadBuffer, // 테스트·진단용
    isErrBusy: () => Date.now() < errBusyUntil,
    isCountActive: () => active.count.size > 0,
    isCountingTts: () => ttsActive,
    isBuffered: (file) => buffers.has(soundFileUrl(file))
  };
}
