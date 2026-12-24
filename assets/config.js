/* 배포 연결 설정 — 픽스콘 전용(아날로 프로젝트 값과 섞지 않는다).
   publishable 키는 브라우저에 공개되는 공개 키이고 실제 접근은 Supabase RLS 가 통제한다. */
window.FIXCON_CONFIG = {
  url: 'https://wakmikicathunrjqhgsa.supabase.co',
  key: 'sb_publishable_lu6WjeDZw0Mgdz_X9lXQ3w_SGxOGyC8',
  /* 픽스콘 연동 서버(fixcon-sync): 발송처리·주문 새로고침·반품 동기화 API */
  syncUrl: 'https://fixcon.analo.kr',
  version: '2.10.1',
  company: '픽스콘'
};
