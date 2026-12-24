-- =====================================================================
-- 016_fixcon_hardening_and_wal_fix.sql — 픽스콘 WMS 안정화 + WAL 병목 해소 (멱등 · 여러 번 실행 OK)
--   근거: work/fixcon-wms/audit/2026-12-24-full-audit.md (2026-12-24 감사)
--   백업: /opt/fixcon-backup/fixcon-before-016-20261224.sql.gz (적용 직전 pg_dump)
--
--   바꾸는 것
--     ① H1  비동기 일괄전송 ↔ 013 자동 복귀 TOCTOU 차단
--          · fc_dispatch_job_create : 대상 묶음 행을 shipment_id 오름차순 FOR UPDATE 로 먼저 잠그고
--                                     잠근 뒤 최신 상태(PACKED 등) + 발송확정·진행 중 전송잡·이미 발송된 송장
--                                     (fc_shipment_mutable 과 같은 차단 조건을 인라인으로) 재검사
--          · fc_auto_pair_order     : 후보 묶음을 shipment_id 오름차순 FOR UPDATE → 주문 순서로 잠그고,
--                                     Step 1c 자동 복귀는 FOR UPDATE 로 잠근 뒤 fc_shipment_mutable 재검사
--     ② M1  락 순서 역전 통일 — shipments → orders (복수 행은 PK ASC)
--          · fc_confirm_dispatch_result (묶음 행을 먼저 FOR UPDATE)
--          · fc_order_ready_no_tracking (연결된 묶음 먼저 잠그고 주문 잠금)
--          · fc_pair_orders             (주문들에 연결된 묶음 먼저 잠그고 주문 잠금)
--          · fc_auto_pair_order         (위 ① — 후보 묶음 먼저, 주문 나중)
--          기존 동작 · 반환 JSON 은 100% 그대로 (잠금 순서와 재검사만 추가).
--     ③ M2  20초 폴러 무조건 UPDATE 제거
--          · fc_apply_order_state  : cafe24_status/checked_at UPDATE 에 IS DISTINCT FROM + 240초 가드
--          · fc_refresh_item_status: item_status 가 실제로 바뀔 때만 UPDATE
--          · supabase_realtime publication 에서 fc_orders 외 7개 테이블 제거
--            (프론트 app.js 는 fc_orders 하나만 구독 — app.js:881 postgres_changes)
--     ④ M5  권한 위생
--          · authenticated 테이블 권한에서 TRUNCATE, REFERENCES, TRIGGER, MAINTAIN 회수 (SELECT·DML 유지)
--          · anon(+PUBLIC) EXECUTE 4개 회수 — wms_is_active_user · wms_has_permission ·
--            fc_change_requests_touch · rls_auto_enable (authenticated · service_role 권한은 유지)
--     ⑤ M3  고착 RESERVED 시리얼 2개 정리(재혁 님 명시 승인) — FC000022709(FCV-000453) · FC000044464(FCV-002766)
--          · 주문 20261223-0000152 는 SHIPPED · pick_serials 0 · reserved_shipment_id NULL 임을 확인한 경우에만
--          · fc_serial_events 에 사유('audit-016: stale RESERVED from 20261223-0000152 test') 로그를 남기고
--            status='IN_STOCK', reserved_shipment_id=NULL, reserved_order_item_id=NULL, reserved_at=NULL 로 원복
--          · 재고 수량(fc_item_stock)은 건드리지 않는다 — boxed_qty 는 이미 0(대조 boxed_diff 2 → 0 확인)
--
--   건드리지 않는 것
--     · 운영 주문/송장/재고 수량/가격 — M3 시리얼 상태 2행 외에는 한 행도 바꾸지 않는다.
--     · H2 (일일 재고 대조 103 SKU 불일치 규칙) — 사용자 미결정이라 그대로.
--     · 함수 시그니처 · 반환 JSON · authenticated 의 SELECT/INSERT/UPDATE/DELETE 권한 — 그대로.
--
--   재실행: 모든 구간이 멱등(CREATE OR REPLACE · 조건 검사 · DO 블록). psql -f 로 파일째 실행.
-- =====================================================================


