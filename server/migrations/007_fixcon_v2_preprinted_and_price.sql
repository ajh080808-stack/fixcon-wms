-- =====================================================================
-- 007_fixcon_v2_preprinted_and_price.sql — 예비 스티커(PREPRINTED) · 당시 구매가/현재 판매가 비교 (멱등)
--  ① fc_serials.status 'PREPRINTED' · origin 'PREPRINTED' · 출고 스냅샷 컬럼(sold_*)
--  ② fc_label_batches.kind 'PREPRINTED'
--  ③ fc_items.current_price / price_synced_at · fc_order_items.unit_price / option_price / payment_price
--  ④ fc_preprint_generate_batch: 재고 수량(fc_item_stock·fc_items·fc_stock_outbox·fc_receipts) 무변경 예비 스티커 발급
--  ⑤ fc_pick_scan / fc_pick_unscan / fc_pick_unpick_confirm / fc_cancel_ack: PREPRINTED 시리얼 피킹·복원
--  ⑥ fc_serial_lookup / fc_return_scan: 당시 구매가 vs 현재 판매가 비교 정보
-- 실행: psql ... -f migrations/007_fixcon_v2_preprinted_and_price.sql (두 번 실행해도 안전)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 제약조건·컬럼 확장
-- ---------------------------------------------------------------------
alter table public.fc_serials drop constraint if exists fc_serials_status_check;
alter table public.fc_serials add constraint fc_serials_status_check
  check (status in ('IN_STOCK','RESERVED','SHIPPED','RETURNED','DISCARDED','VOID','PREPRINTED'));

alter table public.fc_serials drop constraint if exists fc_serials_origin_check;
alter table public.fc_serials add constraint fc_serials_origin_check
  check (origin in ('RECEIVED','INITIAL_BULK','JIT','RETURN_RESTOCK','PREPRINTED'));

alter table public.fc_label_batches drop constraint if exists fc_label_batches_kind_check;
alter table public.fc_label_batches add constraint fc_label_batches_kind_check
  check (kind in ('RECEIVE','INITIAL_BULK','JIT','REPRINT','PREPRINTED'));

-- 출고 스냅샷(예비 스티커 포함 모든 시리얼 피킹 시 기록) — 피킹 시점의 주문·구매자·구매가
alter table public.fc_serials add column if not exists sold_order_id text;
alter table public.fc_serials add column if not exists sold_order_item_id text;
alter table public.fc_serials add column if not exists sold_at timestamptz;
alter table public.fc_serials add column if not exists sold_price numeric;
alter table public.fc_serials add column if not exists sold_buyer_name text;
alter table public.fc_serials add column if not exists sold_member_id text;
alter table public.fc_serials add column if not exists sold_receiver_name text;

-- 현재 판매가(카페24 본점 읽기 전용 동기화) · 주문 당시 가격(카페24 주문 품목 필드)
alter table public.fc_items add column if not exists current_price numeric;
alter table public.fc_items add column if not exists price_synced_at timestamptz;
alter table public.fc_order_items add column if not exists unit_price numeric;
alter table public.fc_order_items add column if not exists option_price numeric;
alter table public.fc_order_items add column if not exists payment_price numeric;

create index if not exists idx_fc_serials_preprinted on public.fc_serials (sku) where status = 'PREPRINTED';
create index if not exists idx_fc_serials_sold_order on public.fc_serials (sold_order_id) where sold_order_id is not null;

