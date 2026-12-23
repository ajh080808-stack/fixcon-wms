-- =====================================================================
-- 009_fixcon_v2_four_tabs_dispatch.sql — 픽스콘 출고센터 v2.9.0 (멱등)
--   ① 4탭 상태 머신: 신규·피킹(NEW/PICKING) → 상품 포장(PICKED) → 발송 대기(PACKED · READY_NO_TRACKING)
--      → 완료·발송내역(SHIPPED · CLOSED · CANCELED)
--   ② 새 상태 READY_NO_TRACKING — 상품 포장의 [무송장 포장 완료]:
--      · fc_shipment_ready_no_tracking(bigint): 묶음 전체를 READY_NO_TRACKING 으로 (재고·시리얼 확정 없음)
--      · fc_order_ready_no_tracking(text): 단건(활성 묶음 없음)도 묶음을 만들어 READY_NO_TRACKING 으로
--      · fc_shipment_outbound(bigint, text, text): 발송 대기에서 선택한 실제 출고 방식(handoff_method)을
--        기록하고 [출고 완료] → MANUAL_SHIPPED · 주문 SHIPPED/MANUAL_NO_TRACKING · 묶음/링크 유지
--   ③ [상품 포장으로 되돌리기]·[+ 주문 추가 합치기]·[이 주문 빼기]·송장 변경·검수 초기화가
--      READY_NO_TRACKING 에서도 동작하도록 fc_reset_shipment_verification/fc_shipment_mutable/
--      fc_remove_order_from_shipment/fc_recompute_shipment 등을 확장
--   ④ fc_shipments.handoff_method/handoff_note/handoff_at/handoff_by 컬럼 + 값 체크
--   ⑤ fc_dispatch_jobs.confirmed_at/confirmed_by 컬럼 — 웹앱 2단계 확인(confirmed=true) 승인 기록(서버가 기록)
--   안전: 기존 라이브 데이터 변경·삭제 없음(제약·컬럼·함수만). 기존 OPEN/PACKED/SHIPPED/MANUAL_SHIPPED/VOIDED
--   동작은 그대로 유지(멱등, 여러 번 실행 OK). 기존 v2.8 무송장 즉시 출고 RPC(fc_shipment_manual_ship·
--   fc_order_manual_ship)는 하위 호환을 위해 남겨 둔다(새 웹앱은 두 단계 RPC 만 사용).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 스키마 — 새 상태 READY_NO_TRACKING · 출고 방식(handoff) · 발송처리 확인 기록
-- ---------------------------------------------------------------------
alter table public.fc_orders drop constraint if exists fc_orders_stage_chk;
alter table public.fc_orders add constraint fc_orders_stage_chk
  check (stage = any (array['NEW','PICKING','PICKED','PACKED','READY_NO_TRACKING','SHIPPED','CLOSED','CANCELED']::text[]));

alter table public.fc_shipments drop constraint if exists fc_shipments_status_check;
alter table public.fc_shipments add constraint fc_shipments_status_check
  check (status = any (array['OPEN','PACKED','READY_NO_TRACKING','DISPATCH_PENDING','DISPATCHED','PARTIAL_DISPATCHED','MANUAL_SHIPPED','VOIDED']::text[]));

alter table public.fc_shipments add column if not exists handoff_method text;
alter table public.fc_shipments add column if not exists handoff_note text;
alter table public.fc_shipments add column if not exists handoff_at timestamptz;
alter table public.fc_shipments add column if not exists handoff_by text;

alter table public.fc_shipments drop constraint if exists fc_shipments_handoff_method_chk;
alter table public.fc_shipments add constraint fc_shipments_handoff_method_chk
  check (handoff_method is null or handoff_method in ('VISIT','QUICK','FIXCON','OTHER'));

alter table public.fc_dispatch_jobs add column if not exists confirmed_at timestamptz;
alter table public.fc_dispatch_jobs add column if not exists confirmed_by text;

comment on column public.fc_orders.stage is 'v2.9: NEW·PICKING(신규·피킹) / PICKED(상품 포장) / PACKED·READY_NO_TRACKING(발송 대기) / SHIPPED·CLOSED·CANCELED(완료·발송내역)';
comment on column public.fc_shipments.status is 'v2.9: OPEN(상품 포장) / PACKED(검수 완료·발송 대기) / READY_NO_TRACKING(무송장 포장 완료·발송 대기) / DISPATCH_PENDING·DISPATCHED·PARTIAL_DISPATCHED / MANUAL_SHIPPED / VOIDED';
comment on column public.fc_shipments.handoff_method is 'v2.9 무송장 출고 완료 시 사람이 고른 실제 출고 방식: VISIT(방문 수령)/QUICK(퀵배송)/FIXCON(픽스콘 자체배송)/OTHER(기타)';
comment on column public.fc_shipments.handoff_note is 'v2.9 무송장 출고 방식 메모(기타 등, 선택)';
comment on column public.fc_shipments.handoff_at is 'v2.9 무송장 출고 완료 처리 시각';
comment on column public.fc_shipments.handoff_by is 'v2.9 무송장 출고 완료 처리자';
comment on column public.fc_dispatch_jobs.confirmed_at is 'v2.9 웹앱 2단계 확인 모달([확인 후 실제 카페24 전송]) 승인 시각 — 승인 없는 잡은 실제 전송하지 않는다';
comment on column public.fc_dispatch_jobs.confirmed_by is 'v2.9 확인 모달 승인 운영자(로그인 이메일)';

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
     and o.order_id = so.order_id and o.stage in ('PACKED', 'READY_NO_TRACKING');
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
     and not coalesce(o.canceled, false);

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
       and o.stage in ('PICKED', 'PACKED');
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

