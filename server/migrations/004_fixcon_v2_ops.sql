-- =====================================================================
-- fixcon-wms v2 운영 보강 마이그레이션 (004) — 2026-12-22
--   ① 1차 피킹 '수동 확인(스캔 생략)': fc_manual_pick_item / fc_manual_pick_order
--      - fc_order_items.manual_picked_qty 추가 (수동으로 올린 수량 구분, picked_qty 에 함께 누적)
--      - 시리얼을 지어내지 않고 수량만 기록. 완료 시 기존과 동일하게 stage='PICKED'
--   ② 발송 대기 '수령인 기준 자동 짝짓기'
--      - 키 = 정규화 수령인명 + 연락처(숫자만) + 주소(공백/특수문자 제거), 셋 중 하나라도 비면 자동 묶음 안 함
--      - 같은 키의 로젠/당일추가 주문이 2장 이상 PICKED 가 되면 fc_shipments 한 묶음으로 자동 짝지음(pair_mode='AUTO')
--      - [짝짓기 해제] 한 주문은 fc_orders.auto_pair_opt_out=true → 다시 자동으로 묶이지 않음
--      - 검수(verified_at)가 있던 묶음에 새 주문이 자동 편입되면 검수 초기화
--      - fc_auto_pair_scan() : 화면에서 호출하는 안전한 재스캔(멱등)
--   ③ 취소(전체/부분) 확인 배너
--      - fc_orders: cancel_kind(FULL/PARTIAL), cancel_sig, cancel_detected_at, cancel_from_stage,
--                   cancel_ack_at, cancel_ack_by
--      - 폴러가 취소를 감지해 fc_apply_order_state 를 부르면 새 취소 이벤트일 때만 cancel_ack_at 을 비운다
--      - fc_cancel_ack(order_id): 취소 확인 → FULL 은 1차 피킹분(시리얼·수동) 정리 후 완료 처리, PARTIAL 은 초과분 정리 후 계속 진행
--      - 기존 LEGACY_CANCELED 4건은 cancel_ack_at 백필로 경고가 뜨지 않게 한다
-- 멱등: 여러 번 실행해도 안전. 기존 데이터를 삭제하지 않는다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 컬럼 · 인덱스
-- ---------------------------------------------------------------------
alter table public.fc_order_items add column if not exists manual_picked_qty integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fc_order_items_manual_picked_qty_chk') then
    alter table public.fc_order_items add constraint fc_order_items_manual_picked_qty_chk check (manual_picked_qty >= 0);
  end if;
end $$;

alter table public.fc_orders add column if not exists auto_pair_opt_out boolean not null default false;
alter table public.fc_orders add column if not exists cancel_kind text;
alter table public.fc_orders add column if not exists cancel_sig text;
alter table public.fc_orders add column if not exists cancel_detected_at timestamptz;
alter table public.fc_orders add column if not exists cancel_from_stage text;
alter table public.fc_orders add column if not exists cancel_ack_at timestamptz;
alter table public.fc_orders add column if not exists cancel_ack_by text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fc_orders_cancel_kind_chk') then
    alter table public.fc_orders add constraint fc_orders_cancel_kind_chk
      check (cancel_kind is null or cancel_kind in ('FULL', 'PARTIAL'));
  end if;
end $$;

create index if not exists idx_fc_orders_cancel_pending
  on public.fc_orders (cancel_detected_at)
  where cancel_kind is not null and cancel_ack_at is null;

alter table public.fc_shipments add column if not exists pair_mode text not null default 'MANUAL';
alter table public.fc_shipments add column if not exists auto_pair_key text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fc_shipments_pair_mode_chk') then
    alter table public.fc_shipments add constraint fc_shipments_pair_mode_chk
      check (pair_mode in ('MANUAL', 'AUTO'));
  end if;
end $$;

create index if not exists idx_fc_shipments_auto_pair
  on public.fc_shipments (auto_pair_key)
  where pair_mode = 'AUTO' and status = 'OPEN';

-- ---------------------------------------------------------------------
-- 2. 정규화 · 수령인 짝짓기 키 · 취소 서명 헬퍼
-- ---------------------------------------------------------------------

