-- =====================================================================
-- 017_fixcon_keep_verified_on_addon.sql — 픽스콘 WMS (멱등 · 여러 번 실행 OK)
--   사용자 요청(재혁 님 2026-12-29, #49665 · #49705):
--     "지금 픽스콘 송장 찍고 주문서 찍잖아 근데 추가들어오면 송장찍고 이전에 찍은거랑 추가 주문건까지 찍는게
--      너무 손이 많이 간데 어제 업체 하나에서 추가 10개가 들어와서 너무 힘들었다...
--      이거 어차피 몇개인지 소리 나니까 이전에 찍은건 안찍는식으로 세팅을 바꿔보자"
--   문제: 발송 대기(PACKED · READY_NO_TRACKING)에서 추가 주문이 자동 복귀(013 Step 1c)하거나
--         OPEN 묶음에 추가 주문이 자동·수동 편입되면 fc_reset_shipment_verification 을 불러
--         이미 2차 검수를 마친 기존 주문의 검수 기록(verified_at · verified_by)까지 전부 지웠다.
--         → 추가 10개 중 9개를 이미 찍었어도 10개를 처음부터 다시 찍어야 했다.
--   수정(라이브 함수 정의 기준 · 전부 CREATE OR REPLACE · 함수 시그니처 그대로 · 데이터 UPDATE 0건):
--     ① fc_auto_pair_order
--        · Step 1c(PACKED/READY_NO_TRACKING → OPEN 자동 복귀): fc_reset_shipment_verification 호출 제거.
--          기존 활성 주문은 fc_orders.stage 만 'PICKED' 로 내리고(picked_at · fc_orders.verified_at 보존),
--          fc_shipment_orders.verified_at · verified_by 도 보존. fc_shipments 만 OPEN · packed_at null ·
--          verified_at null · verified_by null · reopened_at now · reopened_reason AUTO_MERGE ·
--          pair_mode AUTO · auto_pair_key=v_key · dispatch_status NONE ·
--          note ' | 발송 대기에서 자동 복귀 (추가 주문 합쳐짐 · 기존 검수 유지 · 추가분만 스캔)'.
--          tracking_no · carrier_code · carrier_name 은 그대로 보존.
--        · Step 1/1b(OPEN 묶음 추가 주문 편입, v_had_verified): reset 호출 제거, 기존 verified_at · verified_by 유지,
--          새로 편입된 주문만 verified_at NULL, note ' | 수령인 자동 편입 (기존 검수 유지 · 추가분만 스캔)'.
--        · 반환 JSON: verified_reset=false · kept_verified=v_had_verified 추가.
--     ② fc_auto_pair_all: kept_verified 합산 건수 추가(기존 필드 그대로 · 추가 필드만).
--     ③ fc_merge_into_shipment(수동 [주문 추가 합치기] · 송장 중복 합치기 확인 모달):
--        reset 호출 제거. 기존 멤버 verified_at · verified_by 유지, 새 멤버만 NULL.
--        기존 멤버 중 PACKED/READY_NO_TRACKING 주문은 stage 만 PICKED 로 내림.
--        fc_shipments status OPEN · packed_at null · verified_at null · verified_by null +
--        note ' | 추가 주문 합치기 (기존 검수 유지 · 추가분만 스캔)' + fc_recompute_shipment 호출.
--        반환: reset_verification=false · kept_verified 추가.
--     ④ fc_pair_orders(수동 [짝짓기]): reset 호출 제거 · 기존 검수 유지 + fc_shipments OPEN/packed_at null/
--        verified_at null/verified_by null + fc_recompute_shipment. '검수가 시작된 묶음' 차단만 해제
--        (송장 입력된 묶음 · OPEN 아님 · 발송처리된 묶음 차단은 그대로). 반환 reset_verification=false · kept_verified 추가.
--     ⑤ fc_verify_order_in_shipment: 추가분까지 전원 검수(예: 10/11 → 11/11) 완료 시 기존 검수 주문
--        (so.verified_at not null · stage PICKED)도 다시 stage='PACKED'(verified_at 보존) 로 올리고
--        PACKED 전환 + reopened_at/reopened_reason 클리어(기존 그대로).
--   그대로 유지하는 안전장치(전체 검수 초기화 유지 — 손대지 않음):
--     · fc_set_tracking(송장번호 변경) · fc_clear_tracking(송장 삭제) · fc_reopen_packed_shipment(수동 되돌리기)
--     · fc_remove_order_from_shipment(주문 빼기) · fc_unpair_shipment · fc_split_box · fc_unpack_shipment
--     · fc_apply_order_state(주문 취소·카페24 발송 마감) · 피킹 수량/스캔 변경(fc_pick_scan 등)
--     · fc_reset_shipment_verification 자체는 그대로(호출하는 곳만 줄어듦).
--   데이터: 기존 운영 주문·묶음·재고 행을 한 줄도 바꾸지 않는다(백필 없음 · 함수 정의 교체만).
--   롤백: 스모크 테스트는 트랜잭션 안에서 BEGIN … ROLLBACK (scratch_v2114_20261229/db_smoke_017_rollback.sql).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. fc_auto_pair_order
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_auto_pair_order(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_key text;
  v_ship_id bigint;
  v_peer record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_added int := 0;
  v_created boolean := false;
  v_had_verified boolean := false;
  v_peer_cnt int := 0;
  v_prev_status text;
  v_reopened boolean := false;
  v_cand_ids bigint[] := '{}'::bigint[];
begin
  -- 016(H1/M1): 락 순서를 shipments → orders 로 통일한다(폴러 fc_apply_order_state 와 같은 순서).
  --   [0] 잠금 없는 사전 읽기로 자격을 보고 후보 묶음을 찾아 먼저 잠근 뒤, 주문 행을 잠그고 모든 판정을 다시 한다.
  select * into v_order from public.fc_orders where order_id = v_oid;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- 배송방법(carrier_kind)은 보지 않는다. 취소 확인 대기 중인 주문은 묶지 않는다.
  if coalesce(v_order.canceled, false) or v_order.stage <> 'PICKED' or upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.auto_pair_opt_out, false)
     or (v_order.cancel_kind is not null and v_order.cancel_ack_at is null) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');
  end if;
  if exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_oid and so.removed_at is null and s.status <> 'VOIDED'
  ) then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED');
  end if;

  v_key := public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address);
  if v_key is null then
    return jsonb_build_object('ok', true, 'action', 'NO_KEY');
  end if;

  perform pg_advisory_xact_lock(hashtext('fc_auto_pair:' || v_key)::bigint);

  -- 016(H1): 후보 묶음(① OPEN AUTO ② OPEN MANUAL 단건 ③ PACKED/READY_NO_TRACKING 자동 복귀 대상)을
  --   shipment_id 오름차순으로 먼저 잠근다. fc_dispatch_job_create 도 같은 순서로 묶음 행을 먼저 잠근다.
  select coalesce(array_agg(distinct c.shipment_id order by c.shipment_id), '{}'::bigint[])
    into v_cand_ids
    from (
  select s.shipment_id
    from public.fc_shipments s
   where s.status = 'OPEN' and s.pair_mode = 'AUTO' and s.auto_pair_key = v_key
     and s.dispatch_status = 'NONE'
     and exists (
       select 1
         from public.fc_shipment_orders so
         join public.fc_orders o on o.order_id = so.order_id
        where so.shipment_id = s.shipment_id and so.removed_at is null
          and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T' and not coalesce(o.canceled, false)
          and not coalesce(o.auto_pair_opt_out, false)
     )
      union
    select s.shipment_id
      from public.fc_shipments s
     where s.status = 'OPEN' and s.dispatch_status = 'NONE' and s.pair_mode = 'MANUAL'
       and s.auto_pair_key is null
       and (select count(*)
              from public.fc_shipment_orders so
             where so.shipment_id = s.shipment_id and so.removed_at is null) = 1
       and exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
            and not coalesce(o.canceled, false)
            and not coalesce(o.auto_pair_opt_out, false)
            and not (o.cancel_kind is not null and o.cancel_ack_at is null)
            and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       )
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
      union
    select s.shipment_id
      from public.fc_shipments s
     where s.status in ('PACKED', 'READY_NO_TRACKING')
       and coalesce(s.dispatch_status, 'NONE') = 'NONE'
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
       and exists (
         select 1
           from public.fc_shipment_orders so
          where so.shipment_id = s.shipment_id and so.removed_at is null
       )
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and ( coalesce(o.auto_pair_opt_out, false)
               or upper(coalesce(o.paid, '')) <> 'T'
               or coalesce(o.canceled, false)
               or o.stage not in ('PACKED', 'READY_NO_TRACKING')
               or (o.cancel_kind is not null and o.cancel_ack_at is null) )
       )
       and ( s.auto_pair_key = v_key
          or exists (
            select 1
              from public.fc_shipment_orders so
              join public.fc_orders o on o.order_id = so.order_id
             where so.shipment_id = s.shipment_id and so.removed_at is null
               and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
          ) )
    ) c;
  if coalesce(array_length(v_cand_ids, 1), 0) > 0 then
    perform 1 from public.fc_shipments s
     where s.shipment_id = any(v_cand_ids)
     order by s.shipment_id
       for update;
  end if;

  -- 주문 행 잠금(shipments 다음 orders) + 잠근 뒤 자격 재검사
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if coalesce(v_order.canceled, false) or v_order.stage <> 'PICKED' or upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.auto_pair_opt_out, false)
     or (v_order.cancel_kind is not null and v_order.cancel_ack_at is null) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');
  end if;
  if exists (
    select 1
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_oid and so.removed_at is null and s.status <> 'VOIDED'
  ) then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED');
  end if;
  if v_key is distinct from public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address) then
    return jsonb_build_object('ok', true, 'action', 'SKIP');  -- 잠금 사이에 수령인 정보가 바뀜 — 다음 스캔에서 다시
  end if;

  -- 1) 같은 키의 편입 가능한 자동 묶음(OPEN, 발송처리 전) — 잠근 뒤 최신 상태로 다시 고른다
  select s.shipment_id into v_ship_id
    from public.fc_shipments s
   where s.status = 'OPEN' and s.pair_mode = 'AUTO' and s.auto_pair_key = v_key
     and s.dispatch_status = 'NONE'
     and exists (
       select 1
         from public.fc_shipment_orders so
         join public.fc_orders o on o.order_id = so.order_id
        where so.shipment_id = s.shipment_id and so.removed_at is null
          and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T' and not coalesce(o.canceled, false)
          and not coalesce(o.auto_pair_opt_out, false)
     )
   order by s.shipment_id
   limit 1;

  -- 1b) 012: 송장을 먼저 넣어 MANUAL 로 굳은 '단건(활성 주문 정확히 1건)' OPEN 묶음도 승격 편입한다.
  if v_ship_id is null then
    select s.shipment_id into v_ship_id
      from public.fc_shipments s
     where s.status = 'OPEN' and s.dispatch_status = 'NONE' and s.pair_mode = 'MANUAL'
       and s.auto_pair_key is null
       and (select count(*)
              from public.fc_shipment_orders so
             where so.shipment_id = s.shipment_id and so.removed_at is null) = 1
       and exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
            and not coalesce(o.canceled, false)
            and not coalesce(o.auto_pair_opt_out, false)
            and not (o.cancel_kind is not null and o.cancel_ack_at is null)
            and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       )
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
     order by s.shipment_id
     limit 1;
  end if;

  -- 1c) 013: 이미 발송 대기(PACKED · READY_NO_TRACKING, 카페24 전송 전)까지 넘어간 묶음과
  --     같은 수령인 이름의 추가 주문이 상품 포장으로 들어오면 자동으로 상품 포장(OPEN)으로 되돌린다.
  if v_ship_id is null then
    select s.shipment_id, s.status into v_ship_id, v_prev_status
      from public.fc_shipments s
     where s.status in ('PACKED', 'READY_NO_TRACKING')
       and coalesce(s.dispatch_status, 'NONE') = 'NONE'
       and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
       and exists (
         select 1
           from public.fc_shipment_orders so
          where so.shipment_id = s.shipment_id and so.removed_at is null
       )
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_orders o on o.order_id = so.order_id
          where so.shipment_id = s.shipment_id and so.removed_at is null
            and ( coalesce(o.auto_pair_opt_out, false)
               or upper(coalesce(o.paid, '')) <> 'T'
               or coalesce(o.canceled, false)
               or o.stage not in ('PACKED', 'READY_NO_TRACKING')
               or (o.cancel_kind is not null and o.cancel_ack_at is null) )
       )
       and ( s.auto_pair_key = v_key
          or exists (
            select 1
              from public.fc_shipment_orders so
              join public.fc_orders o on o.order_id = so.order_id
             where so.shipment_id = s.shipment_id and so.removed_at is null
               and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
          ) )
     order by s.shipment_id
     limit 1;
  end if;

  -- 잠가 둔 후보 밖의 묶음이 새로 후보가 됐다면 이번 호출은 건너뛴다(다음 스캔에서 올바른 순서로 잠근다).
  if v_ship_id is not null and not coalesce(v_ship_id = any(v_cand_ids), false) then
    return jsonb_build_object('ok', true, 'action', 'SKIP', 'reason', 'candidate_changed');
  end if;

  -- 016(H1): 1c 대상은 FOR UPDATE 로 잠근 뒤 fc_shipment_mutable 을 다시 검사한다.
  --   방금 전송 잡이 만들어졌으면(다른 트랜잭션이 먼저 잠그고 커밋) 복귀/병합하지 않고 건너뛴다.
  if v_ship_id is not null and v_prev_status is not null
     and coalesce((public.fc_shipment_mutable(v_ship_id)->>'mutable')::boolean, false) is not true then
    return jsonb_build_object('ok', true, 'action', 'SKIP', 'reason', 'not_mutable');
  end if;

  if v_ship_id is not null and v_prev_status is not null then
    v_reopened := true;
    -- 017: 기존 검수 유지 — 이미 검수된 기존 주문의 검수 기록(fc_shipment_orders.verified_at · verified_by,
    --     fc_orders.verified_at)을 지우지 않는다(fc_reset_shipment_verification 호출 안 함).
    --     기존 활성 주문은 상품 포장 탭 묶음 카드에 함께 보이도록 stage 만 PICKED 로 내린다(picked_at 보존).
    --     추가로 편입되는 주문만 verified_at NULL → 추가분만 스캔하면 전원 완료.
    --     tracking_no · carrier_code · carrier_name 은 그대로 보존한다.
    --     (handoff_method/handoff_note/handoff_at/handoff_by 는 READY_NO_TRACKING 에서도 항상 null 이라
    --      수동 fc_reopen_packed_shipment 와 같이 건드리지 않는다.)
    update public.fc_orders o
       set stage = 'PICKED', stage_updated_at = now()
      from public.fc_shipment_orders so
     where so.shipment_id = v_ship_id and so.removed_at is null
       and o.order_id = so.order_id
       and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false)
       and o.stage in ('PACKED', 'READY_NO_TRACKING');
    update public.fc_shipments
       set status = 'OPEN',
           packed_at = null,
           verified_at = null,
           verified_by = null,
           reopened_at = now(),
           reopened_reason = 'AUTO_MERGE',
           pair_mode = 'AUTO',
           auto_pair_key = v_key,
           dispatch_status = 'NONE',
           note = trim(coalesce(note, '') || ' | 발송 대기에서 자동 복귀 (추가 주문 합쳐짐 · 기존 검수 유지 · 추가분만 스캔)'),
           updated_at = now()
     where shipment_id = v_ship_id;
  end if;

  if v_ship_id is null then
    select count(*) into v_peer_cnt
      from public.fc_orders o
     where o.order_id <> v_oid
       and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
       and not (o.cancel_kind is not null and o.cancel_ack_at is null)
       and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_shipments s on s.shipment_id = so.shipment_id
          where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
       );
    if v_peer_cnt = 0 then
      return jsonb_build_object('ok', true, 'action', 'SINGLE', 'auto_pair_key', v_key);
    end if;
    insert into public.fc_shipments (
      store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
      recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
      created_by, source, pair_mode, auto_pair_key
    ) values (
      'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_oid, null,
      coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
      coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
      coalesce(nullif(v_order.receiver_name, ''), v_oid), v_today,
      'system:auto-pair', 'V2', 'AUTO', v_key
    ) returning shipment_id into v_ship_id;
    v_created := true;
  end if;

  v_had_verified := exists (
    select 1 from public.fc_shipment_orders so
     where so.shipment_id = v_ship_id and so.removed_at is null and so.verified_at is not null
  );

  -- 2) 이 주문 + 같은 키로 아직 묶이지 않은 발송 대기 주문을 편입
  for v_peer in
    select o.order_id
      from public.fc_orders o
     where (o.order_id = v_oid
            or (o.order_id <> v_oid
                and o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
                and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
                and not (o.cancel_kind is not null and o.cancel_ack_at is null)
                and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) = v_key
                and not exists (
                  select 1
                    from public.fc_shipment_orders so
                    join public.fc_shipments s on s.shipment_id = so.shipment_id
                   where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
                )))
     order by (o.order_id = v_oid) desc, o.ordered_at asc, o.order_id asc
  loop
    insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
    values (v_ship_id, v_peer.order_id, 'PAIRED', 'system:auto-pair');
    v_added := v_added + 1;
  end loop;

  if v_added = 0 then
    return jsonb_build_object('ok', true, 'action', 'ALREADY_LINKED', 'shipment_id', v_ship_id);
  end if;

  -- 017: 기존 검수 유지 — 이미 검수된 멤버가 있는 묶음에 추가 주문이 편입돼도(fc_reset_shipment_verification 호출 안 함)
  --   기존 검수 기록(verified_at · verified_by)은 그대로 두고, 새로 편입된 주문만 verified_at NULL 로 들어온다.
  if v_had_verified and not v_reopened then
    update public.fc_shipments
       set note = trim(coalesce(note, '') || ' | 수령인 자동 편입 (기존 검수 유지 · 추가분만 스캔)')
     where shipment_id = v_ship_id;
  end if;

  update public.fc_shipments set pair_mode = 'AUTO', auto_pair_key = v_key where shipment_id = v_ship_id;
  perform public.fc_recompute_shipment(v_ship_id);

  if v_reopened then
    return jsonb_build_object('ok', true,
      'action', 'REOPENED_MERGED', 'reopened', true, 'prev_status', v_prev_status,
      'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', false,
      'kept_verified', v_had_verified,
      'auto_pair_key', v_key,
      'tracking_no', (select s2.tracking_no from public.fc_shipments s2 where s2.shipment_id = v_ship_id));
  end if;

  return jsonb_build_object('ok', true,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', false,
    'kept_verified', v_had_verified,
    'auto_pair_key', v_key);
