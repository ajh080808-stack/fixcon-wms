-- =====================================================================
-- 018_fixcon_cafe24_qty_snapshot.sql — 픽스콘 WMS (멱등 · 여러 번 실행 OK)
--   사용자 요청(재혁 님 2026-12-29, #49725 · #49751):
--     "카페24재고랑 사이트 재고랑 차이가 많이 난다고해 ... 카페24 재고는 ... 딱 재고 갯수만 넣어두고 있는데
--      우리 사이트 픽스콘에는 무슨 가용 예약 박스 실물 창고 등등 너무 많아 ... 딱 눈에 보이게 재고만 쓰면 안되는건가?"
--     선택: "재고 화면 단순화(품목, 재고만 크게) + 카페24 재고 읽기 동기화까지 해서 숫자 맞추기"
--
--   원칙(절대 안전):
--     · 기존 바코드/시리얼/라벨/반품 내부 데이터(fc_item_stock 의 unlabeled_qty · in_stock_qty · reserved_qty ·
--       boxed_qty · discarded_qty · last_pushed_qty · push_locked · version)는 한 건도 수정·삭제하지 않는다.
--     · 카페24 재고는 fc_items 의 별도 읽기 전용 스냅샷 컬럼 두 개에만 저장한다.
--         fc_items.cafe24_qty             integer      — 카페24 본점 variant.quantity (현재 재고 기준)
--         fc_items.cafe24_qty_synced_at   timestamptz  — 마지막으로 카페24 재고를 확인한 시각
--       값은 fixcon-sync 0.8.5 catalog-sync(10분 자동 + [신상품·재고 가져오기] 버튼)가 카페24 GET 응답에서
--       읽어 갱신한다. 카페24 로 쓰는 요청(PUT/POST)은 여전히 0건 — 이 컬럼은 밀어 올리는 값이 아니라 읽어 온 스냅샷이다.
--     · v_fc_item_stock 뷰는 기존 컬럼 이름·순서·타입을 100% 그대로 두고 맨 끝에 두 컬럼만 덧붙인다.
--       (security_invoker=true · 소유자 · 권한도 001 그대로 유지)
--     · 데이터 UPDATE 0건 — 018 은 스키마(컬럼 2개 + 뷰 교체)만 바꾼다. 기존 행 백필은 fixcon-sync 0.8.5 첫 실행이 한다.
--
--   멱등: add column if not exists · create or replace view(같은 컬럼 구성) · alter view set · comment.
-- =====================================================================

alter table public.fc_items add column if not exists cafe24_qty integer;
alter table public.fc_items add column if not exists cafe24_qty_synced_at timestamptz;

comment on column public.fc_items.cafe24_qty is '카페24 본점 실시간 재고 읽기 전용 스냅샷(catalog-sync 갱신, 내부 시리얼/미부착 버킷과 분리, 018)';
comment on column public.fc_items.cafe24_qty_synced_at is '카페24 재고 스냅샷 마지막 확인 시각(catalog-sync 가 cafe24_qty 와 함께 갱신, 018)';

-- 기존 21개 컬럼(순서·이름·타입 그대로) + 맨 끝 cafe24_qty · cafe24_qty_synced_at 2개 추가
create or replace view public.v_fc_item_stock as
select s.sku, i.product_name, i.option_name, i.display_name, i.category_no, i.category_path,
       i.model, i.part_group, i.migration_status, i.use_inventory,
       s.unlabeled_qty, s.in_stock_qty, s.boxed_qty, s.reserved_qty, s.discarded_qty,
       (s.unlabeled_qty + s.in_stock_qty + s.boxed_qty) as physical_qty,
       greatest(0, s.unlabeled_qty + s.in_stock_qty - s.reserved_qty) as available_qty,
       s.last_pushed_qty, s.push_locked, s.version, s.updated_at,
       i.cafe24_qty, i.cafe24_qty_synced_at
  from public.fc_item_stock s
  join public.fc_items i on i.sku = s.sku;

-- 뷰는 호출자 권한으로(RLS 가 그대로 적용되게) — 001 과 동일. replace 뒤에도 반드시 다시 지정한다.
alter view public.v_fc_item_stock set (security_invoker = true);

comment on view public.v_fc_item_stock is '재고 뷰 — 018: 맨 끝에 fc_items.cafe24_qty · cafe24_qty_synced_at(카페24 본점 재고 읽기 전용 스냅샷) 추가. 기존 21개 컬럼 그대로';
