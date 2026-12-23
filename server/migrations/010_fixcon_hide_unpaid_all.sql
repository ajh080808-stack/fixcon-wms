-- =====================================================================
-- 010_fixcon_hide_unpaid_all.sql — 픽스콘 WMS v2.9.6 (멱등)
--   입금 전(upper(coalesce(paid,'')) <> 'T') 주문은 픽스콘 WMS 의 어떤 노출·알림·행동에도 나오지 않는다.
--   ① fc_apply_order_state — 입금 전 주문이 취소되면(피킹·시리얼·묶음·송장·인쇄 흔적이 없을 때만)
--      cancel_ack_at = coalesce(cancel_ack_at, now()), cancel_ack_by = coalesce(cancel_ack_by, 'system:unpaid_cancel')
--      로 자동 확인 처리 → 입금 전 취소 알림 배너·배지·경고음이 뜨지 않는다.
--      · 입금 전 주문은 발송·마감·예약 등 다른 상태 반영도 하지 않는다(UNPAID 로 반환).
--      · 피킹·시리얼·묶음·송장·인쇄 흔적이 있는 입금 전 취소는 자동 확인하지 않고 보호한다(알림 유지).
--      · paid='T' 가 되면 지금까지처럼 fc_reserve_order → 신규(NEW)로 정상 노출.
--   ② 백필 — 이미 떠 있는 입금 전 미확인 취소 주문(흔적 없는 것)을 'system:unpaid_cancel' 로 정리.
--   ③ fc_* 함수 전수에 입금 전 주문 차단 가드 추가 — 자동 짝짓기·송장 생성·무송장 포장·검수·출고·인쇄·
--      피킹 되돌리기·묶음 재계산·송장 조회·시리얼 조회·박스 스캔·즉석 발급·발송 확정.
--   ④ RLS(fc_orders SELECT, authenticated) 에 upper(coalesce(paid,'')) = 'T' 추가 —
--      앱으로 내려가는 어떤 조회(직접 select·실시간)에도 입금 전 주문이 내려오지 않는다.
--      서버(postgres, bypassrls)의 카페24 주문 수집·저장과 SECURITY DEFINER RPC 는 그대로 동작.
--   안전: 기존 라이브 데이터 변경 없음(백필 제외 — 흔적 없는 입금 전 미확인 취소만). 멱등, 여러 번 실행 OK.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. fc_apply_order_state — 입금 전 취소 자동 확인 + 입금 전 주문 상태 반영 차단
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

  update public.fc_orders
     set cafe24_status = v_status, cafe24_checked_at = now()
   where order_id = p_order_id;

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
-- 2. 백필 — 이미 떠 있는 입금 전 미확인 취소 주문 중 흔적 없는 것만 자동 확인 정리
-- ---------------------------------------------------------------------
DO $$
declare
  r record;
  v_cleaned text[] := '{}'::text[];
  v_protected text[] := '{}'::text[];
begin
  for r in
    select o.order_id,
           (
         o.printed_at is not null or coalesce(o.print_count, 0) > 0
         or o.cancel_shipment_id is not null
         or exists (select 1 from public.fc_order_items i
                     where i.order_id = o.order_id
                       and (coalesce(i.picked_qty, 0) > 0 or coalesce(i.manual_picked_qty, 0) > 0
                            or coalesce(i.boxed_qty, 0) > 0 or coalesce(i.shipped_qty, 0) > 0
                            or coalesce(i.reserved_qty, 0) > 0))
         or exists (select 1 from public.fc_pick_serials ps where ps.order_id = o.order_id)
         or exists (select 1 from public.fc_shipment_orders so where so.order_id = o.order_id)
         or exists (select 1 from public.fc_serials s
                      join public.fc_order_items i2 on i2.order_item_id = s.reserved_order_item_id
                     where i2.order_id = o.order_id)
         or exists (select 1 from public.fc_serials s where s.sold_order_id = o.order_id)
         or exists (select 1 from public.fc_dispatched_trackings dt where dt.order_id = o.order_id)
       ) as has_trace
      from public.fc_orders o
     where upper(coalesce(o.paid, '')) <> 'T'
       and o.cancel_kind is not null
       and o.cancel_ack_at is null
     order by o.order_id
     for update of o
  loop
    if r.has_trace then
      v_protected := array_append(v_protected, r.order_id);
    else
      update public.fc_orders
         set cancel_ack_at = coalesce(cancel_ack_at, now()),
             cancel_ack_by = coalesce(cancel_ack_by, 'system:unpaid_cancel'),
             stage_updated_at = now()
       where order_id = r.order_id;
      v_cleaned := array_append(v_cleaned, r.order_id);
    end if;
  end loop;
  raise notice '010 unpaid cancel backfill: cleaned=% protected=%', to_jsonb(v_cleaned), to_jsonb(v_protected);
end $$;

-- ---------------------------------------------------------------------
-- 3. fc_* 함수 — 입금 전 주문 차단 가드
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
begin
  select * into v_order from public.fc_orders where order_id = v_oid for update;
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

  -- 1) 같은 키의 편입 가능한 자동 묶음(OPEN, 발송처리 전)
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
   limit 1
   for update of s;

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

  if v_had_verified then
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set note = trim(coalesce(note, '') || ' | 수령인 자동 편입으로 2차 검수 초기화')
     where shipment_id = v_ship_id;
  end if;

  update public.fc_shipments set pair_mode = 'AUTO', auto_pair_key = v_key where shipment_id = v_ship_id;
  perform public.fc_recompute_shipment(v_ship_id);

  return jsonb_build_object('ok', true,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', v_had_verified,
    'auto_pair_key', v_key);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_ensure_order_shipment(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
  v_ship_id bigint;
  v_ship record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다: ' || v_order.order_id);
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_order.order_id);
  end if;

  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = p_order_id and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id;
    if v_ship.status in ('OPEN', 'PACKED') then
      return jsonb_build_object('ok', true, 'shipment_id', v_ship_id, 'created', false);
    end if;
    -- 죽은 링크(VOIDED 묶음 잔여물 등)는 정리하고 새로 만든다
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
     where shipment_id = v_ship_id and order_id = p_order_id and removed_at is null;
    v_ship_id := null;
  end if;

  if v_order.stage <> 'PICKED' then
    return jsonb_build_object('ok', false, 'error', 'bad_stage',
      'message', '1차 피킹 완료(발송 대기)된 주문서만 송장을 넣을 수 있습니다(현재 ' || v_order.stage || ')');
  end if;
  insert into public.fc_shipments (
    store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
    recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
    created_by, source
  ) values (
    'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', p_order_id, null,
    coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
    coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
    coalesce(nullif(v_order.receiver_name, ''), p_order_id), v_today, v_actor, 'V2'
  ) returning shipment_id into v_ship_id;
  insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
  values (v_ship_id, p_order_id, 'PAIRED', v_actor);
  return jsonb_build_object('ok', true, 'shipment_id', v_ship_id, 'created', true);
end;
$function$;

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

