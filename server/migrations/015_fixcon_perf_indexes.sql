-- =====================================================================
-- 015_fixcon_perf_indexes.sql — 픽스콘 WMS 성능 최적화 (멱등 · 여러 번 실행 OK)
--   목적(2026-12-24): ① 입출고 내역(fc_serial_events) 날짜 조회가 인덱스 부재로
--     전체 스캔(163k행 · 407ms/5.1s) → <15ms. ② authenticated 직원 조회의 RLS 정책이
--     행마다 wms_is_active_user() 를 다시 부르던 것(재고 화면 368ms/페이지 · 라벨 51ms 등)을
--     스칼라 서브쿼리(InitPlan) 로 한 번만 평가하게 바꿔 25ms 이하로 줄인다.
--
--   바꾸는 것
--     ① CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_fc_serial_events_created_at
--          ON public.fc_serial_events (created_at DESC);
--        · CONCURRENTLY 는 트랜잭션 블록 밖(psql -f 자동커밋)에서만 실행된다. 이 파일에는
--          BEGIN/COMMIT 이 없다 — psql 로 파일째 실행할 것.
--        · CONCURRENTLY 는 중간에 실패하면 INVALID 인덱스가 남을 수 있다. 아래 5번에서
--          INVALID 인덱스를 찾아 DROP INDEX CONCURRENTLY 하지 않고, 존재를 검사해 알려준다.
--          (이미 이 마이그레이션 실행 뒤라면 재실행해도 이미 만든 인덱스는 그대로다)
--     ② RLS SELECT 정책의 wms_is_active_user() 호출을 (SELECT public.wms_is_active_user())
--        로 감싼다. PostgreSQL 이 상관없는 스칼라 서브쿼리를 InitPlan 으로 한 번만 평가한다.
--        · 결과(허용/거부)는 완전히 같다 — 권한 없으면 false(차단), 있으면 true(통과).
--        · 함수가 STABLE 이라 '문장 안에서 같은 값'이라는 성질도 그대로다.
--        · fc_orders 의 fc_read 는 (paid='T') 조건과 AND 를 유지한다(입금 전 행 숨김 그대로).
--        · user_permissions 의 wms_has_permission(...) 정책은 테이블이 2행이라 건드리지 않는다.
--
--   건드리지 않는 것(권한·데이터·동작)
--     · 테이블 데이터(주문·송장·재고·수량) 한 행도 바꾸지 않는다. 백필 없음.
--     · 함수 본문(RPC) · 트리거 · grant/revoke · 정책의 조건식(WHERE 일부) 를 바꾸지 않는다.
--     · 운영 데이터 백업: /opt/fixcon-backup/fixcon-before-015-20261224.sql.gz (2.9MB)
--
--   인덱스 점검 결과(추가 안 한 것 포함) — 자세한 근거는 audit/2026-12-24-full-audit.md
--     · fc_serials: sku → idx_fc_serials_sku_status 가 이미 커버. status → idx_fc_serials_status.
--       reserved_shipment_id → idx_fc_serials_box(부분). print_batch_id 는 운영 쿼리가 없음(추가 안 함).
--     · fc_label_batch_serials: (batch_id, serial_no) PK 가 batch_id 조회를 커버하고,
--       cell_no 정렬(1,960행)은 RLS InitPlan 개선 뒤 1.5ms 라 (batch_id, cell_no) 추가 안 함.
--       serial_no 단독 필터 쿼리 없음.
--     · fc_stock_outbox: created_at 조회 없음(작업 큐는 (status,next_attempt_at) 부분 인덱스 사용).
--     · sync_logs: idx_sync_logs_created(created_at DESC)가 이미 있음.
--     · fc_orders/fc_shipments.reopened_at: SQL WHERE 로 거르는 곳이 없음(프론트가 select('*') 로 받아 JS 정렬).
--       두 테이블은 223행/140행이라 부분 인덱스 이득 없음.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. fc_serial_events 날짜 인덱스 (입출고 내역 화면 · 오늘 요약)
-- ---------------------------------------------------------------------
create index concurrently if not exists idx_fc_serial_events_created_at
  on public.fc_serial_events (created_at desc);

