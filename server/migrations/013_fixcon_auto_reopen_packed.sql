-- =====================================================================
-- 013_fixcon_auto_reopen_packed.sql — 픽스콘 WMS (멱등 · 2회 실행 OK)
--   요청(재혁 님 2026-12-24):
--     "지금 발송대기까지 넘긴 물건이 또 추가가 들어와서 상품 포장으로 넘겼는데 이건 또 안합쳐졌어
--      그러면 이런 경우에 대기가 있는게 다시 포장으로 오고 합쳐지고 송장번호도 동일하게 들어가 있는
--      상태로 만들어주고 얘는 순서를 맨 위로 하면 될거같아"
--   문제: 이미 발송 대기(PACKED · READY_NO_TRACKING)까지 넘어간 묶음은 fc_auto_pair_order 의
--         Step 1(OPEN AUTO) · Step 1b(OPEN MANUAL 단건) 어느 쪽도 찾지 못해, 같은 수령인 이름의
--         추가 주문이 상품 포장(PICKED)으로 들어오면 새 묶음으로 낱개 처리됐다.
--   수정:
--     ① 스키마: fc_shipments.reopened_at timestamptz · reopened_reason text (ADD COLUMN IF NOT EXISTS)
--     ② fc_auto_pair_order — Step 1c 추가(Step 1 · 1b 둘 다 못 찾았을 때만):
--        status IN ('PACKED','READY_NO_TRACKING') · dispatch_status='NONE' · fc_shipment_mutable=true ·
--        활성 주문 모두 paid='T' · 미취소 · 취소 확인 대기 아님 · stage IN ('PACKED','READY_NO_TRACKING') ·
--        auto_pair_opt_out=true 주문 없음 · 활성 주문(또는 auto_pair_key)의 수령인 키 = v_key 인
--        가장 오래된 묶음 1건을 잠그고,
--          - fc_reset_shipment_verification 으로 주문 stage 를 PICKED 로 되돌리고 2차 검수 초기화
--            (picked_at 은 보존, 상태 OPEN · packed_at null · verified_at null)
--          - reopened_at = now() · reopened_reason = 'AUTO_MERGE' · pair_mode='AUTO' · auto_pair_key=v_key
--            · note 에 '발송 대기에서 자동 복귀 ...' 추가 · dispatch_status='NONE'
--            · tracking_no / carrier_code / carrier_name 은 그대로 보존 (어디에서도 지우지 않음)
--          - Step 2 편입 루프로 추가 주문(및 같은 이름 미연결 PICKED 주문)을 PAIRED 로 연결
--          - fc_recompute_shipment 호출 (검수 0건 → status OPEN 유지, tracking_no · reopened_* 유지)
--          - 반환: action='REOPENED_MERGED' · reopened=true · prev_status · added · verified_reset=true
--        기존 Step 1 · Step 1b 는 건드리지 않는다(일반 OPEN 합쳐짐은 reopened_at NULL · 원래 자리 고정).
--     ③ fc_auto_pair_all — REOPENED_MERGED 를 actions · linked 에 합산하고 'reopened' 건수 추가
--        (fc_auto_pair_scan 은 그대로 fc_auto_pair_all 을 반환 → 프론트 loadPack 이 토스트 표시).
--     ④ 재포장 완료 시 클리어: PACKED · READY_NO_TRACKING 으로 다시 넘어가는 곳에서
--        reopened_at = NULL · reopened_reason = NULL
--          - fc_verify_order_in_shipment (마지막 주문 검수 완료 → PACKED)
--          - fc_recompute_shipment (검수 전원 완료 → PACKED)
--          - fc_pack_shipment (OPEN → PACKED)
--          - fc_shipment_ready_no_tracking (OPEN/PACKED → READY_NO_TRACKING)
--        · 수동 [상품 포장으로 되돌리기] (fc_reopen_packed_shipment) · fc_reset_shipment_verification ·
--          fc_set_tracking 의 검수 초기화는 reopened_* 를 세팅하지도 지우지도 않는다.
--     ⑤ 백필 없음 — 기존 운영 행(reopened_at = NULL)은 이 SQL 이 한 행도 바꾸지 않는다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. 스키마 추가 (멱등)
-- ---------------------------------------------------------------------
alter table public.fc_shipments add column if not exists reopened_at timestamptz;
alter table public.fc_shipments add column if not exists reopened_reason text;

