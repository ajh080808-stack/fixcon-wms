/* 수정 요청 게시판 헬퍼 — 픽스콘 출고센터 v2.10.0 (fixcon-wms)
   DB: public.fc_change_requests · Storage: 비공개 버킷 fixcon-request-images (requests/{uid}/{file})
   DOM·Supabase 에 의존하지 않는 순수 함수만 둔다 — Node 테스트(test/changerequests-test.mjs)로 검증한다. */

export const CR_IMAGE_BUCKET = 'fixcon-request-images';
export const CR_MAX_IMAGES = 3;
export const CR_MAX_IMAGE_BYTES = 10485760; // 10MB — 버킷 file_size_limit 과 같은 값
export const CR_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const CR_TITLE_MAX = 120;
export const CR_BODY_MAX = 4000;
export const CR_AUTHOR_MAX = 40;
export const CR_TAB_MAX = 40;

export const CR_CATEGORIES = ['화면/UI', '주문/포장/송장', '인쇄/라벨', '재고/검색', '버그/오류', '기타'];
export const CR_PRIORITIES = ['급함', '보통', '천천히'];
export const CR_DEFAULT_CATEGORY = '화면/UI';
export const CR_DEFAULT_PRIORITY = '보통';

/* "어느 화면에서 봤나요?" 선택 목록 — 지금 앱의 탭 이름 그대로 */
export const CR_TAB_OPTIONS = [
  '', '신규·피킹', '상품 포장', '발송 대기', '완료·발송내역', '재고', '입고·라벨', '고유번호·반품', '입출고 내역', '설정', '수정 요청', '기타/공통'
];

/* 상태 배지 매핑 — DB status → 화면 글자·색 */
export const CR_STATUS = {
  PENDING: { label: '접수됨', cls: 'blue' },
  REVIEWING: { label: '확인 중', cls: 'warn' },
  IN_PROGRESS: { label: '진행 중', cls: 'purple' },
  DONE: { label: '완료', cls: 'ok' },
  REJECTED: { label: '보류', cls: 'gray' }
};
export const CR_OPEN_STATUSES = ['PENDING', 'REVIEWING', 'IN_PROGRESS'];

/* 목록 상태 필터 버튼 */
export const CR_FILTERS = [
  ['all', '전체'],
  ['pending', '접수 대기'],
  ['active', '진행 중'],
  ['done', '완료'],
  ['rejected', '보류']
];

export const CR_AUTHOR_KEY = 'fixcon.requests.author.v1';

export function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function statusInfo(status) {
  return CR_STATUS[status] || { label: String(status || ''), cls: 'gray' };
}
export function statusLabel(status) { return statusInfo(status).label; }
export function statusBadgeClass(status) { return statusInfo(status).cls; }
export function isOpenStatus(status) { return CR_OPEN_STATUSES.indexOf(status) >= 0; }

/* 미완료(접수됨·확인 중·진행 중) 건수 — 상단 탭 숫자 배지 */
export function openCount(rows) {
  return (rows || []).filter((r) => r && isOpenStatus(r.status)).length;
}

export function matchFilter(row, filter) {
  const st = row && row.status;
  if (filter === 'pending') return st === 'PENDING';
  if (filter === 'active') return st === 'REVIEWING' || st === 'IN_PROGRESS';
  if (filter === 'done') return st === 'DONE';
  if (filter === 'rejected') return st === 'REJECTED';
  return true;
}

/* 최신순(created_at 내림차순) 유지 — 서버가 준 순서를 바탕으로 안정 정렬 */
export function sortRequests(rows) {
  return (rows || []).slice().sort((a, b) => {
    const ta = Date.parse(a && a.created_at) || 0;
    const tb = Date.parse(b && b.created_at) || 0;
    if (tb !== ta) return tb - ta;
    return Number((b && b.id) || 0) - Number((a && a.id) || 0);
  });
}

export function filterRequests(rows, filter) {
  return sortRequests(rows).filter((r) => matchFilter(r, filter));
}

