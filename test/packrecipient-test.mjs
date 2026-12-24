import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPackRecipientHtml } from '../assets/lib/packrecipient.js';

/* v2.9.10 상품 포장 탭 수령인 블록(.pack-recipient)
   기존 12px 흐린 회색 한 줄('업체명 · 번호 · 주소 · 메모')을
   업체명/번호(1줄) · 주소(2줄) · 배송메모 노란 박스(3줄)로 분리한다. */

// 1) 실제 사진과 같은 긴 업체명·번호·주소 + 배송메모
{
  const h = buildPackRecipientHtml({
    receiver_name: '청주-조이컴텍솔루션',
    receiver_phone: '01045111883',
    receiver_address: '충북 청주시 청원구 오창읍 양청리 723-12 청주-조이컴텍솔루션',
    shipping_memo: '문 앞에 놓아주세요'
  });
  assert.match(h, /^<div class="pack-recipient">/);
  assert.match(h, /<div class="pack-recipient-top"><span class="pack-recipient-name">청주-조이컴텍솔루션<\/span><span class="pack-recipient-phone">010-4511-1883<\/span><\/div>/);
  assert.match(h, /<div class="pack-recipient-addr">충북 청주시 청원구 오창읍 양청리 723-12 청주-조이컴텍솔루션<\/div>/);
  assert.match(h, /<div class="pack-recipient-memo">메모: 문 앞에 놓아주세요<\/div>/);
  assert.ok(!h.includes(' · '), '빈 구분자(·)로 이어 붙이지 않는다');
  assert.ok(h.indexOf('pack-recipient-top') < h.indexOf('pack-recipient-addr'), '1줄 업체명·번호 → 2줄 주소');
  assert.ok(h.indexOf('pack-recipient-addr') < h.indexOf('pack-recipient-memo'), '2줄 주소 → 3줄 메모');
}

// 2) 배송메모가 없으면 메모 줄 자체가 없다
{
  const h = buildPackRecipientHtml({
    receiver_name: '아이폰수리', receiver_phone: '01037279786',
    receiver_address: '[28510] 충북 청주시 상당구 상당로 140 아이폰수리', shipping_memo: ''
  });
  assert.ok(!h.includes('pack-recipient-memo'));
  assert.ok(h.includes('010-3727-9786'));
  assert.ok(h.includes('pack-recipient-addr'));
}

// 3) 빈 값 — 빈 줄·빈 구분자가 남지 않는다
{
  assert.equal(buildPackRecipientHtml({}), '');
  assert.equal(buildPackRecipientHtml(null), '');
  const onlyName = buildPackRecipientHtml({ receiver_name: '업체명만', receiver_phone: '', receiver_address: '', shipping_memo: '' });
  assert.equal(onlyName, '<div class="pack-recipient"><div class="pack-recipient-top"><span class="pack-recipient-name">업체명만</span></div></div>');
  const onlyMemo = buildPackRecipientHtml({ shipping_memo: '메모만' });
  assert.equal(onlyMemo, '<div class="pack-recipient"><div class="pack-recipient-memo">메모: 메모만</div></div>');
  const noPhone = buildPackRecipientHtml({ receiver_name: '번호없음', receiver_address: '주소' });
  assert.ok(!noPhone.includes('pack-recipient-phone'));
  assert.ok(!noPhone.includes(' · '));
  const onlyPhone = buildPackRecipientHtml({ receiver_phone: '01045111883' });
  assert.equal(onlyPhone, '<div class="pack-recipient"><div class="pack-recipient-top"><span class="pack-recipient-phone">010-4511-1883</span></div></div>');
}

// 4) XSS 이스케이프
{
  const h = buildPackRecipientHtml({ receiver_name: '<img src=x onerror=1>', shipping_memo: '<b>메모</b>' });
  assert.ok(h.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(!h.includes('<img src=x'));
  assert.ok(!h.includes('<b>메모</b>'));
}

// 5) 정적 검증: app.js [상품 포장] packOrderRowHtml 안에서만 사용 · 다른 탭은 기존 한 줄 유지
{
  const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes("import { buildPackRecipientHtml } from './lib/packrecipient.js';"), 'app.js import');
  const packFn = app.slice(app.indexOf('function packOrderRowHtml'), app.indexOf('function packCardHtml'));
  assert.ok(packFn.includes('buildPackRecipientHtml(ord)'), 'packOrderRowHtml 이 전용 블록 사용');
  assert.ok(!packFn.includes("' · ' + esc(ord.receiver_phone"), 'packOrderRowHtml 에 옛 한 줄 구분자 제거');
  // 발송 대기 탭의 기존 한 줄은 그대로 남아 있다
  assert.ok(app.includes("'<div class=\"dim small\">' + esc(ord.receiver_name || '') + ' · ' + esc(ord.receiver_phone || '') + (ord.receiver_address ? ' · ' + esc(ord.receiver_address) : '') + (ord.shipping_memo ? ' · 메모: ' + esc(ord.shipping_memo) : '') + '</div>' +"), '다른 탭(발송 대기) 줄은 변경 없음');
}

// 6) CSS 검증 — 크기·색·굵기·메모 강조 박스·모바일 조정
{
  const css = readFileSync(new URL('../assets/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.pack-recipient \{ display: flex; flex-direction: column; align-items: flex-start; gap: 4px; margin: 5px 0 7px; max-width: 100%; \}/);
  assert.match(css, /\.pack-recipient-name \{ font-size: 17px; font-weight: 700; color: #111827;/);
  assert.match(css, /\.pack-recipient-phone \{ font-family: var\(--mono\); font-size: 16px; font-weight: 600; color: #1e293b;/);
  assert.match(css, /\.pack-recipient-addr \{ font-size: 15px; font-weight: 500; color: #334155; line-height: 1\.45; word-break: keep-all; overflow-wrap: anywhere;/);
  assert.match(css, /\.pack-recipient-memo \{[^}]*background: #fffbeb; border: 1px solid #f5d061; color: #78350f; font-size: 14\.5px; font-weight: 600;[^}]*padding: 4px 8px; border-radius: 4px;[^}]*\}/);
  assert.match(css, /@media \(max-width: 640px\) \{\s*\.pack-recipient-name \{ font-size: 15\.5px; \}\s*\.pack-recipient-phone \{ font-size: 14\.5px; \}\s*\.pack-recipient-addr \{ font-size: 13\.5px; \}\s*\.pack-recipient-memo \{ font-size: 13\.5px; \}\s*\}/);
}

console.log('packrecipient-test passed');
