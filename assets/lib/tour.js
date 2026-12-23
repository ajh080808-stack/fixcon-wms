/* 픽스콘 출고센터 v2 — 인터랙티브 스포트라이트 투어 정의와 말풍선 배치 계산

   - TOUR_STEPS: 실제 화면 요소를 하나씩 짚어 주는 단계 목록.
       view    : 그 단계에서 자동으로 전환할 탭 (null 이면 현재 화면 유지)
       targets : 화면에 보이는 첫 요소를 강조 대상으로 고른다 (모바일/데스크톱 대체 선택자 포함)
       before / after : 단계에 들어갈 때 / 나갈 때 실행할 훅 이름 (app.js 의 TOUR_HOOKS)
       dim     : 오버레이 농도 (기본 0.68, 도면처럼 넓게 보여 줄 때는 낮춤)
   - computeTourLayout(anchor, bubble, viewport, opts): 강조 영역 사각형을 기준으로
     말풍선을 화면 안에 놓는 순수 계산 (상/하 → 좌/우 → 하단 고정 카드 순). Node 테스트 대상. */

export const TOUR_STEPS = [
  {
    id: 'tabs',
    view: 'pick',
    targets: ['#tabs .tab[data-view="pack"]', '#tabbar .tabbtn[data-view="pack"]'],
    title: '탭을 눌러 할 일을 고릅니다',
    text: '화면 위 4탭은 신규·피킹 → 상품 포장 → 발송 대기 → 완료·발송내역 순서입니다. 지금은 [상품 포장]을 눌러 보세요. 강조된 곳을 직접 눌러도 다음 단계로 넘어갑니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'pick-scan',
    view: 'pick',
    targets: ['#pickScanInput', '#view-pick .scanbar'],
    title: '주문서 바코드를 찍으면 피킹이 열립니다',
    text: '신규 주문은 주문번호당 1장입니다. 상단 스캔창에 주문서 바코드(주문번호)를 찍거나 카드의 [피킹 열기]를 누르면 피킹 화면이 열립니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'pick-kpi',
    view: 'pick',
    targets: ['#pickKpi'],
    title: '신규 주문은 펄스와 소리로 알립니다',
    text: '미출력 신규 주문은 빨간 펄스 배지로 blink 하고, 새 주문이 들어오면 딩동 소리가 납니다. 오른쪽 위 [알림음] 버튼으로 켜고 끌 수 있습니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'pick-card',
    view: 'pick',
    targets: ['#pickList .order-card', '#pickList'],
    title: '주문서 카드 — 썸네일·품목·인쇄',
    text: '각 카드에는 대표 썸네일과 품목·수량이 보이고, [주문서 인쇄]로 A4 주문서를 뽑습니다. 1차 피킹을 마치면 [상품 포장] 탭으로 옮겨집니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'ready-bulk',
    view: 'pack',
    targets: ['#view-pack .bulkbar', '#packSelectAll'],
    title: '상품 포장 — 짝짓기와 송장 입력',
    text: '1차 피킹을 마친 주문서가 모입니다. 2장 이상 체크해 [선택 주문서 짝짓기]로 묶고, 단건·묶음에 [송장 입력/수정]을 합니다. 송장 없이 나가면 [무송장 포장 완료] → [발송 대기]로 보냅니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'ready-verify',
    view: 'pack',
    targets: ['#verifyScanInput', '#view-pack .scanbar'],
    title: '2차 검수 — 송장 → 주문서 바코드',
    text: '상단에 송장번호를 찍으면 연결된 주문서가 뜨고, 각 주문서 바코드만 차례로 찍으면 최종 검수 완료(PACKED)가 되어 [발송 대기] 탭으로 이동합니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'done-dispatch',
    view: 'ready',
    targets: ['#btnDispatchConfirm'],
    title: '발송 대기 — 카페24 송장번호 일괄 전송',
    text: '검수 완료된 송장 묶음을 [카페24 송장번호 일괄 전송] → 확인 모달의 [확인 후 실제 카페24 전송]을 눌러야만 실제로 전송합니다. 무송장 묶음은 출고 방식을 고르고 [출고 완료]를 누릅니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'inbound-search',
    view: 'inbound',
    before: 'labelsTabClose',
    targets: ['#inbSearchBar', '#inSearch'],
    title: '입고·라벨: 입고할 품목을 찾습니다',
    text: '대분류 → 중분류 → 소분류 → 세분류 순서로 좁히거나 검색어로 찾습니다. 표에서 품목을 누르면 오른쪽에 선택됩니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'inbound-issue',
    view: 'inbound',
    targets: ['#inbIssuePanel', '#btnInSubmit'],
    title: '수량을 넣고 고유번호를 발급합니다',
    text: '수량을 넣고 [고유번호 발급·입고]를 누르면 고유번호(FC…)가 하나씩 발급됩니다. 투어 중에는 실제로 기록되지 않습니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'labels-preview-btn',
    view: 'inbound',
    before: 'labelsTabOpen',
    targets: ['#btnLabelPreview'],
    title: '라벨 도면을 먼저 눈으로 봅니다',
    text: '입고나 배치를 만들기 전에도 [도면 미리보기·칸 선택]을 누르면 아이라벨 880(280칸)·CL923(230칸) 도면을 바로 볼 수 있습니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'labels-sheet',
    view: null,
    before: 'labelPreviewOpen',
    after: 'labelPreviewClose',
    targets: ['#labelView .label-page.pickable', '#lvPaper', '#lvStage'],
    title: '도면의 칸을 눌러 시작 칸을 고릅니다',
    text: '도면의 칸을 누르면 그 칸이 시작 칸이 됩니다. 미리보기라 실제로 기록되지 않고, 여기서 고른 규격·시작 칸은 인쇄할 때 그대로 쓰입니다.',
    pointer: '칸을 눌러 보세요',
    dim: 0.42,
    scrollBlock: 'start'
  },
  {
    id: 'returns-scan',
    view: 'returns',
    targets: ['#retScanInput', '#view-returns .work-scan'],
    title: '고유번호·반품: 스캔 한 번으로 이력',
    text: '고유번호를 스캔하면 입고·피킹·출고·반품 이력이 전부 보입니다. 카페24 반품은 [반품 동기화]로 반품 대기 큐에 모입니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'guide-again',
    view: null,
    targets: ['#btnGuide', '#userChip'],
    title: '언제든 다시 볼 수 있어요',
    text: '[사용 가이드] 안의 "화면 짚어주는 투어 다시 시작"으로 이 안내를 언제든 다시 돌릴 수 있습니다. 투어를 마칩니다.',
    pointer: '여기 눌러 보세요',
    last: true
  }
];