comment on index public.idx_fc_serial_events_created_at is
  '015: 입출고 내역 created_at 범위 + created_at DESC 정렬 (이 인덱스 이전엔 163k행 전체 스캔·정렬)';

-- ---------------------------------------------------------------------
-- 2. RLS fc_read 정책 — wms_is_active_user() 를 스칼라 서브쿼리(InitPlan) 로
--    (조건식 동일 · 결과 동일 · 행마다 함수 부르던 비용 제거)
-- ---------------------------------------------------------------------
alter policy fc_read on public.fc_categories           using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_dispatch_job_items   using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_dispatch_jobs        using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_init_audits          using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_initial_load_runs    using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_item_aliases         using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_item_stock           using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_items                using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_label_batch_serials  using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_label_batches        using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_order_cycles         using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_order_items          using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_pick_serials         using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_receipts             using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_return_queue         using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_serial_events        using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_serials              using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_shipment_orders      using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_shipment_serials     using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_shipments            using ((select public.wms_is_active_user()));
alter policy fc_read on public.fc_stock_outbox         using ((select public.wms_is_active_user()));
alter policy sync_logs_read on public.sync_logs        using ((select public.wms_is_active_user()));
-- 입금 전(paid<>'T') 숨김 조건은 그대로 유지
alter policy fc_read on public.fc_orders
  using (((select public.wms_is_active_user()) and (upper(coalesce(paid, ''::text)) = 'T'::text)));
-- 변경 요청 게시판(011) — SELECT · INSERT 정책도 같은 패턴
alter policy fc_change_requests_read on public.fc_change_requests
  using ((select public.wms_is_active_user()));
alter policy fc_change_requests_insert on public.fc_change_requests
  with check (
    (select public.wms_is_active_user())
    and (created_by = auth.uid())
    and (status = 'PENDING'::text)
    and (notified_at is null)
    and (assistant_note = ''::text)
    and (resolved_version = ''::text)
    and (resolved_at is null)
  );

-- ---------------------------------------------------------------------
-- 3. 통계 갱신 (무중단 · ShareUpdateExclusive)
-- ---------------------------------------------------------------------
analyze public.fc_serial_events;
analyze public.fc_serials;
analyze public.fc_label_batch_serials;
analyze public.fc_orders;
analyze public.fc_order_items;
analyze public.fc_shipments;
analyze public.fc_shipment_orders;
analyze public.fc_item_stock;
analyze public.fc_items;
analyze public.fc_stock_outbox;
analyze public.sync_logs;

-- ---------------------------------------------------------------------
-- 4. 확인 — 이번 015 결과를 notices 로 남긴다
-- ---------------------------------------------------------------------
do $verify$
declare
  v_idx_ok boolean;
  v_invalid text;
  v_wrapped_qual int;
  v_wrapped_check int;
begin
  select exists (
    select 1 from pg_index i
      join pg_class c on c.oid = i.indexrelid
     where c.relname = 'idx_fc_serial_events_created_at' and i.indisvalid and i.indisready
  ) into v_idx_ok;

  select string_agg(c.relname, ',') into v_invalid
    from pg_index i join pg_class c on c.oid = i.indexrelid
   where not i.indisvalid;

  select count(*) filter (where qual like '%SELECT wms_is_active_user()%' or qual like '%SELECT public.wms_is_active_user()%'),
         count(*) filter (where with_check like '%SELECT wms_is_active_user()%' or with_check like '%SELECT public.wms_is_active_user()%')
    into v_wrapped_qual, v_wrapped_check
    from pg_policies where schemaname = 'public';

  raise notice '015 verify: idx_fc_serial_events_created_at valid=% (invalid indexes: %)',
    v_idx_ok, coalesce(v_invalid, 'none');
  raise notice '015 verify: rls policies with InitPlan wms_is_active_user() qual=% check=%',
    v_wrapped_qual, v_wrapped_check;
end;
$verify$;