-- ---------------------------------------------------------------------
-- ① H1 + ② M1 — fc_dispatch_job_create (묶음 먼저 잠금 · 재판정 · fc_shipment_mutable)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_dispatch_job_create(p_shipment_ids bigint[] DEFAULT NULL::bigint[], p_scope text DEFAULT 'packed'::text, p_requested_by text DEFAULT ''::text, p_trigger_type text DEFAULT 'MANUAL'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_job_id bigint;
  v_ship_count int := 0;
  v_order_count int := 0;
  v_item_ids bigint[] := '{}'::bigint[];
  v_ship record;
  v_ord record;
  v_codes text[];
  v_item_id bigint;
  v_lock_ids bigint[];
begin
  -- 016(H1): 대상 묶음 행을 shipment_id 오름차순으로 먼저 잠근다.
  --   013 fc_auto_pair_order(자동 복귀)와 같은 시점에 겹쳐, 전송 잡을 만든 직후 그 묶음이
  --   OPEN 으로 되돌아가는 TOCTOU 를 막는다(둘 다 묶음 행을 먼저 FOR UPDATE 로 잡는다).
  select coalesce(array_agg(distinct x.shipment_id order by x.shipment_id), '{}'::bigint[])
    into v_lock_ids
    from (
      select s.shipment_id
        from public.fc_shipments s
        join public.fc_shipment_orders so on so.shipment_id = s.shipment_id and so.removed_at is null
       where s.status = 'PACKED'
         and s.dispatch_status in ('NONE', 'PENDING', 'FAILED')
         and coalesce(s.tracking_no, '') <> ''
         and (
           (p_shipment_ids is not null and array_length(p_shipment_ids, 1) > 0 and s.shipment_id = any(p_shipment_ids))
           or (
             (p_shipment_ids is null or array_length(p_shipment_ids, 1) is null or array_length(p_shipment_ids, 1) = 0)
             and (p_scope is null or p_scope = '' or p_scope = 'packed'
                  or (p_scope = 'packed_today' and s.wave_date = (now() at time zone 'Asia/Seoul')::date))
           )
         )
    ) x;
  if coalesce(array_length(v_lock_ids, 1), 0) > 0 then
    perform 1 from public.fc_shipments s
     where s.shipment_id = any(v_lock_ids)
     order by s.shipment_id
       for update;
  end if;

  -- 잠근 뒤 최신 상태로 다시 판정한다.
  --   · fc_shipment_mutable 과 같은 '이미 발송확정 · 진행 중 전송잡' 차단을 인라인으로 건다.
  --     (PACKED 정상 묶음은 dispatch_status='PENDING'(fc_pack_shipment) 이라서 fc_shipment_mutable 을
  --      통째로 쓰면 정상 PACKED 까지 막히므로, dispatch_status 는 위 화이트리스트를 그대로 쓴다.)
  select count(distinct s.shipment_id), count(*)
    into v_ship_count, v_order_count
    from public.fc_shipments s
    join public.fc_shipment_orders so on so.shipment_id = s.shipment_id and so.removed_at is null
   where s.status = 'PACKED'
     and s.dispatch_status in ('NONE', 'PENDING', 'FAILED')
     and coalesce(s.tracking_no, '') <> ''
     and not exists (
       select 1 from public.fc_dispatch_job_items j1
         join public.fc_dispatch_jobs j on j.job_id = j1.job_id
        where j1.shipment_id = s.shipment_id
          and ( j1.status in ('SENT', 'ALREADY_SENT')
             or (j1.status in ('PENDING', 'SENDING') and j.status in ('QUEUED', 'RUNNING')) )
     )
     and not exists (
       select 1 from public.fc_shipment_orders so2
         join public.fc_orders o2 on o2.order_id = so2.order_id
        where so2.shipment_id = s.shipment_id and so2.removed_at is null
          and ( o2.stage in ('SHIPPED', 'CLOSED')
             or upper(coalesce(o2.cafe24_status, '')) in ('N30', 'N40', 'N50') )
     )
     and not ( coalesce(s.tracking_no, '') <> ''
               and exists (select 1 from public.fc_dispatched_trackings t where t.tracking_no = s.tracking_no) )
     and (
       (p_shipment_ids is not null and array_length(p_shipment_ids, 1) > 0 and s.shipment_id = any(p_shipment_ids))
       or (
         (p_shipment_ids is null or array_length(p_shipment_ids, 1) is null or array_length(p_shipment_ids, 1) = 0)
         and (p_scope is null or p_scope = '' or p_scope = 'packed'
              or (p_scope = 'packed_today' and s.wave_date = (now() at time zone 'Asia/Seoul')::date))
       )
     );

  if v_order_count = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_targets', 'message', '발송처리할 출고 완료(PACKED) 박스가 없습니다');
  end if;

  insert into public.fc_dispatch_jobs (store_id, trigger_type, requested_by, status, shipment_count, order_count, note)
  values ('FIXCON_CAFE24', coalesce(p_trigger_type, 'MANUAL'), coalesce(p_requested_by, ''), 'QUEUED',
          v_ship_count, v_order_count, coalesce(p_scope, ''))
  returning job_id into v_job_id;

  for v_ord in
    select s.shipment_id, so.order_id, s.tracking_no
      from public.fc_shipments s
      join public.fc_shipment_orders so on so.shipment_id = s.shipment_id and so.removed_at is null
     where s.status = 'PACKED'
       and s.dispatch_status in ('NONE', 'PENDING', 'FAILED')
       and coalesce(s.tracking_no, '') <> ''
       and not exists (
         select 1 from public.fc_dispatch_job_items j1
           join public.fc_dispatch_jobs j on j.job_id = j1.job_id
          where j1.shipment_id = s.shipment_id
            and ( j1.status in ('SENT', 'ALREADY_SENT')
               or (j1.status in ('PENDING', 'SENDING') and j.status in ('QUEUED', 'RUNNING')) )
       )
       and not exists (
         select 1 from public.fc_shipment_orders so2
           join public.fc_orders o2 on o2.order_id = so2.order_id
          where so2.shipment_id = s.shipment_id and so2.removed_at is null
            and ( o2.stage in ('SHIPPED', 'CLOSED')
               or upper(coalesce(o2.cafe24_status, '')) in ('N30', 'N40', 'N50') )
       )
       and not ( coalesce(s.tracking_no, '') <> ''
                 and exists (select 1 from public.fc_dispatched_trackings t where t.tracking_no = s.tracking_no) )
       and (
         (p_shipment_ids is not null and array_length(p_shipment_ids, 1) > 0 and s.shipment_id = any(p_shipment_ids))
         or (
           (p_shipment_ids is null or array_length(p_shipment_ids, 1) is null or array_length(p_shipment_ids, 1) = 0)
           and (p_scope is null or p_scope = '' or p_scope = 'packed'
                or (p_scope = 'packed_today' and s.wave_date = (now() at time zone 'Asia/Seoul')::date))
         )
       )
     order by s.shipment_id, so.order_id
  loop
    select coalesce(array_agg(oi.order_item_id), '{}'::text[]) into v_codes
      from public.fc_order_items oi
     where oi.order_id = v_ord.order_id
       and oi.item_status not in ('CANCELED')
       and greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) > oi.shipped_qty;
    insert into public.fc_dispatch_job_items (job_id, shipment_id, order_id, tracking_no, order_item_codes, status)
    values (v_job_id, v_ord.shipment_id, v_ord.order_id, v_ord.tracking_no, v_codes, 'PENDING')
    returning id into v_item_id;
    v_item_ids := array_append(v_item_ids, v_item_id);
  end loop;

  return jsonb_build_object('ok', true, 'job_id', v_job_id, 'shipment_count', v_ship_count,
                            'order_count', v_order_count, 'item_ids', to_jsonb(v_item_ids));
end;
$function$;

