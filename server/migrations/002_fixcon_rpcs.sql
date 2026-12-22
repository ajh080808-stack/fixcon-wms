-- fixcon-wms 002 : 시리얼 원장·라벨·박스 합포장·스캔 바인딩·발송처리·반품·실사 RPC
-- 대상: Supabase fixcon-wms (wakmikicathunrjqhgsa) — 001_fixcon_schema.sql 적용 후 실행.
-- 원칙
--   * 모든 변경은 security definer RPC 로만 한다(anon/authenticated 직접 쓰기 정책 없음).
--   * 사용자 RPC 는 첫 줄에 wms_has_permission(...) 를 확인한다.
--   * 서버(service_role) 전용 RPC 는 authenticated 실행 권한을 주지 않는다.
--   * 금액/가격 컬럼·인자는 없다.
--   * 여러 번 실행해도 안전하다(idempotent).

-- =====================================================================
-- 0. 보조 컬럼·인덱스 (멱등)
-- =====================================================================
alter table public.fc_shipment_serials add column if not exists unpick_requested boolean not null default false;
alter table public.fc_shipment_serials add column if not exists unpick_requested_at timestamptz;

alter table public.fc_shipments add column if not exists export_seq integer;
alter table public.fc_shipments add column if not exists split_from bigint;
alter table public.fc_shipments add column if not exists split_to bigint;

alter table public.fc_orders add column if not exists carrier_code text not null default '';
alter table public.fc_orders add column if not exists carrier_name text not null default '';
alter table public.fc_orders add column if not exists carrier_kind text not null default 'ROGEN';
alter table public.fc_order_items add column if not exists carrier_code text not null default '';
alter table public.fc_order_items add column if not exists carrier_name text not null default '';

create unique index if not exists uq_fc_return_queue_open
  on public.fc_return_queue (coalesce(order_item_id, ''), coalesce(claim_code, ''))
  where status = 'OPEN';

create index if not exists idx_fc_shipments_wave on public.fc_shipments (wave_date desc, status);
create index if not exists idx_fc_orders_carrier on public.fc_orders (carrier_kind, paid, canceled);
create index if not exists idx_fc_dispatch_items_status on public.fc_dispatch_job_items (status, next_retry_at);
create index if not exists idx_fc_return_queue_status on public.fc_return_queue (status, detected_at);

-- =====================================================================
-- 1. 내부 보조 함수 (시리얼 체크섬, 발급, outbox, 행위자)
-- =====================================================================

