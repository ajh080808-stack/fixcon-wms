/* 물품명 파싱과 매칭 키
   쇼핑몰마다 표기가 달라도 같은 상품이면 같은 키가 나오도록
   모델 / 저장용량 / 색상을 따로 뽑아 조합한다. */

export const COLORS = [
  { code: 'SG', label: '스페이스 그레이', pats: ['스페이스그레이', '스페이스 그레이', 'spacegray', 'space grey', 'space gray'] },
  { code: 'RG', label: '로즈 골드', pats: ['로즈골드', '로즈 골드', 'rosegold', 'rose gold'] },
  { code: 'SV', label: '실버', pats: ['실버', '은색', 'silver'] },
  { code: 'GD', label: '골드', pats: ['골드', 'gold'] },
  { code: 'MN', label: '미드나잇', pats: ['미드나잇', 'midnight'] },
  { code: 'SL', label: '스타라이트', pats: ['스타라이트', 'starlight'] },
  { code: 'BK', label: '블랙', pats: ['블랙', '검정', 'black'] },
  { code: 'WH', label: '화이트', pats: ['화이트', '흰색', 'white'] },
  { code: 'BL', label: '블루', pats: ['블루', '파랑', '파란색', 'blue'] },
  { code: 'RD', label: '레드', pats: ['레드', '빨강', '빨간색', 'red'] },
  { code: 'GR', label: '그린', pats: ['그린', '초록', '초록색', 'green'] },
  { code: 'PP', label: '퍼플', pats: ['퍼플', '보라', '보라색', 'purple'] },
  { code: 'PK', label: '핑크', pats: ['핑크', '분홍', '분홍색', 'pink'] },
  { code: 'YL', label: '옐로', pats: ['옐로', '노랑', '노란색', 'yellow'] },
  { code: 'GY', label: '그레이', pats: ['그레이', '회색', 'gray', 'grey'] }
];

const MODELS = [
  '16 pro max', '16 pro', '16 plus', '16',
  '15 pro max', '15 pro', '15 plus', '15',
  '14 pro max', '14 pro', '14 plus', '14',
  '13 pro max', '13 pro', '13 mini', '13',
  '12 pro max', '12 pro', '12 mini', '12',
  '11 pro max', '11 pro', '11',
  'xs max', 'xs', 'xr', 'x',
  'se 3', 'se 2', 'se',
  '8 plus', '8', '7 plus', '7',
  '6s plus', '6s', '6 plus', '6',
  '5s', '5c', '5', '4s', '4'
];

const MODEL_PATTERNS = MODELS.map(function (m) {
  var body = m.split(' ').map(function (p) { return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('\\s*');
  return { model: m.toUpperCase().replace(/\s+/g, ''), re: new RegExp('(?:^|[^a-z0-9])' + body + '(?![a-z0-9])', 'i') };
});

const TAG_RE = /^\s*[\(\[]\s*([^\)\]\r\n]{1,14}?)\s*[\)\]]\s*/;

export function splitTag(raw) {
  var s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  var m = s.match(TAG_RE);
  if (!m) return { tag: '', name: s };
  var tag = m[1].trim();
  // 물품명 안의 괄호가 태그가 아닌 경우(예: "(정품)")도 태그로 본다. 표시만 하므로 무해하다.
  return { tag: tag, name: s.slice(m[0].length).trim() };
}

export function extractQty(raw) {
  var s = String(raw == null ? '' : raw).trim();
  var qty = 1;
  var m;
  m = s.match(/\s*[x×*]\s*(\d{1,3})\s*$/i);
  if (m) { qty = parseInt(m[1], 10) || 1; s = s.slice(0, m.index).trim(); }
  else if ((m = s.match(/\s*\(?\s*(\d{1,3})\s*개\s*\)?\s*$/))) { qty = parseInt(m[1], 10) || 1; s = s.slice(0, m.index).trim(); }
  return { name: s, qty: qty > 0 ? qty : 1 };
}