/* 강조 영역(anchor)과 말풍선 크기(bubble)를 보고 화면(viewport) 안에 들어오는 위치를 정한다.
   - 아래에 자리가 있으면 아래, 위에 있으면 위, 좌우 넓은 화면이면 좌/우.
   - 어디에도 안 들어가면(모바일에서 큰 도면 등) 하단 고정 카드로 내린다.
   - 반환: { placement, left, top, pointerSide, pointerOffset }
     placement: 'bottom' | 'top' | 'right' | 'left' | 'fixed-bottom'
     pointerSide: 말풍선 가장자리 중 어디에 "여기 눌러 보세요" 꼬리를 붙일지 ('top'|'bottom'|'left'|'right'|'hidden')
     pointerOffset: 그 가장자리를 따라 움직인 거리(px, 말풍선 왼쪽/위 기준) */
export function computeTourLayout(anchor, bubble, viewport, opts) {
  const o = opts || {};
  const gap = o.gap == null ? 22 : o.gap;
  const margin = o.margin == null ? 10 : o.margin;
  const vw = Math.max(0, Number(viewport && viewport.width) || 0);
  const vh = Math.max(0, Number(viewport && viewport.height) || 0);
  const bw = Math.max(0, Number(bubble && bubble.width) || 0);
  const bh = Math.max(0, Number(bubble && bubble.height) || 0);
  const a = anchor || {};
  const aLeft = Math.max(0, Math.min(vw, Number(a.left) || 0));
  const aRight = Math.max(0, Math.min(vw, Number(a.right) || 0));
  const aTop = Math.max(0, Math.min(vh, Number(a.top) || 0));
  const aBottom = Math.max(0, Math.min(vh, Number(a.bottom) || 0));
  const cx = (aLeft + aRight) / 2;
  const cy = (aTop + aBottom) / 2;

  const maxLeft = Math.max(margin, vw - bw - margin);
  const clampLeft = (v) => Math.min(maxLeft, Math.max(margin, v));
  const maxTop = Math.max(margin, vh - bh - margin);
  const clampTop = (v) => Math.min(maxTop, Math.max(margin, v));

  const spaceBottom = vh - aBottom - gap - margin;
  const spaceTop = aTop - gap - margin;
  const spaceRight = vw - aRight - gap - margin;
  const spaceLeft = aLeft - gap - margin;

  let placement = 'fixed-bottom';
  let left = clampLeft((vw - bw) / 2);
  let top = clampTop(vh - bh - margin);
  let pointerSide = 'hidden';
  let pointerOffset = Math.round(bw / 2);

  if (spaceBottom >= bh) {
    placement = 'bottom';
    top = aBottom + gap;
    left = clampLeft(cx - bw / 2);
    pointerSide = 'top';
    pointerOffset = Math.min(Math.max(26, bw - 26), Math.max(26, Math.round(cx - left)));
  } else if (spaceTop >= bh) {
    placement = 'top';
    top = aTop - gap - bh;
    left = clampLeft(cx - bw / 2);
    pointerSide = 'bottom';
    pointerOffset = Math.min(Math.max(26, bw - 26), Math.max(26, Math.round(cx - left)));
  } else if (spaceRight >= bw) {
    placement = 'right';
    left = aRight + gap;
    top = clampTop(cy - bh / 2);
    pointerSide = 'left';
    pointerOffset = Math.min(Math.max(22, bh - 22), Math.max(22, Math.round(cy - top)));
  } else if (spaceLeft >= bw) {
    placement = 'left';
    left = aLeft - gap - bw;
    top = clampTop(cy - bh / 2);
    pointerSide = 'right';
    pointerOffset = Math.min(Math.max(22, bh - 22), Math.max(22, Math.round(cy - top)));
  }
  return { placement, left: Math.round(left), top: Math.round(top), pointerSide, pointerOffset };
}
