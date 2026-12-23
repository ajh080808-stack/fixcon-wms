-- =====================================================================
-- 008_fixcon_v2_name_pair_and_bulk_dispatch.sql — 픽스콘 출고센터 v2.8.0 (멱등)
--   ① 배송방법(carrier_kind: ROGEN / SAME_DAY_ADD / QUICK / VISIT / FIXCON ...)은
--      참고 배지로만 표시한다. 자동 짝짓기·버튼 노출·출고 경로의 절대 조건으로 쓰지 않는다.
--   ② 자동 짝짓기 기준 = 정규화 수령인 이름만(fc_recipient_pair_key). 배송방법·연락처·주소 무관.
--      빈 이름은 자동 묶기 제외. [짝짓기 해제](auto_pair_opt_out) · 수동 짝짓기/분리/합치기는 그대로.
--   ③ 무송장 출고 완료를 모든 주문·모든 묶음에서 개방 + 묶음 단위 일괄 완료 버그 수정.
--      - fc_shipment_manual_ship(bigint) 신규: 묶음에 연결된 주문 전부를 한 번에 출고 확정하고
--        묶음(fc_shipments)을 풀지 않고 status='MANUAL_SHIPPED' 로 남긴다(완료 탭 묶음 카드 유지).
--      - fc_order_manual_ship(text): 활성 묶음이 있으면 fc_shipment_manual_ship 으로 위임한다
--        (기존에는 주문 1건만 묶음에서 빼고 따로 출고되어 짝이 풀렸다).
--   ④ fc_shipments.status CHECK 에 'MANUAL_SHIPPED' 추가, manual_shipped_at/by 컬럼 추가.
--      fc_recompute_shipment 는 MANUAL_SHIPPED 를 건드리지 않는다. fc_unpair_shipment·검수는 막는다.
--   안전: 기존 라이브 데이터 삭제·재고 수량 변경 없음. 멱등(여러 번 실행 OK).
--   기존 라이브 AUTO OPEN/PACKED 묶음의 auto_pair_key 는 새 이름 키로 다시 맞춘다(없으면 0건).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 스키마 — 묶음 상태 MANUAL_SHIPPED · 무송장 출고 메타 컬럼
-- ---------------------------------------------------------------------
alter table public.fc_shipments add column if not exists manual_shipped_at timestamptz;
alter table public.fc_shipments add column if not exists manual_shipped_by text;

alter table public.fc_shipments drop constraint if exists fc_shipments_status_check;
alter table public.fc_shipments add constraint fc_shipments_status_check
  check (status in ('OPEN','PACKED','DISPATCH_PENDING','DISPATCHED','PARTIAL_DISPATCHED','MANUAL_SHIPPED','VOIDED'));

comment on column public.fc_shipments.manual_shipped_at is '무송장 출고 완료 시각(묶음 단위)';
comment on column public.fc_shipments.manual_shipped_by is '무송장 출고 완료 처리자';

-- ---------------------------------------------------------------------
-- 2. 자동 짝짓기 키 — 정규화 수령인 이름만 (배송방법·연락처·주소 무관)
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fc_recipient_pair_key(p_name text, p_phone text, p_address text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- v2.8: 정규화 수령인 이름만으로 묶는다(배송방법·연락처·주소 무관). 빈 이름은 null.
  -- p_phone · p_address 인자는 기존 호출 시그니처 호환용이며 키에 쓰지 않는다.
  select nullif(public.fc_norm_pair_text(p_name), '');
$function$;


-- ---------------------------------------------------------------------
-- 3. 자동 짝짓기 — 배송방법 필터 제거(이름만) · 취소 확인 대기 주문 제외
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
          and o.stage = 'PICKED' and not coalesce(o.canceled, false)
          and not coalesce(o.auto_pair_opt_out, false)
     )
   order by s.shipment_id
   limit 1
   for update of s;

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
    if coalesce(v_res->>'action', '') in ('CREATED', 'MERGED') then
      v_actions := v_actions + 1;
      v_linked := v_linked + coalesce((v_res->>'added')::int, 0);
      if v_res->>'action' = 'CREATED' then
        v_groups := v_groups + 1;
      else
        v_merged := v_merged + 1;
      end if;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'actions', v_actions, 'groups_created', v_groups,
                            'merged', v_merged, 'linked', v_linked);
end;
$function$;


