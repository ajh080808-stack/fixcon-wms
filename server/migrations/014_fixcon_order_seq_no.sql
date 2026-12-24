-- =====================================================================
-- 014_fixcon_order_seq_no.sql — 픽스콘 WMS v2.10.5 (멱등 · 여러 번 실행 OK)
--   요청(재혁 님 2026-12-24):
--     "지금 아예 주문서에 번호를 매기려고해 예를들어 오늘 발송 완료를 끝냈어 그러고 첫 주문이 이천-여기는수리점에서
--      물건을 주문을 했어 그럼 이사람 주문서는 1번이야 그리고 포장을 가든 대기를 가든 추가건이 나와 그러면 애초에
--      신규 쪽에서 아 이사람 이름이 같네? 그러면 얘도 주문서가 1번이 되는거야 그럼 1번에 추가주문 이런식으로 써져있는거지
--      그리고 만약에 1번이 취소를해 그러면 그날에는 1번 주문서는 없는거야 제일 중요한건 주문서에 번호 1번을 오른쪽 위
--      부분이 빈공간인데 가장 크게 주문서에서 완전 잘보이게끔 세팅하면 좋을거같아"
--   확정 옵션: "발송 마감 끝날 때마다 1번 리셋 + 지금 열린 주문부터 바로 부여"
--
--   설계
--     ① public.fc_order_cycles — 출고 회차(하루 발송 묶음). 활성 회차는 항상 1개(부분 유일 인덱스).
--        · next_seq = 이번 회차에서 다음에 발급할 번호 (취소가 나도 절대 내리지 않는다 = 결번 유지)
--     ② public.fc_orders 에 번호 컬럼 추가(멱등):
--        · seq_cycle_id bigint · seq_no integer · seq_is_addon boolean · seq_addon_idx integer
--        · seq_pair_key text · seq_assigned_at timestamptz
--     ③ public.fc_assign_order_seq(p_order_id) — 번호 부여(멱등 · 동시성 안전)
--        · 대상: 입금완료(paid='T') · 미취소 · seq_no IS NULL · stage IN (NEW, PICKING, PICKED, PACKED, READY_NO_TRACKING)
--          (미입금 · 취소 · 이미 SHIPPED/CLOSED/CANCELED 주문에는 절대 부여하지 않는다)
--        · 활성 회차를 FOR UPDATE 로 잠그고(없으면 새 회차 자동 생성)
--        · 수령인 키 = public.fc_recipient_pair_key(receiver_name, receiver_phone, receiver_address)  (= 정규화 이름)
--        · 같은 회차에 '살아 있는(미취소 · 미발송)' 같은 수령인 주문이 있으면 → 그 주문의 seq_no 를 그대로 받고
--          seq_is_addon = true · seq_addon_idx = 같은 번호 형제 중 최대 + 1  ("1번 · 추가주문")
--        · 없으면 → 회차 next_seq 를 새로 발급(seq_is_addon = false · seq_addon_idx = 1)
--        · 주문이 취소돼도 seq_no 는 지우지 않고 next_seq 도 내리지 않는다 → 취소된 번호는 그 회차의 결번.
--     ④ 트리거 trg_fc_orders_assign_seq — fc_orders AFTER INSERT OR UPDATE OF paid, stage, canceled, receiver_name
--        에서 번호 대상이면 fc_assign_order_seq(NEW.order_id) 호출.
--     ⑤ 회차 마감
--        · public.fc_close_order_cycle(p_reason default 'MANUAL_CLOSE', p_actor default null)
--          [발송 대기]·[완료·발송내역]의 [회차 마감 (다음 1번부터)] 버튼 RPC (authenticated · can_outbound)
--          → 활성 회차 closed_at = now() 로 닫고 즉시 새 회차(next_seq = 1) 생성.
--          이미 부여된 주문서 번호(seq_no)는 절대 지우거나 바꾸지 않는다(이미 인쇄된 주문서 보호).
--        · public.fc_maybe_auto_close_cycle() — 자동 마감(계기: fc_orders stage→SHIPPED/CLOSED · fc_dispatch_jobs status→DONE/PARTIAL/FAILED)
--          조건: 활성 회차에서 발송된 주문(SHIPPED/CLOSED)이 1건 이상 있고,
--                남은 stage IN (PICKED, PACKED, READY_NO_TRACKING) 인 입금완료·미취소 주문이 0건이며,
--                진행 중인 fc_dispatch_jobs(status IN QUEUED/PENDING/RUNNING)가 0건일 때만
--                fc_close_order_cycle('AUTO_DISPATCH_EMPTY', 'system:auto-close') 실행.
--          (NEW 주문은 아직 출력·피킹 전이므로 보지 않는다. 카페24 일괄 전송 job 이 도는 동안에는 닫히지 않고,
--           마지막 job 이 끝나 DONE 이 되는 순간 깔끔하게 1번으로 리셋된다.)
--     ⑥ 백필(확정 옵션 1): 마이그레이션 최초 실행 시 활성 회차가 없으면 회차 1을 만들고,
--        지금 열린 입금완료·미취소 주문(seq_no IS NULL)을 ordered_at ASC, order_id ASC 순으로 fc_assign_order_seq 호출.
--        두 번째 실행부터는 번호도 회차도 건드리지 않는다(멱등).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. 스키마 추가 (멱등)
-- ---------------------------------------------------------------------
create table if not exists public.fc_order_cycles (
  cycle_id      bigint generated always as identity primary key,
  started_at    timestamptz not null default now(),
  closed_at     timestamptz null,
  closed_by     text null,
  closed_reason text null,
  next_seq      integer not null default 1,
  constraint fc_order_cycles_next_seq_chk check (next_seq >= 1)
);