CREATE OR REPLACE FUNCTION public.fc_shipment_mutable(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
begin
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id;
  if v_ship.shipment_id is null then
    return jsonb_build_object('mutable', false, 'reason', 'not_found');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('mutable', false, 'reason', 'voided');
  end if;
  if v_ship.status not in ('OPEN', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('mutable', false, 'reason', 'dispatched');
  end if;
  if coalesce(v_ship.dispatch_status, 'NONE') in ('PENDING', 'SENT', 'PARTIAL') then
    return jsonb_build_object('mutable', false, 'reason', 'dispatched');
  end if;
  if coalesce(v_ship.tracking_no, '') <> ''
     and exists (select 1 from public.fc_dispatched_trackings t where t.tracking_no = v_ship.tracking_no) then
    return jsonb_build_object('mutable', false, 'reason', 'dispatched');
  end if;
  -- 실제 발송 확정(SENT/ALREADY_SENT) 또는 진행 중(PENDING/SENDING) 잡 항목. DRY_RUN SKIPPED 는 제외
  if exists (
    select 1
      from public.fc_dispatch_job_items i
      join public.fc_dispatch_jobs j on j.job_id = i.job_id
     where i.shipment_id = p_shipment_id
       and (
         i.status in ('SENT', 'ALREADY_SENT')
         or (i.status in ('PENDING', 'SENDING') and j.status in ('QUEUED', 'RUNNING'))
       )
  ) then
    return jsonb_build_object('mutable', false, 'reason', 'dispatched');
  end if;
  if exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_orders o on o.order_id = so.order_id
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and (o.stage in ('SHIPPED', 'CLOSED') or upper(coalesce(o.cafe24_status, '')) in ('N30', 'N40', 'N50'))
  ) then
    return jsonb_build_object('mutable', false, 'reason', 'dispatched');
  end if;
  return jsonb_build_object('mutable', true, 'reason', 'ok');
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_remove_order_from_shipment(p_shipment_id bigint, p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_mut jsonb;
  v_order record;
  v_link record;
  v_remaining int := 0;
  v_prev_status text;
  v_after record;
  v_was_verified boolean := false;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  v_mut := public.fc_shipment_mutable(p_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음에서는 주문을 뺄 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음에서 주문을 뺄 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  select * into v_link from public.fc_shipment_orders
   where shipment_id = p_shipment_id and order_id = p_order_id and removed_at is null
   order by id desc limit 1 for update;
  if v_link.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_linked', 'message', '이 주문서는 이 묶음에 없습니다');
  end if;
  if v_order.stage not in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage',
      'message', '발송 대기·검수 완료 상태 주문서만 뺄 수 있습니다 (현재 ' || coalesce(v_order.stage, '') || ')');
  end if;

  v_prev_status := v_ship.status;
  v_was_verified := v_link.verified_at is not null or v_order.stage in ('PACKED', 'READY_NO_TRACKING') or v_ship.verified_at is not null;

  update public.fc_shipment_orders
     set removed_at = now(), removed_reason = 'MANUAL_SPLIT', verified_at = null, verified_by = null
   where id = v_link.id;
  update public.fc_orders
     set stage = 'PICKED', verified_at = null, stage_updated_at = now()
   where order_id = p_order_id and stage in ('PACKED', 'PICKED', 'READY_NO_TRACKING');

  select count(*) into v_remaining
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null;
  if v_remaining > 0 then
    if v_prev_status in ('PACKED', 'READY_NO_TRACKING') or v_was_verified then
      perform public.fc_reset_shipment_verification(p_shipment_id);
    end if;
    perform public.fc_recompute_shipment(p_shipment_id);
  else
    perform public.fc_recompute_shipment(p_shipment_id);
  end if;
  select status, coalesce(tracking_no, '') as tracking_no into v_after
    from public.fc_shipments where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'order_id', p_order_id,
    'shipment_status', v_after.status, 'tracking_no', nullif(v_after.tracking_no, ''),
    'remaining_orders', v_remaining, 'reset_verification', v_remaining > 0,
    'prev_status', v_prev_status);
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
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false);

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