comment on column public.fc_serials.sold_order_id is '피킹 시점 판매 주문 ID 스냅샷';
comment on column public.fc_serials.sold_order_item_id is '피킹 시점 판매 주문품목 ID 스냅샷';
comment on column public.fc_serials.sold_at is '피킹(판매 기록) 시각';
comment on column public.fc_serials.sold_price is '피킹 시점당시 구매가(단가, unit_price + option_price)';
comment on column public.fc_serials.sold_buyer_name is '피킹 시점 구매자명';
comment on column public.fc_serials.sold_member_id is '피킹 시점 회원ID';
comment on column public.fc_serials.sold_receiver_name is '피킹 시점 수령인명';
comment on column public.fc_items.current_price is '카페24 현재 판매가(상품 price + 옵션 additional_amount), 읽기 전용 동기화';
comment on column public.fc_items.price_synced_at is '현재 판매가 마지막 동기화 시각';
comment on column public.fc_order_items.unit_price is '주문 당시 상품 판매 단가(카페24 product_price)';
comment on column public.fc_order_items.option_price is '주문 당시 옵션 추가금(카페24 option_price)';
comment on column public.fc_order_items.payment_price is '카페24 주문 품목 payment_amount(없으면 null)';

-- ---------------------------------------------------------------------
-- 2. 헬퍼
-- ---------------------------------------------------------------------

-- 주문 품목의 '당시 구매가(단가)': unit_price + option_price, 둘 다 없으면 payment_price
create or replace function public.fc_pick_sold_price(p_order_item_id text)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
           when unit_price is not null or option_price is not null
             then coalesce(unit_price, 0) + coalesce(option_price, 0)
           else payment_price
         end
    from public.fc_order_items
   where order_item_id = p_order_item_id;
$$;