-- Luhn mod 10 체크 자리. 앞 8자리 숫자열을 받아 1자리 검증 숫자를 돌려준다.
create or replace function public.fc_luhn_check(p_digits text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  i int;
  d int;
  sum int := 0;
  alt boolean := false;
  s text := coalesce(p_digits, '');
begin
  if s = '' then
    return '';
  end if;
  for i in reverse length(s)..1 loop
    d := ascii(substr(s, i, 1)) - 48;
    if d < 0 or d > 9 then
      return '';
    end if;
    if alt then
      d := d * 2;
      if d > 9 then
        d := d - 9;
      end if;
    end if;
    sum := sum + d;
    alt := not alt;
  end loop;
  return ((10 - (sum % 10)) % 10)::text;
end;
$$;

-- 'FC' + 8자리 일련 + Luhn 1자리 = 11자. 예 FC00012345?
create or replace function public.fc_serial_valid(p_serial text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
           when coalesce(p_serial, '') ~ '^FC[0-9]{9}$'
             then right(p_serial, 1) = public.fc_luhn_check(substr(p_serial, 3, 8))
           else false
         end;
$$;

create or replace function public.fc_next_serial()
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v bigint;
  p text;
begin
  v := nextval('public.fc_serial_seq');
  if v > 99999999 then
    raise exception '시리얼 일련번호 한도(99,999,999)를 넘었다';
  end if;
  p := lpad(v::text, 8, '0');
  return 'FC' || p || public.fc_luhn_check(p);
end;
$$;

-- 시리얼 번호 정리: 앞뒤 공백·하이픈 제거 + 대문자.
create or replace function public.fc_norm_serial(p_serial text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select upper(regexp_replace(coalesce(p_serial, ''), '[\s\-]+', '', 'g'));
$$;

create or replace function public.fc_actor_name()
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select nullif(trim(coalesce(p.display_name, '')), '') || '(' || p.email || ')'
       from public.user_permissions p where p.user_id = auth.uid()),
    coalesce(auth.uid()::text, '')
  );
$$;

-- 재고 카운터 변경 후 outbox 에 목표 가용 수량을 적재한다(가용 = unlabeled + in_stock - reserved).
create or replace function public.fc_touch_outbox(p_sku text, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_qty int;
  v_ver bigint;
begin
  select greatest(0, s.unlabeled_qty + s.in_stock_qty - s.reserved_qty), s.version
    into v_qty, v_ver
    from public.fc_item_stock s where s.sku = p_sku;
  if v_ver is null then
    return;
  end if;
  insert into public.fc_stock_outbox (sku, target_qty, source_version, reason, status)
  values (p_sku, v_qty, v_ver, coalesce(p_reason, ''), 'PENDING');
end;
$$;

-- 주문 품목의 '필요 수량' = 주문 - 취소 - 출고확정
create or replace function public.fc_needed_qty(p_ordered int, p_canceled int, p_shipped int)
returns int
language sql
immutable
set search_path = public, pg_temp
as $$
  select greatest(0, coalesce(p_ordered, 0) - coalesce(p_canceled, 0) - coalesce(p_shipped, 0));
$$;

-- 박스에 연결된 주문의 품목 상태를 다시 계산한다.
create or replace function public.fc_refresh_item_status(p_order_item_id text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
  update public.fc_order_items set item_status = v_status, updated_at = now()
   where order_item_id = p_order_item_id;
end;
$$;

-- 한 박스의 활성 연결 주문 중 대표(PRIMARY)가 사라졌으면 가장 이른 남은 주문을 대표로 올린다.
create or replace function public.fc_promote_box_primary(p_shipment_id bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ship record;
  v_next record;
  v_primary_alive boolean;
begin
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id;
  if v_ship.shipment_id is null then
    return;
  end if;
  select exists (
    select 1 from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and so.order_id = v_ship.primary_order_id
  ) into v_primary_alive;
  if v_primary_alive then
    return;
  end if;
  select so.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo
    into v_next
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null
   order by so.linked_at asc, so.id asc
   limit 1;
  if v_next.order_id is null then
    return;
  end if;
  update public.fc_shipments
     set primary_order_id = v_next.order_id,
         recipient_name = coalesce(v_next.receiver_name, ''),
         recipient_phone = coalesce(v_next.receiver_phone, ''),
         recipient_address = coalesce(v_next.receiver_address, ''),
         shipping_memo = coalesce(v_next.shipping_memo, ''),
         box_label = coalesce(nullif(v_next.receiver_name, ''), box_label),
         updated_at = now()
   where shipment_id = p_shipment_id;
end;
$$;

revoke all on function public.fc_luhn_check(text) from public, anon;
revoke all on function public.fc_serial_valid(text) from public, anon;
revoke all on function public.fc_next_serial() from public, anon, authenticated;
revoke all on function public.fc_norm_serial(text) from public, anon;
revoke all on function public.fc_actor_name() from public, anon, authenticated;
revoke all on function public.fc_touch_outbox(text, text) from public, anon, authenticated;
revoke all on function public.fc_needed_qty(int, int, int) from public, anon;
revoke all on function public.fc_refresh_item_status(text) from public, anon, authenticated;
revoke all on function public.fc_promote_box_primary(bigint) from public, anon, authenticated;
grant execute on function public.fc_luhn_check(text) to authenticated;
grant execute on function public.fc_serial_valid(text) to authenticated;
grant execute on function public.fc_norm_serial(text) to authenticated;
grant execute on function public.fc_needed_qty(int, int, int) to authenticated;

-- =====================================================================
-- 2. 입고·시리얼 발급 (설계 3-9, 5-2)
-- =====================================================================
create or replace function public.fc_receive_and_generate(
  p_sku text,
  p_qty integer,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_qty int := coalesce(p_qty, 0);
  v_item record;
  v_receipt_id bigint;
  v_serial text;
  v_serials text[] := '{}'::text[];
  i int;
begin
  if not public.wms_has_permission('can_inbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '입고 처리 권한이 없습니다');
  end if;
  if v_qty < 1 or v_qty > 500 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '수량은 1~500 사이여야 합니다');
  end if;
  select i.sku, i.product_name, i.option_name, i.display_name into v_item
    from public.fc_items i where i.sku = p_sku;
  if v_item.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
  end if;

  perform 1 from public.fc_item_stock where sku = p_sku for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목 재고 행이 없습니다');
  end if;

  insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
  values ('RECEIVE', p_sku, v_qty, coalesce(p_note, ''), v_actor, '')
  returning id into v_receipt_id;

  for i in 1..v_qty loop
    v_serial := public.fc_next_serial();
    insert into public.fc_serials (serial_no, sku, status, origin, receipt_id)
    values (v_serial, p_sku, 'IN_STOCK', 'RECEIVED', v_receipt_id);
    insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note)
    values (v_serial, 'RECEIVED', null, 'IN_STOCK', v_actor, coalesce(p_note, ''));
    v_serials := array_append(v_serials, v_serial);
  end loop;

  update public.fc_item_stock
     set in_stock_qty = in_stock_qty + v_qty,
         version = version + 1,
         updated_at = now()
   where sku = p_sku;
  perform public.fc_touch_outbox(p_sku, 'RECEIVE');

  return jsonb_build_object(
    'ok', true, 'receipt_id', v_receipt_id, 'sku', p_sku,
    'product_name', v_item.product_name, 'option_name', v_item.option_name,
    'display_name', v_item.display_name, 'qty', v_qty, 'serials', to_jsonb(v_serials)
  );
end;
$$;

-- =====================================================================
-- 3. 라벨 배치 (설계 3-9, 5-1 · 5-2)
-- =====================================================================
create or replace function public.fc_label_batch_create(
  p_serials text[],
  p_preset text default 'ILABEL880',
  p_start_cell integer default 1,
  p_kind text default 'RECEIVE',
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_kind text := coalesce(nullif(p_kind, ''), 'RECEIVE');
  v_preset text := coalesce(nullif(p_preset, ''), 'ILABEL880');
  v_start int := greatest(1, coalesce(p_start_cell, 1));
  v_batch_id bigint;
  v_serial text;
  v_idx int := 0;
  v_clean text[] := '{}'::text[];
  v_sku text;
  v_missing text[] := '{}'::text[];
begin
  if not public.wms_has_permission('can_print_label') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '라벨 출력 권한이 없습니다');
  end if;
  if v_kind not in ('RECEIVE', 'INITIAL_BULK', 'JIT', 'REPRINT') then
    return jsonb_build_object('ok', false, 'error', 'bad_kind', 'message', '알 수 없는 라벨 배치 종류입니다');
  end if;
  if v_preset not in ('ILABEL880', 'CL923', 'THERMAL_40x20', 'THERMAL_50x30', 'THERMAL_60x40') then
    return jsonb_build_object('ok', false, 'error', 'bad_preset', 'message', '알 수 없는 라벨 규격입니다');
  end if;

  foreach v_serial in array coalesce(p_serials, '{}'::text[]) loop
    v_serial := public.fc_norm_serial(v_serial);
    if v_serial = '' or v_serial = any(v_clean) then
      continue;
    end if;
    if not exists (select 1 from public.fc_serials where serial_no = v_serial) then
      v_missing := array_append(v_missing, v_serial);
      continue;
    end if;
    v_clean := array_append(v_clean, v_serial);
  end loop;

  if array_length(v_clean, 1) is null then
    return jsonb_build_object('ok', false, 'error', 'no_serials', 'message', '라벨을 만들 시리얼이 없습니다',
                              'missing', to_jsonb(v_missing));
  end if;
  if array_length(v_clean, 1) > 800 then
    return jsonb_build_object('ok', false, 'error', 'too_many', 'message', '한 배치는 800매까지입니다');
  end if;

  insert into public.fc_label_batches (kind, preset, start_cell, cell_count, status, created_by, note)
  values (v_kind, v_preset, v_start, array_length(v_clean, 1), 'CREATED', v_actor, coalesce(p_note, ''))
  returning batch_id into v_batch_id;

  foreach v_serial in array v_clean loop
    select sku into v_sku from public.fc_serials where serial_no = v_serial;
    insert into public.fc_label_batch_serials (batch_id, serial_no, cell_no, sku)
    values (v_batch_id, v_serial, v_start + v_idx, v_sku);
    v_idx := v_idx + 1;
  end loop;

  return jsonb_build_object(
    'ok', true, 'batch_id', v_batch_id, 'kind', v_kind, 'preset', v_preset,
    'start_cell', v_start, 'cell_count', array_length(v_clean, 1),
    'serials', to_jsonb(v_clean), 'missing', to_jsonb(v_missing)
  );
end;
$$;

-- 초기 벌크: 미부착 버킷에서 시리얼을 발행(origin INITIAL_BULK, IN_STOCK)하고 라벨 배치까지 한 번에 만든다.
create or replace function public.fc_initial_bulk_generate(
  p_sku text,
  p_qty integer,
  p_preset text default 'ILABEL880',
  p_start_cell integer default 1,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_qty int := coalesce(p_qty, 0);
  v_preset text := coalesce(nullif(p_preset, ''), 'ILABEL880');
  v_start int := greatest(1, coalesce(p_start_cell, 1));
  v_stock record;
  v_receipt_id bigint;
  v_batch_id bigint;
  v_serial text;
  v_serials text[] := '{}'::text[];
  i int;
begin
  if not public.wms_has_permission('can_print_label') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '라벨 출력 권한이 없습니다');
  end if;
  if v_qty < 1 or v_qty > 800 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '수량은 1~800 사이여야 합니다');
  end if;
  if v_preset not in ('ILABEL880', 'CL923', 'THERMAL_40x20', 'THERMAL_50x30', 'THERMAL_60x40') then
    return jsonb_build_object('ok', false, 'error', 'bad_preset', 'message', '알 수 없는 라벨 규격입니다');
  end if;

  select * into v_stock from public.fc_item_stock where sku = p_sku for update;
  if v_stock.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
  end if;
  if v_stock.unlabeled_qty < v_qty then
    return jsonb_build_object('ok', false, 'error', 'insufficient_unlabeled',
      'message', '미부착 수량이 부족합니다(남은 ' || v_stock.unlabeled_qty || '개)');
  end if;

  insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
  values ('INITIAL_LOAD', p_sku, v_qty, coalesce(nullif(p_note, ''), '초기 벌크 라벨 발행'), v_actor, '')
  returning id into v_receipt_id;

  for i in 1..v_qty loop
    v_serial := public.fc_next_serial();
    insert into public.fc_serials (serial_no, sku, status, origin, receipt_id)
    values (v_serial, p_sku, 'IN_STOCK', 'INITIAL_BULK', v_receipt_id);
    insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note)
    values (v_serial, 'RECEIVED', null, 'IN_STOCK', v_actor, '초기 벌크 발행');
    v_serials := array_append(v_serials, v_serial);
  end loop;

  update public.fc_item_stock
     set unlabeled_qty = unlabeled_qty - v_qty,
         in_stock_qty = in_stock_qty + v_qty,
         version = version + 1,
         updated_at = now()
   where sku = p_sku;

  update public.fc_items
     set migration_status = case when migration_status in ('UNLABELED', 'AUDITED') then 'LABELING' else migration_status end,
         updated_at = now()
   where sku = p_sku;

  insert into public.fc_label_batches (kind, preset, start_cell, cell_count, status, created_by, note)
  values ('INITIAL_BULK', v_preset, v_start, v_qty, 'CREATED', v_actor, coalesce(p_note, ''))
  returning batch_id into v_batch_id;

  for i in 1..v_qty loop
    insert into public.fc_label_batch_serials (batch_id, serial_no, cell_no, sku)
    values (v_batch_id, v_serials[i], v_start + i - 1, p_sku);
  end loop;

  perform public.fc_touch_outbox(p_sku, 'INITIAL_BULK_ISSUE');

  return jsonb_build_object(
    'ok', true, 'batch_id', v_batch_id, 'receipt_id', v_receipt_id, 'sku', p_sku,
    'qty', v_qty, 'preset', v_preset, 'start_cell', v_start, 'serials', to_jsonb(v_serials)
  );
end;
$$;

create or replace function public.fc_label_batch_confirm(p_batch_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_batch record;
  v_ser record;
  v_printed int := 0;
begin
  if not public.wms_has_permission('can_print_label') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '라벨 출력 권한이 없습니다');
  end if;
  select * into v_batch from public.fc_label_batches where batch_id = p_batch_id for update;
  if v_batch.batch_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '라벨 배치를 찾을 수 없습니다');
  end if;
  if v_batch.status <> 'CREATED' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '이미 처리된 라벨 배치입니다(상태 ' || v_batch.status || ')');
  end if;

  for v_ser in
    select bs.serial_no, s.label_printed_at
      from public.fc_label_batch_serials bs
      join public.fc_serials s on s.serial_no = bs.serial_no
     where bs.batch_id = p_batch_id
     for update of s
  loop
    update public.fc_serials
       set label_printed_at = coalesce(label_printed_at, now()),
           print_batch_id = p_batch_id,
           version = version + 1,
           updated_at = now()
     where serial_no = v_ser.serial_no;
    insert into public.fc_serial_events (serial_no, event_type, actor, note, payload)
    values (
      v_ser.serial_no,
      case when v_batch.kind = 'REPRINT' or v_ser.label_printed_at is not null then 'LABEL_REPRINTED' else 'LABEL_PRINTED' end,
      v_actor, '라벨 인쇄 완료(batch ' || p_batch_id || ')',
      jsonb_build_object('batch_id', p_batch_id, 'kind', v_batch.kind)
    );
    v_printed := v_printed + 1;
  end loop;

  update public.fc_label_batches
     set status = 'PRINTED', printed_at = now()
   where batch_id = p_batch_id;

  return jsonb_build_object('ok', true, 'batch_id', p_batch_id, 'status', 'PRINTED', 'printed', v_printed);
end;
$$;