comment on column public.fc_shipments.reopened_at is
  '발송 대기(PACKED/READY_NO_TRACKING)에서 추가 주문 자동 합치기로 상품 포장(OPEN)에 복귀한 시각 (013)';
comment on column public.fc_shipments.reopened_reason is
  '자동 복귀 사유 — AUTO_MERGE(추가 주문 합쳐짐 · 송장 유지 · 재검수 필요). 재포장 완료 시 NULL 로 비운다 (013)';

-- ---------------------------------------------------------------------
-- 1. fc_auto_pair_order — Step 1c: 발송 대기 묶음 자동 복귀 + 추가 주문 합치기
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

  -- 1c) 013: 이미 발송 대기(PACKED · READY_NO_TRACKING, 카페24 전송 전)까지 넘어간 묶음과
  --     같은 수령인 이름의 추가 주문이 상품 포장으로 들어오면, 그 묶음을 자동으로 상품 포장(OPEN)으로
  --     되돌리고 송장번호는 그대로 유지한 채 추가 주문을 합친다(2차 검수 초기화 · 재포장 확인).
  --     · Step 1(OPEN AUTO) · Step 1b(OPEN MANUAL 단건)가 둘 다 못 찾았을 때만 시도한다.
  --     · 발송확정 송장(fc_dispatched_trackings) · 진행 중 전송잡 · SENT/PARTIAL ·
  --       SHIPPED/N30/N40/N50 주문은 fc_shipment_mutable 이 막는다(이중 차단).
  --     · [짝짓기 해제] 등으로 auto_pair_opt_out=true 가 된 주문이 하나라도 있으면 되돌리지 않는다.
  --     · tracking_no · carrier_code · carrier_name 은 절대 지우거나 덮어쓰지 않는다.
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
     limit 1
     for update of s;
  end if;

  if v_ship_id is not null and v_prev_status is not null then
    v_reopened := true;
    -- (1) 기존 활성 주문 전원을 상품 포장(PICKED)으로 복귀 + 2차 검수 초기화 + status OPEN · packed_at null.
    --     picked_at 은 덮어쓰지 않고 보존한다. tracking_no · carrier_code · carrier_name 도 그대로 둔다.
    --     (handoff_method/handoff_note/handoff_at/handoff_by 는 READY_NO_TRACKING 에서도 항상 null 이라
    --      수동 fc_reopen_packed_shipment 와 같이 건드리지 않는다.)
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set reopened_at = now(),
           reopened_reason = 'AUTO_MERGE',
           pair_mode = 'AUTO',
           auto_pair_key = v_key,
           dispatch_status = 'NONE',
           note = trim(coalesce(note, '') || ' | 발송 대기에서 자동 복귀 (추가 주문 합쳐짐 · 재포장/재검수 필요)'),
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

  if v_had_verified and not v_reopened then
    perform public.fc_reset_shipment_verification(v_ship_id);
    update public.fc_shipments
       set note = trim(coalesce(note, '') || ' | 수령인 자동 편입으로 2차 검수 초기화')
     where shipment_id = v_ship_id;
  end if;

  update public.fc_shipments set pair_mode = 'AUTO', auto_pair_key = v_key where shipment_id = v_ship_id;
  perform public.fc_recompute_shipment(v_ship_id);

  if v_reopened then
    return jsonb_build_object('ok', true,
      'action', 'REOPENED_MERGED', 'reopened', true, 'prev_status', v_prev_status,
      'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', true,
      'auto_pair_key', v_key,
      'tracking_no', (select s2.tracking_no from public.fc_shipments s2 where s2.shipment_id = v_ship_id));
  end if;

  return jsonb_build_object('ok', true,
    'action', case when v_created then 'CREATED' else 'MERGED' end,
    'shipment_id', v_ship_id, 'added', v_added, 'verified_reset', v_had_verified,
    'auto_pair_key', v_key);