-- ---------------------------------------------------------------------
-- ① H1 + ② M1 — fc_auto_pair_order (후보 묶음 먼저 잠금 → 주문 잠금 → 1c 재검사)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_auto_pair_order(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_key text;
  v_ship_id bigint;
  v_peer record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_added int := 0;
  v_created boolean := false;
  v_had_verified boolean := false;
  v_peer_cnt int := 0;
  v_prev_status text;
  v_reopened boolean := false;
  v_cand_ids bigint[] := '{}'::bigint[];
begin
  -- 016(H1/M1): 락 순서를 shipments → orders 로 통일한다(폴러 fc_apply_order_state 와 같은 순서).
  --   [0] 잠금 없는 사전 읽기로 자격을 보고 후보 묶음을 찾아 먼저 잠근 뒤, 주문 행을 잠그고 모든 판정을 다시 한다.
  select * into v_order from public.fc_orders where order_id = v_oid;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- 배송방법(carrier_kind)은 보지 않는다. 취소 확인 대기 중인 주문은 묶지 않는다.
  if coalesce(v_order.canceled, false) or v_order.stage <> 'PICKED' or upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.auto_pair_opt_out, false)
     or (v_order.cancel_kind is not null and v_order.cancel_ack_at is null) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');
  end if;
  if exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_oid and so.removed_at is null and s.status <> 'VOIDED'
  ) then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED');
  end if;

  v_key := public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address);
  if v_key is null then
    return jsonb_build_object('ok', true, 'action', 'NO_KEY');
  end if;

  perform pg_advisory_xact_lock(hashtext('fc_auto_pair:' || v_key)::bigint);

  -- 016(H1): 후보 묶음(① OPEN AUTO ② OPEN MANUAL 단건 ③ PACKED/READY_NO_TRACKING 자동 복귀 대상)을
  --   shipment_id 오름차순으로 먼저 잠근다. fc_dispatch_job_create 도 같은 순서로 묶음 행을 먼저 잠근다.
  select coalesce(array_agg(distinct c.shipment_id order by c.shipment_id), '{}'::bigint[])
    into v_cand_ids
    from (
  select s.shipment_id
    from public.fc_shipments s
   where s.status = 'OPEN' and s.pair_mode = 'AUTO' and s.auto_pair_key = v_key
     and s.dispatch_status = 'NONE'
     and exists (
       select 1
         from public.fc_shipment_orders so
         join public.fc_orders o on o.order_id = so.order_id
        where so.shipment_id = s.shipment_id and so.removed_at is null
          and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T' and not coalesce(o.canceled, false)
          and not coalesce(o.auto_pair_opt_out, false)
     )
      union
    select s.shipment_id
      from public.fc_shipments s
     where s.status = 'OPEN' and s.dispatch_status = 'NONE' and s.pair_mode = 'MANUAL'
       and s.auto_pair_key is null
       and (select count(*)
              from public.fc_shipment_orders so
             where so.shipment_id = s.shipment_id and so.removed_at is null) = 1
       and exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
            and not coalesce(o.canceled, false)
            and not coalesce(o.auto_pair_opt_out, false)
            and not (o.cancel_kind is not null and o.cancel_ack_at is null)
            and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       )
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
      union
    select s.shipment_id
      from public.fc_shipments s
     where s.status in ('PACKED', 'READY_NO_TRACKING')
       and coalesce(s.dispatch_status, 'NONE') = 'NONE'
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
       and exists (
         select 1
           from public.fc_shipment_orders so
          where so.shipment_id = s.shipment_id and so.removed_at is null
       )
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and ( coalesce(o.auto_pair_opt_out, false)
               or upper(coalesce(o.paid, '')) <> 'T'
               or coalesce(o.canceled, false)
               or o.stage not in ('PACKED', 'READY_NO_TRACKING')
               or (o.cancel_kind is not null and o.cancel_ack_at is null) )
       )
       and ( s.auto_pair_key = v_key
          or exists (
            select 1
              from public.fc_shipment_orders so
              join public.fc_orders o on o.order_id = so.order_id
             where so.shipment_id = s.shipment_id and so.removed_at is null
               and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
          ) )
    ) c;
  if coalesce(array_length(v_cand_ids, 1), 0) > 0 then
    perform 1 from public.fc_shipments s
     where s.shipment_id = any(v_cand_ids)
     order by s.shipment_id
       for update;
  end if;

  -- 주문 행 잠금(shipments 다음 orders) + 잠근 뒤 자격 재검사
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if coalesce(v_order.canceled, false) or v_order.stage <> 'PICKED' or upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.auto_pair_opt_out, false)
     or (v_order.cancel_kind is not null and v_order.cancel_ack_at is null) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');
  end if;
  if exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_oid and so.removed_at is null and s.status <> 'VOIDED'
  ) then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED');
  end if;
  if v_key is distinct from public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');  -- 잠금 사이에 수령인 정보가 바뀜 — 다음 스캔에서 다시
  end if;

  -- 1) 같은 키의 편입 가능한 자동 묶음(OPEN, 발송처리 전) — 잠근 뒤 최신 상태로 다시 고른다
  select s.shipment_id into v_ship_id
    from public.fc_shipments s
   where s.status = 'OPEN' and s.pair_mode = 'AUTO' and s.auto_pair_key = v_key
     and s.dispatch_status = 'NONE'
     and exists (
       select 1
         from public.fc_shipment_orders so
         join public.fc_orders o on o.order_id = so.order_id
        where so.shipment_id = s.shipment_id and so.removed_at is null
          and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T' and not coalesce(o.canceled, false)
          and not coalesce(o.auto_pair_opt_out, false)
     )
   order by s.shipment_id
   limit 1;

  -- 1b) 012: 송장을 먼저 넣어 MANUAL 로 굳은 '단건(활성 주문 정확히 1건)' OPEN 묶음도 승격 편입한다.
  if v_ship_id is null then
    select s.shipment_id into v_ship_id
      from public.fc_shipments s
     where s.status = 'OPEN' and s.dispatch_status = 'NONE' and s.pair_mode = 'MANUAL'
       and s.auto_pair_key is null
       and (select count(*)
              from public.fc_shipment_orders so
             where so.shipment_id = s.shipment_id and so.removed_at is null) = 1
       and exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
            and not coalesce(o.canceled, false)
            and not coalesce(o.auto_pair_opt_out, false)
            and not (o.cancel_kind is not null and o.cancel_ack_at is null)
            and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       )
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
     order by s.shipment_id
     limit 1;
  end if;

  -- 1c) 013: 이미 발송 대기(PACKED · READY_NO_TRACKING, 카페24 전송 전)까지 넘어간 묶음과
  --     같은 수령인 이름의 추가 주문이 상품 포장으로 들어오면 자동으로 상품 포장(OPEN)으로 되돌린다.
  if v_ship_id is null then
    select s.shipment_id, s.status into v_ship_id, v_prev_status
      from public.fc_shipments s
     where s.status in ('PACKED', 'READY_NO_TRACKING')
       and coalesce(s.dispatch_status, 'NONE') = 'NONE'
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
       and exists (
         select 1
           from public.fc_shipment_orders so
          where so.shipment_id = s.shipment_id and so.removed_at is null
       )
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and ( coalesce(o.auto_pair_opt_out, false)
               or upper(coalesce(o.paid, '')) <> 'T'
               or coalesce(o.canceled, false)
               or o.stage not in ('PACKED', 'READY_NO_TRACKING')
               or (o.cancel_kind is not null and o.cancel_ack_at is null) )
       )
       and ( s.auto_pair_key = v_key
          or exists (
            select 1
              from public.fc_shipment_orders so
              join public.fc_orders o on o.order_id = so.order_id
             where so.shipment_id = s.shipment_id and so.removed_at is null
               and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
          ) )
     order by s.shipment_id
     limit 1;
  end if;

  -- 잠가 둔 후보 밖의 묶음이 새로 후보가 됐다면 이번 호출은 건너뛴다(다음 스캔에서 올바른 순서로 잠근다).
  if v_ship_id is not null and not coalesce(v_ship_id = any(v_cand_ids), false) then
    return jsonb_build_object('ok', true, 'action', 'SKIP', 'reason', 'candidate_changed');
  end if;

  -- 016(H1): 1c 대상은 FOR UPDATE 로 잠근 뒤 fc_shipment_mutable 을 다시 검사한다.
  --   방금 전송 잡이 만들어졌으면(다른 트랜잭션이 먼저 잠그고 커밋) 복귀/병합하지 않고 건너뛴다.
  if v_ship_id is not null and v_prev_status is not null
     and coalesce((public.fc_shipment_mutable(v_ship_id)->>'mutable')::boolean, false) is not true then
    return jsonb_build_object('ok', true, 'action', 'SKIP', 'reason', 'not_mutable');
  end if;

  if v_ship_id is not null and v_prev_status is not null then
    v_reopened := true;
    -- (1) 기존 활성 주문 전원을 상품 포장(PICKED)으로 복귀 + 2차 검수 초기화 + status OPEN · packed_at null.
    --     picked_at 은 덮어쓰지 않고 보존한다. tracking_no · carrier_code · carrier_name 도 그대로 둔다.
    --     (handoff_method/handoff_note/handoff_at/handoff_by 는 READY_NO_TRACKING 에서도 항상 null 이라
    --      수동 fc_reopen_packed_shipment 와 같이 건드리지 않는다.)
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set reopened_at = now(),
           reopened_reason = 'AUTO_MERGE',
           pair_mode = 'AUTO',
           auto_pair_key = v_key,
           dispatch_status = 'NONE',
           note = trim(coalesce(note, '') || ' | 발송 대기에서 자동 복귀 (추가 주문 합쳐짐 · 재포장/재검수 필요)'),
           updated_at = now()
     where shipment_id = v_ship_id;
  end if;

  if v_ship_id is null then
    select count(*) into v_peer_cnt
      from public.fc_orders o
     where o.order_id <> v_oid
       and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
       and not (o.cancel_kind is not null and o.cancel_ack_at is null)
       and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_shipments s on s.shipment_id = so.shipment_id
          where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
       );
    if v_peer_cnt = 0 then
      return jsonb_build_object('ok', true, 'action', 'SINGLE', 'auto_pair_key', v_key);
    end if;
    insert into public.fc_shipments (
      store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
      recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
      created_by, source, pair_mode, auto_pair_key
    ) values (
      'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_oid, null,
      coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
      coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
      coalesce(nullif(v_order.receiver_name, ''), v_oid), v_today,
      'system:auto-pair', 'V2', 'AUTO', v_key
    ) returning shipment_id into v_ship_id;
    v_created := true;
  end if;

  v_had_verified := exists (
    select 1 from public.fc_shipment_orders so
     where so.shipment_id = v_ship_id and so.removed_at is null and so.verified_at is not null
  );

  -- 2) 이 주문 + 같은 키로 아직 묶이지 않은 발송 대기 주문을 편입
  for v_peer in
    select o.order_id
      from public.fc_orders o
     where (o.order_id = v_oid
            or (o.order_id <> v_oid
                and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
                and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
                and not (o.cancel_kind is not null and o.cancel_ack_at is null)
                and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
                and not exists (
                  select 1
                    from public.fc_shipment_orders so
                    join public.fc_shipments s on s.shipment_id = so.shipment_id
                   where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
                )))
     order by (o.order_id = v_oid) desc, o.ordered_at asc, o.order_id asc
  loop
    insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
    values (v_ship_id, v_peer.order_id, 'PAIRED', 'system:auto-pair');
    v_added := v_added + 1;
  end loop;

  if v_added = 0 then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED', 'shipment_id', v_ship_id);
  end if;

  if v_had_verified and not v_reopened then
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set note = trim(coalesce(note, '') || ' | 수령인 자동 편입으로 2차 검수 초기화')
     where shipment_id = v_ship_id;
  end if;

  update public.fc_shipments set pair_mode = 'AUTO', auto_pair_key = v_key where shipment_id = v_ship_id;
  perform public.fc_recompute_shipment(v_ship_id);

  if v_reopened then
    return jsonb_build_object('ok', true,
      'action', 'REOPENED_MERGED', 'reopened', true, 'prev_status', v_prev_status,
      'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', true,
      'auto_pair_key', v_key,
      'tracking_no', (select s2.tracking_no from public.fc_shipments s2 where s2.shipment_id = v_ship_id));
  end if;

  return jsonb_build_object('ok', true,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', v_had_verified,
    'auto_pair_key', v_key);