create or replace function public.fc_label_batch_attach(p_batch_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_batch record;
  v_ser record;
  v_attached int := 0;
  v_sku text;
  v_conv text[] := '{}'::text[];
  v_stock record;
begin
  if not public.wms_has_permission('can_inbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '입고 처리 권한이 없습니다');
  end if;
  select * into v_batch from public.fc_label_batches where batch_id = p_batch_id for update;
  if v_batch.batch_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '라벨 배치를 찾을 수 없습니다');
  end if;
  if v_batch.status <> 'PRINTED' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '인쇄 완료 확인을 먼저 눌러야 합니다(상태 ' || v_batch.status || ')');
  end if;

  for v_ser in
    select bs.serial_no, s.label_attached_at
      from public.fc_label_batch_serials bs
      join public.fc_serials s on s.serial_no = bs.serial_no
     where bs.batch_id = p_batch_id
     for update of s
  loop
    if v_ser.label_attached_at is null then
      update public.fc_serials
         set label_attached_at = now(), version = version + 1, updated_at = now()
       where serial_no = v_ser.serial_no;
      insert into public.fc_serial_events (serial_no, event_type, actor, note, payload)
      values (v_ser.serial_no, 'LABEL_ATTACHED', v_actor, '라벨 부착 완료(batch ' || p_batch_id || ')',
              jsonb_build_object('batch_id', p_batch_id));
      v_attached := v_attached + 1;
    end if;
  end loop;

  update public.fc_label_batches
     set status = 'ATTACHED', attached_at = now()
   where batch_id = p_batch_id;

  -- 품목 전환 상태 갱신: 미부착 버킷 0 + 부착 안 된 시리얼 0 → CONVERTED + push 잠금 해제
  for v_sku in
    select distinct sku from public.fc_label_batch_serials where batch_id = p_batch_id and sku is not null
  loop
    select * into v_stock from public.fc_item_stock where sku = v_sku for update;
    if v_stock.sku is null then
      continue;
    end if;
    if v_stock.unlabeled_qty = 0 and not exists (
      select 1 from public.fc_serials s
       where s.sku = v_sku and s.status in ('IN_STOCK', 'RESERVED')
         and s.origin <> 'RECEIVED' and s.label_attached_at is null
    ) then
      update public.fc_items
         set migration_status = 'CONVERTED', updated_at = now()
       where sku = v_sku and migration_status <> 'CONVERTED';
      if v_stock.push_locked then
        update public.fc_item_stock
           set push_locked = false, version = version + 1, updated_at = now()
         where sku = v_sku;
        perform public.fc_touch_outbox(v_sku, 'CONVERTED');
      end if;
      v_conv := array_append(v_conv, v_sku);
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'batch_id', p_batch_id, 'status', 'ATTACHED',
                            'attached', v_attached, 'converted_skus', to_jsonb(v_conv));
end;
$$;

-- =====================================================================
-- 4. 출고분 즉석 발급 (JIT, 설계 5-1 · 4-1)
-- =====================================================================
create or replace function public.fc_jit_issue(
  p_shipment_id bigint,
  p_order_item_id text,
  p_qty integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

-- =====================================================================
-- 5. 주문 예약 / 해제 / 박스 생성·합포장 (서버 전용, 설계 3-9 · 5-3)
-- =====================================================================
create or replace function public.fc_reserve_order(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order record;
  v_item record;
  v_stock record;
  v_needed int;
  v_target_res int;
  v_delta int;
  v_avail int;
  v_take int;
  v_reserved_after int;
  v_lines jsonb := '[]'::jsonb;
begin
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_order.canceled or upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'not_paid_or_canceled');
  end if;

  for v_item in
    select * from public.fc_order_items
     where order_id = p_order_id and sku is not null and not coalesce(unmapped, false)
     order by order_item_id
     for update
  loop
    if v_item.item_status in ('SHIPPED', 'CANCELED') then
      continue;
    end if;
    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    v_target_res := greatest(0, v_needed - v_item.boxed_qty);
    v_delta := v_target_res - v_item.reserved_qty;

    select * into v_stock from public.fc_item_stock where sku = v_item.sku for update;
    if v_stock.sku is null then
      update public.fc_order_items
         set shortage_qty = v_target_res, unmapped = true, updated_at = now()
       where order_item_id = v_item.order_item_id;
      continue;
    end if;

    if v_delta > 0 then
      v_avail := greatest(0, v_stock.unlabeled_qty + v_stock.in_stock_qty - v_stock.reserved_qty);
      v_take := least(v_delta, v_avail);
      if v_take > 0 then
        update public.fc_item_stock
           set reserved_qty = reserved_qty + v_take,
               version = version + 1,
               updated_at = now()
         where sku = v_item.sku;
        perform public.fc_touch_outbox(v_item.sku, 'RESERVE');
      end if;
      v_reserved_after := v_item.reserved_qty + v_take;
      update public.fc_order_items
         set reserved_qty = v_reserved_after,
             shortage_qty = greatest(0, v_target_res - v_reserved_after),
             updated_at = now()
       where order_item_id = v_item.order_item_id;
      perform public.fc_refresh_item_status(v_item.order_item_id);
      v_lines := v_lines || jsonb_build_object(
        'order_item_id', v_item.order_item_id, 'sku', v_item.sku,
        'reserved', v_reserved_after, 'shortage', greatest(0, v_target_res - v_reserved_after)
      );
    elsif v_delta < 0 then
      -- 취소로 필요 수량이 줄었다 → 예약만 되돌린다.
      v_take := least(-v_delta, v_item.reserved_qty);
      if v_take > 0 then
        update public.fc_item_stock
           set reserved_qty = greatest(0, reserved_qty - v_take),
               version = version + 1,
               updated_at = now()
         where sku = v_item.sku;
        update public.fc_order_items
           set reserved_qty = reserved_qty - v_take,
               updated_at = now()
         where order_item_id = v_item.order_item_id;
        perform public.fc_refresh_item_status(v_item.order_item_id);
        perform public.fc_touch_outbox(v_item.sku, 'RESERVE_DEC');
      end if;
    else
      -- 변동 없어도 상태만 맞춘다(예: PARTIAL_SHORT → RESERVED).
      perform public.fc_refresh_item_status(v_item.order_item_id);
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'lines', v_lines);
end;
$$;

create or replace function public.fc_release_order(p_order_id text, p_reason text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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

      if v_remaining_orders = 0 and v_ship.status in ('OPEN', 'PACKED', 'DISPATCH_PENDING') then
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
$$;

create or replace function public.fc_create_or_attach_box(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order record;
  v_existing bigint;
  v_open_count int;
  v_open_id bigint;
  v_shipment_id bigint;
  v_wave date := (now() at time zone 'Asia/Seoul')::date;
  v_memo_split boolean := false;
begin
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_order.canceled or upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'not_paid_or_canceled');
  end if;

  select shipment_id into v_existing
    from public.fc_shipment_orders
   where order_id = p_order_id and removed_at is null
   limit 1;
  if v_existing is not null then
    return jsonb_build_object('ok', true, 'action', 'ALREADY', 'shipment_id', v_existing);
  end if;

  v_memo_split := coalesce(v_order.shipping_memo, '') ~ '(따로|별도|분리|개별|각각)';

  if coalesce(v_order.merge_group_key, '') <> '' and not coalesce(v_order.merge_hold, false) and not v_memo_split then
    select count(*), min(s.shipment_id) into v_open_count, v_open_id
      from public.fc_shipments s
     where s.customer_key = v_order.merge_group_key
       and s.status = 'OPEN'
       and exists (select 1 from public.fc_shipment_orders so where so.shipment_id = s.shipment_id and so.removed_at is null);

    if v_open_count = 1 then
      insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
      values (v_open_id, p_order_id, 'MERGED_ADDITION', 'server:auto-merge');
      update public.fc_shipments
         set updated_at = now(),
             note = trim(coalesce(note, '') || ' | ' || v_order.order_id || ' 합포장 추가')
       where shipment_id = v_open_id;
      return jsonb_build_object('ok', true, 'action', 'MERGED_ADDITION', 'shipment_id', v_open_id);
    elsif v_open_count > 1 then
      return jsonb_build_object('ok', true, 'action', 'HELD', 'reason', 'multiple_open_boxes',
                                'candidates', v_open_id);
    end if;
  end if;

  insert into public.fc_shipments (
    store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
    recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date, created_by
  ) values (
    'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', p_order_id, v_order.merge_group_key,
    coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
    coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
    coalesce(nullif(v_order.receiver_name, ''), '박스'), v_wave, 'server:poller'
  )
  returning shipment_id into v_shipment_id;

  insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
  values (v_shipment_id, p_order_id, 'PRIMARY', 'server:poller');

  return jsonb_build_object('ok', true, 'action', 'CREATED', 'shipment_id', v_shipment_id);
end;
$$;

-- =====================================================================
-- 6. 송장 입력 · 박스 분리 (설계 3-9 · 5-3)
-- =====================================================================
create or replace function public.fc_issue_tracking(p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  it jsonb;
  v_ship_id bigint;
  v_tracking text;
  v_errors jsonb := '[]'::jsonb;
  v_seen text[] := '{}'::text[];
  v_updates jsonb := '[]'::jsonb;
  v_ship record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '입력할 송장이 없습니다');
  end if;

  -- 1차 전체 검증(하나라도 틀리면 아무것도 반영하지 않는다)
  for it in select * from jsonb_array_elements(p_items) loop
    begin
      v_ship_id := (it->>'shipment_id')::bigint;
    exception when others then
      v_ship_id := null;
    end;
    v_tracking := regexp_replace(coalesce(it->>'tracking_no', ''), '[^0-9]', '', 'g');
    if v_ship_id is null then
      v_errors := v_errors || jsonb_build_object('shipment_id', it->>'shipment_id', 'error', 'bad_request', 'message', '박스 번호가 없습니다');
      continue;
    end if;
    if v_tracking !~ '^[0-9]{8,14}$' then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'bad_tracking',
        'message', '송장번호는 숫자 8~14자리여야 합니다: ' || coalesce(it->>'tracking_no', ''));
      continue;
    end if;
    if v_tracking = any(v_seen) then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'duplicate_tracking',
        'message', '같은 송장번호가 목록에 두 번 있습니다: ' || v_tracking);
      continue;
    end if;
    v_seen := array_append(v_seen, v_tracking);
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id;
    if v_ship.shipment_id is null then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
    elsif v_ship.status <> 'OPEN' then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'bad_status',
        'message', 'OPEN 상태의 박스에만 송장을 넣을 수 있습니다(' || v_ship.shipment_id || ')');
    elsif v_ship.tracking_no is not null and v_ship.tracking_no <> v_tracking then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'tracking_exists',
        'message', '이미 다른 송장이 있습니다: ' || v_ship.tracking_no);
    elsif exists (select 1 from public.fc_shipments s2 where s2.tracking_no = v_tracking and s2.shipment_id <> v_ship_id) then
      v_errors := v_errors || jsonb_build_object('shipment_id', v_ship_id, 'error', 'tracking_exists',
        'message', '다른 박스에 이미 쓰인 송장번호입니다: ' || v_tracking);
    end if;
  end loop;

  if jsonb_array_length(v_errors) > 0 then
    return jsonb_build_object('ok', false, 'error', 'validation_failed', 'message', '송장번호를 반영하지 않았습니다',
                              'errors', v_errors);
  end if;

  for it in select * from jsonb_array_elements(p_items) loop
    v_ship_id := (it->>'shipment_id')::bigint;
    v_tracking := regexp_replace(coalesce(it->>'tracking_no', ''), '[^0-9]', '', 'g');
    update public.fc_shipments
       set tracking_no = v_tracking,
           tracking_issued_at = coalesce(tracking_issued_at, now()),
           updated_at = now()
     where shipment_id = v_ship_id;
    v_updates := v_updates || jsonb_build_object('shipment_id', v_ship_id, 'tracking_no', v_tracking);
  end loop;

  return jsonb_build_object('ok', true, 'updated', v_updates, 'count', jsonb_array_length(v_updates));
