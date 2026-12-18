export const NAV_ITEMS = [
  { to: '/dashboard', label: '대시보드', icon: '📊' },
  { to: '/users', label: '사용자 검색', icon: '🔍' },
  { to: '/sanctions', label: '계정 제재', icon: '🚫' },
  { to: '/grants', label: '재화 지급', icon: '💰' },
  { to: '/security', label: '보안 이벤트', icon: '🔒' },
  { to: '/audit-logs', label: '감사 로그', icon: '📋' },
] as const;

export const ADMIN_NAV_ITEMS = [
  { to: '/operators', label: '운영자 관리', icon: '🛡️' },
] as const;

const allNavItems = [...NAV_ITEMS, ...ADMIN_NAV_ITEMS] as const;

export function getVisibleNavItems(isAdmin: boolean) {
  return isAdmin ? allNavItems : NAV_ITEMS;
}

export function getPageTitle(pathname: string) {
  const path = pathname.replace(/\/+$/, '').toLowerCase();
  if (/^\/users\/[^/]+$/.test(path)) return '사용자 상세';
  return allNavItems.find((item) => item.to === path)?.label ?? 'idle-game-server Admin';
}
