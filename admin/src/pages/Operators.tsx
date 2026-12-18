import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { listOperators, createOperator, updateOperatorRole, ApiError } from '../api';
import { useAuth } from '../context/AuthContext';
import type { Operator } from '../types';

type OperatorRole = 'operator' | 'admin';

const MIN_PASSWORD_LENGTH = 8;
const fieldClass = 'w-full min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm min-h-[44px] focus:ring-2 focus:ring-indigo-500 outline-none';

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 403: return `권한이 없습니다. (${err.message})`;
      case 409: return `요청이 충돌했습니다. (${err.message})`;
      case 400: return `입력값이 올바르지 않습니다. (${err.message})`;
      default: return `${err.message} (HTTP ${err.status})`;
    }
  }
  return err instanceof Error ? err.message : '알 수 없는 오류가 발생했습니다.';
}

function ErrorBanner({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="mb-4 px-4 py-3 break-words bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
      {errorMessage(error)}
    </div>
  );
}

function RoleBadge({ role }: { role: string }) {
  const admin = role === 'admin' || role === 'administrator';
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${admin ? 'bg-indigo-100 text-indigo-700' : 'bg-gray-100 text-gray-600'}`}>
      {role}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${status === 'active' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
      {status}
    </span>
  );
}

type RoleDraft = {
  originalRole: string;
  role: OperatorRole | '';
  reason: string;
  error?: unknown;
};

type RoleUpdate = { id: string; role: OperatorRole; reason: string };
const roleMutationKey = ['operator-role'];

// 카드와 표는 동시에 마운트되므로 초안과 요청 상태를 운영자 ID별로 공유한다.
export function useRoleChanges(operators: Operator[]) {
  const client = useQueryClient();
  const [drafts, setDrafts] = useState(() => new Map<string, RoleDraft>());

  useEffect(() => {
    setDrafts((current) => {
      if (!current.size) return current;
      const next = new Map<string, RoleDraft>();
      for (const op of operators) {
        const draft = current.get(op.id);
        if (draft?.originalRole === op.role) next.set(op.id, draft);
      }
      return next.size === current.size ? current : next;
    });
  }, [operators]);

  function setDraft(id: string, draft?: RoleDraft) {
    setDrafts((current) => {
      const next = new Map(current);
      if (draft) next.set(id, draft);
      else next.delete(id);
      return next;
    });
  }

  const pendingIds = useMutationState({
    filters: { mutationKey: roleMutationKey, status: 'pending' },
    select: ({ state }) => (state.variables as RoleUpdate).id,
  });
  const mutation = useMutation({
    mutationKey: roleMutationKey,
    mutationFn: ({ id, role, reason }: RoleUpdate) => updateOperatorRole(id, role, reason),
    onSuccess: async (_, { id }) => {
      await client.invalidateQueries({ queryKey: ['operators'] });
      setDraft(id);
    },
    onError: (error, { id }) => {
      setDrafts((current) => {
        const draft = current.get(id);
        return draft ? new Map(current).set(id, { ...draft, error }) : current;
      });
    },
  });

  // React가 버튼을 비활성화하기 전 연속 클릭도 요청 캐시에서 즉시 차단한다.
  function isSaving(id: string) {
    return client.isMutating({
      mutationKey: roleMutationKey,
      predicate: ({ state }) => (state.variables as RoleUpdate).id === id,
    }) > 0;
  }

  return {
    drafts,
    pendingIds,
    edit(id: string, draft?: RoleDraft) {
      if (!isSaving(id)) setDraft(id, draft);
    },
    submit(update: RoleUpdate) {
      if (!isSaving(update.id)) mutation.mutate(update);
    },
  };
}

function RoleChangeForm({
  operator,
  activeAdminCount,
  isSelf,
  changes,
}: {
  operator: Operator;
  activeAdminCount: number;
  isSelf: boolean;
  changes: ReturnType<typeof useRoleChanges>;
}) {
  const { id } = operator;
  const draft = changes.drafts.get(id);
  const isPending = changes.pendingIds.includes(id);
  // 현재 역할이 operator/admin이면 그대로 선택해 두고, 그 외 특수 역할은 명시적으로 고르게 한다.
  const currentRole = operator.role === 'operator' || operator.role === 'admin' ? operator.role : '';

  if (!draft || draft.originalRole !== operator.role) {
    return (
      <button
        onClick={() => changes.edit(id, { originalRole: operator.role, role: currentRole, reason: '' })}
        disabled={isPending}
        className="min-h-[36px] px-3 py-1.5 whitespace-nowrap rounded-lg bg-indigo-50 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
      >
        역할 변경
      </button>
    );
  }

  const { role, reason } = draft;
  const targetIsActiveAdmin = operator.status === 'active' && (operator.role === 'admin' || operator.role === 'administrator');
  const lastAdminDemotion = targetIsActiveAdmin && role === 'operator' && activeAdminCount <= 1;
  const changed = role !== '' && role !== operator.role;
  const canSubmit = changed && reason.trim().length >= 1 && !lastAdminDemotion && !isPending;

  return (
    <div className="w-full md:min-w-[240px] space-y-2">
      <ErrorBanner error={isPending ? null : draft.error} />
      {lastAdminDemotion && (
        <p role="alert" className="text-xs text-red-600">마지막 활성 관리자는 강등할 수 없습니다.</p>
      )}
      {isSelf && (
        <p role="alert" className="text-xs text-yellow-700">
          본인 계정입니다. 역할을 변경하면 본인 권한이 즉시 달라질 수 있습니다.
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        <select
          value={role}
          onChange={(e) => changes.edit(id, { ...draft, role: e.target.value as OperatorRole | '', error: null })}
          disabled={isPending}
          aria-label="변경할 역할"
          className="w-full sm:w-auto px-2 py-1 border border-gray-300 rounded-lg min-h-[44px] md:min-h-[36px] text-base md:text-xs focus:ring-2 focus:ring-indigo-500 outline-none"
        >
          {currentRole === '' && <option value="">선택</option>}
          <option value="operator">operator</option>
          <option value="admin">admin</option>
        </select>
        <input
          type="text"
          value={reason}
          onChange={(e) => changes.edit(id, { ...draft, reason: e.target.value, error: null })}
          disabled={isPending}
          placeholder="변경 사유 (필수)"
          aria-label="변경 사유"
          className="min-w-0 sm:flex-1 px-2 py-1 border border-gray-300 rounded-lg min-h-[44px] md:min-h-[36px] text-base md:text-xs focus:ring-2 focus:ring-indigo-500 outline-none"
        />
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => { if (canSubmit) changes.submit({ id, role, reason: reason.trim() }); }}
          disabled={!canSubmit}
          className="min-h-[36px] px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs transition-colors disabled:opacity-50"
        >
          {isPending ? '처리 중...' : '적용'}
        </button>
        <button
          onClick={() => changes.edit(id)}
          disabled={isPending}
          className="min-h-[36px] px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50"
        >
          취소
        </button>
      </div>
    </div>
  );
}

function CreateOperatorForm({ disabled }: { disabled: boolean }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [nickname, setNickname] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<OperatorRole>('operator');

  const mutation = useMutation({
    mutationFn: () => createOperator({ email: email.trim(), nickname: nickname.trim(), password, role }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['operators'] });
      setEmail('');
      setNickname('');
      setPassword('');
      setRole('operator');
    },
  });

  const passwordTooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const valid = email.trim() !== '' && nickname.trim() !== '' && password.length >= MIN_PASSWORD_LENGTH;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!disabled && valid && !mutation.isPending) mutation.mutate();
  };

  return (
    <form onSubmit={submit} className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-4 sm:mb-6">
      <h3 className="text-sm font-semibold mb-3">운영자 추가</h3>
      <ErrorBanner error={mutation.error} />
      {disabled && (
        <div role="alert" className="mb-4 px-4 py-3 break-words bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-lg text-sm">
          AUTH_PROVIDER=supabase 모드에서는 관리자 UI의 새 운영자 계정 생성이 지원되지 않습니다.
        </div>
      )}
      {mutation.isSuccess && (
        <div role="status" className="mb-4 px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm">
          운영자가 추가되었습니다.
        </div>
      )}
      <fieldset disabled={disabled} className="contents">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
          <label>
            <span className="block text-xs text-gray-500 mb-1">이메일</span>
            <input
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              autoCorrect="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={fieldClass}
            />
          </label>
          <label>
            <span className="block text-xs text-gray-500 mb-1">닉네임</span>
            <input
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              className={fieldClass}
            />
          </label>
          <label>
            <span className="block text-xs text-gray-500 mb-1">비밀번호 ({MIN_PASSWORD_LENGTH}자 이상)</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              className={fieldClass}
            />
            {passwordTooShort && (
              <span className="block text-xs text-red-600 mt-1">비밀번호는 {MIN_PASSWORD_LENGTH}자 이상이어야 합니다.</span>
            )}
          </label>
          <label>
            <span className="block text-xs text-gray-500 mb-1">역할</span>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as OperatorRole)}
              className={fieldClass}
            >
              <option value="operator">operator</option>
              <option value="admin">admin</option>
            </select>
          </label>
        </div>
        <button
          type="submit"
          disabled={!valid || mutation.isPending}
          className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm transition-colors disabled:opacity-50"
        >
          {mutation.isPending ? '처리 중...' : '운영자 추가'}
        </button>
      </fieldset>
    </form>
  );
}

export function OperatorList({
  operators,
  userId,
  changes,
}: {
  operators: Operator[];
  userId: string | null;
  changes: ReturnType<typeof useRoleChanges>;
}) {
  const activeAdminCount = operators.filter(
    (op) => op.status === 'active' && (op.role === 'admin' || op.role === 'administrator'),
  ).length;

  const roleForm = (op: Operator) => (
    <RoleChangeForm
      key={`${op.id}:${op.role}`}
      operator={op}
      activeAdminCount={activeAdminCount}
      isSelf={userId !== null && op.id === userId}
      changes={changes}
    />
  );

  return (
    <>
      <div className="md:hidden space-y-2.5">
        {operators.map((op) => (
          <article key={op.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3.5 space-y-2">
            <div>
              <h4 className="break-words text-sm font-semibold">{op.nickname}</h4>
              <p className="break-all text-sm text-gray-600">{op.email}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <RoleBadge role={op.role} />
              <StatusBadge status={op.status} />
            </div>
            <p className="text-xs text-gray-500">생성일 {new Date(op.createdAt).toLocaleString()}</p>
            {roleForm(op)}
          </article>
        ))}
      </div>
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 whitespace-nowrap">
              <th className="text-left py-2 px-3 text-gray-500">이메일</th>
              <th className="text-left py-2 px-3 text-gray-500">닉네임</th>
              <th className="text-left py-2 px-3 text-gray-500">역할</th>
              <th className="text-left py-2 px-3 text-gray-500">상태</th>
              <th className="text-left py-2 px-3 text-gray-500">생성일</th>
              <th className="text-left py-2 px-3 text-gray-500">역할 변경</th>
            </tr>
          </thead>
          <tbody>
            {operators.map((op, i) => (
              <tr key={op.id} className={i % 2 === 0 ? '' : 'bg-gray-50'}>
                <td className="py-2 px-3 min-w-[150px] max-w-[280px] break-all">{op.email}</td>
                <td className="py-2 px-3 min-w-[90px] max-w-[180px] break-words">{op.nickname}</td>
                <td className="py-2 px-3 whitespace-nowrap"><RoleBadge role={op.role} /></td>
                <td className="py-2 px-3 whitespace-nowrap"><StatusBadge status={op.status} /></td>
                <td className="py-2 px-3 whitespace-nowrap text-xs text-gray-500">{new Date(op.createdAt).toLocaleString()}</td>
                <td className="py-2 px-3">
                  {roleForm(op)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

const emptyOperators: Operator[] = [];

export default function Operators() {
  const { isAuthenticated, isAdmin, userId, authProvider, sessionKey } = useAuth();
  // 세션/계정 전환 시 이전 계정의 캐시가 보이지 않도록 키를 격리한다.
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['operators', sessionKey, userId],
    queryFn: listOperators,
    enabled: isAuthenticated && isAdmin,
  });

  // 오류나 권한 전환 시 이전 목록과 초안이 노출되지 않게 한다.
  const operators = isAdmin && !isError ? (data?.operators ?? emptyOperators) : emptyOperators;
  const changes = useRoleChanges(operators);

  if (!isAdmin) {
    return (
      <div>
        <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">🛡️ 운영자 관리</h2>
        <div role="alert" className="p-4 sm:p-5 break-words bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-lg text-sm">
          접근 권한 없음: 운영자 목록 조회 및 관리는 admin/administrator 권한 전용입니다.
        </div>
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">🛡️ 운영자 관리</h2>

      <div className="mb-4 p-4 sm:p-5 break-words bg-blue-50 border border-blue-200 text-blue-800 rounded-lg text-sm">
        비밀번호 변경은 관리자 웹 UI에서 지원하지 않습니다. 서버 운영 담당자가 계정 역할·상태를 유지하는 전용 비밀번호 재설정 절차(npm run db:reset-operator-password)로 처리해야 합니다.
      </div>

      <CreateOperatorForm disabled={authProvider === 'supabase'} />

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
        <h3 className="text-sm font-semibold mb-3">운영자 목록</h3>
        <ErrorBanner error={isError ? error : null} />
        {isLoading ? (
          <p className="text-sm text-gray-400 py-4 text-center">불러오는 중...</p>
        ) : operators.length === 0 && !isError ? (
          <p className="text-sm text-gray-400 py-4 text-center">운영자가 없습니다</p>
        ) : (
          <OperatorList operators={operators} userId={userId} changes={changes} />
        )}
      </div>
    </div>
  );
}