end;
$$;

create or replace function public.fc_split_box(p_shipment_id bigint, p_order_ids text[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_active_orders text[];
  v_split text[];
  v_new_id bigint;
  v_first record;
  v_oid text;
  v_remaining int;
  v_wave date := (now() at time zone 'Asia/Seoul')::date;
  v_moved_serials int := 0;
  v_rc int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'box_not_open', 'message', 'OPEN 상태의 박스만 분리할 수 있습니다');
  end if;

  select array_agg(order_id) into v_active_orders
    from public.fc_shipment_orders
   where shipment_id = p_shipment_id and removed_at is null;
  select array_agg(distinct x) into v_split
    from unnest(coalesce(p_order_ids, '{}'::text[])) x
   where x = any(coalesce(v_active_orders, '{}'::text[]));

  if v_split is null or array_length(v_split, 1) is null then
    return jsonb_build_object('ok', false, 'error', 'not_in_box', 'message', '이 박스에 연결된 주문이 아닙니다');
  end if;
  if array_length(v_split, 1) >= array_length(v_active_orders, 1) then
    return jsonb_build_object('ok', false, 'error', 'cannot_split_all', 'message', '박스의 모든 주문은 나눌 수 없습니다. 하나 이상 남아야 합니다');
  end if;

  select o.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo,
         o.merge_group_key as customer_key
    into v_first
    from public.fc_orders o where o.order_id = v_split[1];

  insert into public.fc_shipments (
    store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
    recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
    created_by, split_from, note
  ) values (
    'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_first.order_id, coalesce(v_first.customer_key, v_ship.customer_key),
    coalesce(v_first.receiver_name, ''), coalesce(v_first.receiver_phone, ''),
    coalesce(v_first.receiver_address, ''), coalesce(v_first.shipping_memo, ''),
    coalesce(nullif(v_first.receiver_name, ''), '박스'), v_wave, v_actor, p_shipment_id, '새 박스로 분리'
  ) returning shipment_id into v_new_id;

  foreach v_oid in array v_split loop
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = 'SPLIT_BOX:' || v_new_id
     where shipment_id = p_shipment_id and order_id = v_oid and removed_at is null;
    insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
    values (v_new_id, v_oid, 'SPLIT_BOX', v_actor);

    -- 이미 스캔된 시리얼은 새 박스로 옮긴다(상태는 RESERVED 유지).
    update public.fc_shipment_serials ss
       set shipment_id = v_new_id
     where ss.shipment_id = p_shipment_id
       and ss.released_at is null
       and ss.order_item_id in (select oi.order_item_id from public.fc_order_items oi where oi.order_id = v_oid);
    get diagnostics v_rc = row_count;
    v_moved_serials := v_moved_serials + v_rc;

    update public.fc_serials s
       set reserved_shipment_id = v_new_id, version = version + 1, updated_at = now()
     where s.reserved_shipment_id = p_shipment_id
       and s.status = 'RESERVED'
       and s.reserved_order_item_id in (select oi.order_item_id from public.fc_order_items oi where oi.order_id = v_oid);

    update public.fc_shipment_serials ss
       set unpick_requested = false
     where ss.shipment_id = v_new_id;
  end loop;

  update public.fc_shipments set split_to = v_new_id, updated_at = now() where shipment_id = p_shipment_id;
  perform public.fc_promote_box_primary(p_shipment_id);
  select count(*) into v_remaining from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null;
  if v_remaining = 0 then
    update public.fc_shipments set status = 'VOIDED', voided_at = now(), updated_at = now() where shipment_id = p_shipment_id;
  end if;

  return jsonb_build_object('ok', true, 'new_shipment_id', v_new_id, 'moved_orders', to_jsonb(v_split),
                            'moved_serials', v_moved_serials);
end;
$$;

-- =====================================================================
-- 7. 박스 스캔 바인딩 / 해제 / 출고 완료 / 되돌리기 / 실물 회수 / 무효
-- =====================================================================
create or replace function public.fc_scan_serial_to_box(p_shipment_id bigint, p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
$$;

create or replace function public.fc_unscan_serial(p_shipment_id bigint, p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_ship record;
  v_bind record;
  v_serial record;
  v_item record;
  v_needed int;
  v_alive boolean;
  v_box record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'box_not_open', 'message', '출고 완료 전(OPEN) 박스에서만 스캔을 취소할 수 있습니다');
  end if;

  select * into v_bind from public.fc_shipment_serials
   where shipment_id = p_shipment_id and serial_no = v_serial_no and released_at is null
   for update;
  if v_bind.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '이 박스에 스캔된 고유번호가 아닙니다: ' || v_serial_no);
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  select * into v_item from public.fc_order_items where order_item_id = v_bind.order_item_id for update;

  update public.fc_shipment_serials
     set released_at = now(), release_reason = 'UNSCAN', unpick_requested = false
   where id = v_bind.id;

  update public.fc_serials
     set status = 'IN_STOCK', reserved_shipment_id = null, reserved_order_item_id = null,
         reserved_at = null, version = version + 1, updated_at = now()
   where serial_no = v_serial_no;

  insert into public.fc_serial_events (
    serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
    actor, note
  ) values (
    v_serial_no, 'UNSCAN', 'RESERVED', 'IN_STOCK', v_item.order_id, v_bind.order_item_id,
    p_shipment_id, v_ship.tracking_no, v_actor, '스캔 취소'
  );

  v_alive := false;
  if v_item.order_item_id is not null then
    v_needed := greatest(0, v_item.ordered_qty - v_item.canceled_qty - v_item.shipped_qty);
    v_alive := v_needed > greatest(0, v_item.boxed_qty - 1) and v_item.item_status <> 'CANCELED' and v_item.item_status <> 'SHIPPED';
    update public.fc_order_items
       set boxed_qty = greatest(0, boxed_qty - 1),
           reserved_qty = reserved_qty + case when v_alive then 1 else 0 end,
           updated_at = now()
     where order_item_id = v_bind.order_item_id;
    perform public.fc_refresh_item_status(v_bind.order_item_id);
  end if;

  update public.fc_item_stock
     set boxed_qty = greatest(0, boxed_qty - 1),
         in_stock_qty = in_stock_qty + 1,
         reserved_qty = reserved_qty + case when v_alive then 1 else 0 end,
         version = version + 1,
         updated_at = now()
   where sku = v_serial.sku;
  perform public.fc_touch_outbox(v_serial.sku, 'UNSCAN');

  select oi.boxed_qty, greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) as needed
    into v_box from public.fc_order_items oi where oi.order_item_id = v_bind.order_item_id;

  return jsonb_build_object('ok', true, 'serial_no', v_serial_no, 'sku', v_serial.sku,
                            'boxed_qty', coalesce(v_box.boxed_qty, 0), 'needed', coalesce(v_box.needed, 0));