-- 이름/주소 정규화: 소문자 + 한글/영문/숫자만 남긴다(공백·하이픈·괄호·쉼표 등 특수문자 제거)
create or replace function public.fc_norm_pair_text(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select lower(regexp_replace(coalesce(p, ''), '[^0-9A-Za-z가-힣]+', '', 'g'));
$$;

-- 연락처 정규화: 숫자만 남긴다
create or replace function public.fc_norm_pair_phone(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g');
$$;

-- 수령인 기준 짝짓기 키 = 정규화 이름 | 연락처 숫자 | 정규화 주소
-- 셋 중 하나라도 비어 있으면 null → 자동으로 묶지 않는다(다른 지점/수령인/주소가 섞일 위험 차단)
create or replace function public.fc_recipient_pair_key(p_name text, p_phone text, p_address text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
           when length(public.fc_norm_pair_text(p_name)) < 1 then null
           when length(public.fc_norm_pair_phone(p_phone)) < 8 then null
           when length(public.fc_norm_pair_text(p_address)) < 4 then null
           else public.fc_norm_pair_text(p_name) || '|' || public.fc_norm_pair_phone(p_phone) || '|' || public.fc_norm_pair_text(p_address)
         end;
$$;

-- 부분 취소 서명: 취소된 품목별 취소 수량을 고정 형식으로 이어 붙인다. 수량이 더 바뀌면 서명이 바뀐다.
create or replace function public.fc_cancel_sig(p_order_id text)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select string_agg(oi.order_item_id || ':' || oi.canceled_qty, ',' order by oi.order_item_id)
    from public.fc_order_items oi
   where oi.order_id = p_order_id and oi.canceled_qty > 0;
$$;

-- ---------------------------------------------------------------------
-- 3. 수령인 기준 자동 짝짓기
-- ---------------------------------------------------------------------

-- 주문 1건을 같은 수령인 키의 자동 묶음에 편입한다(없으면 같은 키의 다른 대기 주문 2장 이상일 때 새로 만든다).
-- - 자동 짝짓기 대상: 입금완료 · 취소 아님 · PICKED · auto_pair_opt_out=false · 배송방식 ROGEN/SAME_DAY_ADD
-- - 편입 대상 묶음: 같은 키의 AUTO · OPEN · 발송처리 전(dispatch_status='NONE').
--   검수가 끝난 PACKED 묶음·발송처리된 묶음에는 편입하지 않는다.
-- - 2차 검수가 진행 중(일부 verified_at)인 OPEN 묶음에 새 주문이 편입되면 검수 상태를 초기화한다(재검수).
create or replace function public.fc_auto_pair_order(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  v_auto_kinds constant text[] := array['ROGEN', 'SAME_DAY_ADD'];
begin
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if coalesce(v_order.canceled, false) or v_order.stage <> 'PICKED' or upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.auto_pair_opt_out, false)
     or not (coalesce(v_order.carrier_kind, 'ROGEN') = any(v_auto_kinds)) then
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
          and o.stage = 'PICKED' and not coalesce(o.canceled, false)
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
       and coalesce(o.carrier_kind, 'ROGEN') = any(v_auto_kinds)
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
                and coalesce(o.carrier_kind, 'ROGEN') = any(v_auto_kinds)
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
$$;

-- 내부: PICKED 이면서 아직 묶이지 않은 주문을 훑어 자동 짝짓기(멱등)
create or replace function public.fc_auto_pair_all()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_oid text;
  v_res jsonb;
  v_actions int := 0;
  v_groups int := 0;
  v_merged int := 0;
  v_linked int := 0;
begin
  for v_oid in
    select o.order_id
      from public.fc_orders o
     where o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
       and coalesce(o.carrier_kind, 'ROGEN') in ('ROGEN', 'SAME_DAY_ADD')
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_shipments s on s.shipment_id = so.shipment_id
          where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
       )
     order by o.ordered_at asc, o.order_id asc
     limit 300
  loop
    v_res := public.fc_auto_pair_order(v_oid);
    if coalesce(v_res->>'action', '') in ('CREATED', 'MERGED') then
      v_actions := v_actions + 1;
      v_linked := v_linked + coalesce((v_res->>'added')::int, 0);
      if v_res->>'action' = 'CREATED' then
        v_groups := v_groups + 1;
      else
        v_merged := v_merged + 1;
      end if;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'actions', v_actions, 'groups_created', v_groups,
                            'merged', v_merged, 'linked', v_linked);
end;
$$;

-- 화면 호출용: 권한 확인 후 자동 짝짓기 재스캔
create or replace function public.fc_auto_pair_scan()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  return public.fc_auto_pair_all();
end;
$$;

-- PICKED 로 바뀌는 순간 자동 짝짓기. (실패해도 피킹 자체는 막지 않도록 내부에서 삼킨다)
create or replace function public.fc_trg_auto_pair_after_picked()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.stage = 'PICKED' and old.stage is distinct from 'PICKED'
     and not coalesce(new.canceled, false) and not coalesce(new.auto_pair_opt_out, false) then
    begin
      perform public.fc_auto_pair_order(new.order_id);
    exception when others then
      raise warning 'fc_auto_pair_order failed for %: %', new.order_id, sqlerrm;
    end;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_fc_orders_auto_pair on public.fc_orders;
create trigger trg_fc_orders_auto_pair
after update of stage on public.fc_orders
for each row execute function public.fc_trg_auto_pair_after_picked();

-- 짝짓기 해제(removed_reason='UNPAIR') 된 주문은 자동 짝짓기 대상에서 제외한다
create or replace function public.fc_trg_unpair_opt_out()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.removed_at is not null and new.removed_reason = 'UNPAIR' then
    update public.fc_orders set auto_pair_opt_out = true where order_id = new.order_id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_fc_shipment_orders_unpair_opt_out on public.fc_shipment_orders;
create trigger trg_fc_shipment_orders_unpair_opt_out
after update of removed_at on public.fc_shipment_orders
for each row execute function public.fc_trg_unpair_opt_out();

-- 사람이 직접(체크박스 [선택 주문서 짝짓기]) 합친 묶음/자동 묶음에 수동으로 편입하면 pair_mode='MANUAL' 로 바꾼다
create or replace function public.fc_trg_shipment_order_manual_pair()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.linked_by not like 'system:%' then
    update public.fc_shipments
       set pair_mode = 'MANUAL', auto_pair_key = null
     where shipment_id = new.shipment_id and pair_mode <> 'MANUAL';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_fc_shipment_orders_manual_pair on public.fc_shipment_orders;
create trigger trg_fc_shipment_orders_manual_pair
after insert on public.fc_shipment_orders
for each row execute function public.fc_trg_shipment_order_manual_pair();

-- ---------------------------------------------------------------------
-- 4. 1차 피킹 수동 확인 RPC
-- ---------------------------------------------------------------------

-- 품목 한 줄 수동 확인: p_delta > 0 이면 그만큼(필요 수량 상한) manual_picked_qty·picked_qty 증가,
-- p_delta < 0 이면 수동으로 올린 수량에서만 되돌린다. 시리얼은 만들지 않는다.
create or replace function public.fc_manual_pick_item(
  p_order_id text,
  p_order_item_id text,
  p_delta integer default 1
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_order.stage = 'PACKED' then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '2차 검수까지 끝난 주문서는 되돌릴 수 없습니다');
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
$$;

-- 주문서 전체 수동 확인(스캔 없이 남은 필요 수량을 전부 수동으로 채운다)
create or replace function public.fc_manual_pick_order(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_order.stage = 'PACKED' then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '2차 검수까지 끝난 주문서입니다');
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
$$;

-- ---------------------------------------------------------------------
-- 5. 취소 확인(fc_cancel_ack) · 상태 동기화(fc_apply_order_state) 재정의
-- ---------------------------------------------------------------------

-- [취소 확인] 버튼: cancel_ack_at·cancel_ack_by 기록.
--  FULL    : 아직 박스에 남은 1차 피킹분(시리얼·수동)을 정리해 재고로 돌리고 완료(CANCELED)로 마무리
--  PARTIAL : 수정된 수량을 넘는 피킹분만 정리하고, 수정된 수량으로 계속 진행(부족하면 PICKING 으로 되돌림)
create or replace function public.fc_cancel_ack(p_order_id text)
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
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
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

  if v_order.cancel_kind = 'FULL' then
    for v_pick in
      select ps.*
        from public.fc_pick_serials ps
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

    -- 시리얼 없는 피킹분(수동 확인·품목코드 스캔)은 출고되지 않으므로 수량만 정리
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

    update public.fc_orders
       set canceled = true, stage = 'CANCELED', closed_at = coalesce(closed_at, now()),
           cancel_ack_at = now(), cancel_ack_by = v_actor, stage_updated_at = now()
     where order_id = v_order.order_id;

    return jsonb_build_object('ok', true, 'order_id', v_order.order_id, 'action', 'ACKED',
                              'cancel_kind', 'FULL', 'stage', 'CANCELED',
                              'released_serials', v_released, 'cleared_manual', v_cleared,
                              'cancel_ack_by', v_actor);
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
      -- 먼저 빼기 요청된 시리얼 → 최근 스캔 순으로 회수
      for v_pick in
        select ps.*
          from public.fc_pick_serials ps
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
        -- 남은 초과분은 시리얼 없는 피킹분(수동·품목코드)에서 깎는다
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

  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = v_order.order_id and so.removed_at is null
   limit 1;

  if v_remaining = 0 then
    if v_order.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED') then
      update public.fc_orders
         set stage = 'PICKED', picked_at = coalesce(picked_at, now()), verified_at = null, stage_updated_at = now()
       where order_id = v_order.order_id;
      if v_ship_id is not null then
        perform public.fc_reset_shipment_verification(v_ship_id);
        perform public.fc_recompute_shipment(v_ship_id);
      end if;
    end if;
  elsif v_order.stage in ('PICKED', 'PACKED') then
    update public.fc_orders
       set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
     where order_id = v_order.order_id;
    if v_ship_id is not null then
      perform public.fc_reset_shipment_verification(v_ship_id);
      perform public.fc_recompute_shipment(v_ship_id);
    end if;
  end if;

  update public.fc_orders
     set cancel_ack_at = now(), cancel_ack_by = v_actor, stage_updated_at = now()
   where order_id = v_order.order_id;

  if v_remaining = 0 then
    perform public.fc_auto_pair_order(v_order.order_id);
  end if;

  return jsonb_build_object('ok', true, 'order_id', v_order.order_id, 'action', 'ACKED',
                            'cancel_kind', 'PARTIAL',
                            'stage', case when v_remaining = 0 then 'PICKED' else 'PICKING' end,
                            'remaining', v_remaining, 'released_serials', v_released,
                            'cleared_manual', v_cleared, 'cancel_ack_by', v_actor);
end;
$$;

-- 카페24 상태 동기화(폴러 자동 마감) — 003 재정의 + 취소 확인 배너용 필드 기록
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
  v_ship_id bigint;
  v_needed int;
  v_excess int;
  v_ser record;
  v_action text := 'NOOP';
  v_new_stage text;
  v_sig text;
  v_prev_stage text;
  v_unacked boolean := false;
begin
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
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
    -- 묶음에서 제거 후 재계산
    select so.shipment_id into v_ship_id
      from public.fc_shipment_orders so
     where so.order_id = p_order_id and so.removed_at is null
     limit 1;
    if v_ship_id is not null then
      perform public.fc_recompute_shipment(v_ship_id);
    end if;

    -- 취소 확인 배너: 이미 전체 취소로 경고 중이면 그대로, 새 취소면 cancel_ack_at 을 비운다.
    -- 발송·마감된 뒤(반품완료 등)나 이미 취소 상태였던 주문은 경고 없이 자동 확인 처리.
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
                              'cancel_kind', 'FULL', 'cancel_unacked', coalesce(v_unacked, false));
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

    perform public.fc_finalize_shipped_order(p_order_id, '', 'server:cafe24-sync', v_status);

    for v_link in
      select so.shipment_id from public.fc_shipment_orders so
       where so.order_id = p_order_id and so.removed_at is null
    loop
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = 'CAFE24_ALREADY_SHIPPED'
       where order_id = p_order_id and shipment_id = v_link.shipment_id and removed_at is null;
      perform public.fc_recompute_shipment(v_link.shipment_id);
    end loop;

    v_new_stage := case when v_status in ('N40', 'N50') then 'CLOSED' else 'SHIPPED' end;
    update public.fc_orders
       set stage = v_new_stage, closed_at = coalesce(closed_at, now()),
           close_reason = 'CAFE24_' || v_status, stage_updated_at = now()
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
             stage_updated_at = now()
       where order_id = p_order_id;
      -- 이미 피킹한 수량이 남은 필요 수량을 넘으면 빼기 요청 표시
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
-- 6. 기존 RPC 보강(재정의): fc_pick_open_order · fc_pick_unscan
-- ---------------------------------------------------------------------

