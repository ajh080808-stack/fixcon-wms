-- fixcon-wms 004 v2 운영 보강 스모크 테스트
--   수동 확인 · 수령인 자동 짝짓기(해제/재묶임 방지/수동 재짝짓기/검수 초기화) · 취소 확인(전체/부분)
-- 실행: psql ... -f tests/test_v2_ops_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
-- 시리얼 시퀀스(nextval)는 롤백되지 않아 번호에 빈칸이 조금 생긴다(재사용 없음 · 무해).
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_sku text;
  v_serial text;
  v_ship bigint;
  v_ship2 bigint;
  v_ship3 bigint;
  v_ship4 bigint;
  v_counter int;
  v_row record;
  v_key text;
  v_key2 text;
  v_legacy_unacked int;
  v_tmp int;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 0) 레거시 취소 4건은 cancel_ack_at 백필되어 경고가 뜨지 않는다
  SELECT count(*) INTO v_legacy_unacked FROM public.fc_orders
   WHERE close_reason = 'LEGACY_CANCELED' AND cancel_ack_at IS NULL;
  IF v_legacy_unacked <> 0 THEN
    RAISE EXCEPTION 'legacy canceled orders must be acked already: %', v_legacy_unacked;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.fc_orders WHERE close_reason = 'LEGACY_CANCELED' AND cancel_kind = 'FULL') THEN
    RAISE EXCEPTION 'legacy canceled orders were not backfilled cancel_kind=FULL';
  END IF;

  -- 1) 정규화·수령인 키 (v2.8: 정규화 수령인 이름만 — 배송방법·연락처·주소 무관)
  v_key := public.fc_recipient_pair_key('양평-이지씨엔에스(김용훈)', '010-3036-8186', '경기 양평군 양평읍 중앙로167번길 31-2 이지씨엔에스');
  v_key2 := public.fc_recipient_pair_key('양평 이지씨엔에스 (김용훈)', '01030368186', '경기양평군 양평읍 중앙로167번길 31-2 이지씨엔에스');
  IF v_key IS NULL OR v_key <> v_key2 THEN
    RAISE EXCEPTION 'pair key normalize mismatch: % <> %', v_key, v_key2;
  END IF;
  -- v2.8: 연락처·주소가 달라도 정규화 수령인 이름이 같으면 같은 키
  IF public.fc_recipient_pair_key('양평-이지씨엔에스(김용훈)', '01030368186', '서울 강남구 다른길 1') <> v_key THEN
    RAISE EXCEPTION 'same name with different address must share pair key (v2.8 name-only)';
  END IF;
  IF public.fc_recipient_pair_key('양평-이지씨엔에스(김용훈)', '', '') <> v_key THEN
    RAISE EXCEPTION 'same name without phone/address must share pair key (v2.8 name-only)';
  END IF;
  IF public.fc_recipient_pair_key('다른수령인', '01030368186', '경기 양평군 양평읍 중앙로167번길 31-2 이지씨엔에스') = v_key THEN
    RAISE EXCEPTION 'different receiver name must not share pair key';
  END IF;
  IF public.fc_recipient_pair_key('  ', '01030368186', '경기 양평군 양평읍 중앙로167번길 31-2') IS NOT NULL
     OR public.fc_recipient_pair_key('', '', '') IS NOT NULL THEN
    RAISE EXCEPTION 'empty receiver name must not produce a key';
  END IF;
  RAISE NOTICE 'pair key ok: %', v_key;

  -- 권한(GRANT): 수동 확인·취소 확인·자동 재스캔은 authenticated, 내부 함수는 service_role
  IF NOT has_function_privilege('authenticated', 'public.fc_manual_pick_item(text,text,integer)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_manual_pick_item';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_manual_pick_order(text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_manual_pick_order';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_cancel_ack(text,text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_cancel_ack';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_auto_pair_order(text)', 'execute') THEN
    RAISE EXCEPTION 'fc_auto_pair_order must be internal';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_apply_order_state(text,text,boolean,boolean)', 'execute') THEN
    RAISE EXCEPTION 'fc_apply_order_state must be service_role only';
  END IF;

  SELECT sku INTO v_sku FROM public.v_fc_item_stock WHERE available_qty > 20 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL THEN
    RAISE EXCEPTION 'no stock item to test with';
  END IF;

  -- 2) 수동 확인(+1 / -1 / 전체 수동 확인) ------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                shipping_memo, ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-V2-1', 'FIXCON_CAFE24', '테스트수령인A', '010-1111-2222', '경기 고양시 일산동구 테스트로 1', '', now(), 'T', false, 2, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-V2-2', 'FIXCON_CAFE24', '테스트수령인A', '01011112222', '경기 고양시 일산동구 테스트로 1', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-V2-3', 'FIXCON_CAFE24', '테스트수령인A', '010 1111 2222', '경기 고양시 일산동구 테스트로 1', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-V2-4', 'FIXCON_CAFE24', '테스트수령인B', '01011112222', '경기 고양시 일산동구 테스트로 1', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-V2-5', 'FIXCON_CAFE24', '테스트N22', '01099998888', '서울 마포구 보류로 5', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-V2-6', 'FIXCON_CAFE24', '테스트취소', '01077776666', '부산 해운대구 취소로 6', '', now(), 'T', true, 1, 'ROGEN', '0004', '로젠택배');

  UPDATE public.fc_orders SET stage = 'CANCELED', cancel_kind = 'FULL', cancel_sig = 'FULL', cancel_ack_at = now(), cancel_ack_by = 'smoke'
   WHERE order_id = 'SMOKE-V2-6';
  UPDATE public.fc_orders SET cafe24_status = 'N22' WHERE order_id = 'SMOKE-V2-5';

  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, option_name, ordered_qty, item_status, cafe24_variant_code)
  VALUES ('SMOKE-V2-1-1', 'SMOKE-V2-1', v_sku, '테스트품목', '', 2, 'RESERVED', 'X'),
         ('SMOKE-V2-2-1', 'SMOKE-V2-2', v_sku, '테스트품목', '', 1, 'RESERVED', 'X'),
         ('SMOKE-V2-3-1', 'SMOKE-V2-3', v_sku, '테스트품목', '', 1, 'RESERVED', 'X'),
         ('SMOKE-V2-4-1', 'SMOKE-V2-4', v_sku, '테스트품목', '', 1, 'RESERVED', 'X'),
         ('SMOKE-V2-5-1', 'SMOKE-V2-5', v_sku, '테스트품목', '', 1, 'RESERVED', 'X'),
         ('SMOKE-V2-6-1', 'SMOKE-V2-6', v_sku, '테스트품목', '', 1, 'CANCELED', 'X');

  -- 수동으로 올린 수량이 없으면 -1 은 nothing_to_undo
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', -1);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'nothing_to_undo' THEN
    RAISE EXCEPTION 'undo without manual qty should fail: %', v_res;
  END IF;
  -- +1 수동 확인
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', 1);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'picked_qty')::int <> 1 OR (v_res->>'manual_picked_qty')::int <> 1
     OR (v_res->>'all_done')::boolean OR (v_res->>'stage') <> 'PICKING' THEN
    RAISE EXCEPTION 'manual +1 failed: %', v_res;
  END IF;
  -- -1 수동 확인 취소 → picked_qty · manual_picked_qty 함께 되돌아간다
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', -1);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'picked_qty')::int <> 0 OR (v_res->>'manual_picked_qty')::int <> 0 THEN
    RAISE EXCEPTION 'manual undo failed: %', v_res;
  END IF;
  SELECT picked_qty, manual_picked_qty, boxed_qty INTO v_row FROM public.fc_order_items WHERE order_item_id = 'SMOKE-V2-1-1';
  IF v_row.picked_qty <> 0 OR v_row.manual_picked_qty <> 0 OR v_row.boxed_qty <> 0 THEN
    RAISE EXCEPTION 'manual undo did not sync: %', v_row;
  END IF;
  SELECT stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-1';
  IF v_row.stage <> 'PICKING' THEN RAISE EXCEPTION 'stage after undo should be PICKING: %', v_row.stage; END IF;

  -- 다시 +1 → 전량 충족 시 PICKED
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', 1);
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', 1);
  IF NOT (v_res->>'all_done')::boolean OR (v_res->>'stage') <> 'PICKED' THEN
    RAISE EXCEPTION 'manual complete failed: %', v_res;
  END IF;
  SELECT stage, picked_at INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-1';
  IF v_row.stage <> 'PICKED' OR v_row.picked_at IS NULL THEN
    RAISE EXCEPTION 'order not PICKED: %', v_row;
  END IF;
  -- 과수동은 거절
  v_res := public.fc_manual_pick_item('SMOKE-V2-1', 'SMOKE-V2-1-1', 1);
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'over manual pick accepted: %', v_res; END IF;
  -- 시리얼은 지어내지 않는다
  SELECT count(*) INTO v_counter FROM public.fc_pick_serials WHERE order_id = 'SMOKE-V2-1';
  IF v_counter <> 0 THEN RAISE EXCEPTION 'manual pick must not create serials: %', v_counter; END IF;
  -- 첫 주문 혼자일 때는 자동 묶음 없음
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders so WHERE so.order_id = 'SMOKE-V2-1' AND so.removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'single order should not be grouped'; END IF;
  RAISE NOTICE 'manual +1 ok';

  -- 3) 전체 수동 확인 + 수령인 자동 짝짓기 --------------------------------
  v_res := public.fc_manual_pick_order('SMOKE-V2-2');
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'all_done')::boolean OR (v_res->>'stage') <> 'PICKED' THEN
    RAISE EXCEPTION 'manual order failed: %', v_res;
  END IF;
  SELECT s.shipment_id, s.pair_mode, s.auto_pair_key INTO v_row
    FROM public.fc_shipment_orders so
    JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-V2-2' AND so.removed_at IS NULL;
  IF v_row.shipment_id IS NULL THEN RAISE EXCEPTION 'auto pair did not group SMOKE-V2-2'; END IF;
  v_ship := v_row.shipment_id;
  IF v_row.pair_mode <> 'AUTO' OR v_row.auto_pair_key IS NULL THEN
    RAISE EXCEPTION 'auto group flags wrong: %', v_row;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 2 THEN RAISE EXCEPTION 'auto group should have 2 orders, got %', v_counter; END IF;

  -- 세 번째 같은 수령인 주문 → 기존 AUTO 묶음에 편입
  v_res := public.fc_manual_pick_order('SMOKE-V2-3');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship AND removed_at IS NULL;
  IF v_counter <> 3 THEN RAISE EXCEPTION 'third order should merge into auto group, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-V2-3' AND removed_at IS NULL AND shipment_id <> v_ship;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'third order linked elsewhere'; END IF;

  -- 다른 수령인(같은 연락처·주소)은 절대 묶이지 않는다
  v_res := public.fc_manual_pick_order('SMOKE-V2-4');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id = 'SMOKE-V2-4' AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'different receiver name was auto grouped'; END IF;
  RAISE NOTICE 'auto pair by recipient ok: group=%', v_ship;

  -- 4) N22 보류 · 취소 주문은 수동 확인도 차단 ---------------------------------
  v_res := public.fc_manual_pick_order('SMOKE-V2-5');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'held' THEN RAISE EXCEPTION 'N22 order allowed manual pick: %', v_res; END IF;
  v_res := public.fc_manual_pick_item('SMOKE-V2-5', 'SMOKE-V2-5-1', 1);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'held' THEN RAISE EXCEPTION 'N22 order allowed manual item pick: %', v_res; END IF;
  v_res := public.fc_manual_pick_order('SMOKE-V2-6');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'canceled' THEN RAISE EXCEPTION 'canceled order allowed manual pick: %', v_res; END IF;
  RAISE NOTICE 'N22/canceled block ok';

  -- 5) 짝짓기 해제 → auto_pair_opt_out → 재자동묶임 방지 → 수동 재짝짓기 ---------
  v_res := public.fc_unpair_shipment(v_ship);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'unpair failed: %', v_res; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_orders WHERE order_id IN ('SMOKE-V2-1','SMOKE-V2-2','SMOKE-V2-3') AND auto_pair_opt_out;
  IF v_counter <> 3 THEN RAISE EXCEPTION 'unpair must set auto_pair_opt_out on all 3 orders, got %', v_counter; END IF;

  v_res := public.fc_auto_pair_all();
  IF (v_res->>'linked')::int <> 0 THEN
    RAISE EXCEPTION 'opt-out orders were auto-paired again: %', v_res;
  END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE order_id IN ('SMOKE-V2-1','SMOKE-V2-2','SMOKE-V2-3') AND removed_at IS NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'opt-out orders got relinked'; END IF;

  -- 수동 재짝짓기 → MANUAL 묶음
  v_res := public.fc_pair_orders(ARRAY['SMOKE-V2-1','SMOKE-V2-2']);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'manual pair failed: %', v_res; END IF;
  v_ship2 := (v_res->>'shipment_id')::bigint;
  SELECT pair_mode, auto_pair_key INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship2;
  IF v_row.pair_mode <> 'MANUAL' THEN RAISE EXCEPTION 'manual pair should be MANUAL: %', v_row; END IF;

  -- 수동 짝짓기로 AUTO 묶음에 주문을 넣으면 MANUAL 로 전환
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, total_qty, carrier_kind)
  VALUES ('SMOKE-V2-C1', 'FIXCON_CAFE24', '테스트수령인C', '010-3333-4444', '대전 서구 테스트로 3', now(), 'T', false, 1, 'ROGEN'),
         ('SMOKE-V2-C2', 'FIXCON_CAFE24', '테스트수령인C', '01033334444', '대전 서구 테스트로 3', now(), 'T', false, 1, 'ROGEN');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-V2-C1-1', 'SMOKE-V2-C1', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-V2-C2-1', 'SMOKE-V2-C2', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-V2-C1');
  PERFORM public.fc_manual_pick_order('SMOKE-V2-C2');
  SELECT s.shipment_id, s.pair_mode INTO v_row FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-V2-C1' AND so.removed_at IS NULL;
  IF v_row.shipment_id IS NULL OR v_row.pair_mode <> 'AUTO' THEN RAISE EXCEPTION 'C auto group failed %', v_row; END IF;
  v_ship3 := v_row.shipment_id;
  -- 다른 수령인 주문을 같은 묶음으로 수동 편입 → MANUAL 로 전환
  v_res := public.fc_pair_orders(ARRAY['SMOKE-V2-C1','SMOKE-V2-4']);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'manual merge failed: %', v_res; END IF;
  SELECT pair_mode INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship3;
  IF v_row.pair_mode <> 'MANUAL' THEN RAISE EXCEPTION 'manual merge must switch pair_mode to MANUAL: %', v_row; END IF;
  RAISE NOTICE 'unpair opt-out / manual re-pair ok';

  -- 6) 2차 검수 중 자동 편입 → 검수 초기화 -------------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, total_qty, carrier_kind)
  VALUES ('SMOKE-V2-D1', 'FIXCON_CAFE24', '테스트수령인D', '010-5555-6666', '광주 북구 테스트로 4', now(), 'T', false, 1, 'ROGEN'),
         ('SMOKE-V2-D2', 'FIXCON_CAFE24', '테스트수령인D', '01055556666', '광주 북구 테스트로 4', now(), 'T', false, 1, 'ROGEN'),
         ('SMOKE-V2-D3', 'FIXCON_CAFE24', '테스트수령인D', '01055556666', '광주 북구 테스트로 4', now(), 'T', false, 1, 'ROGEN');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-V2-D1-1', 'SMOKE-V2-D1', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-V2-D2-1', 'SMOKE-V2-D2', v_sku, '테스트품목', 1, 'RESERVED'),
         ('SMOKE-V2-D3-1', 'SMOKE-V2-D3', v_sku, '테스트품목', 1, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-V2-D1');
  PERFORM public.fc_manual_pick_order('SMOKE-V2-D2');
  SELECT s.shipment_id INTO v_ship4 FROM public.fc_shipment_orders so JOIN public.fc_shipments s ON s.shipment_id = so.shipment_id
   WHERE so.order_id = 'SMOKE-V2-D1' AND so.removed_at IS NULL;
  IF v_ship4 IS NULL THEN RAISE EXCEPTION 'D auto group not created'; END IF;
  v_res := public.fc_set_tracking(v_ship4, '990000000016');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'set tracking failed %', v_res; END IF;
  v_res := public.fc_verify_order_in_shipment('990000000016', 'SMOKE-V2-D1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'verified_count')::int <> 1 THEN RAISE EXCEPTION 'verify 1/2 failed %', v_res; END IF;
  -- 새 주문 D3 편입 → 검수 초기화
  v_res := public.fc_manual_pick_order('SMOKE-V2-D3');
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship4 AND removed_at IS NULL;
  IF v_counter <> 3 THEN RAISE EXCEPTION 'D3 should merge into verified-in-progress group, got %', v_counter; END IF;
  SELECT count(*) INTO v_counter FROM public.fc_shipment_orders WHERE shipment_id = v_ship4 AND removed_at IS NULL AND verified_at IS NOT NULL;
  IF v_counter <> 0 THEN RAISE EXCEPTION 'verification must be reset after auto merge, % rows still verified', v_counter; END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship4;
  IF v_row.status <> 'OPEN' THEN RAISE EXCEPTION 'shipment should be OPEN after reset: %', v_row.status; END IF;
  RAISE NOTICE 'auto merge verification reset ok';

  -- 7) 부분 취소 → 경고 → [취소 확인] → 초과분 정리 후 계속 진행 ------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, total_qty, carrier_kind)
  VALUES ('SMOKE-V2-P1', 'FIXCON_CAFE24', '테스트부분취소', '010-8888-7777', '인천 미추홀구 테스트로 7', now(), 'T', false, 2, 'ROGEN'),
         ('SMOKE-V2-P2', 'FIXCON_CAFE24', '테스트부분취소2', '010-8888-7778', '인천 미추홀구 테스트로 8', now(), 'T', false, 3, 'ROGEN');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-V2-P1-1', 'SMOKE-V2-P1', v_sku, '테스트품목', 2, 'RESERVED'),
         ('SMOKE-V2-P2-1', 'SMOKE-V2-P2', v_sku, '테스트품목', 3, 'RESERVED');
  PERFORM public.fc_manual_pick_item('SMOKE-V2-P1', 'SMOKE-V2-P1-1', 1);
  -- 카페24에서 1개 부분 취소 반영됨
  UPDATE public.fc_order_items SET canceled_qty = 1 WHERE order_item_id = 'SMOKE-V2-P1-1';
  v_res := public.fc_apply_order_state('SMOKE-V2-P1', 'N20', false, false);
  IF (v_res->>'action') <> 'PARTIAL_CANCEL' OR (v_res->>'cancel_kind') <> 'PARTIAL' THEN
    RAISE EXCEPTION 'partial cancel not detected: %', v_res;
  END IF;
  SELECT cancel_kind, cancel_ack_at, cancel_from_stage, cancel_sig INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-P1';
  IF v_row.cancel_kind <> 'PARTIAL' OR v_row.cancel_ack_at IS NOT NULL OR v_row.cancel_from_stage <> 'PICKING' OR v_row.cancel_sig IS NULL THEN
    RAISE EXCEPTION 'partial cancel flags wrong: %', v_row;
  END IF;
  -- 같은 폴링이 반복돼도 확인 전 상태 유지
  v_res := public.fc_apply_order_state('SMOKE-V2-P1', 'N20', false, false);
  IF (v_res->>'action') <> 'PARTIAL_CANCEL_PENDING' THEN RAISE EXCEPTION 'repeat partial cancel: %', v_res; END IF;
  -- 취소 확인 → 초과 없음(필요 1, 피킹 1) → PICKED
  v_res := public.fc_cancel_ack('SMOKE-V2-P1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACKED' OR (v_res->>'stage') <> 'PICKED' THEN
    RAISE EXCEPTION 'partial cancel ack failed: %', v_res;
  END IF;
  SELECT cancel_ack_at, cancel_ack_by, stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-P1';
  IF v_row.cancel_ack_at IS NULL OR v_row.cancel_ack_by IS NULL OR v_row.stage <> 'PICKED' THEN
    RAISE EXCEPTION 'partial ack not recorded: %', v_row;
  END IF;
  -- 다시 폴링해도 확인 상태는 유지(경고 재등장 안 함)
  v_res := public.fc_apply_order_state('SMOKE-V2-P1', 'N20', false, false);
  IF (v_res->>'action') <> 'ACTIVE' THEN RAISE EXCEPTION 'acked partial cancel reopened: %', v_res; END IF;
  SELECT cancel_ack_at INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-P1';
  IF v_row.cancel_ack_at IS NULL THEN RAISE EXCEPTION 'ack cleared by repeat poll'; END IF;

  -- 초과 피킹이 있는 부분 취소: 3개 수동 확인 후 2개 취소 → 초과 2개 정리
  v_res := public.fc_manual_pick_order('SMOKE-V2-P2');
  UPDATE public.fc_order_items SET canceled_qty = 2 WHERE order_item_id = 'SMOKE-V2-P2-1';
  v_res := public.fc_apply_order_state('SMOKE-V2-P2', 'N20', false, false);
  IF (v_res->>'action') <> 'PARTIAL_CANCEL' THEN RAISE EXCEPTION 'P2 partial cancel not detected: %', v_res; END IF;
  -- 부분 취소 전에 이미 PICKED 였으므로 cancel_from_stage 는 PICKED
  SELECT cancel_from_stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-P2';
  IF v_row.cancel_from_stage <> 'PICKED' THEN RAISE EXCEPTION 'P2 cancel_from_stage should be PICKED: %', v_row.cancel_from_stage; END IF;
  v_res := public.fc_cancel_ack('SMOKE-V2-P2');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'cleared_manual')::int <> 2 THEN
    RAISE EXCEPTION 'P2 ack excess cleanup wrong: %', v_res;
  END IF;
  SELECT picked_qty, manual_picked_qty INTO v_row FROM public.fc_order_items WHERE order_item_id = 'SMOKE-V2-P2-1';
  IF v_row.picked_qty <> 1 OR v_row.manual_picked_qty <> 1 THEN
    RAISE EXCEPTION 'P2 picked qty should be 1/1 after cleanup: %', v_row;
  END IF;
  SELECT stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-P2';
  IF v_row.stage <> 'PICKED' THEN RAISE EXCEPTION 'P2 stage after ack should be PICKED: %', v_row.stage; END IF;
  RAISE NOTICE 'partial cancel ack ok';

  -- 8) 전체 취소(수동 확인분) → 경고 → [취소 확인] → 정리 ----------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, total_qty, carrier_kind)
  VALUES ('SMOKE-V2-F1', 'FIXCON_CAFE24', '테스트전체취소', '010-2222-3333', '대구 중구 테스트로 9', now(), 'T', false, 2, 'ROGEN');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-V2-F1-1', 'SMOKE-V2-F1', v_sku, '테스트품목', 2, 'RESERVED');
  PERFORM public.fc_manual_pick_order('SMOKE-V2-F1');
  UPDATE public.fc_order_items SET canceled_qty = 2, item_status = 'CANCELED' WHERE order_item_id = 'SMOKE-V2-F1-1';
  v_res := public.fc_apply_order_state('SMOKE-V2-F1', 'C40', true, false);
  IF (v_res->>'action') <> 'CANCELED' OR NOT (v_res->>'cancel_unacked')::boolean THEN
    RAISE EXCEPTION 'full cancel not warned: %', v_res;
  END IF;
  SELECT stage, cancel_kind, cancel_ack_at, cancel_from_stage INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-F1';
  IF v_row.stage <> 'CANCELED' OR v_row.cancel_kind <> 'FULL' OR v_row.cancel_ack_at IS NOT NULL OR v_row.cancel_from_stage <> 'PICKED' THEN
    RAISE EXCEPTION 'full cancel flags wrong: %', v_row;
  END IF;
  -- 폴러 반복 호출에도 확인 전 유지
  v_res := public.fc_apply_order_state('SMOKE-V2-F1', 'C40', true, false);
  IF NOT (v_res->>'cancel_unacked')::boolean THEN RAISE EXCEPTION 'full cancel repeat lost warning: %', v_res; END IF;
  v_res := public.fc_cancel_ack('SMOKE-V2-F1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACKED' OR (v_res->>'cleared_manual')::int <> 2 THEN
    RAISE EXCEPTION 'full cancel ack wrong: %', v_res;
  END IF;
  SELECT picked_qty, manual_picked_qty, boxed_qty, reserved_qty INTO v_row FROM public.fc_order_items WHERE order_item_id = 'SMOKE-V2-F1-1';
  IF v_row.picked_qty <> 0 OR v_row.manual_picked_qty <> 0 OR v_row.boxed_qty <> 0 THEN
    RAISE EXCEPTION 'full cancel ack did not clear picking: %', v_row;
  END IF;
  SELECT cancel_ack_at, cancel_ack_by INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-V2-F1';
  IF v_row.cancel_ack_at IS NULL OR v_row.cancel_ack_by IS NULL THEN RAISE EXCEPTION 'full ack not recorded'; END IF;
  -- 다시 폴링해도 확인이 풀리지 않는다
  v_res := public.fc_apply_order_state('SMOKE-V2-F1', 'C40', true, false);
  IF (v_res->>'cancel_unacked')::boolean THEN RAISE EXCEPTION 'acked full cancel reopened: %', v_res; END IF;

  -- 9) 시리얼로 스캔한 전체 취소 → [취소 확인] 시 시리얼이 창고재고로 복귀 -------------
  v_res := public.fc_receive_and_generate(v_sku, 1, 'smoke v2 cancel');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'receive failed: %', v_res; END IF;
  v_serial := v_res->'serials'->>0;
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, total_qty, carrier_kind)
  VALUES ('SMOKE-V2-F2', 'FIXCON_CAFE24', '테스트시리얼취소', '010-4444-5555', '울산 남구 테스트로 10', now(), 'T', false, 1, 'ROGEN');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-V2-F2-1', 'SMOKE-V2-F2', v_sku, '테스트품목', 1, 'RESERVED');
  v_res := public.fc_pick_scan('SMOKE-V2-F2', v_serial);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'stage') <> 'PICKED' THEN RAISE EXCEPTION 'serial pick scan failed: %', v_res; END IF;
  SELECT status INTO v_row FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_row.status <> 'RESERVED' THEN RAISE EXCEPTION 'serial not RESERVED after pick: %', v_row.status; END IF;
  SELECT in_stock_qty, boxed_qty INTO v_row FROM public.fc_item_stock WHERE sku = v_sku;
  v_tmp := v_row.boxed_qty;
  UPDATE public.fc_order_items SET canceled_qty = 1, item_status = 'CANCELED' WHERE order_item_id = 'SMOKE-V2-F2-1';
  v_res := public.fc_apply_order_state('SMOKE-V2-F2', 'C40', true, false);
  IF NOT (v_res->>'cancel_unacked')::boolean THEN RAISE EXCEPTION 'serial full cancel not warned: %', v_res; END IF;
  v_res := public.fc_cancel_ack('SMOKE-V2-F2');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'released_serials')::int <> 1 THEN
    RAISE EXCEPTION 'serial cancel ack wrong: %', v_res;
  END IF;
  SELECT status INTO v_row FROM public.fc_serials WHERE serial_no = v_serial;
  IF v_row.status <> 'IN_STOCK' THEN RAISE EXCEPTION 'serial should return to IN_STOCK: %', v_row.status; END IF;
  SELECT boxed_qty INTO v_counter FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_counter <> v_tmp - 1 THEN
    RAISE EXCEPTION 'boxed_qty should drop by 1 after cancel ack: before % after %', v_tmp, v_counter;
  END IF;
  RAISE NOTICE 'full cancel ack ok';

  RAISE NOTICE 'ALL V2 OPS SMOKE TESTS PASSED';
END $$;

ROLLBACK;
