import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { listUsers, createSanction, revokeSanction, getUserSanctions } from '../api';
import type { Sanction } from '../types';

const fieldClass = 'w-full min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm min-h-[44px] focus:ring-2 focus:ring-indigo-500 outline-none';

export default function Sanctions() {
  const [targetId, setTargetId] = useState('');
  const [searchTerm, setSearchTerm] = useState('');

  const { data: userResults } = useQuery({
    queryKey: ['admin-users-search', searchTerm],
    queryFn: () => listUsers({ search: searchTerm, limit: 10 }),
    enabled: searchTerm.length >= 2,
  });

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">🚫 계정 제재</h2>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-4 sm:mb-6">
        <h3 className="text-sm font-semibold mb-3">대상 사용자</h3>
        {!targetId ? (
          <>
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              aria-label="대상 사용자 검색"
              placeholder="사용자 이메일/닉네임 검색..."
              className={fieldClass}
            />
            {searchTerm.length >= 2 && userResults && (
              <div className="mt-2 border border-gray-200 rounded-lg max-h-48 overflow-y-auto">
                {userResults.users.length === 0 ? (
                  <p className="p-3 text-sm text-gray-400">검색 결과가 없습니다</p>
                ) : (
                  userResults.users.map((u) => (
                    <button
                      key={u.id}
                      onClick={() => { setTargetId(u.id); setSearchTerm(''); }}
                      className="w-full text-left min-h-[44px] py-2.5 px-3 flex flex-wrap items-center gap-x-2 gap-y-1 hover:bg-gray-50 text-sm border-b border-gray-100 last:border-0"
                    >
                      <span className="min-w-0 break-words font-medium">{u.nickname}</span>
                      <span className="break-all text-gray-500">{u.email}</span>
                      <span className={`px-1.5 py-0.5 rounded text-xs ${
                        u.status === 'active' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                      }`}>{u.status}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 text-sm">
              대상: <span className="break-all font-mono font-medium">{targetId}</span>
            </p>
            <button
              onClick={() => setTargetId('')}
              className="min-h-[36px] px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50"
            >
              변경
            </button>
          </div>
        )}
      </div>

      {targetId && <UserSanctions targetId={targetId} />}
    </div>
  );
}

function SanctionStatus({ status }: { status: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${
      status === 'active' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-600'
    }`}>{status}</span>
  );
}

export function UserSanctions({ targetId }: { targetId: string }) {
  const queryClient = useQueryClient();
  const [sanctionType, setSanctionType] = useState('suspension');
  const [reasonText, setReasonText] = useState('');
  const [expiresAt, setExpiresAt] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['admin-sanctions-user', targetId],
    queryFn: () => getUserSanctions(targetId),
  });
  const sanctions = data?.sanctions ?? [];

  const sanctionMutation = useMutation({
    mutationFn: () => createSanction(targetId, sanctionType, reasonText, expiresAt || undefined),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-sanctions-user', targetId] });
      setReasonText('');
      setExpiresAt('');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: ({ sId, reason }: { sId: string; reason: string }) => revokeSanction(targetId, sId, reason),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-sanctions-user', targetId] }),
  });

  const revokeButton = (s: Sanction) => s.status === 'active' && (
    <button
      onClick={() => revokeMutation.mutate({ sId: s.id, reason: '관리자 철회' })}
      disabled={revokeMutation.isPending}
      className="min-h-[36px] px-3 py-1.5 rounded-lg bg-indigo-50 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
    >
      철회
    </button>
  );

  return (
    <>
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-4 sm:mb-6">
        <h3 className="text-sm font-semibold mb-3">새 제재</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
          <label>
            <span className="block text-xs text-gray-500 mb-1">제재 유형</span>
            <select value={sanctionType} onChange={(e) => setSanctionType(e.target.value)} className={fieldClass}>
              <option value="suspension">계정 정지</option>
              <option value="battle_restriction">전투 제한</option>
              <option value="reward_restriction">보상 제한</option>
            </select>
          </label>
          <label>
            <span className="block text-xs text-gray-500 mb-1">만료일 (선택)</span>
            <input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} className={fieldClass} />
          </label>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={reasonText}
            onChange={(e) => setReasonText(e.target.value)}
            aria-label="제재 사유"
            placeholder="제재 사유 (5자 이상)..."
            className={`${fieldClass} sm:flex-1`}
          />
          <button
            onClick={() => sanctionMutation.mutate()}
            disabled={!reasonText || reasonText.length < 5 || sanctionMutation.isPending}
            className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm transition-colors disabled:opacity-50"
          >
            {sanctionMutation.isPending ? '처리 중...' : '제재 추가'}
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
        <h3 className="text-sm font-semibold mb-3">제재 내역</h3>
        {isLoading ? (
          <p className="text-sm text-gray-400 py-4 text-center">로딩 중...</p>
        ) : sanctions.length === 0 ? (
          <p className="text-sm text-gray-400 py-4 text-center">제재 내역이 없습니다</p>
        ) : (
          <>
            <div className="md:hidden space-y-2.5">
              {sanctions.map((s) => (
                <article key={s.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all px-2 py-0.5 bg-gray-100 rounded text-xs">{s.type}</span>
                    <SanctionStatus status={s.status} />
                  </div>
                  <p className="break-words text-sm">{s.reasonText}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-1 text-xs text-gray-500">
                      <p>생성 {new Date(s.createdAt).toLocaleString()}</p>
                      <p>만료 {s.expiresAt ? new Date(s.expiresAt).toLocaleDateString() : '-'}</p>
                    </div>
                    {revokeButton(s)}
                  </div>
                </article>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 whitespace-nowrap">
                    <th className="text-left py-2 px-3 text-gray-500">시간</th>
                    <th className="text-left py-2 px-3 text-gray-500">유형</th>
                    <th className="text-left py-2 px-3 text-gray-500">사유</th>
                    <th className="text-left py-2 px-3 text-gray-500">상태</th>
                    <th className="text-left py-2 px-3 text-gray-500">만료</th>
                    <th className="text-left py-2 px-3 text-gray-500">작업</th>
                  </tr>
                </thead>
                <tbody>
                  {sanctions.map((s, i) => (
                    <tr key={s.id} className={i % 2 === 0 ? '' : 'bg-gray-50'}>
                      <td className="py-2 px-3 whitespace-nowrap text-xs text-gray-500">{new Date(s.createdAt).toLocaleString()}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 bg-gray-100 rounded text-xs">{s.type}</span>
                      </td>
                      <td className="py-2 px-3 max-w-[200px] truncate" title={s.reasonText}>{s.reasonText}</td>
                      <td className="py-2 px-3 whitespace-nowrap"><SanctionStatus status={s.status} /></td>
                      <td className="py-2 px-3 whitespace-nowrap text-xs text-gray-500">
                        {s.expiresAt ? new Date(s.expiresAt).toLocaleDateString() : '-'}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">{revokeButton(s)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </>
  );
}
