import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  orderSeqNo, isAddonOrder, orderAddonIdx, formatSeqBadge, printSeqTag,
  formatPrintSeq, formatGroupSeqBadge, seqSearchMatch
} from '../assets/lib/orderseq.js';

/* v2.10.5 (DB 014) — 출고 회차 주문서 번호 순수 헬퍼 */

// ① 번호 읽기 — 번호 없는 옛 주문은 null
assert.equal(orderSeqNo(null), null);
assert.equal(orderSeqNo({}), null);
assert.equal(orderSeqNo({ seq_no: null }), null);
assert.equal(orderSeqNo({ seq_no: 0 }), null);
assert.equal(orderSeqNo({ seq_no: 'abc' }), null);
assert.equal(orderSeqNo({ seq_no: 1 }), 1);
assert.equal(orderSeqNo({ seq_no: '12' }), 12);
assert.equal(orderSeqNo({ seq_no: 125 }), 125);
assert.equal(isAddonOrder({ seq_is_addon: true }), true);
assert.equal(isAddonOrder({ seq_is_addon: false }), false);
assert.equal(isAddonOrder({}), false);
assert.equal(orderAddonIdx({ seq_addon_idx: 3 }), 3);
assert.equal(orderAddonIdx({}), 1);
assert.equal(orderAddonIdx({ seq_addon_idx: 0 }), 1);

// ② 화면 배지: '#1' / '#1 추가' (번호 없으면 '')
assert.equal(formatSeqBadge({ seq_no: 1, seq_is_addon: false }), '#1');
assert.equal(formatSeqBadge({ seq_no: 1, seq_is_addon: true, seq_addon_idx: 2 }), '#1 추가');
assert.equal(formatSeqBadge({ seq_no: 12, seq_is_addon: false }), '#12');
assert.equal(formatSeqBadge({ seq_no: 125, seq_is_addon: true, seq_addon_idx: 3 }), '#125 추가');
assert.equal(formatSeqBadge({}), '');
assert.equal(formatSeqBadge(null), '');

// ③ 인쇄 주문서 태그: idx 2 = '추가주문' · idx 3 이상 = '추가주문 N차' · 원 주문은 태그 없음
assert.equal(printSeqTag({ seq_no: 1, seq_is_addon: false }), '');
assert.equal(printSeqTag({ seq_no: 1, seq_is_addon: true, seq_addon_idx: 2 }), '추가주문');
assert.equal(printSeqTag({ seq_no: 1, seq_is_addon: true, seq_addon_idx: 3 }), '추가주문 3차');
assert.equal(printSeqTag({ seq_no: 125, seq_is_addon: true, seq_addon_idx: 4 }), '추가주문 4차');
assert.equal(printSeqTag({ seq_no: 1, seq_is_addon: true }), '추가주문');

// ④ 인쇄 주문서 번호 객체 — 번호 없으면 null(영역을 안 그림)
assert.equal(formatPrintSeq({}), null);
assert.deepEqual(formatPrintSeq({ seq_no: 1, seq_is_addon: false }),
  { no: '1', isAddon: false, addonIdx: 1, tag: '' });
assert.deepEqual(formatPrintSeq({ seq_no: 1, seq_is_addon: true, seq_addon_idx: 2 }),
  { no: '1', isAddon: true, addonIdx: 2, tag: '추가주문' });
assert.deepEqual(formatPrintSeq({ seq_no: 125, seq_is_addon: true, seq_addon_idx: 3 }),
  { no: '125', isAddon: true, addonIdx: 3, tag: '추가주문 3차' });

// ⑤ 묶음 카드 헤더 배지
assert.equal(formatGroupSeqBadge([]), null);
assert.equal(formatGroupSeqBadge([{}, {}]), null);
assert.deepEqual(formatGroupSeqBadge([{ seq_no: 1, seq_is_addon: false }]),
  { text: '#1', hasAddon: false, seqNos: [1] });
assert.deepEqual(formatGroupSeqBadge([{ seq_no: 1, seq_is_addon: false }, { seq_no: 1, seq_is_addon: true }]),
  { text: '#1 (추가 포함)', hasAddon: true, seqNos: [1] });
assert.deepEqual(formatGroupSeqBadge([{ seq_no: 12 }, { seq_no: 5 }, { seq_no: 5, seq_is_addon: true }]),
  { text: '#5 · #12 (추가 포함)', hasAddon: true, seqNos: [5, 12] });
