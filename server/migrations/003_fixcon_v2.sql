-- =====================================================================
-- fixcon-wms v2 전면 리뉴얼 마이그레이션 (003)
--   ① 주문번호 1:1 문서 파이프라인: fc_orders.stage / printed_at / picked_at / verified_at / closed_at 등
--   ② 수동 짝짓기 그룹(패키지) = 기존 fc_shipments 재사용 + fc_shipment_orders.verified_at
--   ③ 1차 피킹(시리얼/품목 바코드) RPC + fc_pick_serials
--   ④ 2차 검수(송장 스캔 → 주문서 바코드) 원자적 RPC
--   ⑤ 카페24 상태 동기화(자동 마감) RPC + 발송처리 결과의 v2 stage/재고 반영
--   ⑥ 대표 썸네일 fc_items.image_url, Realtime fc_orders 추가
-- 기존 데이터(fc_items·fc_item_stock·fc_serials·fc_serial_events·fc_orders 등)는 삭제하지 않는다.
-- 멱등: 여러 번 실행해도 안전.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 기존 테이블 확장
-- ---------------------------------------------------------------------
alter table public.fc_items add column if not exists image_url text;
alter table public.fc_items add column if not exists image_synced_at timestamptz;

alter table public.fc_orders add column if not exists stage text not null default 'NEW';
alter table public.fc_orders add column if not exists printed_at timestamptz;
alter table public.fc_orders add column if not exists last_printed_at timestamptz;
alter table public.fc_orders add column if not exists print_count integer not null default 0;
alter table public.fc_orders add column if not exists picked_at timestamptz;
alter table public.fc_orders add column if not exists verified_at timestamptz;
alter table public.fc_orders add column if not exists closed_at timestamptz;
alter table public.fc_orders add column if not exists close_reason text;
alter table public.fc_orders add column if not exists cafe24_status text;
alter table public.fc_orders add column if not exists cafe24_checked_at timestamptz;
alter table public.fc_orders add column if not exists stage_updated_at timestamptz;

