import assert from 'node:assert/strict';
import {
  CR_CATEGORIES, CR_PRIORITIES, CR_STATUS, CR_FILTERS, CR_OPEN_STATUSES, CR_MAX_IMAGES, CR_MAX_IMAGE_BYTES,
  CR_DEFAULT_CATEGORY, CR_DEFAULT_PRIORITY, CR_IMAGE_BUCKET, CR_TAB_OPTIONS,
  escapeHtml, statusInfo, statusLabel, statusBadgeClass, isOpenStatus, openCount,
  matchFilter, filterRequests, filterCounts, sortRequests, formatKstDateTime,
  validateChangeRequest, buildSubmitArgs, sanitizeImageName, buildImagePath,
  acceptImageFiles, clipboardImageFiles, resolvedMeta, collectImagePaths
} from '../assets/lib/changerequests.js';

/* v2.10.0 [수정 요청] 게시판 — 필터 · 검증 · HTML 이스케이프 · Ctrl+V 이미지 추출 · 상태 배지 매핑 */

const row = (id, status, created, extra) => ({
  id, status, created_at: created, title: 't' + id, body: 'b' + id,
  category: '화면/UI', priority: '보통', tab_name: '', author_name: '', image_paths: [],
  ...(extra || {})
});

// 1) 상태 배지 매핑 — DB status → 글자·색
{
  assert.deepEqual(Object.keys(CR_STATUS).sort(), ['DONE', 'IN_PROGRESS', 'PENDING', 'REJECTED', 'REVIEWING']);
  assert.deepEqual(statusInfo('PENDING'), { label: '접수됨', cls: 'blue' });
  assert.deepEqual(statusInfo('REVIEWING'), { label: '확인 중', cls: 'warn' });
  assert.deepEqual(statusInfo('IN_PROGRESS'), { label: '진행 중', cls: 'purple' });
  assert.deepEqual(statusInfo('DONE'), { label: '완료', cls: 'ok' });
  assert.deepEqual(statusInfo('REJECTED'), { label: '보류', cls: 'gray' });
  assert.deepEqual(statusInfo('WHATEVER'), { label: 'WHATEVER', cls: 'gray' });
  assert.equal(statusLabel('REVIEWING'), '확인 중');
  assert.equal(statusBadgeClass('DONE'), 'ok');
  assert.deepEqual(CR_OPEN_STATUSES, ['PENDING', 'REVIEWING', 'IN_PROGRESS']);
  assert.equal(isOpenStatus('PENDING'), true);
  assert.equal(isOpenStatus('DONE'), false);
  assert.equal(isOpenStatus('REJECTED'), false);
  // 필터 버튼 5개 — 전체 / 접수 대기 / 진행 중 / 완료 / 보류
  assert.deepEqual(CR_FILTERS.map((f) => f[1]), ['전체', '접수 대기', '진행 중', '완료', '보류']);
  assert.deepEqual(CR_FILTERS.map((f) => f[0]), ['all', 'pending', 'active', 'done', 'rejected']);
  assert.equal(CR_IMAGE_BUCKET, 'fixcon-request-images');
  assert.deepEqual(CR_CATEGORIES, ['화면/UI', '주문/포장/송장', '인쇄/라벨', '재고/검색', '버그/오류', '기타']);
  assert.deepEqual(CR_PRIORITIES, ['급함', '보통', '천천히']);
  assert.equal(CR_TAB_OPTIONS[0], '');
  assert.ok(CR_TAB_OPTIONS.includes('상품 포장') && CR_TAB_OPTIONS.includes('수정 요청'));
}