CREATE OR REPLACE FUNCTION public.fc_cancel_ack(p_order_id text, p_expected_cancel_sig text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_item record;
  v_pick record;
  v_serial record;
  v_needed int;
  v_excess int;
  v_remaining int := 0;
  v_released int := 0;
  v_cleared int := 0;
  v_pp jsonb;
  v_ship_id bigint;
  v_ship record;
  v_link_id bigint;
  v_prev_status text := '';
  v_remaining_orders int := 0;
  v_remaining_ids jsonb := '[]'::jsonb;
  v_after_status text := '';
  v_after_track text := '';
  v_pull boolean := false;
  v_reverted boolean := false;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;

  -- 잠금 순서: 묶음 → 주문
  select coalesce(o.cancel_shipment_id,
                  (select so.shipment_id from public.fc_shipment_orders so
                    where so.order_id = o.order_id
                    order by (so.removed_at is null) desc, so.removed_at desc nulls first, so.id desc
                    limit 1))
    into v_ship_id
    from public.fc_orders o where o.order_id = v_oid;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id for update;
  else
    select * into v_ship from public.fc_shipments where false;
  end if;

  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if coalesce(v_order.cancel_kind, '') = '' then
    return jsonb_build_object('ok', true, 'order_id', v_oid, 'action', 'NOOP', 'stage', v_order.stage);
  end if;
  if v_order.cancel_ack_at is not null then
    return jsonb_build_object('ok', true, 'order_id', v_oid, 'action', 'ALREADY', 'stage', v_order.stage,
                              'cancel_kind', v_order.cancel_kind, 'cancel_ack_at', v_order.cancel_ack_at,
                              'cancel_ack_by', v_order.cancel_ack_by);
  end if;
  if p_expected_cancel_sig is not null and coalesce(v_order.cancel_sig, '') is distinct from p_expected_cancel_sig then
    return jsonb_build_object('ok', false, 'error', 'cancel_sig_changed_reload',
      'message', '그 사이 카페24에서 추가 취소가 감지됐습니다. 화면을 새로고침한 뒤 다시 확인하세요');
  end if;
  v_ship_id := coalesce(v_order.cancel_shipment_id, v_ship_id, v_order.cancel_shipment_id);
  if v_ship_id is not null and v_ship.shipment_id is null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id for update;
  end if;
  v_prev_status := coalesce(v_ship.status, '');
  v_pull := (v_order.cancel_from_stage in ('PACKED', 'READY_NO_TRACKING')) or (v_prev_status in ('PACKED', 'READY_NO_TRACKING'));

  if v_order.cancel_kind = 'FULL' then
    -- 1) 1차 피킹 시리얼 회수
    for v_pick in
      select ps.* from public.fc_pick_serials ps
       where ps.order_id = v_order.order_id and ps.released_at is null
       order by ps.id
       for update of ps
    loop
      select * into v_serial from public.fc_serials where serial_no = v_pick.serial_no for update;
      update public.fc_pick_serials
         set released_at = now(), release_reason = 'CANCEL_ACK', unpick_requested = false
       where id = v_pick.id;
      if v_serial.status = 'RESERVED' then
        v_pp := public.fc_preprinted_restore(v_pick.serial_no, 'UNPICK_CONFIRMED', v_order.order_id, v_pick.order_item_id, v_actor, '취소 확인 — 1차 피킹 실물 회수');
        if not coalesce((v_pp->>'preprinted')::boolean, false) then
          update public.fc_serials
             set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
                 sold_order_id = null, sold_order_item_id = null, sold_at = null, sold_price = null,
                 sold_buyer_name = null, sold_member_id = null, sold_receiver_name = null,
                 version = version + 1, updated_at = now()
           where serial_no = v_pick.serial_no;
          insert into public.fc_serial_events (
            serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
          ) values (
            v_pick.serial_no, 'UNPICK_CONFIRMED', 'RESERVED', 'IN_STOCK', v_order.order_id,
            v_pick.order_item_id, v_actor, '취소 확인 — 1차 피킹 실물 회수'
          );
          update public.fc_item_stock
             set boxed_qty = greatest(0, boxed_qty - 1), in_stock_qty = in_stock_qty + 1,
                 version = version + 1, updated_at = now()
           where sku = v_pick.sku;
          perform public.fc_touch_outbox(v_pick.sku, 'CANCEL_ACK');
        end if;
        update public.fc_order_items
           set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
         where order_item_id = v_pick.order_item_id;
        v_released := v_released + 1;
      end if;
    end loop;

    -- 2) 시리얼 없는 피킹분(수동 확인·품목코드 스캔)은 수량만 정리
    for v_item in
      select * from public.fc_order_items where order_id = v_order.order_id for update
    loop
      if v_item.item_status = 'SHIPPED' then
        continue;
      end if;
      if v_item.picked_qty > 0 or coalesce(v_item.manual_picked_qty, 0) > 0
         or v_item.boxed_qty > 0 or v_item.reserved_qty > 0 then
        v_cleared := v_cleared + coalesce(v_item.manual_picked_qty, 0);
        update public.fc_order_items
           set picked_qty = 0, manual_picked_qty = 0, boxed_qty = 0, reserved_qty = 0, updated_at = now()
         where order_item_id = v_item.order_item_id;
        perform public.fc_refresh_item_status(v_item.order_item_id);
      end if;
    end loop;

    -- 3) 이 주문의 활성 링크 정리(이미 fc_release_order 가 뺐을 수 있음)
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'ORDER_CANCELED'),
           verified_at = null, verified_by = null
     where order_id = v_order.order_id and removed_at is null;

    -- 4) 남은 주문이 있으면 검수 초기화 + [발송 대기] 복귀, 없으면 VOIDED·송장 해제
    if v_ship_id is not null and v_ship.shipment_id is not null then
      select count(*), coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb)
        into v_remaining_orders, v_remaining_ids
        from public.fc_shipment_orders so
        join public.fc_orders o on o.order_id = so.order_id
       where so.shipment_id = v_ship_id and so.removed_at is null and not coalesce(o.canceled, false);
      if v_remaining_orders > 0 then
        if v_ship.status in ('OPEN', 'PACKED', 'READY_NO_TRACKING') then
          perform public.fc_reset_shipment_verification(v_ship_id);
        end if;
        perform public.fc_recompute_shipment(v_ship_id);
        select status, coalesce(tracking_no, '') into v_after_status, v_after_track
          from public.fc_shipments where shipment_id = v_ship_id;
        v_reverted := (v_after_status = 'OPEN');
      else
        perform public.fc_recompute_shipment(v_ship_id);
        select status, coalesce(tracking_no, '') into v_after_status, v_after_track
          from public.fc_shipments where shipment_id = v_ship_id;
      end if;
      update public.fc_shipments
         set note = trim(coalesce(note, '') || ' | 취소 확인(' || v_order.order_id || ')'),
             updated_at = now()
       where shipment_id = v_ship_id and status <> 'VOIDED';
    end if;

    update public.fc_orders
       set canceled = true, stage = 'CANCELED', closed_at = coalesce(closed_at, now()),
           cancel_ack_at = now(), cancel_ack_by = v_actor,
           cancel_shipment_id = coalesce(cancel_shipment_id, v_ship_id),
           stage_updated_at = now()
     where order_id = v_order.order_id;

    return jsonb_build_object('ok', true, 'order_id', v_order.order_id, 'action', 'ACKED',
                              'cancel_kind', 'FULL', 'stage', 'CANCELED',
                              'released_serials', v_released, 'cleared_manual', v_cleared,
                              'cancel_ack_by', v_actor,
                              'shipment_id', v_ship_id, 'shipment_status', nullif(v_after_status, ''),
                              'tracking_no', nullif(coalesce(v_after_track, ''), ''),
                              'remaining_orders', v_remaining_orders, 'remaining_order_ids', v_remaining_ids,
                              'pull_from_box', v_pull, 'reverted_to_ready', v_reverted);
  end if;

  -- PARTIAL
  for v_item in
    select * from public.fc_order_items
     where order_id = v_order.order_id and item_status not in ('CANCELED', 'SHIPPED')
     order by order_item_id
     for update
  loop
    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    v_excess := greatest(0, v_item.picked_qty - v_needed);
    if v_excess > 0 then
      for v_pick in
        select ps.* from public.fc_pick_serials ps
         where ps.order_item_id = v_item.order_item_id and ps.released_at is null
         order by (ps.unpick_requested) desc, ps.scanned_at desc, ps.id desc
         limit v_excess
         for update of ps
      loop
        select * into v_serial from public.fc_serials where serial_no = v_pick.serial_no for update;
        update public.fc_pick_serials
           set released_at = now(), release_reason = 'CANCEL_ACK', unpick_requested = false
         where id = v_pick.id;
        if v_serial.status = 'RESERVED' then
          v_pp := public.fc_preprinted_restore(v_pick.serial_no, 'UNPICK_CONFIRMED', v_order.order_id, v_pick.order_item_id, v_actor, '부분 취소 확인 — 초과 피킹분 회수');
          if not coalesce((v_pp->>'preprinted')::boolean, false) then
            update public.fc_serials
               set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
                   sold_order_id = null, sold_order_item_id = null, sold_at = null, sold_price = null,
                   sold_buyer_name = null, sold_member_id = null, sold_receiver_name = null,
                   version = version + 1, updated_at = now()
             where serial_no = v_pick.serial_no;
            insert into public.fc_serial_events (
              serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
            ) values (
              v_pick.serial_no, 'UNPICK_CONFIRMED', 'RESERVED', 'IN_STOCK', v_order.order_id,
              v_pick.order_item_id, v_actor, '부분 취소 확인 — 초과 피킹분 회수'
            );
            update public.fc_item_stock
               set boxed_qty = greatest(0, boxed_qty - 1), in_stock_qty = in_stock_qty + 1,
                   version = version + 1, updated_at = now()
             where sku = v_pick.sku;
            perform public.fc_touch_outbox(v_pick.sku, 'CANCEL_ACK');
          end if;
          update public.fc_order_items
             set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
           where order_item_id = v_item.order_item_id;
          v_released := v_released + 1;
          v_excess := v_excess - 1;
        end if;
      end loop;
      if v_excess > 0 then
        v_cleared := v_cleared + least(coalesce(v_item.manual_picked_qty, 0), v_excess);
        update public.fc_order_items
           set manual_picked_qty = greatest(0, manual_picked_qty - v_excess),
               picked_qty = greatest(0, picked_qty - v_excess),
               updated_at = now()
         where order_item_id = v_item.order_item_id;
      end if;
      perform public.fc_refresh_item_status(v_item.order_item_id);
    end if;
  end loop;

  select coalesce(sum(greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty - oi.picked_qty)), 0)
    into v_remaining
    from public.fc_order_items oi
   where oi.order_id = v_order.order_id and oi.item_status not in ('CANCELED', 'SHIPPED');

  -- 이 주문의 활성 링크(아직 있으면)
  select so.id into v_link_id
    from public.fc_shipment_orders so
   where so.order_id = v_order.order_id and so.removed_at is null
   order by so.id desc limit 1;
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = v_order.order_id and so.removed_at is null
   order by so.id desc limit 1;
  v_ship_id := coalesce(v_ship_id, v_order.cancel_shipment_id);
  if v_ship_id is not null and (v_ship.shipment_id is null or v_ship.shipment_id <> v_ship_id) then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id for update;
  end if;
  v_prev_status := coalesce(v_ship.status, v_prev_status);
  v_pull := v_pull or (v_prev_status in ('PACKED', 'READY_NO_TRACKING')) or (v_released > 0) or (v_cleared > 0);

  if v_remaining = 0 then
    if v_order.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then
      update public.fc_orders
         set stage = 'PICKED', picked_at = coalesce(picked_at, now()), verified_at = null, stage_updated_at = now()
       where order_id = v_order.order_id;
    end if;
    if v_ship_id is not null and v_ship.shipment_id is not null then
      -- 묶음 전체(같은 송장을 쓰는 다른 주문 포함) 검수 초기화 → OPEN/PICKED
      perform public.fc_reset_shipment_verification(v_ship_id);
      perform public.fc_recompute_shipment(v_ship_id);
    end if;
  else
    -- 피킹이 부족해 다시 피킹해야 하는 주문은 묶음에서 빼고 PICKING 으로 내린다
    if v_order.stage in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
      update public.fc_orders
         set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
       where order_id = v_order.order_id;
    end if;
    if v_link_id is not null then
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = 'DEMOTED_TO_PICKING',
             verified_at = null, verified_by = null
       where id = v_link_id;
    end if;
    if v_ship_id is not null and v_ship.shipment_id is not null then
      if v_ship.status in ('OPEN', 'PACKED', 'READY_NO_TRACKING') then
        perform public.fc_reset_shipment_verification(v_ship_id);
      end if;
      perform public.fc_recompute_shipment(v_ship_id);
    end if;
  end if;

  update public.fc_orders
     set cancel_ack_at = now(), cancel_ack_by = v_actor,
         cancel_shipment_id = coalesce(cancel_shipment_id, v_ship_id),
         stage_updated_at = now()
   where order_id = v_order.order_id;

  if v_remaining = 0 then
    perform public.fc_auto_pair_order(v_order.order_id);
  end if;

  if v_ship_id is not null then
    select status, coalesce(tracking_no, '') into v_after_status, v_after_track
      from public.fc_shipments where shipment_id = v_ship_id;
    if v_after_status is not null and v_after_status <> 'VOIDED' then
      update public.fc_shipments
         set note = trim(coalesce(note, '') || ' | 부분 취소 확인(' || v_order.order_id || ')'),
             updated_at = now()
       where shipment_id = v_ship_id;
    end if;
    select count(*), coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb)
      into v_remaining_orders, v_remaining_ids
      from public.fc_shipment_orders so
     where so.shipment_id = v_ship_id and so.removed_at is null;
    v_reverted := (v_after_status = 'OPEN');
  end if;

  return jsonb_build_object('ok', true, 'order_id', v_order.order_id, 'action', 'ACKED',
                            'cancel_kind', 'PARTIAL',
                            'stage', case when v_remaining = 0 then 'PICKED' else 'PICKING' end,
                            'remaining', v_remaining, 'released_serials', v_released,
                            'cleared_manual', v_cleared, 'cancel_ack_by', v_actor,
                            'shipment_id', v_ship_id,
                            'shipment_status', nullif(v_after_status, ''),
                            'tracking_no', nullif(coalesce(v_after_track, ''), ''),
                            'remaining_orders', v_remaining_orders, 'remaining_order_ids', v_remaining_ids,
                            'pull_from_box', v_pull, 'reverted_to_ready', v_reverted);
