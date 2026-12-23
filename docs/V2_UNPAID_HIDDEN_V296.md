# 픽스콘 출고센터 v2.9.6 (2026-12-23) — 입금 전 주문 모든 노출·알림 차단 · 오류 싸이렌

- 웹앱 `2.9.6` (캐시 버스팅 `styles.css?v=20261223j`, `app.js?v=20261223j`), DB 마이그레이션 `server/migrations/010_fixcon_hide_unpaid_all.sql` (멱등 · 라이브 적용 완료).
- `fixcon-sync` 서버 코드는 변경 없음(`0.7.0` 그대로 — 폴러가 호출하는 `fc_apply_order_state` 새 동작은 서버 수정 없이 반영됨).
- 아날로(`analo-*`) 무변경.

## 사용자 직접 요청 (2026-12-23 17:15, 18:06, 18:13)

> `"입금전 취소도 알림이 뜬다는데?"`
> `"아 그리고 픽스콘 입금전 모든 행동은 안나오게 해주고"`
> `"아 그리고 픽스콘 지금 찍다가 오류나 잘못찍으면 싸이렌 같이 큰 소리가 나는 무언가를 세팅해줘 소리가 너무 짧고 가벼워서 잘 안들려"`

## 1. 입금 전(`upper(coalesce(paid,'')) <> 'T'`) 주문 차단 — DB 마이그레이션 010

DB 의 카페24 주문 수집·저장은 그대로 유지한다(나중에 `paid='T'` 가 되면 정상적으로 `NEW` 로 올라온다). 입금 전 주문은 WMS 의 어떤 노출·알림·행동에도 나오지 않는다.

### 1-1. `fc_apply_order_state`

- **입금 전 취소 자동 확인** — 취소 분기(`C%`, `R40`, `E40`, `p_canceled`)에서 입금 전 주문이고 **피킹·시리얼·묶음·송장·인쇄·발송 흔적이 없으면**
  `cancel_ack_at = coalesce(cancel_ack_at, now())`, `cancel_ack_by = coalesce(cancel_ack_by, 'system:unpaid_cancel')`
  으로 자동 확인 처리 → 취소 알림 배너·탭 배지·경고음이 뜨지 않는다. 반환 `cancel_unacked` 도 `false`.
- **흔적 있는 입금 전 취소는 보호** — `printed_at`/`print_count>0`, `fc_order_items.picked_qty·manual_picked_qty·boxed_qty·shipped_qty·reserved_qty>0`, `fc_pick_serials`, `fc_shipment_orders`, `fc_serials.reserved_order_item_id/sold_order_id`, `fc_dispatched_trackings`, `cancel_shipment_id` 중 하나라도 있으면 자동 확인하지 않고 `cancel_ack_at` 을 비워 둔다(보고 대상).
- **입금 전 주문은 다른 상태 반영 없음** — 취소 정리 뒤 곧바로 `action='UNPAID'` 로 반환해 발송(N30/N40/N50)·마감·예약(`fc_reserve_order`)을 하지 않는다.
- `paid='T'` 가 되면 기존처럼 `fc_reserve_order` → `NEW` 로 정상 노출, 그 뒤 취소는 정상 취소 알림(`cancel_ack_at` null · `cancel_unacked` true).

### 1-2. 백필

이미 떠 있던 입금 전 미확인 취소 주문(`paid<>'T'` · `cancel_kind is not null` · `cancel_ack_at is null`) 중 **흔적 없는 것만** `system:unpaid_cancel` 로 정리. 흔적 있는 주문은 `protected` 로 통지만. 라이브 적용 시 `cleaned=[] protected=[]` (정리 대상 0건, 적용 직후 입금 전 미확인 취소 0건).

### 1-3. `fc_*` 함수 전수 입금 전 가드

| 함수 | 가드 |
| --- | --- |
| `fc_auto_pair_order` | 기존 자동 묶음 편입 서브쿼리에 `paid='T'` 추가(자동 짝짓기 0건) |
| `fc_ensure_order_shipment` · `fc_order_ready_no_tracking` · `fc_order_manual_ship` · `fc_shipment_manual_ship` · `fc_shipment_outbound` · `fc_verify_order_in_shipment` · `fc_mark_order_printed` · `fc_pick_unscan` · `fc_jit_issue` | 입금 전이면 `error='unpaid'` 거부 |
| `fc_unmark_order_printed` · `fc_unpair_shipment` | `paid='T'` 인 주문만 변경 |
| `fc_recompute_shipment` · `fc_reset_shipment_verification` · `fc_lookup_tracking` · `fc_scan_serial_to_box` | 집계·조회·변경에서 `paid='T'` 만 포함(입금 전만 있는 묶음은 0건 → `VOIDED`) |
| `fc_serial_lookup` | 입금 전 주문이면 주문 상세(`order`)를 내려주지 않는다 |
| `fc_finalize_shipped_order` | 입금 전 주문이면 `unpaid` 반환(발송 확정 거부) |
| `fc_trg_auto_pair_after_picked` | `new.paid='T'` 인 주문만 자동 짝짓기 |
| 기존 유지 | `fc_pick_open_order` · `fc_pick_scan` · `fc_manual_pick_item` · `fc_manual_pick_order` · `fc_pair_orders` · `fc_merge_into_shipment` · `fc_shipment_ready_no_tracking` · `fc_create_or_attach_box` · `fc_reserve_order` |

### 1-4. RLS — authenticated SELECT(`fc_orders`)

```
alter policy fc_read on public.fc_orders to authenticated
  using (public.wms_is_active_user() and upper(coalesce(paid, '')) = 'T');
```

