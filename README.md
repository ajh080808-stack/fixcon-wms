# fixcon-wms

픽스콘 도매 전용 바코드 입출고·합포장 검수 웹앱 저장소입니다.

- 아날로 운영 시스템(`analo-wms`, `analo-sync`)과 저장소·데이터베이스·서버를 완전히 분리합니다.
- 카페24 픽스콘 본점(`jyl0403`) 단독 연동입니다.
- 재고 기준은 개별 고유번호(시리얼) 원장이고, 금액·가격을 바꾸는 기능은 두지 않습니다.

## 상태 (2026-12-21)

**1단계 완료** — 도메인·연동 서버 기본·카페24 새 앱/OAuth·DB 스키마·초기 재고 적재까지. 웹앱 화면·워커는 2단계부터.

- GitHub: `ajh080808-stack/fixcon-wms` (main 브랜치). GitHub Pages 주소 예정: `https://ajh080808-stack.github.io/fixcon-wms/` (Pages 활성화 대기)
- Supabase: 프로젝트 `fixcon-wms` · 서울 리전 `ap-northeast-2` · ref `wakmikicathunrjqhgsa` · `https://wakmikicathunrjqhgsa.supabase.co`
- 동기화 서버: AWS Lightsail 서울 `fixcon-sync` (Ubuntu 24.04 LTS, 1 GB) · 고정 IP `15.165.217.182` · `https://fixcon.analo.kr` (Caddy → 127.0.0.1:8081)
- 카페24 새 앱: `픽스콘 재고 연동 관리` (Client ID `DaFUChJKCJplQJEmoIukiC`), redirect `https://fixcon.analo.kr/cafe24/oauth/callback`, OAuth 토큰은 DB `oauth_tokens`(`FIXCON_CAFE24`)에 저장
- 서버 코드: `server/` (`app/`, `deploy/`, `migrations/001_fixcon_schema.sql`)

### 1단계 산출물
- `server/app/` — FastAPI 기본 서버(`/health`, `/cafe24/oauth/start|callback`, `/cafe24/webhooks`), 카페24 Admin API 클라이언트(읽기), probe CLI, 초기 적재 CLI
- `server/migrations/001_fixcon_schema.sql` — `fc_*` 스키마·RLS·권한 RPC·`fc_apply_initial_load`
- `cafe24_snapshot_20261221.summary.md`, `initial_load_dry_run.json`, `initial_load_apply.json` — 2026-12-21 probe·초기 적재 결과
