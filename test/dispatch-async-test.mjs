import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dispatchDetailStats, dispatchProgressText, dispatchResultFromDetail, isNetworkError
} from '../assets/lib/dispatchprogress.js';

// v2.9.8: 카페24 일괄 전송 비동기 잡 + 진행률 폴링 + 401 자동 갱신 + Caddy 300s 정적·순수함수 검증
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cfg = fs.readFileSync(path.join(root, 'assets/config.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'assets/styles.css'), 'utf8');
const wmsApi = fs.readFileSync(path.join(root, 'server/app/wms_api.py'), 'utf8');
const dispatchBatch = fs.readFileSync(path.join(root, 'server/app/dispatch_batch.py'), 'utf8');
const mainPy = fs.readFileSync(path.join(root, 'server/app/main.py'), 'utf8');
const caddy = fs.readFileSync(path.join(root, 'server/deploy/Caddyfile'), 'utf8');

/* ---------- 1) 진행률 순수 함수 — RUNNING 12/56 → DONE 56/56 ---------- */
const items = (n, status, startId = 1) =>
  Array.from({ length: n }, (_, i) => ({ id: startId + i, status }));

const running = {
  ok: true, dry_run: false,
  job: { job_id: 17, status: 'RUNNING', order_count: 56, shipment_count: 47, success_count: 0, fail_count: 0 },
  items: [...items(12, 'SENT'), ...items(44, 'PENDING', 13)],
};
let s = dispatchDetailStats(running);
assert.equal(s.total, 56);
assert.equal(s.done, 12);
assert.equal(s.ok, 12);
assert.equal(s.bad, 0);
assert.equal(s.finished, false, 'RUNNING is not final');
assert.equal(dispatchProgressText(s), '전송 중… 12 / 56장 (성공 12 · 실패 0)');

const done = {
  ok: true, dry_run: false,
  job: { job_id: 17, status: 'DONE', order_count: 56, shipment_count: 47, success_count: 56, fail_count: 0 },
  items: items(56, 'SENT'),
};
s = dispatchDetailStats(done);
assert.equal(s.done, 56);
assert.equal(s.ok, 56);
assert.equal(s.finished, true, 'DONE is final');
assert.equal(dispatchProgressText(s), '전송 중… 56 / 56장 (성공 56 · 실패 0)');
const result = dispatchResultFromDetail(done);
assert.equal(result.job_id, 17);
assert.equal(result.processed, 56);
assert.equal(result.sent, 56);
assert.equal(result.failed, 0);
assert.equal(result.dry_run, false);
assert.equal(result.final.status, 'DONE');
assert.equal(result.final.success_count, 56);

// PARTIAL — SENT + ALREADY_SENT 는 성공, REFUSED·FAILED 는 실패
const partial = {
  ok: true, dry_run: false,
  job: { job_id: 18, status: 'PARTIAL', order_count: 10, success_count: 8, fail_count: 2 },
  items: [...items(6, 'SENT'), ...items(2, 'ALREADY_SENT', 7), ...items(1, 'REFUSED', 9), ...items(1, 'FAILED', 10)],
};
s = dispatchDetailStats(partial);
assert.equal(s.ok, 8);
assert.equal(s.bad, 2);
assert.equal(s.done, 10);
assert.equal(s.finished, true);
assert.equal(dispatchProgressText(s), '전송 중… 10 / 10장 (성공 8 · 실패 2)');
const pr = dispatchResultFromDetail(partial);
assert.equal(pr.sent, 6);
assert.equal(pr.already, 2);
assert.equal(pr.refused, 1);
assert.equal(pr.failed, 1);

// SENDING/PENDING 은 처리 전으로 센다
s = dispatchDetailStats({
  job: { job_id: 19, status: 'RUNNING', order_count: 3 },
  items: [{ status: 'SENT' }, { status: 'SENDING' }, { status: 'PENDING' }],
});
assert.equal(s.done, 1);
assert.equal(s.pending, 2);
assert.equal(s.finished, false);

// FAILED 도 종료 상태
s = dispatchDetailStats({ job: { job_id: 20, status: 'FAILED', order_count: 1 }, items: [{ status: 'FAILED' }] });
assert.equal(s.finished, true);

// DRY_RUN(SKIPPED) — 처리완료로 세되 성공/실패 0, 결과는 dry_run true
s = dispatchDetailStats({ dry_run: true, job: { job_id: 21, status: 'DONE', order_count: 2 }, items: items(2, 'SKIPPED') });
assert.equal(s.done, 2);
assert.equal(s.skipped, 2);
assert.equal(s.ok, 0);
assert.equal(dispatchDetailStats({ dry_run: true, job: { job_id: 21, status: 'DONE', order_count: 2 }, items: items(2, 'SKIPPED') }).finished, true);
assert.equal(dispatchResultFromDetail({ dry_run: true, job: { job_id: 21, status: 'DONE', order_count: 2 }, items: items(2, 'SKIPPED') }).dry_run, true);

/* ---------- 2) isNetworkError ---------- */
assert.equal(isNetworkError(new TypeError('Failed to fetch')), true, 'TypeError Failed to fetch');
assert.equal(isNetworkError(new TypeError('Load failed')), true, 'Safari Load failed');
const httpErr = new Error('HTTP 504'); httpErr.status = 504;
assert.equal(isNetworkError(httpErr), false, 'HTTP status error is not a network error');
assert.equal(isNetworkError(new Error('로그인이 필요합니다')), false);
const unauthorized = new Error('로그인이 만료되었습니다'); unauthorized.status = 401;
assert.equal(isNetworkError(unauthorized), false, '401 must not be treated as network error');

/* ---------- 3) 프론트 비동기 폴링 · 401 갱신 정적 검증 ---------- */
assert.ok(cfg.includes("version: '2.9.9'") || cfg.includes("version: '2.9.8'") || cfg.includes("version: '2.9.10'") || cfg.includes("version: '2.10.0'") || cfg.includes("version: '2.10.1'") || cfg.includes("version: '2.10.2'") || cfg.includes("version: '2.10.3'") || cfg.includes("version: '2.10.4'") || cfg.includes("version: '2.10.5'") || cfg.includes("version: '2.10.7'") || cfg.includes("version: '2.11.0'") || cfg.includes("version: '2.11.5'"), 'config version 2.9.8+');
assert.ok(html.includes('assets/app.js?v=2026'), 'app.js cache busting');
assert.ok(html.includes('assets/styles.css?v=2026'), 'styles.css cache busting');

assert.ok(app.includes('const DISPATCH_POLL_MS = 1500;'), '1.5s polling interval');
assert.ok(app.includes("'/wms/dispatch/jobs/' + jobId"), 'poll GET /wms/dispatch/jobs/{job_id}');
assert.ok(app.includes('if (stats.finished) return detail;'), 'stop polling on DONE/PARTIAL/FAILED');
assert.ok(app.includes('showDispatchResult(dispatchResultFromDetail(detail));'), 'show result modal when finished');
assert.ok(app.includes('if (res && res.job_id && res.started)'), 'async accepted detection (job_id + started)');
assert.ok(app.includes("'/wms/dispatch/jobs?limit=1'"), 'recover via GET /wms/dispatch/jobs?limit=1');
assert.ok(app.includes('전송 결과를 확인 중입니다…'), 'friendly checking message instead of Failed to fetch');
assert.ok(!/errEl\.textContent = err\.message \|\| '전송하지 못했습니다';\s*errEl\.hidden = false;\s*confirmBtn/.test(app), 'old raw sync error path removed');
assert.ok(app.includes('markDispatchChecking'), 'checking state helper');
assert.ok(app.includes('handleDispatchWatchError'), 'watch error handler');

// 진행률 모달 요소 — 진행 바 + 문구
assert.ok(app.includes('id="dispatchProgress"'), 'progress block container');
assert.ok(app.includes('id="dispatchProgressText"'), 'progress text line');
assert.ok(app.includes('id="dispatchProgressBar"'), 'progress bar');
assert.ok(app.includes('role="progressbar"'), 'progressbar role');
assert.ok(app.includes('id="dispatchProgressFill"'), 'progress bar fill');
assert.ok(app.includes('dispatchProgressHtml()'), 'progress html used in dispatch modal');
assert.ok(app.includes('dispatchProgressText(stats)'), 'progress text from pure helper');

// 진행률 CSS
assert.ok(css.includes('.dispatch-progress {'), 'dispatch progress css');
assert.ok(css.includes('.dispatch-progress .dp-bar > span'), 'dispatch progress bar fill css');
assert.ok(css.includes('@keyframes dpSpin'), 'spinner css');

// api(): 401 → refreshSession() 1회 → 같은 요청 재호출
const apiFn = app.match(/async function api\(path, opts\) \{[\s\S]*?\n\}/);
assert.ok(apiFn, 'api() found');
assert.ok(apiFn[0].includes('if (res.status === 401)'), 'api handles 401');
assert.ok(apiFn[0].includes('refreshApiSession()'), 'api refreshes session once');
assert.ok(apiFn[0].includes('if (fresh) res = await send(fresh);'), 'api retries exactly once with fresh token');
const refreshFn = app.match(/async function refreshApiSession\(\) \{[\s\S]*?\n\}/);
assert.ok(refreshFn && refreshFn[0].includes('sb.auth.refreshSession()'), 'refreshSession() called');
assert.ok(refreshFn[0].includes('state.session = session;'), 'session state updated after refresh');
assert.ok(!apiFn[0].includes('for ('), 'no retry loop — single retry only');

// 재전송 모달도 같은 폴링 경로 사용
assert.ok(app.includes("const errEl = $('#dispatchConfirmError', ctl.modal);\n    if (errEl) errEl.hidden = true;\n    setDispatchModalBusy(ctl, 'retryConfirmBtn'"), 'retry modal async busy');
assert.ok(app.includes("await runDispatchJobInModal(ctl, res.job_id, { btnId: 'retryConfirmBtn'"), 'retry modal polls same job');

/* ---------- 4) 서버 비동기 · 버전 · Caddy 300s ---------- */
assert.ok(!wmsApi.includes('background=False'), 'all wms dispatch endpoints run in background');
assert.equal((wmsApi.match(/background=True,/g) || []).length, 4, 'batch/shipment/retry/reconcile background=True');
assert.ok(wmsApi.includes('async def wms_dispatch_batch'), 'batch endpoint kept');
assert.ok(dispatchBatch.includes('"status": "QUEUED", "started": True'), 'immediate QUEUED/started response');
assert.ok(dispatchBatch.includes('_spawn_job'), 'background task spawn helper');
assert.ok(dispatchBatch.includes('asyncio.create_task(self.run_job(job_id)'), 'background run_job task');
assert.ok(mainPy.includes('VERSION = "0.8.1"'), 'server version 0.8.1');

assert.ok(caddy.includes('read_timeout 300s'), 'Caddy read_timeout 300s');
assert.ok(caddy.includes('write_timeout 300s'), 'Caddy write_timeout 300s');
assert.ok(!caddy.includes('read_timeout 60s') && !caddy.includes('write_timeout 60s'), 'old 60s timeouts removed');

console.log('dispatch-async-test OK');
