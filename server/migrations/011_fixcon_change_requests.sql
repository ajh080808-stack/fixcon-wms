-- =====================================================================
-- 011_fixcon_change_requests.sql — 픽스콘 WMS v2.10.0 (멱등)
--   현장 직원이 사이트 수정 요청을 접수하고 진행 상태를 확인하는 [수정 요청] 게시판.
--   ① public.fc_change_requests 테이블 — 추가 전용, 기존 테이블·데이터 무변경
--   ② updated_at 자동 갱신 + 완료/보류(DONE/REJECTED) 시 resolved_at 자동 기록 트리거
--   ③ RLS on fc_change_requests
--      · 활성 픽스콘 직원(authenticated + public.wms_is_active_user())만 SELECT
--      · INSERT 는 status='PENDING', notified_at is null, created_by=auth.uid(), 메모·버전 빈 값만
--      · UPDATE / DELETE / TRUNCATE 없음 → service_role 전용(직원이 임의로 완료 처리·메모 변조 불가)
--      · anon 은 테이블 권한 자체를 회수(전면 차단)
--   ④ 비공개 Storage 버킷 fixcon-request-images (10MB, jpeg/png/webp/gif)
--      경로 requests/{uid}/{file} — SELECT·INSERT 모두 활성 직원만, INSERT 는 본인 uid 폴더만
--   ⑤ RPC public.fc_submit_change_request — 검증 후 접수(PENDING) 1건 생성
--   안전: 기존 테이블 데이터 변경 0. 여러 번 실행 OK. 테스트 행·이미지는 남기지 않는다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- ① 테이블
-- ---------------------------------------------------------------------
create table if not exists public.fc_change_requests (
  id               bigint generated always as identity primary key,
  title            text not null,
  category         text not null default '화면/UI',
  priority         text not null default '보통',
  tab_name         text not null default '',
  body             text not null,
  author_name      text not null default '',
  image_paths      text[] not null default '{}',
  status           text not null default 'PENDING',
  notified_at      timestamptz null,
  assistant_note   text not null default '',
  resolved_version text not null default '',
  created_by       uuid null references auth.users(id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  resolved_at      timestamptz null,
  constraint fc_change_requests_title_len    check (char_length(btrim(title)) between 1 and 120),
  constraint fc_change_requests_body_len     check (char_length(btrim(body)) between 1 and 4000),
  constraint fc_change_requests_category_chk check (category in ('화면/UI', '주문/포장/송장', '인쇄/라벨', '재고/검색', '버그/오류', '기타')),
  constraint fc_change_requests_priority_chk check (priority in ('급함', '보통', '천천히')),
  constraint fc_change_requests_status_chk   check (status in ('PENDING', 'REVIEWING', 'IN_PROGRESS', 'DONE', 'REJECTED')),
  constraint fc_change_requests_images_chk   check (coalesce(array_length(image_paths, 1), 0) <= 3)
);

comment on table public.fc_change_requests is 'v2.10.0: 현장 직원 사이트 수정 요청 게시판. 직원은 SELECT/INSERT(접수만) 가능, 처리 상태·메모는 service_role 만 수정.';

-- 감시(check.sh) 조회용: 상태별 최신순 + 미통지 접수 대기 partial index
create index if not exists idx_fc_change_requests_status_created
  on public.fc_change_requests (status, created_at desc);
create index if not exists idx_fc_change_requests_pending_unnotified
  on public.fc_change_requests (created_at) where status = 'PENDING' and notified_at is null;

-- ---------------------------------------------------------------------
-- ② updated_at 자동 갱신 + resolved_at 자동 기록
-- ---------------------------------------------------------------------
create or replace function public.fc_change_requests_touch()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  new.updated_at := now();
  if new.status in ('DONE', 'REJECTED') then
    new.resolved_at := coalesce(new.resolved_at, now());
  else
    new.resolved_at := null;
  end if;
  return new;
end;
$fn$;

drop trigger if exists fc_change_requests_touch on public.fc_change_requests;
create trigger fc_change_requests_touch
  before update on public.fc_change_requests
  for each row execute function public.fc_change_requests_touch();

-- ---------------------------------------------------------------------
-- ③ RLS + 권한
-- ---------------------------------------------------------------------
alter table public.fc_change_requests enable row level security;

drop policy if exists fc_change_requests_read on public.fc_change_requests;
drop policy if exists fc_change_requests_insert on public.fc_change_requests;

create policy fc_change_requests_read on public.fc_change_requests
  for select to authenticated
  using (public.wms_is_active_user());

create policy fc_change_requests_insert on public.fc_change_requests
  for insert to authenticated
  with check (
    public.wms_is_active_user()
    and created_by = auth.uid()
    and status = 'PENDING'
    and notified_at is null
    and assistant_note = ''
    and resolved_version = ''
    and resolved_at is null
  );

-- 기본 권한(supabase 기본 ACL)으로 anon/authenticated 에게 새 테이블 권한이 붙지 않게 명시적으로 정리
revoke all on public.fc_change_requests from public, anon, authenticated;
grant select, insert on public.fc_change_requests to authenticated;
grant select, insert, update, delete on public.fc_change_requests to service_role;

-- identity 시퀀스: anon 차단, 직원은 값 생성만
revoke all on sequence public.fc_change_requests_id_seq from public, anon;
grant usage, select on sequence public.fc_change_requests_id_seq to authenticated, service_role;

-- ---------------------------------------------------------------------
-- ④ 비공개 Storage 버킷 fixcon-request-images
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fixcon-request-images', 'fixcon-request-images', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do update
  set name = excluded.name,
      public = false,
      file_size_limit = 10485760,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

drop policy if exists fc_req_img_read on storage.objects;
drop policy if exists fc_req_img_insert on storage.objects;

-- SELECT: 활성 픽스콘 직원만, requests/ 아래만 (다른 사람이 올린 요청 사진도 목록에서 보이게)
create policy fc_req_img_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'fixcon-request-images'
    and public.wms_is_active_user()
    and (storage.foldername(name))[1] = 'requests'
  );