assert.deepEqual(formatGroupSeqBadge([{ seq_no: 3 }, null, {}]),
  { text: '#3', hasAddon: false, seqNos: [3] });

// ⑥ 검색: '1' · '#1' · '1 추가' · '#1추가' · '추가'
const o1 = { seq_no: 1, seq_is_addon: false };
const o1a = { seq_no: 1, seq_is_addon: true, seq_addon_idx: 2 };
const o12 = { seq_no: 12, seq_is_addon: false };
const o125a = { seq_no: 125, seq_is_addon: true, seq_addon_idx: 3 };
const none = {};
assert.equal(seqSearchMatch(o1, '1'), true);
assert.equal(seqSearchMatch(o1, '#1'), true);
assert.equal(seqSearchMatch(o1, '  #1 '), true);
assert.equal(seqSearchMatch(o1, '12'), false);
assert.equal(seqSearchMatch(o12, '12'), true);
assert.equal(seqSearchMatch(o12, '#12'), true);
assert.equal(seqSearchMatch(o1, '1 추가'), false, '원 주문은 추가 검색에 안 걸린다');
assert.equal(seqSearchMatch(o1a, '1 추가'), true);
assert.equal(seqSearchMatch(o1a, '#1추가'), true);
assert.equal(seqSearchMatch(o1a, '1'), true, '추가주문도 번호로 검색된다');
assert.equal(seqSearchMatch(o1a, '2 추가'), false);
assert.equal(seqSearchMatch(o125a, '125 추가'), true);
assert.equal(seqSearchMatch(o125a, '#125'), true);
assert.equal(seqSearchMatch(o1a, '추가'), true);
assert.equal(seqSearchMatch(o1, '추가'), false);
assert.equal(seqSearchMatch(none, '1'), false);
assert.equal(seqSearchMatch(o1, ''), false);
assert.equal(seqSearchMatch(o1, '이천'), false, '문자는 번호 검색이 아니다');

// ⑦ 정적 검사(배선): v2.10.5 버전·캐시버스팅 · 인쇄 주문서 · 화면 배지 · 회차 마감 버튼
const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../assets/styles.css', import.meta.url), 'utf8');
const cfg = readFileSync(new URL('../assets/config.js', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../assets/lib/guide.js', import.meta.url), 'utf8');
assert.ok(cfg.includes("version: '2.10.7'"), 'config version 2.10.7');
assert.ok(html.includes('assets/app.js?v=20261224j') && html.includes('assets/styles.css?v=20261224j'), 'cache busting 20261224j');
assert.ok(app.includes("from './lib/orderseq.js'"), 'app.js imports orderseq');
assert.ok(app.includes('function seqBadgeHtml(order)') && app.includes('function groupSeqBadgeHtml(orders)'), 'app.js seq badge helpers');
assert.ok(app.includes('seqBadgeHtml(o) +') || app.includes('seqBadgeHtml(ord) +'), '카드·행에 번호 배지');
assert.ok(app.includes('seqSearchMatch(o, q)'), '신규·피킹 검색 번호 지원');
assert.ok(app.includes('fc_close_order_cycle') && app.includes('회차 마감 완료! 다음 주문부터 1번으로 시작합니다'), '회차 마감 RPC + 토스트');
assert.ok(app.includes('async function fetchActiveCycle()') && app.includes("sb.from('fc_order_cycles')"), '활성 회차 조회');
assert.ok(html.includes('id="readyCycleChip"') && html.includes('id="btnReadyCycleClose"'), '발송 대기 회차 칩·버튼');
assert.ok(html.includes('id="doneCycleChip"') && html.includes('id="btnDoneCycleClose"'), '완료 내역 회차 칩·버튼');
assert.ok((html.match(/data-cycle-close="1"/g) || []).length === 2, '회차 마감 버튼 2개(발송 대기·완료)');
assert.ok(html.includes('회차 마감 (다음 1번부터)'), '버튼 문구');
assert.ok(css.includes('.seq-badge.is-addon') && css.includes('.cycle-bar') && css.includes('.cycle-chip'), 'styles v2.10.5 screen badges + cycle bar');
assert.ok(guide.includes('출고 회차 번호') && guide.includes('회차 마감 (다음 1번부터)'), 'guide 안내 한 줄');

console.log('orderseq-test PASSED (v2.10.5: 회차 번호 #1/#1 추가 · 추가주문 태그 · 묶음 배지 · 번호 검색)');