comment on table public.fc_order_cycles is
  'v2.10.5: 출고 회차(발송 마감 단위). 활성 회차(closed_at IS NULL)는 항상 1개. 회차가 바뀌면 주문서 번호가 1번부터 다시 시작한다.';
comment on column public.fc_order_cycles.next_seq is
  '이번 회차에서 다음 주문에 발급할 번호. 취소가 나도 절대 내리지 않는다(결번 유지).';
comment on column public.fc_order_cycles.closed_reason is
  'MANUAL_CLOSE(직원 [회차 마감]) · AUTO_DISPATCH_EMPTY(발송 마감 자동 리셋: 남은 포장·발송대기 0 + 진행 중 전송 0)';

-- 활성 회차는 딱 1개만
create unique index if not exists idx_fc_order_cycles_active
  on public.fc_order_cycles ((true)) where closed_at is null;

alter table public.fc_orders add column if not exists seq_cycle_id bigint;
alter table public.fc_orders add column if not exists seq_no integer;
alter table public.fc_orders add column if not exists seq_is_addon boolean not null default false;
alter table public.fc_orders add column if not exists seq_addon_idx integer not null default 1;
alter table public.fc_orders add column if not exists seq_pair_key text;
alter table public.fc_orders add column if not exists seq_assigned_at timestamptz;

comment on column public.fc_orders.seq_cycle_id is 'v2.10.5: 이 주문서 번호를 받은 출고 회차(fc_order_cycles.cycle_id)';
comment on column public.fc_orders.seq_no is 'v2.10.5: 주문서 번호(회차 안에서 1, 2, 3…). 취소돼도 지우지 않는다(결번 유지)';
comment on column public.fc_orders.seq_is_addon is 'v2.10.5: 같은 회차·같은 수령인의 먼저 번호를 받은 주문서에 붙은 추가주문 여부';
comment on column public.fc_orders.seq_addon_idx is 'v2.10.5: 같은 번호 형제 중 순번(1 = 원 주문, 2 이상 = 추가주문 차수)';
comment on column public.fc_orders.seq_pair_key is 'v2.10.5: 번호를 묶은 수령인 키(fc_recipient_pair_key — 정규화 이름)';
comment on column public.fc_orders.seq_assigned_at is 'v2.10.5: 번호를 부여한 시각';