-- ---------------------------------------------------------------------
-- 4. 묶음 재계산 — 무송장 출고 완료(MANUAL_SHIPPED) 묶음은 건드리지 않는다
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
     and not coalesce(o.canceled, false);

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

  select o.order_id, o.receiver_name, o.receiver_phone, o.receiver_address, o.shipping_memo
    into v_first
    from public.fc_shipment_orders so
    join public.fc_orders o on o.order_id = so.order_id
   where so.shipment_id = p_shipment_id and so.removed_at is null and not coalesce(o.canceled, false)
   order by so.id asc
   limit 1;

  if v_verified >= v_total then
    update public.fc_shipments
       set status = case when status = 'DISPATCH_PENDING' then 'DISPATCH_PENDING' else 'PACKED' end,
           packed_at = coalesce(packed_at, now()),
           verified_at = coalesce(verified_at, now()),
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
       and o.stage in ('PICKED', 'PACKED');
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
-- 5. 짝짓기 해제 — 무송장 출고 완료 묶음 차단
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fc_unpair_shipment(p_shipment_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_ship record;
  v_link record;
  v_ids text[] := '{}'::text[];
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '무송장 출고 완료된 묶음은 짝짓기를 해제할 수 없습니다');
  end if;
  if v_ship.status in ('DISPATCHED', 'PARTIAL_DISPATCHED', 'DISPATCH_PENDING')
     or v_ship.dispatch_status in ('SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '발송처리된 묶음은 짝짓기를 해제할 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'action', 'ALREADY', 'order_ids', '[]'::jsonb);
  end if;

  for v_link in
    select so.order_id from public.fc_shipment_orders so
     where so.shipment_id = p_shipment_id and so.removed_at is null
     order by so.id
  loop
    v_ids := array_append(v_ids, v_link.order_id);
  end loop;

  update public.fc_shipment_orders
     set removed_at = now(), removed_reason = 'UNPAIR'
   where shipment_id = p_shipment_id and removed_at is null;

  update public.fc_orders
     set stage = case when stage = 'PACKED' then 'PICKED' else stage end,
         verified_at = null, stage_updated_at = now()
   where order_id = any(v_ids) and stage in ('PACKED', 'PICKED');

  update public.fc_shipments
     set status = 'VOIDED', voided_at = coalesce(voided_at, now()),
         tracking_no = null, verified_at = null, verified_by = null, packed_at = null,
         dispatch_status = case when dispatch_status in ('SENT','PARTIAL') then dispatch_status else 'NONE' end,
         note = trim(coalesce(note, '') || ' | 짝짓기 해제' ||
                     case when coalesce(v_ship.tracking_no, '') <> '' then ' old_tracking=' || v_ship.tracking_no else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'action', 'UNPAIRED', 'order_ids', to_jsonb(v_ids));
end;
$function$;


