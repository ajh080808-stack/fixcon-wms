-- =====================================================================
-- 006_fixcon_v2_label_bulk.sql — 재고 일괄 라벨 발급·인쇄 (멱등)
--   ① 미부착 버킷(unlabeled_qty) 안에서만 여러 품목의 고유번호를 한 트랜잭션으로 일괄 발급
--   ② 라벨 배치 하나(kind='INITIAL_BULK')로 묶어 아이라벨 880 / CL923 도면 인쇄에 바로 연결
--   ③ p_request_key 멱등 처리 — 같은 키로 다시 요청하면 기존 배치를 돌려주고 중복 발급하지 않는다
--   ④ 품목별 fc_item_stock 행을 sku 오름차순 FOR UPDATE 잠금 → 경합·데드락 없이 재고 일치 보장
--   ⑤ 사전 검증(권한·규격·수량·미부착 잔량·합계 2,000장 한도)을 전부 통과해야만 쓰기 시작
-- 실행: psql ... -f migrations/006_fixcon_v2_label_bulk.sql (두 번 실행해도 안전)
-- =====================================================================

alter table public.fc_label_batches add column if not exists request_key text;

create unique index if not exists fc_label_batches_request_key_uidx
  on public.fc_label_batches(request_key) where request_key is not null;

create or replace function public.fc_initial_bulk_generate_batch(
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
  v_batch record;
  v_item record;
  v_stock record;
  v_batch_id bigint;
  v_receipt_id bigint;
  v_serial text;
  v_serials text[] := '{}'::text[];
  v_idx int := 0;
  v_item_count int := 0;
  v_total int := 0;
  v_bad int := 0;
  v_rows jsonb;
  v_existing_items jsonb;
  v_dup_batch record;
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

  -- 0) 멱등 키: 같은 키의 동시 요청을 직렬화하고, 이미 만든 배치가 있으면 그대로 돌려준다.
  if v_key is not null then
    perform pg_advisory_xact_lock(hashtext('fc_bulk_label:' || v_key));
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

  -- 1) 입력 검증 (쓰기 전에 전부 확인)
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
  if v_total > 2000 then
    return jsonb_build_object('ok', false, 'error', 'too_many',
      'message', '한 번에 최대 2,000장까지 발급할 수 있습니다(요청 ' || v_total || '장). 나눠서 진행하세요');
  end if;

  -- 2) 품목별 사전 검증 + 잠금 (sku 오름차순 FOR UPDATE — 아직 쓰기 없음)
  for v_item in
    select x.sku, sum(x.qty)::int as qty
      from jsonb_to_recordset(p_items) as x(sku text, qty numeric)
     group by x.sku
     order by x.sku
  loop
    select * into v_stock from public.fc_item_stock where sku = v_item.sku for update;
    if v_stock.sku is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '품목을 찾을 수 없습니다: ' || v_item.sku);
    end if;
    if v_stock.unlabeled_qty < v_item.qty then
      return jsonb_build_object('ok', false, 'error', 'insufficient_unlabeled',
        'message', '미부착 수량이 부족합니다 · ' || v_item.sku || ' (요청 ' || v_item.qty || '장, 남은 ' || v_stock.unlabeled_qty || '개)');
    end if;
  end loop;

  -- 3) 쓰기: 배치 하나 → 품목별 영수증·시리얼·이벤트·재고 이동 → 배치 조인
  begin
    insert into public.fc_label_batches (kind, preset, start_cell, cell_count, status, created_by, note, request_key)
    values ('INITIAL_BULK', v_preset, v_start, v_total, 'CREATED', v_actor, coalesce(p_note, ''), v_key)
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
    insert into public.fc_receipts (kind, sku, qty, note, actor, ref)
    values ('INITIAL_LOAD', v_item.sku, v_item.qty, coalesce(nullif(p_note, ''), '재고 일괄 라벨 발행'), v_actor, '')
    returning id into v_receipt_id;

    for i in 1..v_item.qty loop
      v_serial := public.fc_next_serial();
      insert into public.fc_serials (serial_no, sku, status, origin, receipt_id)
      values (v_serial, v_item.sku, 'IN_STOCK', 'INITIAL_BULK', v_receipt_id);
      insert into public.fc_serial_events (serial_no, event_type, from_status, to_status, actor, note)
      values (v_serial, 'RECEIVED', null, 'IN_STOCK', v_actor, '재고 일괄 라벨 발행');
      insert into public.fc_label_batch_serials (batch_id, serial_no, cell_no, sku)
      values (v_batch_id, v_serial, v_start + v_idx, v_item.sku);
      v_serials := array_append(v_serials, v_serial);
      v_idx := v_idx + 1;
    end loop;

    update public.fc_item_stock
       set unlabeled_qty = unlabeled_qty - v_item.qty,
           in_stock_qty = in_stock_qty + v_item.qty,
           version = version + 1,
           updated_at = now()
     where sku = v_item.sku;

    update public.fc_items
       set migration_status = case when migration_status in ('UNLABELED', 'AUDITED') then 'LABELING' else migration_status end,
           updated_at = now()
     where sku = v_item.sku;

    perform public.fc_touch_outbox(v_item.sku, 'INITIAL_BULK_ISSUE');
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('serial_no', bs.serial_no, 'sku', bs.sku) order by bs.cell_no), '[]'::jsonb)
    into v_rows from public.fc_label_batch_serials bs where bs.batch_id = v_batch_id;

  return jsonb_build_object(
    'ok', true, 'idempotent', false, 'batch_id', v_batch_id, 'kind', 'INITIAL_BULK',
    'preset', v_preset, 'start_cell', v_start, 'qty', v_total, 'item_count', v_item_count,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('sku', x.sku, 'qty', x.qty) order by x.sku), '[]'::jsonb)
                from (select sku, count(*)::int as qty from public.fc_label_batch_serials where batch_id = v_batch_id group by sku) x),
    'serials', to_jsonb(v_serials), 'rows', v_rows
  );
end;
$$;

revoke all on function public.fc_initial_bulk_generate_batch(jsonb, text, integer, text, text) from public, anon;
grant execute on function public.fc_initial_bulk_generate_batch(jsonb, text, integer, text, text) to authenticated;
grant execute on function public.fc_initial_bulk_generate_batch(jsonb, text, integer, text, text) to service_role;

comment on function public.fc_initial_bulk_generate_batch(jsonb, text, integer, text, text) is
  '재고 일괄 라벨 발급: 미부착 버킷에서 여러 품목 고유번호를 한 트랜잭션으로 발급하고 INITIAL_BULK 배치 하나로 묶는다(최대 2,000장, p_request_key 멱등)';
comment on column public.fc_label_batches.request_key is '일괄 발급 멱등 키(같은 키 재요청 시 기존 배치 반환)';
