/* v2.9.8: 카페24 일괄 전송 비동기 잡 진행률 계산 (순수 함수 — app.js 와 Node 테스트 공용)
   GET /wms/dispatch/jobs/{job_id} 응답 {ok, job, items, dry_run} 을 읽어
   '전송 중… 12 / 56장 (성공 12 · 실패 0)' 문구와 showDispatchResult 용 결과 객체를 만든다. */

/* 잡 상태가 끝났는지(DONE / PARTIAL / FAILED) */
export const DISPATCH_FINAL_STATUSES = ['DONE', 'PARTIAL', 'FAILED'];

/* job + items → 진행률 통계
   · 항목 상태: PENDING · SENDING · SENT · ALREADY_SENT · FAILED · REFUSED · SKIPPED(DRY_RUN)
   · 성공 = SENT + ALREADY_SENT, 실패 = FAILED + REFUSED, 처리완료 = 전체 - (PENDING + SENDING) */
export function dispatchDetailStats(detail) {
  const job = (detail && detail.job) || {};
  const items = (detail && detail.items) || [];
  const n = (st) => items.filter((it) => String(it.status || '') === st).length;
  const sent = n('SENT'), already = n('ALREADY_SENT'), refused = n('REFUSED'), failed = n('FAILED'), skipped = n('SKIPPED');
  const pending = items.filter((it) => ['PENDING', 'SENDING'].includes(String(it.status || 'PENDING'))).length;
  const done = items.length - pending;
  const total = Math.max(items.length, Number(job.order_count) || 0);
  const status = String(job.status || '');
  return {
    job, items, total, done, pending, sent, already, refused, failed, skipped,
    ok: sent + already, bad: refused + failed, status,
    finished: DISPATCH_FINAL_STATUSES.includes(status)
  };
}

/* 진행률 문구 — '전송 중… 12 / 56장 (성공 12 · 실패 0)' */
export function dispatchProgressText(stats) {
  return '전송 중… ' + stats.done + ' / ' + stats.total + '장 (성공 ' + stats.ok + ' · 실패 ' + stats.bad + ')';
}

/* 잡 상세 응답 → showDispatchResult 가 읽는 결과 객체 */
export function dispatchResultFromDetail(detail) {
  const s = dispatchDetailStats(detail);
  return {
    ok: true, job_id: s.job.job_id, processed: s.done, sent: s.sent, already: s.already,
    refused: s.refused, failed: s.failed, skipped: s.skipped, dry_run: !!(detail && detail.dry_run),
    final: { status: s.job.status, success_count: s.job.success_count, fail_count: s.job.fail_count }
  };
}

/* fetch 가 네트워크 단절·CORS 누락(504 등)으로 실패하면 TypeError('Failed to fetch')가 온다(status 없음). */
export function isNetworkError(err) {
  return !!err && !err.status && (err.name === 'TypeError' || /failed to fetch|networkerror|load failed|network|fetch/i.test(String(err.message || '')));
}
