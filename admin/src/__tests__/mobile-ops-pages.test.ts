import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as auth from '../context/AuthContext';
import Sanctions, { UserSanctions } from '../pages/Sanctions';
import Grants, { GrantForm } from '../pages/Grants';
import SecurityEvents, { SecurityEventList } from '../pages/SecurityEvents';
import AuditLogs from '../pages/AuditLogs';
import Operators from '../pages/Operators';
import type { AuditLog, Grant, Operator, Sanction, SecurityEvent } from '../types';

const targetId = '8daf7ca3-1f34-495f-b46c-483e71870ed4';
const operatorId = '824ec7c2-6637-4b71-b1da-94e620c1a292';
const createdAt = '2026-12-01T09:00:00Z';
const reasonText = '지급 기록 확인 ' + 'a'.repeat(100) + ' 완료';
const event: SecurityEvent = {
  id: 'event-1', eventType: 'battle_rejected', severity: 'critical', resolution: '',
  userId: targetId, source: 'battle.validate', code: 'INVALID', occurredAt: createdAt,
};
const operator: Operator = {
  id: operatorId, email: 'mobile-ops@example.com', nickname: '운영 담당자',
  role: 'admin', status: 'active', createdAt,
};

afterEach(() => vi.restoreAllMocks());

// SSR에서는 효과나 네트워크 요청 없이 페이지의 실제 쿼리 키로 화면 상태를 준비한다.
function renderPage(page: React.ReactElement, seed?: [QueryKey, unknown]) {
  const client = new QueryClient();
  if (seed) client.setQueryData(...seed);
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(auth.AuthProvider, { children: page }),
      ),
    ),
  );
}

function expectClasses(tag: string | undefined, ...classes: string[]) {
  const tokens = tag?.match(/\bclass="([^"]+)"/)?.[1].split(/\s+/);
  expect(tokens).toEqual(expect.arrayContaining(classes));
}

function expectFields(html: string, count: number) {
  const fields = html.match(/<(?:input|select|textarea)\b[^>]*>/g) ?? [];
  expect(fields).toHaveLength(count);
  for (const field of fields) expectClasses(field, 'text-base', 'sm:text-sm', 'min-h-[44px]');
}

function expectList(html: string) {
  // 카드와 표의 직접 부모를 검사해 다른 요소의 클래스로 통과하지 않도록 한다.
  expectClasses(html.match(/<div\b[^>]*>(?=<article\b)/)?.[0], 'md:hidden');
  expectClasses(html.match(/<div\b[^>]*>(?=<table\b)/)?.[0], 'hidden', 'md:block', 'overflow-x-auto');
  const cards: string[] = html.match(/<article\b.*?<\/article>/gs) ?? [];
  expect(cards.length).toBeGreaterThan(0);
  const table = html.match(/<table\b.*?<\/table>/s)?.[0] ?? '';
  expect(table).toContain('whitespace-nowrap');
  return { cards, table };
}

function expectPagination(html: string) {
  const buttons = html.match(/<button\b[^>]*>(?:← 이전|다음 →)<\/button>/g) ?? [];
  expect(buttons).toHaveLength(2);
  for (const button of buttons) expectClasses(button, 'min-h-[44px]');
  expect(buttons[0]).toContain('disabled=""');
  expect(buttons[1]).not.toContain('disabled=""');
  expect(html).toContain('1 / 2');
}