-- 예비 스티커(PREPRINTED)로 피킹된 시리얼을 다시 예비 상태로 되돌린다(스캔 취소·회수 확인·취소 확인).
--  - 마지막 PICK_SCANNED 이벤트 payload.preprinted = true 인 경우에만 동작한다.
--  - 재고 복원은 피킹 때 뺀 버킷(bucket)과 예약 차감(reserved)을 그대로 되돌린다 → v_fc_item_stock 불변식 유지.
--  - 반환: {ok, preprinted: true/false, sku, bucket, reserved}
create or replace function public.fc_preprinted_restore(
  p_serial_no text,
  p_event_type text,
  p_order_id text,
  p_order_item_id text,
  p_actor text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_serial record;
  v_meta jsonb;
  v_bucket text;
  v_res int;
  v_sku text;
begin
  select * into v_serial from public.fc_serials where serial_no = p_serial_no for update;
  if v_serial.serial_no is null or v_serial.status <> 'RESERVED' then
    return jsonb_build_object('ok', true, 'preprinted', false, 'skipped', true);
  end if;
  select payload into v_meta
    from public.fc_serial_events
   where serial_no = p_serial_no and event_type = 'PICK_SCANNED'
   order by id desc limit 1;
  if v_meta is null or coalesce(v_meta->>'preprinted', 'false') <> 'true' then
    return jsonb_build_object('ok', true, 'preprinted', false);
  end if;
  v_bucket := coalesce(nullif(v_meta->>'bucket', ''), 'none');
  v_res := coalesce((v_meta->>'reserved')::int, 0);
  v_sku := v_serial.sku;

  update public.fc_serials
     set status = 'PREPRINTED', reserved_order_item_id = null, reserved_at = null,
         sold_order_id = null, sold_order_item_id = null, sold_at = null, sold_price = null,
         sold_buyer_name = null, sold_member_id = null, sold_receiver_name = null,
         version = version + 1, updated_at = now()
   where serial_no = p_serial_no;

  insert into public.fc_serial_events (
    serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note, payload
  ) values (
    p_serial_no, p_event_type, 'RESERVED', 'PREPRINTED', p_order_id, p_order_item_id, p_actor, p_note,
    jsonb_build_object('preprinted', true, 'bucket', v_bucket, 'reserved', v_res)
  );

  update public.fc_item_stock
     set boxed_qty = greatest(0, boxed_qty - 1),
         unlabeled_qty = unlabeled_qty + case when v_bucket = 'unlabeled' then 1 else 0 end,
         in_stock_qty = in_stock_qty + case when v_bucket = 'in_stock' then 1 else 0 end,
         reserved_qty = reserved_qty + v_res,
         version = version + 1,
         updated_at = now()
   where sku = v_sku;
  perform public.fc_touch_outbox(v_sku, 'PREPRINTED_RESTORE');

  return jsonb_build_object('ok', true, 'preprinted', true, 'sku', v_sku, 'bucket', v_bucket, 'reserved', v_res);
end;
$$;

-- ---------------------------------------------------------------------
-- 3. 예비 스티커 발급 RPC — 재고 수량 무변경
--    fc_item_stock / fc_items.migration_status / fc_stock_outbox / fc_receipts 를 절대 건드리지 않는다.
--    만드는 것: fc_label_batches(kind PREPRINTED) · fc_label_batch_serials · fc_serials(status·origin PREPRINTED) · fc_serial_events(PREPRINTED)
--    한도: 1배치 최대 2,800매(아이라벨 880 10장) / 500품목 · p_request_key 멱등
-- ---------------------------------------------------------------------
create or replace function public.fc_preprint_generate_batch(
  p_items jsonb,
  p_preset text default 'ILABEL880',
  p_start_cell integer default 1,
  p_note text default '',
  p_request_key text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_preset text := coalesce(nullif(p_preset, ''), 'ILABEL880');
  v_start int := greatest(1, coalesce(p_start_cell, 1));
  v_key text := nullif(left(trim(coalesce(p_request_key, '')), 120), '');
  v_max_total int;
  v_max_cell int;
  v_batch record;
  v_item record;
  v_batch_id bigint;
  v_serial text;
  v_serials text[] := '{}'::text[];
  v_rows jsonb;
  v_existing_items jsonb;
  v_item_count int := 0;
  v_total int := 0;
  v_bad int := 0;
  v_missing text;
  v_dup_batch record;
  v_idx int := 0;
  i int;
begin
  if not public.wms_has_permission('can_print_label') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '라벨 출력 권한이 없습니다');
  end if;
  if v_preset not in ('ILABEL880', 'CL923', 'THERMAL_40x20', 'THERMAL_50x30', 'THERMAL_60x40') then
    return jsonb_build_object('ok', false, 'error', 'bad_preset', 'message', '알 수 없는 라벨 규격입니다');
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'bad_items', 'message', '발급할 품목 목록이 비어 있습니다');
  end if;

  -- 규격별 1배치 한도: 아이라벨 880 280칸×10장=2,800매 · CL923 230칸×10장=2,300매 · 열전사 10매
  v_max_total := case v_preset when 'ILABEL880' then 2800 when 'CL923' then 2300 else 10 end;
  v_max_cell := case v_preset when 'ILABEL880' then 280 when 'CL923' then 230 else 1 end;
  if v_start > v_max_cell then
    return jsonb_build_object('ok', false, 'error', 'bad_start_cell',
      'message', '시작 칸은 이 규격에서 1~' || v_max_cell || ' 사이여야 합니다');
  end if;

  -- 0) 멱등 키: 같은 키의 동시 요청을 직렬화하고, 이미 만든 배치가 있으면 그대로 돌려준다.
  if v_key is not null then
    perform pg_advisory_xact_lock(hashtext('fc_preprint:' || v_key));
    select * into v_batch from public.fc_label_batches where request_key = v_key;
    if v_batch.batch_id is not null then
      select coalesce(jsonb_agg(jsonb_build_object('serial_no', bs.serial_no, 'sku', bs.sku) order by bs.cell_no), '[]'::jsonb)
        into v_rows from public.fc_label_batch_serials bs where bs.batch_id = v_batch.batch_id;
      select coalesce(jsonb_agg(jsonb_build_object('sku', x.sku, 'qty', x.qty) order by x.sku), '[]'::jsonb), count(*)
        into v_existing_items, v_item_count
        from (select sku, count(*)::int as qty from public.fc_label_batch_serials where batch_id = v_batch.batch_id group by sku) x;
      return jsonb_build_object(
        'ok', true, 'idempotent', true, 'batch_id', v_batch.batch_id, 'kind', v_batch.kind,
        'preset', v_batch.preset, 'start_cell', v_batch.start_cell, 'qty', v_batch.cell_count,
        'item_count', v_item_count, 'items', v_existing_items, 'rows', v_rows,
        'serials', (select coalesce(jsonb_agg(value), '[]'::jsonb) from jsonb_array_elements(v_rows))
      );
    end if;
  end if;

  -- 1) 입력 검증 (쓰기 전에 전부 확인) — 수량·품목 수·한도
  select count(*) filter (where x.sku is null or trim(x.sku) = '' or x.qty is null or x.qty <> trunc(x.qty) or x.qty < 1)
    into v_bad
    from jsonb_to_recordset(p_items) as x(sku text, qty numeric);
  if v_bad > 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_qty', 'message', '발급 매수는 1 이상의 정수여야 합니다');
  end if;

  select count(*), coalesce(sum(qty), 0)::int
    into v_item_count, v_total
    from (select x.sku, sum(x.qty)::int as qty from jsonb_to_recordset(p_items) as x(sku text, qty numeric) group by x.sku) t;
  if v_item_count = 0 or v_total <= 0 then
    return jsonb_build_object('ok', false, 'error', 'no_items', 'message', '발급할 품목이 없습니다');
  end if;
  if v_item_count > 500 then
    return jsonb_build_object('ok', false, 'error', 'too_many_items', 'message', '한 번에 최대 500품목까지 발급할 수 있습니다');
  end if;
  if v_total > v_max_total then
    return jsonb_build_object('ok', false, 'error', 'too_many',
      'message', '한 번에 최대 ' || v_max_total || '매까지 발급할 수 있습니다(요청 ' || v_total || '매). 나눠서 진행하세요');
  end if;

  -- 2) 품목 존재 확인 (fc_item_stock 은 읽지도 잠그지도 않는다 — 재고 수량 무변경)
  select string_agg(t.sku, ', ' order by t.sku)
    into v_missing
    from (select distinct x.sku from jsonb_to_recordset(p_items) as x(sku text, qty numeric)) t
   where not exists (select 1 from public.fc_items i where i.sku = t.sku);
  if v_missing is not null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다: ' || left(v_missing, 200));
  end if;

  -- 3) 쓰기: 배치 하나 → 시리얼·이벤트·배치 조인 (재고·영수증·outbox·품목 상태는 건드리지 않는다)
  begin
    insert into public.fc_label_batches (kind, preset, start_cell, cell_count, status, created_by, note, request_key)
    values ('PREPRINTED', v_preset, v_start, v_total, 'CREATED', v_actor, coalesce(p_note, ''), v_key)
    returning batch_id into v_batch_id;
  exception when unique_violation then
    select * into v_dup_batch from public.fc_label_batches where request_key = v_key;
    select coalesce(jsonb_agg(jsonb_build_object('serial_no', bs.serial_no, 'sku', bs.sku) order by bs.cell_no), '[]'::jsonb)
      into v_rows from public.fc_label_batch_serials bs where bs.batch_id = v_dup_batch.batch_id;
    select coalesce(jsonb_agg(jsonb_build_object('sku', x.sku, 'qty', x.qty) order by x.sku), '[]'::jsonb), count(*)
      into v_existing_items, v_item_count
      from (select sku, count(*)::int as qty from public.fc_label_batch_serials where batch_id = v_dup_batch.batch_id group by sku) x;
    return jsonb_build_object(
      'ok', true, 'idempotent', true, 'batch_id', v_dup_batch.batch_id, 'kind', v_dup_batch.kind,
      'preset', v_dup_batch.preset, 'start_cell', v_dup_batch.start_cell, 'qty', v_dup_batch.cell_count,
      'item_count', v_item_count, 'items', v_existing_items, 'rows', v_rows,
      'serials', (select coalesce(jsonb_agg(value), '[]'::jsonb) from jsonb_array_elements(v_rows))
    );
  end;

  for v_item in
    select x.sku, sum(x.qty)::int as qty
      from jsonb_to_recordset(p_items) as x(sku text, qty numeric)
     group by x.sku
     order by x.sku
  loop
    for i in 1..v_item.qty loop
      v_serial := public.fc_next_serial();
      insert into public.fc_serials (serial_no, sku, status, origin, note)
      values (v_serial, v_item.sku, 'PREPRINTED', 'PREPRINTED', coalesce(p_note, ''));
      insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note, payload)
      values (v_serial, 'PREPRINTED', null, 'PREPRINTED', v_actor,
              coalesce(nullif(p_note, ''), '예비 스티커 발급'),
              jsonb_build_object('batch_id', v_batch_id, 'sku', v_item.sku, 'cell_no', v_start + v_idx));
      insert into public.fc_label_batch_serials (batch_id, serial_no, cell_no, sku)
      values (v_batch_id, v_serial, v_start + v_idx, v_item.sku);
      v_serials := array_append(v_serials, v_serial);
      v_idx := v_idx + 1;
    end loop;
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('serial_no', bs.serial_no, 'sku', bs.sku) order by bs.cell_no), '[]'::jsonb)
    into v_rows from public.fc_label_batch_serials bs where bs.batch_id = v_batch_id;

  return jsonb_build_object(
    'ok', true, 'idempotent', false, 'batch_id', v_batch_id, 'kind', 'PREPRINTED',
    'preset', v_preset, 'start_cell', v_start, 'qty', v_total, 'item_count', v_item_count,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('sku', x.sku, 'qty', x.qty) order by x.sku), '[]'::jsonb)
                from (select sku, count(*)::int as qty from public.fc_label_batch_serials where batch_id = v_batch_id group by sku) x),
    'serials', to_jsonb(v_serials), 'rows', v_rows
  );
