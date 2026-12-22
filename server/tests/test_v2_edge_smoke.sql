-- fixcon-wms 005 v2.4 엣지 보완 스모크 테스트
--   PACKED 송장 합치기·되돌리기·송장 삭제·분리 / 취소 확인(FULL·PARTIAL) / 발송 완료 송장 차단 / 폴러·가드
-- 실행: psql ... -f tests/test_v2_edge_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_sku text;
  v_ship_target bigint;
  v_ship_src bigint;
  v_ship_ab bigint;
  v_ship_pack bigint;
  v_ship_single bigint;
  v_track text := '99000000001';
  v_track2 text := '99000000002';
  v_row record;
  v_cnt int;
  v_unverified int;
  v_raised boolean;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 0) 권한(GRANT) 확인
  IF NOT has_function_privilege('authenticated', 'public.fc_set_tracking(bigint,text)', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_set_tracking'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_clear_tracking(bigint)', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_clear_tracking'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_reopen_packed_shipment(bigint)', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_reopen_packed_shipment'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_merge_into_shipment(bigint,text[])', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_merge_into_shipment'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_remove_order_from_shipment(bigint,text)', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_remove_order_from_shipment'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.fc_cancel_ack(text,text)', 'execute') THEN RAISE EXCEPTION 'authenticated lacks fc_cancel_ack(text,text)'; END IF;
  IF has_function_privilege('authenticated', 'public.fc_shipment_mutable(bigint)', 'execute') THEN RAISE EXCEPTION 'fc_shipment_mutable must be internal'; END IF;
  IF has_function_privilege('authenticated', 'public.fc_shipment_pending_cancel(bigint)', 'execute') THEN RAISE EXCEPTION 'fc_shipment_pending_cancel must be internal'; END IF;

  SELECT sku INTO v_sku FROM public.v_fc_item_stock WHERE available_qty > 50 ORDER BY sku LIMIT 1;
  IF v_sku IS NULL THEN RAISE EXCEPTION 'no stock item to test with'; END IF;

  -- 합성 주문 8건 (전부 PICKED 로 시작 · manual_picked_qty 기록)
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                shipping_memo, ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name, stage, printed_at, cafe24_status, cafe24_checked_at)
  VALUES ('SMOKE-E1', 'FIXCON_CAFE24', '합치기수령인', '010-1000-0001', '경기 고양시 테스트로 101', '', now(), 'T', false, 2, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E2', 'FIXCON_CAFE24', '합치기수령인', '010-1000-0001', '경기 고양시 테스트로 101', '', now(), 'T', false, 2, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E3', 'FIXCON_CAFE24', '합칠주문', '010-1000-0003', '서울 테스트로 103', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E4', 'FIXCON_CAFE24', '부분취소A', '010-1000-0004', '부산 테스트로 104', '', now(), 'T', false, 2, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E5', 'FIXCON_CAFE24', '부분취소B', '010-1000-0005', '대구 테스트로 105', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E6', 'FIXCON_CAFE24', '부족취소A', '010-1000-0006', '인천 테스트로 106', '', now(), 'T', false, 3, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E7', 'FIXCON_CAFE24', '단건취소', '010-1000-0007', '광주 테스트로 107', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour'),
         ('SMOKE-E8', 'FIXCON_CAFE24', '분리대상', '010-1000-0008', '제주 테스트로 108', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배', 'PICKED', now(), 'N20', now() + interval '1 hour');

  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, option_name, ordered_qty, picked_qty, manual_picked_qty, item_status, cafe24_variant_code)
  VALUES ('SMOKE-E1-1', 'SMOKE-E1', v_sku, '테스트품목', '', 2, 2, 2, 'RESERVED', 'X'),
         ('SMOKE-E2-1', 'SMOKE-E2', v_sku, '테스트품목', '', 2, 2, 2, 'RESERVED', 'X'),
         ('SMOKE-E3-1', 'SMOKE-E3', v_sku, '테스트품목', '', 1, 1, 1, 'RESERVED', 'X'),
         ('SMOKE-E4-1', 'SMOKE-E4', v_sku, '테스트품목', '', 2, 2, 2, 'RESERVED', 'X'),
         ('SMOKE-E5-1', 'SMOKE-E5', v_sku, '테스트품목', '', 1, 1, 1, 'RESERVED', 'X'),
         ('SMOKE-E6-1', 'SMOKE-E6', v_sku, '테스트품목', '', 3, 1, 1, 'RESERVED', 'X'),
         ('SMOKE-E7-1', 'SMOKE-E7', v_sku, '테스트품목', '', 1, 1, 1, 'RESERVED', 'X'),
         ('SMOKE-E8-1', 'SMOKE-E8', v_sku, '테스트품목', '', 1, 1, 1, 'RESERVED', 'X');

  -- 1) PACKED 묶음(대상) 만들기: E1 + E2 → 송장 입력 → 둘 다 검수 → PACKED
  v_res := public.fc_pair_orders(ARRAY['SMOKE-E1', 'SMOKE-E2']);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'pair target failed: %', v_res; END IF;
  v_ship_target := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_target, v_track);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'reset_verification')::boolean THEN RAISE EXCEPTION 'set target tracking failed: %', v_res; END IF;
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'all_verified')::boolean THEN RAISE EXCEPTION 'verify E1 failed: %', v_res; END IF;
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'all_verified')::boolean OR (v_res->>'shipment_status') <> 'PACKED' THEN RAISE EXCEPTION 'verify E2 failed: %', v_res; END IF;

  -- 2) [발송 대기] 단건 E3 에 이미 PACKED 묶음 송장을 입력 → tracking_in_mutable_shipment + 대상 정보
  v_res := public.fc_ensure_order_shipment('SMOKE-E3');
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'created')::boolean THEN RAISE EXCEPTION 'ensure E3 failed: %', v_res; END IF;
  v_ship_src := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_src, v_track);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'tracking_in_mutable_shipment' THEN RAISE EXCEPTION 'expected tracking_in_mutable_shipment: %', v_res; END IF;
  IF (v_res->>'shipment_id')::bigint <> v_ship_target OR (v_res->>'target_status') <> 'PACKED' THEN RAISE EXCEPTION 'mutable info wrong: %', v_res; END IF;

  -- 3) 승인 → fc_merge_into_shipment: E1·E2·E3 한 묶음, OPEN/PICKED 전원 재검수, 원래 E3 묶음은 VOIDED
  v_res := public.fc_merge_into_shipment(v_ship_target, ARRAY['SMOKE-E3']);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'added')::int <> 1 OR (v_res->>'status') <> 'OPEN' THEN RAISE EXCEPTION 'merge failed: %', v_res; END IF;
  SELECT count(*), count(*) FILTER (WHERE verified_at IS NULL) INTO v_cnt, v_unverified FROM public.fc_shipment_orders WHERE shipment_id = v_ship_target AND removed_at IS NULL;
  IF v_cnt <> 3 OR v_unverified <> 3 THEN RAISE EXCEPTION 'merged members expected 3 all unverified, got % / %', v_cnt, v_unverified; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE order_id IN ('SMOKE-E1','SMOKE-E2','SMOKE-E3') AND stage = 'PICKED' AND verified_at IS NULL;
  IF v_cnt <> 3 THEN RAISE EXCEPTION 'merged orders must be PICKED/unverified: %', v_cnt; END IF;
  SELECT status, tracking_no INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_target;
  IF v_row.status <> 'OPEN' OR v_row.tracking_no <> v_track THEN RAISE EXCEPTION 'target after merge wrong: %', v_row; END IF;
  SELECT status INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_src;
  IF v_row.status <> 'VOIDED' THEN RAISE EXCEPTION 'source shipment must be VOIDED after merge: %', v_row; END IF;

  -- 4) 검수 패널: 취소 아닌 세 주문 모두 다시 검수 → PACKED → 되돌리기 → OPEN
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E1');
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E3');
  IF (v_res->>'shipment_status') <> 'PACKED' THEN RAISE EXCEPTION 'reverify should PACKED: %', v_res; END IF;
  v_res := public.fc_reopen_packed_shipment(v_ship_target);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'OPEN' OR (v_res->>'tracking_no') <> v_track THEN RAISE EXCEPTION 'reopen failed: %', v_res; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE order_id IN ('SMOKE-E1','SMOKE-E2','SMOKE-E3') AND stage = 'PICKED' AND verified_at IS NULL;
  IF v_cnt <> 3 THEN RAISE EXCEPTION 'reopen must reset all three: %', v_cnt; END IF;

  -- 5) 송장 삭제(미입력으로) → OPEN·tracking null, 링크 유지 → 다시 송장 입력
  v_res := public.fc_clear_tracking(v_ship_target);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'previous_tracking_no') <> v_track THEN RAISE EXCEPTION 'clear tracking failed: %', v_res; END IF;
  SELECT status, tracking_no INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_target;
  IF v_row.status <> 'OPEN' OR v_row.tracking_no IS NOT NULL THEN RAISE EXCEPTION 'clear tracking state wrong: %', v_row; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_shipment_orders WHERE shipment_id = v_ship_target AND removed_at IS NULL;
  IF v_cnt <> 3 THEN RAISE EXCEPTION 'clear tracking must keep links: %', v_cnt; END IF;
  v_res := public.fc_set_tracking(v_ship_target, v_track);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 're-set tracking failed: %', v_res; END IF;
  -- 같은 번호 재입력은 멱등
  v_res := public.fc_set_tracking(v_ship_target, v_track);
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'no_change')::boolean THEN RAISE EXCEPTION 'same tracking should be no_change: %', v_res; END IF;

  -- 6) PACKED 묶음에서 [이 주문 빼기(분리)]: E1·E2 검수 후 E3 분리
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E1');
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E3');
  v_res := public.fc_remove_order_from_shipment(v_ship_target, 'SMOKE-E3');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'shipment_status') <> 'OPEN' THEN RAISE EXCEPTION 'remove order failed: %', v_res; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_orders WHERE order_id IN ('SMOKE-E1','SMOKE-E2') AND stage = 'PICKED' AND verified_at IS NULL;
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'remaining E1/E2 must be reset to PICKED: %', v_cnt; END IF;
  SELECT stage, auto_pair_opt_out INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-E3';
  IF v_row.stage <> 'PICKED' OR NOT v_row.auto_pair_opt_out THEN RAISE EXCEPTION 'removed order state wrong: %', v_row; END IF;

  -- 7) 발송 완료 송장 차단: 실제 SENT 잡 항목 → 트리거가 원장 기록 → fc_set_tracking 차단
  INSERT INTO public.fc_dispatch_jobs (job_id, store_id, trigger_type, requested_by, status)
  VALUES (900001, 'FIXCON_CAFE24', 'MANUAL', 'smoke', 'DONE');
  INSERT INTO public.fc_dispatch_job_items (job_id, shipment_id, order_id, tracking_no, order_item_codes, status)
  VALUES (900001, v_ship_target, 'SMOKE-E1', '99000000099', ARRAY['SMOKE-E1-1'], 'SENT');
  SELECT count(*) INTO v_cnt FROM public.fc_dispatched_trackings WHERE tracking_no = '99000000099';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'dispatch SENT must record ledger: %', v_cnt; END IF;
  -- E3(단건 OPEN) 에 발송 완료 송장 입력 → 차단
  v_res := public.fc_ensure_order_shipment('SMOKE-E3');
  v_ship_single := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_single, '99000000099');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'tracking_already_dispatched' THEN RAISE EXCEPTION 'dispatched tracking must be blocked: %', v_res; END IF;
  IF (v_res->>'message') <> '이미 발송 완료된 송장입니다. 새 송장번호를 발급해 주세요' THEN RAISE EXCEPTION 'dispatched tracking message wrong: %', v_res; END IF;

  -- 8) OPEN(PICKED) 묶음 A+B 부분 취소(수량 충족): E4(2→취소1) + E5 → E4 초과 1 정리, 둘 다 PICKED 유지
  v_res := public.fc_pair_orders(ARRAY['SMOKE-E4', 'SMOKE-E5']);
  v_ship_ab := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_ab, v_track2);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'set tracking ab failed: %', v_res; END IF;
  UPDATE public.fc_order_items SET canceled_qty = 1 WHERE order_item_id = 'SMOKE-E4-1';
  UPDATE public.fc_orders SET cancel_kind = 'PARTIAL', cancel_sig = 'SMOKE-E4-SIG1', cancel_detected_at = now(), cancel_from_stage = 'PICKED', cancel_shipment_id = v_ship_ab WHERE order_id = 'SMOKE-E4';
  -- 서명이 다르면 거절
  v_res := public.fc_cancel_ack('SMOKE-E4', 'WRONG-SIG');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'cancel_sig_changed_reload' THEN RAISE EXCEPTION 'wrong sig must fail: %', v_res; END IF;
  v_res := public.fc_cancel_ack('SMOKE-E4', 'SMOKE-E4-SIG1');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'stage') <> 'PICKED' OR (v_res->>'remaining')::int <> 0 OR (v_res->>'remaining_orders')::int <> 2 THEN RAISE EXCEPTION 'partial ack (enough) failed: %', v_res; END IF;
  SELECT picked_qty, manual_picked_qty INTO v_row FROM public.fc_order_items WHERE order_item_id = 'SMOKE-E4-1';
  IF v_row.picked_qty <> 1 OR v_row.manual_picked_qty <> 1 THEN RAISE EXCEPTION 'partial excess not trimmed: %', v_row; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_shipment_orders WHERE shipment_id = v_ship_ab AND removed_at IS NULL;
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'A must stay linked after enough partial: %', v_cnt; END IF;
  -- 중복 클릭 → ALREADY
  v_res := public.fc_cancel_ack('SMOKE-E4', 'SMOKE-E4-SIG1');
  IF (v_res->>'action') <> 'ALREADY' THEN RAISE EXCEPTION 'double ack must be ALREADY: %', v_res; END IF;

  -- 9) 부분 취소로 피킹이 부족해지면 PICKING 강등 + 링크 제거: E6(ordered3, canceled1, picked1) 단건 묶음
  v_res := public.fc_ensure_order_shipment('SMOKE-E6');
  v_ship_single := (v_res->>'shipment_id')::bigint;
  UPDATE public.fc_order_items SET canceled_qty = 1 WHERE order_item_id = 'SMOKE-E6-1';
  UPDATE public.fc_orders SET cancel_kind = 'PARTIAL', cancel_sig = 'SMOKE-E6-SIG', cancel_detected_at = now(), cancel_from_stage = 'PICKED', cancel_shipment_id = v_ship_single WHERE order_id = 'SMOKE-E6';
  v_res := public.fc_cancel_ack('SMOKE-E6', 'SMOKE-E6-SIG');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'stage') <> 'PICKING' OR (v_res->>'remaining')::int <> 1 THEN RAISE EXCEPTION 'partial ack (short) failed: %', v_res; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_shipment_orders WHERE shipment_id = v_ship_single AND removed_at IS NULL;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'demoted order link must be removed: %', v_cnt; END IF;
  SELECT status, tracking_no INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_single;
  IF v_row.status <> 'VOIDED' THEN RAISE EXCEPTION 'empty shipment after demote must be VOIDED: %', v_row; END IF;

  -- 10) PACKED 묶음 A+B 전체 취소: E1·E2 검수(PACKED) → E1 cafe24 취소 감지 → 완료 탭 안내용 상태 → 취소 확인 → B(E2) 발송 대기 복귀
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E1');
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  IF (v_res->>'shipment_status') <> 'PACKED' THEN RAISE EXCEPTION 'expected PACKED before cancel: %', v_res; END IF;
  UPDATE public.fc_order_items SET canceled_qty = ordered_qty, item_status = 'CANCELED' WHERE order_id = 'SMOKE-E1';
  v_res := public.fc_apply_order_state('SMOKE-E1', 'C49', true, false);
  IF (v_res->>'action') <> 'CANCELED' OR NOT (v_res->>'cancel_unacked')::boolean THEN RAISE EXCEPTION 'apply cancel failed: %', v_res; END IF;
  SELECT stage, cancel_kind, cancel_from_stage, cancel_shipment_id, cancel_ack_at INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-E1';
  IF v_row.stage <> 'CANCELED' OR v_row.cancel_kind <> 'FULL' OR v_row.cancel_from_stage <> 'PACKED' OR v_row.cancel_shipment_id <> v_ship_target OR v_row.cancel_ack_at IS NOT NULL THEN
    RAISE EXCEPTION 'canceled PACKED order state wrong: %', v_row;
  END IF;
  -- 취소 확인 전: 묶음 내 취소 대기 → 2차 검수·발송처리 차단
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'unacked_cancel_exists' THEN RAISE EXCEPTION 'verify must be blocked by pending cancel: %', v_res; END IF;
  v_raised := false;
  BEGIN
    INSERT INTO public.fc_dispatch_jobs (job_id, store_id, trigger_type, requested_by, status) VALUES (900002, 'FIXCON_CAFE24', 'MANUAL', 'smoke', 'QUEUED');
    INSERT INTO public.fc_dispatch_job_items (job_id, shipment_id, order_id, tracking_no, order_item_codes, status)
    VALUES (900002, v_ship_target, 'SMOKE-E2', v_track, ARRAY['SMOKE-E2-1'], 'PENDING');
  EXCEPTION WHEN OTHERS THEN
    v_raised := true;
    IF SQLERRM NOT LIKE '%취소 확인 대기%' THEN RAISE EXCEPTION 'dispatch guard message unexpected: %', SQLERRM; END IF;
  END;
  IF NOT v_raised THEN RAISE EXCEPTION 'dispatch job insert must be blocked while cancel pending'; END IF;
  -- 취소 확인(FULL) → E2 PICKED·OPEN 복귀, 박스에서 빼세요(pull_from_box) true
  v_res := public.fc_cancel_ack('SMOKE-E1', 'FULL');
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'pull_from_box')::boolean OR NOT (v_res->>'reverted_to_ready')::boolean
     OR (v_res->>'remaining_orders')::int <> 1 OR (v_res->>'shipment_status') <> 'OPEN' OR (v_res->>'tracking_no') <> v_track THEN
    RAISE EXCEPTION 'packed full cancel ack failed: %', v_res;
  END IF;
  SELECT stage, verified_at INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-E2';
  IF v_row.stage <> 'PICKED' OR v_row.verified_at IS NOT NULL THEN RAISE EXCEPTION 'remaining B must be PICKED/unverified: %', v_row; END IF;

  -- 11) PACKED 단건 전체 취소 → VOIDED + 송장 해제: E7 단건 검수 후 취소
  v_res := public.fc_ensure_order_shipment('SMOKE-E7');
  v_ship_single := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_set_tracking(v_ship_single, '99000000007');
  v_res := public.fc_verify_order_in_shipment('99000000007', 'SMOKE-E7');
  IF (v_res->>'shipment_status') <> 'PACKED' THEN RAISE EXCEPTION 'E7 should PACKED: %', v_res; END IF;
  UPDATE public.fc_order_items SET canceled_qty = ordered_qty, item_status = 'CANCELED' WHERE order_id = 'SMOKE-E7';
  v_res := public.fc_apply_order_state('SMOKE-E7', 'C49', true, false);
  SELECT status, tracking_no INTO v_row FROM public.fc_shipments WHERE shipment_id = v_ship_single;
  IF v_row.status <> 'VOIDED' OR v_row.tracking_no IS NOT NULL THEN RAISE EXCEPTION 'single PACKED cancel must VOID+clear tracking: %', v_row; END IF;
  v_res := public.fc_cancel_ack('SMOKE-E7', 'FULL');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'shipment_status') <> 'VOIDED' OR NOT (v_res->>'pull_from_box')::boolean THEN RAISE EXCEPTION 'single packed cancel ack failed: %', v_res; END IF;

  -- 12) PACKED 부분 취소(E2 남아있는 묶음): 먼저 E2 다시 검수 후 E2 에 부분 취소 → 묶음 OPEN·PICKED 복귀
  v_res := public.fc_verify_order_in_shipment(v_track, 'SMOKE-E2');
  IF (v_res->>'shipment_status') <> 'PACKED' THEN RAISE EXCEPTION 'E2 reverify should PACKED: %', v_res; END IF;
  UPDATE public.fc_order_items SET canceled_qty = 1 WHERE order_item_id = 'SMOKE-E2-1';
  v_res := public.fc_apply_order_state('SMOKE-E2', 'N20', false, false);
  IF (v_res->>'action') <> 'PARTIAL_CANCEL' THEN RAISE EXCEPTION 'expected PARTIAL_CANCEL: %', v_res; END IF;
  SELECT cancel_sig INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-E2';
  v_res := public.fc_cancel_ack('SMOKE-E2', v_row.cancel_sig);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'stage') <> 'PICKED' OR (v_res->>'shipment_status') <> 'OPEN' OR NOT (v_res->>'pull_from_box')::boolean THEN
    RAISE EXCEPTION 'packed partial cancel ack failed: %', v_res;
  END IF;
  SELECT stage, verified_at INTO v_row FROM public.fc_orders WHERE order_id = 'SMOKE-E2';
  IF v_row.stage <> 'PICKED' OR v_row.verified_at IS NOT NULL THEN RAISE EXCEPTION 'E2 must be PICKED after partial ack: %', v_row; END IF;
  SELECT picked_qty, manual_picked_qty INTO v_row FROM public.fc_order_items WHERE order_item_id = 'SMOKE-E2-1';
  IF v_row.picked_qty <> 1 OR v_row.manual_picked_qty <> 1 THEN RAISE EXCEPTION 'E2 partial excess not trimmed: %', v_row; END IF;

  -- 13) VOIDED 잔여 링크 방어: E8 묶음을 VOIDED 로만 바꾼 뒤 ensure → 죽은 링크 정리 + 새 OPEN 생성
  v_res := public.fc_ensure_order_shipment('SMOKE-E8');
  v_ship_single := (v_res->>'shipment_id')::bigint;
  UPDATE public.fc_shipments SET status = 'VOIDED', tracking_no = NULL WHERE shipment_id = v_ship_single;
  v_res := public.fc_ensure_order_shipment('SMOKE-E8');
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'created')::boolean OR (v_res->>'shipment_id')::bigint = v_ship_single THEN
    RAISE EXCEPTION 'ensure must recreate after VOIDED dead link: %', v_res;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_shipment_orders WHERE shipment_id = v_ship_single AND removed_at IS NULL;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'dead link must be closed: %', v_cnt; END IF;

  -- 14) 묶음이 없는 NEW 주문의 폴러 상태 반영·취소 확인 (v_ship 미대입 레코드 오류 회귀 방지)
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address,
                                shipping_memo, ordered_at, paid, canceled, total_qty, carrier_kind, carrier_code, carrier_name, stage, cafe24_status, cafe24_checked_at)
  VALUES ('SMOKE-E9', 'FIXCON_CAFE24', '신규주문', '010-1000-0009', '서울 신규로 9', '', now(), 'T', false, 1, 'ROGEN', '0004', '로젠택배', 'NEW', 'N20', now() + interval '1 hour');
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, option_name, ordered_qty, item_status, cafe24_variant_code)
  VALUES ('SMOKE-E9-1', 'SMOKE-E9', v_sku, '테스트품목', '', 1, 'PENDING', 'X');
  v_res := public.fc_apply_order_state('SMOKE-E9', 'N20', false, false);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACTIVE' THEN RAISE EXCEPTION 'active on unlinked NEW failed: %', v_res; END IF;
  UPDATE public.fc_order_items SET canceled_qty = ordered_qty, item_status = 'CANCELED' WHERE order_id = 'SMOKE-E9';
  v_res := public.fc_apply_order_state('SMOKE-E9', 'C49', true, false);
  IF (v_res->>'action') <> 'CANCELED' OR NOT (v_res->>'cancel_unacked')::boolean THEN RAISE EXCEPTION 'cancel on unlinked NEW failed: %', v_res; END IF;
  v_res := public.fc_cancel_ack('SMOKE-E9', 'FULL');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'action') <> 'ACKED' OR (v_res->>'shipment_id') IS NOT NULL THEN
    RAISE EXCEPTION 'ack without shipment failed: %', v_res;
  END IF;

  RAISE NOTICE 'ALL V2 EDGE SMOKE TESTS PASSED';
END $$;

ROLLBACK;
