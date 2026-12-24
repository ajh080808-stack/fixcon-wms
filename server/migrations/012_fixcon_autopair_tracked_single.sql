-- =====================================================================
-- 012_fixcon_autopair_tracked_single.sql — 픽스콘 WMS (멱등)
--   버그: 단건 주문에 먼저 송장을 넣은 뒤(fc_ensure_order_shipment → fc_set_tracking) 같은
--         수령인 이름의 추가 주문이 상품 포장에 들어오면 자동으로 안 묶이고 낱개로 남았다.
--   원인: fc_ensure_order_shipment 가 만드는 1건짜리 OPEN 묶음이 pair_mode='MANUAL',
--         auto_pair_key=NULL 로 굳었고(링크를 linked_by=사용자명으로 넣어
--         trg_fc_shipment_orders_manual_pair 가 MANUAL 로 덮어씀), fc_auto_pair_order 의
--         Step 1 은 pair_mode='AUTO' AND auto_pair_key=키 인 묶음만 찾고,
--         Step 2 는 아직 fc_shipment_orders 에 연결 안 된 주문만 찾아서
--         이미 1건이 연결된 그 단건 묶음은 어느 쪽에서도 안 걸렸다.
--   수정:
--     ① fc_ensure_order_shipment — 새 1건짜리 OPEN 묶음을 만들 때
--        auto_pair_opt_out=false 이고 수령인 키가 있으면 pair_mode='AUTO', auto_pair_key=키 로 생성.
--        (opt_out=true 주문은 기존처럼 MANUAL · NULL — [짝짓기 해제] 보호 유지)
--     ② fc_auto_pair_order — Step 1(기존 AUTO 묶음) 다음에 Step 1b 추가:
--        status='OPEN' · dispatch_status='NONE' · pair_mode='MANUAL' 인 묶음 중
--        활성 주문이 정확히 1건이고, 그 1건이 PICKED · paid='T' · 미취소 · opt_out 아님 ·
--        취소 확인 대기 아님 · 같은 수령인 키 · 수정 가능(fc_shipment_mutable) 이면
--        그 묶음에 편입하고 pair_mode='AUTO', auto_pair_key=키 로 승격한다.
--        · 수동으로 2건 이상 묶어 둔 MANUAL 묶음은 건드리지 않는다(단건만 승격).
--        · tracking_no · carrier_code · carrier_name 은 지우거나 덮어쓰지 않는다.
--        · 그 외 Step 2(아직 안 묶인 같은 이름 PICKED 주문 편입) · 검수 초기화 · 재계산은 기존 그대로.
--     ③ 백필 — 현재 OPEN · dispatch_status='NONE' · pair_mode='MANUAL' · 활성 1건인 묶음 중
--        위 조건을 만족하는 행의 pair_mode · auto_pair_key 만 갱신(송장·주문·검수·수량 무변경).
--   확인: [짝짓기 해제](fc_unpair_shipment) 는 removed_reason='UNPAIR' →
--         trg_fc_shipment_orders_unpair_opt_out 가 auto_pair_opt_out=true 를 찍으므로
--         해제한 주문은 다시 자동 합쳐지지 않는다(Step 1b 의 opt_out 조건이 막는다).
--   안전: 여러 번 실행 OK(멱등). 프론트엔드 변경 없음(loadPack → fc_auto_pair_scan 경로 그대로 동작).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. fc_ensure_order_shipment — 단건 OPEN 묶음도 AUTO · auto_pair_key 로 생성
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_ensure_order_shipment(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_order record;
  v_ship_id bigint;
  v_ship record;
  v_key text;
  v_auto boolean := false;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = p_order_id for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if upper(coalesce(v_order.paid, '')) <> 'T' then
    return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문입니다: ' || v_order.order_id);
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_order.order_id);
  end if;

  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = p_order_id and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id;
    if v_ship.status in ('OPEN', 'PACKED') then
      return jsonb_build_object('ok', true, 'shipment_id', v_ship_id, 'created', false);
    end if;
    -- 죽은 링크(VOIDED 묶음 잔여물 등)는 정리하고 새로 만든다
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
     where shipment_id = v_ship_id and order_id = p_order_id and removed_at is null;
    v_ship_id := null;
  end if;

  if v_order.stage <> 'PICKED' then
    return jsonb_build_object('ok', false, 'error', 'bad_stage',
      'message', '1차 피킹 완료(발송 대기)된 주문서만 송장을 넣을 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  -- 012: 송장을 먼저 넣어 만드는 1건짜리 OPEN 묶음은 자동 짝짓기 대상으로 표시한다.
  --      auto_pair_opt_out = true 인 주문([짝짓기 해제] 등)은 기존처럼 MANUAL · auto_pair_key NULL 로 남긴다.
  v_key := public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address);
  v_auto := (not coalesce(v_order.auto_pair_opt_out, false)) and v_key is not null;

  insert into public.fc_shipments (
    store_id, carrier_code, carrier_name, status, dispatch_status, primary_order_id, customer_key,
    recipient_name, recipient_phone, recipient_address, shipping_memo, box_label, wave_date,
    created_by, source, pair_mode, auto_pair_key
  ) values (
    'FIXCON_CAFE24', '0004', '로젠택배', 'OPEN', 'NONE', p_order_id, null,
    coalesce(v_order.receiver_name, ''), coalesce(v_order.receiver_phone, ''),
    coalesce(v_order.receiver_address, ''), coalesce(v_order.shipping_memo, ''),
    coalesce(nullif(v_order.receiver_name, ''), p_order_id), v_today, v_actor, 'V2',
    case when v_auto then 'AUTO' else 'MANUAL' end,
    case when v_auto then v_key else null end
  ) returning shipment_id into v_ship_id;
  insert into public.fc_shipment_orders (shipment_id, order_id, link_type, linked_by)
  values (v_ship_id, p_order_id, 'PAIRED', v_actor);
  -- linked_by = v_actor 인 링크 INSERT 는 trg_fc_shipment_orders_manual_pair 가 pair_mode 를
  -- MANUAL · auto_pair_key NULL 로 되돌리므로, 자동 짝짓기 가능한 단건만 생성 직후 AUTO 로 다시 표시한다.
  if v_auto then
    update public.fc_shipments
       set pair_mode = 'AUTO', auto_pair_key = v_key
     where shipment_id = v_ship_id;
  end if;
  return jsonb_build_object('ok', true, 'shipment_id', v_ship_id, 'created', true);