// 2) 목록 필터 · 최신순 정렬 · 건수
{
  const rows = [
    row(1, 'PENDING', '2026-12-24T01:00:00+00:00'),
    row(2, 'REVIEWING', '2026-12-24T03:00:00+00:00'),
    row(3, 'IN_PROGRESS', '2026-12-24T02:00:00+00:00'),
    row(4, 'DONE', '2026-12-23T15:30:00+00:00'),
    row(5, 'REJECTED', '2026-12-22T15:30:00+00:00'),
    row(6, 'PENDING', '2026-12-24T03:00:00+00:00') // 2번과 같은 시각 → id 큰 쪽이 위
  ];
  const ids = (list) => list.map((r) => r.id);
  assert.deepEqual(ids(filterRequests(rows, 'all')), [6, 2, 3, 1, 4, 5]);
  assert.deepEqual(ids(filterRequests(rows, 'pending')), [6, 1]);
  assert.deepEqual(ids(filterRequests(rows, 'active')), [2, 3]);
  assert.deepEqual(ids(filterRequests(rows, 'done')), [4]);
  assert.deepEqual(ids(filterRequests(rows, 'rejected')), [5]);
  assert.deepEqual(ids(filterRequests(rows, 'unknown-filter')), [6, 2, 3, 1, 4, 5]);
  assert.equal(matchFilter(rows[1], 'pending'), false);
  assert.equal(matchFilter(rows[1], 'active'), true);
  assert.equal(matchFilter(row(9, ''), 'pending'), false);
  assert.deepEqual(filterCounts(rows), { all: 6, pending: 2, active: 2, done: 1, rejected: 1 });
  // 미완료 배지 = 접수됨 2 + 확인 중 1 + 진행 중 1 = 4
  assert.equal(openCount(rows), 4);
  assert.equal(openCount([]), 0);
  assert.equal(openCount(null), 0);
  // 원본 배열은 바뀌지 않는다 · 같은 시각이면 id 내림차순
  assert.equal(rows[0].id, 1);
  assert.deepEqual(ids(sortRequests(rows)), [6, 2, 3, 1, 4, 5]);
}