end;
$function$;

-- ---------------------------------------------------------------------
-- 2. fc_auto_pair_all
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_auto_pair_all()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_oid text;
  v_res jsonb;
  v_actions int := 0;
  v_groups int := 0;
  v_merged int := 0;
  v_linked int := 0;
  v_reopened int := 0;
  v_kept int := 0;
begin
  for v_oid in
    select o.order_id
      from public.fc_orders o
     where o.stage = 'PICKED' and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false) and not coalesce(o.auto_pair_opt_out, false)
       and not (o.cancel_kind is not null and o.cancel_ack_at is null)
       and not exists (
         select 1
           from public.fc_shipment_orders so
           join public.fc_shipments s on s.shipment_id = so.shipment_id
          where so.order_id = o.order_id and so.removed_at is null and s.status <> 'VOIDED'
       )
     order by o.ordered_at asc, o.order_id asc
     limit 300
  loop
    v_res := public.fc_auto_pair_order(v_oid);
    if coalesce(v_res->>'action', '') in ('CREATED', 'MERGED', 'REOPENED_MERGED') then
      v_actions := v_actions + 1;
      v_linked := v_linked + coalesce((v_res->>'added')::int, 0);
      if coalesce((v_res->>'kept_verified')::boolean, false) then
        v_kept := v_kept + 1;
      end if;
      if v_res->>'action' = 'CREATED' then
        v_groups := v_groups + 1;
      elsif v_res->>'action' = 'MERGED' then
        v_merged := v_merged + 1;
      else
        v_reopened := v_reopened + 1;
      end if;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'actions', v_actions, 'groups_created', v_groups,
                            'merged', v_merged, 'linked', v_linked, 'reopened', v_reopened,
                            'kept_verified', v_kept);