end;
$function$;

-- ---------------------------------------------------------------------
-- ② M1 — fc_confirm_dispatch_result (묶음 행을 먼저 잠근다: shipments → orders)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_confirm_dispatch_result(p_job_item_id bigint, p_ok boolean, p_refusal_code text DEFAULT NULL::text, p_http_status integer DEFAULT NULL::integer, p_message text DEFAULT ''::text, p_response jsonb DEFAULT '{}'::jsonb, p_already_sent boolean DEFAULT false, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_item record;
  v_unshipped_orders int;
  v_item_status text;
  v_retry_at timestamptz;
  v_ship record;
begin
  select * into v_item from public.fc_dispatch_job_items where id = p_job_item_id for update;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_item.status in ('SENT', 'ALREADY_SENT') then
    return jsonb_build_object('ok', true, 'already', true, 'status', v_item.status);
  end if;

  if coalesce(p_dry_run, false) then
    update public.fc_dispatch_job_items
       set status = 'SKIPPED', http_status = null, message = coalesce(p_message, 'DRY_RUN'),
           response = coalesce(p_response, '{}'::jsonb), attempt_count = attempt_count + 1,
           last_attempt_at = now(), next_retry_at = null, updated_at = now()
     where id = p_job_item_id;
    return jsonb_build_object('ok', true, 'status', 'SKIPPED', 'dry_run', true);
  end if;

  -- 016(M1): 락 순서를 shipments → orders 로 통일한다(20초 폴러 fc_apply_order_state 와 같은 순서).
  --   fc_finalize_shipped_order 가 주문·품목·시리얼을 갱신하기 전에 이 항목이 속한 묶음 행을 먼저 잠근다.
  perform 1 from public.fc_shipments where shipment_id = v_item.shipment_id for update;

  if coalesce(p_ok, false) then
    update public.fc_dispatch_job_items
       set status = case when coalesce(p_already_sent, false) then 'ALREADY_SENT' else 'SENT' end,
           http_status = p_http_status, message = coalesce(p_message, ''),
           response = coalesce(p_response, '{}'::jsonb), attempt_count = attempt_count + 1,
           last_attempt_at = now(), next_retry_at = null, updated_at = now()
     where id = p_job_item_id;

    perform public.fc_finalize_shipped_order(
      v_item.order_id, coalesce(v_item.tracking_no, ''),
      coalesce(nullif(v_item.response->>'actor', ''), 'server:dispatch'), 'N30'
    );
    update public.fc_orders
       set stage = case when stage = 'CLOSED' then 'CLOSED' else 'SHIPPED' end,
           closed_at = coalesce(closed_at, now()),
           close_reason = coalesce(close_reason, 'DISPATCHED'),
           stage_updated_at = now()
     where order_id = v_item.order_id;

    select count(*) into v_unshipped_orders
      from public.fc_shipment_orders so
      join public.fc_order_items oi on oi.order_id = so.order_id
     where so.shipment_id = v_item.shipment_id
       and so.removed_at is null
       and oi.item_status not in ('SHIPPED', 'CANCELED');

    if v_unshipped_orders = 0 then
      update public.fc_shipments
         set status = 'DISPATCHED', dispatch_status = 'SENT', dispatched_at = now(), updated_at = now()
       where shipment_id = v_item.shipment_id;
    else
      update public.fc_shipments
         set status = 'PARTIAL_DISPATCHED', dispatch_status = 'PARTIAL',
             dispatched_at = coalesce(dispatched_at, now()), updated_at = now()
       where shipment_id = v_item.shipment_id;
    end if;

    return jsonb_build_object('ok', true, 'status', (select status from public.fc_dispatch_job_items where id = p_job_item_id));
  end if;

  v_item_status := case
    when coalesce(p_refusal_code, '') <> '' then 'REFUSED'
    when coalesce(p_http_status, 0) > 0 and p_http_status < 500 then 'REFUSED'
    else 'FAILED'
  end;
  v_retry_at := case
    when v_item_status = 'FAILED'
      then now() + make_interval(secs => least(300, power(2, greatest(1, v_item.attempt_count + 1))::int * 2))
    else null
  end;
  update public.fc_dispatch_job_items
     set status = v_item_status, refusal_code = nullif(p_refusal_code, ''),
         http_status = p_http_status, message = coalesce(p_message, ''),
         response = coalesce(p_response, '{}'::jsonb), attempt_count = attempt_count + 1,
         last_attempt_at = now(), next_retry_at = v_retry_at, updated_at = now()
   where id = p_job_item_id;

  update public.fc_shipments
     set dispatch_status = case when exists (
           select 1 from public.fc_dispatch_job_items i2
            where i2.shipment_id = v_item.shipment_id and i2.status in ('PENDING', 'SENDING')
         ) then dispatch_status else 'FAILED' end,
         dispatch_refusal_code = nullif(p_refusal_code, ''),
         updated_at = now()
   where shipment_id = v_item.shipment_id and status in ('PACKED', 'DISPATCH_PENDING');

  return jsonb_build_object('ok', true, 'status', v_item_status, 'refusal_code', p_refusal_code);
end;
$function$;

-- ---------------------------------------------------------------------
-- ② M1 — fc_order_ready_no_tracking (연결된 묶음 먼저 잠그고 주문 잠금)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_order_ready_no_tracking(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_ship_id bigint;
  v_ship record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  -- 016(M1): 락 순서를 shipments → orders 로 통일한다(폴러 fc_apply_order_state 와 같은 순서).
  --   이 주문에 지금 연결된 묶음을 먼저 shipment_id 오름차순으로 잠그고, 그다음 주문 행을 잠근다.
  perform 1
     from public.fc_shipments s
    where s.shipment_id in (select so.shipment_id
                              from public.fc_shipment_orders so
                             where so.order_id = v_oid and so.removed_at is null)
    order by s.shipment_id
      for update;
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문서입니다: ' || v_oid);
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
  end if;

  -- 활성 묶음이 있으면 주문 하나만 떼지 않고 묶음 전체로 처리한다
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = v_oid and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id for update;
    if v_ship.shipment_id is not null and v_ship.status in ('OPEN', 'PACKED') then
      return public.fc_shipment_ready_no_tracking(v_ship_id);
    elsif v_ship.shipment_id is not null and v_ship.status = 'READY_NO_TRACKING' then
      return jsonb_build_object('ok', true, 'already', true, 'shipment_id', v_ship_id,
        'status', 'READY_NO_TRACKING', 'mode', 'GROUP',
        'count', (select count(*) from public.fc_shipment_orders so where so.shipment_id = v_ship_id and so.removed_at is null));
    elsif v_ship.shipment_id is not null and v_ship.status = 'VOIDED' then
      -- 죽은 링크(해제된 묶음 잔여물)는 정리하고 단건으로 진행
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
       where shipment_id = v_ship_id and order_id = v_oid and removed_at is null;
      v_ship_id := null;
    elsif v_ship.shipment_id is not null then
      return jsonb_build_object('ok', true, 'already', true, 'shipment_id', v_ship_id,
        'status', v_ship.status,
        'message', '이미 처리된 묶음입니다(묶음 #' || v_ship_id || ' · ' || v_ship.status || ')');
    end if;
  end if;

  -- 묶음 없는 단건 — 1차 피킹 완료(PICKED) 주문만
  if v_order.stage <> 'PICKED' then
    return jsonb_build_object('ok', false, 'error', 'bad_stage',
      'message', '1차 피킹 완료 후에만 무송장 포장 완료할 수 있습니다(현재 ' || coalesce(v_order.stage, '') || ')');
  end if;

  insert into public.fc_shipments (
    store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
    recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
    created_by, source
  ) values (
    'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_oid, null,
    coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
    coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
    coalesce(nullif(v_order.receiver_name, ''), v_oid), v_today, v_actor, 'V2'
  ) returning shipment_id into v_ship_id;
  insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
  values (v_ship_id, v_oid, 'PAIRED', v_actor);

  return public.fc_shipment_ready_no_tracking(v_ship_id);
end;
$function$;

-- ---------------------------------------------------------------------
-- ② M1 — fc_pair_orders (주문들에 연결된 묶음 먼저 잠그고 주문 잠금)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_pair_orders(p_order_ids text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_ids text[];
  v_id text;
  v_order record;
  v_link record;
  v_ship_ids bigint[];
  v_target bigint;
  v_created boolean := false;
  v_first record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_count int := 0;
  v_existing int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if p_order_ids is null or coalesce(array_length(p_order_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '짝짓기할 주문서를 고르세요');
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_order_ids) x where x is not null;
  if coalesce(array_length(v_ids, 1), 0) < 2 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '짝짓기는 주문서 2장 이상을 선택하세요');
  end if;

  -- 016(M1): 락 순서를 shipments → orders 로 통일한다(폴러 fc_apply_order_state 와 같은 순서).
  --   이 주문들에 지금 연결된 묶음을 shipment_id 오름차순으로 먼저 잠근다.
  select coalesce(array_agg(distinct so.shipment_id order by so.shipment_id), '{}'::bigint[])
    into v_ship_ids
    from public.fc_shipment_orders so
   where so.order_id = any(v_ids) and so.removed_at is null;
  if coalesce(array_length(v_ship_ids, 1), 0) > 0 then
    perform 1 from public.fc_shipments s
     where s.shipment_id = any(v_ship_ids)
     order by s.shipment_id
       for update;
  end if;

  v_ship_ids := '{}'::bigint[];
  foreach v_id in array v_ids loop
    select * into v_order from public.fc_orders where order_id = v_id for update;
    if v_order.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_id);
    end if;
    if v_order.canceled or upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'not_eligible', 'message', '입금완료 주문서만 짝짓기할 수 있습니다: ' || v_id);
    end if;
    if v_order.stage <> 'PICKED' then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '발송 대기(PICKED) 상태 주문서만 짝짓기할 수 있습니다: ' || v_id || ' (' || v_order.stage || ')');
    end if;
    select so.shipment_id, s.status as sh_status, s.tracking_no, s.dispatch_status
      into v_link
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_id and so.removed_at is null
     limit 1;
    if v_link.shipment_id is not null then
      if coalesce(v_link.tracking_no, '') <> ''
         or v_link.sh_status not in ('OPEN')
         or v_link.dispatch_status in ('SENT', 'PARTIAL') then
        return jsonb_build_object('ok', false, 'error', 'locked_group',
          'message', '송장이 입력됐거나 검수된 묶음은 먼저 [짝짓기 해제] 후 다시 짝짓기하세요 (' || v_id || ')');
      end if;
      if exists (select 1 from public.fc_shipment_orders so2 where so2.shipment_id = v_link.shipment_id and so2.removed_at is null and so2.verified_at is not null) then
        return jsonb_build_object('ok', false, 'error', 'locked_group',
          'message', '검수가 시작된 묶음은 먼저 [짝짓기 해제] 후 다시 짝짓기하세요 (' || v_id || ')');
      end if;
      if not (v_link.shipment_id = any(v_ship_ids)) then
        -- 위에서 못 본 새 연결이면 여기서 묶음 행을 잠근다(이미 잠겼으면 그대로).
        perform 1 from public.fc_shipments s where s.shipment_id = v_link.shipment_id for update;
        v_ship_ids := array_append(v_ship_ids, v_link.shipment_id);
      end if;
    end if;
  end loop;

  if coalesce(array_length(v_ship_ids, 1), 0) > 1 then
    return jsonb_build_object('ok', false, 'error', 'multi_group',
      'message', '서로 다른 묶음에 속한 주문서가 섞여 있습니다. 먼저 [짝짓기 해제] 후 다시 선택하세요');
  elsif array_length(v_ship_ids, 1) = 1 then
    v_target := v_ship_ids[1];
    update public.fc_shipments set updated_at = now() where shipment_id = v_target;
  else
    v_target := null;
  end if;

  if v_target is null then
    select * into v_first from public.fc_orders where order_id = v_ids[1];
    insert into public.fc_shipments (
      store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
      recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
      created_by, source
    ) values (
      'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_first.order_id, null,
      coalesce(v_first.receiver_name, ''), coalesce(v_first.receiver_phone, ''),
      coalesce(v_first.receiver_address, ''), coalesce(v_first.shipping_memo, ''),
      coalesce(nullif(v_first.receiver_name, ''), v_first.order_id), v_today, v_actor, 'V2'
    ) returning shipment_id into v_target;
    v_created := true;
  end if;

  foreach v_id in array v_ids loop
    select so.id into v_link from public.fc_shipment_orders so
     where so.order_id = v_id and so.removed_at is null limit 1;
    if v_link.id is null then
      insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
      values (v_target, v_id, 'PAIRED', v_actor);
      v_count := v_count + 1;
    else
      v_existing := v_existing + 1;
    end if;
  end loop;

  if not v_created and v_count = 0 then
    return jsonb_build_object('ok', true, 'shipment_id', v_target, 'action', 'ALREADY', 'order_ids', to_jsonb(v_ids), 'count', 0);
  end if;

  -- 새 멤버가 들어왔으면 검수 초기화 + 대표 정보 갱신
  if not v_created then
    perform public.fc_reset_shipment_verification(v_target);
  end if;
  select * into v_first from public.fc_orders where order_id = v_ids[1];
  update public.fc_shipments
     set primary_order_id = v_first.order_id,
         recipient_name = coalesce(v_first.receiver_name, ''),
         recipient_phone = coalesce(v_first.receiver_phone, ''),
         recipient_address = coalesce(v_first.receiver_address, ''),
         shipping_memo = coalesce(v_first.shipping_memo, ''),
         box_label = coalesce(nullif(v_first.receiver_name, ''), v_first.order_id),
         wave_date = v_today,
         updated_at = now()
   where shipment_id = v_target;

  return jsonb_build_object('ok', true, 'shipment_id', v_target,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'order_ids', to_jsonb(v_ids), 'count', v_count);