describe('제재 및 지급', () => {
  it('대상 선택 전에는 제재 검색란만 표시한다', () => {
    const html = renderPage(React.createElement(Sanctions));
    expectFields(html, 1);
    expect(html).toContain('대상 사용자 검색');
    expect(html).not.toContain('제재 추가');
  });

  it('선택한 사용자의 제재 내역과 폼을 표시하고 활성 제재만 철회할 수 있다', () => {
    const sanction: Sanction = {
      id: 's1', userId: targetId, operatorId, type: 'suspension', reasonCode: 'policy',
      reasonText, status: 'active', startsAt: createdAt, expiresAt: '2027-01-01T00:00:00Z', createdAt,
    };
    const html = renderPage(React.createElement(UserSanctions, { targetId }), [
      ['admin-sanctions-user', targetId],
      { sanctions: [sanction, { ...sanction, id: 's2', status: 'revoked' }] },
    ]);
    expectFields(html, 3);
    expectClasses(html.match(/<button\b[^>]*>제재 추가/)?.[0], 'w-full', 'sm:w-auto', 'min-h-[44px]');
    const { cards, table } = expectList(html);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain(reasonText);
    expect(cards[0]).toContain('만료');
    expect(cards[0]).toContain('break-words');
    expectClasses(cards[0].match(/<button\b[^>]*>철회/)?.[0], 'min-h-[36px]');
    expect(cards[1]).toContain('revoked');
    expect(cards[1]).not.toContain('철회');
    expect(table).toContain('suspension');
    expect(table.match(/>철회</g)).toHaveLength(1);
  });

  it('지급 내역에는 전체 ID와 사유, 구분 기호가 있는 수량 및 페이지 버튼이 있다', () => {
    const grant: Grant = {
      id: 'g1', targetUserId: targetId, operatorId, grantType: 'currency', resourceCode: 'electricity',
      amount: 1234500, reasonText, status: 'success', createdAt,
    };
    const html = renderPage(React.createElement(Grants), [['admin-grants', 0], { grants: [grant], total: 21 }]);
    expectFields(html, 1);
    const { cards, table } = expectList(html);
    for (const value of [targetId, operatorId, reasonText, grant.resourceCode, grant.amount.toLocaleString()]) {
      expect(cards[0]).toContain(value);
    }
    expect(table).toContain(grant.amount.toLocaleString());
    expect(table).toContain('truncate');
    expectPagination(html);
  });

  it('지급 수량은 숫자 키보드를 사용하고 지급 버튼은 모바일 폭을 채운다', () => {
    const html = renderPage(React.createElement(GrantForm, { targetId }));
    expectFields(html, 3);
    expect(html.match(/<input\b[^>]*type="number"[^>]*>/)?.[0]).toMatch(/inputmode="numeric"/i);
    expectClasses(html.match(/<button\b[^>]*>/)?.[0], 'w-full', 'sm:w-auto', 'min-h-[44px]');
  });
});