end;
$$;

create or replace function public.fc_pack_shipment(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ship record;
  v_missing int;
  v_orders int;
  v_serials int;
  v_bad record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', 'OPEN 상태의 박스만 출고 완료할 수 있습니다(현재 ' || v_ship.status || ')');
  end if;
  if v_ship.tracking_no is null or v_ship.tracking_no = '' then
    return jsonb_build_object('ok', false, 'error', 'no_tracking', 'message', '송장번호를 먼저 입력하세요');
  end if;

  select count(*) into v_orders from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null;
  if v_orders = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '박스에 연결된 주문이 없습니다');
  end if;

  select oi.order_item_id, oi.product_name, oi.option_name,
         greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) as needed, oi.boxed_qty
    into v_bad
    from public.fc_shipment_orders so
    join public.fc_order_items oi on oi.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.item_status not in ('CANCELED', 'SHIPPED')
     and oi.boxed_qty < greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty)
   limit 1;
  if v_bad.order_item_id is not null then
    select coalesce(sum(greatest(0, (oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) - oi.boxed_qty)), 0)
      into v_missing
      from public.fc_shipment_orders so
      join public.fc_order_items oi on oi.order_id = so.order_id
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and oi.item_status not in ('CANCELED', 'SHIPPED');
    return jsonb_build_object('ok', false, 'error', 'not_complete', 'missing', v_missing,
      'message', '아직 스캔하지 않은 수량이 ' || v_missing || '개 남았습니다');
  end if;

  if exists (
    select 1 from public.fc_shipment_serials
     where shipment_id = p_shipment_id and released_at is null and unpick_requested
  ) then
    return jsonb_build_object('ok', false, 'error', 'unpick_pending',
      'message', '취소된 주문 품목의 시리얼을 먼저 박스에서 빼고 [실물 회수 확인]을 눌러 주세요');
  end if;

  update public.fc_shipments
     set status = 'PACKED', packed_at = now(), dispatch_status = 'PENDING', updated_at = now()
   where shipment_id = p_shipment_id;

  update public.fc_order_items oi
     set item_status = 'PACKED', updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.order_id = so.order_id
     and oi.item_status in ('BOXED', 'RESERVED', 'PARTIAL_SHORT', 'BACKORDER', 'PENDING');

  select count(*) into v_serials from public.fc_shipment_serials
   where shipment_id = p_shipment_id and released_at is null;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'PACKED',
                            'order_count', v_orders, 'serial_count', v_serials);
end;
$$;

create or replace function public.fc_unpack_shipment(p_shipment_id bigint, p_reason text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status not in ('PACKED', 'DISPATCH_PENDING') or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'bad_status',
      'message', '카페24 발송처리 전의 PACKED 박스만 되돌릴 수 있습니다(현재 ' || v_ship.status || '/' || v_ship.dispatch_status || ')');
  end if;

  update public.fc_shipments
     set status = 'OPEN', dispatch_status = 'NONE', packed_at = null,
         note = trim(coalesce(note, '') || ' | 박스 열기: ' || coalesce(p_reason, '') || ' — ' || v_actor),
         updated_at = now()
   where shipment_id = p_shipment_id;

  update public.fc_order_items oi
     set item_status = case
           when greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) > 0
                and oi.boxed_qty >= greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty)
             then 'BOXED'
           when oi.reserved_qty > 0 then 'RESERVED'
           else oi.item_status
         end,
         updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.order_id = so.order_id
     and oi.item_status = 'PACKED';

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'OPEN');
end;
$$;

create or replace function public.fc_unpick_confirm(p_shipment_id bigint, p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_ship record;
  v_bind record;
  v_serial record;
  v_item record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status not in ('OPEN', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '출고 전 박스에서만 실물 회수 확인을 할 수 있습니다');
  end if;

  select * into v_bind from public.fc_shipment_serials
   where shipment_id = p_shipment_id and serial_no = v_serial_no and released_at is null
   for update;
  if v_bind.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '이 박스에 담긴 고유번호가 아닙니다: ' || v_serial_no);
  end if;
  if not v_bind.unpick_requested then
    return jsonb_build_object('ok', false, 'error', 'not_requested', 'message', '취소로 회수 요청된 시리얼이 아닙니다. 일반 스캔 취소를 이용하세요');
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  select * into v_item from public.fc_order_items where order_item_id = v_bind.order_item_id for update;

  update public.fc_shipment_serials
     set released_at = now(), release_reason = 'UNPICK', unpick_requested = false
   where id = v_bind.id;

  update public.fc_serials
     set status = 'IN_STOCK', reserved_shipment_id = null, reserved_order_item_id = null,
         reserved_at = null, version = version + 1, updated_at = now()
   where serial_no = v_serial_no;

  insert into public.fc_serial_events (
    serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
    actor, note
  ) values (
    v_serial_no, 'UNPICK_CONFIRMED', 'RESERVED', 'IN_STOCK', v_item.order_id, v_bind.order_item_id,
    p_shipment_id, v_ship.tracking_no, v_actor, '박스에서 꺼내 실물 회수 확인'
  );

  if v_item.order_item_id is not null then
    update public.fc_order_items
       set boxed_qty = greatest(0, boxed_qty - 1), updated_at = now()
     where order_item_id = v_bind.order_item_id;
    perform public.fc_refresh_item_status(v_bind.order_item_id);
  end if;

  update public.fc_item_stock
     set boxed_qty = greatest(0, boxed_qty - 1),
         in_stock_qty = in_stock_qty + 1,
         version = version + 1,
         updated_at = now()
   where sku = v_serial.sku;
  perform public.fc_touch_outbox(v_serial.sku, 'UNPICK_CONFIRMED');

  return jsonb_build_object('ok', true, 'serial_no', v_serial_no, 'sku', v_serial.sku);
end;
$$;

create or replace function public.fc_void_shipment(p_shipment_id bigint, p_reason text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_orders int;
  v_serials int;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED') then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '이미 발송처리된 박스는 무효화할 수 없습니다');
  end if;
  select count(*) into v_orders from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null;
  if v_orders > 0 then
    return jsonb_build_object('ok', false, 'error', 'has_orders', 'message', '박스에 활성 주문이 남아 있습니다(' || v_orders || '건)');
  end if;
  select count(*) into v_serials from public.fc_shipment_serials where shipment_id = p_shipment_id and released_at is null;
  if v_serials > 0 then
    return jsonb_build_object('ok', false, 'error', 'has_serials', 'message', '박스에 스캔된 시리얼이 남아 있습니다. 먼저 실물 회수 확인을 하세요');
  end if;

  update public.fc_shipments
     set status = 'VOIDED', voided_at = now(),
         note = trim(coalesce(note, '') || ' | 무효: ' || coalesce(p_reason, '') || ' — ' || v_actor),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'VOIDED');
end;
$$;