end;
$function$;

-- ---------------------------------------------------------------------
-- ③ M2 — fc_apply_order_state (cafe24_status/checked_at 조건부 UPDATE)
--   · cafe24_checked_at 은 fixcon-sync pollers.recheck_active(활성 주문 재조회)의 '오래된 순' 기준이라
--     240초보다 오래되면 지금처럼 now() 로 갱신한다(완전히 멈추면 재조회 대상이 고정된다).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_apply_order_state(p_order_id text, p_status text DEFAULT ''::text, p_canceled boolean DEFAULT false, p_shipped boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_status text := upper(trim(coalesce(p_status, '')));
  v_order record;
  v_item record;
  v_link record;
  v_ship record;
  v_ship_id bigint;
  v_ship_before bigint;
  v_track text := '';
  v_needed int;
  v_excess int;
  v_ser record;
  v_action text := 'NOOP';
  v_new_stage text;
  v_sig text;
  v_prev_stage text;
  v_unacked boolean := false;
  v_unpaid boolean := false;
  v_has_trace boolean := false;
begin
  -- 잠금 순서: 활성 묶음(fc_shipments) → 주문(fc_orders)
  select so.shipment_id into v_ship_before
    from public.fc_shipment_orders so
   where so.order_id = p_order_id and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_before is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_before for update;
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = p_order_id and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null and v_ship_id is distinct from v_ship_before then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id for update;
  end if;
  v_ship_before := v_ship_id;
  -- 레코드 변수는 항상 한 번은 대입되어 있어야 필드 참조가 안전하다(PL/pgSQL 은 AND/OR 단축평가를 보장하지 않음)
  if v_ship_before is null then
    select * into v_ship from public.fc_shipments where false;
  end if;

  -- 발송처리 진행 중인 묶음은 폴러가 건드리지 않는다(수동 작업 충돌 방지)
  if v_ship_before is not null and (
       v_ship.status = 'DISPATCH_PENDING'
       or exists (
         select 1 from public.fc_dispatch_job_items i
           join public.fc_dispatch_jobs j on j.job_id = i.job_id
          where i.shipment_id = v_ship_before and i.status in ('PENDING', 'SENDING')
            and j.status in ('QUEUED', 'RUNNING')
       )
     ) then
    return jsonb_build_object('ok', true, 'action', 'SKIP_IN_FLIGHT', 'shipment_id', v_ship_before);
  end if;

  v_prev_stage := v_order.stage;

  -- v2.9.6: 입금 전 주문 판정 · 흔적(피킹·시리얼·묶음·송장·인쇄·발송) 여부
  v_unpaid := (upper(coalesce(v_order.paid, '')) <> 'T');
  if v_unpaid then
    v_has_trace := (
         v_order.printed_at is not null or coalesce(v_order.print_count, 0) > 0
         or v_order.cancel_shipment_id is not null
         or exists (select 1 from public.fc_order_items i
                     where i.order_id = v_order.order_id
                       and (coalesce(i.picked_qty, 0) > 0 or coalesce(i.manual_picked_qty, 0) > 0
                            or coalesce(i.boxed_qty, 0) > 0 or coalesce(i.shipped_qty, 0) > 0
                            or coalesce(i.reserved_qty, 0) > 0))
         or exists (select 1 from public.fc_pick_serials ps where ps.order_id = v_order.order_id)
         or exists (select 1 from public.fc_shipment_orders so where so.order_id = v_order.order_id)
         or exists (select 1 from public.fc_serials s
                      join public.fc_order_items i2 on i2.order_item_id = s.reserved_order_item_id
                     where i2.order_id = v_order.order_id)
         or exists (select 1 from public.fc_serials s where s.sold_order_id = v_order.order_id)
         or exists (select 1 from public.fc_dispatched_trackings dt where dt.order_id = v_order.order_id)
       );
  end if;

  -- 016(M2): 실제 값이 바뀌었거나 마지막 확인 시각이 오래됐을 때만 UPDATE 한다.
  --   · 20초 폴러가 같은 주문을 반복 인제스트해도 값이 그대로면 UPDATE(와 WAL)를 만들지 않는다.
  --   · cafe24_checked_at 은 fixcon-sync recheck_active(활성 주문 5분 주기 재조회)가 '오래된 순'으로 고르는 기준이라
  --     완전히 멈추면 안 된다. 240초(=재조회 stale 기준 300초보다 짧게)보다 오래되면 지금처럼 now() 로 갱신한다.
  update public.fc_orders
     set cafe24_status = v_status, cafe24_checked_at = now()
   where order_id = p_order_id
     and ( cafe24_status is distinct from v_status
        or cafe24_checked_at is null
        or cafe24_checked_at < now() - interval '240 seconds' );

  -- 1) 전체 취소 / 반품완료
  if coalesce(p_canceled, false) or coalesce(v_order.canceled, false)
     or v_status like 'C%' or v_status in ('R40', 'E40') then
    perform public.fc_release_order(p_order_id, 'cafe24 canceled');
    -- 1차 피킹 취소분 표시
    for v_item in
      select * from public.fc_order_items where order_id = p_order_id and picked_qty > 0
    loop
      v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
      v_excess := greatest(0, v_item.picked_qty - v_needed);
      if v_excess > 0 then
        for v_ser in
          select id from public.fc_pick_serials
           where order_item_id = v_item.order_item_id and released_at is null and not unpick_requested
           order by scanned_at desc limit v_excess
        loop
          update public.fc_pick_serials set unpick_requested = true where id = v_ser.id;
        end loop;
      end if;
    end loop;
    -- 취소로 링크가 빠졌을 수 있으므로 취소 전 묶음을 기억해 재계산(잔여 0건이면 VOIDED·송장 해제)
    if v_ship_before is not null then
      perform public.fc_recompute_shipment(v_ship_before);
    end if;

    update public.fc_orders
       set canceled = true, stage = 'CANCELED', closed_at = coalesce(closed_at, now()),
           close_reason = coalesce(close_reason, 'CAFE24_CANCELED'),
           cancel_kind = 'FULL',
           cancel_sig = 'FULL',
           cancel_detected_at = case
                                  when v_order.cancel_kind = 'FULL' then coalesce(v_order.cancel_detected_at, now())
                                  else now()
                                end,
           cancel_from_stage = case
                                 when v_order.cancel_kind = 'FULL' then v_order.cancel_from_stage
                                 when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then v_prev_stage
                                 else null
                               end,
           cancel_shipment_id = case
                                  when v_order.cancel_kind = 'FULL' then coalesce(v_order.cancel_shipment_id, v_ship_before)
                                  else v_ship_before
                                end,
           cancel_ack_at = case
                             when v_order.cancel_kind = 'FULL' then v_order.cancel_ack_at
                             when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then null
                             else coalesce(v_order.cancel_ack_at, now())
                           end,
           cancel_ack_by = case
                             when v_order.cancel_kind = 'FULL' then v_order.cancel_ack_by
                             when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then null
                             else coalesce(v_order.cancel_ack_by, 'system:auto_ack')
                           end,
           stage_updated_at = now()
     where order_id = p_order_id;

    -- v2.9.6: 입금 전 주문이 아무 흔적 없이 취소되면 자동 확인 처리 — 취소 알림 배너·배지·경고음 없음.
    --        피킹·시리얼·묶음·송장·인쇄 흔적이 있으면 자동 확인하지 않고 보호한다(사람이 확인).
    if v_unpaid and not v_has_trace then
      update public.fc_orders
         set cancel_ack_at = coalesce(cancel_ack_at, now()),
             cancel_ack_by = coalesce(cancel_ack_by, 'system:unpaid_cancel'),
             stage_updated_at = now()
       where order_id = p_order_id;
    end if;

    select (cancel_ack_at is null) into v_unacked from public.fc_orders where order_id = p_order_id;
    return jsonb_build_object('ok', true, 'action', 'CANCELED', 'stage', 'CANCELED',
                              'cancel_kind', 'FULL', 'cancel_unacked', coalesce(v_unacked, false),
                              'cancel_shipment_id', v_ship_before);
  end if;

  -- v2.9.6: 입금 전 주문은 발송·마감·예약 등 어떤 상태 반영도 하지 않는다(취소만 위에서 정리)
  if v_unpaid then
    return jsonb_build_object('ok', true, 'action', 'UNPAID', 'stage', v_order.stage, 'status', v_status);
  end if;

  -- 2) 이미 발송됨(N30/N40/N50) → 자동 마감
  if coalesce(p_shipped, false) or v_status in ('N30', 'N40', 'N50') then
    if exists (
      select 1 from public.fc_dispatch_job_items i
        join public.fc_dispatch_jobs j on j.job_id = i.job_id
       where i.order_id = p_order_id and j.status in ('QUEUED', 'RUNNING')
         and i.status in ('PENDING', 'SENDING')
    ) then
      return jsonb_build_object('ok', true, 'action', 'SKIP_IN_FLIGHT');
    end if;
    if v_order.stage in ('SHIPPED', 'CLOSED') then
      if v_status in ('N40', 'N50') then
        update public.fc_orders
           set stage = 'CLOSED', closed_at = coalesce(closed_at, now()),
               close_reason = coalesce(close_reason, 'CAFE24_' || v_status), stage_updated_at = now()
         where order_id = p_order_id;
      end if;
      return jsonb_build_object('ok', true, 'action', 'ALREADY', 'stage', (select stage from public.fc_orders where order_id = p_order_id));
    end if;

    -- 카페24에서 수동 발송된 송장도 발송 완료 원장에 기록(재사용 차단)
    if v_ship_before is not null then
      select coalesce(tracking_no, '') into v_track from public.fc_shipments where shipment_id = v_ship_before;
      if coalesce(v_track, '') <> '' then
        insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
        values (v_track, 'CAFE24_POLL_' || v_status, v_ship_before, p_order_id)
        on conflict (tracking_no) do nothing;
      end if;
    end if;

    perform public.fc_finalize_shipped_order(p_order_id, coalesce(v_track, ''), 'server:cafe24-sync', v_status);

    for v_link in
      select so.shipment_id from public.fc_shipment_orders so
       where so.order_id = p_order_id and so.removed_at is null
    loop
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = 'CAFE24_ALREADY_SHIPPED'
       where order_id = p_order_id and shipment_id = v_link.shipment_id and removed_at is null;
      -- 남은 주문이 있으면 재검수 강제(박스 안 A 물건 확인)
      if exists (
        select 1 from public.fc_shipment_orders so2
          join public.fc_orders o2 on o2.order_id = so2.order_id
         where so2.shipment_id = v_link.shipment_id and so2.removed_at is null and not coalesce(o2.canceled, false)
      ) then
        perform public.fc_reset_shipment_verification(v_link.shipment_id);
      end if;
      perform public.fc_recompute_shipment(v_link.shipment_id);
    end loop;

    v_new_stage := case when v_status in ('N40', 'N50') then 'CLOSED' else 'SHIPPED' end;
    update public.fc_orders
       set stage = v_new_stage, closed_at = coalesce(closed_at, now()),
           close_reason = coalesce(close_reason, 'CAFE24_' || v_status), stage_updated_at = now()
     where order_id = p_order_id;
    return jsonb_build_object('ok', true, 'action', 'CLOSED_SHIPPED', 'stage', v_new_stage);
  end if;

  -- 3) 활성(미발송) 상태
  if v_order.stage in ('SHIPPED', 'CLOSED', 'CANCELED') then
    return jsonb_build_object('ok', true, 'action', 'IGNORE_TERMINAL', 'stage', v_order.stage);
  end if;
  if upper(coalesce(v_order.paid, '')) = 'T' then
    perform public.fc_reserve_order(p_order_id);

    -- 부분 취소 감지: 취소된 품목 수량 서명이 바뀌면 새 취소 이벤트로 보고 확인 대기로 둔다.
    v_sig := public.fc_cancel_sig(p_order_id);
    if coalesce(v_sig, '') <> ''
       and (v_order.cancel_kind is distinct from 'PARTIAL' or v_order.cancel_sig is distinct from v_sig) then
      update public.fc_orders
         set cancel_kind = 'PARTIAL', cancel_sig = v_sig, cancel_detected_at = now(),
             cancel_ack_at = null, cancel_ack_by = null, cancel_from_stage = v_order.stage,
             cancel_shipment_id = coalesce(v_ship_before, cancel_shipment_id),
             stage_updated_at = now()
       where order_id = p_order_id;
      for v_item in
        select * from public.fc_order_items where order_id = p_order_id and picked_qty > 0
      loop
        v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
        v_excess := greatest(0, v_item.picked_qty - v_needed);
        if v_excess > 0 then
          for v_ser in
            select id from public.fc_pick_serials
             where order_item_id = v_item.order_item_id and released_at is null and not unpick_requested
             order by scanned_at desc limit v_excess
          loop
            update public.fc_pick_serials set unpick_requested = true where id = v_ser.id;
          end loop;
        end if;
      end loop;
      return jsonb_build_object('ok', true, 'action', 'PARTIAL_CANCEL', 'stage', v_order.stage,
                                'status', v_status, 'cancel_kind', 'PARTIAL');
    end if;
    if coalesce(v_sig, '') <> '' and v_order.cancel_kind = 'PARTIAL' and v_order.cancel_ack_at is null then
      return jsonb_build_object('ok', true, 'action', 'PARTIAL_CANCEL_PENDING', 'stage', v_order.stage,
                                'status', v_status, 'cancel_kind', 'PARTIAL');
    end if;
    return jsonb_build_object('ok', true, 'action', 'ACTIVE', 'stage', v_order.stage, 'status', v_status);
  end if;
  return jsonb_build_object('ok', true, 'action', 'UNPAID', 'stage', v_order.stage, 'status', v_status);