describe('보안 이벤트 및 감사 로그', () => {
  it('미검토 이벤트에만 검토 버튼을 표시한다', () => {
    const html = renderPage(React.createElement(SecurityEvents), [
      ['admin-security-events', '', '', 0],
      { events: [event, { ...event, id: 'event-2', resolution: 'dismissed' }], total: 21 },
    ]);
    expectFields(html, 2);
    const { cards, table } = expectList(html);
    for (const value of [event.eventType, event.severity, '미검토', targetId, event.source]) {
      expect(cards[0]).toContain(value);
    }
    expectClasses(cards[0].match(/<button\b[^>]*>검토/)?.[0], 'min-h-[36px]');
    expect(cards[1]).toContain('dismissed');
    expect(cards[1]).not.toContain('<button');
    expect(table.match(/>검토</g)).toHaveLength(1);
    expectPagination(html);
  });

  it('검토 양식을 선택한 카드 안과 해당 표 행 바로 다음에 표시한다', () => {
    const selected = { ...event, id: 'event-2', eventType: 'suspicious_claim' };
    const html = renderPage(React.createElement(SecurityEventList, {
      events: [event, selected, { ...event, id: 'event-3' }],
      reviewingId: selected.id,
      onReviewChange: vi.fn(),
    }));
    const { cards, table } = expectList(html);
    expect(cards).toHaveLength(3);
    expect(cards[0] + cards[2]).not.toContain('검토 노트');
    expect(cards[1]).toContain(selected.eventType);
    expect(cards[1]).toContain('취소');
    expect(cards[1]).toContain('검토 결정');
    expectFields(cards[1], 2);
    expectFields(table, 2);
    const rows = table.match(/<tr\b.*?<\/tr>/gs) ?? [];
    const selectedRow = rows.findIndex((row) => row.includes(selected.eventType));
    expect(selectedRow).toBeGreaterThan(0);
    expect(rows[selectedRow + 1]).toContain('검토 노트');
  });

  it('감사 로그의 카드에는 작업자, 대상과 사유 전문을, 표에는 축약 가능한 사유를 표시한다', () => {
    const log: AuditLog = {
      id: 'log1', action: 'operator_grant', result: 'success', operatorId,
      targetType: 'user', targetId, reasonCode: 'manual', reasonText, createdAt,
    };
    const html = renderPage(React.createElement(AuditLogs), [
      ['admin-audit-logs', '', 0], { logs: [log], total: 51 },
    ]);
    expectFields(html, 1);
    const { cards, table } = expectList(html);
    for (const value of [log.action, log.result, log.targetType, operatorId, targetId, reasonText, createdAt]) {
      expect(cards[0]).toContain(value);
    }
    expect(cards[0]).toContain('break-all');
    expect(cards[0]).toContain('break-words');
    expect(table).toContain('truncate');
    expect(table).toContain(reasonText);
    expectPagination(html);
  });
});

function renderOperators(role: 'admin' | 'operator', authProvider: 'local' | 'supabase' = 'local') {
  // 서버 렌더링에서는 로그인 효과가 실행되지 않으므로 인증 상태만 대체한다.
  vi.spyOn(auth, 'useAuth').mockReturnValue({
    isAuthenticated: true, isAdmin: role === 'admin', userId: operatorId,
    sessionKey: 7, role, authProvider, login: vi.fn(), logout: vi.fn(),
  });
  return renderPage(React.createElement(Operators), [
    ['operators', 7, operatorId], { operators: [operator] },
  ]);
}

describe('운영자 관리', () => {
  it('관리자는 카드와 표에서 역할을 변경할 수 있고 이메일 입력은 모바일 설정을 사용한다', () => {
    const html = renderOperators('admin');
    const { cards, table } = expectList(html);
    for (const view of [cards[0], table]) {
      expect(view).toContain(operator.nickname);
      expect(view).toContain(operator.email);
      expect(view).toContain(operator.status);
      expectClasses(view.match(/<button\b[^>]*>역할 변경/)?.[0], 'min-h-[36px]');
    }
    expectFields(html, 4);
    const email = html.match(/<input\b[^>]*type="email"[^>]*>/)?.[0];
    expect(email).toMatch(/inputmode="email"/i);
    expect(email).toMatch(/autocomplete="email"/i);
    expect(email).toMatch(/autocapitalize="none"/i);
    expect(email).toMatch(/autocorrect="off"/i);
    expect(html).not.toMatch(/<fieldset\b[^>]*disabled/);
  });

  it('Supabase에서는 계정 생성만 비활성화하고 운영자 목록은 표시한다', () => {
    const html = renderOperators('admin', 'supabase');
    expect(html).toMatch(/<fieldset\b[^>]*disabled/);
    expect(html).toContain('role="alert"');
    expect(html).toContain('AUTH_PROVIDER=supabase');
    expectList(html);
    expect(html).toContain(operator.email);
  });

  it('관리자가 아니면 쿼리 캐시에 데이터가 있어도 목록과 입력 양식을 노출하지 않는다', () => {
    const html = renderOperators('operator');
    expect(html).toContain('role="alert"');
    expect(html).toContain('접근 권한 없음');
    expect(html).not.toContain(operator.email);
    expect(html).not.toMatch(/<(?:form|article|table|button)\b/);
  });
});