-- 주문서 열기: items 에 manual_picked_qty 추가
create or replace function public.fc_pick_open_order(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
    'already_picked', v_order.stage in ('PICKED', 'PACKED'),
    'printed_at', v_order.printed_at, 'picked_at', v_order.picked_at,
    'receiver_name', v_order.receiver_name, 'receiver_phone', v_order.receiver_phone,
    'receiver_address', v_order.receiver_address, 'shipping_memo', v_order.shipping_memo,
    'carrier_kind', v_order.carrier_kind, 'carrier_name', v_order.carrier_name,
    'cafe24_status', v_order.cafe24_status, 'cancel_kind', v_order.cancel_kind,
    'cancel_ack_at', v_order.cancel_ack_at, 'items', v_items
  );
end;
$$;

-- 1차 피킹 스캔 취소: 수동 확인 수량이 있으면 수동 수량부터 되돌린다(manual_picked_qty 동기 유지)
create or replace function public.fc_pick_unscan(
  p_order_id text,
  p_order_item_id text default null,
  p_serial_no text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_order record;
  v_item record;
  v_pick record;
  v_serial record;
  v_remaining int := 0;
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
    update public.fc_serials
       set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
           version = version + 1, updated_at = now()
     where serial_no = v_serial_no;
    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
    ) values (v_serial_no, 'UNSCAN', 'RESERVED', 'IN_STOCK', p_order_id, v_pick.order_item_id, v_actor, '1차 피킹 스캔 취소');

    update public.fc_order_items
       set picked_qty = greatest(0, picked_qty - 1),
           boxed_qty = greatest(0, boxed_qty - 1),
           reserved_qty = reserved_qty + 1,
           updated_at = now()
     where order_item_id = v_pick.order_item_id;
    perform public.fc_refresh_item_status(v_pick.order_item_id);

    update public.fc_item_stock
       set boxed_qty = greatest(0, boxed_qty - 1),
           in_stock_qty = in_stock_qty + 1,
           reserved_qty = reserved_qty + 1,
           version = version + 1, updated_at = now()
     where sku = v_serial.sku;
    perform public.fc_touch_outbox(v_serial.sku, 'PICK_UNSCAN');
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
  if v_remaining > 0 and v_order.stage in ('PICKED', 'PACKED') then
    update public.fc_orders set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
     where order_id = p_order_id;
  end if;
  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'remaining', v_remaining);
