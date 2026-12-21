/* 로그인과 권한 — fixcon-wms (analo-wms auth.js 구조 이식)
   - Supabase Auth 세션을 브라우저에 유지(localStorage key: fixcon.wms.auth).
   - 로그인 계정의 user_permissions 행을 읽어 화면에 적용한다.
   - 실제 차단은 DB RLS 와 security definer RPC 가 한다. */

export const PERMISSION_KEYS = [
  'can_outbound',
  'can_inbound',
  'can_print_label',
  'can_adjust_stock',
  'can_manage_products',
  'is_admin'
];

export const PERMISSION_LABELS = {
  can_outbound: '출고 검수',
  can_inbound: '입고 처리',
  can_print_label: '라벨 출력',
  can_adjust_stock: '재고 수정(실사·폐기)',
  can_manage_products: '상품 관리',
  is_admin: '관리자'
};

export function createWmsClient(url, key) {
  return supabase.createClient(url, key, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: 'fixcon.wms.auth'
    }
  });
}

export async function fetchPermissions(client, userId) {
  const res = await client
    .from('user_permissions')
    .select('user_id,email,display_name,is_admin,can_outbound,can_inbound,can_print_label,can_adjust_stock,can_manage_products,is_active')
    .eq('user_id', userId)
    .maybeSingle();
  if (res.error) {
    const err = new Error(res.error.message || '권한을 읽지 못했습니다');
    err.code = res.error.code;
    throw err;
  }
  return res.data || null;
}

export function loginErrorMessage(err) {
  const code = (err && (err.code || err.status)) || '';
  const msg = String((err && err.message) || '');
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return '이메일 또는 비밀번호가 맞지 않습니다.';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return '이메일 확인이 끝나지 않은 계정입니다. 관리자에게 문의하세요.';
  if (/fetch|network|failed to fetch/i.test(msg)) return '서버에 연결하지 못했습니다. 네트워크를 확인하세요.';
  if (/rate limit|too many/i.test(msg)) return '시도가 너무 많습니다. 잠시 후 다시 시도하세요.';
  return msg || '로그인하지 못했습니다.';
}

export function forbiddenMessage(need) {
  const label = PERMISSION_LABELS[need] || need || '';
  return label ? label + ' 권한이 없습니다. 관리자에게 요청하세요.' : '권한이 없습니다. 관리자에게 요청하세요.';
}