-- =====================================================================
-- 8. 반품 (설계 3-9 · 5-7)
-- =====================================================================
create or replace function public.fc_return_scan(p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_serial record;
  v_item record;
  v_events jsonb;
  v_queue record;
  v_candidates int;
  v_candidate_id bigint;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  if not public.fc_serial_valid(v_serial_no) then
    return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드를 잘못 읽었습니다: ' || v_serial_no);
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  if v_serial.serial_no is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_serial_no);
  end if;
  select i.sku, i.product_name, i.option_name, i.display_name, i.model, i.part_group
    into v_item from public.fc_items i where i.sku = v_serial.sku;

  select coalesce(jsonb_agg(jsonb_build_object(
           'event_type', e.event_type, 'from_status', e.from_status, 'to_status', e.to_status,
           'order_id', e.order_id, 'order_item_id', e.order_item_id, 'shipment_id', e.shipment_id,
           'tracking_no', e.tracking_no, 'customer_name', e.customer_name, 'actor', e.actor,
           'note', e.note, 'created_at', e.created_at
         ) order by e.created_at desc, e.id desc), '[]'::jsonb)
    into v_events
    from public.fc_serial_events e where e.serial_no = v_serial_no;

  -- 같은 SKU(또는 최근 출고 주문) 의 OPEN 반품 큐가 정확히 1건이고 아직 시리얼이 없으면 자동 연결
  if v_serial.status in ('SHIPPED', 'RETURNED') then
    select count(*), min(id) into v_candidates, v_candidate_id
      from public.fc_return_queue q
     where q.status = 'OPEN' and q.serial_no is null
       and (q.sku = v_serial.sku or (v_serial.last_order_id is not null and q.order_id = v_serial.last_order_id));
    if v_candidates = 1 then
      update public.fc_return_queue
         set serial_no = v_serial_no, scanned_at = coalesce(scanned_at, now()), updated_at = now()
       where id = v_candidate_id;
    end if;
  end if;

  select * into v_queue
    from public.fc_return_queue q
   where q.serial_no = v_serial_no and q.status in ('OPEN', 'RETURN_RECEIVED')
   order by q.id desc limit 1;

  return jsonb_build_object(
    'ok', true,
    'serial', jsonb_build_object(
      'serial_no', v_serial.serial_no, 'sku', v_serial.sku, 'status', v_serial.status,
      'origin', v_serial.origin, 'received_at', v_serial.received_at,
      'label_printed_at', v_serial.label_printed_at, 'label_attached_at', v_serial.label_attached_at,
      'shipped_at', v_serial.shipped_at, 'last_order_id', v_serial.last_order_id,
      'last_shipment_id', v_serial.last_shipment_id, 'last_tracking_no', v_serial.last_tracking_no,
      'ship_count', v_serial.ship_count, 'returned_at', v_serial.returned_at,
      'product_name', v_item.product_name, 'option_name', v_item.option_name,
      'display_name', coalesce(nullif(v_item.display_name, ''), v_item.product_name, v_serial.sku),
      'model', v_item.model, 'part_group', v_item.part_group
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
$$;

create or replace function public.fc_return_arrive(p_queue_id bigint, p_serial_no text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_queue record;
  v_serial record;
  v_serial_no text;
  v_from text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;

  -- 수동 반품(카페24 클레임 없음): p_queue_id 가 없으면 고유번호로 MANUAL_SCAN 큐를 만든다.
  if p_queue_id is null then
    v_serial_no := public.fc_norm_serial(p_serial_no);
    if v_serial_no = '' or not public.fc_serial_valid(v_serial_no) then
      return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드를 잘못 읽었습니다: ' || coalesce(p_serial_no, ''));
    end if;
    select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
    if v_serial.serial_no is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_serial_no);
    end if;
    if v_serial.status not in ('SHIPPED', 'RETURNED') then
      return jsonb_build_object('ok', false, 'error', 'bad_status',
        'message', '출고된(SHIPPED) 고유번호만 반품 접수할 수 있습니다(현재 ' || v_serial.status || ')');
    end if;
    insert into public.fc_return_queue (
      store_id, source, order_id, sku, product_name, qty, serial_no, status, detected_at, scanned_at
    ) values (
      'FIXCON_CAFE24', 'MANUAL_SCAN', v_serial.last_order_id, v_serial.sku,
      coalesce((select nullif(display_name, '') from public.fc_items where sku = v_serial.sku),
               (select product_name from public.fc_items where sku = v_serial.sku), ''),
      1, v_serial_no, 'OPEN', now(), now()
    ) returning id into p_queue_id;
  end if;

  select * into v_queue from public.fc_return_queue where id = p_queue_id for update;
  if v_queue.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '반품 대기 항목을 찾을 수 없습니다');
  end if;
  v_serial_no := public.fc_norm_serial(coalesce(p_serial_no, v_queue.serial_no));
  if v_serial_no = '' then
    return jsonb_build_object('ok', false, 'error', 'no_serial', 'message', '고유번호를 먼저 스캔하세요');
  end if;
  if not public.fc_serial_valid(v_serial_no) then
    return jsonb_build_object('ok', false, 'error', 'bad_serial', 'message', '바코드를 잘못 읽었습니다: ' || v_serial_no);
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;
  if v_serial.serial_no is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '등록되지 않은 고유번호입니다: ' || v_serial_no);
  end if;

  if v_queue.status = 'RETURN_RECEIVED' and v_queue.serial_no = v_serial_no then
    return jsonb_build_object('ok', true, 'already', true, 'queue_id', p_queue_id, 'serial_no', v_serial_no);
  end if;
  if v_queue.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '이미 처리된 반품 항목입니다(상태 ' || v_queue.status || ')');
  end if;

  if v_serial.status = 'SHIPPED' then
    v_from := 'SHIPPED';
    update public.fc_serials
       set status = 'RETURNED', returned_at = now(), last_return_id = p_queue_id,
           version = version + 1, updated_at = now()
     where serial_no = v_serial_no;
    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id, tracking_no,
      customer_name, actor, note
    ) values (
      v_serial_no, 'RETURN_ARRIVED', 'SHIPPED', 'RETURNED', coalesce(v_queue.order_id, v_serial.last_order_id),
      v_queue.order_item_id, v_serial.last_shipment_id, v_serial.last_tracking_no,
      (select o.receiver_name from public.fc_orders o where o.order_id = coalesce(v_queue.order_id, v_serial.last_order_id)),
      v_actor, '반품 입고 접수'
    );
  elsif v_serial.status = 'RETURNED' then
    v_from := 'RETURNED';
  else
    return jsonb_build_object('ok', false, 'error', 'bad_status',
      'message', '출고된(SHIPPED) 고유번호만 반품 접수할 수 있습니다(현재 ' || v_serial.status || ')');
  end if;

  update public.fc_return_queue
     set status = 'RETURN_RECEIVED', serial_no = v_serial_no,
         scanned_at = coalesce(scanned_at, now()), updated_at = now()
   where id = p_queue_id;

  return jsonb_build_object('ok', true, 'queue_id', p_queue_id, 'serial_no', v_serial_no,
                            'serial_status', 'RETURNED', 'from', v_from);
end;
$$;

create or replace function public.fc_return_inspect(
  p_queue_id bigint,
  p_action text,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_action text := upper(coalesce(p_action, ''));
  v_queue record;
  v_serial record;
  v_receipt_id bigint;
begin
  if v_action not in ('GOOD', 'DISCARD') then
    return jsonb_build_object('ok', false, 'error', 'bad_action', 'message', '검수 결과는 GOOD 또는 DISCARD 여야 합니다');
  end if;
  if v_action = 'GOOD' and not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '양품 복귀 권한이 없습니다');
  end if;
  if v_action = 'DISCARD' and not public.wms_has_permission('can_adjust_stock') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '폐기 처리(재고 수정) 권한이 없습니다');
  end if;

  select * into v_queue from public.fc_return_queue where id = p_queue_id for update;
  if v_queue.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '반품 항목을 찾을 수 없습니다');
  end if;
  if v_queue.status <> 'RETURN_RECEIVED' or v_queue.serial_no is null then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '반품 입고(RETURN_RECEIVED) 상태에서만 검수할 수 있습니다');
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_queue.serial_no for update;
  if v_serial.serial_no is null or v_serial.status <> 'RETURNED' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '고유번호가 반품 검수 대기(RETURNED) 상태가 아닙니다');
  end if;

  if v_action = 'GOOD' then
    insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
    values ('RETURN_RESTOCK', v_serial.sku, 1, coalesce(p_note, '반품 양품 복귀'), v_actor, v_queue.order_id)
    returning id into v_receipt_id;
    update public.fc_serials
       set status = 'IN_STOCK', version = version + 1, updated_at = now()
     where serial_no = v_serial.serial_no;
    insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, order_id,
                                          order_item_id, shipment_id, tracking_no, actor, note)
    values (v_serial.serial_no, 'RETURN_INSPECT_GOOD', 'RETURNED', 'IN_STOCK', v_queue.order_id,
            v_queue.order_item_id, v_serial.last_shipment_id, v_serial.last_tracking_no, v_actor,
            coalesce(p_note, '반품 검수 양품 복귀'));
    update public.fc_item_stock
       set in_stock_qty = in_stock_qty + 1, version = version + 1, updated_at = now()
     where sku = v_serial.sku;
    perform public.fc_touch_outbox(v_serial.sku, 'RETURN_GOOD');
    update public.fc_return_queue
       set status = 'INSPECTED_GOOD', resolved_by = v_actor, resolved_at = now(),
           note = coalesce(p_note, note), updated_at = now()
     where id = p_queue_id;
    return jsonb_build_object('ok', true, 'action', 'GOOD', 'queue_id', p_queue_id,
                              'serial_no', v_serial.serial_no, 'status', 'IN_STOCK');
  end if;

  update public.fc_serials
     set status = 'DISCARDED', version = version + 1, updated_at = now()
   where serial_no = v_serial.serial_no;
  insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, order_id,
                                        order_item_id, shipment_id, tracking_no, actor, note)
  values (v_serial.serial_no, 'RETURN_INSPECT_DISCARD', 'RETURNED', 'DISCARDED', v_queue.order_id,
          v_queue.order_item_id, v_serial.last_shipment_id, v_serial.last_tracking_no, v_actor,
          coalesce(p_note, '반품 검수 폐기'));
  update public.fc_item_stock
     set discarded_qty = discarded_qty + 1, version = version + 1, updated_at = now()
   where sku = v_serial.sku;
  update public.fc_return_queue
     set status = 'INSPECTED_DISCARD', resolved_by = v_actor, resolved_at = now(),
         note = coalesce(p_note, note), updated_at = now()
   where id = p_queue_id;

  return jsonb_build_object('ok', true, 'action', 'DISCARD', 'queue_id', p_queue_id,
                            'serial_no', v_serial.serial_no, 'status', 'DISCARDED');
end;
$$;

