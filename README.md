# fixcon-wms

픽스콘 도매 전용 바코드 입출고·합포장 검수 웹앱 저장소입니다.

- 아날로 운영 시스템(`analo-wms`, `analo-sync`)과 저장소·데이터베이스·서버를 완전히 분리합니다.
- 카페24 픽스콘 본점(`jyl0403`) 단독 연동입니다.
- 재고 기준은 개별 고유번호(시리얼) 원장이고, 금액·가격을 바꾸는 기능은 두지 않습니다.

## 상태

0단계 인프라 기반 구축 중입니다. 웹앱 코드는 아직 들어 있지 않습니다.

- GitHub: `ajh080808-stack/fixcon-wms` (main 브랜치, GitHub Pages 예정)
- Supabase: 서울 리전(ap-northeast-2) 새 프로젝트 예정
- 동기화 서버: AWS Lightsail 서울 `fixcon-sync` 예정