create index if not exists idx_fc_orders_seq_cycle_no
  on public.fc_orders (seq_cycle_id, seq_no);
create index if not exists idx_fc_orders_seq_cycle_pair
  on public.fc_orders (seq_cycle_id, seq_pair_key);

-- RLS + 권한 (fc_read 패턴: 활성 직원은 SELECT, 쓰기는 SECURITY DEFINER 함수/트리거로만)
alter table public.fc_order_cycles enable row level security;

drop policy if exists fc_read on public.fc_order_cycles;
create policy fc_read on public.fc_order_cycles
  for select to authenticated
  using (public.wms_is_active_user());

revoke all on public.fc_order_cycles from public, anon, authenticated;
grant select on public.fc_order_cycles to authenticated;
grant select, insert, update, delete on public.fc_order_cycles to service_role;

revoke all on sequence public.fc_order_cycles_cycle_id_seq from public, anon;
grant usage, select on sequence public.fc_order_cycles_cycle_id_seq to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 1. 번호 부여 — fc_assign_order_seq (SECURITY DEFINER · 멱등 · 동시성 안전)
-- ---------------------------------------------------------------------
create or replace function public.fc_assign_order_seq(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_oid text := trim(coalesce(p_order_id, ''));
  v_order record;
  v_cycle public.fc_order_cycles%rowtype;
  v_key text;
  v_peer record;
  v_seq int;
  v_idx int;
begin
  if coalesce(v_oid, '') = '' then
    return jsonb_build_object('ok', false, 'error', 'bad_request');
  end if;

  select * into v_order from public.fc_orders where order_id = v_oid for update;
  if v_order.order_id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found', 'order_id', v_oid);
  end if;

  -- 이미 번호가 있으면 절대 바꾸지 않는다(멱등)
  if v_order.seq_no is not null then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', v_oid,
      'seq_cycle_id', v_order.seq_cycle_id, 'seq_no', v_order.seq_no,
      'seq_is_addon', v_order.seq_is_addon, 'seq_addon_idx', v_order.seq_addon_idx);
  end if;

  -- 대상: 입금완료 · 미취소 · 아직 포장/발송 전 (미입금·취소·SHIPPED/CLOSED/CANCELED 는 절대 부여하지 않는다)
  if upper(coalesce(v_order.paid, '')) <> 'T'
     or coalesce(v_order.canceled, false)
     or v_order.stage not in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then
    return jsonb_build_object('ok', false, 'error', 'not_eligible', 'order_id', v_oid,
      'stage', v_order.stage, 'paid', v_order.paid, 'canceled', v_order.canceled);
  end if;

  -- 회차 만들기/마감은 한 줄로 세운다(활성 회차 유일 인덱스 보호)
  perform pg_advisory_xact_lock(hashtext('fc_order_cycle:lock')::bigint);

  select * into v_cycle from public.fc_order_cycles
   where closed_at is null order by cycle_id limit 1 for update;
  if not found then
    insert into public.fc_order_cycles (started_at, next_seq)
    values (now(), 1)
    returning * into v_cycle;
  end if;

  v_key := public.fc_recipient_pair_key(v_order.receiver_name, v_order.receiver_phone, v_order.receiver_address);

  -- 같은 수령인의 동시 주문은 한 줄로 세운다
  perform pg_advisory_xact_lock(
    hashtext('fc_order_seq:' || v_cycle.cycle_id || ':' || coalesce(v_key, v_oid))::bigint
  );

  -- 같은 회차에 살아 있는(미취소 · 미발송) 같은 수령인 주문이 있는가 → 그 번호에 추가주문으로 붙는다
  select * into v_peer
    from public.fc_orders o
   where o.seq_cycle_id = v_cycle.cycle_id
     and o.seq_pair_key = v_key
     and o.seq_no is not null
     and o.order_id <> v_oid
     and not coalesce(o.canceled, false)
     and o.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING')
   order by o.seq_no asc, o.seq_addon_idx asc
   limit 1;

  if v_peer.order_id is not null and v_key is not null then
    select greatest(coalesce(max(o.seq_addon_idx), 0), 1) + 1
      into v_idx
      from public.fc_orders o
     where o.seq_cycle_id = v_cycle.cycle_id
       and o.seq_no = v_peer.seq_no
       and o.seq_pair_key = v_key
       and not coalesce(o.canceled, false)
       and o.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING');

    update public.fc_orders
       set seq_cycle_id = v_cycle.cycle_id,
           seq_no = v_peer.seq_no,
           seq_is_addon = true,
           seq_addon_idx = v_idx,
           seq_pair_key = v_key,
           seq_assigned_at = now()
     where order_id = v_oid;

    return jsonb_build_object('ok', true, 'order_id', v_oid,
      'seq_cycle_id', v_cycle.cycle_id, 'seq_no', v_peer.seq_no,
      'seq_is_addon', true, 'seq_addon_idx', v_idx,
      'seq_pair_key', v_key, 'merged_with', v_peer.order_id);
  end if;

  -- 신규 업체(또는 기존 번호가 취소·발송 완료됨) → 새 번호 발급. next_seq 는 내리지 않는다.
  v_seq := greatest(coalesce(v_cycle.next_seq, 1), 1);
  update public.fc_order_cycles
     set next_seq = v_seq + 1
   where cycle_id = v_cycle.cycle_id;

  update public.fc_orders
     set seq_cycle_id = v_cycle.cycle_id,
         seq_no = v_seq,
         seq_is_addon = false,
         seq_addon_idx = 1,
         seq_pair_key = v_key,
         seq_assigned_at = now()
   where order_id = v_oid;

  return jsonb_build_object('ok', true, 'order_id', v_oid,
    'seq_cycle_id', v_cycle.cycle_id, 'seq_no', v_seq, 'seq_is_addon', false,
    'seq_addon_idx', 1, 'seq_pair_key', v_key);