-- =====================================================================
-- 9. 초기 실사 · 재고 실사 조정 (설계 3-9 · 5-1)
-- =====================================================================
create or replace function public.fc_initial_audit_submit(
  p_sku text,
  p_counted_qty integer,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_counted int := coalesce(p_counted_qty, -1);
  v_stock record;
  v_expected int;
  v_diff int;
  v_audit_id bigint;
  v_status text;
begin
  if not public.wms_has_permission('can_adjust_stock') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '재고 수정(실사) 권한이 없습니다');
  end if;
  if v_counted < 0 or v_counted > 100000 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '실사 수량은 0 이상이어야 합니다');
  end if;
  select * into v_stock from public.fc_item_stock where sku = p_sku for update;
  if v_stock.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
  end if;

  v_expected := v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty;
  v_diff := v_counted - v_expected;

  if v_diff = 0 then
    v_status := 'APPROVED';
    insert into public.fc_init_audits (sku, expected_qty, counted_qty, diff, status, requested_by,
                                       approved_by, approved_at, note)
    values (p_sku, v_expected, v_counted, 0, 'APPROVED', v_actor, 'auto', now(), coalesce(p_note, ''))
    returning id into v_audit_id;
    update public.fc_items
       set migration_status = case when migration_status = 'UNLABELED' then 'AUDITED' else migration_status end,
           updated_at = now()
     where sku = p_sku;
    update public.fc_item_stock
       set push_locked = false, version = version + 1, updated_at = now()
     where sku = p_sku;
    perform public.fc_touch_outbox(p_sku, 'INITIAL_AUDIT_OK');
  else
    v_status := 'PENDING';
    insert into public.fc_init_audits (sku, expected_qty, counted_qty, diff, status, requested_by, note)
    values (p_sku, v_expected, v_counted, v_diff, 'PENDING', v_actor, coalesce(p_note, ''))
    returning id into v_audit_id;
  end if;

  return jsonb_build_object('ok', true, 'audit_id', v_audit_id, 'sku', p_sku,
                            'expected_qty', v_expected, 'counted_qty', v_counted,
                            'diff', v_diff, 'status', v_status);
end;
$$;

create or replace function public.fc_initial_audit_approve(
  p_audit_id bigint,
  p_approve boolean,
  p_phrase text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_audit record;
  v_stock record;
begin
  if not public.wms_has_permission('is_admin') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '관리자만 초기 실사 차액을 승인할 수 있습니다');
  end if;
  select * into v_audit from public.fc_init_audits where id = p_audit_id for update;
  if v_audit.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '실사 기록을 찾을 수 없습니다');
  end if;
  if v_audit.status <> 'PENDING' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '이미 처리된 실사 기록입니다(상태 ' || v_audit.status || ')');
  end if;

  if not coalesce(p_approve, false) then
    update public.fc_init_audits
       set status = 'REJECTED', approved_by = v_actor, approved_at = now()
     where id = p_audit_id;
    return jsonb_build_object('ok', true, 'audit_id', p_audit_id, 'status', 'REJECTED');
  end if;

  if coalesce(p_phrase, '') <> '초기실사 승인' then
    return jsonb_build_object('ok', false, 'error', 'bad_phrase', 'message', '확인 문구가 맞지 않습니다. "초기실사 승인"을 그대로 입력하세요');
  end if;

  select * into v_stock from public.fc_item_stock where sku = v_audit.sku for update;
  if v_stock.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목 재고 행이 없습니다');
  end if;
  if v_audit.diff < 0 and v_stock.unlabeled_qty + v_audit.diff < 0 then
    return jsonb_build_object('ok', false, 'error', 'insufficient_unlabeled',
      'message', '미부착 수량이 부족해 차액을 반영할 수 없습니다(미부착 ' || v_stock.unlabeled_qty || ', 차액 ' || v_audit.diff || ')');
  end if;

  update public.fc_item_stock
     set unlabeled_qty = unlabeled_qty + v_audit.diff,
         push_locked = false,
         version = version + 1,
         updated_at = now()
   where sku = v_audit.sku;

  insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
  values ('ADJUST', v_audit.sku, v_audit.diff, '초기 실사 차액 승인', v_actor, 'audit:' || p_audit_id);

  update public.fc_items
     set migration_status = case when migration_status = 'UNLABELED' then 'AUDITED' else migration_status end,
         updated_at = now()
   where sku = v_audit.sku;

  update public.fc_init_audits
     set status = 'APPROVED', approved_by = v_actor, approved_at = now()
   where id = p_audit_id;

  perform public.fc_touch_outbox(v_audit.sku, 'INITIAL_AUDIT_APPROVED');

  return jsonb_build_object('ok', true, 'audit_id', p_audit_id, 'status', 'APPROVED',
                            'sku', v_audit.sku, 'diff', v_audit.diff);
end;
$$;

create or replace function public.fc_stock_adjust(
  p_sku text,
  p_new_counted integer,
  p_reason text,
  p_expected_version bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_reason text := trim(coalesce(p_reason, ''));
  v_new int := coalesce(p_new_counted, -1);
  v_stock record;
  v_physical int;
  v_diff int;
  v_remain int;
  v_unlabeled_delta int := 0;
  v_discard_add int := 0;
  v_restore int := 0;
  v_ser record;
  v_receipt_id bigint;
begin
  if not public.wms_has_permission('can_adjust_stock') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '재고 수정(실사) 권한이 없습니다');
  end if;
  if length(v_reason) < 2 then
    return jsonb_build_object('ok', false, 'error', 'reason_required', 'message', '실사 조정 사유를 입력하세요');
  end if;
  if v_new < 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '실사 수량은 0 이상이어야 합니다');
  end if;

  select * into v_stock from public.fc_item_stock where sku = p_sku for update;
  if v_stock.sku is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다');
  end if;
  if p_expected_version is not null and v_stock.version <> p_expected_version then
    return jsonb_build_object('ok', false, 'error', 'version_conflict',
      'message', '재고가 그사이 바뀌었습니다. 새로고침 후 다시 시도하세요', 'version', v_stock.version);
  end if;

  v_physical := v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty;
  v_diff := v_new - v_physical;
  if v_diff = 0 then
    return jsonb_build_object('ok', true, 'changed', false, 'sku', p_sku, 'physical_qty', v_physical);
  end if;

  if v_diff < 0 then
    v_remain := -v_diff;
    -- 1) 미부착 버킷에서 먼저 차감
    v_unlabeled_delta := -least(v_stock.unlabeled_qty, v_remain);
    v_remain := v_remain + v_unlabeled_delta;
    -- 2) 남으면 오래된 IN_STOCK 시리얼부터 DISCARDED
    if v_remain > 0 then
      if v_remain > v_stock.in_stock_qty then
        return jsonb_build_object('ok', false, 'error', 'cannot_remove_boxed',
          'message', '박스에 담긴(RESERVED) 수량은 실사 조정으로 뺄 수 없습니다. 박스에서 먼저 빼세요');
      end if;
      for v_ser in
        select serial_no from public.fc_serials
         where sku = p_sku and status = 'IN_STOCK'
         order by received_at asc, serial_no asc
         limit v_remain
         for update
      loop
        update public.fc_serials
           set status = 'DISCARDED', version = version + 1, updated_at = now()
         where serial_no = v_ser.serial_no;
        insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note)
        values (v_ser.serial_no, 'DISCARDED', 'IN_STOCK', 'DISCARDED', v_actor, '실사 조정: ' || v_reason);
        v_discard_add := v_discard_add + 1;
      end loop;
    end if;
  else
    v_remain := v_diff;
    -- 1) 폐기(DISCARDED) 시리얼 복구
    for v_ser in
      select serial_no from public.fc_serials
       where sku = p_sku and status = 'DISCARDED'
       order by updated_at desc, serial_no desc
       limit v_remain
       for update
    loop
      update public.fc_serials
         set status = 'IN_STOCK', version = version + 1, updated_at = now()
       where serial_no = v_ser.serial_no;
      insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note)
      values (v_ser.serial_no, 'ADJUST_IN', 'DISCARDED', 'IN_STOCK', v_actor, '실사 조정 복구: ' || v_reason);
      v_restore := v_restore + 1;
      v_remain := v_remain - 1;
      exit when v_remain = 0;
    end loop;
    -- 2) 남는 초과분은 미부착 버킷으로
    v_unlabeled_delta := v_remain;
  end if;

  update public.fc_item_stock
     set unlabeled_qty = unlabeled_qty + v_unlabeled_delta,
         in_stock_qty = in_stock_qty - v_discard_add + v_restore,
         discarded_qty = discarded_qty + v_discard_add - v_restore,
         version = version + 1,
         updated_at = now()
   where sku = p_sku;

  insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
  values ('ADJUST', p_sku, v_diff, v_reason, v_actor, 'STOCK_ADJUST')
  returning id into v_receipt_id;

  perform public.fc_touch_outbox(p_sku, 'STOCK_ADJUST');

  return jsonb_build_object(
    'ok', true, 'changed', true, 'sku', p_sku, 'receipt_id', v_receipt_id,
    'physical_before', v_physical, 'physical_after', v_new,
    'discarded_added', v_discard_add, 'restored', v_restore, 'unlabeled_delta', v_unlabeled_delta
  );
end;
$$;

