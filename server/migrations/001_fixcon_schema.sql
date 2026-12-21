-- fixcon-wms (픽스콘 도매 전용 WMS) — 001 : 스키마 + RBAC(RLS/권한 RPC) + 초기 적재 RPC
-- 대상: 새 Supabase 프로젝트 fixcon-wms (wakmikicathunrjqhgsa)
-- 원칙
--   * 아날로 운영 DB/코드와 아무것도 공유하지 않는다(새 프로젝트에만 적용).
--   * 금액/가격 컬럼을 두지 않는다.
--   * 모든 fc_* 테이블은 RLS 켜짐 + anon 정책 없음(기본 거부). authenticated 는 active 사용자만 SELECT.
--   * 데이터 변경은 security definer RPC 로만 한다(초기 단계에는 초기 적재/권한 RPC 만 둔다).
--   * 여러 번 실행해도 안전하다(idempotent).
-- 설계 근거: work/fixcon-wms/DESIGN.md 3장, 5-1 / 권한 구조는 repos/analo-wms/supabase/migrations/002_auth_rbac.sql 복제.

create extension if not exists pgcrypto;

-- =====================================================================
-- 1. 권한·공통 (analo-wms 002_auth_rbac.sql 패턴 그대로)
-- =====================================================================

create table if not exists public.user_permissions (
  user_id             uuid primary key references auth.users(id) on delete cascade,
  email               text not null unique,
  display_name        text,
  is_admin            boolean not null default false,
  can_outbound        boolean not null default true,
  can_inbound         boolean not null default true,
  can_print_label     boolean not null default true,
  can_adjust_stock    boolean not null default false,
  can_manage_products boolean not null default false,
  is_active           boolean not null default true,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists idx_user_permissions_email on public.user_permissions (lower(email));
create index if not exists idx_user_permissions_admin on public.user_permissions (is_admin, is_active);

comment on table public.user_permissions is 'fixcon-wms 직원 계정별 권한. 관리자(is_admin)만 고칠 수 있습니다.';

alter table public.user_permissions enable row level security;

create or replace function public.wms_is_active_user()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select exists (
    select 1 from public.user_permissions p
     where p.user_id = auth.uid() and p.is_active
  );
$fn$;

create or replace function public.wms_has_permission(p_perm text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select coalesce((
    select case p_perm
             when 'is_admin'            then p.is_admin
             when 'can_outbound'        then p.can_outbound
             when 'can_inbound'         then p.can_inbound
             when 'can_print_label'     then p.can_print_label
             when 'can_adjust_stock'    then p.can_adjust_stock
             when 'can_manage_products' then p.can_manage_products
             else false
           end
      from public.user_permissions p
     where p.user_id = auth.uid() and p.is_active
  ), false);
$fn$;

-- user_permissions 정책: 자기 권한은 읽기, 전체 관리는 관리자만
drop policy if exists perm_read_self on public.user_permissions;
drop policy if exists perm_read_admin on public.user_permissions;
drop policy if exists perm_insert_admin on public.user_permissions;
drop policy if exists perm_update_admin on public.user_permissions;
drop policy if exists perm_delete_admin on public.user_permissions;

create policy perm_read_self on public.user_permissions for select to authenticated
  using (user_id = auth.uid());
create policy perm_read_admin on public.user_permissions for select to authenticated
  using (public.wms_has_permission('is_admin'));
create policy perm_insert_admin on public.user_permissions for insert to authenticated
  with check (public.wms_has_permission('is_admin'));
create policy perm_update_admin on public.user_permissions for update to authenticated
  using (public.wms_has_permission('is_admin'))
  with check (public.wms_has_permission('is_admin'));
create policy perm_delete_admin on public.user_permissions for delete to authenticated
  using (public.wms_has_permission('is_admin'));

revoke all on public.user_permissions from anon;
grant select, insert, update, delete on public.user_permissions to authenticated;

grant usage on schema public to anon, authenticated;
grant execute on function public.wms_is_active_user() to anon, authenticated;
grant execute on function public.wms_has_permission(text) to anon, authenticated;

-- OAuth 토큰 (카페24 픽스콘 본점 단독, store_id = 'FIXCON_CAFE24'). 서버 전용.
create table if not exists public.oauth_tokens (
  store_id           text primary key,
  platform           text not null,
  access_token       text,
  refresh_token      text,
  token_type         text,
  scopes             text[],
  expires_at         timestamptz,
  refresh_expires_at timestamptz,
  issued_at          timestamptz,
  last_error         text,
  updated_at         timestamptz not null default now()
);
alter table public.oauth_tokens enable row level security;
revoke all on public.oauth_tokens from anon, authenticated;

-- 서버 로그. 읽기만 active 사용자에게 허용, 쓰기는 서버(service)만.
create table if not exists public.sync_logs (
  id            bigserial primary key,
  direction     text,
  action        text,
  status        text,
  platform      text,
  store_id      text,
  sku           text,
  order_id      text,
  order_item_id text,
  listing_id    bigint,
  qty_before    integer,
  qty_after     integer,
  delta         integer,
  request       jsonb,
  response      jsonb,
  http_status   integer,
  message       text,
  created_at    timestamptz not null default now()
);
create index if not exists idx_sync_logs_created on public.sync_logs(created_at desc);
alter table public.sync_logs enable row level security;
drop policy if exists sync_logs_read on public.sync_logs;
create policy sync_logs_read on public.sync_logs for select to authenticated
  using (public.wms_is_active_user());
revoke all on public.sync_logs from anon;
grant select on public.sync_logs to authenticated;

-- =====================================================================
-- 2. 품목 마스터
-- =====================================================================

create table if not exists public.fc_categories (
  category_no   text primary key,
  name          text not null,
  parent_no     text,
  depth         integer not null default 1,
  path          text not null default '',
  sort_order    integer not null default 0,
  synced_at     timestamptz not null default now()
);

-- 품목 1행 = 카페24 variant 1개. 내부 PK 는 불변 surrogate.
create sequence if not exists public.fc_item_sku_seq start 1;

create table if not exists public.fc_items (
  sku                  text primary key,          -- 'FCV-000001' (불변)
  cafe24_product_no    text not null,
  cafe24_variant_code  text not null unique,      -- 주문 매칭 키
  cafe24_product_code  text,
  product_name         text not null,
  option_name          text not null default '',
  display_name         text not null default '',
  category_no          text references public.fc_categories(category_no),
  category_path        text not null default '',
  model                text not null default '',
  part_group           text not null default '',
  use_inventory        text not null default 'T',
  display_flag         text not null default 'T',
  selling_flag         text not null default 'T',
  cafe24_qty_at_load   integer not null default 0,
  migration_status     text not null default 'CONVERTED'
      check (migration_status in ('UNLABELED','AUDITED','LABELING','CONVERTED')),
  active               boolean not null default true,
  meta                 jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists idx_fc_items_cat on public.fc_items(category_no);
create index if not exists idx_fc_items_model on public.fc_items(model, part_group);
create index if not exists idx_fc_items_product on public.fc_items(cafe24_product_no);

create table if not exists public.fc_item_aliases (
  alias_name text primary key,
  sku        text not null references public.fc_items(sku) on delete cascade on update cascade,
  kind       text not null default 'EXCEL_ITEM_NAME',
  created_at timestamptz not null default now()
);

-- =====================================================================
-- 3. 시리얼 원장
-- =====================================================================

create sequence if not exists public.fc_serial_seq start 1;

create table if not exists public.fc_receipts (
  id          bigserial primary key,
  kind        text not null check (kind in ('RECEIVE','JIT','INITIAL_LOAD','ADJUST','RETURN_RESTOCK')),
  sku         text not null references public.fc_items(sku),
  qty         integer not null,
  note        text not null default '',
  actor       text not null default '',
  ref         text not null default '',
  created_at  timestamptz not null default now()
);

create table if not exists public.fc_serials (
  serial_no            text primary key,    -- 'FC' + 8자리 일련 + 검증 1자리 (예 FC000123457)
  sku                  text not null references public.fc_items(sku),
  status               text not null default 'IN_STOCK'
      check (status in ('IN_STOCK','RESERVED','SHIPPED','RETURNED','DISCARDED','VOID')),
  origin               text not null default 'RECEIVED'
      check (origin in ('RECEIVED','INITIAL_BULK','JIT','RETURN_RESTOCK')),
  receipt_id           bigint references public.fc_receipts(id),
  received_at          timestamptz not null default now(),
  label_printed_at     timestamptz,
  label_attached_at    timestamptz,
  print_batch_id       bigint,
  reserved_shipment_id bigint,
  reserved_order_item_id text,
  reserved_at          timestamptz,
  shipped_at           timestamptz,
  last_shipment_id     bigint,
  last_order_id        text,
  last_tracking_no     text,
  ship_count           integer not null default 0,
  returned_at          timestamptz,
  last_return_id       bigint,
  note                 text not null default '',
  version              bigint not null default 1,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists idx_fc_serials_sku_status on public.fc_serials(sku, status);
create index if not exists idx_fc_serials_status on public.fc_serials(status);
create index if not exists idx_fc_serials_box on public.fc_serials(reserved_shipment_id) where reserved_shipment_id is not null;
create index if not exists idx_fc_serials_unprinted on public.fc_serials(sku) where label_printed_at is null;

create table if not exists public.fc_serial_events (
  id            bigserial primary key,
  serial_no     text not null references public.fc_serials(serial_no) on delete restrict,
  event_type    text not null,
  from_status   text,
  to_status     text,
  order_id      text,
  order_item_id text,
  shipment_id   bigint,
  tracking_no   text,
  customer_key  text,
  customer_name text,
  actor         text not null default '',
  note          text not null default '',
  payload       jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index if not exists idx_fc_serial_events_serial on public.fc_serial_events(serial_no, created_at desc);
create index if not exists idx_fc_serial_events_type on public.fc_serial_events(event_type, created_at desc);
create index if not exists idx_fc_serial_events_order on public.fc_serial_events(order_id) where order_id is not null;
create index if not exists idx_fc_serial_events_tracking on public.fc_serial_events(tracking_no) where tracking_no is not null;

-- =====================================================================
-- 4. 품목별 재고 카운터(파생) + 조회 뷰
-- =====================================================================

create table if not exists public.fc_item_stock (
  sku                 text primary key references public.fc_items(sku),
  unlabeled_qty       integer not null default 0 check (unlabeled_qty >= 0),
  in_stock_qty        integer not null default 0 check (in_stock_qty >= 0),
  boxed_qty           integer not null default 0 check (boxed_qty >= 0),
  reserved_qty        integer not null default 0 check (reserved_qty >= 0),
  discarded_qty       integer not null default 0 check (discarded_qty >= 0),
  last_pushed_qty     integer,
  last_pushed_version bigint,
  push_locked         boolean not null default false,
  version             bigint not null default 1,
  updated_at          timestamptz not null default now()
);

create or replace view public.v_fc_item_stock as
select s.sku, i.product_name, i.option_name, i.display_name, i.category_no, i.category_path,
       i.model, i.part_group, i.migration_status, i.use_inventory,
       s.unlabeled_qty, s.in_stock_qty, s.boxed_qty, s.reserved_qty, s.discarded_qty,
       (s.unlabeled_qty + s.in_stock_qty + s.boxed_qty) as physical_qty,
       greatest(0, s.unlabeled_qty + s.in_stock_qty - s.reserved_qty) as available_qty,
       s.last_pushed_qty, s.push_locked, s.version, s.updated_at
  from public.fc_item_stock s
  join public.fc_items i on i.sku = s.sku;

-- 뷰는 호출자 권한으로(RLS 가 그대로 적용되게)
alter view public.v_fc_item_stock set (security_invoker = true);

-- =====================================================================
-- 5. 주문·주문품목
-- =====================================================================

create table if not exists public.fc_orders (
  order_id              text primary key,
  store_id              text not null default 'FIXCON_CAFE24',
  member_id             text,
  buyer_name            text,
  receiver_name         text,
  receiver_phone        text,
  receiver_phone_raw    text,
  receiver_zip          text,
  receiver_address      text,
  receiver_address_norm text,
  shipping_memo         text not null default '',
  ordered_at            timestamptz not null,
  paid                  text not null default '',
  paid_at               timestamptz,
  canceled              boolean not null default false,
  order_status_summary  text not null default '',
  order_place_id        text,
  market_id             text,
  total_qty             integer not null default 0,
  merge_group_key       text,
  merge_key_kind        text,
  merge_hold            boolean not null default false,
  raw                   jsonb not null default '{}'::jsonb,
  last_synced_at        timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists idx_fc_orders_merge on public.fc_orders(merge_group_key) where merge_group_key is not null;
create index if not exists idx_fc_orders_paid on public.fc_orders(paid, canceled, ordered_at desc);

create table if not exists public.fc_order_items (
  order_item_id       text primary key,
  order_id            text not null references public.fc_orders(order_id) on delete cascade,
  sku                 text references public.fc_items(sku),
  cafe24_product_no   text,
  cafe24_variant_code text,
  product_name        text not null default '',
  option_name         text not null default '',
  ordered_qty         integer not null default 0,
  canceled_qty        integer not null default 0,
  shipped_qty         integer not null default 0,
  reserved_qty        integer not null default 0,
  boxed_qty           integer not null default 0,
  shortage_qty        integer not null default 0,
  item_status         text not null default 'PENDING'
      check (item_status in ('PENDING','RESERVED','PARTIAL_SHORT','BOXED','PACKED','SHIPPED','CANCELED','BACKORDER')),
  cafe24_item_status  text not null default '',
  claim_code          text,
  claim_quantity      integer not null default 0,
  unmapped            boolean not null default false,
  updated_at          timestamptz not null default now(),
  created_at          timestamptz not null default now()
);
create index if not exists idx_fc_order_items_order on public.fc_order_items(order_id);
create index if not exists idx_fc_order_items_sku on public.fc_order_items(sku);
create index if not exists idx_fc_order_items_variant on public.fc_order_items(cafe24_variant_code);

-- =====================================================================
-- 6. 박스(송장)·합포장·스캔 바인딩
-- =====================================================================

create table if not exists public.fc_shipments (
  shipment_id           bigserial primary key,
  store_id              text not null default 'FIXCON_CAFE24',
  tracking_no           text unique,
  carrier_code          text not null default '0004',
  carrier_name          text not null default '로젠택배',
  status                text not null default 'OPEN'
      check (status in ('OPEN','PACKED','DISPATCH_PENDING','DISPATCHED','PARTIAL_DISPATCHED','VOIDED')),
  dispatch_status       text not null default 'NONE'
      check (dispatch_status in ('NONE','PENDING','SENT','PARTIAL','FAILED')),
  dispatch_refusal_code text,
  primary_order_id      text references public.fc_orders(order_id),
  customer_key          text,
  recipient_name        text not null default '',
  recipient_phone       text not null default '',
  recipient_address     text not null default '',
  shipping_memo         text not null default '',
  box_label             text not null default '',
  wave_date             date not null,
  export_batch_id       bigint,
  tracking_issued_at    timestamptz,
  packed_at             timestamptz,
  dispatched_at         timestamptz,
  voided_at             timestamptz,
  created_by            text not null default '',
  note                  text not null default '',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists idx_fc_shipments_status on public.fc_shipments(status, wave_date desc);
create index if not exists idx_fc_shipments_customer on public.fc_shipments(customer_key) where status = 'OPEN';

create table if not exists public.fc_shipment_orders (
  id             bigserial primary key,
  shipment_id    bigint not null references public.fc_shipments(shipment_id) on delete cascade,
  order_id       text not null references public.fc_orders(order_id),
  link_type      text not null check (link_type in ('PRIMARY','MERGED_ADDITION','SPLIT_BOX')),
  linked_at      timestamptz not null default now(),
  linked_by      text not null default '',
  removed_at     timestamptz,
  removed_reason text
);
create unique index if not exists uq_fc_ship_order_active on public.fc_shipment_orders(order_id) where removed_at is null;
create unique index if not exists uq_fc_ship_order_pair on public.fc_shipment_orders(shipment_id, order_id) where removed_at is null;

create table if not exists public.fc_shipment_serials (
  id             bigserial primary key,
  shipment_id    bigint not null references public.fc_shipments(shipment_id) on delete cascade,
  serial_no      text not null references public.fc_serials(serial_no),
  order_item_id  text references public.fc_order_items(order_item_id),
  scanned_at     timestamptz not null default now(),
  scanned_by     text not null default '',
  released_at    timestamptz,
  release_reason text
);
create unique index if not exists uq_fc_ship_serial_active on public.fc_shipment_serials(serial_no) where released_at is null;
create index if not exists idx_fc_ship_serials_box on public.fc_shipment_serials(shipment_id) where released_at is null;

-- =====================================================================
-- 7. 발송처리 잡, 반품 큐, 재고 outbox, 라벨 배치, 초기 실사, 초기 적재 기록
-- =====================================================================

create table if not exists public.fc_dispatch_jobs (
  job_id          bigserial primary key,
  store_id        text not null default 'FIXCON_CAFE24',
  trigger_type    text not null default 'MANUAL' check (trigger_type in ('MANUAL','RETRY','SINGLE')),
  requested_by    text not null default '',
  status          text not null default 'QUEUED'
      check (status in ('QUEUED','RUNNING','DONE','PARTIAL','FAILED')),
  shipment_count  integer not null default 0,
  order_count     integer not null default 0,
  success_count   integer not null default 0,
  fail_count      integer not null default 0,
  note            text not null default '',
  requested_at    timestamptz not null default now(),
  started_at      timestamptz,
  finished_at     timestamptz
);

create table if not exists public.fc_dispatch_job_items (
  id               bigserial primary key,
  job_id           bigint not null references public.fc_dispatch_jobs(job_id) on delete cascade,
  shipment_id      bigint not null references public.fc_shipments(shipment_id),
  order_id         text not null,
  tracking_no      text,
  order_item_codes text[] not null default '{}',
  status           text not null default 'PENDING'
      check (status in ('PENDING','SENDING','SENT','ALREADY_SENT','FAILED','REFUSED','SKIPPED')),
  refusal_code     text,
  http_status      integer,
  message          text not null default '',
  attempt_count    integer not null default 0,
  next_retry_at    timestamptz,
  last_attempt_at  timestamptz,
  response         jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists idx_fc_dispatch_items_job on public.fc_dispatch_job_items(job_id, status);
create unique index if not exists uq_fc_dispatch_order_tracking on public.fc_dispatch_job_items(order_id, tracking_no)
  where tracking_no is not null and status in ('SENDING','SENT','ALREADY_SENT');

create table if not exists public.fc_return_queue (
  id                 bigserial primary key,
  store_id           text not null default 'FIXCON_CAFE24',
  source             text not null default 'CAFE24_CLAIM' check (source in ('CAFE24_CLAIM','MANUAL_SCAN')),
  order_id           text,
  order_item_id      text,
  sku                text,
  product_name       text not null default '',
  qty                integer not null default 1,
  claim_code         text,
  cafe24_item_status text,
  serial_no          text references public.fc_serials(serial_no),
  status             text not null default 'OPEN'
      check (status in ('OPEN','RETURN_RECEIVED','INSPECTED_GOOD','INSPECTED_DISCARD','CLOSED')),
  detected_at        timestamptz not null default now(),
  scanned_at         timestamptz,
  resolved_by        text,
  resolved_at        timestamptz,
  note               text not null default '',
  payload            jsonb not null default '{}'::jsonb,
  updated_at         timestamptz not null default now()
);

create table if not exists public.fc_stock_outbox (
  id              bigserial primary key,
  sku             text not null references public.fc_items(sku),
  target_qty      integer not null,
  source_version  bigint,
  reason          text not null default '',
  status          text not null default 'PENDING'
      check (status in ('PENDING','DONE','FAILED','BLOCKED','DEAD_LETTER')),
  attempts        integer not null default 0,
  next_attempt_at timestamptz,
  last_error      text,
  blocked_reason  text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists idx_fc_stock_outbox_pending on public.fc_stock_outbox(status, next_attempt_at);

create table if not exists public.fc_label_batches (
  batch_id    bigserial primary key,
  kind        text not null default 'RECEIVE' check (kind in ('RECEIVE','INITIAL_BULK','JIT','REPRINT')),
  preset      text not null default 'ILABEL880',
  start_cell  integer not null default 1,
  cell_count  integer not null default 0,
  status      text not null default 'CREATED' check (status in ('CREATED','PRINTED','ATTACHED','CANCELED')),
  created_by  text not null default '',
  created_at  timestamptz not null default now(),
  printed_at  timestamptz,
  attached_at timestamptz,
  note        text not null default ''
);

create table if not exists public.fc_label_batch_serials (
  batch_id  bigint not null references public.fc_label_batches(batch_id) on delete cascade,
  serial_no text not null references public.fc_serials(serial_no),
  cell_no   integer,
  sku       text,
  primary key (batch_id, serial_no)
);

create table if not exists public.fc_init_audits (
  id            bigserial primary key,
  sku           text not null references public.fc_items(sku),
  expected_qty  integer not null,
  counted_qty   integer not null,
  diff          integer not null,
  status        text not null default 'PENDING' check (status in ('PENDING','APPROVED','REJECTED')),
  requested_by  text not null default '',
  requested_at  timestamptz not null default now(),
  approved_by   text,
  approved_at   timestamptz,
  note          text not null default ''
);

create table if not exists public.fc_initial_load_runs (
  id            bigserial primary key,
  mode          text not null check (mode in ('DRY_RUN','APPLY')),
  ran_at        timestamptz not null default now(),
  actor         text not null default '',
  categories    integer not null default 0,
  items         integer not null default 0,
  total_qty     integer not null default 0,
  new_items     integer not null default 0,
  notes         jsonb not null default '{}'::jsonb
);

-- =====================================================================
-- 8. fc_* 테이블 RLS(읽기 전용 정책) + GRANT
--    anon: 아무 권한 없음. authenticated: active 사용자만 SELECT.
--    쓰기 정책 없음 → 변경은 security definer RPC(또는 service 서버)만.
-- =====================================================================

do $$
declare
  t text;
  fc_tables text[] := array[
    'fc_categories','fc_items','fc_item_aliases','fc_receipts','fc_serials','fc_serial_events',
    'fc_item_stock','fc_orders','fc_order_items','fc_shipments','fc_shipment_orders','fc_shipment_serials',
    'fc_dispatch_jobs','fc_dispatch_job_items','fc_return_queue','fc_stock_outbox',
    'fc_label_batches','fc_label_batch_serials','fc_init_audits','fc_initial_load_runs'
  ];
begin
  foreach t in array fc_tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists fc_read on public.%I', t);
    execute format('create policy fc_read on public.%I for select to authenticated using (public.wms_is_active_user())', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

revoke all on public.v_fc_item_stock from anon;
grant select on public.v_fc_item_stock to authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- Realtime: 화면이 오늘 기준으로만 구독하는 테이블(설계 2-2 #6)
do $$
declare
  t text;
  rt_tables text[] := array['fc_shipments','fc_shipment_orders','fc_order_items','fc_shipment_serials','fc_return_queue','fc_item_stock','fc_serials'];
begin
  foreach t in array rt_tables loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;

-- =====================================================================
-- 9. 계정 관리 RPC (analo-wms 002_auth_rbac.sql 복제)
-- =====================================================================

create or replace function public.wms_admin_create_user(
  p_email text,
  p_password text,
  p_display_name text default '',
  p_is_admin boolean default false,
  p_can_outbound boolean default true,
  p_can_inbound boolean default true,
  p_can_print_label boolean default true,
  p_can_adjust_stock boolean default false,
  p_can_manage_products boolean default false,
  p_is_active boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, auth, pg_temp
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_pass  text := coalesce(p_password, '');
  v_name  text := nullif(trim(coalesce(p_display_name, '')), '');
  v_id    uuid := gen_random_uuid();
begin
  if not public.wms_has_permission('is_admin') then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  if v_email = '' or position('@' in v_email) < 2 then
    return jsonb_build_object('ok', false, 'error', 'bad_email');
  end if;
  if length(v_pass) < 6 then
    return jsonb_build_object('ok', false, 'error', 'weak_password');
  end if;

  if exists (select 1 from auth.users u where lower(u.email) = v_email) then
    return jsonb_build_object('ok', false, 'error', 'email_exists');
  end if;

  insert into auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    confirmation_token, recovery_token, email_change, email_change_token_new,
    created_at, updated_at
  ) values (
    v_id,
    '00000000-0000-0000-0000-000000000000',
    'authenticated',
    'authenticated',
    v_email,
    crypt(v_pass, gen_salt('bf', 10)),
    now(),
    jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
    jsonb_build_object('display_name', coalesce(v_name, split_part(v_email, '@', 1))),
    '', '', '', '',
    now(),
    now()
  );

  insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
  values (
    gen_random_uuid(),
    v_id,
    v_id::text,
    'email',
    jsonb_build_object('sub', v_id::text, 'email', v_email, 'email_verified', true),
    now(),
    now(),
    now()
  );

  insert into public.user_permissions (
    user_id, email, display_name, is_admin, can_outbound, can_inbound,
    can_print_label, can_adjust_stock, can_manage_products, is_active
  ) values (
    v_id, v_email, coalesce(v_name, split_part(v_email, '@', 1)),
    coalesce(p_is_admin, false), coalesce(p_can_outbound, true), coalesce(p_can_inbound, true),
    coalesce(p_can_print_label, true), coalesce(p_can_adjust_stock, false), coalesce(p_can_manage_products, false),
    coalesce(p_is_active, true)
  )
  on conflict (user_id) do update set
    email = excluded.email,
    display_name = excluded.display_name,
    is_admin = excluded.is_admin,
    can_outbound = excluded.can_outbound,
    can_inbound = excluded.can_inbound,
    can_print_label = excluded.can_print_label,
    can_adjust_stock = excluded.can_adjust_stock,
    can_manage_products = excluded.can_manage_products,
    is_active = excluded.is_active,
    updated_at = now();

  return jsonb_build_object('ok', true, 'user_id', v_id, 'email', v_email);
exception
  when others then
    return jsonb_build_object('ok', false, 'error', 'exception', 'message', sqlerrm);
end;
$$;

create or replace function public.wms_admin_set_password(p_user_id uuid, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, auth, pg_temp
as $$
begin
  if not public.wms_has_permission('is_admin') then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if length(coalesce(p_password, '')) < 6 then
    return jsonb_build_object('ok', false, 'error', 'weak_password');
  end if;

  update auth.users
     set encrypted_password = crypt(p_password, gen_salt('bf', 10)),
         email_confirmed_at = coalesce(email_confirmed_at, now()),
         confirmation_token = coalesce(confirmation_token, ''),
         recovery_token = coalesce(recovery_token, ''),
         email_change = coalesce(email_change, ''),
         email_change_token_new = coalesce(email_change_token_new, ''),
         updated_at = now()
   where id = p_user_id;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'user_not_found');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wms_change_my_password(p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, auth, pg_temp
as $$
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.wms_is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if length(coalesce(p_password, '')) < 6 then
    return jsonb_build_object('ok', false, 'error', 'weak_password');
  end if;

  update auth.users
     set encrypted_password = crypt(p_password, gen_salt('bf', 10)),
         updated_at = now()
   where id = auth.uid();

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wms_admin_list_users()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_out jsonb;
begin
  if not public.wms_has_permission('is_admin') then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  select coalesce(jsonb_agg(x order by x->>'is_admin' desc, x->>'created_at'), '[]'::jsonb)
    into v_out
    from (
      select jsonb_build_object(
        'user_id', p.user_id,
        'email', p.email,
        'display_name', p.display_name,
        'is_admin', p.is_admin,
        'can_outbound', p.can_outbound,
        'can_inbound', p.can_inbound,
        'can_print_label', p.can_print_label,
        'can_adjust_stock', p.can_adjust_stock,
        'can_manage_products', p.can_manage_products,
        'is_active', p.is_active,
        'created_at', p.created_at,
        'last_sign_in_at', u.last_sign_in_at,
        'confirmed', (u.email_confirmed_at is not null)
      ) as x
        from public.user_permissions p
        left join auth.users u on u.id = p.user_id
    ) s;

  return jsonb_build_object('ok', true, 'users', v_out);
end;
$$;

revoke all on function public.wms_admin_create_user(text, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean) from public, anon;
revoke all on function public.wms_admin_set_password(uuid, text) from public, anon;
revoke all on function public.wms_change_my_password(text) from public, anon;
revoke all on function public.wms_admin_list_users() from public, anon;

grant execute on function public.wms_admin_create_user(text, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean) to authenticated;
grant execute on function public.wms_admin_set_password(uuid, text) to authenticated;
grant execute on function public.wms_change_my_password(text) to authenticated;
grant execute on function public.wms_admin_list_users() to authenticated;

-- 계정 생성/수정 보조 트리거
create or replace function public.wms_on_auth_user_created()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.user_permissions (
    user_id, email, display_name, is_admin, can_outbound, can_inbound,
    can_print_label, can_adjust_stock, can_manage_products, is_active
  ) values (
    new.id,
    lower(coalesce(new.email, new.id::text)),
    coalesce(new.raw_user_meta_data->>'display_name', split_part(coalesce(new.email, 'user'), '@', 1)),
    false, false, false, false, false, false, false
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists wms_on_auth_user_created on auth.users;
create trigger wms_on_auth_user_created
  after insert on auth.users
  for each row execute function public.wms_on_auth_user_created();

create or replace function public.wms_guard_last_admin()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if old.is_admin and old.is_active and (not new.is_admin or not new.is_active) then
      if not exists (
        select 1 from public.user_permissions
         where is_admin and is_active and user_id <> old.user_id
      ) then
        raise exception '마지막 관리자는 비활성화하거나 관리자 권한을 뺄 수 없습니다';
      end if;
    end if;
  elsif tg_op = 'DELETE' then
    if old.is_admin and old.is_active then
      if not exists (
        select 1 from public.user_permissions
         where is_admin and is_active and user_id <> old.user_id
      ) then
        raise exception '마지막 관리자 계정은 삭제할 수 없습니다';
      end if;
    end if;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists wms_guard_last_admin on public.user_permissions;
create trigger wms_guard_last_admin
  before update or delete on public.user_permissions
  for each row execute function public.wms_guard_last_admin();

create or replace function public.wms_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists wms_touch_updated_at on public.user_permissions;
create trigger wms_touch_updated_at
  before update on public.user_permissions
  for each row execute function public.wms_touch_updated_at();

-- =====================================================================
-- 10. 초기 적재 RPC (설계 5-1) — 서버(service_role) 전용
--   p_payload = {"categories":[...], "items":[...]}
--   categories: {category_no,name,parent_no,depth,path,sort_order}
--   items: {cafe24_product_no,cafe24_variant_code,cafe24_product_code,product_name,option_name,
--           display_name,category_no,category_path,model,part_group,use_inventory,display_flag,
--           selling_flag,quantity,meta}
--   dry_run=true 이면 아무것도 쓰지 않고 new_items/new_categories/total_qty 만 돌려준다.
--   apply: 새 variant 는 내부 sku 발급 + fc_items + fc_item_stock(unlabeled_qty=quantity,
--          last_pushed_qty=quantity, push_locked=true, migration_status='UNLABELED').
--          이미 있는 variant 는 메타데이터만 갱신하고 수량·카운터·상태는 건드리지 않는다(멱등).
--   카페24로 push 하지 않는다(outbox 생성 없음). 시리얼도 이 단계에서 만들지 않는다.
-- =====================================================================
create or replace function public.fc_apply_initial_load(p_payload jsonb, p_dry_run boolean default true, p_actor text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_cats jsonb := coalesce(p_payload->'categories', '[]'::jsonb);
  v_items jsonb := coalesce(p_payload->'items', '[]'::jsonb);
  c jsonb;
  it jsonb;
  v_variant text;
  v_sku text;
  v_qty integer;
  v_existing text;
  v_item_skus text[] := '{}'::text[];
  v_new_skus text[] := '{}'::text[];
  v_cats_count integer := 0;
  v_items_count integer := 0;
  v_new_count integer := 0;
  v_total_qty integer := 0;
  v_existing_count integer := 0;
  v_exists_cat text;
  v_exists_item text;
  v_missing_cat text;
begin
  -- categories
  for c in select * from jsonb_array_elements(v_cats) loop
    if coalesce(c->>'category_no', '') = '' then
      continue;
    end if;
    v_cats_count := v_cats_count + 1;
    select category_no into v_exists_cat from public.fc_categories where category_no = c->>'category_no';
    if v_exists_cat is null then
      if not coalesce(p_dry_run, true) then
        insert into public.fc_categories (category_no, name, parent_no, depth, path, sort_order, synced_at)
        values (c->>'category_no', coalesce(c->>'name',''), nullif(c->>'parent_no',''),
                coalesce((c->>'depth')::integer, 1), coalesce(c->>'path',''),
                coalesce((c->>'sort_order')::integer, 0), now());
      end if;
    elsif not coalesce(p_dry_run, true) then
      update public.fc_categories set
        name = coalesce(c->>'name', name),
        parent_no = nullif(c->>'parent_no', ''),
        depth = coalesce((c->>'depth')::integer, depth),
        path = coalesce(c->>'path', path),
        sort_order = coalesce((c->>'sort_order')::integer, sort_order),
        synced_at = now()
      where category_no = c->>'category_no';
    end if;
  end loop;

  -- items
  for it in select * from jsonb_array_elements(v_items) loop
    v_variant := nullif(trim(coalesce(it->>'cafe24_variant_code','')), '');
    if v_variant is null then
      continue;
    end if;
    v_items_count := v_items_count + 1;
    v_qty := greatest(0, coalesce((it->>'quantity')::integer, 0));
    v_total_qty := v_total_qty + v_qty;
    v_sku := null;
    select sku into v_sku from public.fc_items where cafe24_variant_code = v_variant;

    if v_sku is null then
      v_new_count := v_new_count + 1;
      if not coalesce(p_dry_run, true) then
        v_sku := 'FCV-' || lpad(nextval('public.fc_item_sku_seq')::text, 6, '0');
        insert into public.fc_items (
          sku, cafe24_product_no, cafe24_variant_code, cafe24_product_code,
          product_name, option_name, display_name, category_no, category_path,
          model, part_group, use_inventory, display_flag, selling_flag,
          cafe24_qty_at_load, migration_status, active, meta
        ) values (
          v_sku, coalesce(it->>'cafe24_product_no',''), v_variant, nullif(it->>'cafe24_product_code',''),
          coalesce(it->>'product_name',''), coalesce(it->>'option_name',''), coalesce(it->>'display_name',''),
          nullif(it->>'category_no',''), coalesce(it->>'category_path',''),
          coalesce(it->>'model',''), coalesce(it->>'part_group',''),
          coalesce(it->>'use_inventory','T'), coalesce(it->>'display_flag','T'), coalesce(it->>'selling_flag','T'),
          v_qty, 'UNLABELED', true, coalesce(it->'meta', '{}'::jsonb)
        );
        insert into public.fc_item_stock (
          sku, unlabeled_qty, in_stock_qty, boxed_qty, reserved_qty, discarded_qty,
          last_pushed_qty, push_locked, version, updated_at
        ) values (
          v_sku, v_qty, 0, 0, 0, 0, v_qty, true, 1, now()
        );
        v_new_skus := array_append(v_new_skus, v_sku);
      end if;
    else
      v_existing_count := v_existing_count + 1;
      if not coalesce(p_dry_run, true) then
        update public.fc_items set
          cafe24_product_no = coalesce(it->>'cafe24_product_no', cafe24_product_no),
          cafe24_product_code = coalesce(nullif(it->>'cafe24_product_code',''), cafe24_product_code),
          product_name = coalesce(it->>'product_name', product_name),
          option_name = coalesce(it->>'option_name', option_name),
          display_name = coalesce(it->>'display_name', display_name),
          category_no = coalesce(nullif(it->>'category_no',''), category_no),
          category_path = coalesce(it->>'category_path', category_path),
          model = case when coalesce(model,'') = '' then coalesce(it->>'model','') else model end,
          part_group = case when coalesce(part_group,'') = '' then coalesce(it->>'part_group','') else part_group end,
          use_inventory = coalesce(it->>'use_inventory', use_inventory),
          display_flag = coalesce(it->>'display_flag', display_flag),
          selling_flag = coalesce(it->>'selling_flag', selling_flag),
          active = true,
          meta = coalesce(it->'meta', '{}'::jsonb),
          updated_at = now()
        where sku = v_sku;
      end if;
    end if;
    v_item_skus := array_append(v_item_skus, coalesce(v_sku, 'NEW:'||v_variant));
  end loop;

  if not coalesce(p_dry_run, true) then
    insert into public.fc_initial_load_runs (mode, actor, categories, items, total_qty, new_items, notes)
    values ('APPLY', coalesce(p_actor,''), v_cats_count, v_items_count, v_total_qty, v_new_count,
            jsonb_build_object('new_skus', to_jsonb(v_new_skus),
                               'existing_items', v_existing_count,
                               'as_of', now()));
  end if;

  return jsonb_build_object(
    'ok', true,
    'dry_run', coalesce(p_dry_run, true),
    'categories', v_cats_count,
    'items', v_items_count,
    'new_items', v_new_count,
    'existing_items', v_existing_count,
    'total_qty', v_total_qty
  );
end;
$$;

comment on function public.fc_apply_initial_load(jsonb, boolean, text) is
  '카페24 본점 초기 적재(설계 5-1). dry_run=true 는 쓰기 없음. service_role 전용.';

revoke all on function public.fc_apply_initial_load(jsonb, boolean, text) from public, anon, authenticated;
grant execute on function public.fc_apply_initial_load(jsonb, boolean, text) to service_role;
revoke all on function public.wms_on_auth_user_created() from public, anon, authenticated;
revoke all on function public.wms_guard_last_admin() from public, anon, authenticated;
revoke all on function public.wms_touch_updated_at() from public, anon, authenticated;

-- =====================================================================
-- 11. service_role(서버 전용 secret 키) 읽기 권한
--   security definer RPC 는 소유자(postgres)로 실행되므로 별도 권한이 필요 없다.
--   서버가 REST(secret 키)로 상태를 확인할 때를 위해 fc_* 테이블 SELECT 만 허용한다.
-- =====================================================================
do $$
declare
  t text;
  fc_tables text[] := array[
    'fc_categories','fc_items','fc_item_aliases','fc_receipts','fc_serials','fc_serial_events',
    'fc_item_stock','fc_orders','fc_order_items','fc_shipments','fc_shipment_orders','fc_shipment_serials',
    'fc_dispatch_jobs','fc_dispatch_job_items','fc_return_queue','fc_stock_outbox',
    'fc_label_batches','fc_label_batch_serials','fc_init_audits','fc_initial_load_runs','sync_logs'
  ];
begin
  foreach t in array fc_tables loop
    execute format('grant select on public.%I to service_role', t);
  end loop;
end $$;
grant select on public.v_fc_item_stock to service_role;