end;
$function$;

-- ---------------------------------------------------------------------
-- 2. 번호 부여 트리거 — fc_orders AFTER INSERT OR UPDATE OF paid, stage, canceled, receiver_name
-- ---------------------------------------------------------------------
create or replace function public.fc_trg_orders_assign_seq()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if upper(coalesce(new.paid, '')) = 'T'
     and new.seq_no is null
     and not coalesce(new.canceled, false)
     and new.stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING') then
    begin
      perform public.fc_assign_order_seq(new.order_id);
    exception when others then
      raise warning 'fc_assign_order_seq failed for %: %', new.order_id, sqlerrm;
    end;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_fc_orders_assign_seq on public.fc_orders;
create trigger trg_fc_orders_assign_seq
  after insert or update of paid, stage, canceled, receiver_name on public.fc_orders
  for each row execute function public.fc_trg_orders_assign_seq();

-- ---------------------------------------------------------------------
-- 3. 회차 마감 — 내부(권한 검사 없음 · 트리거/자동 마감 전용) + 공개 RPC(직원 버튼)
-- ---------------------------------------------------------------------
create or replace function public.fc_order_cycle_close_internal(p_reason text default 'MANUAL_CLOSE', p_actor text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_reason text := coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'MANUAL_CLOSE');
  v_actor text := coalesce(nullif(trim(coalesce(p_actor, '')), ''), 'system');
  v_cycle public.fc_order_cycles%rowtype;
  v_new public.fc_order_cycles%rowtype;
  v_now timestamptz := now();
begin
  perform pg_advisory_xact_lock(hashtext('fc_order_cycle:lock')::bigint);

  select * into v_cycle from public.fc_order_cycles
   where closed_at is null order by cycle_id limit 1 for update;

  if found then
    -- 이미 부여된 주문서 번호(seq_no)는 건드리지 않는다. 회차만 닫는다.
    update public.fc_order_cycles
       set closed_at = v_now,
           closed_by = v_actor,
           closed_reason = v_reason
     where cycle_id = v_cycle.cycle_id;
  end if;

  insert into public.fc_order_cycles (started_at, next_seq)
  values (v_now, 1)
  returning * into v_new;

  return jsonb_build_object('ok', true, 'closed', (v_cycle.cycle_id is not null),
    'closed_cycle_id', v_cycle.cycle_id, 'closed_reason', case when v_cycle.cycle_id is not null then v_reason else null end,
    'closed_by', case when v_cycle.cycle_id is not null then v_actor else null end,
    'closed_at', case when v_cycle.cycle_id is not null then v_now else null end,
    'new_cycle_id', v_new.cycle_id, 'new_next_seq', v_new.next_seq, 'started_at', v_new.started_at);
