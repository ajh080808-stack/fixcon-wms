-- fixcon-wms 006 재고 일괄 라벨 발급 스모크 테스트
--   권한·검증·다중 품목 한 트랜잭션·멱등 키·미부착 가드(부분 쓰기 0)·시작 칸·배치 확정
-- 실행: psql ... -f tests/test_v2_label_bulk_smoke.sql  (BEGIN; ... ROLLBACK; 이 파일 안에 있음)
BEGIN;

DO $$
DECLARE
  v_admin uuid := '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  v_stranger uuid := '00000000-0000-4000-8000-000000000099';
  v_claims text := json_build_object('sub', v_admin::text, 'role', 'authenticated')::text;
  v_sku_a text;
  v_sku_b text;
  v_res jsonb;
  v_batch_id bigint;
  v_batch record;
  v_row record;
  v_cnt int;
  v_cnt2 int;
  v_unl_a int;
  v_unl_b int;
  v_key text := 'smoke-bulk-key-1';
  v_serials text[];
  v_serial text;
  v_outbox_before int;
  v_batches_before int;
  v_serials_before int;
BEGIN
  PERFORM set_config('request.jwt.claims', v_claims, true);

  -- 0) 권한: authenticated 는 실행 가능, anon 은 불가, request_key 컬럼 존재
  IF NOT has_function_privilege('authenticated', 'public.fc_initial_bulk_generate_batch(jsonb,text,integer,text,text)', 'execute') THEN
    RAISE EXCEPTION 'authenticated lacks fc_initial_bulk_generate_batch';
  END IF;
  IF has_function_privilege('anon', 'public.fc_initial_bulk_generate_batch(jsonb,text,integer,text,text)', 'execute') THEN
    RAISE EXCEPTION 'anon must not execute fc_initial_bulk_generate_batch';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='fc_label_batches' AND column_name='request_key') THEN
    RAISE EXCEPTION 'fc_label_batches.request_key missing';
  END IF;

  -- 미부착이 넉넉한 실제 품목 2개
  SELECT sku INTO v_sku_a FROM public.fc_item_stock WHERE unlabeled_qty >= 5 ORDER BY sku LIMIT 1;
  SELECT sku INTO v_sku_b FROM public.fc_item_stock WHERE unlabeled_qty >= 5 AND sku <> v_sku_a ORDER BY sku LIMIT 1;
  IF v_sku_a IS NULL OR v_sku_b IS NULL THEN RAISE EXCEPTION 'need two stock items with unlabeled >= 5'; END IF;
  SELECT unlabeled_qty INTO v_unl_a FROM public.fc_item_stock WHERE sku = v_sku_a;
  SELECT unlabeled_qty INTO v_unl_b FROM public.fc_item_stock WHERE sku = v_sku_b;

  -- 0-1) 라벨 출력 권한 없는 사용자는 forbidden
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_stranger::text, 'role', 'authenticated')::text, true);
  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 1)), 'ILABEL880', 1, 'smoke', 'smoke-stranger');
  PERFORM set_config('request.jwt.claims', v_claims, true);
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'forbidden' THEN RAISE EXCEPTION 'stranger must be forbidden: %', v_res; END IF;

  -- 1) 입력 검증 — 전부 ok:false 이고 아무것도 쓰지 않는다
  v_res := public.fc_initial_bulk_generate_batch(NULL, 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_items' THEN RAISE EXCEPTION 'null items: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch('{}'::jsonb, 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_items' THEN RAISE EXCEPTION 'object items: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch('[]'::jsonb, 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'no_items' THEN RAISE EXCEPTION 'empty items: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 1)), 'NOPE', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_preset' THEN RAISE EXCEPTION 'bad preset: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 0)), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_qty' THEN RAISE EXCEPTION 'qty 0: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 1.5)), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'bad_qty' THEN RAISE EXCEPTION 'qty fraction: %', v_res; END IF;

  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', 'NO-SUCH-SKU', 'qty', 1)), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'not_found' THEN RAISE EXCEPTION 'not found: %', v_res; END IF;

  -- 미부착보다 많이 요청 → 거절
  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', v_unl_a + 1)), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'insufficient_unlabeled' THEN RAISE EXCEPTION 'insufficient: %', v_res; END IF;

  -- 합계 2,000장 초과 → 거절
  v_res := public.fc_initial_bulk_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 2001)), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'too_many' THEN RAISE EXCEPTION 'too many: %', v_res; END IF;

  -- 품목 수 500개 초과 → 거절
  v_res := public.fc_initial_bulk_generate_batch(
    (SELECT jsonb_agg(jsonb_build_object('sku', 'S' || g, 'qty', 1)) FROM generate_series(1, 501) g), 'ILABEL880', 1, '', '');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'too_many_items' THEN RAISE EXCEPTION 'too many items: %', v_res; END IF;

  -- 2) 부분 실패 시 쓰기 0: A(정상), B(미부착 초과) → 통째로 거절, A 재고·배치·시리얼 변동 없음
  SELECT count(*) INTO v_batches_before FROM public.fc_label_batches;
  SELECT count(*) INTO v_serials_before FROM public.fc_serials;
  v_res := public.fc_initial_bulk_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 1), jsonb_build_object('sku', v_sku_b, 'qty', v_unl_b + 1)),
    'ILABEL880', 1, 'smoke', 'smoke-partial-fail');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'insufficient_unlabeled' THEN RAISE EXCEPTION 'partial fail not rejected: %', v_res; END IF;
  SELECT unlabeled_qty INTO v_row FROM public.fc_item_stock WHERE sku = v_sku_a;
  IF v_row.unlabeled_qty <> v_unl_a THEN RAISE EXCEPTION 'partial write changed A unlabeled: % vs %', v_row.unlabeled_qty, v_unl_a; END IF;
  IF (SELECT count(*) FROM public.fc_label_batches) <> v_batches_before THEN RAISE EXCEPTION 'partial write created batch'; END IF;
  IF (SELECT count(*) FROM public.fc_serials) <> v_serials_before THEN RAISE EXCEPTION 'partial write created serials'; END IF;

  -- 3) 성공: 다중 품목 + 중복 SKU 합산(A 1 + A 2 = 3, B 2) · 시작 칸 57
  SELECT count(*) INTO v_outbox_before FROM public.fc_stock_outbox;
  v_res := public.fc_initial_bulk_generate_batch(
    jsonb_build_array(
      jsonb_build_object('sku', v_sku_a, 'qty', 1),
      jsonb_build_object('sku', v_sku_a, 'qty', 2),
      jsonb_build_object('sku', v_sku_b, 'qty', 2)
    ),
    'ILABEL880', 57, 'smoke', v_key);
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'bulk issue failed: %', v_res; END IF;
  IF (v_res->>'idempotent')::boolean THEN RAISE EXCEPTION 'first call must not be idempotent'; END IF;
  IF (v_res->>'qty')::int <> 5 OR (v_res->>'item_count')::int <> 2 THEN RAISE EXCEPTION 'unexpected totals: %', v_res; END IF;
  IF jsonb_array_length(v_res->'rows') <> 5 OR jsonb_array_length(v_res->'serials') <> 5 THEN RAISE EXCEPTION 'rows/serials count: %', v_res; END IF;
  IF jsonb_array_length(v_res->'items') <> 2 THEN RAISE EXCEPTION 'items count: %', v_res; END IF;
  v_batch_id := (v_res->>'batch_id')::bigint;

  SELECT * INTO v_batch FROM public.fc_label_batches WHERE batch_id = v_batch_id;
  IF v_batch.kind <> 'INITIAL_BULK' OR v_batch.preset <> 'ILABEL880' OR v_batch.start_cell <> 57
     OR v_batch.cell_count <> 5 OR v_batch.status <> 'CREATED' OR v_batch.request_key <> v_key THEN
    RAISE EXCEPTION 'batch row mismatch: %', v_batch;
  END IF;

  -- 배치 조인: cell_no 57..61, SKU 순서대로 B(2) → A(3) (sku 오름차순)
  SELECT count(*) INTO v_cnt FROM public.fc_label_batch_serials WHERE batch_id = v_batch_id;
  IF v_cnt <> 5 THEN RAISE EXCEPTION 'batch serials count %', v_cnt; END IF;
  SELECT min(cell_no), max(cell_no) INTO v_row FROM public.fc_label_batch_serials WHERE batch_id = v_batch_id;
  IF v_row.min <> 57 OR v_row.max <> 61 THEN RAISE EXCEPTION 'cell_no range %..%', v_row.min, v_row.max; END IF;

  -- 시리얼 5개: INITIAL_BULK/IN_STOCK, 이벤트 RECEIVED 5개
  SELECT count(*) INTO v_cnt FROM public.fc_serials s
    JOIN public.fc_label_batch_serials bs ON bs.serial_no = s.serial_no
   WHERE bs.batch_id = v_batch_id AND s.origin = 'INITIAL_BULK' AND s.status = 'IN_STOCK'
     AND s.receipt_id IS NOT NULL AND s.label_printed_at IS NULL;
  IF v_cnt <> 5 THEN RAISE EXCEPTION 'issued serials mismatch %', v_cnt; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_serial_events e
    JOIN public.fc_label_batch_serials bs ON bs.serial_no = e.serial_no
   WHERE bs.batch_id = v_batch_id AND e.event_type = 'RECEIVED';
  IF v_cnt <> 5 THEN RAISE EXCEPTION 'serial events mismatch %', v_cnt; END IF;

  -- 재고 이동: A 미부착 -3 / 창고 +3, B -2 / +2 (총 실물 불변)
  SELECT * INTO v_row FROM public.fc_item_stock WHERE sku = v_sku_a;
  IF v_row.unlabeled_qty <> v_unl_a - 3 OR v_row.in_stock_qty <> 3 THEN RAISE EXCEPTION 'A stock % %', v_row.unlabeled_qty, v_row.in_stock_qty; END IF;
  SELECT * INTO v_row FROM public.fc_item_stock WHERE sku = v_sku_b;
  IF v_row.unlabeled_qty <> v_unl_b - 2 OR v_row.in_stock_qty <> 2 THEN RAISE EXCEPTION 'B stock % %', v_row.unlabeled_qty, v_row.in_stock_qty; END IF;

  -- 전환 상태: UNLABELED/AUDITED → LABELING
  SELECT count(*) INTO v_cnt FROM public.fc_items WHERE sku IN (v_sku_a, v_sku_b) AND migration_status = 'LABELING';
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'migration_status not LABELING %', v_cnt; END IF;

  -- outbox: 품목 2개 INITIAL_BULK_ISSUE 추가
  SELECT count(*) INTO v_cnt FROM public.fc_stock_outbox WHERE id > v_outbox_before AND reason = 'INITIAL_BULK_ISSUE' AND sku IN (v_sku_a, v_sku_b);
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'outbox rows %', v_cnt; END IF;

  -- 4) 멱등: 같은 request_key 재요청 → 같은 배치, 재고/시리얼 추가 변동 0
  SELECT count(*) INTO v_serials_before FROM public.fc_serials;
  v_res := public.fc_initial_bulk_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 3), jsonb_build_object('sku', v_sku_b, 'qty', 2)),
    'ILABEL880', 57, 'smoke', v_key);
  IF NOT (v_res->>'ok')::boolean OR NOT (v_res->>'idempotent')::boolean OR (v_res->>'batch_id')::bigint <> v_batch_id THEN
    RAISE EXCEPTION 'idempotent replay mismatch: %', v_res;
  END IF;
  IF (v_res->>'qty')::int <> 5 OR jsonb_array_length(v_res->'rows') <> 5 THEN RAISE EXCEPTION 'idempotent payload: %', v_res; END IF;
  IF (SELECT count(*) FROM public.fc_serials) <> v_serials_before THEN RAISE EXCEPTION 'idempotent replay issued serials again'; END IF;
  SELECT unlabeled_qty INTO v_row FROM public.fc_item_stock WHERE sku = v_sku_a;
  IF v_row.unlabeled_qty <> v_unl_a - 3 THEN RAISE EXCEPTION 'idempotent replay moved stock again'; END IF;
  IF (SELECT count(*) FROM public.fc_label_batches WHERE request_key = v_key) <> 1 THEN RAISE EXCEPTION 'duplicate batch for key'; END IF;

  -- 5) 라벨 배치 확정(fc_label_batch_confirm) → 인쇄 완료 5매, 미출력에서 빠짐
  v_res := public.fc_label_batch_confirm(v_batch_id);
  IF NOT (v_res->>'ok')::boolean OR (v_res->>'printed')::int <> 5 THEN RAISE EXCEPTION 'confirm failed: %', v_res; END IF;
  SELECT count(*) INTO v_cnt FROM public.fc_serials s
    JOIN public.fc_label_batch_serials bs ON bs.serial_no = s.serial_no
   WHERE bs.batch_id = v_batch_id AND s.label_printed_at IS NOT NULL;
  IF v_cnt <> 5 THEN RAISE EXCEPTION 'printed_at not set %', v_cnt; END IF;

  -- 6) 남은 미부착 잔량 정확히 소진(전량)하는 일괄 발급도 한 번에 된다
  SELECT unlabeled_qty INTO v_unl_a FROM public.fc_item_stock WHERE sku = v_sku_a;
  v_res := public.fc_initial_bulk_generate_batch(
    jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', v_unl_a)), 'CL923', 1, 'smoke-full', 'smoke-bulk-key-2');
  IF NOT (v_res->>'ok')::boolean THEN RAISE EXCEPTION 'full remaining issue failed: %', v_res; END IF;
  SELECT * INTO v_row FROM public.fc_item_stock WHERE sku = v_sku_a;
  IF v_row.unlabeled_qty <> 0 OR v_row.in_stock_qty <> 3 + v_unl_a THEN RAISE EXCEPTION 'full remaining stock mismatch: % %', v_row.unlabeled_qty, v_row.in_stock_qty; END IF;
  -- 이제 미부착 0 → 한 장 더 요청하면 insufficient_unlabeled
  v_res := public.fc_initial_bulk_generate_batch(jsonb_build_array(jsonb_build_object('sku', v_sku_a, 'qty', 1)), 'ILABEL880', 1, '', 'smoke-bulk-key-3');
  IF (v_res->>'ok')::boolean OR (v_res->>'error') <> 'insufficient_unlabeled' THEN RAISE EXCEPTION 'zero unlabeled must reject: %', v_res; END IF;

  RAISE NOTICE 'ALL V2 LABEL BULK SMOKE TESTS PASSED (batch %)', v_batch_id;
END $$;

ROLLBACK;
