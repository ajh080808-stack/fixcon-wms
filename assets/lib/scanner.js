/* 전역 HID 바코드 스캐너 캡처 — 픽스콘 출고센터 v2.4
   - USB/블루투스 HID 스캐너는 사람이 칠 수 없을 만큼 빠른 키 버스트( 문자가 35~80ms 간격 ) 뒤 Enter 를 보낸다.
   - 화면의 어떤 입력칸에도 포커스가 없을 때(또는 data-scan-input 이 아닌 일반 입력칸이 포커스된 경우에는
     가로채지 않는다) 이 버스트를 하나의 바코드 스캔으로 인식해 화면/모달 맥락에 맞게 라우팅한다.
   - 한글 IME 상태( e.key='Process', e.isComposing=true )에서도 스캔 원문을 복원하기 위해 e.code(물리 키)를 우선 사용한다.
   - Node 단위 테스트: test/scanner-test.mjs */

export const SCAN_DEFAULTS = {
  gapMs: 80,        // 문자 간격 허용치(이 이상은 사람 타이핑으로 본다)
  maxGapMs: 180,    // 한 번이라도 이 간격을 넘기면 버퍼 폐기
  avgGapMs: 70,     // 평균 간격 상한
  minLen: 4,        // 최소 글자 수(그 미만은 스캔으로 보지 않음)
  dupMs: 1500,      // 같은 코드 연타 무시 창
  maxLen: 64
};

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'OS']);

/* 물리 키(e.code) 우선으로 ASCII 한 글자를 복원한다. 한글 IME 가 켜져 있어도 KeyF/Digit0/Minus 는 그대로 들어온다. */
export function charFromKeyEvent(ev) {
  if (!ev) return '';
  const code = String(ev.code || '');
  let ch = '';
  if (/^Key[A-Z]$/.test(code)) ch = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) ch = code.slice(5);
  else if (/^Numpad[0-9]$/.test(code)) ch = code.slice(6);
  else if (code === 'Minus' || code === 'NumpadSubtract') ch = '-';
  else if (code === 'Period' || code === 'NumpadDecimal') ch = '.';
  else if (code === 'Slash' || code === 'NumpadDivide') ch = '/';
  else if (code === 'NumpadAdd') ch = '+';
  else if (code === 'Underscore' || (code === 'Minus' && ev.shiftKey)) ch = '_';
  if (!ch) {
    const k = ev.key;
    if (typeof k === 'string' && k.length === 1 && k >= ' ' && k <= '~') ch = k;
  }
  if (!ch) return '';
  // Periodic code already returns uppercase for KeyA~Z. For fallback key letters, honour Shift.
  if (ch.length === 1 && ch >= 'a' && ch <= 'z' && ev.shiftKey) ch = ch.toUpperCase();
  return ch;
}

export function isEditableTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = String(el.getAttribute ? (el.getAttribute('type') || 'text') : (el.type || 'text')).toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'color'].includes(type);
  }
  if (el.isContentEditable) return true;
  if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
  return false;
}

export function isScanInputTarget(el) {
  if (!el || !el.getAttribute) return false;
  if (el.getAttribute('data-scan-input') != null) return true;
  return !!(el.closest && el.closest('[data-scan-input]'));
}

/* 스캔 코드 분류. 숫자 8~14자리는 품목코드(EAN)와 겹칠 수 있어 kind='number' 로 두고 라우터가 화면 맥락으로 정한다. */
export function classifyScan(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { kind: 'empty', value: '' };
  const compact = text.replace(/\s+/g, '');
  const up = compact.toUpperCase();
  if (/^FC\d{9}$/.test(up)) return { kind: 'serial', value: up, serial: up };
  if (/^\d{8}-\d{5,9}$/.test(compact)) return { kind: 'order', value: compact, order_id: compact };
  if (/^\d{15}$/.test(compact)) {
    const oid = compact.slice(0, 8) + '-' + compact.slice(8);
    return { kind: 'order', value: oid, order_id: oid };
  }
  if (/^\d{8,14}$/.test(compact)) return { kind: 'number', value: compact, tracking: compact, code: compact };
  return { kind: 'item', value: compact, code: compact };
}