export function norm(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, '')
    .replace(/[(){}\[\],./\\:;_\-·'"`|~!?#]/g, '')
    .replace(/(\d+)gb/g, '$1g')
    .trim();
}

export function detectModel(name) {
  var s = String(name || '');
  if (!/(아이폰|iphone|애플|apple)/i.test(s)) return null;
  for (var i = 0; i < MODEL_PATTERNS.length; i++) {
    if (MODEL_PATTERNS[i].re.test(s)) return MODEL_PATTERNS[i].model;
  }
  return null;
}

export function detectStorage(name) {
  var m = String(name || '').match(/(\d{2,3})\s*(?:gb|g|기가바이트|기가)(?![a-z0-9])/i);
  if (!m) return null;
  var n = parseInt(m[1], 10);
  if (!n) return null;
  return n + 'GB';
}

export function detectColor(name) {
  var s = String(name || '').toLowerCase();
  for (var i = 0; i < COLORS.length; i++) {
    for (var j = 0; j < COLORS[i].pats.length; j++) {
      if (s.indexOf(COLORS[i].pats[j]) !== -1) return COLORS[i];
    }
  }
  return null;
}

export function parseItemName(raw) {
  var tagSplit = splitTag(raw);
  var qtySplit = extractQty(tagSplit.name);
  var base = qtySplit.name;
  var model = detectModel(base);
  var storage = detectStorage(base);
  var color = detectColor(base);
  var key = (model && storage && color) ? ('IPHONE|' + model + '|' + storage + '|' + color.code) : null;
  return {
    tag: tagSplit.tag,
    name: base,
    qty: qtySplit.qty,
    model: model,
    storage: storage,
    color: color ? color.code : null,
    key: key,
    display: key ? displayName(model, storage, color) : base
  };
}

/* 표시 이름은 '기종 → 색상 → 용량' 순서 (예: 아이폰 6S 스페이스 그레이 64GB) */
export function displayName(model, storage, color) {
  return '아이폰 ' + model + (color ? ' ' + color.label : '') + ' ' + storage;
}

export function suggestSku(model, storage, color) {
  if (!model || !storage || !color) return '';
  return 'IP-' + model + '-' + storage.replace('GB', '') + '-' + color.code;
}

export function suggestProduct(raw) {
  var p = parseItemName(raw);
  return {
    key: p.key,
    model: p.model,
    storage: p.storage,
    color: p.color,
    name: p.display,
    sku: p.key ? suggestSku(p.model, p.storage, COLORS.find(function (c) { return c.code === p.color; })) : ''
  };
}

/* 스캔 코드 정리: 앞뒤 공백, 하이픈/공백 제거한 비교용 문자열 */
export function scanKey(code) {
  return String(code == null ? '' : code).normalize('NFKC').trim().replace(/[\s\-_]/g, '');
}

export function skuKey(code) {
  return scanKey(code).toUpperCase();
}

/* ---------------- 두벌식 한글 입력 → 영문 키 변환 ----------------
   윈도우가 한글 입력 상태이면 HID 스캐너가 보낸 영문 키가 한글 자모로 들어온다.
   예: IP-6S-32-SV → ㅑㅔ-6ㄴ-32-ㄴㅍ
   조합된 음절(나, 갛 등)도 자모로 풀어서 원래 키 순서로 되돌린다. */

const TWO_BEOLSIK = {
  'ㅂ': 'q', 'ㅈ': 'w', 'ㄷ': 'e', 'ㄱ': 'r', 'ㅅ': 't',
  'ㅛ': 'y', 'ㅕ': 'u', 'ㅑ': 'i', 'ㅐ': 'o', 'ㅔ': 'p',
  'ㅁ': 'a', 'ㄴ': 's', 'ㅇ': 'd', 'ㄹ': 'f', 'ㅎ': 'g',
  'ㅗ': 'h', 'ㅓ': 'j', 'ㅏ': 'k', 'ㅣ': 'l',
  'ㅋ': 'z', 'ㅌ': 'x', 'ㅊ': 'c', 'ㅍ': 'v', 'ㅠ': 'b', 'ㅜ': 'n', 'ㅡ': 'm',
  'ㅃ': 'Q', 'ㅉ': 'W', 'ㄸ': 'E', 'ㄲ': 'R', 'ㅆ': 'T', 'ㅒ': 'O', 'ㅖ': 'P',
  'ㅘ': 'hk', 'ㅙ': 'ho', 'ㅚ': 'hl', 'ㅝ': 'nj', 'ㅞ': 'np', 'ㅟ': 'nl', 'ㅢ': 'ml',
  'ㄳ': 'rt', 'ㄵ': 'sw', 'ㄶ': 'sg', 'ㄺ': 'fr', 'ㄻ': 'fa',
  'ㄼ': 'fq', 'ㄽ': 'ft', 'ㄾ': 'fx', 'ㄿ': 'fv', 'ㅀ': 'fg', 'ㅄ': 'qt'
};

const HANGUL_LEAD = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const HANGUL_VOWEL = ['ㅏ', 'ㅐ', 'ㅑ', 'ㅒ', 'ㅓ', 'ㅔ', 'ㅕ', 'ㅖ', 'ㅗ', 'ㅘ', 'ㅙ', 'ㅚ', 'ㅛ', 'ㅜ', 'ㅝ', 'ㅞ', 'ㅟ', 'ㅠ', 'ㅡ', 'ㅢ', 'ㅣ'];
const HANGUL_TAIL = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];