end;
$$;

-- ---------------------------------------------------------------------
-- 7. 레거시 취소건 백필 · 기존 PICKED 자동 짝짓기 1회 실행
-- ---------------------------------------------------------------------
update public.fc_orders
   set cancel_kind = 'FULL',
       cancel_sig = 'FULL',
       cancel_detected_at = coalesce(cancel_detected_at, closed_at, updated_at, now()),
       cancel_ack_at = coalesce(cancel_ack_at, now()),
       cancel_ack_by = coalesce(cancel_ack_by, 'system:migration_004')
 where stage = 'CANCELED' and cancel_kind is null;

-- ---------------------------------------------------------------------
-- 8. 권한(GRANT)
-- ---------------------------------------------------------------------
do $$
declare
  fn text;
  user_fns text[] := array[
    'fc_manual_pick_item(text, text, integer)',
    'fc_manual_pick_order(text)',
    'fc_cancel_ack(text)',
    'fc_auto_pair_scan()',
    'fc_pick_open_order(text)',
    'fc_pick_unscan(text, text, text)'
  ];
  internal_fns text[] := array[
    'fc_norm_pair_text(text)',
    'fc_norm_pair_phone(text)',
    'fc_recipient_pair_key(text, text, text)',
    'fc_cancel_sig(text)',
    'fc_auto_pair_order(text)',
    'fc_auto_pair_all()',
    'fc_trg_auto_pair_after_picked()',
    'fc_trg_unpair_opt_out()',
    'fc_trg_shipment_order_manual_pair()',
    'fc_apply_order_state(text, text, boolean, boolean)'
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

-- 기존 PICKED 주문이 있으면 같은 수령인 기준으로 한 번 묶어 둔다(멱등)
select public.fc_auto_pair_all();

comment on function public.fc_manual_pick_item(text, text, integer) is '1차 피킹 수동 확인: 스캔 없이 품목 줄 수량만 manual_picked_qty·picked_qty 에 기록';
comment on function public.fc_manual_pick_order(text) is '1차 피킹 전체 수동 확인: 남은 필요 수량을 전부 manual_picked_qty·picked_qty 에 기록';
comment on function public.fc_auto_pair_order(text) is '수령인(정규화 이름+연락처+주소) 기준 자동 짝짓기: 같은 키 2장 이상이면 fc_shipments AUTO 묶음';
comment on function public.fc_auto_pair_scan() is '발송 대기 자동 짝짓기 재스캔(멱등 · can_outbound)';
comment on function public.fc_cancel_ack(text) is '취소 확인: cancel_ack_at/by 기록, FULL 은 피킹분 정리, PARTIAL 은 초과분 정리 후 계속 진행';
comment on column public.fc_orders.auto_pair_opt_out is '짝짓기 해제로 수동 분리된 주문 — 자동 짝짓기 제외';
comment on column public.fc_shipments.pair_mode is 'AUTO=수령인 자동 짝짓기, MANUAL=수동 짝짓기';