end;
$function$;

-- ---------------------------------------------------------------------
-- ③ M2 — fc_refresh_item_status (상태가 바뀔 때만 UPDATE)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_refresh_item_status(p_order_item_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  r record;
  v_needed int;
  v_status text;
begin
  select * into r from public.fc_order_items where order_item_id = p_order_item_id;
  if r.order_item_id is null then
    return;
  end if;
  v_needed := greatest(0, r.ordered_qty - r.canceled_qty - r.shipped_qty);
  if r.item_status = 'SHIPPED' or r.shipped_qty >= greatest(0, r.ordered_qty - r.canceled_qty) and r.shipped_qty > 0 then
    v_status := 'SHIPPED';
  elsif r.item_status = 'CANCELED' or (r.canceled_qty > 0 and v_needed = 0) then
    v_status := 'CANCELED';
  elsif v_needed = 0 then
    v_status := 'CANCELED';
  elsif r.boxed_qty >= v_needed then
    v_status := case when r.item_status = 'PACKED' then 'PACKED' else 'BOXED' end;
  elsif r.reserved_qty > 0 then
    v_status := 'RESERVED';
  elsif r.shortage_qty > 0 then
    v_status := case when r.reserved_qty > 0 then 'PARTIAL_SHORT' else 'BACKORDER' end;
  else
    v_status := 'PENDING';
  end if;
  -- 016(M2): 상태가 실제로 바뀔 때만 UPDATE (같은 상태로 매번 updated_at 을 갱신하지 않는다)
  update public.fc_order_items set item_status = v_status, updated_at = now()
   where order_item_id = p_order_item_id
     and item_status is distinct from v_status;
end;
$function$;

-- ---------------------------------------------------------------------
-- ③ M2 — supabase_realtime publication: fc_orders 외 7개 테이블 제거
--   (프론트 assets/app.js 는 'fc_orders' 하나만 구독한다 — app.js:881)
--   · PG17 ALTER PUBLICATION DROP TABLE 은 IF EXISTS 를 지원하지 않아, 존재할 때만 지우는 DO 블록.
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'fc_order_items', 'fc_serials', 'fc_shipments', 'fc_shipment_orders',
    'fc_shipment_serials', 'fc_item_stock', 'fc_return_queue'
  ] loop
    if exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime drop table public.%I', t);
      raise notice '016(M2): supabase_realtime 에서 % 제거', t;
    end if;
  end loop;
  if exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'fc_orders'
  ) then
    raise notice '016(M2): supabase_realtime 유지 테이블 = fc_orders (구독용)';
  else
    raise notice '016(M2): 경고 — fc_orders 가 supabase_realtime 에 없습니다(구독 확인 필요)';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- ④ M5 — 권한 위생 정리
