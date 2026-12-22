-- =====================================================================
-- 005_fixcon_v2_edge.sql — 픽스콘 출고센터 v2.4 엣지 보완 (멱등)
--   ① PACKED(미발송) 묶음 송장에 추가 주문 합치기·발송 대기로 되돌리기·이 주문 빼기
--   ② 송장 수정/삭제(미입력으로), VOIDED 잔여 링크·송장 정리
--   ③ (스캐너는 웹앱 assets/lib/scanner.js — DB 없음)
--   ④ OPEN/PACKED 묶음 내 단일 주문 전체/부분 취소 확인 + 묶음 재계산·재검수
--   ⑤ 실제 발송 완료 송장 원장(fc_dispatched_trackings)으로 재사용 차단
--   ⑥ 카페24 재확인 폴러와 수동 작업 충돌 방지(잠금 순서·SKIP_IN_FLIGHT·취소 대기 차단)
-- 설계 기록: work/fixcon-wms/gemini_consult_v2_edge_20261222.md
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 컬럼 · 발송 완료 송장 원장
-- ---------------------------------------------------------------------
alter table public.fc_orders add column if not exists cancel_shipment_id bigint;

create table if not exists public.fc_dispatched_trackings (
  tracking_no text primary key,
  source      text not null default '',
  shipment_id bigint,
  order_id    text,
  recorded_at timestamptz not null default now()
);
alter table public.fc_dispatched_trackings enable row level security;
revoke all on public.fc_dispatched_trackings from public, anon, authenticated;
grant select, insert, update, delete on public.fc_dispatched_trackings to service_role;

-- 기존 발송 완료 이력 백필 (멱등)
insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
select distinct on (i.tracking_no) i.tracking_no, 'WMS_DISPATCH', i.shipment_id, i.order_id
  from public.fc_dispatch_job_items i
 where coalesce(i.tracking_no, '') <> '' and i.status in ('SENT', 'ALREADY_SENT')
 order by i.tracking_no, i.id
on conflict (tracking_no) do nothing;

insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
select distinct on (s.tracking_no) s.tracking_no, 'SHIPMENT_DISPATCHED', s.shipment_id, null
  from public.fc_shipments s
 where coalesce(s.tracking_no, '') <> ''
   and (s.status in ('DISPATCHED', 'PARTIAL_DISPATCHED') or s.dispatch_status in ('SENT', 'PARTIAL'))
 order by s.tracking_no, s.shipment_id
on conflict (tracking_no) do nothing;

insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
select distinct on (s.tracking_no) s.tracking_no, 'ORDER_SHIPPED', s.shipment_id, o.order_id
  from public.fc_orders o
  join public.fc_shipment_orders so on so.order_id = o.order_id
  join public.fc_shipments s on s.shipment_id = so.shipment_id
 where o.stage in ('SHIPPED', 'CLOSED') and coalesce(s.tracking_no, '') <> ''
 order by s.tracking_no, o.order_id
on conflict (tracking_no) do nothing;

-- 깨진 잔존 정리: VOIDED 묶음에 남은 송장번호는 note에 보존하고 해제(실제 발송된 송장이면 원장에 있으므로 건너뜀)
update public.fc_shipments s
   set note = trim(coalesce(s.note, '') || ' | void_tracking_released=' || s.tracking_no),
       tracking_no = null,
       updated_at = now()
 where s.status = 'VOIDED' and s.tracking_no is not null
   and not exists (select 1 from public.fc_dispatched_trackings t where t.tracking_no = s.tracking_no);

update public.fc_shipment_orders so
   set removed_at = coalesce(so.removed_at, now()),
       removed_reason = coalesce(so.removed_reason, 'SHIPMENT_VOIDED')
  from public.fc_shipments s
 where so.shipment_id = s.shipment_id and s.status = 'VOIDED' and so.removed_at is null;

-- 취소 확인 대기 주문의 묶음 기억(기존 대기 건 백필: 마지막으로 연결됐던 묶음)
update public.fc_orders o
   set cancel_shipment_id = (
     select so.shipment_id
       from public.fc_shipment_orders so
      where so.order_id = o.order_id
      order by (so.removed_at is null) desc, so.removed_at desc nulls first, so.id desc
      limit 1)
 where o.cancel_kind is not null and o.cancel_ack_at is null and o.cancel_shipment_id is null;