end;
$function$;

-- ---------------------------------------------------------------------
-- 2. fc_auto_pair_order — Step 1b: 송장 먼저 넣은 단건 MANUAL OPEN 묶음 승격 편입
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
begin
  select * into v_order from public.fc_orders where order_id = v_oid for update;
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

  -- 1) 같은 키의 편입 가능한 자동 묶음(OPEN, 발송처리 전)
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
   limit 1
   for update of s;

  -- 1b) 012: 송장을 먼저 넣어 MANUAL 로 굳은 '단건(활성 주문 정확히 1건)' OPEN 묶음도 승격 편입한다.
  --     · 사용자가 수동으로 여러 건을 묶어 둔 MANUAL 묶음(활성 2건 이상)은 건드리지 않는다.
  --     · 그 1건이 발송 대기(PICKED) · 결제 완료 · 미취소 · 자동짝짓기 해제 아님 · 취소 확인 대기 아님 ·
  --       이 주문과 같은 수령인 키이고, 발송처리 전(dispatch_status='NONE')이며 수정 가능(발송확정·전송잡 없음)할 때만.
  --     · tracking_no · carrier_code · carrier_name 은 이 함수 어디에서도 지우거나 덮어쓰지 않는다
  --       (승격 UPDATE 는 pair_mode · auto_pair_key 두 칸만 바꾼다).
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
     limit 1
     for update of s;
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

  if v_had_verified then
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set note = trim(coalesce(note, '') || ' | 수령인 자동 편입으로 2차 검수 초기화')
     where shipment_id = v_ship_id;
  end if;

  update public.fc_shipments set pair_mode = 'AUTO', auto_pair_key = v_key where shipment_id = v_ship_id;
  perform public.fc_recompute_shipment(v_ship_id);

  return jsonb_build_object('ok', true,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', v_had_verified,
    'auto_pair_key', v_key);
end;
$function$;

-- ---------------------------------------------------------------------
-- 3. 백필 — 이미 송장을 먼저 넣어 MANUAL 로 굳어 있던 '단건' OPEN 묶음을 AUTO 로 승격
--    대상: OPEN · dispatch_status='NONE' · pair_mode='MANUAL' · auto_pair_key IS NULL
--          · 활성 주문이 정확히 1건이고 그 주문이 PICKED · paid='T' · 미취소 · auto_pair_opt_out=false
--          · 취소 확인 대기 아님 · 발송처리 전(fc_shipment_mutable) · 수령인 키 존재
--    변경: fc_shipments.pair_mode · auto_pair_key · updated_at 만. 주문·송장번호(tracking_no)·
--          검수 상태·수량·링크는 전혀 바꾸지 않는다.
--    멱등: 두 번째 실행에서는 이미 AUTO 라 0건.
-- ---------------------------------------------------------------------
with cand as (
  select s.shipment_id,
         public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) as k
    from public.fc_shipments s
    join public.fc_shipment_orders so
      on so.shipment_id = s.shipment_id and so.removed_at is null
    join public.fc_orders o
      on o.order_id = so.order_id
   where s.status = 'OPEN'
     and s.dispatch_status = 'NONE'
     and s.pair_mode = 'MANUAL'
     and s.auto_pair_key is null
     and o.stage = 'PICKED'
     and upper(coalesce(o.paid, '')) = 'T'
     and not coalesce(o.canceled, false)
     and not coalesce(o.auto_pair_opt_out, false)
     and not (o.cancel_kind is not null and o.cancel_ack_at is null)
     and public.fc_recipient_pair_key(o.receiver_name, o.receiver_phone, o.receiver_address) is not null
     and (select count(*)
            from public.fc_shipment_orders so2
           where so2.shipment_id = s.shipment_id and so2.removed_at is null) = 1
     and coalesce((public.fc_shipment_mutable(s.shipment_id)->>'mutable')::boolean, false)
)
update public.fc_shipments s
   set pair_mode = 'AUTO',
       auto_pair_key = c.k,
       updated_at = now()
  from cand c
 where c.shipment_id = s.shipment_id;