--   ① authenticated 테이블 권한: TRUNCATE · REFERENCES · TRIGGER · MAINTAIN 회수
--      (PostgREST 로 직접 악용 경로는 없지만 위생상 제거. SELECT · INSERT/UPDATE/DELETE 는 유지)
--   ② anon(+PUBLIC) EXECUTE 4개 함수 회수 — 로그인 전(anon)에 불릴 함수가 아니다.
--      wms_is_active_user · wms_has_permission 은 authenticated 에 명시적 EXECUTE 가 있어 유지되고,
--      service_role 도 명시적으로 다시 부여한다(RLS 정책·Storage 정책은 authenticated 로 평가).
--      fc_change_requests_touch · rls_auto_enable 은 트리거 함수라 EXECUTE 권한 없이도 발동한다.
-- ---------------------------------------------------------------------
revoke truncate, references, trigger, maintain on all tables in schema public from authenticated;

revoke execute on function public.fc_change_requests_touch() from anon, public;
revoke execute on function public.rls_auto_enable() from anon, public;
revoke execute on function public.wms_has_permission(text) from anon, public;
revoke execute on function public.wms_is_active_user() from anon, public;
grant execute on function public.wms_has_permission(text) to authenticated, service_role;
grant execute on function public.wms_is_active_user() to authenticated, service_role;

