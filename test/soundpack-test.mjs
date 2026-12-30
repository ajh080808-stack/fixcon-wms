// v2.10.8 스캔 알림 소리 선택기(soundpack.js) 검증 — v2.11.3 건수 음성 추가
// ① 소리 목록(ok 12 · done 6 · err 13)과 기본값 ② prefs 저장/복원/손상·범위 밖 폴백
// ③ MP3 13개 파일 존재·비어있지 않음·총 용량(<500KB) ④ 재생 엔진(오류 우선·겹침 방지·MP3 미리듣기/폴백)
// ⑤ app.js · index.html · styles.css · guide.js · config.js 반영 확인
// ⑥ v2.11.3 송장 건수 음성 — countVoice 기본값·구버전 prefs 호환·1~20 매핑·allVerified→cnt-done·21건→null/TTS·muted/countVoice:false 차단·playErr 우선 중단·preview
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SOUND_PREFS_KEY, SOUND_SLOTS, DEFAULT_SOUND_PREFS, SOUND_CATALOG, COUNT_VOICE_MAX,
  defaultSoundPrefs, normalizeSoundPrefs, loadSoundPrefs, saveSoundPrefs,
  listSounds, findSound, soundLabel, soundFiles, soundFileUrl, soundDurationMs,
  countVoiceFile, countVoiceLabel, countVoiceFiles,
  createSoundEngine
} from '../assets/lib/soundpack.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/* ---------- ① 소리 목록 · 기본값 ---------- */
assert.equal(SOUND_PREFS_KEY, 'fc_wms_sound_prefs_v1', 'localStorage 키');
assert.deepEqual([...SOUND_SLOTS], ['ok', 'done', 'err']);
assert.deepEqual(DEFAULT_SOUND_PREFS, { ok: 'classic', done: 'same', err: 'siren_short', volume: 90, muted: false, countVoice: true });
assert.equal(COUNT_VOICE_MAX, 20, '건수 음성 MP3 상한 20');

const okIds = listSounds('ok').map((s) => s.id);
const doneIds = listSounds('done').map((s) => s.id);
const errIds = listSounds('err').map((s) => s.id);
assert.equal(okIds.length, 12, 'ok 12종');
assert.equal(doneIds.length, 6, 'done 6종');
assert.equal(errIds.length, 13, 'err 13종');
assert.deepEqual(okIds, ['classic', 'pos', 'doorbell', 'marimba', 'coin', 'pop', 'xylo', 'bell',
  'voice_normal_f', 'voice_check_f', 'voice_normal_m', 'voice_pass_m']);
assert.deepEqual(doneIds, ['same', 'fanfare', 'double_ding', 'voice_done_f', 'voice_done_pass_f', 'voice_done_m']);
assert.deepEqual(errIds, ['siren_short', 'buzzer', 'double_warn', 'triple_alert', 'gameover', 'gong', 'siren_long',
  'voice_error_f', 'voice_invoice_f', 'voice_invoice_m', 'voice_wrong_f', 'combo_invoice_f', 'voice_dup_f']);
for (const slot of SOUND_SLOTS) {
  for (const s of SOUND_CATALOG[slot]) {
    assert.ok(s.label && s.label.trim().length > 1, slot + '/' + s.id + ' 라벨');
    assert.ok(Array.isArray(listSounds(slot)), 'listSounds array');
  }
  assert.ok(findSound(slot, DEFAULT_SOUND_PREFS[slot]), '기본값 ' + slot + '=' + DEFAULT_SOUND_PREFS[slot] + ' 가 목록에 있다');
}
assert.equal(soundLabel('ok', 'voice_normal_f'), '목소리: "정상입니다" (여성 밝은톤)');
assert.equal(soundLabel('err', 'combo_invoice_f'), '경고음 + "오류 송장입니다!" (여성)');
// 기존 싸이렌(0.18×4 = 0.72초) · 긴 싸이렌(1.4초) 유지
assert.equal(soundDurationMs(findSound('err', 'siren_short')), 720);
assert.equal(soundDurationMs(findSound('err', 'siren_long')), 1400);
const sirenDef = findSound('err', 'siren_short');
assert.deepEqual(sirenDef.seq, [880, 1450, 880, 1450], '기존 880↔1450 왕복');
assert.equal(sirenDef.step, 0.18, '0.18초 × 4');
// classic ok = 기존 ding-ding 880 → 1320
assert.deepEqual(findSound('ok', 'classic').notes.map((n) => n.f), [880, 1320], '기본 딩딩 880→1320');