앱으로 내려가는 어떤 조회(직접 select·실시간 구독)에도 입금 전 주문이 내려오지 않는다. 서버(postgres, bypassrls)의 카페24 주문 수집·저장과 SECURITY DEFINER RPC 는 그대로 동작한다.

## 2. 프런트엔드 방어 가드 (`assets/app.js`, `assets/lib/cancel.js`)

- `isPaidOrder(order)` 추가 — `paid` 가 `'T'` 가 아니면 화면의 어떤 목록·알림에도 내보내지 않는다.
- `fetchCancelPending()` 에 `.eq('paid','T')` + 필터 — 취소 배너·탭 배지·취소 경고음 대상에서 입금 전 제외.
- `fetchActiveHeads`(신규 주문 알림음/딩동·배지) · `loadPick` · `loadPack` · `loadReady` · `loadDone` · `openAddOrdersModal` · `fetchOrderWithItems`(주문서 인쇄) 모두 입금 전 주문 필터/차단. `loadDone` 조회와 `pack` 이동 건수 카운트에 `paid='T'` 조건 추가. `pack` 이동 건수는 `canceled=false` 도 함께.
- `assets/lib/cancel.js`: `isPaidOrder` 공유, `isCancelPending`·`cancelBadgeCounts` 가 입금 전 주문을 제외.

## 3. 오류 싸이렌 (`playErr()`)

- 기존 `beep([300, 220], 0.13)` (약 0.26초 작은 소리) → **약 1.44초짜리 싸이렌**.
  - `sawtooth`(gain 0.55) + `square`(gain 0.45, +7 cents) 이중 오실레이터가 **880Hz ↔ 1450Hz 를 0.18초 간격 8구간(왕복 3.5회)** 왕복.
  - master gain **0.95** (`device.volume` 과 무관하게 항상 크게) · `DynamicsCompressorNode`(threshold −18dB · ratio 6)로 클리핑 방지 · `ctx.state === 'suspended'` 면 `ctx.resume()`.
  - 효과음(`device.sound`) 이 켜져 있을 때만 재생. 진동 `[200, 80, 200, 80, 300]`.
  - `sirenBusyUntil` 스로틀 — 직전 싸이렌이 울리는 동안 들어온 오류는 겹치지 않게 무시, 끝나면 `sq.onended` 로 노드 정리(`stopSiren`).
- `playErr()` 호출처(피킹·검수·반품·전역 스캔·취소 경고 등 63곳)는 그대로라 앱 전체 오류음이 싸이렌으로 바뀐다.
- `[설정]` 탭 "기기 · 알림 설정" 에 **`[오류 싸이렌 테스트]`** 버튼(`#btnTestSiren`) 추가 — 눌러서 바로 볼륨 확인. 효과음이 꺼져 있으면 안내 토스트.

## 4. 검증

- SQL 스모크 — `server/tests/test_v2_unpaid_hidden_smoke.sql` 신규 **PASS**, 기존 7종(`test_rpc_smoke`, `test_v2_edge_smoke`, `test_v2_four_tabs_dispatch_smoke`, `test_v2_label_bulk_smoke`, `test_v2_name_pair_bulk_dispatch_smoke`, `test_v2_ops_smoke`, `test_v2_preprinted_price_smoke`) 전부 **PASS** (전부 롤백 · 합성 데이터 잔여 0).
  - ① `paid='F'` 신규 → `UNPAID` · 예약 0 · 자동 짝짓기 0 · 모든 행동 거부 ② `paid='F'` 취소 → `cancel_ack_at` not null · `system:unpaid_cancel` · `cancel_unacked` false · 미확인 취소 0건 ③ 인쇄 흔적 있는 입금 전 취소 → 자동 확인 안 함(보호) ④ `paid='F'` → `paid='T'` → `ACTIVE`/`NEW` · 예약 1 → 그 뒤 취소는 정상 알림(`cancel_ack_at` null) → `fc_cancel_ack` 정상 ⑤ 입금 전 주문이 묶음에 있으면 검수 `unpaid` 거부 · 재계산 0건 `VOIDED` ⑥ RLS: authenticated 조회에서 입금 전 0건 · 입금완료 정상 노출.
- `python3 -m pytest -q` **77 passed**.
- `/workspace/.local/node/bin/node test/run-all.mjs` **ALL PASSED** — `siren-test.mjs` 신규(싸이렌 오실레이터·주파수·0.95 gain·컴프레서·resume·진동·스로틀·테스트 버튼·버전·캐시 버스팅 정적 검증), `cancel-test.mjs` 입금 전 제외 검증 추가.
- Playwright `scratch_v11/ui_verify_v296.py` (**ALL PASSED** · `evidence/v296_ui_verify_report.json` · 스크린샷 `evidence/v296-settings-siren-test.png`): 버전 2.9.6 · `?v=20261223j` · 4개 탭 전환 후 라이브 입금 전 주문 id 노출 0건 · 취소 배너 숨김 · 탭 배지 0 · 설정 탭 `[오류 싸이렌 테스트]` 버튼 · 클릭 시 `sawtooth`+`square` 오실레이터 2개 + 컴프레서 + 토스트 · 콘솔/페이지 에러 0.
- 라이브 DB: 마이그레이션 010 적용(2회 실행 멱등) 전후 `orders 155 · shipments 85 · shipment_orders 101 · pick_serials 3 · 재고 예약 합 184` 동일. 적용 직후 입금 전 미확인 취소 **0건**. 적용 뒤 폴러 로그 `action=UNPAID` 정상 · `/health` 200 (`0.7.0`) · `cancel_unacked 0`.
- `analo-*` 무변경.
