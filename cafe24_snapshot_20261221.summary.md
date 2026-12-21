# 픽스콘 카페24 본점 읽기 전용 Probe 요약

- 수집 시각: 2026-12-21T17:26:30.525933+09:00 (KST) / mall_id `jyl0403` / 소요 213.6초
- 상품: **2076개** (products/count 기대값 2076)
- 품목(variant): **2776개**, 재고수량 합계 **39,651**
- 카테고리: **366개** (깊이별 {'1': 8, '2': 36, '3': 220, '4': 102})

## 대분류(깊이 1)
- 24 iPhone
- 25 iPad
- 26 Watch
- 386 Air Pods/애플펜슬
- 27 악세서리
- 28 수리도구
- 426 중고폰
- 445 Samsung

## 재고 설정 분포
- use_inventory: {'T': 2766, 'F': 10}
- inventory_control_type: {'A': 2776}
- display_soldout: {'T': 2771, 'F': 5}
- part_group 분포: {"부품": 855, "하우징": 400, "액정": 348, "S시리즈": 211, "Apple": 209, "배터리": 137, "Z시리즈": 121, "Samsung": 87, "레트로IP": 82, "(빈값)": 52, "IPad Pro": 36, "IPad": 31, "재생용 자재": 27, "애플워치 3세대": 25, "수리용 공구": 19, "IPad Air": 18, "iPad": 17, "수리용 장비": 15, "IPad  mini": 14, "애플워치 4세대": 8, "애플워치 SE2세대": 7, "Air Pods Pro 1세대": 7, "Air Pods Pro 2세대": 7, "애플워치 5세대": 6, "애플워치 6세대": 6, "애플워치 7세대": 6, "Air Pods 1세대": 5, "Air Pods 3세대": 5, "애플워치 SE1세대": 4, "애플 펜슬": 4, "갤럭시 노트": 4, "애플워치 8세대": 2, "Air Pods 2세대": 1}

## 이상 목록 (초기 적재 dry-run 점검)
- qty_zero_items: 240
- qty_negative_items: 0
- use_inventory_F: 10
- display_F: 33
- selling_F: 61
- variant_display_F: 33
- variant_selling_F: 61
- no_option_items: 1921
- products_no_variants: 0개
- products_no_category: 15개 (예: ['1579', '1580', '1581', '1583', '1584', '1585', '1586', '1587', '1588', '1589'])
- products_detail_errors: 0개
- category_missing: 0
- unknown_category_nos: 0개
- variant_truncated_100: 0개
- product_name_duplicates: 1개 (예: [{'name': '애플워치 8세대 45mm 배터리', 'count': 2}])
- depth_gt_4: 0개
- no_category_detail_check: 15개 (예: [{'product_no': '1579', 'category': None}, {'product_no': '1580', 'category': None}, {'product_no': '1581', 'category': None}, {'product_no': '1583', 'category': None}, {'product_no': '1584', 'category': None}, {'product_no': '1585', 'category': None}, {'product_no': '1586', 'category': None}, {'product_no': '1587', 'category': None}, {'product_no': '1588', 'category': None}, {'product_no': '1589', 'category': None}])

## 최근 30일 주문 — 상태별 주문 수와 배송사(wished_carrier_name)
- N00: 6건 / {'로젠택배': 3, '당일 추가 주문': 3}
- N10: 0건 / {}
- N20: 79건 / {'당일 추가 주문': 15, '로젠택배': 59, '퀵배송': 3, '방문 수령': 2}
- N21: 2건 / {'방문 수령': 2}
- N22: 0건 / {}
- N30: 0건 / {}
- N40: 600건 / {'로젠택배': 437, '당일 추가 주문': 115, '방문 수령': 41, '퀵배송': 7}

- 배송준비중(N20) 배송사: {'당일 추가 주문': 15, '로젠택배': 59, '퀵배송': 3, '방문 수령': 2}
- 배송준비중(N20) 결제수단: {'무통장입금': 50, '적립금': 26, '신용카드': 4}, paid: {'T': 79}
- 배송준비중(N20) 배송메모 키워드: {}

## 샘플 필드(배송준비중 주문 1건)
```json
{
 "item_fields": {
  "order_item_code": "20261221-0000803-01",
  "variant_code": "P00000LZ000A",
  "product_no": 311,
  "quantity": 1,
  "order_status": "N20",
  "shipping_company_code": "9999",
  "shipping_company_name": "당일 추가 주문",
  "tracking_no": null,
  "status_code": "N1",
  "claim_code": null
 },
 "receiver_keys": [
  "address1",
  "address2",
  "address_city",
  "address_full",
  "address_state",
  "address_street",
  "cellphone",
  "city_en",
  "clearance_information",
  "clearance_information_type",
  "country_code",
  "country_name",
  "country_name_en",
  "name",
  "name_en",
  "name_furigana",
  "phone",
  "shipping_code",
  "shipping_message",
  "shop_no",
  "state_en",
  "street_en",
  "virtual_phone_no",
  "wished_delivery_date",
  "wished_delivery_time",
  "zipcode"
 ],
 "wished_carrier_name": "당일 추가 주문",
 "wished_carrier_id": 9,
 "shipping_status": "F",
 "shipping_type": "A",
 "shipping_type_text": "국내배송",
 "paid": "T",
 "payment_method_name": [
  "무통장입금"
 ]
}
```
