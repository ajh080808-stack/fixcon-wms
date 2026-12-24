// v2.10.8 스캔 알림 소리 선택기(soundpack.js) 검증
// ① 소리 목록(ok 12 · done 6 · err 13)과 기본값 ② prefs 저장/복원/손상·범위 밖 폴백
// ③ MP3 13개 파일 존재·비어있지 않음·총 용량(<500KB) ④ 재생 엔진(오류 우선·겹침 방지·MP3 미리듣기/폴백)
// ⑤ app.js · index.html · styles.css · guide.js · config.js 반영 확인
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SOUND_PREFS_KEY, SOUND_SLOTS, DEFAULT_SOUND_PREFS, SOUND_CATALOG,
  defaultSoundPrefs, normalizeSoundPrefs, loadSoundPrefs, saveSoundPrefs,
  listSounds, findSound, soundLabel, soundFiles, soundFileUrl, soundDurationMs,
  createSoundEngine
} from '../assets/lib/soundpack.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/* ---------- ① 소리 목록 · 기본값 ---------- */
assert.equal(SOUND_PREFS_KEY, 'fc_wms_sound_prefs_v1', 'localStorage 키');
assert.deepEqual([...SOUND_SLOTS], ['ok', 'done', 'err']);
assert.deepEqual(DEFAULT_SOUND_PREFS, { ok: 'classic', done: 'same', err: 'siren_short', volume: 90, muted: false });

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
  { ok: 'classic', done: 'same', err: 'siren_long', volume: 100, muted: false }, '알 수 없는 id 는 기본값, 볼륨 상한 100');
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
  assert.deepEqual(loadSoundPrefs(st), { ok: 'voice_check_f', done: 'voice_done_f', err: 'combo_invoice_f', volume: 65, muted: true }, '복원');
  // 손상된 JSON
  st.setItem(SOUND_PREFS_KEY, '{broken');
  assert.deepEqual(loadSoundPrefs(st), defaultSoundPrefs(), '손상 JSON → 기본값');
  // 일부만 저장된 옛/깨진 값
  st.setItem(SOUND_PREFS_KEY, JSON.stringify({ ok: 'xylo', err: 'unknown', volume: 999 }));
  assert.deepEqual(loadSoundPrefs(st), { ok: 'xylo', done: 'same', err: 'siren_short', volume: 100, muted: false }, '부분 저장 폴백');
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
assert.ok(html.includes('assets/app.js?v=20261224l') && html.includes('assets/styles.css?v=20261224l'), '캐시 버스팅 20261224l');
assert.ok(cfg.includes("version: '2.11.0'"), 'config version 2.11.0');
assert.ok(guide.includes('🔔 스캔 알림 소리 설정'), 'guide.js 한 줄 반영');
assert.ok(css.includes('.sound-grid') && css.includes('.sound-chip') && css.includes('.sound-card-flash') && css.includes('.pack-sound-row'), 'CSS 반영');
assert.ok(!/https?:\/\//.test(soundpack), 'soundpack.js 외부 링크 없음');
// 소리 설정은 이 PC 브라우저에만 (서버 호출 없음)
assert.ok(!/rpc\(|fetch\(.*supabase/i.test(soundpack), 'soundpack 은 서버를 부르지 않는다');

console.log('soundpack-test OK — MP3 ' + files.length + '개 / ' + Math.round(total / 1024) + 'KB');