-- =====================================================================
-- 10. 일괄 발송처리 잡 (서버 전용, 설계 3-9 · 5-5 · 7-3)
-- =====================================================================
create or replace function public.fc_dispatch_job_create(
  p_shipment_ids bigint[] default null,
  p_scope text default 'packed',
  p_requested_by text default '',
  p_trigger_type text default 'MANUAL'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_job_id bigint;
  v_ship_count int := 0;
  v_order_count int := 0;
  v_item_ids bigint[] := '{}'::bigint[];
  v_ship record;
  v_ord record;
  v_codes text[];
  v_item_id bigint;
begin
  select count(distinct s.shipment_id), count(*)
    into v_ship_count, v_order_count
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
$$;

create or replace function public.fc_dispatch_job_begin(p_job_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_job record;
begin
  select * into v_job from public.fc_dispatch_jobs where job_id = p_job_id for update;
  if v_job.job_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_job.status not in ('QUEUED', 'RUNNING') then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', '이미 끝난 잡입니다(' || v_job.status || ')');
  end if;
  update public.fc_dispatch_jobs
     set status = 'RUNNING', started_at = coalesce(started_at, now())
   where job_id = p_job_id;
  update public.fc_shipments s
     set dispatch_status = 'PENDING', updated_at = now()
    from (select distinct shipment_id from public.fc_dispatch_job_items where job_id = p_job_id) j
   where s.shipment_id = j.shipment_id and s.status in ('PACKED', 'DISPATCH_PENDING');
  return jsonb_build_object('ok', true, 'job_id', p_job_id, 'status', 'RUNNING');
end;
$$;

drop function if exists public.fc_confirm_dispatch_result(bigint, boolean, text, integer, text, jsonb, boolean);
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
  v_code text;
  v_serial record;
  v_ship record;
  v_shipped_items int;
  v_unshipped_orders int;
  v_item_status text;
  v_retry_at timestamptz;
begin
  select * into v_item from public.fc_dispatch_job_items where id = p_job_item_id for update;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_item.status in ('SENT', 'ALREADY_SENT') then
    return jsonb_build_object('ok', true, 'already', true, 'status', v_item.status);
  end if;

  -- DRY_RUN: 카페24에 쓰기를 보내지 않는다. 주문·시리얼·박스 상태는 그대로 두고 기록만 남긴다.
  if coalesce(p_dry_run, false) then
    update public.fc_dispatch_job_items
       set status = 'SKIPPED',
           http_status = null,
           message = coalesce(p_message, 'DRY_RUN'),
           response = coalesce(p_response, '{}'::jsonb),
           attempt_count = attempt_count + 1,
           last_attempt_at = now(),
           next_retry_at = null,
           updated_at = now()
     where id = p_job_item_id;
    return jsonb_build_object('ok', true, 'status', 'SKIPPED', 'dry_run', true);
  end if;

  if coalesce(p_ok, false) then
    update public.fc_dispatch_job_items
       set status = case when coalesce(p_already_sent, false) then 'ALREADY_SENT' else 'SENT' end,
           http_status = p_http_status,
           message = coalesce(p_message, ''),
           response = coalesce(p_response, '{}'::jsonb),
           attempt_count = attempt_count + 1,
           last_attempt_at = now(),
           next_retry_at = null,
           updated_at = now()
     where id = p_job_item_id;

    -- 주문 품목 SHIPPED + 시리얼 RESERVED → SHIPPED
    for v_code in select unnest(coalesce(v_item.order_item_codes, '{}'::text[])) loop
      update public.fc_order_items
         set shipped_qty = greatest(ordered_qty - canceled_qty, shipped_qty),
             item_status = 'SHIPPED',
             cafe24_item_status = 'N30',
             updated_at = now()
       where order_item_id = v_code;

      for v_serial in
        select ss.serial_no, s.sku
          from public.fc_shipment_serials ss
          join public.fc_serials s on s.serial_no = ss.serial_no
         where ss.shipment_id = v_item.shipment_id
           and ss.order_item_id = v_code
           and ss.released_at is null
           and s.status = 'RESERVED'
         for update of s
      loop
        update public.fc_serials
           set status = 'SHIPPED',
               shipped_at = now(),
               last_shipment_id = v_item.shipment_id,
               last_order_id = v_item.order_id,
               last_tracking_no = v_item.tracking_no,
               ship_count = ship_count + 1,
               reserved_shipment_id = null,
               reserved_order_item_id = null,
               reserved_at = null,
               version = version + 1,
               updated_at = now()
         where serial_no = v_serial.serial_no;
        insert into public.fc_serial_events (
          serial_no, event_type, from_status, to_status, order_id, order_item_id, shipment_id,
          tracking_no, actor, note
        ) values (
          v_serial.serial_no, 'SHIPPED', 'RESERVED', 'SHIPPED', v_item.order_id, v_code,
          v_item.shipment_id, v_item.tracking_no, coalesce(v_item.response->>'actor', 'server:dispatch'),
          '카페24 발송처리 성공'
        );
        update public.fc_item_stock
           set boxed_qty = greatest(0, boxed_qty - 1),
               version = version + 1,
               updated_at = now()
         where sku = v_serial.sku;
      end loop;
    end loop;

    -- 박스 상태: 연결된 모든 활성 주문 품목이 SHIPPED 면 DISPATCHED, 아니면 PARTIAL_DISPATCHED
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

  -- 실패 기록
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
     set status = v_item_status,
         refusal_code = nullif(p_refusal_code, ''),
         http_status = p_http_status,
         message = coalesce(p_message, ''),
         response = coalesce(p_response, '{}'::jsonb),
         attempt_count = attempt_count + 1,
         last_attempt_at = now(),
         next_retry_at = v_retry_at,
         updated_at = now()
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

create or replace function public.fc_dispatch_job_finalize(p_job_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_success int := 0;
  v_fail int := 0;
  v_pending int := 0;
  v_status text;
  v_job record;
begin
  select count(*) filter (where status in ('SENT', 'ALREADY_SENT')),
         count(*) filter (where status in ('FAILED', 'REFUSED')),
         count(*) filter (where status in ('PENDING', 'SENDING'))
    into v_success, v_fail, v_pending
    from public.fc_dispatch_job_items where job_id = p_job_id;

  v_status := case
    when v_pending > 0 then 'RUNNING'
    when v_fail = 0 then 'DONE'
    when v_success > 0 then 'PARTIAL'
    else 'FAILED'
  end;

  update public.fc_dispatch_jobs
     set status = v_status,
         success_count = v_success,
         fail_count = v_fail,
         started_at = coalesce(started_at, now()),
         finished_at = case when v_pending = 0 then now() else finished_at end
   where job_id = p_job_id;

  select * into v_job from public.fc_dispatch_jobs where job_id = p_job_id;
  return jsonb_build_object('ok', true, 'job_id', p_job_id, 'status', v_job.status,
                            'success_count', v_success, 'fail_count', v_fail, 'pending_count', v_pending);
end;
$$;

-- =====================================================================
-- 11. 권한(GRANT) 설정
-- =====================================================================
do $$
declare
  fn text;
  user_fns text[] := array[
    'fc_receive_and_generate(text, integer, text)',
    'fc_label_batch_create(text[], text, integer, text, text)',
    'fc_initial_bulk_generate(text, integer, text, integer, text)',
    'fc_label_batch_confirm(bigint)',
    'fc_label_batch_attach(bigint)',
    'fc_jit_issue(bigint, text, integer)',
    'fc_issue_tracking(jsonb)',
    'fc_split_box(bigint, text[])',
    'fc_scan_serial_to_box(bigint, text)',
    'fc_unscan_serial(bigint, text)',
    'fc_pack_shipment(bigint)',
    'fc_unpack_shipment(bigint, text)',
    'fc_unpick_confirm(bigint, text)',
    'fc_void_shipment(bigint, text)',
    'fc_return_scan(text)',
    'fc_return_arrive(bigint, text)',
    'fc_return_inspect(bigint, text, text)',
    'fc_initial_audit_submit(text, integer, text)',
    'fc_initial_audit_approve(bigint, boolean, text)',
    'fc_stock_adjust(text, integer, text, bigint)'
  ];
  service_fns text[] := array[
    'fc_reserve_order(text)',
    'fc_release_order(text, text)',
    'fc_create_or_attach_box(text)',
    'fc_dispatch_job_create(bigint[], text, text, text)',
    'fc_dispatch_job_begin(bigint)',
    'fc_confirm_dispatch_result(bigint, boolean, text, integer, text, jsonb, boolean, boolean)',
    'fc_dispatch_job_finalize(bigint)'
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
end $$;

-- 감사·디버깅용 코멘트
comment on function public.fc_receive_and_generate(text, integer, text) is '일상 입고: receipt(RECEIVE) + 시리얼 n개(IN_STOCK) + outbox';
comment on function public.fc_initial_bulk_generate(text, integer, text, integer, text) is '초기 벌크: 미부착 버킷에서 시리얼 발행(INITIAL_BULK) + 라벨 배치 생성';
comment on function public.fc_scan_serial_to_box(bigint, text) is '박스 스캔 바인딩: IN_STOCK → RESERVED, 카운터 이동, 진행률 반환';
comment on function public.fc_pack_shipment(bigint) is '출고 완료: 필요 수량 전량 스캔 확인 후 PACKED + dispatch_status PENDING';
comment on function public.fc_confirm_dispatch_result(bigint, boolean, text, integer, text, jsonb, boolean, boolean) is '카페24 발송처리 결과 확정(성공: 시리얼 RESERVED→SHIPPED, 박스 DISPATCHED, dry_run: SKIPPED 기록만)';