export function filterCounts(rows) {
  const list = rows || [];
  const out = { all: list.length, pending: 0, active: 0, done: 0, rejected: 0 };
  list.forEach((r) => {
    const st = r && r.status;
    if (st === 'PENDING') out.pending += 1;
    else if (st === 'REVIEWING' || st === 'IN_PROGRESS') out.active += 1;
    else if (st === 'DONE') out.done += 1;
    else if (st === 'REJECTED') out.rejected += 1;
  });
  return out;
}

/* KST "MM-DD HH:MM" — 등록시각 표시용 */
export function formatKstDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
}

/* 작성 폼 검증 — 제목 1~120자 · 내용 1~4000자 · 구분/급한 정도/화면 위치 화이트리스트 */
export function validateChangeRequest(input) {
  const src = input || {};
  const title = String(src.title == null ? '' : src.title).trim();
  const body = String(src.body == null ? '' : src.body).trim();
  const category = String(src.category == null ? '' : src.category).trim() || CR_DEFAULT_CATEGORY;
  const priority = String(src.priority == null ? '' : src.priority).trim() || CR_DEFAULT_PRIORITY;
  let tabName = String(src.tab_name == null ? '' : src.tab_name).trim();
  const authorName = String(src.author_name == null ? '' : src.author_name).trim();
  const imagePaths = Array.isArray(src.image_paths) ? src.image_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim()) : [];

  const fail = (field, message) => ({ ok: false, field, message, value: { title, body, category, priority, tab_name: tabName, author_name: authorName, image_paths: imagePaths } });

  if (!title) return fail('title', '제목을 적어 주세요.');
  if (title.length > CR_TITLE_MAX) return fail('title', '제목은 ' + CR_TITLE_MAX + '자까지 적을 수 있어요.');
  if (!body) return fail('body', '어떤 부분을 고치면 되는지 자세히 적어 주세요.');
  if (body.length > CR_BODY_MAX) return fail('body', '요청 내용은 ' + CR_BODY_MAX + '자까지 적을 수 있어요.');
  if (CR_CATEGORIES.indexOf(category) < 0) return fail('category', '구분 값이 올바르지 않습니다.');
  if (CR_PRIORITIES.indexOf(priority) < 0) return fail('priority', '급한 정도 값이 올바르지 않습니다.');
  if (CR_TAB_OPTIONS.indexOf(tabName) < 0) tabName = ''; // 낯선 값은 비워 둔다(차단하지 않음)
  if (authorName.length > CR_AUTHOR_MAX) return fail('author_name', '이름은 ' + CR_AUTHOR_MAX + '자까지 적을 수 있어요.');
  if (imagePaths.length > CR_MAX_IMAGES) return fail('images', '사진은 최대 ' + CR_MAX_IMAGES + '장까지 붙일 수 있어요.');

  return {
    ok: true, field: '', message: '',
    value: { title, body, category, priority, tab_name: tabName, author_name: authorName, image_paths: imagePaths }
  };
}

/* RPC fc_submit_change_request 인자 모양으로 변환 */
export function buildSubmitArgs(value) {
  const v = value || {};
  return {
    p_title: String(v.title || '').trim(),
    p_body: String(v.body || '').trim(),
    p_category: v.category || CR_DEFAULT_CATEGORY,
    p_priority: v.priority || CR_DEFAULT_PRIORITY,
    p_tab_name: v.tab_name || '',
    p_author_name: String(v.author_name || '').trim(),
    p_image_paths: Array.isArray(v.image_paths) ? v.image_paths.slice() : []
  };
}

/* 파일 이름을 안전한 경로 조각으로 — 한글·공백·특수문자 제거, 확장자 유지 */
export function sanitizeImageName(name) {
  const raw = String(name == null ? '' : name).split(/[\\/]/).pop() || '';
  const m = raw.match(/\.([A-Za-z0-9]{1,5})$/);
  let ext = m ? m[1].toLowerCase() : '';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].indexOf(ext) < 0) ext = 'png';
  const base = (m ? raw.slice(0, raw.length - m[0].length) : raw).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'image';
  return base + '.' + ext;
}

