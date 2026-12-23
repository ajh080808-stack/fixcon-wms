import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v2.9.6: 창고용 오류 싸이렌(playErr) · 설정 탭 [오류 싸이렌 테스트] 버튼 · 버전 문구 정적 검증
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cfg = fs.readFileSync(path.join(root, 'assets/config.js'), 'utf8');

const m = app.match(/function playErr\(\)\s*\{[\s\S]*?\n\}/);
assert.ok(m, 'playErr() function missing');
const body = m[0];

// 이중 오실레이터(톱니파 + 구형파) · 880↔1450Hz 왕복 · 1.4초대 길이
assert.ok(body.includes("mk('sawtooth'"), 'sawtooth oscillator');
assert.ok(body.includes("mk('square'"), 'square oscillator');
assert.ok(body.includes('880') && body.includes('1450'), 'siren sweeps 880 <-> 1450 Hz');
assert.ok(body.includes('0.18') && body.includes('seq.length'), 'step * seq = ~1.44s');
assert.ok(body.includes('setValueAtTime(f, t0 + i * step)'), 'frequency jumps per step');

// 항상 큰 소리(device.volume 무관) · 클리핑 방지 컴프레서 · resume 보장
assert.ok(body.includes('linearRampToValueAtTime(0.95'), 'loud master gain 0.95');
assert.ok(body.includes('DynamicsCompressor'), 'DynamicsCompressor to prevent clipping');
assert.ok(body.includes('ctx.resume()'), 'ctx.resume() guaranteed');
assert.ok(!body.includes('device.volume'), 'siren ignores device.volume');

// 효과음 스위치 · 강한 진동 · 겹침 방지(스로틀)
assert.ok(body.includes('if (!device.sound)'), 'only when effect sound is on');
assert.ok(body.includes('[200, 80, 200, 80, 300]'), 'strong vibration pattern');
assert.ok(body.includes('sirenBusyUntil'), 'throttle while previous siren is playing');
assert.ok(app.includes('function stopSiren()'), 'stopSiren cleanup helper');
assert.ok(!app.includes('beep([300, 220], 0.13)'), 'old tiny error beep removed');

// 설정 탭 테스트 버튼 + 바인딩
assert.ok(html.includes('id="btnTestSiren"'), 'siren test button in index.html');
assert.ok(html.includes('오류 싸이렌 테스트'), 'siren test button label');
assert.ok(app.includes("#btnTestSiren"), 'siren test button binding in app.js');

// v2.9.6 버전 · 캐시 버스팅
assert.ok(cfg.includes("version: '2.9.6'"), 'config version 2.9.6');
assert.ok(html.includes('assets/app.js?v=20261223j'), 'app.js cache busting j');
assert.ok(html.includes('assets/styles.css?v=20261223j'), 'styles.css cache busting j');

console.log('siren-test OK');
