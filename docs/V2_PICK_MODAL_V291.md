# 픽스콘 출고센터 v2.9.1 (2026-12-23) — 피킹 모달 클릭 중복 발사 핫픽스

- 웹앱 `2.9.1` (캐시 버스팅 `styles.css?v=20261223d`, `app.js?v=20261223d`), DB·서버·`analo-*` 무변경(정적 프론트엔드만).
- 증상: 피킹 모달에서 1번째 `[+1 수동 확인]` 후 2번째 클릭부터 같은 RPC(`fc_manual_pick_item`)가 2번 동시에 나가 첫 번째가 주문을 `PICKED`로 마감하고 두 번째가 `이미 필요 수량을 다 채운 품목입니다` 빨간 에러를 띄웠다. `[수량 전부 확인]`·`[전체 수동 확인]`·`[되돌리기]`·`[스캔 취소]`도 1→2→3→4번씩 중복 실행됐다.

## 원인

`renderPickModal()` 이 `#pickModalBody` 의 `innerHTML` 만 교체하면서, 함수 하단에서 `body.addEventListener('click', ...)` 를 **호출될 때마다 새로 등록**했다.
`#pickModalBody` 는 모달 하나당 1개(고정 DOM)라 리스너가 렌더링 횟수만큼 누적됐다.

## 수정 (`assets/app.js`)

1. **클릭 위임 핸들러 `onPickModalBodyClick(e)` 를 `#pickModalBody` 에 1회만 등록** — `body.dataset.pickBound === '1'` 가드. `renderPickModal()` 이 몇 번 불려도 리스너는 1개.
   - `[닫기]([data-pick-close])`·`#pickPrintBtn`·`[+1 수동 확인]/[수량 전부 확인]/-1`(`[data-pick-manual]`)·`#pickManualAllBtn`·`[되돌리기]([data-pick-undo-item])`·스캔 취소(`[data-pick-unscan-serial]`)를 모두 위임으로 처리.
   - 오류 분기(`res.ok === false`)의 `[닫기]` 도 위임 핸들러가 처리하도록 개별 리스너 제거.
2. **연타·중복 호출 가드 `ctx.busy`** — `manualPickLine()`(`fc_manual_pick_item`) · `manualPickAll()`(`fc_manual_pick_order`) · `submitPickItemScan()`(`fc_pick_scan`) · `fc_pick_unscan`(스캔 취소/되돌리기) 진입 시 `ctx.busy` 확인·설정, `finally` 에서 해제. 피킹 완료(`all_done`)로 모달이 닫히는 동안은 `holdBusy` 로 busy 유지(닫힘 지연 400ms 사이 재클릭 차단).
3. **덤으로 발견해 고친 것** — `#pickItemScanBtn` 클릭 리스너가 `submitPickItemScan` 를 직접 받아 클릭 이벤트 객체가 스캔값(`"[object PointerEvent]"`)으로 들어가던 문제 → `() => submitPickItemScan()` 으로 수정.
4. `assets/config.js` `version: '2.9.1'`, `index.html` `?v=20261223d`.
5. `assets/lib/labels.js` — 라벨 인쇄기 `wire()` 가 열릴 때마다 `window.addEventListener('resize', ...)` 를 다시 등록하던 누적도 1회 등록(`resizeHandler` 가드)으로 정리(기능 변화 없음).

## 전체 `addEventListener` 점검 결과 (중복 바인딩)

- 문제 있던 곳: `renderPickModal()` → `body.addEventListener('click')` (이번 수정).
- 경미한 누적: `labels.js wire()` → `window resize` (이번 정리).
- 정상(문제 없음): `ensureLabelBatchHandlers()`·`loadAuditPending()`·`bindTourGuards()` 는 이미 1회 가드(`done`/`__auditHandlersBound`/`guardsBound`). `showModal`·`formModal`·각 `open*Modal` 은 매번 새 모달 DOM 이라 누적 없음. `renderVerifyPanel`·`renderSerialCard`·`loadReturnQueue`·`renderAccounts`·`renderPager`(onclick 프로퍼티 재할당) 는 `innerHTML` 로 새로 만든 요소에만 부착. `bindStaticEvents()`·`bindCategoryCascade()` 는 초기화 때 1회. `pickList`/`packList`/`readyList`/`doneList` 등 목록 컨테이너 위임은 모두 `bindStaticEvents()` 에서 1회.

## 검증

- `node test/run-all.mjs`: 12종 전부 PASS.
- `tools/ui_verify_v291_pick.py` (Playwright · 로컬 정적 서버 127.0.0.1:8129 + 실제 Supabase, 합성 주문 `20261223-900201` 품목 3줄):
  - ① 버전 2.9.1 · `app.js?v=20261223d`
  - ② 1번째 `[+1 수동 확인]` → `fc_manual_pick_item` 1회 · 에러 0 · 모달/`신규·피킹` 탭 유지
  - ③ 2번째 `[+1 수동 확인]` → 누적 2회(클릭당 1회) · 에러 0 · `신규·피킹` 탭 유지 (수정 전 코드에서는 누적 3회 + `이미 필요 수량을 다 채운 품목입니다` 2건으로 재현 확인)
  - ④ 같은 틱 3연타 → 정확히 1회 발사
  - ⑤ `[되돌리기]` → `fc_pick_unscan` 1회
  - ⑥ `[전체 수동 확인]` → `fc_manual_pick_order` 1회 · DB `stage=PICKED`·picked 2/1/3 · 모달 닫힘 · 탭 유지
  - ⑦ 피킹 완료 주문서 재열기(안내 배너) → 위임 `[닫기]` 동작
  - ⑧ 콘솔/페이지 에러 0 · ⑨ 합성 주문/품목 잔여 0 · 재고 합계 스냅샷 일치
  - 보고서 `work/fixcon-wms/evidence/v291_ui_verify_report.json`, 스크린샷 `evidence/v291-desktop-01-pick-modal-3lines.png`, `v291-desktop-02-after-second-click.png`, `v291-desktop-03-after-all-done.png`
- `tools/ui_verify_v291_pick.py --live` (GitHub Pages 비파괴): 버전 2.9.1 · `app.js?v=20261223d` 에 위임 핸들러·`pickBound` 포함 · 실제 신규 주문 1건 피킹 모달 열기(읽기 전용) → `[닫기]` 닫힘 · 쓰기 RPC 0건. 보고서 `evidence/v291-live_ui_verify_report.json`.