end;
$function$;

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

    select (cancel_ack_at is null) into v_unacked from public.fc_orders where order_id = p_order_id;
    return jsonb_build_object('ok', true, 'action', 'CANCELED', 'stage', 'CANCELED',
                              'cancel_kind', 'FULL', 'cancel_unacked', coalesce(v_unacked, false),
                              'cancel_shipment_id', v_ship_before);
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

CREATE OR REPLACE FUNCTION public.fc_release_order(p_order_id text, p_reason text DEFAULT ''::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := coalesce(nullif(p_reason, ''), 'server:release');
  v_order record;
  v_item record;
  v_stock record;
  v_needed int;
  v_target_res int;
  v_drop int;
  v_excess int;
  v_ser record;
  v_unpick text[] := '{}'::text[];
  v_voided jsonb := '[]'::jsonb;
  v_ship record;
  v_remaining_orders int;
begin
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  for v_item in
    select * from public.fc_order_items
     where order_id = p_order_id and sku is not null
     order by order_item_id
     for update
  loop
    if v_item.item_status = 'SHIPPED' then
      continue; -- 출고 확정된 줄은 손대지 않는다(반품·회수 흐름으로 처리)
    end if;
    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    v_target_res := greatest(0, v_needed - v_item.boxed_qty);
    v_drop := v_item.reserved_qty - v_target_res;

    if v_drop > 0 then
      update public.fc_item_stock
         set reserved_qty = greatest(0, reserved_qty - v_drop),
             version = version + 1,
             updated_at = now()
       where sku = v_item.sku;
      update public.fc_order_items
         set reserved_qty = v_target_res,
             shortage_qty = greatest(0, shortage_qty - v_drop),
             updated_at = now()
       where order_item_id = v_item.order_item_id;
      perform public.fc_refresh_item_status(v_item.order_item_id);
      perform public.fc_touch_outbox(v_item.sku, 'RELEASE');
    end if;

    -- 박스에 이미 스캔된 수량이 남은 필요 수량을 넘으면 '박스에서 빼세요'(UNPICK_REQUESTED)
    v_excess := v_item.boxed_qty - v_needed;
    if v_excess > 0 then
      for v_ser in
        select ss.id, ss.serial_no, ss.shipment_id
          from public.fc_shipment_serials ss
         where ss.order_item_id = v_item.order_item_id
           and ss.released_at is null
           and not ss.unpick_requested
         order by ss.scanned_at desc
         limit v_excess
         for update
      loop
        update public.fc_shipment_serials
           set unpick_requested = true, unpick_requested_at = now()
         where id = v_ser.id;
        insert into public.fc_serial_events (
          serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id,
          customer_key, customer_name, actor, note
        ) values (
          v_ser.serial_no, 'UNPICK_REQUESTED', 'RESERVED', 'RESERVED', p_order_id,
          v_item.order_item_id, v_ser.shipment_id, v_order.merge_group_key, v_order.receiver_name,
          v_actor, coalesce(nullif(p_reason, ''), '주문 취소·수량 변경 — 박스에서 빼세요')
        );
        v_unpick := array_append(v_unpick, v_ser.serial_no);
      end loop;
    end if;
  end loop;

  -- 주문이 전부 취소(필요 수량 0)이면 박스 연결 해제 · 빈 박스는 VOIDED
  if not exists (
    select 1 from public.fc_order_items oi
     where oi.order_id = p_order_id
       and greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) > 0
  ) then
    for v_ship in
      select s.* from public.fc_shipment_orders so
        join public.fc_shipments s on s.shipment_id = so.shipment_id
       where so.order_id = p_order_id and so.removed_at is null
       for update of s
    loop
      if v_ship.status = 'DISPATCHED' then
        continue;
      end if;
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = coalesce(nullif(p_reason, ''), 'CANCELED')
       where order_id = p_order_id and shipment_id = v_ship.shipment_id and removed_at is null;

      select count(*) into v_remaining_orders
        from public.fc_shipment_orders so2
       where so2.shipment_id = v_ship.shipment_id and so2.removed_at is null;

      if v_remaining_orders = 0 and v_ship.status in ('OPEN', 'PACKED', 'READY_NO_TRACKING', 'DISPATCH_PENDING') then
        update public.fc_shipments
           set status = 'VOIDED', voided_at = now(), updated_at = now(),
               note = trim(coalesce(note, '') || ' | ' || coalesce(nullif(p_reason, ''), '전 주문 취소'))
         where shipment_id = v_ship.shipment_id;
        v_voided := v_voided || jsonb_build_object('shipment_id', v_ship.shipment_id, 'status', 'VOIDED');
      else
        perform public.fc_promote_box_primary(v_ship.shipment_id);
        update public.fc_shipments set updated_at = now() where shipment_id = v_ship.shipment_id;
      end if;
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'unpick_serials', to_jsonb(v_unpick),
                            'voided', v_voided);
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
   where order_id = any(v_ids) and stage in ('PACKED', 'PICKED', 'READY_NO_TRACKING');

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