end;
$function$;

-- 직원 버튼 RPC: 발송 대기 · 완료·발송내역의 [회차 마감 (다음 1번부터)]
create or replace function public.fc_close_order_cycle(p_reason text default 'MANUAL_CLOSE', p_actor text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_actor text := coalesce(nullif(trim(coalesce(p_actor, '')), ''), public.fc_actor_name());
begin
  if not public.wms_has_permission('can_outbound') then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '출고 권한이 없습니다');
  end if;
  return public.fc_order_cycle_close_internal(
    coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'MANUAL_CLOSE'),
    coalesce(nullif(trim(coalesce(v_actor, '')), ''), 'system')
  );
end;
$function$;

-- ---------------------------------------------------------------------
-- 4. 자동 마감 — 발송이 끝난 순간(더 이상 포장·발송대기·전송 중이 없을 때)만 회차를 넘긴다
-- ---------------------------------------------------------------------
create or replace function public.fc_maybe_auto_close_cycle()
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_cycle public.fc_order_cycles%rowtype;
  v_shipped int := 0;
  v_left int := 0;
  v_jobs int := 0;
begin
  -- 회차 만들기/마감과 한 줄로 세운다(판정 도중 회차가 바뀌는 경합 방지)
  perform pg_advisory_xact_lock(hashtext('fc_order_cycle:lock')::bigint);

  select * into v_cycle from public.fc_order_cycles
   where closed_at is null order by cycle_id limit 1;
  if v_cycle.cycle_id is null then
    return jsonb_build_object('ok', true, 'closed', false, 'reason', 'no_active_cycle');
  end if;

  -- 이번 회차에서 발송으로 나간 주문이 있어야 한다 (빈 회차가 자동으로 넘어가지 않게)
  select count(*) into v_shipped
    from public.fc_orders
   where seq_cycle_id = v_cycle.cycle_id
     and upper(coalesce(paid, '')) = 'T'
     and not coalesce(canceled, false)
     and stage in ('SHIPPED', 'CLOSED');
  if v_shipped = 0 then
    return jsonb_build_object('ok', true, 'closed', false, 'reason', 'no_shipped', 'cycle_id', v_cycle.cycle_id);
  end if;

  -- 아직 포장·발송 대기 중인 주문이 남아 있으면 넘기지 않는다 (이번 회차 기준 · NEW 는 아직 출력·피킹 전이라 보지 않는다)
  select count(*) into v_left
    from public.fc_orders
   where seq_cycle_id = v_cycle.cycle_id
     and upper(coalesce(paid, '')) = 'T'
     and not coalesce(canceled, false)
     and stage in ('PICKED', 'PACKED', 'READY_NO_TRACKING');
  if v_left > 0 then
    return jsonb_build_object('ok', true, 'closed', false, 'reason', 'remaining_picked_packed',
      'cycle_id', v_cycle.cycle_id, 'remaining', v_left);
  end if;

  -- 카페24 일괄 전송 job 이 진행 중이면(생성 직후 QUEUED 포함) 마지막 건이 끝날 때까지 기다린다
  select count(*) into v_jobs
    from public.fc_dispatch_jobs
   where status in ('QUEUED', 'PENDING', 'RUNNING');
  if v_jobs > 0 then
    return jsonb_build_object('ok', true, 'closed', false, 'reason', 'dispatch_in_flight',
      'cycle_id', v_cycle.cycle_id, 'jobs', v_jobs);
  end if;

  return public.fc_order_cycle_close_internal('AUTO_DISPATCH_EMPTY', 'system:auto-close');