end;
$$;

comment on function public.fc_preprint_generate_batch(jsonb, text, integer, text, text) is
  '예비 스티커(PREPRINTED) 발급: 재고 수량(fc_item_stock·fc_items·outbox·fc_receipts) 무변경, 최대 2,800매·500품목, p_request_key 멱등';

-- ---------------------------------------------------------------------
-- 4. PREPRINTED 시리얼 피킹·복원을 반영한 함수 재정의 (003·004·005·002 최신본 + 수정)
-- ---------------------------------------------------------------------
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
  if v_remaining > 0 and v_order.stage in ('PICKED', 'PACKED') then
    update public.fc_orders set stage = 'PICKING', picked_at = null, verified_at = null, stage_updated_at = now()
     where order_id = p_order_id;
  end if;
  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'remaining', v_remaining);
end;
$function$;

CREATE OR REPLACE FUNCTION public.fc_pick_unpick_confirm(p_serial_no text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_pick record;
  v_serial record;
  v_pp jsonb;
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
  v_pp := public.fc_preprinted_restore(v_serial_no, 'UNPICK_CONFIRMED', v_pick.order_id, v_pick.order_item_id, v_actor, '1차 피킹 취소분 실물 회수 확인');
  if not coalesce((v_pp->>'preprinted')::boolean, false) then
    update public.fc_serials
       set status = 'IN_STOCK', reserved_order_item_id = null, reserved_at = null,
           sold_order_id = null, sold_order_item_id = null, sold_at = null, sold_price = null,
           sold_buyer_name = null, sold_member_id = null, sold_receiver_name = null,
           version = version + 1, updated_at = now()
     where serial_no = v_serial_no;
    insert into public.fc_serial_events (
      serial_no, event_type, from_status, to_status, order_id, order_item_id, actor, note
    ) values (v_serial_no, 'UNPICK_CONFIRMED', 'RESERVED', 'IN_STOCK', v_pick.order_id, v_pick.order_item_id, v_actor, '1차 피킹 취소분 실물 회수 확인');
    update public.fc_item_stock
       set boxed_qty = greatest(0, boxed_qty - 1), in_stock_qty = in_stock_qty + 1,
           version = version + 1, updated_at = now()
     where sku = v_serial.sku;
    perform public.fc_touch_outbox(v_serial.sku, 'PICK_UNPICK');
  end if;
  update public.fc_order_items
     set boxed_qty = greatest(0, boxed_qty - 1), picked_qty = greatest(0, picked_qty - 1), updated_at = now()
   where order_item_id = v_pick.order_item_id;
  perform public.fc_refresh_item_status(v_pick.order_item_id);
  return jsonb_build_object('ok', true, 'serial_no', v_serial_no, 'sku', v_serial.sku,
                            'preprinted', coalesce((v_pp->>'preprinted')::boolean, false));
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
$function$;

CREATE OR REPLACE FUNCTION public.fc_label_batch_attach(p_batch_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  if v_batch.kind = 'PREPRINTED' then
    return jsonb_build_object('ok', false, 'error', 'preprinted_batch',
      'message', '예비 스티커 배치는 인쇄 완료만 기록하면 됩니다(부착 완료 단계 없음)');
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
         and s.origin not in ('RECEIVED', 'PREPRINTED') and s.label_attached_at is null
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

-- ---------------------------------------------------------------------
-- 5. 시리얼 조회 — 당시 구매가 vs 현재 판매가 비교 (읽기 전용)
--    fc_serial_lookup: 부작용 없는 조회(반품 큐 자동 연결 없음) · fc_return_scan 이 이 함수를 기반으로 동작
-- ---------------------------------------------------------------------
create or replace function public.fc_serial_lookup(p_serial_no text)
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
    if v_order.order_id is not null then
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
$$;

-- 반품 스캔(기존 응답 형태 유지 + 가격·주문 스냅샷 포함) — fc_serial_lookup을 기반으로 반품 큐 자동 연결
create or replace function public.fc_return_scan(p_serial_no text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_serial_no text := public.fc_norm_serial(p_serial_no);
  v_base jsonb;
  v_serial record;
  v_queue record;
  v_candidates int;
  v_candidate_id bigint;
begin
  v_base := public.fc_serial_lookup(v_serial_no);
  if coalesce((v_base->>'ok')::boolean, false) is not true then
    return v_base;
  end if;

  select * into v_serial from public.fc_serials where serial_no = v_serial_no for update;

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

  return jsonb_set(v_base, '{queue}', case when v_queue.id is null then 'null'::jsonb else jsonb_build_object(
      'id', v_queue.id, 'order_id', v_queue.order_id, 'order_item_id', v_queue.order_item_id,
      'product_name', v_queue.product_name, 'claim_code', v_queue.claim_code,
      'status', v_queue.status, 'qty', v_queue.qty, 'serial_no', v_queue.serial_no,
      'detected_at', v_queue.detected_at, 'note', v_queue.note
    ) end);
end;
$$;

-- ---------------------------------------------------------------------
-- 6. 권한(GRANT) · 주석
-- ---------------------------------------------------------------------
revoke all on function public.fc_preprint_generate_batch(jsonb, text, integer, text, text) from public, anon;
grant execute on function public.fc_preprint_generate_batch(jsonb, text, integer, text, text) to authenticated;
grant execute on function public.fc_preprint_generate_batch(jsonb, text, integer, text, text) to service_role;

revoke all on function public.fc_serial_lookup(text) from public, anon;
grant execute on function public.fc_serial_lookup(text) to authenticated;
grant execute on function public.fc_serial_lookup(text) to service_role;

revoke all on function public.fc_preprinted_restore(text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.fc_preprinted_restore(text, text, text, text, text, text) to service_role;

revoke all on function public.fc_pick_sold_price(text) from public, anon;
grant execute on function public.fc_pick_sold_price(text) to authenticated, service_role;

comment on function public.fc_serial_lookup(text) is '고유번호 이력 조회(읽기 전용): 상태·주문/출고 시각·구매자·품목·당시 구매가 vs 현재 판매가·이벤트';
comment on function public.fc_return_scan(text) is '고유번호 반품 스캔 조회: fc_serial_lookup + OPEN 반품 큐 자동 연결';
comment on function public.fc_preprinted_restore(text, text, text, text, text, text) is 'PREPRINTED 피킹 시리얼을 예비 상태로 복원(재고 버킷·예약 원복)';