CREATE OR REPLACE FUNCTION public.fc_set_tracking(p_shipment_id bigint, p_tracking_no text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_tracking text := regexp_replace(coalesce(p_tracking_no, ''), '[^0-9]', '', 'g');
  v_ship record;
  v_other record;
  v_reset boolean := false;
  v_members int := 0;
  v_mut jsonb;
  v_order_ids jsonb;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_tracking !~ '^[0-9]{8,14}$' then
    return jsonb_build_object('ok', false, 'error', 'bad_tracking', 'message', '송장번호는 숫자 8~14자리여야 합니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
     where shipment_id = p_shipment_id and removed_at is null;
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음에는 송장을 넣을 수 없습니다');
  end if;
  if coalesce(v_ship.tracking_no, '') = v_tracking then
    return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'tracking_no', v_tracking,
                              'no_change', true, 'reset_verification', false, 'status', v_ship.status);
  end if;

  v_mut := public.fc_shipment_mutable(p_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음은 송장을 바꿀 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음의 송장을 바꿀 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;

  -- 1) 이미 실제 발송 완료된 송장
  if exists (select 1 from public.fc_dispatched_trackings t where t.tracking_no = v_tracking) then
    return jsonb_build_object('ok', false, 'error', 'tracking_already_dispatched',
      'message', '이미 발송 완료된 송장입니다. 새 송장번호를 발급해 주세요',
      'tracking_no', v_tracking);
  end if;

  -- 2) 다른 묶음에 같은 송장
  select * into v_other
    from public.fc_shipments s2
   where s2.tracking_no = v_tracking and s2.shipment_id <> p_shipment_id and s2.status <> 'VOIDED'
   order by s2.shipment_id
   limit 1
   for update;
  if v_other.shipment_id is not null then
    v_mut := public.fc_shipment_mutable(v_other.shipment_id);
    if not coalesce((v_mut->>'mutable')::boolean, false) then
      insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
      values (v_tracking, 'DERIVED_NONMUTABLE', v_other.shipment_id, v_other.primary_order_id)
      on conflict (tracking_no) do nothing;
      return jsonb_build_object('ok', false, 'error', 'tracking_already_dispatched',
        'message', '이미 발송 완료된 송장입니다. 새 송장번호를 발급해 주세요',
        'tracking_no', v_tracking, 'shipment_id', v_other.shipment_id, 'status', v_other.status);
    end if;
    select coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb) into v_order_ids
      from public.fc_shipment_orders so
     where so.shipment_id = v_other.shipment_id and so.removed_at is null;
    return jsonb_build_object('ok', false, 'error', 'tracking_in_mutable_shipment',
      'message', case when v_other.status = 'PACKED'
                      then '이미 [완료·발송내역]에 등록된 송장입니다. 이 묶음에 추가 주문을 합칠까요?'
                      else '이미 다른 묶음에 등록된 송장입니다. 이 묶음에 추가 주문을 합칠까요?' end,
      'tracking_no', v_tracking, 'shipment_id', v_other.shipment_id, 'target_status', v_other.status,
      'order_ids', v_order_ids, 'members', jsonb_array_length(v_order_ids),
      'recipient_name', v_other.recipient_name, 'tracking', v_other.tracking_no);
  end if;

  select count(*) into v_members from public.fc_shipment_orders
   where shipment_id = p_shipment_id and removed_at is null;
  if v_members = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;

  v_reset := (v_ship.status in ('PACKED', 'READY_NO_TRACKING')) or (v_ship.verified_at is not null)
             or exists (select 1 from public.fc_shipment_orders
                         where shipment_id = p_shipment_id and removed_at is null and verified_at is not null);
  if v_reset then
    perform public.fc_reset_shipment_verification(p_shipment_id);
  end if;

  update public.fc_shipments
     set tracking_no = v_tracking,
         tracking_issued_at = coalesce(tracking_issued_at, now()),
         verified_at = case when v_reset then null else verified_at end,
         note = trim(coalesce(note, '') ||
                case when v_reset then ' | 송장 변경 검수 초기화' else '' end ||
                case when coalesce(v_ship.tracking_no, '') <> '' then ' | old_tracking=' || v_ship.tracking_no else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'tracking_no', v_tracking,
    'previous_tracking_no', v_ship.tracking_no, 'reset_verification', v_reset, 'members', v_members,
    'status', case when v_reset then 'OPEN' else v_ship.status end);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_pick_open_order(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_order record;
  v_items jsonb;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = trim(coalesce(p_order_id, ''));
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || coalesce(p_order_id, ''));
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다: ' || v_order.order_id,
                              'order_id', v_order.order_id, 'stage', v_order.stage);
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다: ' || v_order.order_id,
                              'order_id', v_order.order_id);
  end if;
  if upper(coalesce(v_order.cafe24_status, '')) = 'N22' then
    return jsonb_build_object('ok', false, 'error', 'held', 'message', '카페24 배송보류(N22) 주문입니다: ' || v_order.order_id,
                              'order_id', v_order.order_id);
  end if;
  if v_order.stage in ('SHIPPED', 'CLOSED') then
    return jsonb_build_object('ok', false, 'error', 'closed', 'message', '이미 출고·마감된 주문입니다: ' || v_order.order_id,
                              'order_id', v_order.order_id, 'stage', v_order.stage);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'order_item_id', oi.order_item_id, 'sku', oi.sku,
           'product_name', coalesce(nullif(i.display_name, ''), i.product_name, oi.product_name, ''),
           'option_name', coalesce(i.option_name, oi.option_name, ''),
           'image_url', i.image_url,
           'cafe24_variant_code', coalesce(i.cafe24_variant_code, oi.cafe24_variant_code, ''),
           'ordered_qty', oi.ordered_qty, 'canceled_qty', oi.canceled_qty, 'shipped_qty', oi.shipped_qty,
           'picked_qty', oi.picked_qty, 'manual_picked_qty', oi.manual_picked_qty, 'boxed_qty', oi.boxed_qty,
           'needed', greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty),
           'item_status', oi.item_status
         ) order by oi.order_item_id), '[]'::jsonb)
    into v_items
    from public.fc_order_items oi
    left join public.fc_items i on i.sku = oi.sku
   where oi.order_id = v_order.order_id;

  return jsonb_build_object(
    'ok', true, 'order_id', v_order.order_id, 'stage', v_order.stage,
    'already_picked', v_order.stage in ('PICKED', 'PACKED', 'READY_NO_TRACKING'),
    'printed_at', v_order.printed_at, 'picked_at', v_order.picked_at,
    'receiver_name', v_order.receiver_name, 'receiver_phone', v_order.receiver_phone,
    'receiver_address', v_order.receiver_address, 'shipping_memo', v_order.shipping_memo,
    'carrier_kind', v_order.carrier_kind, 'carrier_name', v_order.carrier_name,
    'cafe24_status', v_order.cafe24_status, 'cancel_kind', v_order.cancel_kind,
    'cancel_ack_at', v_order.cancel_ack_at, 'items', v_items
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_pick_scan(p_order_id text, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[\s\-]+', '', 'g'));
  v_order record;
  v_item record;
  v_serial record;
  v_stock record;
  v_prod record;
  v_sku text;
  v_sku_cnt int;
  v_needed int;
  v_mode text := 'ITEM';
  v_remaining int := 0;
  v_cur_item_id text;
  v_is_pre boolean := false;
  v_bucket text := 'none';
  v_take_u int := 0;
  v_take_i int := 0;
  v_reserved_taken int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_code = '' then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '바코드가 비어 있습니다');
  end if;

  select * into v_order from public.fc_orders where order_id = trim(coalesce(p_order_id, '')) for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다 — 피킹을 중단하세요');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if upper(coalesce(v_order.cafe24_status, '')) = 'N22' then
    return jsonb_build_object('ok', false, 'error', 'held', 'message', '카페24 배송보류(N22) 주문입니다');
  end if;
  if v_order.stage in ('SHIPPED', 'CLOSED') then
    return jsonb_build_object('ok', false, 'error', 'closed', 'message', '이미 출고·마감된 주문입니다');
  end if;
  if v_order.stage in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'already_picked', 'message', '이미 1차 피킹이 끝난 주문서입니다');
  end if;

  if v_code ~ '^FC[0-9]{9}$' and public.fc_serial_valid(v_code) then
    v_mode := 'SERIAL';
    select * into v_serial from public.fc_serials where serial_no = v_code for update;
    if v_serial.serial_no is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_code);
    end if;
    if v_serial.status = 'SHIPPED' then
      return jsonb_build_object('ok', false, 'error', 'already_shipped',
        'message', '이미 출고된 고유번호입니다: ' || v_code);
    end if;
    if v_serial.status = 'RESERVED' then
      if exists (
        select 1 from public.fc_pick_serials ps
          join public.fc_order_items oi on oi.order_item_id = ps.order_item_id
         where ps.serial_no = v_code and ps.released_at is null and oi.order_id = v_order.order_id
      ) then
        return jsonb_build_object('ok', false, 'error', 'already_scanned', 'message', '이 주문서에 이미 스캔한 고유번호입니다: ' || v_code);
      end if;
      return jsonb_build_object('ok', false, 'error', 'other_box',
        'message', '다른 주문에 담긴 고유번호입니다: ' || v_code);
    end if;
    if v_serial.status not in ('IN_STOCK', 'PREPRINTED') then
      return jsonb_build_object('ok', false, 'error', 'bad_status',
        'message', '지금 상태로는 스캔할 수 없습니다(' || v_serial.status || '): ' || v_code);
    end if;
    v_is_pre := (v_serial.status = 'PREPRINTED');

    select * into v_item
      from public.fc_order_items
     where order_id = v_order.order_id
       and sku = v_serial.sku
       and item_status not in ('CANCELED', 'SHIPPED')
       and picked_qty < greatest(0, ordered_qty - canceled_qty - shipped_qty)
     order by order_item_id
     limit 1
     for update;
    if v_item.order_item_id is null then
      if exists (select 1 from public.fc_order_items where order_id = v_order.order_id and sku = v_serial.sku and item_status <> 'CANCELED') then
        return jsonb_build_object('ok', false, 'error', 'over_scan', 'message', '이 주문서의 필요 수량을 이미 다 채운 품목입니다: ' || v_serial.sku);
      end if;
      return jsonb_build_object('ok', false, 'error', 'wrong_sku',
        'message', '이 주문서에 없는 품목입니다(' || v_serial.sku || '). 다른 주문서가 아닌지 확인하세요');
    end if;

    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    if v_is_pre then
      -- 예비 스티커(PREPRINTED)는 in_stock_qty 버킷에 잡혀 있지 않다.
      -- 실제 물건은 미부착(unlabeled) → 창고(in_stock) 순으로 한 개를 picked(boxed)로 옮기고,
      -- 주문 예약(reserved_qty)도 함께 소모해 v_fc_item_stock 불변식(physical·available)을 지킨다.
      select * into v_stock from public.fc_item_stock where sku = v_serial.sku for update;
      if v_stock.sku is not null then
        if v_stock.unlabeled_qty > 0 then
          v_bucket := 'unlabeled'; v_take_u := 1; v_take_i := 0;
        elsif v_stock.in_stock_qty > 0 then
          v_bucket := 'in_stock'; v_take_u := 0; v_take_i := 1;
        else
          v_bucket := 'none'; v_take_u := 0; v_take_i := 0;
        end if;
        if v_bucket <> 'none' then
          v_reserved_taken := least(1, v_stock.reserved_qty);
        end if;
      end if;
    end if;
    insert into public.fc_pick_serials (order_id, order_item_id, serial_no, sku, scanned_by)
    values (v_order.order_id, v_item.order_item_id, v_code, v_serial.sku, v_actor);

    update public.fc_serials
       set status = 'RESERVED', reserved_order_item_id = v_item.order_item_id,
           reserved_shipment_id = null, reserved_at = now(),
           sold_order_id = v_order.order_id, sold_order_item_id = v_item.order_item_id,
           sold_at = now(), sold_price = public.fc_pick_sold_price(v_item.order_item_id),
           sold_buyer_name = v_order.buyer_name, sold_member_id = v_order.member_id,
           sold_receiver_name = v_order.receiver_name,
           version = version + 1, updated_at = now()
     where serial_no = v_code;

    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note, payload
    ) values (
      v_code, 'PICK_SCANNED', v_serial.status, 'RESERVED', v_order.order_id, v_item.order_item_id,
      v_actor, case when v_is_pre then '1차 피킹 스캔 (예비 스티커)' else '1차 피킹 스캔' end,
      jsonb_build_object('preprinted', v_is_pre, 'bucket', v_bucket, 'reserved', v_reserved_taken)
    );

    if v_is_pre then
      update public.fc_item_stock
         set unlabeled_qty = unlabeled_qty - v_take_u,
             in_stock_qty = in_stock_qty - v_take_i,
             boxed_qty = boxed_qty + 1,
             reserved_qty = reserved_qty - v_reserved_taken,
             version = version + 1, updated_at = now()
       where sku = v_serial.sku;
    else
      update public.fc_item_stock
         set in_stock_qty = greatest(0, in_stock_qty - 1),
             boxed_qty = boxed_qty + 1,
             reserved_qty = greatest(0, reserved_qty - 1),
             version = version + 1, updated_at = now()
       where sku = v_serial.sku;
    end if;
    perform public.fc_touch_outbox(v_serial.sku, 'PICK_SCAN');

    update public.fc_order_items
       set picked_qty = picked_qty + 1,
           boxed_qty = boxed_qty + 1,
           reserved_qty = greatest(0, reserved_qty - 1),
           updated_at = now()
     where order_item_id = v_item.order_item_id;
    perform public.fc_refresh_item_status(v_item.order_item_id);
  else
    -- 품목 바코드: variant_code → sku → product_code
    select sku into v_sku from public.fc_items where cafe24_variant_code = v_code limit 1;
    if v_sku is null then
      select sku into v_sku from public.fc_items where sku = v_code limit 1;
    end if;
    if v_sku is null then
      select count(*) into v_sku_cnt from public.fc_items where cafe24_product_code = v_code;
      if v_sku_cnt = 1 then
        select sku into v_sku from public.fc_items where cafe24_product_code = v_code limit 1;
      elsif v_sku_cnt > 1 then
        return jsonb_build_object('ok', false, 'error', 'ambiguous_code',
          'message', '상품 코드 ' || v_code || ' 에 옵션이 여러 개라 품목을 특정할 수 없습니다. 품목(옵션) 바코드를 스캔하세요');
      end if;
    end if;
    if v_sku is null then
      return jsonb_build_object('ok', false, 'error', 'unknown_code', 'message', '등록되지 않은 품목 바코드입니다: ' || v_code);
    end if;

    select * into v_item
      from public.fc_order_items
     where order_id = v_order.order_id
       and sku = v_sku
       and item_status not in ('CANCELED', 'SHIPPED')
       and picked_qty < greatest(0, ordered_qty - canceled_qty - shipped_qty)
     order by order_item_id
     limit 1
     for update;
    if v_item.order_item_id is null then
      if exists (select 1 from public.fc_order_items where order_id = v_order.order_id and sku = v_sku and item_status <> 'CANCELED') then
        return jsonb_build_object('ok', false, 'error', 'over_scan',
          'message', '이 주문서의 필요 수량을 이미 다 채운 품목입니다: ' || coalesce((select display_name from public.fc_items where sku = v_sku), v_sku));
      end if;
      return jsonb_build_object('ok', false, 'error', 'wrong_sku',
        'message', '이 주문서에 없는 품목입니다(' || v_sku || '). 다른 주문서가 아닌지 확인하세요');
    end if;

    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    update public.fc_order_items
       set picked_qty = picked_qty + 1, updated_at = now()
     where order_item_id = v_item.order_item_id;
  end if;

  v_cur_item_id := v_item.order_item_id;
  select coalesce(sum(greatest(0, ordered_qty - canceled_qty - shipped_qty - picked_qty)), 0)
    into v_remaining
    from public.fc_order_items
   where order_id = v_order.order_id and item_status not in ('CANCELED', 'SHIPPED');

  if v_remaining = 0 then
    update public.fc_orders
       set stage = 'PICKED', picked_at = coalesce(picked_at, now()), verified_at = null,
           stage_updated_at = now()
     where order_id = v_order.order_id;
  else
    update public.fc_orders
       set stage = 'PICKING', stage_updated_at = now()
     where order_id = v_order.order_id and stage = 'NEW';
  end if;

  select oi.picked_qty, oi.sku into v_prod
    from public.fc_order_items oi where oi.order_item_id = v_cur_item_id;
  select coalesce(nullif(display_name, ''), product_name, sku) as display_name, option_name
    into v_stock from public.fc_items where sku = v_prod.sku;

  return jsonb_build_object(
    'ok', true, 'mode', v_mode, 'preprinted', v_is_pre, 'order_id', v_order.order_id,
    'order_item_id', v_cur_item_id, 'sku', v_prod.sku,
    'display_name', coalesce(v_stock.display_name, v_prod.sku),
    'option_name', coalesce(v_stock.option_name, ''),
    'picked_qty', v_prod.picked_qty, 'needed', v_needed,
    'line_done', v_prod.picked_qty >= v_needed,
    'all_done', v_remaining = 0,
    'stage', case when v_remaining = 0 then 'PICKED' else 'PICKING' end,
    'remaining', v_remaining
  );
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