/* ---------- ② prefs 저장/복원/폴백 ---------- */
assert.deepEqual(normalizeSoundPrefs(null), defaultSoundPrefs());
assert.deepEqual(normalizeSoundPrefs('garbage'), defaultSoundPrefs());
assert.deepEqual(normalizeSoundPrefs({ ok: 'nope', done: 123, err: 'siren_long', volume: 150, muted: 'yes' }),
  { ok: 'classic', done: 'same', err: 'siren_long', volume: 100, muted: false, countVoice: true }, '알 수 없는 id 는 기본값, 볼륨 상한 100');
// v2.11.3: countVoice — 기본 true · boolean 만 반영 · 구버전 저장값(필드 없음)은 true 로 정규화
assert.equal(normalizeSoundPrefs({}).countVoice, true, 'countVoice 기본 true');
assert.equal(normalizeSoundPrefs({ countVoice: false }).countVoice, false, 'countVoice false 보존');
assert.equal(normalizeSoundPrefs({ countVoice: 'false' }).countVoice, true, 'boolean 아닌 countVoice 는 기본 true');
assert.equal(normalizeSoundPrefs({ ok: 'xylo', done: 'same', err: 'siren_short', volume: 90, muted: false }).countVoice, true, '구버전 prefs(v2.10.8~2.11.2) 호환');
assert.equal(normalizeSoundPrefs({ volume: -20 }).volume, 0, '볼륨 하한 0');
assert.equal(normalizeSoundPrefs({ volume: 'abc' }).volume, 90, '숫자 아닌 볼륨은 기본 90');
assert.equal(normalizeSoundPrefs({ volume: '55' }).volume, 55, '숫자 문자열 허용');
assert.equal(normalizeSoundPrefs({ muted: true }).muted, true);

function memStorage(initial) {
  const m = new Map(initial ? Object.entries(initial) : []);
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); }
  };
}
{
  const st = memStorage();
  assert.deepEqual(loadSoundPrefs(st), defaultSoundPrefs(), '저장값 없으면 기본값');
  saveSoundPrefs({ ok: 'voice_check_f', done: 'voice_done_f', err: 'combo_invoice_f', volume: 65, muted: true }, st);
  const raw = JSON.parse(st.map.get(SOUND_PREFS_KEY));
  assert.equal(raw.ok, 'voice_check_f'); assert.equal(raw.done, 'voice_done_f'); assert.equal(raw.err, 'combo_invoice_f');
  assert.equal(raw.volume, 65); assert.equal(raw.muted, true);
  assert.deepEqual(loadSoundPrefs(st), { ok: 'voice_check_f', done: 'voice_done_f', err: 'combo_invoice_f', volume: 65, muted: true, countVoice: true }, '복원');
  // v2.11.3: countVoice:false 저장·복원
  saveSoundPrefs({ countVoice: false }, st);
  assert.equal(JSON.parse(st.map.get(SOUND_PREFS_KEY)).countVoice, false, 'countVoice:false 저장');
  assert.equal(loadSoundPrefs(st).countVoice, false, 'countVoice:false 복원');
  // 구버전 저장값(countVoice 필드 없음) → true
  st.setItem(SOUND_PREFS_KEY, JSON.stringify({ ok: 'bell', done: 'same', err: 'siren_short', volume: 90, muted: false }));
  assert.equal(loadSoundPrefs(st).countVoice, true, '구버전 저장값 countVoice 기본 true');
  // 손상된 JSON
  st.setItem(SOUND_PREFS_KEY, '{broken');
  assert.deepEqual(loadSoundPrefs(st), defaultSoundPrefs(), '손상 JSON → 기본값');
  // 일부만 저장된 옛/깨진 값
  st.setItem(SOUND_PREFS_KEY, JSON.stringify({ ok: 'xylo', err: 'unknown', volume: 999 }));
  assert.deepEqual(loadSoundPrefs(st), { ok: 'xylo', done: 'same', err: 'siren_short', volume: 100, muted: false, countVoice: true }, '부분 저장 폴백');
  // 저장소가 없거나 던져도 안 죽는다
  assert.deepEqual(loadSoundPrefs(null), defaultSoundPrefs());
  const bad = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.deepEqual(loadSoundPrefs(bad), defaultSoundPrefs());
  assert.deepEqual(saveSoundPrefs({ ok: 'bell' }, bad), { ...defaultSoundPrefs(), ok: 'bell' });
}