end;
$function$;

-- 계기 ① 주문이 SHIPPED / CLOSED 로 넘어가는 순간
create or replace function public.fc_trg_orders_auto_close_cycle()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.stage in ('SHIPPED', 'CLOSED') and old.stage is distinct from new.stage then
    begin
      perform public.fc_maybe_auto_close_cycle();
    exception when others then
      raise warning 'fc_maybe_auto_close_cycle failed (orders %): %', new.order_id, sqlerrm;
    end;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_fc_orders_auto_close_cycle on public.fc_orders;
create trigger trg_fc_orders_auto_close_cycle
  after update of stage on public.fc_orders
  for each row execute function public.fc_trg_orders_auto_close_cycle();

-- 계기 ② 카페24 일괄 전송 job 이 끝나는 순간 (마지막 전송 완료 직후 깔끔하게 1번 리셋)
create or replace function public.fc_trg_dispatch_jobs_auto_close_cycle()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.status in ('DONE', 'PARTIAL', 'FAILED') and old.status is distinct from new.status then
    begin
      perform public.fc_maybe_auto_close_cycle();
    exception when others then
      raise warning 'fc_maybe_auto_close_cycle failed (job %): %', new.job_id, sqlerrm;
    end;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_fc_dispatch_jobs_auto_close_cycle on public.fc_dispatch_jobs;
create trigger trg_fc_dispatch_jobs_auto_close_cycle
  after update of status on public.fc_dispatch_jobs
  for each row execute function public.fc_trg_dispatch_jobs_auto_close_cycle();

-- ---------------------------------------------------------------------
-- 5. 함수 권한
-- ---------------------------------------------------------------------
-- 내부 전용(트리거 · DEFINER 함수에서만 호출) — 클라이언트 직접 호출 차단
revoke all on function public.fc_assign_order_seq(text) from public, anon, authenticated;
revoke all on function public.fc_order_cycle_close_internal(text, text) from public, anon, authenticated;
revoke all on function public.fc_maybe_auto_close_cycle() from public, anon, authenticated;
revoke all on function public.fc_trg_orders_assign_seq() from public, anon, authenticated;
revoke all on function public.fc_trg_orders_auto_close_cycle() from public, anon, authenticated;
revoke all on function public.fc_trg_dispatch_jobs_auto_close_cycle() from public, anon, authenticated;

grant execute on function public.fc_assign_order_seq(text) to service_role;
grant execute on function public.fc_order_cycle_close_internal(text, text) to service_role;
grant execute on function public.fc_maybe_auto_close_cycle() to service_role;

-- 직원 버튼 RPC
revoke all on function public.fc_close_order_cycle(text, text) from public, anon;
grant execute on function public.fc_close_order_cycle(text, text) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 6. 지금 열려 있는 주문 즉시 백필 (확정 옵션 1 · 최초 1회만 · 2회차부터는 아무것도 안 함)
-- ---------------------------------------------------------------------
do $backfill$
declare
  v_cycle_id bigint;
  v_cnt int := 0;
  r record;
begin
  select cycle_id into v_cycle_id from public.fc_order_cycles
   where closed_at is null order by cycle_id limit 1;
  if v_cycle_id is null then
    insert into public.fc_order_cycles (started_at, next_seq)
    values (now(), 1)
    returning cycle_id into v_cycle_id;
    raise notice '014 backfill: created first cycle %', v_cycle_id;
  end if;

  for r in
    select order_id
      from public.fc_orders
     where upper(coalesce(paid, '')) = 'T'
       and not coalesce(canceled, false)
       and seq_no is null
       and stage in ('NEW', 'PICKING', 'PICKED', 'PACKED', 'READY_NO_TRACKING')
     order by ordered_at asc, order_id asc
  loop
    perform public.fc_assign_order_seq(r.order_id);
    v_cnt := v_cnt + 1;
  end loop;
  if v_cnt > 0 then
    raise notice '014 backfill: assigned % open orders in cycle %', v_cnt, v_cycle_id;
  end if;
end;
$backfill$;