CREATE OR REPLACE FUNCTION public.fc_manual_pick_item(p_order_id text, p_order_item_id text, p_delta integer DEFAULT 1)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
  v_item record;
  v_need int;
  v_remaining int := 0;
  v_delta int := coalesce(p_delta, 1);
  v_picked int;
  v_manual int;
  v_sku text;
  v_name text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_delta = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '수량 변경이 0입니다');
  end if;

  select * into v_order from public.fc_orders where order_id = trim(coalesce(p_order_id, '')) for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다 — 수동 확인을 중단하세요');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if upper(coalesce(v_order.cafe24_status, '')) = 'N22' then
    return jsonb_build_object('ok', false, 'error', 'held', 'message', '카페24 배송보류(N22) 주문입니다 — 수동 확인도 할 수 없습니다');
  end if;
  if v_order.stage in ('SHIPPED', 'CLOSED') then
    return jsonb_build_object('ok', false, 'error', 'closed', 'message', '이미 출고·마감된 주문입니다');
  end if;
  if v_order.stage in ('PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '2차 검수·포장 완료된 주문서는 되돌릴 수 없습니다');
  end if;
  if v_delta > 0 and v_order.stage = 'PICKED' then
    return jsonb_build_object('ok', false, 'error', 'already_picked', 'message', '이미 1차 피킹이 끝난 주문서입니다');
  end if;
  if v_delta < 0 and v_order.stage = 'PICKED' and exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_order.order_id and so.removed_at is null and s.status <> 'VOIDED'
  ) then
    return jsonb_build_object('ok', false, 'error', 'linked', 'message', '발송 대기 묶음에 들어간 주문서입니다. 먼저 [짝짓기 해제] 후 되돌리세요');
  end if;

  select * into v_item
    from public.fc_order_items
   where order_item_id = p_order_item_id and order_id = v_order.order_id
   for update;
  if v_item.order_item_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
  end if;
  if v_item.item_status in ('CANCELED', 'SHIPPED') then
    return jsonb_build_object('ok', false, 'error', 'item_closed', 'message', '취소되거나 출고된 품목입니다');
  end if;
  v_need := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);

  if v_delta > 0 then
    if v_item.picked_qty >= v_need then
      return jsonb_build_object('ok', false, 'error', 'over_pick', 'message', '이미 필요 수량을 다 채운 품목입니다');
    end if;
    v_delta := least(v_delta, v_need - v_item.picked_qty);
    update public.fc_order_items
       set picked_qty = picked_qty + v_delta,
           manual_picked_qty = manual_picked_qty + v_delta,
           updated_at = now()
     where order_item_id = v_item.order_item_id;
  else
    if coalesce(v_item.manual_picked_qty, 0) <= 0 then
      return jsonb_build_object('ok', false, 'error', 'nothing_to_undo', 'message', '수동 확인으로 올린 수량이 없습니다');
    end if;
    v_delta := greatest(v_delta, -coalesce(v_item.manual_picked_qty, 0));
    update public.fc_order_items
       set picked_qty = greatest(0, picked_qty + v_delta),
           manual_picked_qty = greatest(0, manual_picked_qty + v_delta),
           updated_at = now()
     where order_item_id = v_item.order_item_id;
  end if;

  select coalesce(sum(greatest(0, ordered_qty - canceled_qty - shipped_qty - picked_qty)), 0)
    into v_remaining
    from public.fc_order_items
   where order_id = v_order.order_id and item_status not in ('CANCELED', 'SHIPPED');

  if v_remaining = 0 then
    update public.fc_orders
       set stage = 'PICKED', picked_at = coalesce(picked_at, now()), verified_at = null, stage_updated_at = now()
     where order_id = v_order.order_id;
  elsif v_order.stage = 'PICKED' then
    update public.fc_orders
       set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
     where order_id = v_order.order_id;
  elsif v_order.stage = 'NEW' then
    update public.fc_orders set stage = 'PICKING', stage_updated_at = now() where order_id = v_order.order_id;
  end if;

  select picked_qty, manual_picked_qty, sku into v_picked, v_manual, v_sku
    from public.fc_order_items where order_item_id = v_item.order_item_id;
  select coalesce(nullif(display_name, ''), product_name, sku) into v_name
    from public.fc_items where sku = v_sku;

  return jsonb_build_object(
    'ok', true, 'mode', 'MANUAL', 'order_id', v_order.order_id,
    'order_item_id', v_item.order_item_id, 'sku', v_sku,
    'display_name', coalesce(v_name, v_sku),
    'picked_qty', v_picked, 'manual_picked_qty', v_manual, 'needed', v_need,
    'line_done', v_picked >= v_need,
    'all_done', v_remaining = 0,
    'stage', case when v_remaining = 0 then 'PICKED' else 'PICKING' end,
    'remaining', v_remaining, 'actor', v_actor
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_manual_pick_order(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
  v_item record;
  v_need int;
  v_add int;
  v_lines int := 0;
  v_qty int := 0;
  v_remaining int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = trim(coalesce(p_order_id, '')) for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다 — 수동 확인을 중단하세요');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다');
  end if;
  if upper(coalesce(v_order.cafe24_status, '')) = 'N22' then
    return jsonb_build_object('ok', false, 'error', 'held', 'message', '카페24 배송보류(N22) 주문입니다 — 수동 확인도 할 수 없습니다');
  end if;
  if v_order.stage in ('SHIPPED', 'CLOSED') then
    return jsonb_build_object('ok', false, 'error', 'closed', 'message', '이미 출고·마감된 주문입니다');
  end if;
  if v_order.stage in ('PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '2차 검수·포장 완료된 주문서입니다');
  end if;
  if v_order.stage = 'PICKED' then
    return jsonb_build_object('ok', false, 'error', 'already_picked', 'message', '이미 1차 피킹이 끝난 주문서입니다');
  end if;

  for v_item in
    select * from public.fc_order_items
     where order_id = v_order.order_id and item_status not in ('CANCELED', 'SHIPPED')
     order by order_item_id
     for update
  loop
    v_need := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    v_add := greatest(0, v_need - v_item.picked_qty);
    if v_add > 0 then
      update public.fc_order_items
         set picked_qty = picked_qty + v_add,
             manual_picked_qty = manual_picked_qty + v_add,
             updated_at = now()
       where order_item_id = v_item.order_item_id;
      v_lines := v_lines + 1;
      v_qty := v_qty + v_add;
    end if;
  end loop;

  select coalesce(sum(greatest(0, ordered_qty - canceled_qty - shipped_qty - picked_qty)), 0)
    into v_remaining
    from public.fc_order_items
   where order_id = v_order.order_id and item_status not in ('CANCELED', 'SHIPPED');

  if v_remaining = 0 then
    update public.fc_orders
       set stage = 'PICKED', picked_at = coalesce(picked_at, now()), verified_at = null, stage_updated_at = now()
     where order_id = v_order.order_id;
  elsif v_order.stage = 'NEW' then
    update public.fc_orders set stage = 'PICKING', stage_updated_at = now() where order_id = v_order.order_id;
  end if;

  return jsonb_build_object(
    'ok', true, 'mode', 'MANUAL_ORDER', 'order_id', v_order.order_id,
    'lines', v_lines, 'added_qty', v_qty,
    'all_done', v_remaining = 0, 'remaining', v_remaining,
    'stage', case when v_remaining = 0 then 'PICKED' else 'PICKING' end, 'actor', v_actor
  );
end;
$function$;

-- 3-1) fc_shipment_ready_no_tracking — [무송장 포장 완료]: 상품 포장 → 발송 대기 (출고 확정 아님)
--   묶음 전체(OPEN/PACKED)를 READY_NO_TRACKING 으로 옮긴다. 재고·시리얼 원장은 건드리지 않는다.
--   입력돼 있던 송장번호는 note(old_tracking=…)에 보존하고 비운다. 묶음·링크는 그대로 유지.
CREATE OR REPLACE FUNCTION public.fc_shipment_ready_no_tracking(p_shipment_id bigint)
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
  v_now timestamptz := now();
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음은 포장 완료할 수 없습니다');
  end if;
  if v_ship.status = 'READY_NO_TRACKING' then
    return jsonb_build_object('ok', true, 'already', true, 'shipment_id', p_shipment_id,
      'status', 'READY_NO_TRACKING', 'mode', 'GROUP',
      'count', (select count(*) from public.fc_shipment_orders so where so.shipment_id = p_shipment_id and so.removed_at is null));
  end if;
  if v_ship.status not in ('OPEN', 'PACKED')
     or coalesce(v_ship.dispatch_status, 'NONE') in ('PENDING', 'SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '이미 처리가 끝난 묶음은 무송장 포장 완료할 수 없습니다(묶음 #' || p_shipment_id || ' · ' || v_ship.status || ')');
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
    if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문서입니다: ' || v_oid);
    end if;
    if v_order.stage not in ('PICKED', 'PACKED') then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '1차 피킹 완료 후에만 무송장 포장 완료할 수 있습니다: ' || v_oid || ' (' || coalesce(v_order.stage, '') || ')');
    end if;
  end loop;

  -- 주문은 아직 출고하지 않는다(재고·시리얼 확정 금지) — 발송 대기에서 출고 방식을 고르고 [출고 완료]
  foreach v_oid in array v_oids loop
    update public.fc_orders
       set stage = 'READY_NO_TRACKING', verified_at = coalesce(verified_at, v_now), stage_updated_at = v_now
     where order_id = v_oid;
    v_cnt := v_cnt + 1;
  end loop;

  update public.fc_shipment_orders
     set verified_at = coalesce(verified_at, v_now), verified_by = coalesce(verified_by, v_actor)
   where shipment_id = p_shipment_id and removed_at is null;

  v_old_tracking := nullif(coalesce(v_ship.tracking_no, ''), '');
  update public.fc_shipments
     set status = 'READY_NO_TRACKING',
         tracking_no = null,
         verified_at = coalesce(verified_at, v_now),
         verified_by = coalesce(verified_by, v_actor),
         packed_at = coalesce(packed_at, v_now),
         dispatch_status = 'NONE',
         note = trim(coalesce(note, '') || ' | 무송장 포장 완료 ' || v_cnt || '장' ||
                case when v_old_tracking is not null then ' old_tracking=' || v_old_tracking else '' end),
         updated_at = v_now
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'READY_NO_TRACKING',
    'mode', 'GROUP', 'count', v_cnt, 'order_ids', to_jsonb(v_oids),
    'tracking_cleared', v_old_tracking, 'actor', v_actor);
end;
$function$;

-- 3-2) fc_order_ready_no_tracking — 단건 [무송장 포장 완료]: 활성 묶음이 있으면 묶음 전체, 없으면 단건 묶음을 만들어 이동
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

