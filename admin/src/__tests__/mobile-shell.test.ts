/// <reference types="vite/client" />
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import indexHtml from '../../index.html?raw';
import Layout from '../components/Layout';
import { getPageTitle, getVisibleNavItems } from '../components/layoutNav';
import { AuthProvider } from '../context/AuthContext';
import Login from '../pages/Login';

function renderPage(page: React.ReactElement, pathname: string) {
  const client = new QueryClient();
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: [pathname] },
      React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(AuthProvider, { children: page }),
      ),
    ),
  );
}

describe('관리자 내비게이션', () => {
  it('관리자에게만 운영자 관리를 추가하고 기존 메뉴 순서를 유지한다', () => {
    const common = ['/dashboard', '/users', '/sanctions', '/grants', '/security', '/audit-logs'];
    expect(getVisibleNavItems(true).map((item) => item.to)).toEqual([...common, '/operators']);
    expect(getVisibleNavItems(false).map((item) => item.to)).toEqual(common);
  });

  it.each([
    ['/dashboard', '대시보드'],
    ['/users', '사용자 검색'],
    ['/users/', '사용자 검색'],
    ['/users/abc-123', '사용자 상세'],
    ['/users/abc-123/', '사용자 상세'],
    ['/sanctions', '계정 제재'],
    ['/grants', '재화 지급'],
    ['/security', '보안 이벤트'],
    ['/audit-logs', '감사 로그'],
    ['/operators', '운영자 관리'],
    ['/users/abc-123/extra', 'idle-game-server Admin'],
    ['/unknown', 'idle-game-server Admin'],
  ])('%s 경로의 제목은 %s이다', (path, title) => {
    expect(getPageTitle(path)).toBe(title);
  });
});

describe('모바일 셸', () => {
  it('터치 기기에서는 가로 화면에서도 입력 요소 글자 크기를 16px로 유지한다', async () => {
    // Vitest replaces CSS imports with an empty string, even for ?raw.
    const { readFileSync } = await vi.importActual<{
      readFileSync(path: URL, encoding: 'utf8'): string;
    }>('node:fs');
    const indexCss = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    const touchRule = indexCss.match(/@media\s*\(pointer: coarse\)\s*\{[^}]+\}/)?.[0] ?? '';
    for (const tag of ['input', 'select', 'textarea']) {
      expect(touchRule).toContain(`:root ${tag}`);
    }
    expect(touchRule).toContain('font-size: 16px');
  });

  it('로그인 입력란에 모바일 키보드, 자동 완성, 터치 영역을 설정한다', () => {
    const html = renderPage(React.createElement(Login), '/login');
    expect(html).toContain('min-h-[100dvh]');
    expect(html).toContain('safe-top');
    expect(html).toContain('safe-bottom');

    const email = html.match(/<input\b[^>]*type="email"[^>]*>/)?.[0];
    const password = html.match(/<input\b[^>]*type="password"[^>]*>/)?.[0];
    const submit = html.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0];
    expect(email).toMatch(/inputMode="email"/i);
    expect(email).toMatch(/autoComplete="email"/i);
    expect(email).toMatch(/autoCapitalize="none"/i);
    expect(email).toMatch(/autoCorrect="off"/i);
    expect(password).toMatch(/autoComplete="current-password"/i);
    for (const control of [email, password, submit]) {
      expect(control).toContain('min-h-[44px]');
      expect(control).toContain('text-base');
      expect(control).toContain('sm:text-sm');
    }
  });

  it('사용자 상세 화면에 닫힌 모바일 메뉴와 데스크톱 사이드바를 렌더링한다', () => {
    const html = renderPage(React.createElement(Layout), '/users/abc-123');
    const header = html.match(/<header\b.*?<\/header>/)?.[0];
    expect(header).toContain('lg:hidden');
    expect(header).toContain('sticky');
    expect(header).toContain('사용자 상세');
    expect(header).toContain('aria-label="메뉴 열기"');
    expect(header).toContain('aria-expanded="false"');
    expect(header).toContain('aria-controls="mobile-nav-drawer"');
    expect(html).toMatch(/<aside\b[^>]*id="mobile-nav-drawer"/);
    expect(html).toContain('aria-label="메뉴 닫기"');
    expect(html).not.toContain('aria-modal="true"');
    expect(html).toMatch(/<aside\b[^>]*class="[^"]*hidden lg:flex[^"]*lg:w-64/);
    expect(html).toContain('href="/users"');
    expect(html).not.toContain('href="/operators"');
  });

  it('노치 화면을 지원하고 앱 바와 같은 테마 색상을 지정한다', () => {
    expect(indexHtml).toMatch(/<meta name="viewport" content="[^"]*width=device-width[^"]*viewport-fit=cover"/);
    expect(indexHtml).toContain('<meta name="theme-color" content="#111827"');
    expect(indexHtml).toContain('<meta name="mobile-web-app-capable" content="yes"');
    expect(indexHtml).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"');
  });
});