end;
$function$;

-- ---------------------------------------------------------------------
-- 3. fc_merge_into_shipment
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_merge_into_shipment(p_target_shipment_id bigint, p_order_ids text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_target record;
  v_mut jsonb;
  v_ids text[];
  v_oid text;
  v_o record;
  v_link record;
  v_src record;
  v_lock_ids bigint[];
  v_lid bigint;
  v_tmp bigint;
  v_src_ship_ids bigint[] := '{}'::bigint[];
  v_added int := 0;
  v_existing int := 0;
  v_ids_json jsonb;
  v_bad text;
  v_kept_verified boolean := false;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if p_order_ids is null or coalesce(array_length(p_order_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '합칠 주문서가 없습니다');
  end if;
  select array_agg(distinct trim(x) order by trim(x)) into v_ids
    from unnest(p_order_ids) x where coalesce(trim(x), '') <> '';
  if coalesce(array_length(v_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '합칠 주문서가 없습니다');
  end if;

  -- 잠금 순서: 관련 fc_shipments(shipment_id ASC) → fc_orders(order_id ASC)
  v_lock_ids := array_append(v_lock_ids, p_target_shipment_id);
  for v_src in
    select distinct so.shipment_id
      from public.fc_shipment_orders so
     where so.order_id = any(v_ids) and so.removed_at is null
  loop
    if not (v_src.shipment_id = any(v_lock_ids)) then
      v_lock_ids := array_append(v_lock_ids, v_src.shipment_id);
    end if;
  end loop;
  select array_agg(x order by x) into v_lock_ids from unnest(v_lock_ids) x;
  foreach v_lid in array v_lock_ids loop
    select s.shipment_id into v_tmp from public.fc_shipments s where s.shipment_id = v_lid for update;
  end loop;

  select * into v_target from public.fc_shipments where shipment_id = p_target_shipment_id;
  if v_target.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '합칠 묶음을 찾을 수 없습니다');
  end if;
  v_mut := public.fc_shipment_mutable(p_target_shipment_id);
  if not coalesce((v_mut->>'mutable')::boolean, false) then
    if v_mut->>'reason' = 'dispatched' then
      return jsonb_build_object('ok', false, 'error', 'shipment_locked_dispatched',
        'message', '이미 발송처리된 묶음에는 주문을 더 합칠 수 없습니다');
    end if;
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '지금은 이 묶음에 주문을 합칠 수 없습니다 (' || coalesce(v_mut->>'reason', '') || ')');
  end if;
  v_bad := public.fc_shipment_pending_cancel(p_target_shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '합칠 묶음에 취소 확인 대기 중인 주문이 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  -- 주문 잠금(오름차순)
  foreach v_oid in array v_ids loop
    select * into v_o from public.fc_orders where order_id = v_oid for update;
    if v_o.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_oid);
    end if;
    if coalesce(v_o.canceled, false) or coalesce(v_o.stage, '') = 'CANCELED' or upper(coalesce(v_o.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'not_eligible',
        'message', '입금완료·취소 아님 주문서만 합칠 수 있습니다: ' || v_oid);
    end if;
    if v_o.cancel_kind is not null and v_o.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if v_o.stage <> 'PICKED' then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '발송 대기(PICKED) 상태 주문서만 합칠 수 있습니다: ' || v_oid || ' (' || coalesce(v_o.stage, '') || ')');
    end if;
    if upper(coalesce(v_o.cafe24_status, '')) in ('N30', 'N40', 'N50') then
      return jsonb_build_object('ok', false, 'error', 'not_eligible',
        'message', '이미 카페24에서 발송된 주문서입니다: ' || v_oid);
    end if;
  end loop;

  foreach v_oid in array v_ids loop
    select so.id, so.shipment_id into v_link
      from public.fc_shipment_orders so
     where so.order_id = v_oid and so.removed_at is null
     order by so.id desc limit 1
     for update;
    if v_link.id is null then
      insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
      values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
      v_added := v_added + 1;
    elsif v_link.shipment_id = p_target_shipment_id then
      v_existing := v_existing + 1;
    else
      select * into v_src from public.fc_shipments where shipment_id = v_link.shipment_id;
      if v_src.status = 'VOIDED' then
        update public.fc_shipment_orders
           set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
         where id = v_link.id;
        insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
        values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
        v_added := v_added + 1;
      else
        v_mut := public.fc_shipment_mutable(v_link.shipment_id);
        if not coalesce((v_mut->>'mutable')::boolean, false)
           or coalesce(v_src.tracking_no, '') <> '' then
          return jsonb_build_object('ok', false, 'error', 'source_has_other_tracking',
            'message', '주문서 ' || v_oid || ' 는 다른 송장 묶음(#' || v_link.shipment_id ||
                       ')에 들어 있습니다. 먼저 [이 주문 빼기] 후 합치세요');
        end if;
        -- 송장 없는 OPEN 임시 묶음에서 옮겨온다
        update public.fc_shipment_orders
           set removed_at = now(), removed_reason = 'MERGED_INTO_SHIPMENT'
         where id = v_link.id;
        if not (v_link.shipment_id = any(v_src_ship_ids)) then
          v_src_ship_ids := array_append(v_src_ship_ids, v_link.shipment_id);
        end if;
        insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
        values (p_target_shipment_id, v_oid, 'PAIRED', v_actor);
        v_added := v_added + 1;
      end if;
    end if;
  end loop;

  if v_added = 0 then
    return jsonb_build_object('ok', true, 'shipment_id', p_target_shipment_id, 'action', 'ALREADY',
                              'added', 0, 'already', v_existing, 'reset_verification', false,
                              'status', v_target.status, 'tracking_no', v_target.tracking_no);
  end if;

  -- 017: 기존 검수 유지 — 기존 멤버의 검수 기록(fc_shipment_orders.verified_at · verified_by,
  --   fc_orders.verified_at)은 지우지 않는다(fc_reset_shipment_verification 호출 안 함).
  --   새로 합친 주문만 verified_at NULL 로 들어와 그 주문만 다시 스캔하면 된다.
  --   기존 활성 주문 중 발송 대기(PACKED · READY_NO_TRACKING)로 넘어가 있던 주문은 상품 포장 탭
  --   묶음 카드에 함께 보이도록 stage 만 PICKED 로 내린다(picked_at · verified_at 은 덮어쓰지 않는다).
  update public.fc_orders o
     set stage = 'PICKED', stage_updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_target_shipment_id and so.removed_at is null
     and o.order_id = so.order_id
     and upper(coalesce(o.paid, '')) = 'T'
     and not coalesce(o.canceled, false)
     and o.stage in ('PACKED', 'READY_NO_TRACKING');

  update public.fc_shipments
     set status = 'OPEN', packed_at = null, verified_at = null, verified_by = null,
         note = trim(coalesce(note, '') || ' | 추가 주문 합치기 (기존 검수 유지 · 추가분만 스캔)'),
         updated_at = now()
   where shipment_id = p_target_shipment_id;

  perform public.fc_recompute_shipment(p_target_shipment_id);

  foreach v_lid in array v_src_ship_ids loop
    perform public.fc_recompute_shipment(v_lid);
  end loop;

  select exists (
    select 1 from public.fc_shipment_orders so
     where so.shipment_id = p_target_shipment_id and so.removed_at is null and so.verified_at is not null
  ) into v_kept_verified;

  select coalesce(jsonb_agg(so.order_id order by so.id), '[]'::jsonb) into v_ids_json
    from public.fc_shipment_orders so
   where so.shipment_id = p_target_shipment_id and so.removed_at is null;

  return jsonb_build_object('ok', true, 'shipment_id', p_target_shipment_id, 'action', 'MERGED',
    'added', v_added, 'already', v_existing, 'reset_verification', false,
    'kept_verified', v_kept_verified, 'status', 'OPEN',
    'tracking_no', v_target.tracking_no, 'order_ids', v_ids_json,
    'voided_shipments', to_jsonb(v_src_ship_ids));
end;
$function$;

-- ---------------------------------------------------------------------
-- 4. fc_pair_orders
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_pair_orders(p_order_ids text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_ids text[];
  v_id text;
  v_order record;
  v_link record;
  v_ship_ids bigint[];
  v_target bigint;
  v_created boolean := false;
  v_first record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_count int := 0;
  v_existing int := 0;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if p_order_ids is null or coalesce(array_length(p_order_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '짝짓기할 주문서를 고르세요');
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_order_ids) x where x is not null;
  if coalesce(array_length(v_ids, 1), 0) < 2 then
    return jsonb_build_object('ok', false, 'error', 'bad_request', 'message', '짝짓기는 주문서 2장 이상을 선택하세요');
  end if;

  -- 016(M1): 락 순서를 shipments → orders 로 통일한다(폴러 fc_apply_order_state 와 같은 순서).
  --   이 주문들에 지금 연결된 묶음을 shipment_id 오름차순으로 먼저 잠근다.
  select coalesce(array_agg(distinct so.shipment_id order by so.shipment_id), '{}'::bigint[])
    into v_ship_ids
    from public.fc_shipment_orders so
   where so.order_id = any(v_ids) and so.removed_at is null;
  if coalesce(array_length(v_ship_ids, 1), 0) > 0 then
    perform 1 from public.fc_shipments s
     where s.shipment_id = any(v_ship_ids)
     order by s.shipment_id
       for update;
  end if;

  v_ship_ids := '{}'::bigint[];
  foreach v_id in array v_ids loop
    select * into v_order from public.fc_orders where order_id = v_id for update;
    if v_order.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_id);
    end if;
    if v_order.canceled or upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'not_eligible', 'message', '입금완료 주문서만 짝짓기할 수 있습니다: ' || v_id);
    end if;
    if v_order.stage <> 'PICKED' then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '발송 대기(PICKED) 상태 주문서만 짝짓기할 수 있습니다: ' || v_id || ' (' || v_order.stage || ')');
    end if;
    select so.shipment_id, s.status as sh_status, s.tracking_no, s.dispatch_status
      into v_link
      from public.fc_shipment_orders so
      join public.fc_shipments s on s.shipment_id = so.shipment_id
     where so.order_id = v_id and so.removed_at is null
     limit 1;
    if v_link.shipment_id is not null then
      if coalesce(v_link.tracking_no, '') <> ''
         or v_link.sh_status not in ('OPEN')
         or v_link.dispatch_status in ('SENT', 'PARTIAL') then
        return jsonb_build_object('ok', false, 'error', 'locked_group',
          'message', '송장이 입력됐거나 검수된 묶음은 먼저 [짝짓기 해제] 후 다시 짝짓기하세요 (' || v_id || ')');
      end if;
      -- 017: 이미 검수된 멤버가 있는 OPEN 묶음에도 추가 주문을 짝지을 수 있다 —
      --   기존 멤버의 검수 기록(verified_at · verified_by)은 그대로 유지하고 새 멤버만 다시 스캔한다.
      --   (송장번호가 입력된 묶음 · OPEN 이 아닌 묶음은 위에서 계속 막는다)
      if not (v_link.shipment_id = any(v_ship_ids)) then
        -- 위에서 못 본 새 연결이면 여기서 묶음 행을 잠근다(이미 잠겼으면 그대로).
        perform 1 from public.fc_shipments s where s.shipment_id = v_link.shipment_id for update;
        v_ship_ids := array_append(v_ship_ids, v_link.shipment_id);
      end if;
    end if;
  end loop;

  if coalesce(array_length(v_ship_ids, 1), 0) > 1 then
    return jsonb_build_object('ok', false, 'error', 'multi_group',
      'message', '서로 다른 묶음에 속한 주문서가 섞여 있습니다. 먼저 [짝짓기 해제] 후 다시 선택하세요');
  elsif array_length(v_ship_ids, 1) = 1 then
    v_target := v_ship_ids[1];
    update public.fc_shipments set updated_at = now() where shipment_id = v_target;
  else
    v_target := null;
  end if;

  if v_target is null then
    select * into v_first from public.fc_orders where order_id = v_ids[1];
    insert into public.fc_shipments (
      store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
      recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
      created_by, source
    ) values (
      'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', v_first.order_id, null,
      coalesce(v_first.receiver_name, ''), coalesce(v_first.receiver_phone, ''),
      coalesce(v_first.receiver_address, ''), coalesce(v_first.shipping_memo, ''),
      coalesce(nullif(v_first.receiver_name, ''), v_first.order_id), v_today, v_actor, 'V2'
    ) returning shipment_id into v_target;
    v_created := true;
  end if;

  foreach v_id in array v_ids loop
    select so.id into v_link from public.fc_shipment_orders so
     where so.order_id = v_id and so.removed_at is null limit 1;
    if v_link.id is null then
      insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
      values (v_target, v_id, 'PAIRED', v_actor);
      v_count := v_count + 1;
    else
      v_existing := v_existing + 1;
    end if;
  end loop;

  if not v_created and v_count = 0 then
    return jsonb_build_object('ok', true, 'shipment_id', v_target, 'action', 'ALREADY', 'order_ids', to_jsonb(v_ids), 'count', 0);
  end if;

  -- 017: 새 멤버가 들어와도 기존 멤버의 검수 기록(fc_shipment_orders.verified_at · verified_by)은 그대로 둔다
  --   (fc_reset_shipment_verification 호출 안 함 · 새 링크는 verified_at NULL — 추가분만 스캔).
  --   기존 멤버가 발송 대기(PACKED · READY_NO_TRACKING)까지 넘어가 있던 경우 상품 포장 탭에 함께 보이도록
  --   stage 만 PICKED 로 내리고 묶음을 OPEN 으로 되돌린다(picked_at · verified_at 은 덮어쓰지 않는다).
  if not v_created then
    update public.fc_orders o
       set stage = 'PICKED', stage_updated_at = now()
      from public.fc_shipment_orders so
     where so.shipment_id = v_target and so.removed_at is null
       and o.order_id = so.order_id
       and upper(coalesce(o.paid, '')) = 'T'
       and not coalesce(o.canceled, false)
       and o.stage in ('PACKED', 'READY_NO_TRACKING');
    update public.fc_shipments
       set status = 'OPEN', packed_at = null, verified_at = null, verified_by = null
     where shipment_id = v_target;
    perform public.fc_recompute_shipment(v_target);
  end if;
  select * into v_first from public.fc_orders where order_id = v_ids[1];
  update public.fc_shipments
     set primary_order_id = v_first.order_id,
         recipient_name = coalesce(v_first.receiver_name, ''),
         recipient_phone = coalesce(v_first.receiver_phone, ''),
         recipient_address = coalesce(v_first.receiver_address, ''),
         shipping_memo = coalesce(v_first.shipping_memo, ''),
         box_label = coalesce(nullif(v_first.receiver_name, ''), v_first.order_id),
         wave_date = v_today,
         updated_at = now()
   where shipment_id = v_target;

  return jsonb_build_object('ok', true, 'shipment_id', v_target,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'order_ids', to_jsonb(v_ids), 'count', v_count,
    'reset_verification', false,
    'kept_verified', (select exists (select 1 from public.fc_shipment_orders so
                                      where so.shipment_id = v_target and so.removed_at is null
                                        and so.verified_at is not null)));
