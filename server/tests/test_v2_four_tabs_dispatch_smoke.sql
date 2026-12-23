-- fixcon-wms 009 v2.9 스모크 테스트 — 4탭 상태 머신 · 무송장 포장 완료(READY_NO_TRACKING) · 출고 방식 선택 · 출고 완료
--   실행: psql ... -f tests/test_v2_four_tabs_dispatch_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
--   검증:
--     ① 새 RPC 권한(authenticated 실행 가능) · 내부 함수 차단
--     ② [무송장 포장 완료] 묶음: OPEN/PACKED → READY_NO_TRACKING · 주문 stage READY_NO_TRACKING · 추적번호 note 보존 · 링크 유지
--        · 재고/시리얼 원장 무변경(아직 출고 아님)
--     ③ 발송 대기에서 [출고 완료]: 출고 방식 필수·기록(handoff_method/at/by/note) · 주문 SHIPPED/MANUAL_NO_TRACKING
--        · 묶음 MANUAL_SHIPPED · 링크 유지 · 재고 차감 · 재호출 멱등
--     ④ 단건 [무송장 포장 완료] (활성 묶음 없음) → 단건 묶음 생성 READY_NO_TRACKING → 출고 완료(퀵배송 + 메모)
--     ⑤ READY_NO_TRACKING 에서 [상품 포장으로 되돌리기] · [+ 주문 추가 합치기] · [이 주문 빼기] · 송장 입력 시 검수 초기화
--     ⑥ READY_NO_TRACKING 에서 취소 확인 대기 → 출고 완료 차단 · [취소 확인] 후 남은 주문은 상품 포장(OPEN/PICKED)으로 복귀
--     ⑦ 2차 검수 완료(PACKED) 묶음은 발송 대기 · READY_NO_TRACKING 은 발송처리 잡(fc_dispatch_job_create) 대상에서 제외
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_sku text;
  v_ship bigint;
  v_ship_s bigint;
  v_ship_c bigint;
  v_ship_t bigint;
  v_row record;
  v_counter int;
  v_u0 int;
  v_u1 int;
  v_u2 int;
  v_u3 int;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 1) 권한 -----------------------------------------------------------------------
  IF NOT has_function_privilege('authenticated', 'public.fc_shipment_ready_no_tracking(bigint)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_shipment_ready_no_tracking';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_order_ready_no_tracking(text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_order_ready_no_tracking';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_shipment_outbound(bigint,text,text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_shipment_outbound';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_recompute_shipment(bigint)', 'execute') THEN
    RAISE EXCEPTION 'fc_recompute_shipment must stay internal';
  END IF;

  SELECT sku INTO v_sku FROM public.v_fc_item_stock WHERE unlabeled_qty > 30 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL THEN RAISE EXCEPTION 'no unlabeled stock item to test with'; END IF;
  SELECT unlabeled_qty INTO v_u0 FROM public.fc_item_stock WHERE sku = v_sku;

  -- 2) 이름 같은 2장 자동 묶음 → [무송장 포장 완료] ------------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES
    ('SMOKE-009-A1', 'FIXCON_CAFE24', '포장수령인가', '010-9000-0001', '서울 강남구 P로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
    ('SMOKE-009-A2', 'FIXCON_CAFE24', '포장수령인가', '010-9000-0002', '부산 해운대구 Q로 2', now(), 'T', false, 1, 'QUICK', '', '퀵배송');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-009-A1-1', 'SMOKE-009-A1', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-009-A2-1', 'SMOKE-009-A2', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-009-A1');
  PERFORM public.fc_manual_pick_order('SMOKE-009-A2');
  SELECT s.shipment_id INTO v_ship
    FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-009-A1' AND so.removed_at IS NULL;
  IF v_ship IS NULL THEN RAISE EXCEPTION 'A group not auto-created'; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'expected 2 orders in A group, got %', v_counter; END IF;

  -- 송장을 미리 넣어 두고 무송장 포장 완료 → old_tracking 보존 · 비움
  v_res := public.fc_set_tracking(v_ship, '990000000099');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'set tracking failed: %', v_res; END IF;

  v_res := public.fc_shipment_ready_no_tracking(v_ship);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'READY_NO_TRACKING'
     OR (v_res->>'count')::int <> 2 OR (v_res->>'tracking_cleared') <> '990000000099' THEN
    RAISE EXCEPTION 'ready_no_tracking result wrong: %', v_res;
  END IF;
  SELECT status, tracking_no, packed_at, verified_at, handoff_method INTO v_row
    FROM public.fc_shipments WHERE shipment_id = v_ship;
  IF v_row.status <> 'READY_NO_TRACKING' OR v_row.tracking_no IS NOT NULL
     OR v_row.packed_at IS NULL OR v_row.verified_at IS NULL OR v_row.handoff_method IS NOT NULL THEN
    RAISE EXCEPTION 'shipment flags wrong after ready_no_tracking: %', v_row;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-009-A1','SMOKE-009-A2') AND stage = 'READY_NO_TRACKING' AND close_reason IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'orders must be READY_NO_TRACKING (not shipped), got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'links must stay 2 after ready_no_tracking, got %', v_counter; END IF;
  -- 재고·품목은 그대로 (아직 출고 아님)
  SELECT unlabeled_qty INTO v_u1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_u1 <> v_u0 THEN RAISE EXCEPTION 'ready_no_tracking must not change stock: % -> %', v_u0, v_u1; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_order_items
   WHERE order_id IN ('SMOKE-009-A1','SMOKE-009-A2') AND item_status = 'SHIPPED';
  IF v_counter <> 0 THEN RAISE EXCEPTION 'items must not be SHIPPED before outbound'; END IF;
  -- 재호출 멱등
  v_res := public.fc_shipment_ready_no_tracking(v_ship);
  IF NOT (v_res->>'ok')::boolean OR NOT coalesce((v_res->>'already')::boolean, false) THEN
    RAISE EXCEPTION 'second ready_no_tracking must be already: %', v_res;
  END IF;

  -- READY_NO_TRACKING 은 카페24 발송처리 잡 대상이 아니다
  v_res := public.fc_dispatch_job_create(ARRAY[v_ship], 'ready', 'tester', 'MANUAL');
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'READY_NO_TRACKING must not create dispatch job: %', v_res; END IF;

  -- 3) [출고 완료] — 방식 필수 + 기록 + 재고 차감 ---------------------------------------
  v_res := public.fc_shipment_outbound(v_ship, 'BAD', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_request' THEN
    RAISE EXCEPTION 'invalid handoff method must be rejected: %', v_res;
  END IF;

  v_res := public.fc_shipment_outbound(v_ship, 'VISIT', '');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'MANUAL_SHIPPED'
     OR (v_res->>'count')::int <> 2 OR (v_res->>'handoff_method') <> 'VISIT'
     OR (v_res->>'handoff_label') <> '방문 수령' THEN
    RAISE EXCEPTION 'outbound result wrong: %', v_res;
  END IF;
  SELECT status, handoff_method, handoff_at, handoff_by, manual_shipped_at, manual_shipped_by, note INTO v_row
    FROM public.fc_shipments WHERE shipment_id = v_ship;
  IF v_row.status <> 'MANUAL_SHIPPED' OR v_row.handoff_method <> 'VISIT'
     OR v_row.handoff_at IS NULL OR v_row.handoff_by IS NULL
     OR v_row.manual_shipped_at IS NULL OR v_row.manual_shipped_by IS NULL THEN
    RAISE EXCEPTION 'shipment flags wrong after outbound: %', v_row;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-009-A1','SMOKE-009-A2')
     AND stage = 'SHIPPED' AND close_reason = 'MANUAL_NO_TRACKING' AND closed_at IS NOT NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'orders must be SHIPPED after outbound, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'links must stay 2 after outbound, got %', v_counter; END IF;
  SELECT unlabeled_qty INTO v_u1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_u1 <> v_u0 - 2 THEN RAISE EXCEPTION 'outbound stock should drop by 2: % -> %', v_u0, v_u1; END IF;
  -- 재호출 멱등
  v_res := public.fc_shipment_outbound(v_ship, 'QUICK', '');
  IF NOT (v_res->>'ok')::boolean OR NOT coalesce((v_res->>'already')::boolean, false) THEN
    RAISE EXCEPTION 'second outbound should be already: %', v_res;
  END IF;
  SELECT unlabeled_qty INTO v_counter FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_counter <> v_u1 THEN RAISE EXCEPTION 'idempotent outbound changed stock again'; END IF;
  RAISE NOTICE 'group ready_no_tracking -> outbound ok: shipment=%', v_ship;

  -- 4) 단건 [무송장 포장 완료] → 단건 묶음 → 출고 완료(퀵배송+메모) ------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-009-S1', 'FIXCON_CAFE24', '단건포장수령인', '010-9000-0003', '광주 북구 R로 3', now(), 'T', false, 1, 'QUICK', '', '퀵배송');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-009-S1-1', 'SMOKE-009-S1', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-009-S1');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-009-S1' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'single order should have no shipment yet'; END IF;

  v_res := public.fc_order_ready_no_tracking('SMOKE-009-S1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'READY_NO_TRACKING' OR (v_res->>'count')::int <> 1 THEN
    RAISE EXCEPTION 'single ready_no_tracking failed: %', v_res;
  END IF;
  v_ship_s := (v_res->>'shipment_id')::bigint;
  SELECT stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-009-S1';
  IF v_row.stage <> 'READY_NO_TRACKING' THEN RAISE EXCEPTION 'single order stage wrong: %', v_row.stage; END IF;
  SELECT unlabeled_qty INTO v_u2 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_u2 <> v_u1 THEN RAISE EXCEPTION 'single ready_no_tracking must not change stock'; END IF;

  v_res := public.fc_shipment_outbound(v_ship_s, 'QUICK', '기사님 12시 픽업');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'handoff_method') <> 'QUICK' OR (v_res->>'handoff_label') <> '퀵배송' THEN
    RAISE EXCEPTION 'single outbound failed: %', v_res;
  END IF;
  SELECT status, handoff_method, handoff_note, handoff_at INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_s;
  IF v_row.status <> 'MANUAL_SHIPPED' OR v_row.handoff_method <> 'QUICK' OR v_row.handoff_note <> '기사님 12시 픽업' OR v_row.handoff_at IS NULL THEN
    RAISE EXCEPTION 'single shipment flags wrong: %', v_row;
  END IF;
  SELECT unlabeled_qty INTO v_u3 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_u3 <> v_u2 - 1 THEN RAISE EXCEPTION 'single outbound stock wrong: % (expect %)', v_u3, v_u2 - 1; END IF;

  -- 5) READY_NO_TRACKING 에서 되돌리기 · 합치기 · 빼기 · 송장 입력 --------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES
    ('SMOKE-009-B1', 'FIXCON_CAFE24', '되돌림수령인나', '010-9000-0011', '서울 서초구 S로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
    ('SMOKE-009-B2', 'FIXCON_CAFE24', '되돌림수령인나', '010-9000-0012', '서울 서초구 S로 2', now(), 'T', false, 1, 'QUICK', '', '퀵배송'),
    ('SMOKE-009-B3', 'FIXCON_CAFE24', '되돌림수령인나', '010-9000-0013', '서울 서초구 S로 3', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-009-B1-1', 'SMOKE-009-B1', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-009-B2-1', 'SMOKE-009-B2', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-009-B3-1', 'SMOKE-009-B3', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-009-B1');
  PERFORM public.fc_manual_pick_order('SMOKE-009-B2');
  SELECT s.shipment_id INTO v_ship_c
    FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-009-B1' AND so.removed_at IS NULL;
  IF v_ship_c IS NULL THEN RAISE EXCEPTION 'B group not auto-created'; END IF;

  -- 5-1) [상품 포장으로 되돌리기] — READY_NO_TRACKING → OPEN/PICKED
  v_res := public.fc_shipment_ready_no_tracking(v_ship_c);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'READY_NO_TRACKING' THEN
    RAISE EXCEPTION 'B ready_no_tracking failed: %', v_res;
  END IF;
  v_res := public.fc_reopen_packed_shipment(v_ship_c);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'OPEN' THEN
    RAISE EXCEPTION 'reopen from READY_NO_TRACKING failed: %', v_res;
  END IF;
  SELECT status, verified_at INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_c;
  IF v_row.status <> 'OPEN' OR v_row.verified_at IS NOT NULL THEN
    RAISE EXCEPTION 'reopen must reset to OPEN: %', v_row;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-009-B1','SMOKE-009-B2') AND stage = 'PICKED' AND verified_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'reopen must reset orders to PICKED, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship_c AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'reopen must keep links, got %', v_counter; END IF;

  -- 5-2) READY_NO_TRACKING 에 [+ 주문 추가 합치기] → 상품 포장(OPEN/PICKED)으로 내려 전원 재검수
  PERFORM public.fc_shipment_ready_no_tracking(v_ship_c);
  PERFORM public.fc_manual_pick_order('SMOKE-009-B3');   -- 같은 이름 → 자동으로 기존 묶음? READY_NO_TRACKING 이라 자동 편입 없음
  v_res := public.fc_merge_into_shipment(v_ship_c, ARRAY['SMOKE-009-B3']);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'MERGED' OR (v_res->>'added')::int <> 1
     OR (v_res->>'status') <> 'OPEN' THEN
    RAISE EXCEPTION 'merge into READY_NO_TRACKING failed: %', v_res;
  END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_c;
  IF v_row.status <> 'OPEN' THEN RAISE EXCEPTION 'merged target must drop to OPEN: %', v_row.status; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-009-B1','SMOKE-009-B2','SMOKE-009-B3') AND stage = 'PICKED';
  IF v_counter <> 3 THEN RAISE EXCEPTION 'merged group orders must all be PICKED, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship_c AND removed_at IS NULL;
  IF v_counter <> 3 THEN RAISE EXCEPTION 'merged group must have 3 links, got %', v_counter; END IF;

  -- 5-3) READY_NO_TRACKING 에 [이 주문 빼기(분리)] → 뺀 주문 PICKED · 남은 묶음 OPEN/PICKED
  v_res := public.fc_shipment_ready_no_tracking(v_ship_c);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'B2 ready_no_tracking failed: %', v_res; END IF;
  v_res := public.fc_remove_order_from_shipment(v_ship_c, 'SMOKE-009-B3');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'remaining_orders')::int <> 2 OR (v_res->>'shipment_status') <> 'OPEN' THEN
    RAISE EXCEPTION 'split from READY_NO_TRACKING failed: %', v_res;
  END IF;
  SELECT stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-009-B3';
  IF v_row.stage <> 'PICKED' THEN RAISE EXCEPTION 'removed order must be PICKED: %', v_row.stage; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders
   WHERE order_id IN ('SMOKE-009-B1','SMOKE-009-B2') AND stage = 'PICKED' AND verified_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'remaining orders must reset to PICKED, got %', v_counter; END IF;

  -- 5-4) READY_NO_TRACKING 에 송장을 넣으면 검수 초기화(상품 포장 복귀)
  v_res := public.fc_shipment_ready_no_tracking(v_ship_c);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'B3 ready_no_tracking failed: %', v_res; END IF;
  v_res := public.fc_set_tracking(v_ship_c, '990000000111');
  IF NOT (v_res->>'ok')::boolean OR NOT coalesce((v_res->>'reset_verification')::boolean, false)
     OR (v_res->>'status') <> 'OPEN' THEN
    RAISE EXCEPTION 'set_tracking on READY_NO_TRACKING must reset to OPEN: %', v_res;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders WHERE order_id IN ('SMOKE-009-B1','SMOKE-009-B2') AND stage = 'PICKED';
  IF v_counter <> 2 THEN RAISE EXCEPTION 'orders must be PICKED after tracking reset'; END IF;

  -- 6) READY_NO_TRACKING 에서 취소 확인 대기 주문 → 출고 완료 차단 · 취소 확인 후 남은 주문 상품 포장 복귀 ----
  v_res := public.fc_shipment_ready_no_tracking(v_ship_c);   -- (송장 990000000111 → old_tracking 으로 보존 · 비움)
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'tracking_cleared') <> '990000000111' THEN
    RAISE EXCEPTION 'tracking must be cleared when B goes no-tracking: %', v_res;
  END IF;
  UPDATE public.fc_orders
     SET cancel_kind = 'FULL', cancel_sig = 'FULL', cancel_detected_at = now(),
         cancel_from_stage = 'READY_NO_TRACKING', cancel_shipment_id = v_ship_c, cancel_ack_at = NULL, cancel_ack_by = NULL
   WHERE order_id = 'SMOKE-009-B2';
  v_res := public.fc_shipment_outbound(v_ship_c, 'FIXCON', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unacked_cancel_exists' THEN
    RAISE EXCEPTION 'outbound must be blocked by pending cancel: %', v_res;
  END IF;
  v_res := public.fc_cancel_ack('SMOKE-009-B2', 'FULL');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACKED' OR (v_res->>'remaining_orders')::int <> 1 THEN
    RAISE EXCEPTION 'cancel ack on READY_NO_TRACKING failed: %', v_res;
  END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_c;
  IF v_row.status <> 'OPEN' THEN RAISE EXCEPTION 'remaining B group must go back to OPEN(상품 포장), got %', v_row.status; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipments WHERE shipment_id = v_ship_c AND verified_at IS NULL;
  IF v_counter <> 1 THEN RAISE EXCEPTION 'remaining B shipment verification must reset'; END IF;
  SELECT stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-009-B1';
  IF v_row.stage <> 'PICKED' THEN RAISE EXCEPTION 'remaining B1 must be PICKED(상품 포장), got %', v_row.stage; END IF;

  -- 7) 2차 검수 완료(PACKED) 묶음 → 발송 대기 · 발송처리 잡 대상 ---------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-009-T1', 'FIXCON_CAFE24', '검수대기수령인다', '010-9000-0021', '대전 유성구 T로 1', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-009-T1-1', 'SMOKE-009-T1', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-009-T1');
  v_res := public.fc_ensure_order_shipment('SMOKE-009-T1');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'ensure shipment failed: %', v_res; END IF;
  v_ship_t := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_t, '990000000222');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'T set tracking failed: %', v_res; END IF;
  v_res := public.fc_verify_order_in_shipment('990000000222', 'SMOKE-009-T1');
  IF NOT (v_res->>'ok')::boolean OR NOT coalesce((v_res->>'all_verified')::boolean, false) THEN
    RAISE EXCEPTION 'verify T failed: %', v_res;
  END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_t;
  IF v_row.status <> 'PACKED' THEN RAISE EXCEPTION 'verified shipment must be PACKED: %', v_row.status; END IF;
  -- READY_NO_TRACKING 묶음(v_ship_s 는 이미 MANUAL_SHIPPED) 과 별개로 잡 생성 가능
  v_res := public.fc_dispatch_job_create(ARRAY[v_ship_t], 'ready', 'tester', 'MANUAL');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'shipment_count')::int <> 1 THEN
    RAISE EXCEPTION 'PACKED tracked shipment must create dispatch job: %', v_res;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='fc_dispatch_jobs' AND column_name IN ('confirmed_at','confirmed_by')
    HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'fc_dispatch_jobs confirmation columns missing';
  END IF;

  RAISE NOTICE 'ALL V2.9 FOUR TABS / READY_NO_TRACKING / OUTBOUND SMOKE TESTS PASSED';
END $$;

ROLLBACK;