// 3) HTML 이스케이프 — 제목·본문·작성자에 태그가 들어와도 글자로만 보인다
{
  const evil = `<img src=x onerror="alert('x')"> & <script>alert("x")</script>`;
  assert.equal(escapeHtml(evil),
    '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(0), '0');
  assert.equal(escapeHtml("a'b\"c<d>e&f"), "a&#39;b&quot;c&lt;d&gt;e&amp;f");
  // 한글·줄바꿈은 그대로(줄바꿈은 CSS white-space: pre-wrap 로 보존)
  assert.equal(escapeHtml('첫 줄\n둘째 줄'), '첫 줄\n둘째 줄');
}

// 4) 작성 폼 검증 — 제목 1~120자 · 내용 1~4000자 · 구분/급한 정도/화면 위치
{
  const ok = validateChangeRequest({
    title: '  상품 포장에서 주소가 잘려 보여요  ', body: '  스크린샷처럼 뒷부분이 잘립니다.  ',
    category: '화면/UI', priority: '급함', tab_name: '상품 포장', author_name: '  실장님  '
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.title, '상품 포장에서 주소가 잘려 보여요');
  assert.equal(ok.value.body, '스크린샷처럼 뒷부분이 잘립니다.');
  assert.equal(ok.value.priority, '급함');
  assert.equal(ok.value.tab_name, '상품 포장');
  assert.equal(ok.value.author_name, '실장님');

  const emptyTitle = validateChangeRequest({ title: '   ', body: '내용' });
  assert.equal(emptyTitle.ok, false);
  assert.equal(emptyTitle.field, 'title');
  assert.ok(emptyTitle.message.includes('제목'));

  assert.equal(validateChangeRequest({ title: '가'.repeat(120), body: '내용' }).ok, true);
  const longTitle = validateChangeRequest({ title: '가'.repeat(121), body: '내용' });
  assert.equal(longTitle.ok, false);
  assert.equal(longTitle.field, 'title');

  const emptyBody = validateChangeRequest({ title: '제목', body: '  \n ' });
  assert.equal(emptyBody.ok, false);
  assert.equal(emptyBody.field, 'body');

  assert.equal(validateChangeRequest({ title: '제목', body: '나'.repeat(4000) }).ok, true);
  const longBody = validateChangeRequest({ title: '제목', body: '나'.repeat(4001) });
  assert.equal(longBody.ok, false);
  assert.equal(longBody.field, 'body');

  // 빈 구분/급한 정도는 기본값(화면/UI · 보통)으로 채워진다
  const defaults = validateChangeRequest({ title: '제목', body: '내용', category: '  ', priority: '' });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.value.category, CR_DEFAULT_CATEGORY);
  assert.equal(defaults.value.priority, CR_DEFAULT_PRIORITY);

  assert.equal(validateChangeRequest({ title: '제목', body: '내용', category: '없는구분' }).ok, false);
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', category: '없는구분' }).field, 'category');
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', priority: '매우급함' }).ok, false);
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', priority: '매우급함' }).field, 'priority');
  // 낯선 화면 위치는 차단하지 않고 비운다
  const oddTab = validateChangeRequest({ title: '제목', body: '내용', tab_name: '어딘가' });
  assert.equal(oddTab.ok, true);
  assert.equal(oddTab.value.tab_name, '');
  // 이름 40자 초과 차단
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', author_name: '가'.repeat(41) }).field, 'author_name');
  // 사진 3장 OK · 4장 차단
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', image_paths: ['a', 'b', 'c'] }).ok, true);
  assert.equal(validateChangeRequest({ title: '제목', body: '내용', image_paths: ['a', 'b', 'c', 'd'] }).field, 'images');
  // 빈 경로 문자열은 걸러진다
  assert.deepEqual(validateChangeRequest({ title: '제목', body: '내용', image_paths: [' ', 'requests/u/1.png', ''] }).value.image_paths, ['requests/u/1.png']);
}

// 5) RPC 인자 모양
{
  const args = buildSubmitArgs({ title: ' 제목 ', body: ' 본문 ', category: '인쇄/라벨', priority: '급함', tab_name: '입고·라벨', author_name: '실장님', image_paths: ['requests/u/1.png'] });
  assert.deepEqual(Object.keys(args).sort(), ['p_author_name', 'p_body', 'p_category', 'p_image_paths', 'p_priority', 'p_tab_name', 'p_title']);
  assert.equal(args.p_title, '제목');
  assert.equal(args.p_body, '본문');
  assert.equal(args.p_category, '인쇄/라벨');
  assert.equal(args.p_priority, '급함');
  assert.equal(args.p_tab_name, '입고·라벨');
  assert.equal(args.p_author_name, '실장님');
  assert.deepEqual(args.p_image_paths, ['requests/u/1.png']);
  const d = buildSubmitArgs({});
  assert.equal(d.p_category, CR_DEFAULT_CATEGORY);
  assert.equal(d.p_priority, CR_DEFAULT_PRIORITY);
  assert.deepEqual(d.p_image_paths, []);
}

// 6) 사진 경로 — requests/{uid}/{timestamp}-{rand}-{safeName}
{
  assert.equal(sanitizeImageName('내 화면 캡처.jpg'), 'image.jpg');
  assert.equal(sanitizeImageName('../../etc/passwd.png'), 'passwd.png');
  assert.equal(sanitizeImageName('Screenshot 2026-12-24 at 1.02.33 PM.PNG'), 'Screenshot_2026-12-24_at_1_02_33_PM.png');
  assert.equal(sanitizeImageName('photo.webp'), 'photo.webp');
  assert.equal(sanitizeImageName('photo.bmp'), 'photo.png'); // 허용 밖 확장자는 png 로
  assert.equal(sanitizeImageName(''), 'image.png');
  assert.equal(sanitizeImageName('a'.repeat(90) + '.gif'), 'a'.repeat(40) + '.gif');

  const uid = '5d5f4c3f-d89b-47e6-895e-7286dd0dd59f';
  const p = buildImagePath(uid, '내 캡처.png', 1798099200000, 'ab12$$CD34ef');
  assert.equal(p, 'requests/' + uid + '/1798099200000-ab12CD34ef-image.png');
  assert.ok(p.startsWith('requests/' + uid + '/'));
  assert.ok(!p.includes('..'));
  assert.equal(buildImagePath(uid, 'x.png', 0, ''), 'requests/' + uid + '/0-r0-x.png');
}

// 7) 첨부 검증 — 최대 3장 · 형식 · 10MB
{
  const img = (name, type, size) => ({ name, type, size });
  const a = acceptImageFiles([img('1.png', 'image/png', 100), img('2.jpg', 'image/jpeg', 100)], 0, CR_MAX_IMAGES);
  assert.equal(a.accepted.length, 2);
  assert.equal(a.rejected.length, 0);

  // 두 장이 이미 있으면 한 장만 받고 나머지는 limit
  const b = acceptImageFiles([img('3.webp', 'image/webp', 10), img('4.gif', 'image/gif', 10)], 2, 3);
  assert.deepEqual(b.accepted.map((f) => f.name), ['3.webp']);
  assert.equal(b.rejected.length, 1);
  assert.equal(b.rejected[0].reason, 'limit');
  assert.ok(b.rejected[0].message.includes('3장'));

  // 형식 거부
  const c = acceptImageFiles([img('doc.pdf', 'application/pdf', 10), img('x.bmp', 'image/bmp', 10), img('no-type', '', 10)], 0, 3);
  assert.equal(c.accepted.length, 0);
  assert.deepEqual(c.rejected.map((r) => r.reason), ['type', 'type', 'type']);

  // 크기: 10MB 정확히는 허용, 1바이트 초과는 거부
  assert.equal(CR_MAX_IMAGE_BYTES, 10485760);
  const okSize = acceptImageFiles([img('big.png', 'image/png', 10485760)], 0, 3);
  assert.equal(okSize.accepted.length, 1);
  const tooBig = acceptImageFiles([img('big.png', 'image/png', 10485761)], 0, 3);
  assert.equal(tooBig.accepted.length, 0);
  assert.equal(tooBig.rejected[0].reason, 'size');
  assert.ok(tooBig.rejected[0].message.includes('10MB'));
  // null/빈 목록 안전
  assert.deepEqual(acceptImageFiles(null, 0, 3), { accepted: [], rejected: [] });
}

// 8) Ctrl+V 클립보드에서 사진 파일만 추출
{
  const clip = (name, type) => ({ name, type, size: 512 });
  // 실제 브라우저 ClipboardData.items 모양(유사 배열)
  const items = [
    { kind: 'file', type: 'image/png', getAsFile: () => clip('clipboard.png', 'image/png') },
    { kind: 'string', type: 'text/plain', getAsFile: () => null },
    { kind: 'file', type: 'application/pdf', getAsFile: () => clip('a.pdf', 'application/pdf') },
    { kind: 'file', type: 'image/jpeg', getAsFile: () => clip('shot.jpg', 'image/jpeg') },
    { kind: 'file', type: 'image/gif', getAsFile: () => null } // 파일 없음 → 건너뜀
  ];
  const fakeData = { items, files: [], getData: () => '' };
  const got = clipboardImageFiles(fakeData);
  assert.deepEqual(got.map((f) => f.name), ['clipboard.png', 'shot.jpg']);

  // items 가 없고 files 만 있는 경우
  const got2 = clipboardImageFiles({ files: [clip('a.png', 'image/png'), clip('b.txt', 'text/plain')] });
  assert.deepEqual(got2.map((f) => f.name), ['a.png']);

  // 텍스트만 있는 클립보드 → []
  assert.deepEqual(clipboardImageFiles({ items: [{ kind: 'string', type: 'text/plain' }], files: [] }), []);
  assert.deepEqual(clipboardImageFiles(null), []);
  assert.deepEqual(clipboardImageFiles({}), []);
  // 허용 밖 이미지 형식(svg)은 받지 않는다
  const svg = clipboardImageFiles({ items: [{ kind: 'file', type: 'image/svg+xml', getAsFile: () => clip('x.svg', 'image/svg+xml') }], files: [] });
  assert.deepEqual(svg, []);
}

// 9) KST 등록시각 표시 · 처리 메모/반영 버전
{
  assert.equal(formatKstDateTime('2026-12-24T04:05:00+00:00'), '12-24 13:05');
  assert.equal(formatKstDateTime('2026-12-24T15:30:00+00:00'), '12-25 00:30');
  assert.equal(formatKstDateTime(''), '');
  assert.equal(formatKstDateTime(null), '');
  assert.equal(formatKstDateTime('not-a-date'), 'not-a-date');

  assert.deepEqual(resolvedMeta({ assistant_note: '  반영했어요 ', resolved_version: ' v2.10.0 ' }),
    { note: '반영했어요', version: 'v2.10.0', hasNote: true, hasVersion: true, show: true });
  assert.equal(resolvedMeta({ assistant_note: '메모만' }).show, true);
  assert.equal(resolvedMeta({ resolved_version: 'v2.10.0' }).hasNote, false);
  assert.equal(resolvedMeta({ assistant_note: '   ', resolved_version: '' }).show, false);
  assert.equal(resolvedMeta(null).show, false);
}

// 10) 첨부 경로 모으기 — 중복 제거
{
  const rows = [
    row(1, 'PENDING', '2026-12-24T01:00:00+00:00', { image_paths: ['requests/u/1.png', 'requests/u/2.png'] }),
    row(2, 'DONE', '2026-12-24T02:00:00+00:00', { image_paths: ['requests/u/2.png', 'requests/u/3.png'] }),
    row(3, 'PENDING', '2026-12-24T03:00:00+00:00', { image_paths: null })
  ];
  assert.deepEqual(collectImagePaths(rows), ['requests/u/1.png', 'requests/u/2.png', 'requests/u/3.png']);
  assert.deepEqual(collectImagePaths(null), []);
}

console.log('changerequests-test OK');