end;
$function$;

-- ---------------------------------------------------------------------
-- 5. fc_verify_order_in_shipment
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_verify_order_in_shipment(p_tracking_no text, p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_tracking text := regexp_replace(coalesce(p_tracking_no, ''), '[^0-9]', '', 'g');
  v_oid text := trim(coalesce(p_order_id, ''));
  v_ship record;
  v_link record;
  v_order record;
  v_total int := 0;
  v_verified int := 0;
  v_bad text;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  if v_tracking = '' then
    return jsonb_build_object('ok', false, 'error', 'no_tracking', 'message', '송장번호를 먼저 스캔하세요');
  end if;
  select * into v_ship from public.fc_shipments
   where tracking_no = v_tracking and status <> 'VOIDED' limit 1
   for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'tracking_not_found',
      'message', '이 송장번호로 등록된 묶음이 없습니다: ' || v_tracking);
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', false, 'error', 'already_shipped', 'message', '이미 무송장 출고 완료된 묶음입니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'DISPATCH_PENDING')
     or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'already_dispatched', 'message', '이미 발송처리된 묶음입니다');
  end if;

  -- 취소 확인 대기 중인 주문이 있는 묶음은 검수할 수 없다
  v_bad := public.fc_shipment_pending_cancel(v_ship.shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '묶음에 취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  select * into v_link from public.fc_shipment_orders
   where shipment_id = v_ship.shipment_id and order_id = v_oid and removed_at is null
   for update;
  if v_link.id is null then
    return jsonb_build_object('ok', false, 'error', 'order_not_in_group',
      'message', '이 송장에 연결된 주문서가 아닙니다: ' || v_oid);
  end if;

  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다');
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled',
      'message', '취소된 주문서입니다 — [취소 확인]으로 묶음에서 빼세요: ' || v_oid);
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid',
      'message', '입금 전 주문서입니다: ' || v_oid);
  end if;
  if v_order.stage not in ('PICKED', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'not_picked',
      'message', '1차 피킹이 끝나지 않은 주문서입니다(현재 ' || v_order.stage || ')');
  end if;

  if v_link.verified_at is not null then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', v_oid, 'shipment_id', v_ship.shipment_id,
      'message', '이미 검수 완료된 주문서입니다');
  end if;

  update public.fc_shipment_orders
     set verified_at = now(), verified_by = v_actor
   where id = v_link.id;
  update public.fc_orders
     set stage = 'PACKED', verified_at = coalesce(verified_at, now()), stage_updated_at = now()
   where order_id = v_oid;

  select count(*), count(*) filter (where so.verified_at is not null)
    into v_total, v_verified
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T';

  if v_total > 0 and v_verified >= v_total then
    -- 017: 기존 검수를 유지한 채 추가분만 스캔해 전원(예: 10/11 → 11/11) 완료된 경우 —
    --   검수 기록이 있는 기존 주문 중 stage 가 PICKED 로 내려가 있던 주문도 다시 PACKED 로 올린다
    --   (상품 포장 탭에서 빠지고 [발송 대기]로 돌아간다. verified_at 은 덮어쓰지 않는다).
    update public.fc_orders o
       set stage = 'PACKED', verified_at = coalesce(o.verified_at, now()), stage_updated_at = now()
      from public.fc_shipment_orders so
     where so.shipment_id = v_ship.shipment_id and so.removed_at is null
       and o.order_id = so.order_id and so.verified_at is not null
       and o.stage = 'PICKED'
       and upper(coalesce(o.paid, '')) = 'T';
    update public.fc_shipments
       set status = 'PACKED', packed_at = coalesce(packed_at, now()), verified_at = coalesce(verified_at, now()),
           verified_by = coalesce(verified_by, v_actor), reopened_at = null, reopened_reason = null, updated_at = now()
     where shipment_id = v_ship.shipment_id;
  else
    update public.fc_shipments
       set updated_at = now()
     where shipment_id = v_ship.shipment_id;
  end if;

  return jsonb_build_object('ok', true, 'already', false, 'order_id', v_oid,
    'shipment_id', v_ship.shipment_id, 'verified_count', v_verified, 'total_count', v_total,
    'all_verified', v_total > 0 and v_verified >= v_total,
    'shipment_status', case when v_total > 0 and v_verified >= v_total then 'PACKED' else 'OPEN' end);
end;
$function$;