-- ---------------------------------------------------------------------
-- 2. 내부 헬퍼 (service_role 전용)
-- ---------------------------------------------------------------------
-- 미발송 수정 가능 여부: OPEN/PACKED + 발송처리 전 + SHIPPED/CLOSED·N30+ 주문 없음 + 발송 완료 원장에 없음
create or replace function public.fc_shipment_mutable(p_shipment_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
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
  if v_ship.status not in ('OPEN', 'PACKED') then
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
$$;

-- 묶음에 취소 확인 대기 중인 주문이 있으면 그 order_id 반환
create or replace function public.fc_shipment_pending_cancel(p_shipment_id bigint)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select o.order_id
    from public.fc_orders o
   where o.cancel_kind is not null
     and o.cancel_ack_at is null
     and (
       o.cancel_shipment_id = p_shipment_id
       or exists (
         select 1 from public.fc_shipment_orders so
          where so.shipment_id = p_shipment_id and so.order_id = o.order_id and so.removed_at is null
       )
     )
   order by o.cancel_detected_at nulls first, o.order_id
   limit 1;
$$;

-- ---------------------------------------------------------------------
-- 3. 그룹 재계산 — VOIDED 전환 시 잔여 활성 링크도 닫는다
-- ---------------------------------------------------------------------
create or replace function public.fc_recompute_shipment(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED') then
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
$$;

-- ---------------------------------------------------------------------
-- 4. 단건 송장 입력용 묶음 확보 — VOIDED 잔여 링크 방어 + 취소 대기 차단
-- ---------------------------------------------------------------------
create or replace function public.fc_ensure_order_shipment(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

-- ---------------------------------------------------------------------
-- 5. 송장 입력/수정 — 발송 완료 송장 차단 · 미발송 PACKED/OPEN 이면 합치기 안내
-- ---------------------------------------------------------------------
create or replace function public.fc_set_tracking(p_shipment_id bigint, p_tracking_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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

  v_reset := (v_ship.status = 'PACKED') or (v_ship.verified_at is not null)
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
$$;

-- ---------------------------------------------------------------------
-- 6. 송장 삭제(미입력으로) · 발송 대기로 되돌리기 · 주문 합치기 · 이 주문 빼기(분리)
-- ---------------------------------------------------------------------
create or replace function public.fc_clear_tracking(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_mut jsonb;
  v_reset boolean := false;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '이미 해제된 묶음입니다');
  end if;
  v_mut := public.fc_shipment_mutable(p_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음은 송장을 삭제할 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음의 송장을 삭제할 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;
  if coalesce(v_ship.tracking_no, '') = '' then
    return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'no_change', true,
                              'status', v_ship.status, 'reset_verification', false);
  end if;

  v_reset := (v_ship.status = 'PACKED') or (v_ship.verified_at is not null)
             or exists (select 1 from public.fc_shipment_orders
                         where shipment_id = p_shipment_id and removed_at is null and verified_at is not null);
  if v_reset then
    perform public.fc_reset_shipment_verification(p_shipment_id);
  end if;

  update public.fc_shipments
     set tracking_no = null,
         verified_at = null, verified_by = null, packed_at = null,
         status = case when status in ('OPEN', 'PACKED') then 'OPEN' else status end,
         note = trim(coalesce(note, '') || ' | 송장 삭제 old_tracking=' || v_ship.tracking_no),
         updated_at = now()
   where shipment_id = p_shipment_id;
  perform public.fc_recompute_shipment(p_shipment_id);

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id,
    'previous_tracking_no', v_ship.tracking_no, 'status', 'OPEN', 'reset_verification', true);
end;
$$;

create or replace function public.fc_reopen_packed_shipment(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_mut jsonb;
  v_members int := 0;
  v_ids jsonb;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '이미 해제된 묶음입니다');
  end if;
  v_mut := public.fc_shipment_mutable(p_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음은 발송 대기로 되돌릴 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음을 되돌릴 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;
  select count(*), coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb)
    into v_members, v_ids
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null;
  if v_members = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;
  if v_ship.status = 'OPEN' then
    return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'OPEN', 'already', true,
      'tracking_no', v_ship.tracking_no, 'order_ids', v_ids, 'reset_verification', false);
  end if;

  perform public.fc_reset_shipment_verification(p_shipment_id);
  perform public.fc_recompute_shipment(p_shipment_id);
  update public.fc_shipments
     set note = trim(coalesce(note, '') || ' | 발송 대기로 되돌림(재검수)'), updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'OPEN',
    'tracking_no', v_ship.tracking_no, 'order_ids', v_ids, 'members', v_members, 'reset_verification', true);
end;
$$;

-- 미발송 묶음에 [발송 대기] 주문서(단건/묶음)를 합친다. PACKED 였으면 OPEN 으로 되돌리고 전원 재검수.
create or replace function public.fc_merge_into_shipment(p_target_shipment_id bigint, p_order_ids text[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_target record;
  v_mut jsonb;
  v_ids text[];
  v_oid text;
  v_o record;
  v_link record;
  v_src record;
  v_lock_ids bigint[];
  v_lid bigint;
  v_tmp bigint;
  v_src_ship_ids bigint[] := '{}'::bigint[];
  v_added int := 0;
  v_existing int := 0;
  v_ids_json jsonb;
  v_bad text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if p_order_ids is null or coalesce(array_length(p_order_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '합칠 주문서가 없습니다');
  end if;
  select array_agg(distinct trim(x) order by trim(x)) into v_ids
    from unnest(p_order_ids) x where coalesce(trim(x), '') <> '';
  if coalesce(array_length(v_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '합칠 주문서가 없습니다');
  end if;

  -- 잠금 순서: 관련 fc_shipments(shipment_id ASC) → fc_orders(order_id ASC)
  v_lock_ids := array_append(v_lock_ids, p_target_shipment_id);
  for v_src in
    select distinct so.shipment_id
      from public.fc_shipment_orders so
     where so.order_id = any(v_ids) and so.removed_at is null
  loop
    if not (v_src.shipment_id = any(v_lock_ids)) then
      v_lock_ids := array_append(v_lock_ids, v_src.shipment_id);
    end if;
  end loop;
  select array_agg(x order by x) into v_lock_ids from unnest(v_lock_ids) x;
  foreach v_lid in array v_lock_ids loop
    select s.shipment_id into v_tmp from public.fc_shipments s where s.shipment_id = v_lid for update;
  end loop;

  select * into v_target from public.fc_shipments where shipment_id = p_target_shipment_id;
  if v_target.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '합칠 묶음을 찾을 수 없습니다');
  end if;
  v_mut := public.fc_shipment_mutable(p_target_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음에는 주문을 더 합칠 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음에 주문을 합칠 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;
  v_bad := public.fc_shipment_pending_cancel(p_target_shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '합칠 묶음에 취소 확인 대기 중인 주문이 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  -- 주문 잠금(오름차순)
  foreach v_oid in array v_ids loop
    select * into v_o from public.fc_orders where order_id = v_oid for update;
    if v_o.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_oid);
    end if;
    if coalesce(v_o.canceled, false) or coalesce(v_o.stage, '') = 'CANCELED' or upper(coalesce(v_o.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'not_eligible',
        'message', '입금완료·취소 아님 주문서만 합칠 수 있습니다: ' || v_oid);
    end if;
    if v_o.cancel_kind is not null and v_o.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if v_o.stage <> 'PICKED' then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '발송 대기(PICKED) 상태 주문서만 합칠 수 있습니다: ' || v_oid || ' (' || coalesce(v_o.stage, '') || ')');
    end if;
    if upper(coalesce(v_o.cafe24_status, '')) in ('N30', 'N40', 'N50') then
      return jsonb_build_object('ok', false, 'error', 'not_eligible',
        'message', '이미 카페24에서 발송된 주문서입니다: ' || v_oid);
    end if;
  end loop;

  foreach v_oid in array v_ids loop
    select so.id, so.shipment_id into v_link
      from public.fc_shipment_orders so
     where so.order_id = v_oid and so.removed_at is null
     order by so.id desc limit 1
     for update;
    if v_link.id is null then
      insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
      values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
      v_added := v_added + 1;
    elsif v_link.shipment_id = p_target_shipment_id then
      v_existing := v_existing + 1;
    else
      select * into v_src from public.fc_shipments where shipment_id = v_link.shipment_id;
      if v_src.status = 'VOIDED' then
        update public.fc_shipment_orders
           set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
         where id = v_link.id;
        insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
        values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
        v_added := v_added + 1;
      else
        v_mut := public.fc_shipment_mutable(v_link.shipment_id);
        if not coalesce((v_mut->>'mutable')::boolean, false)
           or coalesce(v_src.tracking_no, '') <> '' then
          return jsonb_build_object('ok', false, 'error', 'source_has_other_tracking',
            'message', '주문서 ' || v_oid || ' 는 다른 송장 묶음(#' || v_link.shipment_id ||
                       ')에 들어 있습니다. 먼저 [이 주문 빼기] 후 합치세요');
        end if;
        -- 송장 없는 OPEN 임시 묶음에서 옮겨온다
        update public.fc_shipment_orders
           set removed_at = now(), removed_reason = 'MERGED_INTO_SHIPMENT'
         where id = v_link.id;
        if not (v_link.shipment_id = any(v_src_ship_ids)) then
          v_src_ship_ids := array_append(v_src_ship_ids, v_link.shipment_id);
        end if;
        insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
        values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
        v_added := v_added + 1;
      end if;
    end if;
  end loop;

  if v_added = 0 then
    return jsonb_build_object('ok', true, 'shipment_id', p_target_shipment_id, 'action', 'ALREADY',
                              'added', 0, 'already', v_existing, 'reset_verification', false,
                              'status', v_target.status, 'tracking_no', v_target.tracking_no);
  end if;

  -- 추가했으면 기존 멤버 포함 전원 검수 초기화 → OPEN/PICKED (재검수)
  perform public.fc_reset_shipment_verification(p_target_shipment_id);
  perform public.fc_recompute_shipment(p_target_shipment_id);
  update public.fc_shipments
     set note = trim(coalesce(note, '') || ' | 추가 주문 합치기(재검수)'), updated_at = now()
   where shipment_id = p_target_shipment_id;

  foreach v_lid in array v_src_ship_ids loop
    perform public.fc_recompute_shipment(v_lid);
  end loop;

  select coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb) into v_ids_json
    from public.fc_shipment_orders so
   where so.shipment_id = p_target_shipment_id and so.removed_at is null;

  return jsonb_build_object('ok', true, 'shipment_id', p_target_shipment_id, 'action', 'MERGED',
    'added', v_added, 'already', v_existing, 'reset_verification', true, 'status', 'OPEN',
    'tracking_no', v_target.tracking_no, 'order_ids', v_ids_json,
    'voided_shipments', to_jsonb(v_src_ship_ids));
end;
$$;

-- 묶음에서 특정 주문만 빼기(분리) — 미발송 검증 후 남은 묶음은 검수 초기화
create or replace function public.fc_remove_order_from_shipment(p_shipment_id bigint, p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage',
      'message', '발송 대기·검수 완료 상태 주문서만 뺄 수 있습니다 (현재 ' || coalesce(v_order.stage, '') || ')');
  end if;

  v_prev_status := v_ship.status;
  v_was_verified := v_link.verified_at is not null or v_order.stage = 'PACKED' or v_ship.verified_at is not null;

  update public.fc_shipment_orders
     set removed_at = now(), removed_reason = 'MANUAL_SPLIT', verified_at = null, verified_by = null
   where id = v_link.id;
  update public.fc_orders
     set stage = 'PICKED', verified_at = null, stage_updated_at = now()
   where order_id = p_order_id and stage in ('PACKED', 'PICKED');

  select count(*) into v_remaining
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null;
  if v_remaining > 0 then
    if v_prev_status = 'PACKED' or v_was_verified then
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
$$;

-- ---------------------------------------------------------------------
-- 7. 2차 검수 — 취소 확인 대기·발송처리 차단 추가 (003 버전 재정의)
-- ---------------------------------------------------------------------
create or replace function public.fc_verify_order_in_shipment(p_tracking_no text, p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_order.stage not in ('PICKED', 'PACKED') then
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
$$;

-- ---------------------------------------------------------------------
-- 8. 트리거 — 취소 대기 차단 · 발송 완료 송장 원장 · opt_out 화이트리스트
-- ---------------------------------------------------------------------
-- 짝짓기 해제는 'UNPAIR' 와 수동 분리('MANUAL_SPLIT') 만 자동 짝짓기 제외 대상
create or replace function public.fc_trg_unpair_opt_out()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.removed_at is not null and new.removed_reason in ('UNPAIR', 'MANUAL_SPLIT') then
    update public.fc_orders set auto_pair_opt_out = true where order_id = new.order_id;
  end if;
  return new;
end;
$$;

-- 취소 확인 대기 주문은 묶음에 넣지 않는다
create or replace function public.fc_trg_guard_shipment_order_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if exists (
    select 1 from public.fc_orders o
     where o.order_id = new.order_id
       and o.cancel_kind is not null and o.cancel_ack_at is null
  ) then
    raise exception using errcode = 'P0001',
      message = '취소 확인 대기 중인 주문서는 묶을 수 없습니다. 먼저 [취소 확인]을 눌러 주세요: ' || new.order_id;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_fc_shipment_orders_guard_cancel on public.fc_shipment_orders;
create trigger trg_fc_shipment_orders_guard_cancel
before insert on public.fc_shipment_orders
for each row execute function public.fc_trg_guard_shipment_order_cancel();

-- 취소 확인 대기 주문이 있는 묶음은 발송처리 잡에 넣지 않는다
create or replace function public.fc_trg_guard_dispatch_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bad text;
begin
  v_bad := public.fc_shipment_pending_cancel(new.shipment_id);
  if v_bad is not null then
    raise exception using errcode = 'P0001',
      message = '취소 확인 대기 중인 주문이 있는 묶음은 발송처리할 수 없습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_fc_dispatch_job_items_guard_cancel on public.fc_dispatch_job_items;
create trigger trg_fc_dispatch_job_items_guard_cancel
before insert on public.fc_dispatch_job_items
for each row execute function public.fc_trg_guard_dispatch_cancel();

-- 실제 발송 확정(SENT/ALREADY_SENT)된 송장은 발송 완료 원장에 기록 → 재사용 영구 차단
create or replace function public.fc_trg_record_dispatched_tracking()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status in ('SENT', 'ALREADY_SENT') and coalesce(new.tracking_no, '') <> '' then
    insert into public.fc_dispatched_trackings (tracking_no, source, shipment_id, order_id)
    values (new.tracking_no, 'WMS_DISPATCH', new.shipment_id, new.order_id)
    on conflict (tracking_no) do nothing;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_fc_dispatch_job_items_tracking on public.fc_dispatch_job_items;
create trigger trg_fc_dispatch_job_items_tracking
after insert or update of status on public.fc_dispatch_job_items
for each row execute function public.fc_trg_record_dispatched_tracking();

-- ---------------------------------------------------------------------
-- 9. 카페24 상태 동기화(폴러) — 잠금 순서·SKIP_IN_FLIGHT 확장·취소 묶음 기억·발송 원장
-- ---------------------------------------------------------------------
create or replace function public.fc_apply_order_state(
  p_order_id text,
  p_status text default '',
  p_canceled boolean default false,
  p_shipped boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
                                 when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED') then v_prev_stage
                                 else null
                               end,
           cancel_shipment_id = case
                                  when v_order.cancel_kind = 'FULL' then coalesce(v_order.cancel_shipment_id, v_ship_before)
                                  else v_ship_before
                                end,
           cancel_ack_at = case
                             when v_order.cancel_kind = 'FULL' then v_order.cancel_ack_at
                             when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED') then null
                             else coalesce(v_order.cancel_ack_at, now())
                           end,
           cancel_ack_by = case
                             when v_order.cancel_kind = 'FULL' then v_order.cancel_ack_by
                             when v_prev_stage in ('NEW', 'PICKING', 'PICKED', 'PACKED') then null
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
$$;

-- ---------------------------------------------------------------------
-- 10. 취소 확인 — FULL/PARTIAL 모두 링크 정리·묶음 검수 초기화·발송 대기 복귀 (004 재정의)
--     시그니처가 바뀌므로 기존 1인자 함수를 drop 후 생성.
-- ---------------------------------------------------------------------
drop function if exists public.fc_cancel_ack(text);

create or replace function public.fc_cancel_ack(
  p_order_id text,
  p_expected_cancel_sig text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  v_pull := (v_order.cancel_from_stage = 'PACKED') or (v_prev_status = 'PACKED');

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
        update public.fc_serials
           set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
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
        update public.fc_order_items
           set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
         where order_item_id = v_pick.order_item_id;
        perform public.fc_touch_outbox(v_pick.sku, 'CANCEL_ACK');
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
        if v_ship.status in ('OPEN', 'PACKED') then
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
          update public.fc_serials
             set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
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
          update public.fc_order_items
             set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
           where order_item_id = v_item.order_item_id;
          perform public.fc_touch_outbox(v_pick.sku, 'CANCEL_ACK');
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
  v_pull := v_pull or (v_prev_status = 'PACKED') or (v_released > 0) or (v_cleared > 0);

  if v_remaining = 0 then
    if v_order.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED') then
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
    if v_order.stage in ('PICKED', 'PACKED') then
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
      if v_ship.status in ('OPEN', 'PACKED') then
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
$$;

-- ---------------------------------------------------------------------
-- 11. 권한(GRANT) · 주석
-- ---------------------------------------------------------------------
do $$
declare
  fn text;
  user_fns text[] := array[
    'fc_ensure_order_shipment(text)',
    'fc_set_tracking(bigint, text)',
    'fc_clear_tracking(bigint)',
    'fc_reopen_packed_shipment(bigint)',
    'fc_merge_into_shipment(bigint, text[])',
    'fc_remove_order_from_shipment(bigint, text)',
    'fc_verify_order_in_shipment(text, text)',
    'fc_cancel_ack(text, text)'
  ];
  internal_fns text[] := array[
    'fc_shipment_mutable(bigint)',
    'fc_shipment_pending_cancel(bigint)',
    'fc_recompute_shipment(bigint)',
    'fc_apply_order_state(text, text, boolean, boolean)',
    'fc_trg_unpair_opt_out()',
    'fc_trg_guard_shipment_order_cancel()',
    'fc_trg_guard_dispatch_cancel()',
    'fc_trg_record_dispatched_tracking()'
  ];
begin
  foreach fn in array user_fns loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  foreach fn in array internal_fns loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;

comment on function public.fc_shipment_mutable(bigint) is '미발송 묶음 수정 가능 여부: OPEN/PACKED + 발송처리 전 + 발송 완료 송장 아님';
comment on function public.fc_shipment_pending_cancel(bigint) is '묶음에 취소 확인 대기 중인 주문이 있으면 그 order_id 반환';
comment on function public.fc_set_tracking(bigint, text) is '송장 입력/수정: 발송 완료 송장은 차단, 미발송 PACKED/OPEN 송장이면 tracking_in_mutable_shipment 로 합치기 안내';
comment on function public.fc_clear_tracking(bigint) is '송장 삭제(미입력으로): 링크 유지한 채 OPEN·PICKED 복귀(재검수)';
comment on function public.fc_reopen_packed_shipment(bigint) is 'PACKED(미발송) 묶음을 OPEN·PICKED 로 되돌려 재검수(송장 유지)';
comment on function public.fc_merge_into_shipment(bigint, text[]) is '미발송 묶음(PACKED 포함)에 발송 대기 주문서 합치기 → OPEN/PICKED 전원 재검수';
comment on function public.fc_remove_order_from_shipment(bigint, text) is '미발송 묶음에서 특정 주문 분리(MANUAL_SPLIT, opt_out) + 남은 묶음 재검수';
comment on function public.fc_cancel_ack(text, text) is '취소 확인(v2.4): FULL/PARTIAL 링크·묶음 상태 정리, PACKED 취소는 박스에서 빼기 안내 필드 반환';
comment on table public.fc_dispatched_trackings is '실제 발송 완료된 송장 원장 — 재사용 차단';
comment on column public.fc_orders.cancel_shipment_id is '취소 감지 시점의 묶음(취소 확인 때 검수 초기화·발송 대기 복귀에 사용)';
