-- fixcon-wms 010 v2.9.6 스모크 테스트 — 입금 전(paid <> 'T') 주문 모든 노출·알림·행동 차단
--   실행: psql ... -f tests/test_v2_unpaid_hidden_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
--   검증:
--     ① paid='F' 새 주문 → 상태 반영 없음(UNPAID) · 재고 예약 0 · 자동 짝짓기 0 · 모든 행동 거부
--     ② paid='F' 주문 취소 → cancel_ack_at is not null · cancel_ack_by='system:unpaid_cancel' · cancel_unacked false
--        (취소 배너·탭 배지·경고음 0건: 미확인 취소 조회 0건)
--     ③ 피킹·시리얼·묶음·송장·인쇄 흔적이 있는 입금 전 취소 → 자동 확인하지 않고 보호(확인 대기 유지)
--     ④ paid='F' → 나중에 paid='T' → 정상 ACTIVE(NEW) 로 올라옴(예약 1) → 그 뒤 취소는 정상 취소 알림(cancel_ack_at null)
--     ⑤ 입금 전 주문을 묶음에 넣어도 검수(unpaid)·재계산(0건 → VOIDED) 대상에서 제외
--     ⑥ RLS: authenticated 로 fc_orders 를 조회하면 입금 전 주문은 0건(직접 조회·실시간 모두 차단)
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_sku text;
  v_r0 int;
  v_r1 int;
  v_cnt int;
  v_row record;
  v_ship bigint;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  SELECT sku INTO v_sku FROM public.v_fc_item_stock
   WHERE (unlabeled_qty + in_stock_qty) - reserved_qty > 5 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL THEN RAISE EXCEPTION 'no available stock item for smoke'; END IF;
  SELECT reserved_qty INTO v_r0 FROM public.fc_item_stock WHERE sku = v_sku;

  -- 1) paid='F' 신규 주문 → UNPAID · 예약 0 · 모든 행동 거부 ------------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-010-U1', 'FIXCON_CAFE24', '입금전수령인가', '010-9100-0001', '서울 종로구 U로 1',
          now(), 'F', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-010-U1-1', 'SMOKE-010-U1', v_sku, '테스트품목', 1, 'PENDING');

  v_res := public.fc_apply_order_state('SMOKE-010-U1', 'N20', false, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'UNPAID' THEN
    RAISE EXCEPTION 'unpaid new order must return UNPAID: %', v_res;
  END IF;
  SELECT stage, cancel_kind, cancel_ack_at, paid INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-010-U1';
  IF v_row.stage <> 'NEW' OR v_row.cancel_kind IS NOT NULL OR v_row.cancel_ack_at IS NOT NULL THEN
    RAISE EXCEPTION 'unpaid new order must stay NEW without cancel: %', v_row;
  END IF;
  SELECT reserved_qty INTO v_r1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_r1 <> v_r0 THEN RAISE EXCEPTION 'unpaid order must not reserve stock: % -> %', v_r0, v_r1; END IF;
  SELECT reserved_qty INTO v_cnt FROM public.fc_order_items WHERE order_item_id = 'SMOKE-010-U1-1';
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'unpaid item reserved_qty must be 0: %', v_cnt; END IF;

  -- 모든 입금 전 행동 거부
  v_res := public.fc_pick_open_order('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'pick_open must reject unpaid: %', v_res; END IF;
  v_res := public.fc_pick_scan('SMOKE-010-U1', 'FC000000001');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'pick_scan must reject unpaid: %', v_res; END IF;
  v_res := public.fc_manual_pick_order('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'manual_pick_order must reject unpaid: %', v_res; END IF;
  v_res := public.fc_manual_pick_item('SMOKE-010-U1', 'SMOKE-010-U1-1', 1);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'manual_pick_item must reject unpaid: %', v_res; END IF;
  v_res := public.fc_pick_unscan('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'pick_unscan must reject unpaid: %', v_res; END IF;
  v_res := public.fc_mark_order_printed('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'mark_printed must reject unpaid: %', v_res; END IF;
  v_res := public.fc_ensure_order_shipment('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'ensure_shipment must reject unpaid: %', v_res; END IF;
  v_res := public.fc_order_ready_no_tracking('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'order_ready_no_tracking must reject unpaid: %', v_res; END IF;
  v_res := public.fc_order_manual_ship('SMOKE-010-U1');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN RAISE EXCEPTION 'order_manual_ship must reject unpaid: %', v_res; END IF;
  v_res := public.fc_create_or_attach_box('SMOKE-010-U1');
  IF NOT coalesce((v_res->>'skipped')::boolean, false) OR (v_res->>'reason') <> 'not_paid_or_canceled' THEN
    RAISE EXCEPTION 'create_or_attach_box must skip unpaid: %', v_res;
  END IF;
  v_res := public.fc_reserve_order('SMOKE-010-U1');
  IF NOT coalesce((v_res->>'skipped')::boolean, false) OR (v_res->>'reason') <> 'not_paid_or_canceled' THEN
    RAISE EXCEPTION 'reserve_order must skip unpaid: %', v_res;
  END IF;

  -- 자동 짝짓기 0건 — 입금 전 주문 두 장을 억지로 PICKED 로 바꿔도 묶이지 않는다
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-010-U4', 'FIXCON_CAFE24', '자동짝짓기수령인', '010-9100-0004', '대구 수성구 U로 4', now(), 'F', false, 1, 'ROGEN', '0004', '로젠택배'),
         ('SMOKE-010-U4B', 'FIXCON_CAFE24', '자동짝짓기수령인', '010-9100-0005', '대구 수성구 U로 4', now(), 'F', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-010-U4-1', 'SMOKE-010-U4', v_sku, '테스트품목', 1, 'PENDING'),
         ('SMOKE-010-U4B-1', 'SMOKE-010-U4B', v_sku, '테스트품목', 1, 'PENDING');
  UPDATE public.fc_orders SET stage = 'PICKED' WHERE order_id IN ('SMOKE-010-U4', 'SMOKE-010-U4B');
  v_res := public.fc_auto_pair_order('SMOKE-010-U4');
  IF coalesce(v_res->>'action', '') <> 'SKIP' THEN RAISE EXCEPTION 'auto_pair_order must SKIP unpaid: %', v_res; END IF;
  PERFORM public.fc_auto_pair_all();
  SELECT count(*) INTO v_cnt FROM public.fc_shipment_orders WHERE order_id IN ('SMOKE-010-U4', 'SMOKE-010-U4B');
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'unpaid orders must not be auto-paired: %', v_cnt; END IF;
  v_res := public.fc_pair_orders(ARRAY['SMOKE-010-U4', 'SMOKE-010-U4B']);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'not_eligible' THEN
    RAISE EXCEPTION 'pair_orders must reject unpaid: %', v_res;
  END IF;

  -- 2) paid='F' 취소 → 자동 확인(system:unpaid_cancel) · 취소 배너·배지·경고음 0건 -------------------
  v_res := public.fc_apply_order_state('SMOKE-010-U1', 'C00', true, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'CANCELED' OR coalesce((v_res->>'cancel_unacked')::boolean, true) THEN
    RAISE EXCEPTION 'unpaid cancel must be auto-acked (cancel_unacked false): %', v_res;
  END IF;
  SELECT canceled, stage, cancel_kind, cancel_ack_at, cancel_ack_by INTO v_row
    FROM public.fc_orders WHERE order_id = 'SMOKE-010-U1';
  IF NOT v_row.canceled OR v_row.stage <> 'CANCELED' OR v_row.cancel_kind <> 'FULL'
     OR v_row.cancel_ack_at IS NULL OR v_row.cancel_ack_by <> 'system:unpaid_cancel' THEN
    RAISE EXCEPTION 'unpaid cancel auto-ack fields wrong: %', v_row;
  END IF;
  -- 프런트 취소 확인 대기 조회(paid='T' · cancel_kind not null · cancel_ack_at null) — 입금 전은 0건
  SELECT count(*) INTO v_cnt FROM public.fc_orders
   WHERE order_id = 'SMOKE-010-U1' AND upper(coalesce(paid, '')) = 'T'
     AND cancel_kind IS NOT NULL AND cancel_ack_at IS NULL;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'unpaid cancel must not show banner: %', v_cnt; END IF;
  -- 입금 전 미확인 취소 전체 0건(백필 확인)
  SELECT count(*) INTO v_cnt FROM public.fc_orders
   WHERE upper(coalesce(paid, '')) <> 'T' AND cancel_kind IS NOT NULL AND cancel_ack_at IS NULL;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'unpaid pending cancels must be 0 after backfill: %', v_cnt; END IF;
  -- 재호출 멱등
  v_res := public.fc_apply_order_state('SMOKE-010-U1', 'C00', true, false);
  IF coalesce((v_res->>'cancel_unacked')::boolean, true) THEN
    RAISE EXCEPTION 'unpaid cancel re-apply must stay acked: %', v_res;
  END IF;

  -- 3) 흔적 있는 입금 전 취소는 보호 — 자동 확인하지 않는다 --------------------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name,
                                printed_at, print_count)
  VALUES ('SMOKE-010-U2', 'FIXCON_CAFE24', '인쇄흔적수령인', '010-9100-0002', '부산 남구 U로 2',
          now(), 'F', false, 1, 'ROGEN', '0004', '로젠택배', now(), 1);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-010-U2-1', 'SMOKE-010-U2', v_sku, '테스트품목', 1, 'PENDING');
  v_res := public.fc_apply_order_state('SMOKE-010-U2', 'C00', true, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'CANCELED' OR NOT coalesce((v_res->>'cancel_unacked')::boolean, false) THEN
    RAISE EXCEPTION 'traced unpaid cancel must stay unacked (protected): %', v_res;
  END IF;
  SELECT cancel_ack_at, cancel_ack_by INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-010-U2';
  IF v_row.cancel_ack_at IS NOT NULL OR v_row.cancel_ack_by IS NOT NULL THEN
    RAISE EXCEPTION 'traced unpaid cancel must not be auto-acked: %', v_row;
  END IF;

  -- 4) paid='F' → 나중에 paid='T' → 정상 NEW · 그 뒤 취소는 정상 취소 알림 -------------------------
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name)
  VALUES ('SMOKE-010-U3', 'FIXCON_CAFE24', '입금후수령인다', '010-9100-0003', '광주 북구 U로 3',
          now(), 'F', false, 1, 'ROGEN', '0004', '로젠택배');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-010-U3-1', 'SMOKE-010-U3', v_sku, '테스트품목', 1, 'PENDING');
  v_res := public.fc_apply_order_state('SMOKE-010-U3', 'N20', false, false);
  IF (v_res->>'action') <> 'UNPAID' THEN RAISE EXCEPTION 'U3 initial must be UNPAID: %', v_res; END IF;
  SELECT reserved_qty INTO v_cnt FROM public.fc_order_items WHERE order_item_id = 'SMOKE-010-U3-1';
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'U3 unpaid must not reserve: %', v_cnt; END IF;

  -- 카페24 입금 완료 반영(poller upsert 와 동일: paid='T', paid_at)
  UPDATE public.fc_orders SET paid = 'T', paid_at = now() WHERE order_id = 'SMOKE-010-U3';
  v_res := public.fc_apply_order_state('SMOKE-010-U3', 'N20', false, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACTIVE' OR (v_res->>'stage') <> 'NEW' THEN
    RAISE EXCEPTION 'paid later must become ACTIVE/NEW: %', v_res;
  END IF;
  SELECT reserved_qty INTO v_cnt FROM public.fc_order_items WHERE order_item_id = 'SMOKE-010-U3-1';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'paid later must reserve 1, got %', v_cnt; END IF;
  SELECT reserved_qty INTO v_r1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_r1 <> v_r0 + 1 THEN RAISE EXCEPTION 'stock reserved must +1 after payment: % -> %', v_r0, v_r1; END IF;
  -- 신규 주문 알림 조회(신규·피킹 탭 / 새 주문 감지)에 뜬다
  SELECT count(*) INTO v_cnt FROM public.fc_orders
   WHERE order_id = 'SMOKE-010-U3' AND stage IN ('NEW', 'PICKING')
     AND upper(coalesce(paid, '')) = 'T' AND canceled = false;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'paid-later order must show in new list: %', v_cnt; END IF;

  -- 입금 후 취소 → 정상 취소 알림(cancel_ack_at null · cancel_unacked true)
  -- (카페24 취소 반영과 동일하게 품목 canceled_qty 를 먼저 채운다)
  UPDATE public.fc_order_items SET canceled_qty = ordered_qty WHERE order_item_id = 'SMOKE-010-U3-1';
  v_res := public.fc_apply_order_state('SMOKE-010-U3', 'C00', true, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'CANCELED' OR NOT coalesce((v_res->>'cancel_unacked')::boolean, false) THEN
    RAISE EXCEPTION 'paid cancel must be unacked (normal alert): %', v_res;
  END IF;
  SELECT cancel_kind, cancel_ack_at, cancel_ack_by INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-010-U3';
  IF v_row.cancel_kind <> 'FULL' OR v_row.cancel_ack_at IS NOT NULL OR v_row.cancel_ack_by IS NOT NULL THEN
    RAISE EXCEPTION 'paid cancel must wait for human ack: %', v_row;
  END IF;
  -- 취소 확인 [취소 확인] 버튼 → 정상 확인
  v_res := public.fc_cancel_ack('SMOKE-010-U3', 'FULL');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACKED' THEN
    RAISE EXCEPTION 'cancel_ack failed for paid canceled order: %', v_res;
  END IF;
  SELECT reserved_qty INTO v_r1 FROM public.fc_item_stock WHERE sku = v_sku;
  IF v_r1 <> v_r0 THEN RAISE EXCEPTION 'reserved stock must be released after cancel: % -> %', v_r0, v_r1; END IF;

  -- 5) 입금 전 주문이 묶음에 있다면: 검수 거부 · 재계산은 0건으로 보고 VOIDED ------------------------
  INSERT INTO public.fc_shipments (store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id,
                                   recipient_name, recipient_phone, recipient_address, tracking_no, wave_date, created_by, source)
  VALUES ('FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', 'SMOKE-010-U4', '자동짝짓기수령인',
          '010-9100-0004', '대구 수성구 U로 4', '990000000999', (now() at time zone 'Asia/Seoul')::date, 'smoke:test', 'V2')
  RETURNING shipment_id INTO v_ship;
  INSERT INTO public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
  VALUES (v_ship, 'SMOKE-010-U4', 'PAIRED', 'smoke:test');
  v_res := public.fc_verify_order_in_shipment('990000000999', 'SMOKE-010-U4');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unpaid' THEN
    RAISE EXCEPTION 'verify_order_in_shipment must reject unpaid: %', v_res;
  END IF;
  v_res := public.fc_recompute_shipment(v_ship);
  IF coalesce((v_res->>'total')::int, -1) <> 0 OR (v_res->>'status') <> 'VOIDED' THEN
    RAISE EXCEPTION 'recompute must ignore unpaid orders (total 0, VOIDED): %', v_res;
  END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship;
  IF v_row.status <> 'VOIDED' THEN RAISE EXCEPTION 'shipment with only unpaid must be VOIDED, got %', v_row.status; END IF;

  RAISE NOTICE 'V2.9.6 UNPAID HIDDEN SMOKE PART1 PASSED';
END $$;

-- 6) RLS — authenticated 로 조회하면 입금 전 주문은 0건, 입금완료 주문은 그대로 보인다 -------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f', 'role', 'authenticated')::text, true);
DO $$
DECLARE
  v_cnt int;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE order_id IN ('SMOKE-010-U1', 'SMOKE-010-U2', 'SMOKE-010-U4');
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'RLS must hide unpaid synthetic orders from authenticated, got %', v_cnt; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE upper(coalesce(paid, '')) <> 'T';
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'RLS must hide all unpaid orders from authenticated, got %', v_cnt; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE order_id = 'SMOKE-010-U3';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'RLS must keep paid orders visible, got %', v_cnt; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders;
  IF v_cnt <= 0 THEN RAISE EXCEPTION 'RLS must keep paid orders visible'; END IF;
  RAISE NOTICE 'V2.9.6 UNPAID HIDDEN SMOKE PART2 (RLS) PASSED — visible paid orders=%', v_cnt;
END $$;
RESET ROLE;

ROLLBACK;