end;
$function$;

-- ---------------------------------------------------------------------
-- 2. fc_auto_pair_all — REOPENED_MERGED 건수(reopened) 포함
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
                            'merged', v_merged, 'linked', v_linked, 'reopened', v_reopened);
end;
$function$;

-- ---------------------------------------------------------------------
-- 3. fc_recompute_shipment — 재포장 완료(PACKED) 시 reopened_* 클리어
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_recompute_shipment(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
  v_total int := 0;
  v_verified int := 0;
  v_first record;
begin
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- MANUAL_SHIPPED(무송장 출고 완료) 묶음도 건드리지 않는다(링크·상태 유지)
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'MANUAL_SHIPPED') then
    return jsonb_build_object('ok', true, 'status', v_ship.status, 'skipped', true);
  end if;

  select count(*), count(*) filter (where so.verified_at is not null)
    into v_total, v_verified
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id
     and so.removed_at is null
     and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T';

  if v_total = 0 then
    -- 남은 활성 링크 정리(시스템 사유 — auto_pair_opt_out 대상 아님)
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
     where shipment_id = p_shipment_id and removed_at is null and removed_reason is null;
    update public.fc_shipment_orders
       set removed_at = now(), removed_reason = 'SHIPMENT_VOIDED'
     where shipment_id = p_shipment_id and removed_at is null;
    update public.fc_shipments
       set status = 'VOIDED', voided_at = coalesce(voided_at, now()),
           tracking_no = case when tracking_no is not null
                              then null else tracking_no end,
           verified_at = null, verified_by = null, packed_at = null,
           dispatch_status = case when dispatch_status in ('SENT', 'PARTIAL') then dispatch_status else 'NONE' end,
           updated_at = now()
     where shipment_id = p_shipment_id;
    return jsonb_build_object('ok', true, 'status', 'VOIDED', 'total', 0, 'verified', 0);
  end if;

  -- v2.9: 무송장 포장 완료(READY_NO_TRACKING) 묶음은 재계산하지 않는다(발송 대기에서 출고 완료/되돌리기로만 변경).
  -- 다만 남은 주문이 0건이면 위에서 이미 VOIDED 처리했다.
  if v_ship.status = 'READY_NO_TRACKING' then
    return jsonb_build_object('ok', true, 'status', v_ship.status, 'skipped', true);
  end if;

  select o.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo
    into v_first
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
     and upper(coalesce(o.paid, '')) = 'T'
   order by so.id asc
   limit 1;

  if v_verified >= v_total then
    update public.fc_shipments
       set status = case when status = 'DISPATCH_PENDING' then 'DISPATCH_PENDING' else 'PACKED' end,
           packed_at = coalesce(packed_at, now()),
           verified_at = coalesce(verified_at, now()),
           reopened_at = null, reopened_reason = null,
           primary_order_id = coalesce(primary_order_id, v_first.order_id),
           recipient_name = coalesce(v_first.receiver_name, recipient_name),
           recipient_phone = coalesce(v_first.receiver_phone, recipient_phone),
           recipient_address = coalesce(v_first.receiver_address, recipient_address),
           shipping_memo = coalesce(v_first.shipping_memo, shipping_memo),
           box_label = coalesce(nullif(v_first.receiver_name, ''), box_label),
           updated_at = now()
     where shipment_id = p_shipment_id;
    update public.fc_orders o
       set stage = 'PACKED', verified_at = coalesce(o.verified_at, now()), stage_updated_at = now()
      from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and o.order_id = so.order_id and so.verified_at is not null
       and o.stage in ('PICKED', 'PACKED')
       and upper(coalesce(o.paid, '')) = 'T';
  else
    update public.fc_shipments
       set status = 'OPEN', verified_at = null, verified_by = null, packed_at = null,
           primary_order_id = v_first.order_id,
           recipient_name = coalesce(v_first.receiver_name, ''),
           recipient_phone = coalesce(v_first.receiver_phone, ''),
           recipient_address = coalesce(v_first.receiver_address, ''),
           shipping_memo = coalesce(v_first.shipping_memo, ''),
           box_label = coalesce(nullif(v_first.receiver_name, ''), box_label),
           updated_at = now()
     where shipment_id = p_shipment_id;
  end if;

  return jsonb_build_object('ok', true, 'status', case when v_verified >= v_total then 'PACKED' else 'OPEN' end,
                            'total', v_total, 'verified', v_verified);
