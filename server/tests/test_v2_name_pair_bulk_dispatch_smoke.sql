-- fixcon-wms 008 v2.8 스모크 테스트 — 이름 기준 자동 짝짓기 · 무송장 묶음 일괄 출고
--   실행: psql ... -f tests/test_v2_name_pair_bulk_dispatch_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
--   검증:
--     ① fc_recipient_pair_key = 정규화 수령인 이름만 (연락처·주소 무관, 빈 이름 null)
--     ② 배송방법 혼합(ROGEN/QUICK/SAME_DAY_ADD/VISIT/FIXCON) 이름 같으면 한 묶음 AUTO
--     ③ 다른 연락처·주소라도 같은 이름이면 묶임 / 다른 이름(같은 연락처·주소)은 안 묶임
--     ④ [짝짓기 해제] → auto_pair_opt_out → 재자동묶임 방지 · 수동 재짝짓기 유지
--     ⑤ 취소 확인 대기 주문은 자동 묶음 제외
--     ⑥ 묶음 상태에서 fc_order_manual_ship → 묶음 전체(5장) 한 번에 MANUAL_SHIPPED · 링크 유지 · 재고 차감
--     ⑦ MANUAL_SHIPPED 묶음: 재계산 스킵 · 짝짓기 해제/송장 입력/검수/분리 차단 · 재호출 멱등
--     ⑧ ROGEN 단건도 무송장 출고 완료 가능(배송방법 무관)
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_sku text;
  v_ship bigint;
  v_ship_c bigint;
  v_key text;
  v_key2 text;
  v_row record;
  v_counter int;
  v_u0 int;
  v_u1 int;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 1) 키 = 정규화 수령인 이름만 ------------------------------------------------
  v_key := public.fc_recipient_pair_key('한솔-모바일(김민수)', '010-1111-2222', '서울 강남구 테스트로 1');
  v_key2 := public.fc_recipient_pair_key(' 한솔 모바일 (김민수) ', '010-9999-8888', '부산 해운대구 다른로 99');
  IF v_key IS NULL OR v_key <> v_key2 OR v_key <> '한솔모바일김민수' THEN
    RAISE EXCEPTION 'name-only pair key mismatch: % <> % (expect 한솔모바일김민수)', v_key, v_key2;
  END IF;
  IF public.fc_recipient_pair_key('다른사람', '010-1111-2222', '서울 강남구 테스트로 1') = v_key THEN
    RAISE EXCEPTION 'different name must not share key';
  END IF;
  IF public.fc_recipient_pair_key('   ', '010-1111-2222', '서울 강남구 테스트로 1') IS NOT NULL THEN
    RAISE EXCEPTION 'blank name must be null key';
  END IF;

  -- 권한: fc_shipment_manual_ship 은 authenticated 사용 가능, 내부 함수는 아님
  IF NOT has_function_privilege('authenticated', 'public.fc_shipment_manual_ship(bigint)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_shipment_manual_ship';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_order_manual_ship(text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_order_manual_ship';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_auto_pair_order(text)', 'execute') THEN
    RAISE EXCEPTION 'fc_auto_pair_order must stay internal';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_recipient_pair_key(text,text,text)', 'execute') THEN
    RAISE EXCEPTION 'fc_recipient_pair_key must stay internal';
  END IF;

  SELECT sku INTO v_sku FROM public.v_fc_item_stock WHERE unlabeled_qty > 30 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL THEN RAISE EXCEPTION 'no unlabeled stock item to test with'; END IF;
  SELECT unlabeled_qty INTO v_u0 FROM public.fc_item_stock WHERE sku = v_sku;

  -- 2) 배송방법 혼합 + 이름 같음(표기만 다름 · 연락처·주소 전부 다름) → 한 묶음 AUTO ----
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES
    ('SMOKE-008-A1', 'FIXCON_CAFE24', '혼합배송 수령인가', '010-1111-0001', '서울 강남구 A로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
    ('SMOKE-008-A2', 'FIXCON_CAFE24', '혼합배송-수령인가', '010-2222-0002', '경기 성남시 B로 2', now(), 'T', false, 1, 'QUICK', '', '퀵배송'),
    ('SMOKE-008-A3', 'FIXCON_CAFE24', ' 혼합배송수령인가 ', '010-3333-0003', '인천 남동구 C로 3', now(), 'T', false, 1, 'SAME_DAY_ADD', '', '당일 추가 주문'),
    ('SMOKE-008-A4', 'FIXCON_CAFE24', '혼합배송수령인가', '010-4444-0004', '대구 수성구 D로 4', now(), 'T', false, 1, 'VISIT', '', '방문 수령'),
    ('SMOKE-008-A5', 'FIXCON_CAFE24', '혼합배송수령인가', '010-5555-0005', '부산 해운대구 E로 5', now(), 'T', false, 1, 'FIXCON', '', '픽스콘'),
    -- 같은 이름이지만 취소 확인 대기 중 → 자동 묶음 제외
    ('SMOKE-008-A6', 'FIXCON_CAFE24', '혼합배송수령인가', '010-6666-0006', '대전 유성구 F로 6', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
    -- 다른 이름(연락처·주소는 A1 과 같음) → 안 묶임
    ('SMOKE-008-B1', 'FIXCON_CAFE24', '다른이름수령인나', '010-1111-0001', '서울 강남구 A로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배');

  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES
    ('SMOKE-008-A1-1', 'SMOKE-008-A1', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-A2-1', 'SMOKE-008-A2', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-A3-1', 'SMOKE-008-A3', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-A4-1', 'SMOKE-008-A4', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-A5-1', 'SMOKE-008-A5', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-A6-1', 'SMOKE-008-A6', v_sku, '테스트품목', 1, 'RESERVED'),
    ('SMOKE-008-B1-1', 'SMOKE-008-B1', v_sku, '테스트품목', 1, 'RESERVED');

  UPDATE public.fc_orders
     SET cancel_kind = 'PARTIAL', cancel_sig = 'SMOKE008', cancel_detected_at = now(), cancel_from_stage = 'NEW'
   WHERE order_id = 'SMOKE-008-A6';

  -- 한 장씩 PICKED 로 만든다(트리거가 자동 짝짓기 실행) — QUICK 주문부터 시작해 배송방법 무관 확인
  PERFORM public.fc_manual_pick_order('SMOKE-008-A2');   -- QUICK 첫 장: 단건(아직 상대 없음)
  PERFORM public.fc_manual_pick_order('SMOKE-008-A1');   -- ROGEN: QUICK 주문과 한 묶음 AUTO 생성
  SELECT s.shipment_id, s.pair_mode, s.auto_pair_key INTO v_row
    FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-008-A1' AND so.removed_at IS NULL;
  IF v_row.shipment_id IS NULL THEN RAISE EXCEPTION 'mixed-carrier auto pair did not group A1/A2'; END IF;
  v_ship := v_row.shipment_id;
  IF v_row.pair_mode <> 'AUTO' OR v_row.auto_pair_key <> '혼합배송수령인가' THEN
    RAISE EXCEPTION 'auto group flags wrong: %', v_row;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'expected 2 orders in auto group, got %', v_counter; END IF;

  -- SAME_DAY_ADD · VISIT · FIXCON 도 같은 이름 → 기존 AUTO 묶음에 편입
  PERFORM public.fc_manual_pick_order('SMOKE-008-A3');
  PERFORM public.fc_manual_pick_order('SMOKE-008-A4');
  PERFORM public.fc_manual_pick_order('SMOKE-008-A5');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'all 5 carrier kinds must merge into one group, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders
   WHERE order_id IN ('SMOKE-008-A1','SMOKE-008-A2','SMOKE-008-A3','SMOKE-008-A4','SMOKE-008-A5')
     AND removed_at IS NULL AND shipment_id = v_ship;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'orders not all in shipment %: %', v_ship, v_counter; END IF;

  -- 취소 확인 대기 A6 은 PICKED 가 돼도 묶이지 않는다
  UPDATE public.fc_orders SET stage = 'PICKED' WHERE order_id = 'SMOKE-008-A6';
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-008-A6' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'pending-cancel order was auto grouped'; END IF;

  -- 다른 이름(같은 연락처·주소)은 안 묶임
  PERFORM public.fc_manual_pick_order('SMOKE-008-B1');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-008-B1' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'different name (same phone/address) was auto grouped'; END IF;
  RAISE NOTICE 'mixed carrier name-only auto pair ok: shipment=%', v_ship;

  -- 3) 취소 확인 대기 주문은 fc_auto_pair_all 스캔에서도 빠진다
  v_res := public.fc_auto_pair_all();
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-008-A6' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'auto_pair_all grouped pending-cancel order: %', v_res; END IF;

  -- 4) 무송장 출고 — 묶음 상태에서 주문 1건 호출하면 묶음 전체가 한 번에 MANUAL_SHIPPED ----------
  v_res := public.fc_set_tracking(v_ship, '990000000077');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'set tracking failed: %', v_res; END IF;

  v_res := public.fc_order_manual_ship('SMOKE-008-A2');   -- QUICK 주문을 눌러도 묶음 전체 5장이 대상
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'mode') <> 'GROUP' OR (v_res->>'count')::int <> 5
     OR (v_res->>'shipment_id')::bigint <> v_ship OR (v_res->>'status') <> 'MANUAL_SHIPPED' THEN
    RAISE EXCEPTION 'group manual ship result wrong: %', v_res;
  END IF;
  IF (v_res->>'tracking_cleared') <> '990000000077' THEN
    RAISE EXCEPTION 'existing tracking must be cleared with record: %', v_res;
  END IF;

  SELECT status, tracking_no, manual_shipped_at, manual_shipped_by, note INTO v_row
    FROM public.fc_shipments WHERE shipment_id = v_ship;
  IF v_row.status <> 'MANUAL_SHIPPED' OR v_row.tracking_no IS NOT NULL
     OR v_row.manual_shipped_at IS NULL OR v_row.manual_shipped_by IS NULL
     OR coalesce(v_row.note, '') NOT LIKE '%old_tracking=990000000077%' THEN
    RAISE EXCEPTION 'shipment not marked MANUAL_SHIPPED cleanly: %', v_row;
  END IF;

  -- 묶음 링크는 풀리지 않는다(5장 그대로)
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'shipment links must stay intact after manual ship, got %', v_counter; END IF;

  -- 5장 모두 SHIPPED · MANUAL_NO_TRACKING · 품목 SHIPPED
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-008-A1','SMOKE-008-A2','SMOKE-008-A3','SMOKE-008-A4','SMOKE-008-A5')
     AND stage = 'SHIPPED' AND close_reason = 'MANUAL_NO_TRACKING' AND closed_at IS NOT NULL;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'all 5 orders must be SHIPPED, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_order_items
   WHERE order_id IN ('SMOKE-008-A1','SMOKE-008-A2','SMOKE-008-A3','SMOKE-008-A4','SMOKE-008-A5')
     AND item_status = 'SHIPPED' AND shipped_qty >= 1;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'all 5 items must be SHIPPED, got %', v_counter; END IF;

  -- 재고: unlabeled 5개 차감(묶음 5장이 각각 정확히 한 번씩)
  SELECT unlabeled_qty INTO v_u1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_u1 <> v_u0 - 5 THEN RAISE EXCEPTION 'stock unlabeled should drop by 5: % -> %', v_u0, v_u1; END IF;

  -- 재호출 멱등
  v_res := public.fc_shipment_manual_ship(v_ship);
  IF NOT (v_res->>'ok')::boolean OR NOT coalesce((v_res->>'already')::boolean, false) THEN
    RAISE EXCEPTION 'second manual ship should be already: %', v_res;
  END IF;
  SELECT unlabeled_qty INTO v_counter FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_counter <> v_u1 THEN RAISE EXCEPTION 'idempotent manual ship changed stock again'; END IF;

  -- MANUAL_SHIPPED 묶음 보호: 재계산 스킵 · 해제/송장/분리/합치기 차단
  v_res := public.fc_recompute_shipment(v_ship);
  IF NOT coalesce((v_res->>'skipped')::boolean, false) OR (v_res->>'status') <> 'MANUAL_SHIPPED' THEN
    RAISE EXCEPTION 'recompute must skip MANUAL_SHIPPED: %', v_res;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 5 THEN RAISE EXCEPTION 'recompute disturbed MANUAL_SHIPPED links: %', v_counter; END IF;

  v_res := public.fc_unpair_shipment(v_ship);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'locked' THEN
    RAISE EXCEPTION 'unpair must be blocked for MANUAL_SHIPPED: %', v_res;
  END IF;
  v_res := public.fc_set_tracking(v_ship, '990000000088');
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'set_tracking allowed on MANUAL_SHIPPED: %', v_res; END IF;
  v_res := public.fc_remove_order_from_shipment(v_ship, 'SMOKE-008-A1');
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'remove order allowed on MANUAL_SHIPPED: %', v_res; END IF;
  v_res := public.fc_merge_into_shipment(v_ship, ARRAY['SMOKE-008-B1']);
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'merge allowed on MANUAL_SHIPPED: %', v_res; END IF;
  RAISE NOTICE 'group manual ship ok: shipment=% 5 orders MANUAL_SHIPPED', v_ship;

  -- 5) ROGEN 단건도 무송장 출고 완료 가능(배송방법 무관) -----------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-008-S1', 'FIXCON_CAFE24', '단건로젠수령인', '010-7777-0007', '광주 북구 G로 7', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-008-S1-1', 'SMOKE-008-S1', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-008-S1');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-008-S1' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'single ROGEN order should not be grouped'; END IF;
  v_res := public.fc_order_manual_ship('SMOKE-008-S1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'mode') <> 'SINGLE' OR (v_res->>'stage') <> 'SHIPPED' THEN
    RAISE EXCEPTION 'ROGEN single manual ship failed: %', v_res;
  END IF;
  SELECT stage, close_reason INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-008-S1';
  IF v_row.stage <> 'SHIPPED' OR v_row.close_reason <> 'MANUAL_NO_TRACKING' THEN
    RAISE EXCEPTION 'ROGEN single order flags wrong: %', v_row;
  END IF;
  SELECT unlabeled_qty INTO v_counter FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_counter <> v_u1 - 1 THEN RAISE EXCEPTION 'single manual ship stock wrong: % (expect %)', v_counter, v_u1 - 1; END IF;

  -- 6) 짝짓기 해제(opt_out) → 재자동묶임 방지 → 수동 재짝짓기 → fc_shipment_manual_ship ----
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES
    ('SMOKE-008-C1', 'FIXCON_CAFE24', '해제수령인다', '010-8888-0001', '서울 서초구 H로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
    ('SMOKE-008-C2', 'FIXCON_CAFE24', '해제수령인다', '010-8888-0002', '서울 서초구 H로 2', now(), 'T', false, 1, 'QUICK', '', '퀵배송');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-008-C1-1', 'SMOKE-008-C1', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-008-C2-1', 'SMOKE-008-C2', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-008-C1');
  PERFORM public.fc_manual_pick_order('SMOKE-008-C2');
  SELECT s.shipment_id INTO v_ship_c FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-008-C1' AND so.removed_at IS NULL;
  IF v_ship_c IS NULL THEN RAISE EXCEPTION 'C auto group not created (QUICK+ROGEN same name)'; END IF;

  v_res := public.fc_unpair_shipment(v_ship_c);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'unpair failed: %', v_res; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders WHERE order_id IN ('SMOKE-008-C1','SMOKE-008-C2') AND auto_pair_opt_out;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'unpair must set opt_out on both, got %', v_counter; END IF;

  v_res := public.fc_auto_pair_all();
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id IN ('SMOKE-008-C1','SMOKE-008-C2') AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'opt-out orders were auto paired again: %', v_res; END IF;

  v_res := public.fc_pair_orders(ARRAY['SMOKE-008-C1','SMOKE-008-C2']);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'manual pair failed: %', v_res; END IF;
  v_ship_c := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_shipment_manual_ship(v_ship_c);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'count')::int <> 2 OR (v_res->>'status') <> 'MANUAL_SHIPPED' THEN
    RAISE EXCEPTION 'fc_shipment_manual_ship direct call failed: %', v_res;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship_c AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'manual ship (MANUAL pair) must keep 2 links, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders WHERE order_id IN ('SMOKE-008-C1','SMOKE-008-C2') AND stage = 'SHIPPED';
  IF v_counter <> 2 THEN RAISE EXCEPTION 'both C orders must be SHIPPED, got %', v_counter; END IF;
  SELECT unlabeled_qty INTO v_counter FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_counter <> v_u1 - 3 THEN RAISE EXCEPTION 'stock after C manual ship wrong: % (expect %)', v_counter, v_u1 - 3; END IF;

  RAISE NOTICE 'ALL V2.8 NAME PAIR / BULK MANUAL SHIP SMOKE TESTS PASSED';
END $$;

ROLLBACK;