-- ---------------------------------------------------------------------
-- 6. 2차 검수 — 무송장 출고 완료 묶음 차단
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
  if v_order.stage not in ('PICKED', 'PACKED') then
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
   where so.shipment_id = v_ship.shipment_id and so.removed_at is null and not coalesce(o.canceled, false);

  if v_total > 0 and v_verified >= v_total then
    update public.fc_shipments
       set status = 'PACKED', packed_at = coalesce(packed_at, now()), verified_at = coalesce(verified_at, now()),
           verified_by = coalesce(verified_by, v_actor), updated_at = now()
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
-- 7. 무송장 출고 완료 — 묶음(shipment_id) 단위 일괄 처리 (신규)
--    묶음에 연결된 활성 주문을 전부 한 번에 출고 확정하고, 묶음은 풀지 않은 채
--    status='MANUAL_SHIPPED' 로 남긴다 → [완료·발송내역]에서 묶음 카드 그대로 표시.
--    배송방법(carrier_kind)과 무관하게 사람이 직접 선택하면 실행된다.
-- ---------------------------------------------------------------------
create or replace function public.fc_shipment_manual_ship(p_shipment_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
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
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_ship from public.fc_shipments where shipment_id = p_shipment_id for update;
  if v_ship.shipment_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '묶음을 찾을 수 없습니다');
  end if;
  if v_ship.status = 'VOIDED' then
    return jsonb_build_object('ok', false, 'error', 'voided', 'message', '해제된 묶음은 출고 완료할 수 없습니다');
  end if;
  if v_ship.status = 'MANUAL_SHIPPED' then
    return jsonb_build_object('ok', true, 'already', true, 'shipment_id', p_shipment_id,
      'status', 'MANUAL_SHIPPED', 'message', '이미 무송장 출고 완료된 묶음입니다');
  end if;
  if v_ship.status not in ('OPEN', 'PACKED')
     or coalesce(v_ship.dispatch_status, 'NONE') in ('PENDING', 'SENT', 'PARTIAL') then
    return jsonb_build_object('ok', false, 'error', 'locked',
      'message', '이미 발송처리된 묶음은 무송장 출고 완료할 수 없습니다(묶음 #' || p_shipment_id || ' · ' || v_ship.status || ')');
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
    if v_order.stage not in ('PICKED', 'PACKED') then
      return jsonb_build_object('ok', false, 'error', 'bad_stage',
        'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다: ' || v_oid || ' (' || coalesce(v_order.stage, '') || ')');
    end if;
  end loop;

  -- 묶음 전체 주문을 한 번에 출고 확정(재고·시리얼 원장 반영)
  foreach v_oid in array v_oids loop
    perform public.fc_finalize_shipped_order(v_oid, '', v_actor, null);
    update public.fc_orders
       set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
           closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
           stage_updated_at = now()
     where order_id = v_oid;
    v_cnt := v_cnt + 1;
  end loop;

  update public.fc_shipment_orders
     set verified_at = coalesce(verified_at, now()), verified_by = coalesce(verified_by, v_actor)
   where shipment_id = p_shipment_id and removed_at is null;

  v_old_tracking := nullif(coalesce(v_ship.tracking_no, ''), '');
  update public.fc_shipments
     set status = 'MANUAL_SHIPPED',
         tracking_no = null,
         verified_at = coalesce(verified_at, now()),
         verified_by = coalesce(verified_by, v_actor),
         packed_at = coalesce(packed_at, now()),
         manual_shipped_at = coalesce(manual_shipped_at, now()),
         manual_shipped_by = coalesce(manual_shipped_by, v_actor),
         note = trim(coalesce(note, '') || ' | 무송장 출고 완료 ' || v_cnt || '장' ||
                case when v_old_tracking is not null then ' old_tracking=' || v_old_tracking else '' end),
         updated_at = now()
   where shipment_id = p_shipment_id;
  -- 묶음에 입력돼 있던 송장번호는 note(old_tracking=…)에 보존하고 비운다(발송 원장에는 넣지 않음)

  return jsonb_build_object('ok', true, 'shipment_id', p_shipment_id, 'status', 'MANUAL_SHIPPED',
    'mode', 'GROUP', 'count', v_cnt, 'order_ids', to_jsonb(v_oids),
    'tracking_cleared', v_old_tracking, 'actor', v_actor);
end;
$$;

-- ---------------------------------------------------------------------
-- 8. 무송장 출고 완료 (단건) — 활성 묶음이 있으면 묶음 전체를 한 번에 완료(위임)
-- ---------------------------------------------------------------------
create or replace function public.fc_order_manual_ship(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor text := public.fc_actor_name();
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_ship_id bigint;
  v_ship record;
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  select * into v_order from public.fc_orders where order_id = v_oid;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if v_order.canceled or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  -- 활성 묶음이 있으면 주문 하나만 떼지 않고 묶음 전체를 한 번에 무송장 출고 완료한다
  select so.shipment_id into v_ship_id
    from public.fc_shipment_orders so
   where so.order_id = v_oid and so.removed_at is null
   order by so.id desc limit 1;
  if v_ship_id is not null then
    select * into v_ship from public.fc_shipments where shipment_id = v_ship_id;
    if v_ship.shipment_id is not null and v_ship.status in ('OPEN', 'PACKED') then
      return public.fc_shipment_manual_ship(v_ship_id);
    elsif v_ship.shipment_id is not null and v_ship.status = 'VOIDED' then
      -- 죽은 링크(해제된 묶음 잔여물)는 정리하고 단건으로 진행
      update public.fc_shipment_orders
         set removed_at = now(), removed_reason = coalesce(removed_reason, 'SHIPMENT_VOIDED')
       where shipment_id = v_ship_id and order_id = v_oid and removed_at is null;
      v_ship_id := null;
    elsif v_ship.shipment_id is not null then
      return jsonb_build_object('ok', true, 'already', true, 'order_id', v_oid,
        'shipment_id', v_ship_id, 'status', v_ship.status,
        'message', '이미 출고 처리된 묶음입니다(묶음 #' || v_ship_id || ' · ' || v_ship.status || ')');
    end if;
  end if;

  -- 묶음 없는 단건
  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'message', '주문을 찾을 수 없습니다');
  end if;
  if coalesce(v_order.canceled, false) or v_order.stage = 'CANCELED' then
    return jsonb_build_object('ok', false, 'error', 'canceled', 'message', '취소된 주문입니다');
  end if;
  if v_order.cancel_kind is not null and v_order.cancel_ack_at is null then
    return jsonb_build_object('ok', false, 'error', 'unacked_cancel_exists',
      'message', '카페24 취소 확인 대기 중인 주문서입니다. 먼저 [취소 확인]을 눌러 주세요: ' || v_oid);
  end if;
  if v_order.stage not in ('PICKED', 'PACKED') then
    return jsonb_build_object('ok', false, 'error', 'bad_stage', 'message', '1차 피킹 완료 후에만 출고 완료할 수 있습니다(현재 ' || v_order.stage || ')');
  end if;

  perform public.fc_finalize_shipped_order(v_oid, '', v_actor, null);
  update public.fc_orders
     set stage = 'SHIPPED', verified_at = coalesce(verified_at, now()),
         closed_at = coalesce(closed_at, now()), close_reason = 'MANUAL_NO_TRACKING',
         stage_updated_at = now()
   where order_id = v_oid;

  return jsonb_build_object('ok', true, 'order_id', v_oid, 'stage', 'SHIPPED', 'mode', 'SINGLE');