end;
$function$;

-- ---------------------------------------------------------------------
-- 4. fc_verify_order_in_shipment — 마지막 검수 완료(PACKED) 시 reopened_* 클리어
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

-- ---------------------------------------------------------------------
-- 5. fc_pack_shipment — PACKED 전환 시 reopened_* 클리어
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_pack_shipment(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
  v_missing int;
  v_orders int;
  v_serials int;
  v_bad record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 검수 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '박스를 찾을 수 없습니다');
  end if;
  if v_ship.status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'bad_status', 'message', 'OPEN 상태의 박스만 출고 완료할 수 있습니다(현재 ' || v_ship.status || ')');
  end if;
  if v_ship.tracking_no is null or v_ship.tracking_no = '' then
    return jsonb_build_object('ok', false, 'error', 'no_tracking', 'message', '송장번호를 먼저 입력하세요');
  end if;

  select count(*) into v_orders from public.fc_shipment_orders where shipment_id = p_shipment_id and removed_at is null;
  if v_orders = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '박스에 연결된 주문이 없습니다');
  end if;

  select oi.order_item_id, oi.product_name, oi.option_name,
         greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) as needed, oi.boxed_qty
    into v_bad
    from public.fc_shipment_orders so
    join public.fc_order_items oi on oi.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.item_status not in ('CANCELED', 'SHIPPED')
     and oi.boxed_qty < greatest(0, oi.ordered_qty - oi.canceled_qty - oi.shipped_qty)
   limit 1;
  if v_bad.order_item_id is not null then
    select coalesce(sum(greatest(0, (oi.ordered_qty - oi.canceled_qty - oi.shipped_qty) - oi.boxed_qty)), 0)
      into v_missing
      from public.fc_shipment_orders so
      join public.fc_order_items oi on oi.order_id = so.order_id
     where so.shipment_id = p_shipment_id and so.removed_at is null
       and oi.item_status not in ('CANCELED', 'SHIPPED');
    return jsonb_build_object('ok', false, 'error', 'not_complete', 'missing', v_missing,
      'message', '아직 스캔하지 않은 수량이 ' || v_missing || '개 남았습니다');
  end if;

  if exists (
    select 1 from public.fc_shipment_serials
     where shipment_id = p_shipment_id and released_at is null and unpick_requested
  ) then
    return jsonb_build_object('ok', false, 'error', 'unpick_pending',
      'message', '취소된 주문 품목의 시리얼을 먼저 박스에서 빼고 [실물 회수 확인]을 눌러 주세요');
  end if;

  update public.fc_shipments
     set status = 'PACKED', packed_at = now(), dispatch_status = 'PENDING',
         reopened_at = null, reopened_reason = null, updated_at = now()
   where shipment_id = p_shipment_id;

  update public.fc_order_items oi
     set item_status = 'PACKED', updated_at = now()
    from public.fc_shipment_orders so
   where so.shipment_id = p_shipment_id and so.removed_at is null
     and oi.order_id = so.order_id
     and oi.item_status in ('BOXED', 'RESERVED', 'PARTIAL_SHORT', 'BACKORDER', 'PENDING');

  select count(*) into v_serials from public.fc_shipment_serials
   where shipment_id = p_shipment_id and released_at is null;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'PACKED',
                            'order_count', v_orders, 'serial_count', v_serials);
end;
$function$;

