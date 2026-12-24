# v2.9.9 — 상품 포장 탭 정렬 개편: 먼저 찍은 순(FIFO) + 합쳐진 묶음만 맨 위 (2026-12-24)

## 배경
사용자 요청: "신규 피킹에서 찍고 포장쪽으로 넘어가면 넘어간 순서대로 나오게 해주고 추가 되어 넘어가면 합쳐진게 맨 위로 가게끔 바꿔줘"
확정 선택: **먼저 찍은 순(위에서 아래로) + 추가 합쳐진 묶음만 맨 위**, 합쳐진 묶음이 여러 개면 **가장 최근에 합쳐진 묶음이 맨 위**.
정적 프론트엔드만 변경 — DB 스키마·마이그레이션·RLS·RPC·fixcon-sync·analo-wms 무변경.

## 정렬 규칙 (`assets/lib/packsort.js`, 순수 함수)
- **Tier 0 — 합쳐진 묶음만**: `kind === 'group' && orders.length >= 2`
  - 가장 최근에 합쳐진 시각 **내림차순(DESC)**
  - 합쳐진 시각 = `max(links.map(l => l.linked_at), orders.map(o => o.picked_at || o.stage_updated_at || o.ordered_at))`
  - `fc_shipments.updated_at` 은 송장 입력 등에서도 바뀌므로 **넣지 않는다**(합쳐질 때만 위로)
  - 동률: `shipment_id` DESC
- **Tier 1 — 일반**: 단건(`kind === 'single'`) + 1장짜리 송장 패키지(`kind === 'group' && orders.length === 1`)
  - 먼저 찍은 시각 `picked_at || stage_updated_at || ordered_at` **오름차순(ASC, FIFO)**
  - 동률: `order_id` ASC
- 기존 `PACK_FILTERS`(전체 / 단건 / 짝짓기 묶음 / 검수·포장 완료)와 검색 필터는 그대로 적용된 뒤 정렬만 교체.

## 변경 파일
- `assets/lib/packsort.js` (신규): `pickSortTimeMs`, `groupMergeTimeMs`, `packCardTier`, `comparePackCards`, `sortPackCards`.
- `assets/app.js`:
  - `import { sortPackCards } from './lib/packsort.js'`
  - `loadPack()` 쿼리: `.order('ordered_at', { ascending: false }).limit(200)` →
    `.order('picked_at', { ascending: true, nullsFirst: false }).order('stage_updated_at', { ascending: true, nullsFirst: false }).order('order_id', { ascending: true }).limit(500)`
  - `renderPack()`: `cards.sort((a, b) => b.ts - a.ts)` → `cards = sortPackCards(cards)` (카드의 `ts` 계산 제거)
  - 그 외 UI·버튼·배지·다른 탭·짝짓기·검수·무송장·카페24 전송 로직 무변경.
- `assets/config.js` `version: '2.9.9'`, `index.html` `styles.css?v=20261224a` / `app.js?v=20261224a`.
- `test/packsort-test.mjs` (신규) · `test/run-all.mjs` 등록 · 기존 `siren-test`/`dispatch-async-test` 버전 문자열 갱신.
- `docs/V2_PACK_SORT_V299.md` (이 문서).

## 검증
- `node test/packsort-test.mjs` · `npm test` 전체 PASS.
- Playwright 완전 오프라인 모킹(`tools/ui_verify_v299_packsort.py`, 운영 DB 접근 0건):
  합성 PICKED 8장(단건 3 · 1장짜리 송장 1 · 합쳐진 묶음 2) → `[상품 포장]` DOM 순서
  `ship:201(merge 10:00) → ship:202(merge 08:30, updated_at 23:59) → 단건 301(09:00) → 단건 302(09:10) → ship:77(09:20) → 단건 303(09:30)`.
  필터 4개·다른 탭 3개·모바일 390px 넘침 없음·콘솔/페이지 에러 0건.
  스크린샷 `evidence/v299-pack-sort-order.png`.

## 참고
- `[발송 대기]` → `[상품 포장으로 되돌리기]`(`fc_reopen_packed_shipment` → `fc_reset_shipment_verification`)는
  `stage='PICKED'`, `verified_at=null`, `stage_updated_at=now()` 만 바꾸고 **`picked_at` 은 건드리지 않는다** →
  되돌린 주문은 원래 피킹 시각 자리 그대로 Tier 1 에 남는다(수정 없음, 코드 확인만).
- `fc_pair_orders` / `fc_merge_into_shipment` / `fc_auto_pair_order` 는 주문을 합칠 때 `fc_shipment_orders` 에 새 행을 INSERT 하므로
  `linked_at = now()` 가 찍혀 그 묶음이 Tier 0 맨 위로 올라온다.

## v2.10.1 메모 (현장 수정 요청 #16)
- 2026-12-24 현장 요청 #16(`"피킹 후 상품포장 순서 변경 요청 밑에서부터 위로"`)으로 **Tier 1 일반 주문만 방향을 뒤집음**: `picked_at → stage_updated_at → ordered_at` **내림차순(DESC, LIFO)**, 동률 `order_id` DESC. 이제 방금 찍은 주문이 맨 위로 쌓이고 먼저 찍은 주문이 아래로 내려간다. Tier 0(합쳐진 묶음 최근 순 DESC)은 그대로. `loadPack()` 쿼리도 `.order('picked_at', { ascending: false, nullsFirst: false }).order('stage_updated_at', { ascending: false, nullsFirst: false }).order('order_id', { ascending: false }).limit(500)` 로 맞춤. 상세: `docs/V2_10_1_20261224.md`.