do $$
declare
  v_anon int;
begin
  select count(*) into v_anon
    from information_schema.routine_privileges
   where grantee = 'anon' and privilege_type = 'EXECUTE' and routine_schema = 'public';
  raise notice '016(M5): anon EXECUTE 가능 public 함수 %개 (목표 0)', v_anon;
  if v_anon <> 0 then
    raise notice '016(M5): 경고 — anon EXECUTE 남음(확인 필요)';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- ⑤ M3 — 고착 RESERVED 시리얼 2개 정리 (재혁 님 명시 승인)
--   대상: FC000022709 (FCV-000453, 주문품목 20261223-0000152-01)
--         FC000044464 (FCV-002766, 주문품목 20261223-0000152-02)
--   조건(모두 맞을 때만 원복 — 하나라도 다르면 건드리지 않고 NOTICE):
--     · 시리얼 status='RESERVED' · reserved_order_item_id 가 그 주문품목 · reserved_shipment_id IS NULL
--     · 주문 20261223-0000152 stage='SHIPPED' · 이 시리얼의 활성 pick_serials 없음
--   원복: status='IN_STOCK', reserved_shipment_id=NULL, reserved_order_item_id=NULL, reserved_at=NULL
--         + fc_serial_events 에 사유 로그(UNRESERVED, RESERVED→IN_STOCK)
--   재고 수량(fc_item_stock)은 바꾸지 않는다. 멱등: 두 번째 실행은 이미 IN_STOCK 이라 건너뛴다.
-- ---------------------------------------------------------------------
do $$
declare
  v_ser record;
  v_order record;
  v_ser_no text;
  v_item_id text;
  v_n int := 0;
begin
  select order_id, stage into v_order from public.fc_orders where order_id = '20261223-0000152';
  for v_ser_no, v_item_id in
    select x.serial_no, x.expected_item
      from (values ('FC000022709', '20261223-0000152-01'),
                   ('FC000044464', '20261223-0000152-02')) as x(serial_no, expected_item)
  loop
    select serial_no, sku, status, reserved_order_item_id, reserved_shipment_id, reserved_at
      into v_ser
      from public.fc_serials
     where serial_no = v_ser_no
       for update;
    if v_ser.serial_no is null then
      raise notice '016(M3): % 시리얼 없음 — 건너뜀', v_ser_no;
      continue;
    end if;
    if v_ser.status = 'RESERVED'
       and v_ser.reserved_order_item_id = v_item_id
       and v_ser.reserved_shipment_id is null
       and v_order.stage = 'SHIPPED'
       and not exists (select 1 from public.fc_pick_serials ps
                        where ps.serial_no = v_ser_no and ps.order_id = '20261223-0000152')
    then
      update public.fc_serials
         set status = 'IN_STOCK',
             reserved_shipment_id = null,
             reserved_order_item_id = null,
             reserved_at = null,
             version = version + 1,
             updated_at = now()
       where serial_no = v_ser_no;

      insert into public.fc_serial_events (
        serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
      ) values (
        v_ser_no, 'UNRESERVED', 'RESERVED', 'IN_STOCK',
        '20261223-0000152', v_item_id, 'system:audit-016',
        'audit-016: stale RESERVED from 20261223-0000152 test'
      );
      v_n := v_n + 1;
      raise notice '016(M3): % (sku %) RESERVED → IN_STOCK 원복', v_ser_no, v_ser.sku;
    else
      raise notice '016(M3): % 현재 상태가 예상과 달라 건너뜀 (status=%, item=%, shipment=%, order_stage=%)',
        v_ser_no, v_ser.status, coalesce(v_ser.reserved_order_item_id, '-'),
        coalesce(v_ser.reserved_shipment_id::text, '-'), coalesce(v_order.stage, '(주문없음)');
    end if;
  end loop;
  raise notice '016(M3): 원복 시리얼 %개', v_n;
end $$;

-- ---------------------------------------------------------------------
-- ⑥ 적용 결과 확인 NOTICE (읽기 전용)
-- ---------------------------------------------------------------------
do $$
declare
  v_pub text;
  v_anon int;
  v_trunc int;
begin
  select string_agg(tablename, ',' order by tablename) into v_pub
    from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public';
  select count(*) into v_anon
    from information_schema.routine_privileges
   where grantee = 'anon' and privilege_type = 'EXECUTE' and routine_schema = 'public';
  select count(*) into v_trunc
    from information_schema.role_table_grants
   where grantee = 'authenticated' and table_schema = 'public' and privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN');
  raise notice '016 verify: supabase_realtime=[%] / anon EXECUTE=% / authenticated 고위험 권한=%', v_pub, v_anon, v_trunc;
  raise notice '016 verify: fc_orders cafe24_checked_at 가드 = % / fc_refresh_item_status 가드 = %',
    (select position('240 seconds' in prosrc) > 0 from pg_proc where proname = 'fc_apply_order_state'),
    (select position('item_status is distinct from v_status' in prosrc) > 0 from pg_proc where proname = 'fc_refresh_item_status');
end $$;