/* ---------- ③ MP3 파일 13개 존재 · 비어있지 않음 · 총 용량 ---------- */
const files = soundFiles();
assert.equal(files.length, 13, 'MP3 13개');
let total = 0;
for (const f of files) {
  const p = path.join(root, 'assets', 'sounds', f);
  assert.ok(fs.existsSync(p), 'MP3 존재: ' + f);
  const st = fs.statSync(p);
  assert.ok(st.size > 2000, f + ' 너무 작음 (' + st.size + 'B)');
  total += st.size;
  const head = fs.readFileSync(p).subarray(0, 3);
  const isMp3 = head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  assert.ok(isMp3, f + ' MP3 시그니처');
  const url = soundFileUrl(f);
  assert.ok(url.startsWith('file://') && url.endsWith('/assets/sounds/' + f), '로컬 상대 경로 URL: ' + url);
}
assert.ok(total < 500 * 1024, 'MP3 전체 ' + Math.round(total / 1024) + 'KB < 500KB');
assert.ok(!/https?:\/\//.test(files.join(' ')), '외부 링크 없음');
// 카탈로그의 모든 file 항목이 soundFiles() 에 포함
for (const slot of SOUND_SLOTS) for (const s of SOUND_CATALOG[slot]) if (s.file) assert.ok(files.includes(s.file), s.file);
// 목소리 — 필수 12개(+중복) 이름
for (const f of ['ok-voice-normal-f.mp3', 'ok-voice-check-f.mp3', 'ok-voice-normal-m.mp3', 'ok-voice-pass-m.mp3',
  'done-voice-f.mp3', 'done-voice-pass-f.mp3', 'done-voice-m.mp3', 'err-voice-error-f.mp3', 'err-voice-invoice-f.mp3',
  'err-voice-invoice-m.mp3', 'err-voice-wrong-f.mp3', 'err-combo-invoice-f.mp3', 'err-voice-dup-f.mp3']) {
  assert.ok(files.includes(f), '파일 목록에 ' + f);
}

/* ---------- ④ 재생 엔진 ---------- */
function param() {
  const p = { value: 0, calls: [], setValueAtTime(v) { p.calls.push(['set', v]); }, linearRampToValueAtTime(v) { p.calls.push(['lin', v]); }, exponentialRampToValueAtTime(v) { p.calls.push(['exp', v]); } };
  return p;
}
function fakeCtx() {
  const log = [];
  const mkNode = (kind, extra) => Object.assign({
    kind, frequency: param(), detune: param(), gain: param(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
    connect(dst) { log.push([kind, 'connect']); }, disconnect() { log.push([kind, 'disconnect']); },
    start() { log.push([kind, 'start']); }, stop() { log.push([kind, 'stop']); }
  }, extra || {});
  const ctx = {
    log, state: 'suspended', currentTime: 1, destination: { name: 'dest' },
    resume() { ctx.state = 'running'; log.push(['ctx', 'resume']); },
    createOscillator() { const o = mkNode('osc'); o.type = 'sine'; log.push(['osc', 'create']); return o; },
    createGain() { return mkNode('gain'); },
    createDynamicsCompressor() { return mkNode('comp'); },
    createBufferSource() { const s = mkNode('src'); s.buffer = null; log.push(['src', 'create']); return s; },
    decodeAudioData(ab, ok) { ok({ duration: 1.5 }); return Promise.resolve({ duration: 1.5 }); }
  };
  return ctx;
}
{
  const st = memStorage();
  const ctx = fakeCtx();
  const eng = createSoundEngine({ getCtx: () => ctx, storage: st, makeAudio: () => null });
  assert.deepEqual(eng.getPrefs(), defaultSoundPrefs());
  // 기본 ok = 딩딩(오실레이터 2개) + suspended 컨텍스트 resume
  assert.equal(eng.play('ok'), true, 'ok 재생');
  assert.ok(ctx.log.some((x) => x[0] === 'ctx' && x[1] === 'resume'), 'suspended → resume');
  assert.equal(ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'create').length, 2, 'classic 딩딩 2음');
  // done 기본 'same' → ok 소리를 그대로 (1음 더)
  const before = ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'create').length;
  assert.equal(eng.play('done'), true, 'done(same) 재생');
  assert.equal(ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'create').length, before + 2, 'done=same 은 ok 소리');
  // 오류: 진행 중인 ok/done 소리를 끊고(disconnect/stop) 싸이렌 시작 + 스로틀
  eng.play('ok');
  const stopsBefore = ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'stop').length;
  assert.equal(eng.play('err'), true, 'err 재생');
  assert.ok(ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'stop').length > stopsBefore, '진행 중 ok 소리 즉시 정리');
  assert.ok(eng.isErrBusy(), 'err 스로틀 활성');
  assert.equal(eng.play('err'), false, '울리는 중 같은 오류음 겹침 방지');
  assert.equal(eng.play('ok'), false, '오류음 우선 — 울리는 동안 정상음 무시');
  assert.equal(eng.play('done'), false, '오류음 우선 — 울리는 동안 완료음 무시');
  // 미리듣기(preview)는 스로틀 무시하고 즉시
  assert.equal(eng.preview('err'), true, 'preview 는 force');
  // 음소거·볼륨 0 → 소리 없음 (preview 포함)
  eng.updatePrefs({ muted: true });
  assert.equal(JSON.parse(st.map.get(SOUND_PREFS_KEY)).muted, true, 'updatePrefs 저장');
  assert.equal(eng.play('ok'), false, '음소거');
  assert.equal(eng.preview('ok'), false, '음소거 미리듣기');
  eng.updatePrefs({ muted: false, volume: 0 });
  assert.equal(eng.play('ok'), false, '볼륨 0');
  eng.updatePrefs({ volume: 40 });
  assert.equal(eng.getPrefs().volume, 40);
  // 기본값 복원
  assert.deepEqual(eng.resetPrefs(), defaultSoundPrefs(), 'resetPrefs');
  assert.deepEqual(loadSoundPrefs(st), defaultSoundPrefs(), '복원 결과 저장');
}
{
  // MP3 경로 — <audio> 재생 성공 / 실패 시 합성 비프 폴백
  const st = memStorage();
  const played = [];
  const engOk = createSoundEngine({ getCtx: () => null, storage: st, makeAudio: (url) => ({
    volume: 1, listeners: {},
    addEventListener(t, fn) { this.listeners[t] = fn; },
    removeAttribute() {},
    pause() { this.paused = true; },
    play() { played.push(url); return Promise.resolve(); }
  }) });
  engOk.updatePrefs({ ok: 'voice_normal_f', done: 'voice_done_f', err: 'combo_invoice_f' });
  assert.equal(engOk.play('ok'), true, 'MP3 ok 재생');
  assert.ok(played[0].endsWith('/assets/sounds/ok-voice-normal-f.mp3'), 'ok MP3 URL: ' + played[0]);
  assert.equal(engOk.play('done'), true);
  assert.ok(played[1].endsWith('/assets/sounds/done-voice-f.mp3'));
  assert.equal(engOk.play('err'), true);
  assert.ok(played[2].endsWith('/assets/sounds/err-combo-invoice-f.mp3'));

  const ctx = fakeCtx();
  const engBad = createSoundEngine({ getCtx: () => ctx, storage: memStorage(), makeAudio: () => ({
    volume: 1, addEventListener() {}, removeAttribute() {}, pause() {},
    play() { return Promise.reject(new Error('blocked')); }
  }) });
  engBad.updatePrefs({ ok: 'voice_pass_m' });
  assert.equal(engBad.play('ok'), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(ctx.log.filter((x) => x[0] === 'osc' && x[1] === 'start').length >= 2, '<audio> 실패 → 합성 비프 fallback (crash 없음)');
}

/* ---------- ⑤ 앱 반영(정적) ---------- */
const app = read('assets/app.js');
const html = read('index.html');
const css = read('assets/styles.css');
const cfg = read('assets/config.js');
const guide = read('assets/lib/guide.js');
const soundpack = read('assets/lib/soundpack.js');

assert.ok(app.includes("from './lib/soundpack.js'"), 'app.js 가 soundpack import');
assert.ok(app.includes('const soundPack = createSoundEngine({ getCtx: () => getAudioCtx() })'), '엔진 생성');
assert.ok(app.includes('function playDone()') && app.includes("soundPack.play('done')"), 'playDone 신설');
assert.ok(app.includes('if (res.all_verified) playDone(); else playOk();'), '2차 최종 검수 완료 순간 playDone()');
assert.ok(app.includes("soundPack.play('err')"), 'playErr → 오류 소리');
assert.ok(!app.includes('function beep(freqs, dur)'), '기존 beep 제거');
assert.ok(app.includes('function renderSoundSettings()') && app.includes("$('#soundOptionSections').addEventListener('click'"), '설정 카드 렌더·바인딩');
assert.ok(app.includes("$('#btnSoundTestOk')") && app.includes("$('#btnSoundTestDone')") && app.includes("$('#btnSoundTestErr')"), '테스트 버튼 3개 바인딩');
assert.ok(app.includes("$('#btnSoundReset')") && app.includes("$('#soundMuted')") && app.includes("$('#soundVolume')"), '복원·음소거·볼륨 바인딩');
assert.ok(app.includes("$('#btnPackSoundLink').addEventListener('click'"), '[상품 포장] 소리 바꾸기 링크 바인딩');
assert.ok(app.includes('openSoundSettingsFromPack') && app.includes("switchView('settings')"), '설정 탭 이동 후 스크롤');
assert.ok(app.includes('preloadSoundsOnce') && app.includes('soundPack.preload()'), 'MP3 프리로드');

assert.ok(html.includes('id="soundSettingCard"'), '[설정] 소리 카드');
assert.ok(html.includes('🔔 스캔 알림 소리 설정'), '카드 제목');
assert.ok(html.includes('id="soundVolume"') && html.includes('id="soundVolumeVal"') && html.includes('id="soundMuted"') && html.includes('id="btnSoundReset"'), '볼륨·음소거·복원 UI');
assert.ok(html.includes('id="btnSoundTestOk"') && html.includes('id="btnSoundTestDone"') && html.includes('id="btnSoundTestErr"'), '테스트 버튼 3개');
assert.ok(html.includes('선택한 소리 바로 테스트:'), '테스트 라벨');
assert.ok(html.includes('설정은 이 PC 브라우저에 자동 저장돼요. 작업대마다 편한 소리로 고르실 수 있어요!'), '안내 문구');
assert.ok(html.includes('id="btnPackSoundLink"') && html.includes('🔔 소리 바꾸기'), '[상품 포장] 소리 바꾸기 링크');
assert.ok(html.includes('assets/app.js?v=20261231a') && html.includes('assets/styles.css?v=20261231a'), '캐시 버스팅 20261229c');
assert.ok(cfg.includes("version: '2.11.6'"), 'config version 2.11.3');
assert.ok(guide.includes('🔔 스캔 알림 소리 설정'), 'guide.js 한 줄 반영');
assert.ok(css.includes('.sound-grid') && css.includes('.sound-chip') && css.includes('.sound-card-flash') && css.includes('.pack-sound-row'), 'CSS 반영');
assert.ok(!/https?:\/\//.test(soundpack), 'soundpack.js 외부 링크 없음');
// 소리 설정은 이 PC 브라우저에만 (서버 호출 없음)
assert.ok(!/rpc\(|fetch\(.*supabase/i.test(soundpack), 'soundpack 은 서버를 부르지 않는다');

/* ---------- ⑥ v2.11.3: 송장 건수 음성 ---------- */
// 1) 파일 매핑 · 라벨
assert.equal(countVoiceFile(1, false), 'cnt-1.mp3');
assert.equal(countVoiceFile(3, false), 'cnt-3.mp3');
assert.equal(countVoiceFile(20, false), 'cnt-20.mp3');
assert.equal(countVoiceFile(21, false), null, '21건 이상은 TTS fallback(null)');
assert.equal(countVoiceFile(25, false), null);
assert.equal(countVoiceFile(0, false), null);
assert.equal(countVoiceFile(-1, false), null);
assert.equal(countVoiceFile(2.5, false), null, '정수 아님 → null');
assert.equal(countVoiceFile(3, true), 'cnt-done.mp3', 'all_verified → 이미 완료');
assert.equal(countVoiceFile(25, true), 'cnt-done.mp3', 'all_verified 는 건수보다 우선');
assert.equal(countVoiceLabel(3, false), '3건');
assert.equal(countVoiceLabel(25, false), '25건');
assert.equal(countVoiceLabel(3, true), '이미 완료');
assert.equal(countVoiceLabel(0, false), '');
// v2.11.4(DB 017): 기존 검수가 유지된 추가 주문 건 — 남은 추가분만 "추가 N건"
assert.equal(countVoiceFile(11, false, 10), 'cnt-add-1.mp3', '10/11 완료 → 추가 1건');
assert.equal(countVoiceFile(20, false, 19), 'cnt-add-1.mp3');
assert.equal(countVoiceFile(21, false, 1), 'cnt-add-20.mp3', '추가 20건 상한');
assert.equal(countVoiceFile(24, false, 2), null, '추가 22건 → TTS fallback(null)');
assert.equal(countVoiceFile(25, false, 1), null, '추가 24건 → null');
assert.equal(countVoiceFile(24, false, 22), 'cnt-add-2.mp3', '남은 2건이면 cnt-add-2');
assert.equal(countVoiceFile(3, true, 2), 'cnt-done.mp3', 'all_verified 우선');
assert.equal(countVoiceFile(3, false, 0), 'cnt-3.mp3', '검수 0건(처음 찍는 묶음) → 일반 건수');
assert.equal(countVoiceFile(25, false, 0), null, '검수 0건 · 25건 → TTS');
assert.equal(countVoiceLabel(11, false, 10), '추가 1건');
assert.equal(countVoiceLabel(24, false, 2), '추가 22건');
assert.equal(countVoiceLabel(3, false, 0), '3건');
assert.equal(countVoiceLabel(3, true, 2), '이미 완료');
// 2) MP3 41개(cnt-1~20 · cnt-add-1~20 · cnt-done) 존재 · 용량 · 시그니처
const cntFiles = countVoiceFiles();
assert.equal(cntFiles.length, 41, '건수 음성 MP3 41개(일반 20 + 추가 20 + 완료 1)');
assert.equal(cntFiles[0], 'cnt-1.mp3');
assert.equal(cntFiles[19], 'cnt-20.mp3');
assert.equal(cntFiles[20], 'cnt-add-1.mp3');
assert.equal(cntFiles[39], 'cnt-add-20.mp3');
assert.equal(cntFiles[40], 'cnt-done.mp3');
let cntTotal = 0;
for (const f of cntFiles) {
  const p = path.join(root, 'assets', 'sounds', f);
  assert.ok(fs.existsSync(p), '건수 음성 MP3 존재: ' + f);
  const st = fs.statSync(p);
  assert.ok(st.size > 2000, f + ' 너무 작음 (' + st.size + 'B)');
  cntTotal += st.size;
  const head = fs.readFileSync(p).subarray(0, 3);
  const isMp3 = head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  assert.ok(isMp3, f + ' MP3 시그니처');
}
assert.ok(cntTotal < 400 * 1024, '건수 음성 전체 ' + Math.round(cntTotal / 1024) + 'KB < 400KB');

// 3) 엔진 — <audio> 재생 경로 · TTS fallback · 차단 · preview · 오류 우선
function fakeAudioFactory(played) {
  return (url) => ({
    url, volume: 1, listeners: {}, paused: false,
    addEventListener(t, fn) { this.listeners[t] = fn; },
    removeAttribute() {},
    pause() { this.paused = true; },
    play() { played.push(url); return Promise.resolve(); }
  });
}
function fakeSpeech() {
  const log = [];
  const sp = {
    log,
    cancel() { log.push(['cancel']); },
    speak(u) { log.push(['speak', u.text, u.lang, u.volume]); }
  };
  return sp;
}
{
  const st = memStorage();
  const played = [];
  const speech = fakeSpeech();
  const eng = createSoundEngine({
    getCtx: () => null, storage: st, makeAudio: fakeAudioFactory(played),
    getSpeech: () => speech, makeUtterance: (text) => ({ text, lang: '', volume: 1 })
  });
  assert.equal(eng.getPrefs().countVoice, true, 'countVoice 기본값 true');
  // 3건 → cnt-3.mp3
  assert.equal(eng.playCountVoice(3, false), true, '3건 재생');
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-3.mp3'), 'cnt-3.mp3 URL: ' + played[played.length - 1]);
  // 20건 → cnt-20.mp3
  assert.equal(eng.playCountVoice(20, false), true);
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-20.mp3'));
  // all_verified → cnt-done.mp3
  assert.equal(eng.playCountVoice(3, true), true);
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-done.mp3'));
  // 25건 → TTS fallback (ko-KR · volume 반영 · cancel 후 speak)
  const before = speech.log.length;
  assert.equal(eng.playCountVoice(25, false), true, '25건 TTS fallback');
  const ttsLog = speech.log.slice(before);
  assert.deepEqual(ttsLog[0], ['cancel'], 'TTS 전 cancel()');
  assert.deepEqual(ttsLog[1], ['speak', '25건', 'ko-KR', 0.9], 'speechSynthesis.speak("25건") ko-KR · volume 0.9');
  assert.equal(eng.isCountingTts(), true, 'TTS 진행 중 표시');
  // v2.11.4: 기존 검수 유지 추가 주문 건 — 남은 추가분만 "추가 N건"(MP3 · 21건 이상 TTS)
  assert.equal(eng.playCountVoice(3, false, 0), true, '검수 0건 3건 → 일반 cnt-3');
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-3.mp3'));
  assert.equal(eng.playCountVoice(11, false, 10), true, '10/11 완료 → 추가 1건 재생');
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-add-1.mp3'), 'cnt-add-1.mp3 URL: ' + played[played.length - 1]);
  assert.equal(eng.playCountVoice(24, false, 22), true, '22/24 완료 → 추가 2건');
  assert.ok(played[played.length - 1].endsWith('/assets/sounds/cnt-add-2.mp3'), 'cnt-add-2.mp3 URL');
  const beforeAddTts = speech.log.length;
  assert.equal(eng.playCountVoice(24, false, 2), true, '2/24 완료 → 추가 22건 TTS fallback');
  const addTtsLog = speech.log.slice(beforeAddTts);
  assert.deepEqual(addTtsLog[0], ['cancel'], '추가 TTS 전 cancel()');
  assert.deepEqual(addTtsLog[1], ['speak', '추가 22건', 'ko-KR', 0.9], 'speechSynthesis.speak("추가 22건") ko-KR · volume 0.9');
  assert.equal(eng.isCountingTts(), true, '추가 TTS 진행 중 표시 (아래 오류 우선 검사는 이 TTS 가 진행 중인 상태에서 이어진다)');
  // 0건 · 정수 아님 → 재생 안 함
  const playedN = played.length;
  assert.equal(eng.playCountVoice(0, false), false, '0건 무음');
  assert.equal(eng.playCountVoice(NaN, false), false);
  assert.equal(played.length, playedN, '0건은 <audio> 재생 없음');
  // 오류 우선 — TTS 진행 중 오류음이 오면 TTS cancel + count 음성 중단, 오류음 울리는 동안 건수 음성 무시
  const cancelBefore = speech.log.filter((x) => x[0] === 'cancel').length;
  assert.equal(eng.play('err'), true, 'err 재생');
  assert.ok(speech.log.filter((x) => x[0] === 'cancel').length > cancelBefore, 'playErr → 진행 중 TTS cancel');
  assert.equal(eng.isCountingTts(), false, 'TTS 종료 표시');
  assert.equal(eng.isErrBusy(), true, 'err 우선 스로틀 활성');
  assert.equal(eng.playCountVoice(5, false), false, '오류음 울리는 동안 건수 음성 무시');
  assert.equal(played.length, playedN, '오류 중 count <audio> 재생 없음');

  // 새 엔진(깨끗한 상태) — MP3 count 음성 진행 중 playErr → count 정지
  const played2 = [];
  const speech2 = fakeSpeech();
  const eng2 = createSoundEngine({ getCtx: () => null, storage: memStorage(), makeAudio: fakeAudioFactory(played2), getSpeech: () => speech2, makeUtterance: (t) => ({ text: t, lang: '', volume: 1 }) });
  assert.equal(eng2.playCountVoice(5, false), true);
  assert.equal(eng2.isCountActive(), true, 'count 음성 진행 중');
  assert.equal(eng2.play('err'), true);
  assert.equal(eng2.isCountActive(), false, 'playErr → 진행 중 count 음성 즉시 정지');
  eng2.stopAll();

  // countVoice:false · muted · volume 0 → no-op, preview 는 토글 무시
  const played3 = [];
  const speech3 = fakeSpeech();
  const eng3 = createSoundEngine({ getCtx: () => null, storage: memStorage(), makeAudio: fakeAudioFactory(played3), getSpeech: () => speech3, makeUtterance: (t) => ({ text: t, lang: '', volume: 1 }) });
  eng3.updatePrefs({ countVoice: false });
  assert.equal(eng3.playCountVoice(3, false), false, 'countVoice:false → 재생 안 함');
  assert.equal(eng3.playCountVoice(25, false), false, 'countVoice:false → TTS 도 안 함');
  assert.equal(played3.length, 0);
  assert.equal(speech3.log.filter((x) => x[0] === 'speak').length, 0);
  assert.equal(eng3.previewCountVoice(3, false), true, '미리듣기는 countVoice OFF 여도 재생');
  assert.ok(played3[played3.length - 1].endsWith('/assets/sounds/cnt-3.mp3'), '미리듣기 cnt-3.mp3');
  // v2.11.4: [미리 듣기: 추가 한 건] — 미리듣기도 추가 건 음성을 들려준다
  assert.equal(eng3.previewCountVoice(11, false, 10), true, '미리듣기 추가 1건');
  assert.ok(played3[played3.length - 1].endsWith('/assets/sounds/cnt-add-1.mp3'), '미리듣기 cnt-add-1.mp3');
  eng3.stopAll();
  eng3.updatePrefs({ countVoice: true, muted: true });
  const n3 = played3.length;
  assert.equal(eng3.playCountVoice(3, false), false, '음소거 → 재생 안 함');
  assert.equal(eng3.playCountVoice(25, false), false, '음소거 → TTS 안 함');
  assert.equal(eng3.previewCountVoice(3, false), false, '음소거 → 미리듣기 무음');
  assert.equal(played3.length, n3);
  eng3.updatePrefs({ muted: false, volume: 0 });
  assert.equal(eng3.playCountVoice(3, false), false, '볼륨 0 → 재생 안 함');
  assert.equal(eng3.playCountVoice(25, false), false, '볼륨 0 → TTS 안 함');
  eng3.stopAll();

  // TTS 미지원 환경 → 조용히 무시(throw 없음)
  const eng4 = createSoundEngine({ getCtx: () => null, storage: memStorage(), makeAudio: () => null, getSpeech: () => null, makeUtterance: () => null });
  assert.equal(eng4.playCountVoice(25, false), false, 'TTS 미지원 → 조용히 false');
  // 컨텍스트도 audio 도 없음 → throw 없이 false 또는 true (조용히 무시)
  assert.doesNotThrow(() => eng4.playCountVoice(3, false));
  eng4.stopAll();
  // preloadCountVoices — 컨텍스트 없으면 0으로 조용히 완료
  assert.equal(await eng4.preloadCountVoices(), 0);
}
// 4) 앱 배선(정적)
assert.ok(app.includes('function playCountVoice(total, allVerified, verifiedCount)'), 'app playCountVoice 래퍼(v2.11.4 verifiedCount)');
assert.ok(app.includes('soundPack.playCountVoice(total, allVerified, verifiedCount)'), '엔진 playCountVoice 호출');
assert.ok(app.includes('soundPack.preloadCountVoices()'), '건수 음성 프리로드');
assert.ok(app.includes('function startVerify(trackingRaw, opts)'), 'startVerify opts');
assert.ok(app.includes('playCountVoice(total, true, verified)') && app.includes('playCountVoice(total, false, verified)'), 'startVerify 건수 음성 호출(verified 전달)');
assert.ok(app.includes('const verified = Math.max(0, Number(res.verified != null ? res.verified :'), 'startVerify verified 계산(res.verified · orders.verified_at)');
assert.ok(app.includes('if (!counted) playOk();'), '건수 음성 재생 시 playOk 생략');
assert.ok(app.includes("await startVerify(ship.tracking_no, { countVoice: false });"), '주문서 바코드 스캔 → 건수 음성 생략');
assert.ok(app.includes("$('#soundCountVoice').addEventListener('change'") && app.includes('soundPack.updatePrefs({ countVoice: !!e.target.checked })'), '토글 저장 바인딩');
assert.ok(app.includes("$('#btnCountVoicePreview').addEventListener('click'") && app.includes('soundPack.previewCountVoice(3, false)'), '미리듣기 버튼 바인딩');
assert.ok(app.includes("$('#btnCountAddVoicePreview').addEventListener('click'") && app.includes('soundPack.previewCountVoice(11, false, 10)'), '추가 한 건 미리듣기 버튼 바인딩');
assert.ok(app.includes('if (countVoice) countVoice.checked = prefs.countVoice !== false;'), 'renderSoundSettings 토글 상태');
assert.ok(html.includes('id="soundCountVoice"') && html.includes('id="btnCountVoicePreview"') && html.includes('id="btnCountAddVoicePreview"'), 'index.html 건수 음성 토글·버튼');
assert.ok(html.includes('미리 듣기: 세 건'), '미리 듣기 버튼 라벨');
assert.ok(html.includes('미리 듣기: 추가 한 건'), '미리 듣기 추가 한 건 버튼 라벨');
assert.ok(html.includes('송장 스캔 건수 음성 안내'), '건수 음성 라벨');
assert.ok(app.includes('신상품·재고 가져오기') && html.includes('id="btnCatalogSync"') && app.includes("/wms/catalog/sync"), '신상품·재고 가져오기 버튼·API (v2.11.5 라벨)');
assert.ok(fs.existsSync(path.join(root, 'docs', 'V2_11_3_20261229.md')), 'docs/V2_11_3_20261229.md 존재');
assert.ok(fs.existsSync(path.join(root, 'docs', 'V2_11_4_20261229.md')), 'docs/V2_11_4_20261229.md 존재');

console.log('soundpack-test OK — MP3 ' + files.length + '개 / ' + Math.round(total / 1024) + 'KB · 건수 음성 ' + cntFiles.length + '개 / ' + Math.round(cntTotal / 1024) + 'KB');
