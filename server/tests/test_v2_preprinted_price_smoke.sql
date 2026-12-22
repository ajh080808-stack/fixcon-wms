-- fixcon-wms 007 예비 스티커(PREPRINTED) · 당시 구매가/현재 판매가 비교 스모크 테스트
--   권한·검증·발급 시 재고/영수증/outbox/품목상태 무변경·멱등·확정·
--   PREPRINTED 피킹(unlabeled 버킷 / in_stock버킷) → 스냅샷·재고 불변식 → 스캔취소·회수확인·취소확인 → 출고 → 반품 양품복귀 → 재피킹
-- 실행: psql ... -f tests/test_v2_preprinted_price_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_stranger uuid := '00000000-0000-4000-8000-000000000099';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_sku text;
  v_sku2 text;
  v_sku_in text;
  v_res jsonb;
  v_serial text;
  v_serial2 text;
  v_serial3 text;
  v_serial_in text;
  v_batch_id bigint;
  v_order1 text := 'SMOKE-007-ORDER-1';
  v_order2 text := 'SMOKE-007-ORDER-2';
  v_order3 text := 'SMOKE-007-ORDER-3';
  v_oi1 text := 'SMOKE-007-ORDER-1-01';
  v_oi2 text := 'SMOKE-007-ORDER-2-01';
  v_oi3 text := 'SMOKE-007-ORDER-3-01';
  v_s_before record;
  v_s2_before record;
  v_s record;
  v_s2 record;
  v_si record;
  v_si_before record;
  v_after record;
  v_t_before record;
  v_t_after record;
  v_ms1 text;
  v_ms2 text;
  v_look jsonb;
  v_queue_id bigint;
  v_events int;
  v_bad jsonb;
  v_ser record;
  v_any text;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 0) 권한
  IF NOT has_function_privilege('authenticated', 'public.fc_preprint_generate_batch(jsonb,text,integer,text,text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_preprint_generate_batch';
  END IF;
  IF has_function_privilege('anon', 'public.fc_preprint_generate_batch(jsonb,text,integer,text,text)', 'execute') THEN
    RAISE EXCEPTION 'anon must not execute fc_preprint_generate_batch';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_serial_lookup(text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_serial_lookup';
  END IF;
  IF has_function_privilege('anon', 'public.fc_serial_lookup(text)', 'execute') THEN
    RAISE EXCEPTION 'anon must not execute fc_serial_lookup';
  END IF;

  SELECT sku INTO v_sku FROM public.fc_item_stock WHERE unlabeled_qty >= 20 AND reserved_qty = 0 ORDER BY sku LIMIT 1;
  SELECT sku INTO v_sku2 FROM public.fc_item_stock WHERE unlabeled_qty >= 5 AND reserved_qty = 0 AND sku <> v_sku ORDER BY sku LIMIT 1;
  SELECT sku INTO v_sku_in FROM public.fc_item_stock WHERE in_stock_qty >= 1 AND unlabeled_qty = 0 AND reserved_qty = 0 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL OR v_sku2 IS NULL OR v_sku_in IS NULL THEN RAISE EXCEPTION 'need test stock items'; END IF;

  SELECT * INTO v_s_before FROM public.fc_item_stock WHERE sku = v_sku;
  SELECT * INTO v_s2_before FROM public.fc_item_stock WHERE sku = v_sku2;
  SELECT * INTO v_si_before FROM public.fc_item_stock WHERE sku = v_sku_in;
  SELECT migration_status INTO v_ms1 FROM public.fc_items WHERE sku = v_sku;
  SELECT migration_status INTO v_ms2 FROM public.fc_items WHERE sku = v_sku2;
  SELECT (SELECT count(*) FROM public.fc_receipts) AS receipts,
         (SELECT count(*) FROM public.fc_stock_outbox) AS outbox,
         (SELECT count(*) FROM public.fc_serials) AS serials,
         (SELECT count(*) FROM public.fc_label_batches) AS batches,
         (SELECT count(*) FROM public.fc_serial_events) AS events
    INTO v_t_before;

  -- 1) 검증 실패 케이스 — 아무것도 쓰지 않는다
  v_res := public.fc_preprint_generate_batch(NULL, 'ILABEL880', 1, '', 'smoke-pp-bad1');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'bad_items' THEN RAISE EXCEPTION 'null items: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch('[]'::jsonb, 'ILABEL880', 1, '', 'smoke-pp-bad2');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'no_items' THEN RAISE EXCEPTION 'empty items: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 1)), 'NOPE', 1, '', 'smoke-pp-bad3');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'bad_preset' THEN RAISE EXCEPTION 'bad preset: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 0)), 'ILABEL880', 1, '', 'smoke-pp-bad4');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'bad_qty' THEN RAISE EXCEPTION 'qty 0: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 1.5)), 'ILABEL880', 1, '', 'smoke-pp-bad5');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'bad_qty' THEN RAISE EXCEPTION 'qty fraction: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', 'NO-SUCH-SKU', 'qty', 1)), 'ILABEL880', 1, '', 'smoke-pp-bad6');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'not_found' THEN RAISE EXCEPTION 'not found: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 2801)), 'ILABEL880', 1, '', 'smoke-pp-bad7');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'too_many' THEN RAISE EXCEPTION 'too many 2801: %', v_res; END IF;
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 1)), 'ILABEL880', 281, '', 'smoke-pp-bad8');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'bad_start_cell' THEN RAISE EXCEPTION 'bad start cell: %', v_res; END IF;
  SELECT jsonb_agg(jsonb_build_object('sku', t.sku, 'qty', 1)) INTO v_bad FROM (SELECT sku FROM public.fc_items ORDER BY sku LIMIT 501) t;
  v_res := public.fc_preprint_generate_batch(v_bad, 'ILABEL880', 1, '', 'smoke-pp-bad9');
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'too_many_items' THEN RAISE EXCEPTION 'too many items: %', v_res; END IF;

  -- 권한 없는 사용자
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_stranger::text, 'role', 'authenticated')::text, true);
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 1)), 'ILABEL880', 1, '', 'smoke-pp-stranger');
  PERFORM set_config('request.jwt.claims', v_claims, true);
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'forbidden' THEN RAISE EXCEPTION 'stranger must be forbidden: %', v_res; END IF;

  -- 검증 실패 후 아무것도 생기지 않았는지
  SELECT (SELECT count(*) FROM public.fc_receipts) AS receipts,
         (SELECT count(*) FROM public.fc_stock_outbox) AS outbox,
         (SELECT count(*) FROM public.fc_serials) AS serials,
         (SELECT count(*) FROM public.fc_label_batches) AS batches,
         (SELECT count(*) FROM public.fc_serial_events) AS events
    INTO v_t_after;
  IF v_t_after IS DISTINCT FROM v_t_before THEN RAISE EXCEPTION 'failed validation wrote rows: % -> %', v_t_before, v_t_after; END IF;

  -- 2) 발급 (v_sku 5매 + v_sku2 2매) — 재고/영수증/outbox/전환상태 완전 무변경
  v_res := public.fc_preprint_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 5), jsonb_build_object('sku', v_sku2, 'qty', 2)),
    'ILABEL880', 1, 'smoke 예비 스티커', 'smoke-pp-1');
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'kind') <> 'PREPRINTED' OR (v_res->>'qty')::int <> 7 OR (v_res->>'item_count')::int <> 2 THEN
    RAISE EXCEPTION 'preprint generate failed: %', v_res;
  END IF;
  v_batch_id := (v_res->>'batch_id')::bigint;

  IF (SELECT count(*) FROM public.fc_serial_events e JOIN public.fc_label_batch_serials bs ON bs.serial_no = e.serial_no
       WHERE bs.batch_id = v_batch_id AND e.event_type = 'PREPRINTED' AND e.to_status = 'PREPRINTED') <> 7 THEN
    RAISE EXCEPTION 'PREPRINTED events count mismatch';
  END IF;
  IF (SELECT count(*) FROM public.fc_label_batch_serials bs JOIN public.fc_serials s ON s.serial_no = bs.serial_no
       WHERE bs.batch_id = v_batch_id AND s.status = 'PREPRINTED' AND s.origin = 'PREPRINTED' AND bs.cell_no BETWEEN 1 AND 7) <> 7 THEN
    RAISE EXCEPTION 'PREPRINTED serials count mismatch';
  END IF;
  IF (SELECT kind || '|' || cell_count || '|' || request_key FROM public.fc_label_batches WHERE batch_id = v_batch_id) <> ('PREPRINTED|7|smoke-pp-1') THEN
    RAISE EXCEPTION 'batch row mismatch';
  END IF;

  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  SELECT * INTO v_s2 FROM public.fc_item_stock WHERE sku = v_sku2;
  IF v_s IS DISTINCT FROM v_s_before OR v_s2 IS DISTINCT FROM v_s2_before THEN
    RAISE EXCEPTION 'preprint changed fc_item_stock! % -> %', v_s_before, v_s;
  END IF;
  IF (SELECT migration_status FROM public.fc_items WHERE sku = v_sku) <> v_ms1 OR (SELECT migration_status FROM public.fc_items WHERE sku = v_sku2) <> v_ms2 THEN
    RAISE EXCEPTION 'preprint changed fc_items.migration_status';
  END IF;
  SELECT (SELECT count(*) FROM public.fc_receipts) AS receipts,
         (SELECT count(*) FROM public.fc_stock_outbox) AS outbox,
         (SELECT count(*) FROM public.fc_serials) AS serials,
         (SELECT count(*) FROM public.fc_label_batches) AS batches,
         (SELECT count(*) FROM public.fc_serial_events) AS events
    INTO v_t_after;
  IF v_t_after.receipts <> v_t_before.receipts OR v_t_after.outbox <> v_t_before.outbox
     OR v_t_after.serials <> v_t_before.serials + 7 OR v_t_after.batches <> v_t_before.batches + 1
     OR v_t_after.events <> v_t_before.events + 7 THEN
    RAISE EXCEPTION 'preprint totals mismatch: % -> %', v_t_before, v_t_after;
  END IF;

  -- 3) 멱등: 같은 request_key 재호출 → 같은 배치, 추가 발급 0
  v_res := public.fc_preprint_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku, 'qty', 5), jsonb_build_object('sku', v_sku2, 'qty', 2)),
    'ILABEL880', 1, 'smoke 예비 스티커', 'smoke-pp-1');
  IF NOT coalesce((v_res->>'idempotent')::boolean, false) OR (v_res->>'batch_id')::bigint <> v_batch_id THEN
    RAISE EXCEPTION 'idempotent call failed: %', v_res;
  END IF;
  IF (SELECT count(*) FROM public.fc_serials) <> v_t_after.serials THEN RAISE EXCEPTION 'idempotent call duplicated serials'; END IF;

  -- 4) 인쇄 완료 확정 → PRINTED · label_printed_at 설정 · 부착 완료는 거절
  v_res := public.fc_label_batch_confirm(v_batch_id);
  IF coalesce(v_res->>'status', '') <> 'PRINTED' OR (v_res->>'printed')::int <> 7 THEN RAISE EXCEPTION 'confirm failed: %', v_res; END IF;
  IF (SELECT count(*) FROM public.fc_label_batch_serials bs JOIN public.fc_serials s ON s.serial_no = bs.serial_no
       WHERE bs.batch_id = v_batch_id AND s.label_printed_at IS NOT NULL) <> 7 THEN
    RAISE EXCEPTION 'label_printed_at not set';
  END IF;
  v_res := public.fc_label_batch_attach(v_batch_id);
  IF coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'error') <> 'preprinted_batch' THEN RAISE EXCEPTION 'attach must be rejected for PREPRINTED: %', v_res; END IF;

  -- 5) 테스트 주문들 (fc_orders/fc_order_items) — 트랜잭션 롤백으로 흔적 없음
  INSERT INTO public.fc_orders (order_id, store_id, member_id, buyer_name, receiver_name, ordered_at, paid, stage, cafe24_status, total_qty)
  VALUES
    (v_order1, 'FIXCON_CAFE24', 'smoke_member_1', '스모크구매자1', '스모크수령인1', now(), 'T', 'NEW', 'N20', 2),
    (v_order2, 'FIXCON_CAFE24', 'smoke_member_2', '스모크구매자2', '스모크수령인2', now(), 'T', 'NEW', 'N20', 1),
    (v_order3, 'FIXCON_CAFE24', 'smoke_member_3', '스모크구매자3', '스모크수령인3', now(), 'T', 'NEW', 'N20', 1);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, cafe24_variant_code, product_name, option_name, ordered_qty, item_status, unit_price, option_price)
  SELECT v_oi1, v_order1, v_sku, i.cafe24_variant_code, i.product_name, i.option_name, 2, 'PENDING', 30000, 0 FROM public.fc_items i WHERE i.sku = v_sku;
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, cafe24_variant_code, product_name, option_name, ordered_qty, item_status, unit_price, option_price)
  SELECT v_oi2, v_order2, v_sku, i.cafe24_variant_code, i.product_name, i.option_name, 1, 'PENDING', 31000, 500 FROM public.fc_items i WHERE i.sku = v_sku;
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, cafe24_variant_code, product_name, option_name, ordered_qty, item_status, unit_price, option_price)
  SELECT v_oi3, v_order3, v_sku, i.cafe24_variant_code, i.product_name, i.option_name, 1, 'PENDING', 28000, 0 FROM public.fc_items i WHERE i.sku = v_sku;

  -- 현재 판매가(카페24 동기화 값이라고 가정) 35,000원 → order1 구매가 30,000원 대비 +5,000
  UPDATE public.fc_items SET current_price = 35000, price_synced_at = now() WHERE sku = v_sku;
  UPDATE public.fc_items SET current_price = 34000, price_synced_at = now() WHERE sku = v_sku2;
  UPDATE public.fc_items SET current_price = 25000, price_synced_at = now() WHERE sku = v_sku_in;

  SELECT serial_no INTO v_serial FROM public.fc_serials WHERE sku = v_sku AND status = 'PREPRINTED' ORDER BY serial_no LIMIT 1;
  SELECT serial_no INTO v_serial2 FROM public.fc_serials WHERE sku = v_sku AND status = 'PREPRINTED' ORDER BY serial_no OFFSET 1 LIMIT 1;
  SELECT serial_no INTO v_serial3 FROM public.fc_serials WHERE sku = v_sku AND status = 'PREPRINTED' ORDER BY serial_no OFFSET 2 LIMIT 1;

  -- 6) order1 예약 → PREPRINTED 피킹 → 예비 스티커 발급 전 상태와 불변식 비교
  v_res := public.fc_reserve_order(v_order1);
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.reserved_qty <> v_s_before.reserved_qty + 2 THEN RAISE EXCEPTION 'reserve expected +2, got %', v_s.reserved_qty; END IF;

  v_res := public.fc_pick_scan(v_order1, v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR (v_res->>'mode') <> 'SERIAL' OR NOT coalesce((v_res->>'preprinted')::boolean, false) THEN
    RAISE EXCEPTION 'pick scan preprinted failed: %', v_res;
  END IF;
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_ser.status <> 'RESERVED' OR v_ser.sold_order_id <> v_order1 OR v_ser.sold_order_item_id <> v_oi1
     OR v_ser.sold_price <> 30000 OR v_ser.sold_buyer_name <> '스모크구매자1' OR v_ser.sold_member_id <> 'smoke_member_1'
     OR v_ser.sold_receiver_name <> '스모크수령인1' OR v_ser.sold_at IS NULL THEN
    RAISE EXCEPTION 'serial snapshot incomplete: %', row_to_json(v_ser);
  END IF;
  IF (SELECT payload->>'preprinted' FROM public.fc_serial_events WHERE serial_no = v_serial AND event_type = 'PICK_SCANNED' ORDER BY id DESC LIMIT 1) <> 'true'
     OR (SELECT payload->>'bucket' FROM public.fc_serial_events WHERE serial_no = v_serial AND event_type = 'PICK_SCANNED' ORDER BY id DESC LIMIT 1) <> 'unlabeled'
     OR (SELECT payload->>'reserved' FROM public.fc_serial_events WHERE serial_no = v_serial AND event_type = 'PICK_SCANNED' ORDER BY id DESC LIMIT 1) <> '1' THEN
    RAISE EXCEPTION 'PICK_SCANNED payload mismatch';
  END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.unlabeled_qty <> v_s_before.unlabeled_qty - 1 OR v_s.in_stock_qty <> v_s_before.in_stock_qty
     OR v_s.boxed_qty <> v_s_before.boxed_qty + 1 OR v_s.reserved_qty <> v_s_before.reserved_qty + 1 THEN
    RAISE EXCEPTION 'stock after preprinted pick mismatch: %', row_to_json(v_s);
  END IF;
  IF (v_s.unlabeled_qty + v_s.in_stock_qty + v_s.boxed_qty) <> (v_s_before.unlabeled_qty + v_s_before.in_stock_qty + v_s_before.boxed_qty) THEN
    RAISE EXCEPTION 'physical invariant broken after pick';
  END IF;
  -- 피킹 전(예약 2개가 잡힌 상태) 가용 = U+I-(R+2) · 피킹 후 = (U-1)+I-(R+1) → 같아야 한다
  IF greatest(0, v_s.unlabeled_qty + v_s.in_stock_qty - v_s.reserved_qty) <> greatest(0, v_s_before.unlabeled_qty + v_s_before.in_stock_qty - (v_s_before.reserved_qty + 2)) THEN
    RAISE EXCEPTION 'available invariant broken after pick';
  END IF;

  -- 6-1) 가격 비교 조회 (fc_serial_lookup)
  v_look := public.fc_serial_lookup(v_serial);
  IF coalesce((v_look->>'ok')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'lookup failed: %', v_look; END IF;
  IF (v_look->'price'->>'purchase_price')::numeric <> 30000 OR (v_look->'price'->>'current_price')::numeric <> 35000
     OR (v_look->'price'->>'diff')::numeric <> 5000 OR (v_look->'price'->>'direction') <> 'UP' THEN
    RAISE EXCEPTION 'price compare wrong: %', v_look->'price';
  END IF;
  IF (v_look->'order'->>'order_id') <> v_order1 OR (v_look->'order'->>'buyer_name') <> '스모크구매자1'
     OR (v_look->'order'->>'member_id') <> 'smoke_member_1' OR (v_look->'order'->>'receiver_name') <> '스모크수령인1'
     OR (v_look->'order'->>'ordered_at') IS NULL THEN
    RAISE EXCEPTION 'lookup order wrong: %', v_look->'order';
  END IF;
  IF (v_look->'serial'->>'status') <> 'RESERVED' OR (v_look->'serial'->>'display_name') IS NULL THEN
    RAISE EXCEPTION 'lookup serial wrong: %', v_look->'serial';
  END IF;

  -- 7) 스캔 취소 → PREPRINTED 복원 (스냅샷 삭제 · 재고 원복)
  v_res := public.fc_pick_unscan(v_order1, NULL, v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'unscan failed: %', v_res; END IF;
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_ser.status <> 'PREPRINTED' OR v_ser.sold_order_id IS NOT NULL OR v_ser.sold_price IS NOT NULL
     OR v_ser.sold_at IS NOT NULL OR v_ser.sold_buyer_name IS NOT NULL OR v_ser.sold_member_id IS NOT NULL
     OR v_ser.sold_receiver_name IS NOT NULL OR v_ser.sold_order_item_id IS NOT NULL THEN
    RAISE EXCEPTION 'unscan did not restore PREPRINTED: %', row_to_json(v_ser);
  END IF;
  IF (SELECT to_status FROM public.fc_serial_events WHERE serial_no = v_serial AND event_type = 'UNSCAN' ORDER BY id DESC LIMIT 1) <> 'PREPRINTED' THEN
    RAISE EXCEPTION 'unscan event target wrong';
  END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.unlabeled_qty <> v_s_before.unlabeled_qty OR v_s.boxed_qty <> v_s_before.boxed_qty
     OR v_s.reserved_qty <> v_s_before.reserved_qty + 2 OR v_s.in_stock_qty <> v_s_before.in_stock_qty THEN
    RAISE EXCEPTION 'stock after unscan mismatch: %', row_to_json(v_s);
  END IF;

  -- 8) 다시 피킹 → unpick_requested 회수 확인 → PREPRINTED 복원 → 두 개 피킹 → PICKED
  v_res := public.fc_pick_scan(v_order1, v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 're-pick failed: %', v_res; END IF;
  IF (SELECT stage FROM public.fc_orders WHERE order_id = v_order1) <> 'PICKING' THEN RAISE EXCEPTION 'stage should be PICKING'; END IF;
  UPDATE public.fc_pick_serials SET unpick_requested = true WHERE serial_no = v_serial AND released_at IS NULL;
  v_res := public.fc_pick_unpick_confirm(v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR NOT coalesce((v_res->>'preprinted')::boolean, false) THEN
    RAISE EXCEPTION 'unpick confirm failed: %', v_res;
  END IF;
  IF (SELECT status FROM public.fc_serials WHERE serial_no = v_serial) <> 'PREPRINTED' THEN RAISE EXCEPTION 'unpick confirm did not restore PREPRINTED'; END IF;

  v_res := public.fc_pick_scan(v_order1, v_serial);
  v_res := public.fc_pick_scan(v_order1, v_serial2);
  IF NOT coalesce((v_res->>'all_done')::boolean, false) OR (SELECT stage FROM public.fc_orders WHERE order_id = v_order1) <> 'PICKED' THEN
    RAISE EXCEPTION 'order1 not PICKED: %', v_res;
  END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.unlabeled_qty <> v_s_before.unlabeled_qty - 2 OR v_s.boxed_qty <> 2 OR v_s.reserved_qty <> v_s_before.reserved_qty THEN
    RAISE EXCEPTION 'stock after 2 picks mismatch: %', row_to_json(v_s);
  END IF;

  -- 9) 무송장 출고 완료 → SHIPPED · boxed 0 · physical -2
  v_res := public.fc_order_manual_ship(v_order1);
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'manual ship failed: %', v_res; END IF;
  IF (SELECT count(*) FROM public.fc_serials WHERE serial_no IN (v_serial, v_serial2) AND status = 'SHIPPED' AND shipped_at IS NOT NULL AND last_order_id = v_order1) <> 2 THEN
    RAISE EXCEPTION 'serials not shipped';
  END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.unlabeled_qty <> v_s_before.unlabeled_qty - 2 OR v_s.boxed_qty <> 0 OR v_s.in_stock_qty <> v_s_before.in_stock_qty THEN
    RAISE EXCEPTION 'stock after ship mismatch: %', row_to_json(v_s);
  END IF;
  IF v_s.unlabeled_qty + v_s.in_stock_qty + v_s.boxed_qty <> v_s_before.unlabeled_qty + v_s_before.in_stock_qty + v_s_before.boxed_qty - 2 THEN
    RAISE EXCEPTION 'physical after ship should be -2';
  END IF;

  -- 9-1) 출고 후 조회: 당시 구매가 유지 · 출고일시 · 구매자
  v_look := public.fc_serial_lookup(v_serial);
  IF (v_look->'serial'->>'status') <> 'SHIPPED' OR (v_look->'serial'->>'shipped_at') IS NULL
     OR (v_look->'price'->>'purchase_price')::numeric <> 30000 OR (v_look->'price'->>'direction') <> 'UP' THEN
    RAISE EXCEPTION 'shipped lookup wrong: %', v_look;
  END IF;

  -- 10) 반품 도착 → 양품 복귀 (RETURNED → IN_STOCK, in_stock_qty +1)
  INSERT INTO public.fc_return_queue (store_id, source, order_id, order_item_id, sku, product_name, qty, serial_no, status)
  VALUES ('FIXCON_CAFE24', 'MANUAL_SCAN', v_order1, v_oi1, v_sku, 'smoke', 1, v_serial, 'OPEN')
  RETURNING id INTO v_queue_id;
  v_res := public.fc_return_arrive(v_queue_id, v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR (SELECT status FROM public.fc_serials WHERE serial_no = v_serial) <> 'RETURNED' THEN
    RAISE EXCEPTION 'return arrive failed: %', v_res;
  END IF;
  v_res := public.fc_return_inspect(v_queue_id, 'GOOD', 'smoke 반품 양품');
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR (SELECT status FROM public.fc_serials WHERE serial_no = v_serial) <> 'IN_STOCK' THEN
    RAISE EXCEPTION 'return inspect failed: %', v_res;
  END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.in_stock_qty <> v_s_before.in_stock_qty + 1 OR v_s.unlabeled_qty <> v_s_before.unlabeled_qty - 2 THEN
    RAISE EXCEPTION 'stock after return GOOD mismatch: %', row_to_json(v_s);
  END IF;

  -- 11) 반품 복귀한 시리얼(이제 IN_STOCK)을 order3으로 다시 피킹 → 일반 IN_STOCK 경로(preprinted=false)
  v_res := public.fc_reserve_order(v_order3);
  v_res := public.fc_pick_scan(v_order3, v_serial);
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR coalesce((v_res->>'preprinted')::boolean, true) THEN
    RAISE EXCEPTION 'repick returned serial should use normal IN_STOCK path: %', v_res;
  END IF;
  IF (v_look IS NULL) THEN NULL; END IF;
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_ser.sold_price <> 28000 OR v_ser.sold_order_id <> v_order3 THEN RAISE EXCEPTION 'repick snapshot wrong: %', row_to_json(v_ser); END IF;
  v_res := public.fc_pick_unscan(v_order3, NULL, v_serial);
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_ser.status <> 'IN_STOCK' OR v_ser.sold_price IS NOT NULL THEN RAISE EXCEPTION 'normal unscan failed: %', row_to_json(v_ser); END IF;
  SELECT * INTO v_s FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_s.in_stock_qty <> v_s_before.in_stock_qty + 1 OR v_s.boxed_qty <> 0 THEN RAISE EXCEPTION 'stock after normal unscan mismatch: %', row_to_json(v_s); END IF;

  -- 12) 취소 확인(FULL) — PREPRINTED 피킹분 복원
  v_res := public.fc_reserve_order(v_order2);
  v_res := public.fc_pick_scan(v_order2, v_serial3);
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'order2 pick failed: %', v_res; END IF;
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial3;
  IF v_ser.sold_price <> 31500 THEN RAISE EXCEPTION 'sold_price should sum option_price (31000+500): %', v_ser.sold_price; END IF;
  v_res := public.fc_apply_order_state(v_order2, 'C40', true, false);
  IF coalesce(v_res->>'action', '') <> 'CANCELED' OR NOT coalesce((v_res->>'cancel_unacked')::boolean, false) THEN
    RAISE EXCEPTION 'apply state cancel failed: %', v_res;
  END IF;
  v_res := public.fc_cancel_ack(v_order2);
  IF coalesce(v_res->>'action', '') <> 'ACKED' OR (v_res->>'cancel_kind') <> 'FULL' OR (v_res->>'released_serials')::int <> 1 THEN
    RAISE EXCEPTION 'cancel ack failed: %', v_res;
  END IF;
  SELECT * INTO v_ser FROM public.fc_serials WHERE serial_no = v_serial3;
  IF v_ser.status <> 'PREPRINTED' OR v_ser.sold_order_id IS NOT NULL OR v_ser.sold_price IS NOT NULL THEN
    RAISE EXCEPTION 'cancel ack did not restore PREPRINTED: %', row_to_json(v_ser);
  END IF;

  -- 13) in_stock 버킷 폴백: unlabeled_qty = 0 인 품목의 PREPRINTED 피킹 → in_stock 에서 1 차감
  v_res := public.fc_preprint_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_in, 'qty', 1)), 'ILABEL880', 1, 'smoke 예비(in_stock)', 'smoke-pp-2');
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'preprint for in_stock sku failed: %', v_res; END IF;
  SELECT serial_no INTO v_serial_in FROM public.fc_serials WHERE sku = v_sku_in AND status = 'PREPRINTED' ORDER BY serial_no DESC LIMIT 1;

  INSERT INTO public.fc_orders (order_id, store_id, member_id, buyer_name, receiver_name, ordered_at, paid, stage, cafe24_status, total_qty)
  VALUES ('SMOKE-007-ORDER-4', 'FIXCON_CAFE24', 'smoke_member_4', '스모크구매자4', '스모크수령인4', now(), 'T', 'NEW', 'N20', 1);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, cafe24_variant_code, product_name, option_name, ordered_qty, item_status, unit_price, option_price)
  SELECT 'SMOKE-007-ORDER-4-01', 'SMOKE-007-ORDER-4', v_sku_in, i.cafe24_variant_code, i.product_name, i.option_name, 1, 'PENDING', 25000, 0 FROM public.fc_items i WHERE i.sku = v_sku_in;
  v_res := public.fc_reserve_order('SMOKE-007-ORDER-4');
  v_res := public.fc_pick_scan('SMOKE-007-ORDER-4', v_serial_in);
  IF NOT coalesce((v_res->>'ok')::boolean, false) OR NOT coalesce((v_res->>'preprinted')::boolean, false) THEN
    RAISE EXCEPTION 'in_stock bucket preprinted pick failed: %', v_res;
  END IF;
  IF (SELECT payload->>'bucket' FROM public.fc_serial_events WHERE serial_no = v_serial_in AND event_type = 'PICK_SCANNED' ORDER BY id DESC LIMIT 1) <> 'in_stock' THEN
    RAISE EXCEPTION 'bucket should be in_stock';
  END IF;
  SELECT * INTO v_si FROM public.fc_item_stock WHERE sku = v_sku_in;
  IF v_si.in_stock_qty <> v_si_before.in_stock_qty - 1 OR v_si.boxed_qty <> 1 OR v_si.unlabeled_qty <> v_si_before.unlabeled_qty
     OR v_si.reserved_qty <> v_si_before.reserved_qty THEN
    RAISE EXCEPTION 'in_stock bucket pick stock mismatch: %', row_to_json(v_si);
  END IF;
  IF v_si.unlabeled_qty + v_si.in_stock_qty + v_si.boxed_qty <> v_si_before.unlabeled_qty + v_si_before.in_stock_qty + v_si_before.boxed_qty THEN
    RAISE EXCEPTION 'physical invariant broken (in_stock bucket)';
  END IF;
  -- 피킹 전(예약 1개) 가용 = U+I-(R+1) · 피킹 후 = U+(I-1)-R → 같아야 한다
  IF greatest(0, v_si.unlabeled_qty + v_si.in_stock_qty - v_si.reserved_qty) <> greatest(0, v_si_before.unlabeled_qty + v_si_before.in_stock_qty - (v_si_before.reserved_qty + 1)) THEN
    RAISE EXCEPTION 'available invariant broken (in_stock bucket)';
  END IF;
  v_res := public.fc_pick_unscan('SMOKE-007-ORDER-4', NULL, v_serial_in);
  SELECT * INTO v_si FROM public.fc_item_stock WHERE sku = v_sku_in;
  -- 복원 후: 창고 in_stock 원복 · 예약은 주문4가 살아 있으므로 before+1
  IF v_si.in_stock_qty <> v_si_before.in_stock_qty OR v_si.boxed_qty <> 0 OR v_si.reserved_qty <> v_si_before.reserved_qty + 1 THEN
    RAISE EXCEPTION 'in_stock bucket restore mismatch: %', row_to_json(v_si);
  END IF;

  -- 13-1) 미판매 시리얼 조회(주문 이력 없음): 예비 PREPRINTED · 일반 IN_STOCK 둘 다 오류 없이
  v_look := public.fc_serial_lookup(v_serial_in);
  IF coalesce((v_look->>'ok')::boolean, false) IS NOT TRUE OR (v_look->'order') <> 'null'::jsonb
     OR (v_look->'price'->>'purchase_price') IS NOT NULL OR (v_look->'price'->>'current_price')::numeric <> 25000
     OR (v_look->'price'->>'direction') <> 'UNKNOWN' OR (v_look->'serial'->>'status') <> 'PREPRINTED' THEN
    RAISE EXCEPTION 'unused PREPRINTED lookup wrong: %', v_look;
  END IF;
  v_res := public.fc_return_scan(v_serial_in);
  IF coalesce((v_res->>'ok')::boolean, false) IS NOT TRUE OR (v_res->'queue') <> 'null'::jsonb THEN
    RAISE EXCEPTION 'return scan on unused PREPRINTED wrong: %', v_res;
  END IF;
  SELECT serial_no INTO v_any FROM public.fc_serials WHERE status = 'IN_STOCK' AND origin <> 'PREPRINTED' ORDER BY serial_no LIMIT 1;
  v_look := public.fc_serial_lookup(v_any);
  IF coalesce((v_look->>'ok')::boolean, false) IS NOT TRUE OR (v_look->'order') <> 'null'::jsonb
     OR (v_look->'price'->>'current_price') IS NULL THEN
    RAISE EXCEPTION 'IN_STOCK no-order lookup wrong: %', v_look;
  END IF;
  v_res := public.fc_return_scan(v_any);
  IF coalesce((v_res->>'ok')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'return scan IN_STOCK wrong: %', v_res; END IF;

  -- 14) 존재하지 않는 고유번호 · 잘못된 형식
  v_res := public.fc_serial_lookup('FC999999994');
  IF coalesce((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'unknown serial should fail'; END IF;
  v_res := public.fc_serial_lookup('NOT-A-SERIAL');
  IF coalesce(v_res->>'error', '') <> 'bad_serial' THEN RAISE EXCEPTION 'bad serial expected: %', v_res; END IF;

  RAISE NOTICE 'PREPRINTED/PRICE SMOKE OK (batch %)', v_batch_id;
END $$;

ROLLBACK;