CREATE OR REPLACE FUNCTION public.fc_order_manual_ship(p_order_id text)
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
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = v_oid;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  -- 활성 묶음이 있으면 주문 하나만 떼지 않고 묶음 전체를 한 번에 무송장 출고 완료한다
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = v_oid and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id;
    if v_ship.shipment_id is not null and v_ship.status in ('OPEN', 'PACKED') then
      return public.fc_shipment_manual_ship(v_ship_id);
    elsif v_ship.shipment_id is not null and v_ship.status = 'VOIDED' then
      -- 죽은 링크(해제된 묶음 잔여물)는 정리하고 단건으로 진행
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
       where shipment_id = v_ship_id and order_id = v_oid and removed_at is null;
      v_ship_id := null;
    elsif v_ship.shipment_id is not null then
      return jsonb_build_object('ok', true, 'already', true, 'order_id', v_oid,
        'shipment_id', v_ship_id, 'status', v_ship.status,
        'message', '이미 출고 처리된 묶음입니다(묶음 #' || v_ship_id || ' · ' || v_ship.status || ')');
    end if;
  end if;

  -- 묶음 없는 단건
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
  end if;
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  perform public.fc_finalize_shipped_order(v_oid, '', v_actor, null);
  update public.fc_orders
     set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
         closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
         stage_updated_at = now()
   where order_id = v_oid;

  return jsonb_build_object('ok', true, 'order_id', v_oid, 'stage', 'SHIPPED', 'mode', 'SINGLE');
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_shipment_manual_ship(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_order record;
  v_oids text[] := '{}'::text[];
  v_oid text;
  v_cnt int := 0;
  v_bad text;
  v_old_tracking text;
  v_link record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음은 출고 완료할 수 없습니다');
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', true, 'already', true, 'shipment_id', p_shipment_id,
      'status', 'MANUAL_SHIPPED', 'message', '이미 무송장 출고 완료된 묶음입니다');
  end if;
  if v_ship.status not in ('OPEN', 'PACKED')
     or coalesce(v_ship.dispatch_status, 'NONE') in ('PENDING', 'SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '이미 발송처리된 묶음은 무송장 출고 완료할 수 없습니다(묶음 #' || p_shipment_id || ' · ' || v_ship.status || ')');
  end if;

  v_bad := public.fc_shipment_pending_cancel(p_shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  for v_link in
    select so.order_id from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
     order by so.order_id asc
  loop
    v_oids := array_append(v_oids, v_link.order_id);
  end loop;
  if coalesce(array_length(v_oids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;

  -- 잠금 순서: fc_shipments → fc_orders(order_id 오름차순)
  foreach v_oid in array v_oids loop
    select * into v_order from public.fc_orders where order_id = v_oid for update;
    if v_order.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_oid);
    end if;
    if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
      return jsonb_build_object('ok', false, 'error', 'canceled',
        'message', '취소된 주문서가 묶음에 있습니다 — [취소 확인] 후 다시 시도하세요: ' || v_oid);
    end if;
    if upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'unpaid',
        'message', '입금 전 주문서가 묶음에 있습니다: ' || v_oid);
    end if;
    if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if v_order.stage not in ('PICKED', 'PACKED') then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다: ' || v_oid || ' (' || coalesce(v_order.stage, '') || ')');
    end if;
  end loop;

  -- 묶음 전체 주문을 한 번에 출고 확정(재고·시리얼 원장 반영)
  foreach v_oid in array v_oids loop
    perform public.fc_finalize_shipped_order(v_oid, '', v_actor, null);
    update public.fc_orders
       set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
           closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
           stage_updated_at = now()
     where order_id = v_oid;
    v_cnt := v_cnt + 1;
  end loop;

  update public.fc_shipment_orders
     set verified_at = coalesce(verified_at, now()), verified_by = coalesce(verified_by, v_actor)
   where shipment_id = p_shipment_id and removed_at is null;

  v_old_tracking := nullif(coalesce(v_ship.tracking_no, ''), '');
  update public.fc_shipments
     set status = 'MANUAL_SHIPPED',
         tracking_no = null,
         verified_at = coalesce(verified_at, now()),
         verified_by = coalesce(verified_by, v_actor),
         packed_at = coalesce(packed_at, now()),
         manual_shipped_at = coalesce(manual_shipped_at, now()),
         manual_shipped_by = coalesce(manual_shipped_by, v_actor),
         note = trim(coalesce(note, '') || ' | 무송장 출고 완료 ' || v_cnt || '장' ||
                case when v_old_tracking is not null then ' old_tracking=' || v_old_tracking else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;
  -- 묶음에 입력돼 있던 송장번호는 note(old_tracking=…)에 보존하고 비운다(발송 원장에는 넣지 않음)

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'MANUAL_SHIPPED',
    'mode', 'GROUP', 'count', v_cnt, 'order_ids', to_jsonb(v_oids),
    'tracking_cleared', v_old_tracking, 'actor', v_actor);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_shipment_outbound(p_shipment_id bigint, p_handoff_method text, p_handoff_note text DEFAULT ''::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_method text := upper(trim(coalesce(p_handoff_method, '')));
  v_note text := nullif(trim(coalesce(p_handoff_note, '')), '');
  v_ship record;
  v_order record;
  v_oids text[] := '{}'::text[];
  v_oid text;
  v_cnt int := 0;
  v_bad text;
  v_link record;
  v_method_label text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_method not in ('VISIT', 'QUICK', 'FIXCON', 'OTHER') then
    return jsonb_build_object('ok', false, 'error', 'bad_request',
      'message', '출고 방식을 선택하세요 (방문 수령 / 퀵배송 / 픽스콘 자체배송 / 기타)');
  end if;
  v_method_label := case v_method when 'VISIT' then '방문 수령' when 'QUICK' then '퀵배송'
                                   when 'FIXCON' then '픽스콘 자체배송' else '기타' end;

  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', true, 'already', true, 'shipment_id', p_shipment_id,
      'status', 'MANUAL_SHIPPED', 'handoff_method', v_ship.handoff_method,
      'message', '이미 출고 완료된 묶음입니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음은 출고 완료할 수 없습니다');
  end if;
  if v_ship.status <> 'READY_NO_TRACKING' then
    return jsonb_build_object('ok', false, 'error', 'bad_status',
      'message', '무송장 포장 완료(발송 대기) 상태에서만 출고 완료할 수 있습니다 (현재 ' || coalesce(v_ship.status, '') || ')');
  end if;

  v_bad := public.fc_shipment_pending_cancel(p_shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  for v_link in
    select so.order_id from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
     order by so.order_id asc
  loop
    v_oids := array_append(v_oids, v_link.order_id);
  end loop;
  if coalesce(array_length(v_oids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;

  -- 잠금 순서: fc_shipments → fc_orders(order_id 오름차순)
  foreach v_oid in array v_oids loop
    select * into v_order from public.fc_orders where order_id = v_oid for update;
    if v_order.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_oid);
    end if;
    if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
      return jsonb_build_object('ok', false, 'error', 'canceled',
        'message', '취소된 주문서가 묶음에 있습니다 — [취소 확인] 후 다시 시도하세요: ' || v_oid);
    end if;
    if upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'unpaid',
        'message', '입금 전 주문서가 묶음에 있습니다: ' || v_oid);
    end if;
    if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if v_order.stage <> 'READY_NO_TRACKING' then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '무송장 포장 완료 상태 주문서만 출고 완료할 수 있습니다: ' || v_oid || ' (' || coalesce(v_order.stage, '') || ')');
    end if;
  end loop;

  -- 묶음 전체 주문을 한 번에 출고 확정(재고·시리얼 원장 반영)
  foreach v_oid in array v_oids loop
    perform public.fc_finalize_shipped_order(v_oid, '', v_actor, null);
    update public.fc_orders
       set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
           closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
           stage_updated_at = now()
     where order_id = v_oid;
    v_cnt := v_cnt + 1;
  end loop;

  update public.fc_shipment_orders
     set verified_at = coalesce(verified_at, now()), verified_by = coalesce(verified_by, v_actor)
   where shipment_id = p_shipment_id and removed_at is null;

  update public.fc_shipments
     set status = 'MANUAL_SHIPPED',
         verified_at = coalesce(verified_at, now()),
         verified_by = coalesce(verified_by, v_actor),
         manual_shipped_at = coalesce(manual_shipped_at, now()),
         manual_shipped_by = coalesce(manual_shipped_by, v_actor),
         handoff_method = v_method,
         handoff_note = v_note,
         handoff_at = now(),
         handoff_by = v_actor,
         note = trim(coalesce(note, '') || ' | 출고 완료(' || v_method_label || ') ' || v_cnt || '장'),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'MANUAL_SHIPPED',
    'mode', 'GROUP', 'count', v_cnt, 'order_ids', to_jsonb(v_oids),
    'handoff_method', v_method, 'handoff_label', v_method_label, 'handoff_note', v_note, 'actor', v_actor);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_verify_order_in_shipment(p_tracking_no text, p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_tracking text := regexp_replace(coalesce(p_tracking_no, ''), '[^0-9]', '', 'g');
  v_oid text := trim(coalesce(p_order_id, ''));
  v_ship record;
  v_link record;
  v_order record;
  v_total int := 0;
  v_verified int := 0;
  v_bad text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_tracking = '' then
    return jsonb_build_object('ok', false, 'error', 'no_tracking', 'message', '송장번호를 먼저 스캔하세요');
  end if;
  select * into v_ship from public.fc_shipments
   where tracking_no = v_tracking and status <> 'VOIDED' limit 1
   for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'tracking_not_found',
      'message', '이 송장번호로 등록된 묶음이 없습니다: ' || v_tracking);
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', false, 'error', 'already_shipped', 'message', '이미 무송장 출고 완료된 묶음입니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'DISPATCH_PENDING')
     or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'already_dispatched', 'message', '이미 발송처리된 묶음입니다');
  end if;

  -- 취소 확인 대기 중인 주문이 있는 묶음은 검수할 수 없다
  v_bad := public.fc_shipment_pending_cancel(v_ship.shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '묶음에 취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  select * into v_link from public.fc_shipment_orders
   where shipment_id = v_ship.shipment_id and order_id = v_oid and removed_at is null
   for update;
  if v_link.id is null then
    return jsonb_build_object('ok', false, 'error', 'order_not_in_group',
      'message', '이 송장에 연결된 주문서가 아닙니다: ' || v_oid);
  end if;

  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled',
      'message', '취소된 주문서입니다 — [취소 확인]으로 묶음에서 빼세요: ' || v_oid);
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid',
      'message', '입금 전 주문서입니다: ' || v_oid);
  end if;
  if v_order.stage not in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'not_picked',
      'message', '1차 피킹이 끝나지 않은 주문서입니다(현재 ' || v_order.stage || ')');
  end if;

  if v_link.verified_at is not null then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', v_oid, 'shipment_id', v_ship.shipment_id,
      'message', '이미 검수 완료된 주문서입니다');
  end if;

  update public.fc_shipment_orders
     set verified_at = now(), verified_by = v_actor
   where id = v_link.id;
  update public.fc_orders
     set stage = 'PACKED', verified_at = coalesce(verified_at, now()), stage_updated_at = now()
   where order_id = v_oid;

  select count(*), count(*) filter (where so.verified_at is not null)
    into v_total, v_verified
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T';

  if v_total > 0 and v_verified >= v_total then
    update public.fc_shipments
       set status = 'PACKED', packed_at = coalesce(packed_at, now()), verified_at = coalesce(verified_at, now()),
           verified_by = coalesce(verified_by, v_actor), updated_at = now()
     where shipment_id = v_ship.shipment_id;
  else
    update public.fc_shipments
       set updated_at = now()
     where shipment_id = v_ship.shipment_id;
  end if;

  return jsonb_build_object('ok', true, 'already', false, 'order_id', v_oid,
    'shipment_id', v_ship.shipment_id, 'verified_count', v_verified, 'total_count', v_total,
    'all_verified', v_total > 0 and v_verified >= v_total,
    'shipment_status', case when v_total > 0 and v_verified >= v_total then 'PACKED' else 'OPEN' end);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_mark_order_printed(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문서는 인쇄할 수 없습니다: ' || v_order.order_id);
  end if;
  update public.fc_orders
     set printed_at = coalesce(printed_at, now()),
         last_printed_at = now(),
         print_count = print_count + 1,
         stage_updated_at = now()
   where order_id = p_order_id
   returning printed_at, last_printed_at, print_count into v_order;
  return jsonb_build_object('ok', true, 'order_id', p_order_id,
                            'printed_at', v_order.printed_at, 'last_printed_at', v_order.last_printed_at,
                            'print_count', v_order.print_count, 'actor', v_actor);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_unmark_order_printed(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  update public.fc_orders set printed_at = null, stage_updated_at = now()
   where order_id = p_order_id and upper(coalesce(paid, '')) = 'T';
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  return jsonb_build_object('ok', true, 'order_id', p_order_id);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_pick_unscan(p_order_id text, p_order_item_id text DEFAULT NULL::text, p_serial_no text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_order record;
  v_item record;
  v_pick record;
  v_serial record;
  v_remaining int := 0;
  v_pp jsonb;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if v_order.stage in ('SHIPPED', 'CLOSED', 'CANCELED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '이미 마감된 주문은 되돌릴 수 없습니다');
  end if;

  if coalesce(v_serial_no, '') <> '' then
    select * into v_pick from public.fc_pick_serials
     where serial_no = v_serial_no and released_at is null
       and order_item_id in (select order_item_id from public.fc_order_items where order_id = p_order_id)
     for update;
    if v_pick.id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '이 주문서에 스캔된 고유번호가 아닙니다: ' || v_serial_no);
    end if;
    select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
    select * into v_item from public.fc_order_items where order_item_id = v_pick.order_item_id for update;

    update public.fc_pick_serials set released_at = now(), release_reason = 'UNSCAN', unpick_requested = false where id = v_pick.id;
    v_pp := public.fc_preprinted_restore(v_serial_no, 'UNSCAN', p_order_id, v_pick.order_item_id, v_actor, '1차 피킹 스캔 취소');
    if not coalesce((v_pp->>'preprinted')::boolean, false) then
      update public.fc_serials
         set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
             sold_order_id = null, sold_order_item_id = null, sold_at = null, sold_price = null,
             sold_buyer_name = null, sold_member_id = null, sold_receiver_name = null,
             version = version + 1, updated_at = now()
       where serial_no = v_serial_no;
      insert into public.fc_serial_events (
        serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
      ) values (v_serial_no, 'UNSCAN', 'RESERVED', 'IN_STOCK', p_order_id, v_pick.order_item_id, v_actor, '1차 피킹 스캔 취소');

      update public.fc_item_stock
         set boxed_qty = greatest(0, boxed_qty - 1),
             in_stock_qty = in_stock_qty + 1,
             reserved_qty = reserved_qty + 1,
             version = version + 1, updated_at = now()
       where sku = v_serial.sku;
      perform public.fc_touch_outbox(v_serial.sku, 'PICK_UNSCAN');
    end if;

    update public.fc_order_items
       set picked_qty = greatest(0, picked_qty - 1),
           boxed_qty = greatest(0, boxed_qty - 1),
           reserved_qty = reserved_qty + 1,
           updated_at = now()
     where order_item_id = v_pick.order_item_id;
    perform public.fc_refresh_item_status(v_pick.order_item_id);
  else
    select * into v_item from public.fc_order_items
     where order_item_id = p_order_item_id and order_id = p_order_id
     for update;
    if v_item.order_item_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
    end if;
    if v_item.picked_qty <= 0 then
      return jsonb_build_object('ok', false, 'error', 'nothing_to_undo', 'message', '되돌릴 피킹 수량이 없습니다');
    end if;
    if coalesce(v_item.manual_picked_qty, 0) > 0 then
      -- 수동 확인으로 올린 수량을 먼저 되돌린다
      update public.fc_order_items
         set picked_qty = picked_qty - 1, manual_picked_qty = manual_picked_qty - 1, updated_at = now()
       where order_item_id = v_item.order_item_id;
    elsif v_item.boxed_qty > 0 and v_item.picked_qty <= v_item.boxed_qty then
      return jsonb_build_object('ok', false, 'error', 'serial_bound',
        'message', '이 품목은 고유번호로 스캔된 수량입니다. 고유번호 칩의 ✕ 로 취소하세요');
    else
      update public.fc_order_items set picked_qty = picked_qty - 1, updated_at = now()
       where order_item_id = v_item.order_item_id;
    end if;
  end if;

  select coalesce(sum(greatest(0, ordered_qty - canceled_qty - shipped_qty - picked_qty)), 0)
    into v_remaining
    from public.fc_order_items
   where order_id = p_order_id and item_status not in ('CANCELED', 'SHIPPED');
  if v_remaining > 0 and v_order.stage in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
    update public.fc_orders set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
     where order_id = p_order_id;
  end if;
  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'remaining', v_remaining);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_recompute_shipment(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
  v_total int := 0;
  v_verified int := 0;
  v_first record;
begin
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- MANUAL_SHIPPED(무송장 출고 완료) 묶음도 건드리지 않는다(링크·상태 유지)
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'MANUAL_SHIPPED') then
    return jsonb_build_object('ok', true, 'status', v_ship.status, 'skipped', true);
  end if;

  select count(*), count(*) filter (where so.verified_at is not null)
    into v_total, v_verified
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id
     and so.removed_at is null
     and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T';

  if v_total = 0 then
    -- 남은 활성 링크 정리(시스템 사유 — auto_pair_opt_out 대상 아님)
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
     where shipment_id = p_shipment_id and removed_at is null and removed_reason is null;
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = 'SHIPMENT_VOIDED'
     where shipment_id = p_shipment_id and removed_at is null;
    update public.fc_shipments
       set status = 'VOIDED', voided_at = coalesce(voided_at, now()),
           tracking_no = case when tracking_no is not null
                              then null else tracking_no end,
           verified_at = null, verified_by = null, packed_at = null,
           dispatch_status = case when dispatch_status in ('SENT', 'PARTIAL') then dispatch_status else 'NONE' end,
           updated_at = now()
     where shipment_id = p_shipment_id;
    return jsonb_build_object('ok', true, 'status', 'VOIDED', 'total', 0, 'verified', 0);
  end if;

  -- v2.9: 무송장 포장 완료(READY_NO_TRACKING) 묶음은 재계산하지 않는다(발송 대기에서 출고 완료/되돌리기로만 변경).
  -- 다만 남은 주문이 0건이면 위에서 이미 VOIDED 처리했다.
  if v_ship.status = 'READY_NO_TRACKING' then
    return jsonb_build_object('ok', true, 'status', v_ship.status, 'skipped', true);
  end if;

  select o.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo
    into v_first
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T'
   order by so.id asc
   limit 1;

  if v_verified >= v_total then
    update public.fc_shipments
       set status = case when status = 'DISPATCH_PENDING' then 'DISPATCH_PENDING' else 'PACKED' end,
           packed_at = coalesce(packed_at, now()),
           verified_at = coalesce(verified_at, now()),
           primary_order_id = coalesce(primary_order_id, v_first.order_id),
           recipient_name = coalesce(v_first.receiver_name, recipient_name),
           recipient_phone = coalesce(v_first.receiver_phone, recipient_phone),
           recipient_address = coalesce(v_first.receiver_address, recipient_address),
           shipping_memo = coalesce(v_first.shipping_memo, shipping_memo),
           box_label = coalesce(nullif(v_first.receiver_name, ''), box_label),
           updated_at = now()
     where shipment_id = p_shipment_id;
    update public.fc_orders o
       set stage = 'PACKED', verified_at = coalesce(o.verified_at, now()), stage_updated_at = now()
      from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and o.order_id = so.order_id and so.verified_at is not null
       and o.stage in ('PICKED', 'PACKED')
       and upper(coalesce(o.paid, '')) = 'T';
  else
    update public.fc_shipments
       set status = 'OPEN', verified_at = null, verified_by = null, packed_at = null,
           primary_order_id = v_first.order_id,
           recipient_name = coalesce(v_first.receiver_name, ''),
           recipient_phone = coalesce(v_first.receiver_phone, ''),
           recipient_address = coalesce(v_first.receiver_address, ''),
           shipping_memo = coalesce(v_first.shipping_memo, ''),
           box_label = coalesce(nullif(v_first.receiver_name, ''), box_label),
           updated_at = now()
     where shipment_id = p_shipment_id;
  end if;

  return jsonb_build_object('ok', true, 'status', case when v_verified >= v_total then 'PACKED' else 'OPEN' end,
                            'total', v_total, 'verified', v_verified);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_reset_shipment_verification(p_shipment_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  update public.fc_orders o
     set stage = 'PICKED', verified_at = null, stage_updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and o.order_id = so.order_id and o.stage in ('PACKED', 'READY_NO_TRACKING')
     and upper(coalesce(o.paid, '')) = 'T';
  update public.fc_shipment_orders
     set verified_at = null, verified_by = null
   where shipment_id = p_shipment_id and removed_at is null;
  update public.fc_shipments
     set status = 'OPEN', verified_at = null, verified_by = null, packed_at = null,
         dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
         updated_at = now()
   where shipment_id = p_shipment_id and status in ('OPEN', 'PACKED', 'READY_NO_TRACKING');
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_lookup_tracking(p_tracking_no text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_tracking text := regexp_replace(coalesce(p_tracking_no, ''), '[^0-9]', '', 'g');
  v_ship record;
  v_orders jsonb;
  v_total int := 0;
  v_verified int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_tracking = '' then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '송장번호가 비어 있습니다');
  end if;
  select * into v_ship from public.fc_shipments
   where tracking_no = v_tracking and status <> 'VOIDED' limit 1;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '이 송장번호로 등록된 묶음이 없습니다: ' || v_tracking);
  end if;

  select count(*), count(*) filter (where so.verified_at is not null)
    into v_total, v_verified
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T';

  select coalesce(jsonb_agg(jsonb_build_object(
           'order_id', o.order_id, 'receiver_name', o.receiver_name, 'receiver_phone', o.receiver_phone,
           'receiver_address', o.receiver_address, 'shipping_memo', o.shipping_memo,
           'carrier_kind', o.carrier_kind, 'stage', o.stage,
           'verified_at', so.verified_at, 'verified_by', so.verified_by,
           'total_qty', o.total_qty, 'printed_at', o.printed_at,
           'ordered_at', o.ordered_at
         ) order by so.id), '[]'::jsonb)
    into v_orders
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null
     and upper(coalesce(o.paid, '')) = 'T';

  return jsonb_build_object('ok', true,
    'shipment', jsonb_build_object('shipment_id', v_ship.shipment_id, 'tracking_no', v_ship.tracking_no,
      'status', v_ship.status, 'dispatch_status', v_ship.dispatch_status,
      'verified_at', v_ship.verified_at, 'recipient_name', v_ship.recipient_name, 'wave_date', v_ship.wave_date),
    'orders', v_orders, 'total', v_total, 'verified', v_verified,
    'all_verified', v_total > 0 and v_verified >= v_total);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_serial_lookup(p_serial_no text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_serial record;
  v_item record;
  v_events jsonb;
  v_queue record;
  v_order record;
  v_oi record;
  v_order_json jsonb;
  v_oi_id text;
  v_oi_unit numeric;
  v_oi_opt numeric;
  v_oi_pay numeric;
  v_oi_qty int;
  v_order_id text;
  v_purchase numeric;
  v_current numeric;
  v_diff numeric;
  v_dir text := 'UNKNOWN';
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  if not public.fc_serial_valid(v_serial_no) then
    return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드를 잘못 읽었습니다: ' || v_serial_no);
  end if;
  select * into v_serial from public.fc_serials where serial_no = v_serial_no;
  if v_serial.serial_no is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_serial_no);
  end if;
  select sku, product_name, option_name, display_name, model, part_group, image_url, current_price, price_synced_at
    into v_item from public.fc_items where sku = v_serial.sku;

  select coalesce(jsonb_agg(jsonb_build_object(
           'event_type', e.event_type, 'from_status', e.from_status, 'to_status', e.to_status,
           'order_id', e.order_id, 'order_item_id', e.order_item_id, 'shipment_id', e.shipment_id,
           'tracking_no', e.tracking_no, 'customer_name', e.customer_name, 'actor', e.actor,
           'note', e.note, 'created_at', e.created_at
         ) order by e.created_at desc, e.id desc), '[]'::jsonb)
    into v_events
    from public.fc_serial_events e where e.serial_no = v_serial_no;

  select * into v_queue
    from public.fc_return_queue q
   where q.serial_no = v_serial_no and q.status in ('OPEN', 'RETURN_RECEIVED')
   order by q.id desc limit 1;

  v_order_id := coalesce(nullif(v_serial.sold_order_id, ''), nullif(v_serial.last_order_id, ''));
  if v_order_id is not null then
    select * into v_order from public.fc_orders where order_id = v_order_id;
    select * into v_oi
      from public.fc_order_items oi
     where oi.order_id = v_order_id
       and (oi.order_item_id = coalesce(v_serial.sold_order_item_id, '') or oi.sku = v_serial.sku)
     order by (oi.order_item_id = coalesce(v_serial.sold_order_item_id, '')) desc, oi.order_item_id
     limit 1;
    -- 주문 이력이 없는 시리얼(재고·예비)은 record 필드를 읽지 않도록 스칼라로 옮긴다
    if v_oi.order_item_id is not null then
      v_oi_id := v_oi.order_item_id;
      v_oi_unit := v_oi.unit_price;
      v_oi_opt := v_oi.option_price;
      v_oi_pay := v_oi.payment_price;
      v_oi_qty := v_oi.ordered_qty;
    end if;
    if v_order.order_id is not null and upper(coalesce(v_order.paid, '')) = 'T' then
      v_order_json := jsonb_build_object(
        'order_id', v_order.order_id, 'ordered_at', v_order.ordered_at, 'paid_at', v_order.paid_at,
        'stage', v_order.stage, 'canceled', v_order.canceled,
        'buyer_name', coalesce(nullif(v_serial.sold_buyer_name, ''), v_order.buyer_name),
        'member_id', coalesce(nullif(v_serial.sold_member_id, ''), v_order.member_id),
        'receiver_name', coalesce(nullif(v_serial.sold_receiver_name, ''), v_order.receiver_name),
        'order_item_id', v_oi_id,
        'unit_price', v_oi_unit, 'option_price', v_oi_opt, 'payment_price', v_oi_pay,
        'ordered_qty', v_oi_qty
      );
    end if;
  end if;

  -- 당시 구매가(단가): 피킹 스냅샷 → 주문 품목 가격(unit_price + option_price) → payment_price
  v_purchase := v_serial.sold_price;
  if v_purchase is null and v_oi_id is not null then
    if v_oi_unit is not null or v_oi_opt is not null then
      v_purchase := coalesce(v_oi_unit, 0) + coalesce(v_oi_opt, 0);
    elsif v_oi_pay is not null then
      v_purchase := v_oi_pay;
    end if;
  end if;
  v_current := v_item.current_price;
  if v_purchase is not null and v_current is not null then
    v_diff := v_current - v_purchase;
    v_dir := case when v_diff > 0 then 'UP' when v_diff < 0 then 'DOWN' else 'SAME' end;
  end if;

  return jsonb_build_object(
    'ok', true,
    'serial', jsonb_build_object(
      'serial_no', v_serial.serial_no, 'sku', v_serial.sku, 'status', v_serial.status,
      'origin', v_serial.origin, 'received_at', v_serial.received_at,
      'label_printed_at', v_serial.label_printed_at, 'label_attached_at', v_serial.label_attached_at,
      'shipped_at', v_serial.shipped_at, 'last_order_id', v_serial.last_order_id,
      'last_shipment_id', v_serial.last_shipment_id, 'last_tracking_no', v_serial.last_tracking_no,
      'ship_count', v_serial.ship_count, 'returned_at', v_serial.returned_at,
      'sold_order_id', v_serial.sold_order_id, 'sold_order_item_id', v_serial.sold_order_item_id,
      'sold_at', v_serial.sold_at, 'sold_price', v_serial.sold_price,
      'sold_buyer_name', v_serial.sold_buyer_name, 'sold_member_id', v_serial.sold_member_id,
      'sold_receiver_name', v_serial.sold_receiver_name,
      'product_name', v_item.product_name, 'option_name', v_item.option_name,
      'display_name', coalesce(nullif(v_item.display_name, ''), v_item.product_name, v_serial.sku),
      'model', v_item.model, 'part_group', v_item.part_group,
      'image_url', v_item.image_url, 'current_price', v_item.current_price,
      'price_synced_at', v_item.price_synced_at
    ),
    'order', v_order_json,
    'price', jsonb_build_object(
      'purchase_price', v_purchase, 'current_price', v_current, 'diff', v_diff,
      'direction', v_dir, 'price_synced_at', v_item.price_synced_at
    ),
    'events', v_events,
    'queue', case when v_queue.id is null then null else jsonb_build_object(
      'id', v_queue.id, 'order_id', v_queue.order_id, 'order_item_id', v_queue.order_item_id,
      'product_name', v_queue.product_name, 'claim_code', v_queue.claim_code,
      'status', v_queue.status, 'qty', v_queue.qty, 'serial_no', v_queue.serial_no,
      'detected_at', v_queue.detected_at, 'note', v_queue.note
    ) end
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_unpair_shipment(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
  v_link record;
  v_ids text[] := '{}'::text[];
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '무송장 출고 완료된 묶음은 짝짓기를 해제할 수 없습니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'DISPATCH_PENDING')
     or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '발송처리된 묶음은 짝짓기를 해제할 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'action', 'ALREADY', 'order_ids', '[]'::jsonb);
  end if;

  for v_link in
    select so.order_id from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
     order by so.id
  loop
    v_ids := array_append(v_ids, v_link.order_id);
  end loop;

  update public.fc_shipment_orders
     set removed_at = now(), removed_reason = 'UNPAIR'
   where shipment_id = p_shipment_id and removed_at is null;

  update public.fc_orders
     set stage = case when stage in ('PACKED', 'READY_NO_TRACKING') then 'PICKED' else stage end,
         verified_at = null, stage_updated_at = now()
   where order_id = any(v_ids) and stage in ('PACKED', 'PICKED', 'READY_NO_TRACKING')
     and upper(coalesce(paid, '')) = 'T';

  update public.fc_shipments
     set status = 'VOIDED', voided_at = coalesce(voided_at, now()),
         tracking_no = null, verified_at = null, verified_by = null, packed_at = null,
         dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
         note = trim(coalesce(note, '') || ' | 짝짓기 해제' ||
                     case when coalesce(v_ship.tracking_no, '') <> '' then ' old_tracking=' || v_ship.tracking_no else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'action', 'UNPAIRED', 'order_ids', to_jsonb(v_ids));
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_scan_serial_to_box(p_shipment_id bigint, p_serial_no text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_ship record;
  v_serial record;
  v_order record;
  v_item record;
  v_stock record;
  v_prod record;
  v_needed int;
  v_box record;
  v_remaining_items int;
  v_serial_used boolean;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  if v_serial_no = '' then
    return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드 번호가 비어 있습니다');
  end if;
  if not public.fc_serial_valid(v_serial_no) then
    return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드를 잘못 읽었습니다. 고유번호를 확인하세요: ' || v_serial_no);
  end if;

  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'box_not_open',
      'message', case when v_ship.status = 'PACKED' then '이미 출고 완료된 박스입니다' else '이 박스는 지금 스캔할 수 없습니다(' || v_ship.status || ')' end);
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  if v_serial.serial_no is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_serial_no);
  end if;
  if v_serial.status = 'SHIPPED' then
    return jsonb_build_object('ok', false, 'error', 'already_shipped',
      'message', '이미 출고된 고유번호입니다. 반품 조회에서 이력을 확인하세요: ' || v_serial_no,
      'last_order_id', v_serial.last_order_id, 'last_tracking_no', v_serial.last_tracking_no);
  end if;
  if v_serial.status = 'RESERVED' then
    if v_serial.reserved_shipment_id = p_shipment_id then
      return jsonb_build_object('ok', false, 'error', 'already_scanned', 'message', '이 박스에 이미 스캔된 고유번호입니다: ' || v_serial_no);
    end if;
    return jsonb_build_object('ok', false, 'error', 'other_box',
      'message', '다른 박스에 담긴 고유번호입니다(박스 ' || coalesce(v_serial.reserved_shipment_id::text, '?') || ')',
      'other_shipment_id', v_serial.reserved_shipment_id);
  end if;
  if v_serial.status <> 'IN_STOCK' then
    return jsonb_build_object('ok', false, 'error', 'bad_status',
      'message', '지금 상태로는 스캔할 수 없습니다(' || v_serial.status || '): ' || v_serial_no);
  end if;

  select sku, product_name, option_name, display_name into v_prod
    from public.fc_items where sku = v_serial.sku;

  -- 이 박스의 활성 주문 중 같은 SKU 이고 아직 필요 수량이 남은 주문 품목 찾기
  select oi.*, o.order_id as o_order_id
    into v_item
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
    join public.fc_order_items oi on oi.order_id = o.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and upper(coalesce(o.paid, '')) = 'T'
     and oi.sku = v_serial.sku
     and not coalesce(oi.unmapped, false)
     and oi.item_status not in ('CANCELED', 'SHIPPED')
     and greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) > oi.boxed_qty
   order by so.linked_at asc, oi.order_item_id asc
   limit 1
   for update of oi;

  if v_item.order_item_id is null then
    -- 같은 SKU 이지만 필요 수량이 이미 찼는지 구분
    select exists (
      select 1 from public.fc_shipment_orders so
       join public.fc_order_items oi on oi.order_id = so.order_id
       where so.shipment_id = p_shipment_id and so.removed_at is null
         and oi.sku = v_serial.sku and oi.item_status <> 'CANCELED'
    ) into v_serial_used;
    if v_serial_used then
      return jsonb_build_object('ok', false, 'error', 'over_scan',
        'message', '이 박스의 필요 수량을 이미 다 채운 품목입니다: ' || coalesce(nullif(v_prod.display_name, ''), v_prod.product_name, v_serial.sku));
    end if;
    return jsonb_build_object('ok', false, 'error', 'wrong_sku',
      'message', '이 박스에 없는 품목입니다(' || v_serial.sku || '). 다른 박스가 아닌지 확인하세요');
  end if;

  v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
  select * into v_order from public.fc_orders where order_id = v_item.order_id;
  select * into v_stock from public.fc_item_stock where sku = v_serial.sku for update;

  insert into public.fc_shipment_serials (shipment_id, serial_no, order_item_id, scanned_by)
  values (p_shipment_id, v_serial_no, v_item.order_item_id, v_actor);

  update public.fc_serials
     set status = 'RESERVED',
         reserved_shipment_id = p_shipment_id,
         reserved_order_item_id = v_item.order_item_id,
         reserved_at = now(),
         version = version + 1,
         updated_at = now()
   where serial_no = v_serial_no;

  insert into public.fc_serial_events (
    serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
    customer_key, customer_name, actor, note
  ) values (
    v_serial_no, 'BOX_BOUND', 'IN_STOCK', 'RESERVED', v_item.order_id, v_item.order_item_id,
    p_shipment_id, v_ship.tracking_no, v_order.merge_group_key, v_order.receiver_name,
    v_actor, '박스 스캔 바인딩'
  );

  update public.fc_item_stock
     set in_stock_qty = in_stock_qty - 1,
         boxed_qty = boxed_qty + 1,
         reserved_qty = greatest(0, reserved_qty - 1),
         version = version + 1,
         updated_at = now()
   where sku = v_serial.sku;

  update public.fc_order_items
     set boxed_qty = boxed_qty + 1,
         reserved_qty = greatest(0, reserved_qty - 1),
         updated_at = now()
   where order_item_id = v_item.order_item_id;
  perform public.fc_refresh_item_status(v_item.order_item_id);
  perform public.fc_touch_outbox(v_serial.sku, 'BOX_BOUND');

  select oi.boxed_qty,
         greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) as needed
    into v_box
    from public.fc_order_items oi where oi.order_item_id = v_item.order_item_id;

  select coalesce(sum(greatest(0, (oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) - oi.boxed_qty)), 0)
    into v_remaining_items
    from public.fc_shipment_orders so
    join public.fc_order_items oi on oi.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.item_status not in ('CANCELED', 'SHIPPED');

  return jsonb_build_object(
    'ok', true, 'serial_no', v_serial_no, 'sku', v_serial.sku,
    'display_name', coalesce(nullif(v_prod.display_name, ''), v_prod.product_name, v_serial.sku),
    'option_name', coalesce(v_prod.option_name, ''),
    'order_item_id', v_item.order_item_id,
    'boxed_qty', v_box.boxed_qty, 'needed', v_box.needed,
    'box_remaining', v_remaining_items,
    'all_boxed', v_remaining_items = 0
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_jit_issue(p_shipment_id bigint, p_order_item_id text, p_qty integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_qty int := coalesce(p_qty, 0);
  v_ship record;
  v_item record;
  v_order record;
  v_stock record;
  v_needed int;
  v_remaining int;
  v_ok_item int := 0;
  v_receipt_id bigint;
  v_serial text;
  v_serials text[] := '{}'::text[];
  v_box record;
  i int;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  if v_qty < 1 or v_qty > 100 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '즉석 발급 수량은 1~100 사이여야 합니다');
  end if;

  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'box_not_open', 'message', 'OPEN 상태의 박스에서만 즉석 발급할 수 있습니다');
  end if;

  select * into v_item from public.fc_order_items where order_item_id = p_order_item_id for update;
  if v_item.order_item_id is null or v_item.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문 품목을 찾을 수 없습니다');
  end if;
  if not exists (
    select 1 from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.order_id = v_item.order_id and so.removed_at is null
  ) then
    return jsonb_build_object('ok', false, 'error', 'not_in_box', 'message', '이 박스에 연결된 주문 품목이 아닙니다');
  end if;
  select * into v_order from public.fc_orders where order_id = v_item.order_id;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다: ' || v_item.order_id);
  end if;
  v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
  v_remaining := v_needed - v_item.boxed_qty;
  if v_remaining <= 0 then
    return jsonb_build_object('ok', false, 'error', 'over_scan', 'message', '이미 필요한 수량을 다 채웠습니다');
  end if;
  if v_qty > v_remaining then
    return jsonb_build_object('ok', false, 'error', 'over_scan', 'message', '남은 필요 수량은 ' || v_remaining || '개입니다');
  end if;

  select * into v_stock from public.fc_item_stock where sku = v_item.sku for update;
  if v_stock.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목 재고 행이 없습니다');
  end if;
  if v_stock.unlabeled_qty < v_qty then
    return jsonb_build_object('ok', false, 'error', 'insufficient_unlabeled',
      'message', '미부착 재고가 부족합니다(남은 ' || v_stock.unlabeled_qty || '개)');
  end if;

  insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
  values ('JIT', v_item.sku, v_qty, '출고분 즉석 발급', v_actor, v_item.order_id)
  returning id into v_receipt_id;

  for i in 1..v_qty loop
    v_serial := public.fc_next_serial();
    insert into public.fc_serials (
      serial_no, sku, status, origin, receipt_id, reserved_shipment_id, reserved_order_item_id, reserved_at
    ) values (
      v_serial, v_item.sku, 'RESERVED', 'JIT', v_receipt_id, p_shipment_id, p_order_item_id, now()
    );
    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
      customer_key, customer_name, actor, note, payload
    ) values (
      v_serial, 'JIT_ISSUED', null, 'RESERVED', v_item.order_id, p_order_item_id, p_shipment_id,
      v_ship.tracking_no, v_order.merge_group_key, v_order.receiver_name, v_actor, '출고분 즉석 발급',
      jsonb_build_object('receipt_id', v_receipt_id)
    );
    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
      customer_key, customer_name, actor, note
    ) values (
      v_serial, 'BOX_BOUND', 'RESERVED', 'RESERVED', v_item.order_id, p_order_item_id, p_shipment_id,
      v_ship.tracking_no, v_order.merge_group_key, v_order.receiver_name, v_actor, '즉석 발급 후 박스 바인딩'
    );
    insert into public.fc_shipment_serials (shipment_id, serial_no, order_item_id, scanned_by)
    values (p_shipment_id, v_serial, p_order_item_id, v_actor);
    v_serials := array_append(v_serials, v_serial);
  end loop;

  update public.fc_item_stock
     set unlabeled_qty = unlabeled_qty - v_qty,
         boxed_qty = boxed_qty + v_qty,
         reserved_qty = greatest(0, reserved_qty - v_qty),
         version = version + 1,
         updated_at = now()
   where sku = v_item.sku;

  update public.fc_order_items
     set boxed_qty = boxed_qty + v_qty,
         reserved_qty = greatest(0, reserved_qty - v_qty),
         updated_at = now()
   where order_item_id = p_order_item_id;
  perform public.fc_refresh_item_status(p_order_item_id);

  perform public.fc_touch_outbox(v_item.sku, 'JIT_ISSUE');

  select oi.boxed_qty,
         greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) as needed
    into v_box
    from public.fc_order_items oi where oi.order_item_id = p_order_item_id;

  return jsonb_build_object(
    'ok', true, 'serials', to_jsonb(v_serials), 'qty', v_qty,
    'order_item_id', p_order_item_id, 'sku', v_item.sku,
    'boxed_qty', v_box.boxed_qty, 'needed', v_box.needed
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_finalize_shipped_order(p_order_id text, p_tracking text DEFAULT ''::text, p_actor text DEFAULT 'server:dispatch'::text, p_cafe24_status text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_item record;
  v_ser record;
  v_stock record;
  v_needed int;
  v_ser_cnt int;
  v_non int;
  v_take_u int;
  v_take_i int;
  v_now timestamptz := now();
begin
  -- v2.9.6: 입금 전 주문은 발송 확정하지 않는다
  if exists (select 1 from public.fc_orders o
              where o.order_id = p_order_id and upper(coalesce(o.paid, '')) <> 'T') then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다: ' || p_order_id);
  end if;
  for v_item in
    select * from public.fc_order_items
     where order_id = p_order_id
     order by order_item_id
     for update
  loop
    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    if v_item.item_status = 'SHIPPED' or v_needed = 0 then
      continue;
    end if;
    v_ser_cnt := 0;

    -- 1차 피킹에서 바인딩된 시리얼
    for v_ser in
      select ps.id, ps.serial_no
        from public.fc_pick_serials ps
        join public.fc_serials s on s.serial_no = ps.serial_no
       where ps.order_item_id = v_item.order_item_id
         and ps.released_at is null
         and s.status = 'RESERVED'
       for update of ps, s
    loop
      update public.fc_serials
         set status = 'SHIPPED', shipped_at = v_now,
             last_order_id = p_order_id, last_tracking_no = nullif(p_tracking, ''),
             ship_count = coalesce(ship_count, 0) + 1,
             reserved_shipment_id = null, reserved_order_item_id = null, reserved_at = null,
             version = version + 1, updated_at = v_now
       where serial_no = v_ser.serial_no;
      insert into public.fc_serial_events (
        serial_no, event_type, from_status, to_status, order_id, order_item_id, tracking_no, actor, note
      ) values (
        v_ser.serial_no, 'SHIPPED', 'RESERVED', 'SHIPPED', p_order_id, v_item.order_item_id,
        nullif(p_tracking, ''), p_actor, '출고 확정 (v2)'
      );
      update public.fc_item_stock
         set boxed_qty = greatest(0, boxed_qty - 1), version = version + 1, updated_at = v_now
       where sku = v_item.sku;
      update public.fc_pick_serials
         set released_at = v_now, release_reason = 'SHIPPED'
       where id = v_ser.id and released_at is null;
      v_ser_cnt := v_ser_cnt + 1;
    end loop;

    -- v1 박스 바인딩(fc_shipment_serials)이 남아 있는 경우도 함께 확정
    for v_ser in
      select ss.id, ss.serial_no
        from public.fc_shipment_serials ss
        join public.fc_serials s on s.serial_no = ss.serial_no
       where ss.order_item_id = v_item.order_item_id
         and ss.released_at is null
         and s.status = 'RESERVED'
       for update of ss, s
    loop
      update public.fc_serials
         set status = 'SHIPPED', shipped_at = v_now,
             last_shipment_id = (select shipment_id from public.fc_shipment_serials where id = v_ser.id),
             last_order_id = p_order_id, last_tracking_no = nullif(p_tracking, ''),
             ship_count = coalesce(ship_count, 0) + 1,
             reserved_shipment_id = null, reserved_order_item_id = null, reserved_at = null,
             version = version + 1, updated_at = v_now
       where serial_no = v_ser.serial_no;
      insert into public.fc_serial_events (
        serial_no, event_type, from_status, to_status, order_id, order_item_id, tracking_no, actor, note
      ) values (
        v_ser.serial_no, 'SHIPPED', 'RESERVED', 'SHIPPED', p_order_id, v_item.order_item_id,
        nullif(p_tracking, ''), p_actor, '출고 확정 (v2)'
      );
      update public.fc_item_stock
         set boxed_qty = greatest(0, boxed_qty - 1), version = version + 1, updated_at = v_now
       where sku = v_item.sku;
      v_ser_cnt := v_ser_cnt + 1;
    end loop;

    -- 시리얼 없이 수량으로 피킹한 몫: 미부착 → 창고 순으로 차감, 예약 해제
    v_non := greatest(0, v_needed - v_ser_cnt);
    if v_non > 0 and v_item.sku is not null then
      select * into v_stock from public.fc_item_stock where sku = v_item.sku for update;
      if v_stock.sku is not null then
        v_take_u := least(v_stock.unlabeled_qty, v_non);
        v_take_i := least(v_stock.in_stock_qty, v_non - v_take_u);
        update public.fc_item_stock
           set unlabeled_qty = unlabeled_qty - v_take_u,
               in_stock_qty = in_stock_qty - v_take_i,
               reserved_qty = greatest(0, reserved_qty - v_non),
               version = version + 1,
               updated_at = v_now
         where sku = v_item.sku;
        perform public.fc_touch_outbox(v_item.sku, 'SHIPPED_V2');
      end if;
    end if;

    update public.fc_order_items
       set shipped_qty = greatest(ordered_qty - canceled_qty, shipped_qty),
           picked_qty = greatest(picked_qty, v_needed),
           reserved_qty = 0,
           shortage_qty = 0,
           boxed_qty = 0,
           item_status = 'SHIPPED',
           cafe24_item_status = coalesce(p_cafe24_status, cafe24_item_status),
           updated_at = v_now
     where order_item_id = v_item.order_item_id;
  end loop;

  update public.fc_orders
     set stage = case when stage = 'CLOSED' then 'CLOSED' else 'SHIPPED' end,
         verified_at = coalesce(verified_at, v_now),
         stage_updated_at = v_now
   where order_id = p_order_id;

  return jsonb_build_object('ok', true, 'order_id', p_order_id);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_trg_auto_pair_after_picked()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if new.stage = 'PICKED' and old.stage is distinct from 'PICKED'
     and upper(coalesce(new.paid, '')) = 'T'
     and not coalesce(new.canceled, false) and not coalesce(new.auto_pair_opt_out, false) then
    begin
      perform public.fc_auto_pair_order(new.order_id);
    exception when others then
      raise warning 'fc_auto_pair_order failed for %: %', new.order_id, sqlerrm;
    end;
  end if;
  return new;
end;
$function$;

-- ---------------------------------------------------------------------
-- 4. RLS — authenticated SELECT(fc_orders) 에서 입금 전 주문 행 자체를 숨긴다
--    (앱 직접 조회·실시간 구독 포함 모든 고객 화면 경로 차단. postgres/bypassrls 서버 수집·RPC 는 영향 없음)
-- ---------------------------------------------------------------------
alter policy fc_read on public.fc_orders to authenticated
  using (public.wms_is_active_user() and upper(coalesce(paid, '')) = 'T');

comment on function public.fc_apply_order_state(text, text, boolean, boolean) is 'v2.9.6: 입금 전(paid<>T) 주문은 상태 반영 없음(UNPAID). 흔적 없는 입금 전 취소는 system:unpaid_cancel 로 자동 확인 — 알림 없음. 흔적 있는 입금 전 취소는 보호(확인 대기 유지)';