/* 옛한글 자모(U+1100 대역)도 같은 키로 본다 */
const OLD_JAMO = {
  '\u1100': 'ㄱ', '\u1101': 'ㄲ', '\u1102': 'ㄴ', '\u1103': 'ㄷ', '\u1104': 'ㄸ', '\u1105': 'ㄹ',
  '\u1106': 'ㅁ', '\u1107': 'ㅂ', '\u1108': 'ㅃ', '\u1109': 'ㅅ', '\u110a': 'ㅆ', '\u110b': 'ㅇ',
  '\u110c': 'ㅈ', '\u110d': 'ㅉ', '\u110e': 'ㅊ', '\u110f': 'ㅋ', '\u1110': 'ㅌ', '\u1111': 'ㅍ', '\u1112': 'ㅎ',
  '\u1161': 'ㅏ', '\u1162': 'ㅐ', '\u1163': 'ㅑ', '\u1164': 'ㅒ', '\u1165': 'ㅓ', '\u1166': 'ㅔ',
  '\u1167': 'ㅕ', '\u1168': 'ㅖ', '\u1169': 'ㅗ', '\u116a': 'ㅘ', '\u116b': 'ㅙ', '\u116c': 'ㅚ',
  '\u116d': 'ㅛ', '\u116e': 'ㅜ', '\u116f': 'ㅝ', '\u1170': 'ㅞ', '\u1171': 'ㅟ', '\u1172': 'ㅠ',
  '\u1173': 'ㅡ', '\u1174': 'ㅢ', '\u1175': 'ㅣ'
};

export function hasHangul(text) {
  return /[\u1100-\u11ff\u3131-\u318e\uac00-\ud7a3]/.test(String(text == null ? '' : text));
}

function jamoToKeys(jamo) {
  var mapped = TWO_BEOLSIK[jamo];
  if (mapped == null && OLD_JAMO[jamo]) mapped = TWO_BEOLSIK[OLD_JAMO[jamo]];
  return mapped == null ? jamo : mapped;
}

/* 두벌식 한글 자모/음절을 영문 키 순서로 되돌린다. 한글이 없으면 원문 그대로. */
export function decodeTwoBeolsik(text) {
  var s = String(text == null ? '' : text);
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    var code = s.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) {
      var idx = code - 0xac00;
      var lead = HANGUL_LEAD[Math.floor(idx / 588)];
      var vowel = HANGUL_VOWEL[Math.floor((idx % 588) / 28)];
      var tail = HANGUL_TAIL[idx % 28];
      out += jamoToKeys(lead) + jamoToKeys(vowel) + (tail ? jamoToKeys(tail) : '');
      continue;
    }
    out += jamoToKeys(ch);
  }
  return out;
}

/* 스캔 원문과, 한글이면 변환한 영문 후보를 차례로 돌려준다 */
export function scanCandidates(code) {
  var raw = String(code == null ? '' : code).trim();
  if (!raw) return [];
  var list = [raw];
  if (hasHangul(raw)) {
    var decoded = decodeTwoBeolsik(raw).trim();
    if (decoded && decoded !== raw) list.push(decoded);
  }
  return list;
}

/* 상품 목록에서 스캔 코드에 해당하는 상품 찾기 */
export function resolveProduct(code, products, aliases) {
  var raw = String(code == null ? '' : code).trim();
  if (!raw) return null;
  var sk = skuKey(raw);
  var bySku = products.find(function (p) { return skuKey(p.sku) === sk; });
  if (bySku) return { product: bySku, via: 'sku' };

  var nk = norm(raw);
  var alias = (aliases || []).find(function (a) { return norm(a.alias_name) === nk; });
  if (alias) {
    var ap = products.find(function (p) { return p.sku === alias.sku; });
    if (ap) return { product: ap, via: 'alias' };
  }

  var parsed = parseItemName(raw);
  if (parsed.key) {
    var keyed = products.filter(function (p) {
      var pp = parseItemName(p.name);
      return pp.key === parsed.key;
    });
    if (keyed.length === 1) return { product: keyed[0], via: 'key' };
    if (keyed.length > 1) return { product: keyed[0], via: 'key', ambiguous: keyed };
  }

  var byName = products.find(function (p) { return norm(p.name) === nk; });
  if (byName) return { product: byName, via: 'name' };
  return null;
}

/* 한글 입력으로 들어온 스캔도 살린다: 원문 → 두벌식 변환 순서로 찾는다 */
export function resolveProductScan(code, products, aliases) {
  var list = scanCandidates(code);
  for (var i = 0; i < list.length; i++) {
    var hit = resolveProduct(list[i], products, aliases);
    if (hit) {
      return {
        product: hit.product,
        via: hit.via,
        ambiguous: hit.ambiguous,
        code: list[i],
        decoded: i > 0,
        original: list[0]
      };
    }
  }
  return null;
}
