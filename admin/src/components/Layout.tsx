import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getPageTitle, getVisibleNavItems } from './layoutNav';

function SidebarContent({ onClose }: { onClose?: () => void }) {
  const { logout, role, isAdmin } = useAuth();

  return (
    <>
      <div className="flex items-start justify-between p-5 border-b border-gray-700">
        <div>
          <h1 className="text-lg font-bold">🎮 Admin</h1>
          <p className="text-sm text-gray-400 mt-1">idle-game-server</p>
          {role && (
            <span className="inline-block mt-2 px-2 py-0.5 bg-indigo-500/20 text-indigo-300 rounded text-xs font-medium">
              {role}
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            aria-label="메뉴 닫기"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg hover:bg-gray-800"
          >
            <svg aria-hidden="true" className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </div>
      <nav className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-1">
        {getVisibleNavItems(isAdmin).map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            onClick={onClose}
            className={({ isActive }) =>
              `flex items-center min-h-[44px] gap-3 px-3 py-2.5 rounded-lg text-sm transition-colors ${
                isActive
                  ? 'bg-indigo-600 text-white font-medium'
                  : 'text-gray-300 hover:bg-gray-800'
              }`
            }
          >
            <span aria-hidden="true">{item.icon}</span>
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>
      <div className="p-4 border-t border-gray-700">
        <button
          type="button"
          onClick={logout}
          className="w-full min-h-[44px] px-3 py-2 text-sm text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg transition-colors text-left"
        >
          ⏻ 로그아웃
        </button>
      </div>
    </>
  );
}

export default function Layout() {
  const { role } = useAuth();
  const { pathname } = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLElement>(null);

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen || typeof document === 'undefined' || typeof window === 'undefined') return;

    const previousBodyOverflow = document.body.style.overflow;
    const previousRootOverflow = document.documentElement.style.overflow;
    const trigger = menuButton.current;
    const desktop = window.matchMedia('(min-width: 1024px)');
    const close = () => setDrawerOpen(false);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      if (event.key !== 'Tab' || !drawer.current) return;

      const controls = drawer.current.querySelectorAll<HTMLElement>('button, a[href]');
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };

    // The root clips horizontal overflow, so locking the body alone still allows viewport scrolling.
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    drawer.current?.querySelector('button')?.focus();
    desktop.addEventListener('change', close);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousBodyOverflow;
      document.documentElement.style.overflow = previousRootOverflow;
      desktop.removeEventListener('change', close);
      document.removeEventListener('keydown', handleKeyDown);
      trigger?.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  return (
    <div className="min-h-[100dvh] lg:h-[100dvh] lg:overflow-hidden flex flex-col lg:flex-row bg-gray-50">
      <header className="lg:hidden sticky top-0 z-30 bg-gray-900 text-white border-b border-gray-800 safe-top safe-x">
        <div className="flex items-center gap-2 pl-2 pr-4 py-1.5">
          <button
            ref={menuButton}
            type="button"
            aria-label="메뉴 열기"
            aria-expanded={drawerOpen}
            aria-controls="mobile-nav-drawer"
            onClick={() => setDrawerOpen(true)}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg hover:bg-gray-800"
          >
            <svg aria-hidden="true" className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <span className="flex-1 truncate text-base font-semibold">{getPageTitle(pathname)}</span>
          {role && (
            <span className="px-2 py-0.5 bg-indigo-500/20 text-indigo-300 rounded text-xs font-medium shrink-0">
              {role}
            </span>
          )}
        </div>
      </header>

      <aside className="hidden lg:flex lg:w-64 lg:shrink-0 flex-col bg-gray-900 text-white">
        <SidebarContent />
      </aside>

      <div
        aria-hidden={!drawerOpen}
        className={`lg:hidden ${
          drawerOpen ? 'visible' : 'invisible pointer-events-none transition-[visibility] duration-200 motion-reduce:transition-none'
        }`}
      >
        <div
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
          className={`fixed inset-0 z-40 bg-black/50 transition-opacity duration-200 motion-reduce:transition-none ${
            drawerOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <aside
          ref={drawer}
          id="mobile-nav-drawer"
          role={drawerOpen ? 'dialog' : undefined}
          aria-modal={drawerOpen || undefined}
          aria-label="관리자 메뉴"
          className={`fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] bg-gray-900 text-white flex flex-col shadow-2xl safe-top safe-bottom safe-x transition-transform duration-200 ease-out motion-reduce:transition-none ${
            drawerOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <SidebarContent onClose={() => setDrawerOpen(false)} />
        </aside>
      </div>

      <main className="flex-1 min-w-0 lg:overflow-y-auto bg-gray-50 safe-bottom safe-x">
        <div className="px-4 py-4 sm:px-6 sm:py-6 max-w-7xl mx-auto w-full min-w-0">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
