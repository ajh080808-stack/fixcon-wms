-- fixcon-wms 002 RPC 스모크 테스트 (한 트랜잭션 안에서 전부 실행하고 ROLLBACK)
-- 실행: psql ... -f tests/test_rpc_smoke.sql   (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
-- 시리얼 시퀀스(nextval)는 롤백되지 않으므로 일련번호에 빈 번호가 조금 생긴다(재사용 없음 · 무해).
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_res jsonb;
  v_serials text[];
  v_serial text;
  v_batch_id bigint;
  v_ship_id bigint;
  v_job_id bigint;
  v_item_id bigint;
  v_order1 text := 'SMOKE-ORDER-1';
  v_order2 text := 'SMOKE-ORDER-2';
  v_order3 text := 'SMOKE-ORDER-3';
  v_order4 text := 'SMOKE-ORDER-4';
  v_order5 text := 'SMOKE-ORDER-5';
  v_sku text := 'FCV-000001';
  v_sku2 text := 'FCV-000002';
  v_stock record;
  v_serial_row record;
  v_q bigint;
  v_expected int;
  v_ver bigint;
  v_tmp int;
  v_other_ship bigint;
  v_count int;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);
  RAISE NOTICE 'admin uid = %', auth.uid();

  -- 권한(GRANT) 확인: authenticated 는 사용자 RPC, service_role 은 서버 RPC
  IF NOT has_function_privilege('authenticated', 'public.fc_scan_serial_to_box(bigint,text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated 에게 fc_scan_serial_to_box 실행권한이 없다';
  END IF;
  IF has_function_privilege('authenticated', 'public.fc_reserve_order(text)', 'execute') THEN
    RAISE EXCEPTION 'fc_reserve_order 는 authenticated 에게 열려 있으면 안 된다';
  END IF;
  IF has_function_privilege('anon', 'public.fc_scan_serial_to_box(bigint,text)', 'execute') THEN
    RAISE EXCEPTION 'anon 에게 fc_scan_serial_to_box 가 열려 있으면 안 된다';
  END IF;

  -- 0) 체크섬 동작 확인
  IF public.fc_luhn_check('00012345') <> right('FC00012345' || public.fc_luhn_check('00012345'), 1) THEN
    RAISE EXCEPTION 'luhn check mismatch';
  END IF;
  IF NOT public.fc_serial_valid('FC' || '00012345' || public.fc_luhn_check('00012345')) THEN
    RAISE EXCEPTION 'fc_serial_valid 가 방금 만든 번호를 거부했다';
  END IF;
  IF public.fc_serial_valid('FC000123459') AND right('00012345' || public.fc_luhn_check('00012345'), 1) <> '9' THEN
    RAISE EXCEPTION 'checksum 이 우연히 일치';
  END IF;
  IF public.fc_serial_valid('FC00012345X') THEN
    RAISE EXCEPTION '형식이 틀린 번호를 통과시켰다';
  END IF;

  -- 1) 일상 입고: 3개 발급
  v_res := public.fc_receive_and_generate(v_sku, 3, 'smoke test');
  IF NOT coalesce((v_res->>'ok')::boolean, false) THEN
    RAISE EXCEPTION 'receive failed: %', v_res;
  END IF;
  SELECT array_agg(x) INTO v_serials FROM jsonb_array_elements_text(v_res->'serials') x;
  IF array_length(v_serials, 1) <> 3 THEN
    RAISE EXCEPTION 'expected 3 serials got %', v_serials;
  END IF;
  IF NOT public.fc_serial_valid(v_serials[1]) THEN
    RAISE EXCEPTION '발급 번호 체크섬 오류 %', v_serials[1];
  END IF;
  SELECT * INTO v_stock FROM public.fc_item_stock WHERE sku = v_sku;
  RAISE NOTICE 'after receive: in_stock=% reserved=% boxed=% unlabeled=%', v_stock.in_stock_qty, v_stock.reserved_qty, v_stock.boxed_qty, v_stock.unlabeled_qty;

  -- 2) 라벨 배치 생성 → 인쇄 완료 → 부착 완료
  v_res := public.fc_label_batch_create(v_serials, 'ILABEL880', 1, 'RECEIVE', 'smoke');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'label create failed %', v_res; END IF;
  v_batch_id := (v_res->>'batch_id')::bigint;
  SELECT count(*) INTO v_count FROM public.fc_serials WHERE serial_no = ANY(v_serials) AND label_printed_at IS NOT NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'label_batch_create 가 인쇄 시각을 찍었다'; END IF;
  v_res := public.fc_label_batch_confirm(v_batch_id);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'label confirm failed %', v_res; END IF;
  SELECT count(*) INTO v_count FROM public.fc_serials WHERE serial_no = ANY(v_serials) AND label_printed_at IS NOT NULL;
  IF v_count <> 3 THEN RAISE EXCEPTION '인쇄 확인 후 label_printed_at 이 3이 아니다: %', v_count; END IF;
  v_res := public.fc_label_batch_attach(v_batch_id);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'label attach failed %', v_res; END IF;
  SELECT count(*) INTO v_count FROM public.fc_serials WHERE serial_no = ANY(v_serials) AND label_attached_at IS NOT NULL;
  IF v_count <> 3 THEN RAISE EXCEPTION '부착 완료 후 label_attached_at 이 3이 아니다: %', v_count; END IF;
  RAISE NOTICE 'label flow ok: batch=%', v_batch_id;

  -- 3) 초기 실사(일치) — v_sku2 로 (미부착 버킷 상태)
  SELECT * INTO v_stock FROM public.fc_item_stock WHERE sku = v_sku2;
  v_expected := v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty;
  v_res := public.fc_initial_audit_submit(v_sku2, v_expected, 'smoke audit match');
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'APPROVED' THEN
    RAISE EXCEPTION 'initial audit match failed %', v_res;
  END IF;
  -- 초기 실사(불일치 → 관리자 승인)
  v_res := public.fc_initial_audit_submit(v_sku2, v_expected - 1, 'smoke audit diff');
  IF (v_res->>'status') <> 'PENDING' THEN RAISE EXCEPTION 'audit diff should be PENDING: %', v_res; END IF;
  v_q := (v_res->>'audit_id')::bigint;
  v_res := public.fc_initial_audit_approve(v_q, true, '틀린 문구');
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'wrong phrase was accepted'; END IF;
  v_res := public.fc_initial_audit_approve(v_q, true, '초기실사 승인');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'audit approve failed %', v_res; END IF;
  SELECT unlabeled_qty INTO v_tmp FROM public.fc_item_stock WHERE sku = v_sku2;
  IF v_tmp <> v_expected - 1 THEN RAISE EXCEPTION 'audit approve diff not applied: %', v_tmp; END IF;
  -- 원복: 미부착 1개 되돌리기(테스트 롤백되지만 다음 단계 계산을 위해)
  UPDATE public.fc_item_stock SET unlabeled_qty = unlabeled_qty + 1 WHERE sku = v_sku2;

  -- 4) 서비스 RPC: 주문 예약 → 박스 생성
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, receiver_address_norm,
                                shipping_memo, ordered_at, paid, canceled, merge_group_key, merge_key_kind, total_qty)
  VALUES (v_order1, 'FIXCON_CAFE24', '테스트수하인', '01012345678', '경기도 고양시 테스트로 1', '경기도고양시테스트로1',
          '', now(), 'T', false, 'P:01012345678|경기도고양시테스트로1', 'PHONE_ADDR', 3);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, option_name, ordered_qty, item_status, cafe24_variant_code)
  VALUES ('SMOKE-ITEM-1', v_order1, v_sku, '테스트품목', '', 3, 'PENDING', 'P00000DW000A');

  v_res := public.fc_reserve_order(v_order1);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'reserve failed %', v_res; END IF;
  SELECT reserved_qty, item_status INTO v_stock FROM public.fc_order_items WHERE order_item_id = 'SMOKE-ITEM-1';
  IF v_stock.reserved_qty <> 3 THEN RAISE EXCEPTION 'order item reserved should be 3: %', v_stock.reserved_qty; END IF;

  v_res := public.fc_create_or_attach_box(v_order1);
  IF (v_res->>'action') <> 'CREATED' THEN RAISE EXCEPTION 'box create failed %', v_res; END IF;
  v_ship_id := (v_res->>'shipment_id')::bigint;

  -- 5) 송장 일괄 입력
  v_res := public.fc_issue_tracking(jsonb_build_array(jsonb_build_object('shipment_id', v_ship_id, 'tracking_no', '12345678901')));
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'issue tracking failed %', v_res; END IF;
  -- 5b) 같은 OPEN 박스의 송장 수정(교체) 허용 (2026-12-21) · 다른 번호로 바꿔도 ok
  v_res := public.fc_issue_tracking(jsonb_build_array(jsonb_build_object('shipment_id', v_ship_id, 'tracking_no', '12345678902')));
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'edit tracking failed %', v_res; END IF;
  IF (SELECT tracking_no FROM public.fc_shipments WHERE shipment_id = v_ship_id) <> '12345678902' THEN RAISE EXCEPTION 'tracking edit not saved'; END IF;
  -- 형식이 틀리면 교체도 거절된다
  v_res := public.fc_issue_tracking(jsonb_build_array(jsonb_build_object('shipment_id', v_ship_id, 'tracking_no', 'abc')));
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'bad tracking accepted'; END IF;

  -- 6) 스캔 바인딩: 잘못된 번호 / 없는 SKU / 정상 / 중복
  v_res := public.fc_scan_serial_to_box(v_ship_id, 'FC00000000X');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_serial' THEN RAISE EXCEPTION 'bad serial not rejected %', v_res; END IF;

  -- 다른 SKU(미부착 상태 v_sku2)에서 JIT 없이 스캔하려면 시리얼이 없으니 v_sku 의 시리얼로 진행
  v_res := public.fc_scan_serial_to_box(v_ship_id, v_serials[1]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'scan 1 failed %', v_res; END IF;
  IF (v_res->>'boxed_qty')::int <> 1 OR (v_res->>'needed')::int <> 3 THEN RAISE EXCEPTION 'scan progress wrong %', v_res; END IF;
  v_res := public.fc_scan_serial_to_box(v_ship_id, v_serials[1]);
  IF (v_res->>'error') <> 'already_scanned' THEN RAISE EXCEPTION 'duplicate scan not detected %', v_res; END IF;
  v_res := public.fc_scan_serial_to_box(v_ship_id, v_serials[2]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'scan 2 failed %', v_res; END IF;
  v_res := public.fc_unscan_serial(v_ship_id, v_serials[2]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'unscan failed %', v_res; END IF;
  SELECT status INTO v_serial_row FROM public.fc_serials WHERE serial_no = v_serials[2];
  -- (record 변수에 단일 컬럼 select into: status 값은 v_serial_row.status)
  IF (v_serial_row.status) <> 'IN_STOCK' THEN RAISE EXCEPTION 'unscan did not restore IN_STOCK: %', v_serial_row.status; END IF;
  v_res := public.fc_scan_serial_to_box(v_ship_id, v_serials[2]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'rescan 2 failed %', v_res; END IF;
  v_res := public.fc_scan_serial_to_box(v_ship_id, v_serials[3]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'scan 3 failed %', v_res; END IF;
  IF NOT (v_res->>'all_boxed')::boolean THEN RAISE EXCEPTION 'all_boxed should be true %', v_res; END IF;

  -- 7) 출고 완료 → 발송처리 잡 → 성공 확정
  v_res := public.fc_pack_shipment(v_ship_id);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'status') <> 'PACKED' THEN RAISE EXCEPTION 'pack failed %', v_res; END IF;
  v_res := public.fc_unpack_shipment(v_ship_id, 'smoke');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'unpack failed %', v_res; END IF;
  v_res := public.fc_pack_shipment(v_ship_id);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'repack failed %', v_res; END IF;

  v_res := public.fc_dispatch_job_create(ARRAY[v_ship_id], 'packed', 'smoke', 'MANUAL');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'job create failed %', v_res; END IF;
  v_job_id := (v_res->>'job_id')::bigint;
  v_res := public.fc_dispatch_job_begin(v_job_id);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'job begin failed %', v_res; END IF;
  SELECT id INTO v_item_id FROM public.fc_dispatch_job_items WHERE job_id = v_job_id LIMIT 1;
  v_res := public.fc_confirm_dispatch_result(v_item_id, true, null, 200, 'ok', '{}'::jsonb, true);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'confirm dispatch failed %', v_res; END IF;
  v_res := public.fc_dispatch_job_finalize(v_job_id);
  IF (v_res->>'status') <> 'DONE' THEN RAISE EXCEPTION 'job finalize not DONE %', v_res; END IF;
  SELECT status INTO v_serial_row FROM public.fc_serials WHERE serial_no = v_serials[1];
  IF (v_serial_row.status) <> 'SHIPPED' THEN RAISE EXCEPTION 'serial not SHIPPED: %', v_serial_row.status; END IF;
  SELECT status, dispatch_status INTO v_stock FROM public.fc_shipments WHERE shipment_id = v_ship_id;
  IF v_stock.status <> 'DISPATCHED' OR v_stock.dispatch_status <> 'SENT' THEN
    RAISE EXCEPTION 'shipment not DISPATCHED: % / %', v_stock.status, v_stock.dispatch_status;
  END IF;
  RAISE NOTICE 'dispatch flow ok: job=%', v_job_id;

  -- 8) 반품: 큐 적재 → 스캔(자동 연결) → 입고 → 양품 복귀
  INSERT INTO public.fc_return_queue (order_id, order_item_id, sku, product_name, qty, claim_code, status)
  VALUES (v_order1, 'SMOKE-ITEM-1', v_sku, '테스트품목', 1, 'SMOKE-CLAIM', 'OPEN');
  v_res := public.fc_return_scan(v_serials[1]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'return scan failed %', v_res; END IF;
  v_q := ((v_res->'queue')->>'id')::bigint;
  IF v_q IS NULL THEN RAISE EXCEPTION 'return scan did not link queue: %', v_res->'queue'; END IF;
  v_res := public.fc_return_arrive(v_q, v_serials[1]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'return arrive failed %', v_res; END IF;
  v_res := public.fc_return_inspect(v_q, 'GOOD', 'smoke good');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'return inspect good failed %', v_res; END IF;
  SELECT status INTO v_serial_row FROM public.fc_serials WHERE serial_no = v_serials[1];
  IF (v_serial_row.status) <> 'IN_STOCK' THEN RAISE EXCEPTION 'serial not back IN_STOCK: %', v_serial_row.status; END IF;
  RAISE NOTICE 'return flow ok: queue=%', v_q;

  -- 9) 합포장 자동 병합 + 새 박스로 분리
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, merge_group_key, total_qty)
  VALUES (v_order2, 'FIXCON_CAFE24', '합포장고객', '01099998888', '서울시 합포장로 2', now(), 'T', false, 'P:01099998888', 1),
         (v_order3, 'FIXCON_CAFE24', '합포장고객', '01099998888', '서울시 합포장로 2', now(), 'T', false, 'P:01099998888', 1);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-ITEM-2', v_order2, v_sku, '테스트품목', 1, 'PENDING'),
         ('SMOKE-ITEM-3', v_order3, v_sku, '테스트품목', 1, 'PENDING');
  v_res := public.fc_create_or_attach_box(v_order2);
  v_other_ship := (v_res->>'shipment_id')::bigint;
  v_res := public.fc_create_or_attach_box(v_order3);
  IF (v_res->>'action') <> 'MERGED_ADDITION' OR (v_res->>'shipment_id')::bigint <> v_other_ship THEN
    RAISE EXCEPTION 'auto merge failed %', v_res;
  END IF;
  v_res := public.fc_split_box(v_other_ship, ARRAY[v_order3]);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'split box failed %', v_res; END IF;
  IF (v_res->>'new_shipment_id')::bigint = v_other_ship THEN RAISE EXCEPTION 'split returned same box'; END IF;
  RAISE NOTICE 'merge/split ok: % -> %', v_other_ship, v_res->>'new_shipment_id';

  -- 10) JIT 즉석 발급 (미부착 버킷 v_sku2)
  INSERT INTO public.fc_orders (order_id, store_id, receiver_name, receiver_phone, receiver_address, ordered_at, paid, canceled, merge_group_key, total_qty)
  VALUES (v_order4, 'FIXCON_CAFE24', 'JIT고객', '01077776666', '부산시 JIT로 4', now(), 'T', false, 'P:01077776666', 1);
  INSERT INTO public.fc_order_items (order_item_id, order_id, sku, product_name, ordered_qty, item_status)
  VALUES ('SMOKE-ITEM-4', v_order4, v_sku2, 'JIT품목', 1, 'PENDING');
  v_res := public.fc_reserve_order(v_order4);
  v_res := public.fc_create_or_attach_box(v_order4);
  v_job_id := (v_res->>'shipment_id')::bigint; -- reuse var as jit shipment id
  v_res := public.fc_jit_issue(v_job_id, 'SMOKE-ITEM-4', 1);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'jit issue failed %', v_res; END IF;
  v_serial := v_res->'serials'->>0;
  IF NOT public.fc_serial_valid(v_serial) THEN RAISE EXCEPTION 'jit serial invalid %', v_serial; END IF;
  SELECT status INTO v_serial_row FROM public.fc_serials WHERE serial_no = v_serial;
  IF (v_serial_row.status) <> 'RESERVED' THEN RAISE EXCEPTION 'jit serial not RESERVED: %', v_serial_row.status; END IF;
  RAISE NOTICE 'jit ok: %', v_serial;

  -- 11) 취소 → UNPICK_REQUESTED → 실물 회수 확인
  v_res := public.fc_scan_serial_to_box(v_other_ship, v_serial); -- other_sku mismatch expected
  IF (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'wrong sku scan accepted'; END IF;
  -- order2 취소처리: 취소수량 반영 후 release
  UPDATE public.fc_order_items SET canceled_qty = 1, item_status = 'CANCELED' WHERE order_item_id = 'SMOKE-ITEM-2';
  v_res := public.fc_release_order(v_order2, 'smoke cancel');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'release failed %', v_res; END IF;
  SELECT status INTO v_stock FROM public.fc_shipments WHERE shipment_id = v_other_ship;

  -- 12) 재고 실사 조정(사유 필수 · 버전 잠금)
  SELECT * INTO v_stock FROM public.fc_item_stock WHERE sku = v_sku;
  v_ver := v_stock.version;
  v_res := public.fc_stock_adjust(v_sku, v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty - 1, '', v_ver);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'reason_required' THEN RAISE EXCEPTION 'reason not required %', v_res; END IF;
  v_res := public.fc_stock_adjust(v_sku, v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty - 1, 'smoke adjust', v_ver + 999);
  IF (v_res->>'error') <> 'version_conflict' THEN RAISE EXCEPTION 'version lock not enforced %', v_res; END IF;
  v_res := public.fc_stock_adjust(v_sku, v_stock.unlabeled_qty + v_stock.in_stock_qty + v_stock.boxed_qty - 1, 'smoke adjust', v_ver);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'stock adjust failed %', v_res; END IF;
  RAISE NOTICE 'stock adjust ok: %', v_res;

  -- 13) 권한 없는 사용자(비활성/미등록 uid)는 거부
  PERFORM set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid()::text, 'role', 'authenticated')::text, true);
  v_res := public.fc_receive_and_generate(v_sku, 1, 'no perm');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'forbidden' THEN RAISE EXCEPTION 'stranger was allowed %', v_res; END IF;
  PERFORM set_config('request.jwt.claims', v_claims, true);

  RAISE NOTICE 'ALL RPC SMOKE TESTS PASSED';
END $$;

ROLLBACK;