/* 키 버스트 버퍼 — 시간을 주입받아 순수하게 판정한다(Node 테스트용). */
export function createScanBuffer(opts = {}) {
  const o = { ...SCAN_DEFAULTS, ...opts };
  let buf = [];
  let times = [];
  let last = 0;
  let consumedAny = false;
  let lastCode = '';
  let lastAt = 0;

  function reset() { buf = []; times = []; last = 0; consumedAny = false; }

  function finish(at) {
    const code = buf.join('');
    const n = buf.length;
    const avg = n > 1 ? (times[n - 1] - times[0]) / (n - 1) : 0;
    const fresh = last > 0 && (at - last) <= o.maxGapMs;
    const wasConsumed = consumedAny || n >= 2;
    reset();
    if (n >= o.minLen && fresh && avg <= o.avgGapMs) {
      if (lastCode === code && (at - lastAt) < o.dupMs) {
        return { consumed: wasConsumed, scan: null, duplicate: true };
      }
      lastCode = code; lastAt = at;
      return { consumed: wasConsumed, scan: code, duplicate: false };
    }
    return { consumed: wasConsumed, scan: null, duplicate: false };
  }

  /* ev: KeyboardEvent 모양({key, code, ctrlKey, metaKey, altKey, shiftKey, repeat, isComposing}) */
  function handleKeydown(ev, at) {
    const t = typeof at === 'number' ? at : Date.now();
    if (!ev) return { consumed: false, scan: null };
    if (ev.ctrlKey || ev.metaKey || ev.altKey) { reset(); return { consumed: false, scan: null }; }
    const key = String(ev.key || '');
    if (key === 'Escape') { reset(); return { consumed: false, scan: null }; }
    if (MODIFIER_KEYS.has(key)) return { consumed: false, scan: null };
    if (ev.repeat) { reset(); return { consumed: false, scan: null }; }
    if (key === 'Enter') return finish(t);

    const ch = charFromKeyEvent(ev);
    if (!ch) {
      // 방향키·Tab 등 인쇄되지 않는 키 — 진행 중 버스트를 깨뜨린다
      reset();
      return { consumed: false, scan: null };
    }
    if (last > 0 && (t - last) > o.maxGapMs) reset();
    if (buf.length === 0) consumedAny = false;
    buf.push(ch); times.push(t); last = t;
    if (buf.length > o.maxLen) { reset(); return { consumed: false, scan: null }; }
    if (buf.length >= 2) consumedAny = true;
    return { consumed: buf.length >= 2, scan: null };
  }

  function update(at) { // 선택: 유휴 시 버퍼 리셋(외부 타이머에서 호출)
    if (last > 0 && (at - last) > o.maxGapMs) reset();
  }

  return { handleKeydown, reset, update, _state: () => ({ len: buf.length, last }) };
}

/* 브라우저 전역 설치.
   opts: { enabled: () => boolean, blocked: () => boolean, onScan: (code, info) => void,
           onStateChange?: (state: {mode:'ready'|'paused'|'off'|'blocked'}) => void, doc?: Document, win?: Window } */
export function installGlobalScanner(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const win = opts.win || (typeof window !== 'undefined' ? window : null);
  if (!doc || !win) return { uninstall() {}, buffer: null };
  const buffer = createScanBuffer(opts);
  let lastState = '';

  function currentTarget() {
    const ae = doc.activeElement;
    if (!ae || ae === doc.body || ae === doc.documentElement) return null;
    return ae;
  }

  function scanState() {
    if (opts.enabled && !opts.enabled()) return 'off';
    if (opts.blocked && opts.blocked()) return 'blocked';
    const el = currentTarget();
    if (isEditableTarget(el) && !isScanInputTarget(el)) return 'paused';
    return 'ready';
  }

  function emitState() {
    const st = scanState();
    if (st !== lastState) {
      lastState = st;
      if (opts.onStateChange) { try { opts.onStateChange(st); } catch (e) {} }
    }
    return st;
  }

  function onKeyDown(e) {
    const st = emitState();
    if (st === 'off' || st === 'blocked' || st === 'paused') {
      buffer.reset();
      return;
    }
    const el = currentTarget();
    // data-scan-input 이 포커스된 경우: 그 입력칸 자체의 Enter 핸들러가 처리한다(이중 처리 방지).
    if (isScanInputTarget(el)) { buffer.reset(); return; }

    const res = buffer.handleKeydown(e, Date.now());
    if (res.consumed) {
      try { e.preventDefault(); } catch (err) {}
    }
    if (res.scan) {
      if (opts.onScan) {
        try { opts.onScan(res.scan, { event: e, at: Date.now(), duplicate: res.duplicate }); } catch (err) { console.warn('scan route failed', err); }
      }
    }
  }

  function onFocusChange() {
    // 포커스가 바뀌면 진행 중 버스트는 버린다
    buffer.reset();
    emitState();
  }

  win.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('focusin', onFocusChange, true);
  doc.addEventListener('focusout', onFocusChange, true);
  emitState();

  return {
    buffer,
    emitState,
    scanState,
    reset: () => buffer.reset(),
    uninstall() {
      win.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('focusin', onFocusChange, true);
      doc.removeEventListener('focusout', onFocusChange, true);
    }
  };
}