-- ---------------------------------------------------------------------
-- 6. fc_shipment_ready_no_tracking — READY_NO_TRACKING 전환 시 reopened_* 클리어
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fc_shipment_ready_no_tracking(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor text := public.fc_actor_name();
  v_ship record;
  v_order record;
  v_oids text[] := '{}'::text[];
  v_oid text;
  v_cnt int := 0;
  v_bad text;
  v_old_tracking text;
  v_link record;
  v_now timestamptz := now();
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음은 포장 완료할 수 없습니다');
  end if;
  if v_ship.status = 'READY_NO_TRACKING' then
    return jsonb_build_object('ok', true, 'already', true, 'shipment_id', p_shipment_id,
      'status', 'READY_NO_TRACKING', 'mode', 'GROUP',
      'count', (select count(*) from public.fc_shipment_orders so where so.shipment_id = p_shipment_id and so.removed_at is null));
  end if;
  if v_ship.status not in ('OPEN', 'PACKED')
     or coalesce(v_ship.dispatch_status, 'NONE') in ('PENDING', 'SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '이미 처리가 끝난 묶음은 무송장 포장 완료할 수 없습니다(묶음 #' || p_shipment_id || ' · ' || v_ship.status || ')');
  end if;

  v_bad := public.fc_shipment_pending_cancel(p_shipment_id);
  if v_bad is not null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '취소 확인 대기 중인 주문서가 있습니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_bad);
  end if;

  for v_link in
    select so.order_id from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
     order by so.order_id asc
  loop
    v_oids := array_append(v_oids, v_link.order_id);
  end loop;
  if coalesce(array_length(v_oids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'no_orders', 'message', '묶음에 연결된 주문서가 없습니다');
  end if;

  -- 잠금 순서: fc_shipments → fc_orders(order_id 오름차순)
  foreach v_oid in array v_oids loop
    select * into v_order from public.fc_orders where order_id = v_oid for update;
    if v_order.order_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문서를 찾을 수 없습니다: ' || v_oid);
    end if;
    if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
      return jsonb_build_object('ok', false, 'error', 'canceled',
        'message', '취소된 주문서가 묶음에 있습니다 — [취소 확인] 후 다시 시도하세요: ' || v_oid);
    end if;
    if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
      return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
        'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
    end if;
    if upper(coalesce(v_order.paid, '')) <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'unpaid', 'message', '입금 전 주문서입니다: ' || v_oid);
    end if;
    if v_order.stage not in ('PICKED', 'PACKED') then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '1차 피킹 완료 후에만 무송장 포장 완료할 수 있습니다: ' || v_oid || ' (' || coalesce(v_order.stage, '') || ')');
    end if;
  end loop;

  -- 주문은 아직 출고하지 않는다(재고·시리얼 확정 금지) — 발송 대기에서 출고 방식을 고르고 [출고 완료]
  foreach v_oid in array v_oids loop
    update public.fc_orders
       set stage = 'READY_NO_TRACKING', verified_at = coalesce(verified_at, v_now), stage_updated_at = v_now
     where order_id = v_oid;
    v_cnt := v_cnt + 1;
  end loop;

  update public.fc_shipment_orders
     set verified_at = coalesce(verified_at, v_now), verified_by = coalesce(verified_by, v_actor)
   where shipment_id = p_shipment_id and removed_at is null;

  v_old_tracking := nullif(coalesce(v_ship.tracking_no, ''), '');
  update public.fc_shipments
     set status = 'READY_NO_TRACKING',
         tracking_no = null,
         verified_at = coalesce(verified_at, v_now),
         verified_by = coalesce(verified_by, v_actor),
         packed_at = coalesce(packed_at, v_now),
         dispatch_status = 'NONE',
         reopened_at = null, reopened_reason = null,
         note = trim(coalesce(note, '') || ' | 무송장 포장 완료 ' || v_cnt || '장' ||
                case when v_old_tracking is not null then ' old_tracking=' || v_old_tracking else '' end),
         updated_at = v_now
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'READY_NO_TRACKING',
    'mode', 'GROUP', 'count', v_cnt, 'order_ids', to_jsonb(v_oids),
    'tracking_cleared', v_old_tracking, 'actor', v_actor);
end;
$function$;
