import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSound, soundDurationMs } from '../assets/lib/soundpack.js';

// v2.9.7 창고용 오류 싸이렌(playErr) · 설정 탭 [오류 싸이렌 테스트] 버튼 · 버전 문구 정적 검증
// v2.10.8: 싸이렌 합성은 soundpack.js 의 err/siren_short(기본값) 로 옮겨졌고 app.js playErr() 는 soundPack.play('err') 를 부른다.
//   - 0.72초(0.18×4) · 880↔1450Hz 왕복 · 톱니+구형+컴프레서 · 오류 우선(정상/완료 소리 즉시 끊기) · 겹침 방지 유지
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cfg = fs.readFileSync(path.join(root, 'assets/config.js'), 'utf8');
const sp = fs.readFileSync(path.join(root, 'assets/lib/soundpack.js'), 'utf8');

// 싸이렌 정의 — step 0.18 × seq [880,1450,880,1450] = 0.72초 (1.44초의 절반)
const siren = findSound('err', 'siren_short');
assert.ok(siren && siren.kind === 'siren', 'err 기본값 siren_short');
assert.equal(siren.step, 0.18, 'step 0.18');
assert.deepEqual(siren.seq, [880, 1450, 880, 1450], '880 <-> 1450 Hz 왕복 4구간');
assert.equal(soundDurationMs(siren), 720, '정확히 0.72초 (half of 1.44s)');
const longSiren = findSound('err', 'siren_long');
assert.equal(soundDurationMs(longSiren), 1400, '긴 싸이렌 1.4초');
assert.ok(!sp.includes('1.44'), 'old 1.44s siren removed');

// 이중 오실레이터(톱니파 + 구형파) · 컴프레서 · 큰 마스터 게인(0.95 × 볼륨) · resume 보장
assert.ok(sp.includes("mk('sawtooth'"), 'sawtooth oscillator');
assert.ok(sp.includes("mk('square'"), 'square oscillator');
assert.ok(sp.includes('DynamicsCompressor'), 'DynamicsCompressor to prevent clipping');
assert.ok(sp.includes('0.95 * vol'), 'loud master gain 0.95 x volume');
assert.ok(sp.includes('o.frequency.setValueAtTime(f, t0 + i * step)'), 'frequency jumps per step');
assert.ok(sp.includes('ctx.resume()'), 'ctx.resume() guaranteed');

// 오류 최우선 — 울리는 ok/done 즉시 정지 + 같은 오류음 겹침 방지(스로틀)
assert.ok(sp.includes("stopSlot('ok'); stopSlot('done');"), 'playErr stops ongoing ok/done');
assert.ok(sp.includes('errBusyUntil'), 'throttle while previous error sound is playing');

// app.js playErr() — 효과음 스위치 · 강한 진동 · soundpack 위임
const m = app.match(/function playErr\(\)\s*\{[\s\S]*?\n\}/);
assert.ok(m, 'playErr() function missing');
const body = m[0];
assert.ok(body.includes('if (!device.sound)'), 'only when effect sound is on');
assert.ok(body.includes('[200, 80, 200, 80, 300]'), 'strong vibration pattern');
assert.ok(body.includes("soundPack.play('err')"), 'delegates to soundpack err slot');
assert.ok(!app.includes('beep([300, 220], 0.13)'), 'old tiny error beep removed');
assert.ok(!app.includes('function beep(freqs, dur)'), 'old beep removed (v2.10.8)');
assert.ok(app.includes('function playErr()') && app.includes('function playOk()') && app.includes('function playDone()'), 'playOk/playDone/playErr');

// 설정 탭 테스트 버튼 + 바인딩
assert.ok(html.includes('id="btnTestSiren"'), 'siren test button in index.html');
assert.ok(html.includes('오류 싸이렌 테스트'), 'siren test button label');
assert.ok(app.includes("#btnTestSiren"), 'siren test button binding in app.js');
assert.ok(html.includes('약 0.7초'), 'settings siren description updated to ~0.7s');

// v2.10.8 버전 · 캐시 버스팅 (v2.9.10 싸이렌·검수 패널 유지)
assert.ok(cfg.includes("version: '2.11.0'"), 'config version 2.10.8');
assert.ok(html.includes('assets/app.js?v=20261224l'), 'app.js cache busting 20261224l');
assert.ok(html.includes('assets/styles.css?v=20261224l'), 'styles.css cache busting 20261224l');

console.log('siren-test OK');