end;
$$;


-- ---------------------------------------------------------------------
-- 9. 권한(GRANT) · 주석
-- ---------------------------------------------------------------------
do $$
declare
  fn text;
  user_fns text[] := array[
    'fc_shipment_manual_ship(bigint)',
    'fc_order_manual_ship(text)',
    'fc_unpair_shipment(bigint)',
    'fc_verify_order_in_shipment(text, text)'
  ];
  internal_fns text[] := array[
    'fc_recipient_pair_key(text, text, text)',
    'fc_auto_pair_order(text)',
    'fc_auto_pair_all()',
    'fc_recompute_shipment(bigint)'
  ];
begin
  foreach fn in array user_fns loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  foreach fn in array internal_fns loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;

comment on function public.fc_recipient_pair_key(text, text, text) is 'v2.8 자동 짝짓기 키 = 정규화 수령인 이름만(배송방법·연락처·주소 무관, 빈 이름은 null)';
comment on function public.fc_auto_pair_order(text) is 'v2.8 수령인 이름 기준 자동 짝짓기(배송방법 무관): 같은 이름 2장 이상이면 fc_shipments AUTO 묶음';
comment on function public.fc_auto_pair_all() is 'v2.8 PICKED 주문 이름 기준 자동 짝짓기 일괄 스캔(멱등)';
comment on function public.fc_shipment_manual_ship(bigint) is 'v2.8 무송장 출고 완료(묶음 단위): 묶음 전체 주문 출고 확정 · status=MANUAL_SHIPPED 유지';
comment on function public.fc_order_manual_ship(text) is 'v2.8 무송장 출고 완료(주문): 활성 묶음이 있으면 fc_shipment_manual_ship 으로 묶음 전체를 한 번에 완료';
comment on function public.fc_unpair_shipment(bigint) is 'v2 짝짓기 해제: 무송장 출고 완료(MANUAL_SHIPPED) 묶음은 해제 불가';
comment on function public.fc_verify_order_in_shipment(text, text) is 'v2 2차 검수: 무송장 출고 완료(MANUAL_SHIPPED) 묶음은 검수 불가';

-- 기존 AUTO 묶음의 키를 새(이름만) 키 규칙으로 맞춘다(멱등 · 살아 있는 미발송 묶음만 · 새 함수 정의 뒤에 실행)
update public.fc_shipments
   set auto_pair_key = public.fc_recipient_pair_key(recipient_name, null, null)
 where pair_mode = 'AUTO' and status in ('OPEN', 'PACKED')
   and auto_pair_key is distinct from public.fc_recipient_pair_key(recipient_name, null, null);

-- 기존 PICKED 주문이 있으면 새(이름만) 규칙으로 한 번 맞춰 둔다(멱등 · auto_pair_opt_out 유지)
select public.fc_auto_pair_all();