-- INSERT: 활성 픽스콘 직원만, requests/{본인 uid}/ 폴더에만
create policy fc_req_img_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'fixcon-request-images'
    and public.wms_is_active_user()
    and (storage.foldername(name))[1] = 'requests'
    and (storage.foldername(name))[2] = auth.uid()::text
  );

-- ---------------------------------------------------------------------
-- ⑤ RPC fc_submit_change_request — 검증 후 접수 1건 생성
-- ---------------------------------------------------------------------
create or replace function public.fc_submit_change_request(
  p_title text,
  p_body text,
  p_category text default '화면/UI',
  p_priority text default '보통',
  p_tab_name text default '',
  p_author_name text default '',
  p_image_paths text[] default '{}'
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_uid uuid := auth.uid();
  v_title text := btrim(coalesce(p_title, ''));
  v_body text := btrim(coalesce(p_body, ''));
  v_category text := coalesce(nullif(btrim(coalesce(p_category, '')), ''), '화면/UI');
  v_priority text := coalesce(nullif(btrim(coalesce(p_priority, '')), ''), '보통');
  v_tab text := btrim(coalesce(p_tab_name, ''));
  v_author text := left(btrim(coalesce(p_author_name, '')), 40);
  v_images text[];
  v_path text;
  v_id bigint;
begin
  if v_uid is null or not public.wms_is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'forbidden', 'message', '픽스콘 직원 계정으로 로그인해야 요청을 남길 수 있습니다.');
  end if;
  if char_length(v_title) < 1 or char_length(v_title) > 120 then
    return jsonb_build_object('ok', false, 'error', 'title_length', 'message', '제목은 1~120자로 적어 주세요.');
  end if;
  if char_length(v_body) < 1 or char_length(v_body) > 4000 then
    return jsonb_build_object('ok', false, 'error', 'body_length', 'message', '요청 내용은 1~4000자로 적어 주세요.');
  end if;
  if v_category not in ('화면/UI', '주문/포장/송장', '인쇄/라벨', '재고/검색', '버그/오류', '기타') then
    return jsonb_build_object('ok', false, 'error', 'bad_category', 'message', '구분 값이 올바르지 않습니다.');
  end if;
  if v_priority not in ('급함', '보통', '천천히') then
    return jsonb_build_object('ok', false, 'error', 'bad_priority', 'message', '급한 정도 값이 올바르지 않습니다.');
  end if;
  if char_length(v_tab) > 40 then
    return jsonb_build_object('ok', false, 'error', 'bad_tab', 'message', '화면 위치 값이 너무 깁니다.');
  end if;

  select coalesce(array_agg(x), '{}'::text[]) into v_images
    from unnest(coalesce(p_image_paths, '{}'::text[])) as x
   where x is not null and btrim(x) <> '';
  if coalesce(array_length(v_images, 1), 0) > 3 then
    return jsonb_build_object('ok', false, 'error', 'too_many_images', 'message', '사진은 최대 3장까지 붙일 수 있습니다.');
  end if;
  foreach v_path in array v_images loop
    if v_path not like ('requests/' || v_uid::text || '/%') or position('..' in v_path) > 0 then
      return jsonb_build_object('ok', false, 'error', 'bad_image_path', 'message', '첨부 사진 경로가 올바르지 않습니다.');
    end if;
  end loop;

  insert into public.fc_change_requests
    (title, category, priority, tab_name, body, author_name, image_paths, status, created_by)
  values
    (v_title, v_category, v_priority, v_tab, v_body, v_author, v_images, 'PENDING', v_uid)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id);
end;
$fn$;

comment on function public.fc_submit_change_request(text, text, text, text, text, text, text[])
  is 'v2.10.0: 수정 요청 접수(활성 직원 전용). 제목 1~120자·내용 1~4000자·사진 3장·requests/{uid}/ 경로 검증 후 PENDING 으로 1건 생성.';

revoke all on function public.fc_submit_change_request(text, text, text, text, text, text, text[]) from public, anon;
grant execute on function public.fc_submit_change_request(text, text, text, text, text, text, text[]) to authenticated, service_role;