/* 저장 경로: requests/{uid}/{timestamp}-{rand}-{safeName} — RLS 가 {uid} 폴더만 허용 */
export function buildImagePath(uid, fileName, nowMs, rand) {
  const u = String(uid || '').trim();
  const stamp = Number(nowMs || 0) || 0;
  const token = String(rand == null ? '' : rand).replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'r0';
  return 'requests/' + u + '/' + stamp + '-' + token + '-' + sanitizeImageName(fileName);
}

/* 첨부 고르기/붙여넣기 공통 검증 — 최대 장수 · 허용 형식 · 10MB */
export function acceptImageFiles(files, currentCount, max) {
  const limit = Number(max == null ? CR_MAX_IMAGES : max);
  let count = Number(currentCount) || 0;
  const accepted = [];
  const rejected = [];
  Array.from(files || []).forEach((f) => {
    if (!f) return;
    const name = f.name || '붙여넣은 이미지';
    const type = String(f.type || '').toLowerCase();
    if (CR_IMAGE_TYPES.indexOf(type) < 0) { rejected.push({ name, reason: 'type', message: 'JPG · PNG · WEBP · GIF 사진만 붙일 수 있어요: ' + name }); return; }
    if (Number(f.size || 0) > CR_MAX_IMAGE_BYTES) { rejected.push({ name, reason: 'size', message: '한 장에 10MB가 넘는 사진은 붙일 수 없어요: ' + name }); return; }
    if (count >= limit) { rejected.push({ name, reason: 'limit', message: '사진은 최대 ' + limit + '장까지 붙일 수 있어요.' }); return; }
    accepted.push(f);
    count += 1;
  });
  return { accepted, rejected };
}

/* Ctrl+V — clipboardData.items(또는 files)에서 사진 파일만 꺼낸다.
   브라우저 ClipboardItem: { kind: 'file', type: 'image/png', getAsFile() } */
export function clipboardImageFiles(clipboard) {
  if (!clipboard) return [];
  const out = [];
  const items = clipboard.items ? Array.from(clipboard.items) : [];
  items.forEach((it) => {
    if (!it) return;
    const kind = it.kind || (it.type && String(it.type).indexOf('image/') === 0 ? 'file' : '');
    const type = String(it.type || '').toLowerCase();
    if (kind !== 'file') return;
    if (CR_IMAGE_TYPES.indexOf(type) < 0) return;
    let file = null;
    try { file = typeof it.getAsFile === 'function' ? it.getAsFile() : (it.file || it); } catch (e) { file = null; }
    if (!file) return;
    if (typeof file.type !== 'string' || !file.type) { try { file.type = type; } catch (e) {} }
    out.push(file);
  });
  if (!out.length && clipboard.files) {
    Array.from(clipboard.files).forEach((f) => {
      if (f && CR_IMAGE_TYPES.indexOf(String(f.type || '').toLowerCase()) >= 0) out.push(f);
    });
  }
  return out;
}

/* "처리 메모" · "반영 버전" 표시 — 있을 때만 */
export function resolvedMeta(row) {
  const r = row || {};
  const note = String(r.assistant_note || '').trim();
  const version = String(r.resolved_version || '').trim();
  return { note, version, hasNote: !!note, hasVersion: !!version, show: !!(note || version) };
}

/* 첨부 사진 경로 목록(모든 행에서 중복 제거) */
export function collectImagePaths(rows) {
  const seen = new Set();
  const out = [];
  (rows || []).forEach((r) => {
    const paths = Array.isArray(r && r.image_paths) ? r.image_paths : [];
    paths.forEach((p) => { if (p && !seen.has(p)) { seen.add(p); out.push(p); } });
  });
  return out;
}