-- 3-3) fc_shipment_outbound — [출고 완료]: 발송 대기의 무송장 포장 완료(READY_NO_TRACKING) 묶음을
--   사람이 고른 실제 출고 방식(handoff_method)과 함께 출고 확정한다. 묶음·링크 유지(MANUAL_SHIPPED).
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

-- ---------------------------------------------------------------------
-- 4. 권한 — 새 사용자 RPC 는 authenticated 실행 가능(public/anon 차단), service_role 도 허용
-- ---------------------------------------------------------------------
DO $$
declare
  fn text;
  user_fns text[] := array[
    'fc_shipment_ready_no_tracking(bigint)',
    'fc_order_ready_no_tracking(text)',
    'fc_shipment_outbound(bigint, text, text)'
  ];
begin
  foreach fn in array user_fns loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;

comment on function public.fc_shipment_ready_no_tracking(bigint) is 'v2.9 [무송장 포장 완료]: 상품 포장(OPEN/PACKED) 묶음 → 발송 대기(READY_NO_TRACKING). 재고·시리얼 확정 없음, 묶음 유지';
comment on function public.fc_order_ready_no_tracking(text) is 'v2.9 [무송장 포장 완료] 단건: 활성 묶음이 있으면 묶음 전체, 없으면 단건 묶음을 만들어 READY_NO_TRACKING';
comment on function public.fc_shipment_outbound(bigint, text, text) is 'v2.9 [출고 완료]: 발송 대기의 READY_NO_TRACKING 묶음을 선택한 출고 방식(handoff_method)과 함께 출고 확정(MANUAL_SHIPPED·주문 SHIPPED)';
comment on function public.fc_shipment_manual_ship(bigint) is 'v2.8(하위 호환) 무송장 즉시 출고 완료 — v2.9 웹앱은 두 단계(fc_shipment_ready_no_tracking → fc_shipment_outbound)를 사용';