alter table public.fc_order_items add column if not exists picked_qty integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fc_orders_stage_chk') then
    alter table public.fc_orders add constraint fc_orders_stage_chk
      check (stage in ('NEW','PICKING','PICKED','PACKED','SHIPPED','CLOSED','CANCELED'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'fc_order_items_picked_qty_chk') then
    alter table public.fc_order_items add constraint fc_order_items_picked_qty_chk check (picked_qty >= 0);
  end if;
end $$;

create index if not exists idx_fc_orders_stage on public.fc_orders (stage, ordered_at desc);
create index if not exists idx_fc_orders_printed on public.fc_orders (printed_at) where printed_at is null;
create index if not exists idx_fc_orders_cafe24_checked on public.fc_orders (cafe24_checked_at);
create index if not exists idx_fc_order_items_picked on public.fc_order_items (order_id, picked_qty);

alter table public.fc_shipments add column if not exists verified_at timestamptz;
alter table public.fc_shipments add column if not exists verified_by text;
alter table public.fc_shipments add column if not exists source text not null default 'MANUAL';

alter table public.fc_shipment_orders add column if not exists verified_at timestamptz;
alter table public.fc_shipment_orders add column if not exists verified_by text;

do $$
begin
  if exists (select 1 from pg_constraint where conname = 'fc_shipment_orders_link_type_check') then
    alter table public.fc_shipment_orders drop constraint fc_shipment_orders_link_type_check;
  end if;
  alter table public.fc_shipment_orders add constraint fc_shipment_orders_link_type_check
    check (link_type in ('PRIMARY','MERGED_ADDITION','SPLIT_BOX','PAIRED'));
end $$;

-- ---------------------------------------------------------------------
-- 2. 1차 피킹 시리얼 바인딩(그룹 생성 전)
-- ---------------------------------------------------------------------
create table if not exists public.fc_pick_serials (
  id               bigserial primary key,
  order_id         text not null references public.fc_orders(order_id) on delete cascade,
  order_item_id    text not null references public.fc_order_items(order_item_id) on delete cascade,
  serial_no        text not null references public.fc_serials(serial_no),
  sku              text not null references public.fc_items(sku),
  scanned_at       timestamptz not null default now(),
  scanned_by       text not null default '',
  unpick_requested boolean not null default false,
  released_at      timestamptz,
  release_reason   text
);
create unique index if not exists uq_fc_pick_serials_active on public.fc_pick_serials(serial_no) where released_at is null;
create index if not exists idx_fc_pick_serials_item on public.fc_pick_serials(order_item_id) where released_at is null;
create index if not exists idx_fc_pick_serials_order on public.fc_pick_serials(order_id) where released_at is null;

alter table public.fc_pick_serials enable row level security;
drop policy if exists fc_read on public.fc_pick_serials;
create policy fc_read on public.fc_pick_serials for select to authenticated using (public.wms_is_active_user());
revoke all on public.fc_pick_serials from anon;
grant select on public.fc_pick_serials to authenticated;

-- Realtime: 신규 주문 알림(펄스/소리)용 fc_orders 구독
do $$
begin
  begin
    alter publication supabase_realtime add table public.fc_orders;
  exception when duplicate_object then null;
  end;
end $$;

-- ---------------------------------------------------------------------
-- 3. v1 자동 합포장 박스 아카이브 (삭제 금지: 이력/FK 보존)
--    기존 OPEN 자동 박스는 모두 VOIDED + note 표시, 링크는 해제해 v2 에서 새로 짝짓게 한다.
--    (이미 송장이 붙은 박스도 번호를 note 에 보존하고 해제; v2 화면은 주문번호 1장씩 새로 시작)
-- ---------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select s.shipment_id, s.tracking_no, s.status
      from public.fc_shipments s
     where s.status in ('OPEN','PACKED','DISPATCH_PENDING')
       and coalesce(s.source, 'MANUAL') <> 'V2'
  loop
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = 'v1_auto_merge_archive'
     where shipment_id = r.shipment_id and removed_at is null;
    update public.fc_shipments
       set status = 'VOIDED',
           voided_at = coalesce(voided_at, now()),
           dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
           note = trim(coalesce(note, '') || ' | v1_auto_merge_archive' ||
                       case when coalesce(tracking_no, '') <> '' then ' tracking=' || tracking_no else '' end),
           updated_at = now()
     where shipment_id = r.shipment_id;
  end loop;
end $$;

-- v2 에서 새로 만든 박스는 source='V2'
alter table public.fc_shipments alter column source set default 'V2';
update public.fc_shipments set source = 'V2' where source = 'MANUAL';

-- 기존 취소/발송완료 주문의 stage 초기값 보정(안전: 실제 카페24 상태 동기화는 별도 실행)
update public.fc_orders
   set stage = 'CANCELED', closed_at = coalesce(closed_at, updated_at, now()), close_reason = coalesce(close_reason, 'LEGACY_CANCELED')
 where canceled = true and stage = 'NEW';
update public.fc_orders
   set stage = 'CLOSED', closed_at = coalesce(closed_at, updated_at, now()), close_reason = coalesce(close_reason, 'LEGACY_STATUS')
 where canceled = false and upper(coalesce(order_status_summary, '')) in ('N30','N40','N50')
   and stage = 'NEW';

-- ---------------------------------------------------------------------
-- 4. 헬퍼 함수
-- ---------------------------------------------------------------------

-- 그룹(패키지) 재계산: 활성 링크 기준 상태·대표 주문 정리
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
    update public.fc_shipments
       set status = 'VOIDED', voided_at = coalesce(voided_at, now()), tracking_no = null,
           verified_at = null, verified_by = null, packed_at = null,
           dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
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

-- 그룹 검수 초기화 (멤버·송장 변경 시 재검수 강제)
create or replace function public.fc_reset_shipment_verification(p_shipment_id bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.fc_orders o
     set stage = 'PICKED', verified_at = null, stage_updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and o.order_id = so.order_id and o.stage = 'PACKED';
  update public.fc_shipment_orders
     set verified_at = null, verified_by = null
   where shipment_id = p_shipment_id and removed_at is null;
  update public.fc_shipments
     set status = 'OPEN', verified_at = null, verified_by = null, packed_at = null,
         dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
         updated_at = now()
   where shipment_id = p_shipment_id and status in ('OPEN', 'PACKED');
end;
$$;

-- 주문 출고 확정: 품목 SHIPPED + 시리얼(픽/배송) SHIPPED + 미부착/창고 수량·예약 차감
create or replace function public.fc_finalize_shipped_order(
  p_order_id text,
  p_tracking text default '',
  p_actor text default 'server:dispatch',
  p_cafe24_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

-- ---------------------------------------------------------------------
-- 5. 주문서 인쇄 기록 · 1차 피킹 RPC
-- ---------------------------------------------------------------------
create or replace function public.fc_mark_order_printed(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

create or replace function public.fc_unmark_order_printed(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  update public.fc_orders set printed_at = null, stage_updated_at = now() where order_id = p_order_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  return jsonb_build_object('ok', true, 'order_id', p_order_id);
end;
$$;

-- 주문서 바코드 스캔 → 주문 상태·품목 목록 반환(취소·보류 재확인 포함)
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
           'picked_qty', oi.picked_qty, 'boxed_qty', oi.boxed_qty,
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
    'cafe24_status', v_order.cafe24_status, 'items', v_items
  );
end;
$$;

-- 1차 피킹 스캔: 시리얼(FC…) 또는 품목 바코드(variant_code/SKU/product_code) 자동 판별
create or replace function public.fc_pick_scan(p_order_id text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  if v_order.stage in ('PICKED', 'PACKED') then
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
    if v_serial.status <> 'IN_STOCK' then
      return jsonb_build_object('ok', false, 'error', 'bad_status',
        'message', '지금 상태로는 스캔할 수 없습니다(' || v_serial.status || '): ' || v_code);
    end if;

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
    insert into public.fc_pick_serials (order_id, order_item_id, serial_no, sku, scanned_by)
    values (v_order.order_id, v_item.order_item_id, v_code, v_serial.sku, v_actor);

    update public.fc_serials
       set status = 'RESERVED', reserved_order_item_id = v_item.order_item_id,
           reserved_shipment_id = null, reserved_at = now(),
           version = version + 1, updated_at = now()
     where serial_no = v_code;

    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
    ) values (
      v_code, 'PICK_SCANNED', 'IN_STOCK', 'RESERVED', v_order.order_id, v_item.order_item_id,
      v_actor, '1차 피킹 스캔'
    );

    update public.fc_item_stock
       set in_stock_qty = greatest(0, in_stock_qty - 1),
           boxed_qty = boxed_qty + 1,
           reserved_qty = greatest(0, reserved_qty - 1),
           version = version + 1, updated_at = now()
     where sku = v_serial.sku;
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
    'ok', true, 'mode', v_mode, 'order_id', v_order.order_id,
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
$$;

-- 1차 피킹 스캔 취소(오스캔 되돌리기)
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
    -- 시리얼로 찍은 수량은 먼저 시리얼 칩에서 취소하도록 안내
    if v_item.boxed_qty > 0 and v_item.picked_qty <= v_item.boxed_qty then
      return jsonb_build_object('ok', false, 'error', 'serial_bound',
        'message', '이 품목은 고유번호로 스캔된 수량입니다. 고유번호 칩의 ✕ 로 취소하세요');
    end if;
    update public.fc_order_items set picked_qty = picked_qty - 1, updated_at = now()
     where order_item_id = v_item.order_item_id;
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

-- 취소로 회수 요청된 1차 피킹 시리얼의 실물 회수 확인
create or replace function public.fc_pick_unpick_confirm(p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_pick record;
  v_serial record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select ps.*, oi.order_id, oi.sku into v_pick
    from public.fc_pick_serials ps
    join public.fc_order_items oi on oi.order_item_id = ps.order_item_id
   where ps.serial_no = v_serial_no and ps.released_at is null
   for update of ps;
  if v_pick.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '1차 피킹에 담긴 고유번호가 아닙니다: ' || v_serial_no);
  end if;
  if not v_pick.unpick_requested then
    return jsonb_build_object('ok', false, 'error', 'not_requested', 'message', '취소로 회수 요청된 시리얼이 아닙니다. 피킹 스캔 취소를 이용하세요');
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  update public.fc_pick_serials set released_at = now(), release_reason = 'UNPICK', unpick_requested = false where id = v_pick.id;
  update public.fc_serials
     set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
         version = version + 1, updated_at = now()
   where serial_no = v_serial_no;
  insert into public.fc_serial_events (
    serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
  ) values (v_serial_no, 'UNPICK_CONFIRMED', 'RESERVED', 'IN_STOCK', v_pick.order_id, v_pick.order_item_id, v_actor, '1차 피킹 취소분 실물 회수 확인');
  update public.fc_order_items
     set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
   where order_item_id = v_pick.order_item_id;
  perform public.fc_refresh_item_status(v_pick.order_item_id);
  update public.fc_item_stock
     set boxed_qty = greatest(0, boxed_qty - 1), in_stock_qty = in_stock_qty + 1,
         version = version + 1, updated_at = now()
   where sku = v_serial.sku;
  perform public.fc_touch_outbox(v_serial.sku, 'PICK_UNPICK');
  return jsonb_build_object('ok', true, 'serial_no', v_serial_no, 'sku', v_serial.sku);
end;
$$;

-- ---------------------------------------------------------------------
-- 6. 발송 대기: 수동 짝짓기 · 해제 · 송장 입력/수정 · 2차 검수
-- ---------------------------------------------------------------------

-- 단건 송장 입력용: 주문서에 활성 그룹(패키지)이 없으면 1장짜리로 만든다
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
  v_today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = p_order_id and so.removed_at is null limit 1;
  if v_ship_id is not null then
    return jsonb_build_object('ok', true, 'shipment_id', v_ship_id, 'created', false);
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

-- 선택 주문서 2장 이상 짝짓기(같은 그룹으로 묶기)
create or replace function public.fc_pair_orders(p_order_ids text[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

create or replace function public.fc_unpair_shipment(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
     set stage = case when stage = 'PACKED' then 'PICKED' else stage end,
         verified_at = null, stage_updated_at = now()
   where order_id = any(v_ids) and stage in ('PACKED', 'PICKED');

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
$$;

-- 송장 입력/수정 (검수 시작된 묶음이면 검수 초기화)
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
  v_reset boolean := false;
  v_members int := 0;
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
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음에는 송장을 넣을 수 없습니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'DISPATCH_PENDING')
     or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked', 'message', '발송처리된 묶음은 송장을 바꿀 수 없습니다');
  end if;
  if exists (select 1 from public.fc_shipments s2 where s2.tracking_no = v_tracking and s2.shipment_id <> p_shipment_id) then
    return jsonb_build_object('ok', false, 'error', 'tracking_exists', 'message', '다른 묶음에 이미 쓰인 송장번호입니다: ' || v_tracking);
  end if;
  select count(*) into v_members from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null;
  if v_members = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;

  v_reset := (v_ship.status = 'PACKED') or (v_ship.verified_at is not null)
             or exists (select 1 from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null and verified_at is not null);

  if v_reset then
    perform public.fc_reset_shipment_verification(p_shipment_id);
  end if;

  update public.fc_shipments
     set tracking_no = v_tracking,
         tracking_issued_at = coalesce(tracking_issued_at, now()),
         verified_at = case when v_reset then null else verified_at end,
         note = trim(coalesce(note, '') || case when v_reset then ' | 송장 변경 검수 초기화' else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'tracking_no', v_tracking,
                            'reset_verification', v_reset, 'members', v_members);
end;
$$;

-- 송장 스캔 조회 (2차 검수 화면)
create or replace function public.fc_lookup_tracking(p_tracking_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false);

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
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null;

  return jsonb_build_object('ok', true,
    'shipment', jsonb_build_object('shipment_id', v_ship.shipment_id, 'tracking_no', v_ship.tracking_no,
      'status', v_ship.status, 'dispatch_status', v_ship.dispatch_status,
      'verified_at', v_ship.verified_at, 'recipient_name', v_ship.recipient_name, 'wave_date', v_ship.wave_date),
    'orders', v_orders, 'total', v_total, 'verified', v_verified,
    'all_verified', v_total > 0 and v_verified >= v_total);
end;
$$;

-- 2차 최종 검수: 송장번호 + 주문서 바코드(주문번호) → 원자적 verified 처리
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
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문서입니다 — 묶음에서 빼세요: ' || v_oid);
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

-- 무송장 출고 완료 (퀵배송·방문 수령·픽스콘 자체배송 등): 검수 없이 출고 확정
create or replace function public.fc_order_manual_ship(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
  v_link record;
  v_ship_id bigint;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  -- 활성 묶음이 있으면 해제(파트너 주문이 남으면 재계산)
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so where so.order_id = p_order_id and so.removed_at is null limit 1;
  if v_ship_id is not null then
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = 'MANUAL_SHIP'
     where order_id = p_order_id and shipment_id = v_ship_id and removed_at is null;
    update public.fc_shipments set updated_at = now() where shipment_id = v_ship_id;
  end if;

  perform public.fc_finalize_shipped_order(p_order_id, '', v_actor, null);

  if v_ship_id is not null then
    perform public.fc_recompute_shipment(v_ship_id);
  end if;

  update public.fc_orders
     set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
         closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
         stage_updated_at = now()
   where order_id = p_order_id;

  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'stage', 'SHIPPED');
end;
$$;

-- ---------------------------------------------------------------------
-- 7. 카페24 상태 동기화(폴러 자동 마감) — service_role 전용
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
  v_ship_id bigint;
  v_needed int;
  v_excess int;
  v_ser record;
  v_action text := 'NOOP';
  v_new_stage text;
begin
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  update public.fc_orders
     set cafe24_status = v_status, cafe24_checked_at = now()
   where order_id = p_order_id;

  -- 취소/반품완료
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
      from public.fc_shipment_orders so where so.order_id = p_order_id and so.removed_at is null limit 1;
    if v_ship_id is not null then
      perform public.fc_recompute_shipment(v_ship_id);
    end if;
    update public.fc_orders
       set canceled = true, stage = 'CANCELED', closed_at = coalesce(closed_at, now()),
           close_reason = coalesce(close_reason, 'CAFE24_CANCELED'), stage_updated_at = now()
     where order_id = p_order_id;
    return jsonb_build_object('ok', true, 'action', 'CANCELED', 'stage', 'CANCELED');
  end if;

  -- 이미 발송됨(N30/N40/N50) → 자동 마감
  if coalesce(p_shipped, false) or v_status in ('N30', 'N40', 'N50') then
    -- 발송처리 잡이 진행 중이면 건드리지 않는다
    if exists (
      select 1 from public.fc_dispatch_job_items i
        join public.fc_dispatch_jobs j on j.job_id = i.job_id
       where i.order_id = p_order_id and j.status in ('QUEUED', 'RUNNING')
         and i.status in ('PENDING', 'SENDING')
    ) then
      return jsonb_build_object('ok', true, 'action', 'SKIP_IN_FLIGHT');
    end if;
    -- 발송처리 잡으로 이미 확정된 주문이면 마감 상태만 맞춘다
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

    -- 활성 묶음에서 분리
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

  -- 활성(미발송) 상태: 이미 마감된 주문은 되돌리지 않는다
  if v_order.stage in ('SHIPPED', 'CLOSED', 'CANCELED') then
    return jsonb_build_object('ok', true, 'action', 'IGNORE_TERMINAL', 'stage', v_order.stage);
  end if;
  if upper(coalesce(v_order.paid, '')) = 'T' then
    perform public.fc_reserve_order(p_order_id);
    return jsonb_build_object('ok', true, 'action', 'ACTIVE', 'stage', v_order.stage, 'status', v_status);
  end if;
  return jsonb_build_object('ok', true, 'action', 'UNPAID', 'stage', v_order.stage, 'status', v_status);
end;
$$;

-- ---------------------------------------------------------------------
-- 8. 기존 fc_confirm_dispatch_result 를 v2 최종확정 함수 사용으로 교체
--    (성공 시 fc_finalize_shipped_order 로 품목 SHIPPED + 미부착/창고 차감 + 시리얼 SHIPPED + stage SHIPPED)
-- ---------------------------------------------------------------------
create or replace function public.fc_confirm_dispatch_result(
  p_job_item_id bigint,
  p_ok boolean,
  p_refusal_code text default null,
  p_http_status integer default null,
  p_message text default '',
  p_response jsonb default '{}'::jsonb,
  p_already_sent boolean default false,
  p_dry_run boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

-- ---------------------------------------------------------------------
-- 9. 권한(GRANT)
-- ---------------------------------------------------------------------
do $$
declare
  fn text;
  user_fns text[] := array[
    'fc_mark_order_printed(text)',
    'fc_unmark_order_printed(text)',
    'fc_pick_open_order(text)',
    'fc_pick_scan(text, text)',
    'fc_pick_unscan(text, text, text)',
    'fc_pick_unpick_confirm(text)',
    'fc_ensure_order_shipment(text)',
    'fc_pair_orders(text[])',
    'fc_unpair_shipment(bigint)',
    'fc_set_tracking(bigint, text)',
    'fc_lookup_tracking(text)',
    'fc_verify_order_in_shipment(text, text)',
    'fc_order_manual_ship(text)'
  ];
  service_fns text[] := array[
    'fc_apply_order_state(text, text, boolean, boolean)',
    'fc_recompute_shipment(bigint)',
    'fc_reset_shipment_verification(bigint)',
    'fc_finalize_shipped_order(text, text, text, text)'
  ];
begin
  foreach fn in array user_fns loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  foreach fn in array service_fns loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  execute 'revoke all on function public.fc_confirm_dispatch_result(bigint, boolean, text, integer, text, jsonb, boolean, boolean) from public, anon, authenticated';
  execute 'grant execute on function public.fc_confirm_dispatch_result(bigint, boolean, text, integer, text, jsonb, boolean, boolean) to service_role';
end $$;

comment on function public.fc_pick_scan(text, text) is 'v2 1차 피킹: 시리얼(FC…) 또는 품목 바코드 스캔 → picked_qty, 전 수량 시 stage=PICKED';
comment on function public.fc_verify_order_in_shipment(text, text) is 'v2 2차 검수: 송장번호+주문서 바코드(order_id) → verified_at, 전원이면 PACKED';
comment on function public.fc_apply_order_state(text, text, boolean, boolean) is 'v2 카페24 상태 동기화: 활성 예약, N30/N40/N50 마감, 취소/반품완료 처리';

-- ---------------------------------------------------------------------
-- 10. 대표 썸네일 반영 RPC + service_role 읽기 권한
-- ---------------------------------------------------------------------
create or replace function public.fc_apply_item_images(p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  it jsonb;
  v_variant text;
  v_url text;
  v_cnt int := 0;
  v_skipped int := 0;
begin
  for it in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_variant := nullif(trim(coalesce(it->>'cafe24_variant_code', '')), '');
    v_url := nullif(trim(coalesce(it->>'image_url', '')), '');
    if v_variant is null then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    update public.fc_items
       set image_url = v_url,
           image_synced_at = now(),
           updated_at = case when coalesce(image_url, '') is distinct from coalesce(v_url, '') then now() else updated_at end
     where cafe24_variant_code = v_variant;
    if found then
      v_cnt := v_cnt + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'updated', v_cnt, 'skipped', v_skipped);
end;
$$;

revoke all on function public.fc_apply_item_images(jsonb) from public, anon, authenticated;
grant execute on function public.fc_apply_item_images(jsonb) to service_role;
grant select on public.fc_pick_serials to service_role;
