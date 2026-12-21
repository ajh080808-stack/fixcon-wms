/* 픽스콘 출고 검수 — 인터랙티브 스포트라이트 투어 정의와 말풍선 배치 계산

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
    view: 'outbound',
    targets: ['#tabs .tab[data-view="inbound"]', '#tabbar .tabbtn[data-view="inbound"]'],
    title: '탭을 눌러 할 일을 고릅니다',
    text: '화면 위 탭에서 할 일을 고릅니다. 지금은 [입고]를 눌러 보세요. 강조된 곳을 직접 눌러도 다음 단계로 넘어갑니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'inbound-search',
    view: 'inbound',
    targets: ['#inbSearchBar', '#inSearch'],
    title: '입고할 품목을 찾습니다',
    text: '대분류 → 중분류 → 소분류 → 세분류 순서로 좁혀 찾거나 검색어로 찾습니다. 아래 표에서 품목을 누르면 오른쪽에 선택됩니다.',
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
    view: 'labels',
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
    id: 'outbound-kpi',
    view: 'outbound',
    targets: ['#outKpi'],
    title: '박스 현황을 한눈에 봅니다',
    text: '송장 대기 · 합포장 가능 · 출고 완료 · 발송 실패(예외) 박스 수입니다. 칸을 누르면 그 박스만 걸러 봅니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'outbound-logen',
    view: null,
    targets: ['#btnLogenExcel', '#btnTrackingPaste'],
    title: '아침: 로젠 엑셀 받기',
    text: '송장이 없는 박스를 로젠 일괄등록 엑셀로 내려받습니다. 받은 송장번호는 옆의 [송장번호 일괄 입력]에 붙여넣습니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'outbound-box',
    view: null,
    targets: ['#boxList .box-card [data-open-scan]', '#boxList .box-card', '#boxList'],
    title: '박스를 열어 바코드를 찍습니다',
    text: '박스 카드의 [박스 열기(스캔)]를 누르면 스캔 화면이 열립니다. 고유번호를 찍을 때마다 진행률이 올라가고, 다 채우면 [출고 완료]를 누릅니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'outbound-dispatch',
    view: null,
    targets: ['#btnDispatchAll'],
    title: '막판: 일괄 카페24 발송처리',
    text: '출고 완료(PACKED) 박스를 한 번에 카페24로 발송처리합니다. 지금은 안전 모드(DRY_RUN)라 실제 전송 없이 기록만 남깁니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'returns-scan',
    view: 'returns',
    targets: ['#retScanInput', '#view-returns .work-scan'],
    title: '고유번호·반품: 스캔 한 번으로 이력',
    text: '고유번호를 스캔하면 입고·라벨·출고·반품 이력이 전부 보입니다. 카페24 반품은 [반품 동기화]로 반품 대기 큐에 모입니다.',
    pointer: '여기 눌러 보세요'
  },
  {
    id: 'guide-again',
    view: null,
    targets: ['#btnGuide', '#userChip'],
    title: '언제든 다시 볼 수 있어요',
    text: '[사용 가이드] 안의 "🎯 화면 짚어주는 투어 다시 시작"으로 이 안내를 언제든 다시 돌릴 수 있습니다. 투어를 마칩니다.',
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
