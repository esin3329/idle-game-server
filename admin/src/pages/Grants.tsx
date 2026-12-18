import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { listUsers, createGrant, listGrants } from '../api';

const fieldClass = 'w-full min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm min-h-[44px] focus:ring-2 focus:ring-indigo-500 outline-none';
const pageButtonClass = 'min-h-[44px] px-4 py-2 border border-gray-300 bg-white rounded-lg text-sm font-medium disabled:opacity-50';

export function GrantForm({ targetId }: { targetId: string }) {
  const queryClient = useQueryClient();
  const [resourceCode, setResourceCode] = useState('electricity');
  const [amount, setAmount] = useState(0);
  const [reasonText, setReasonText] = useState('');

  const grantMutation = useMutation({
    mutationFn: () => createGrant(targetId, 'currency', resourceCode, amount, reasonText),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-grants'] });
      setAmount(0);
      setReasonText('');
    },
  });

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
        <label>
          <span className="block text-xs text-gray-500 mb-1">재화 유형</span>
          <select value={resourceCode} onChange={(e) => setResourceCode(e.target.value)} className={fieldClass}>
            <option value="electricity">⚡ 전기</option>
            <option value="scrap">🔩 스크랩</option>
          </select>
        </label>
        <label>
          <span className="block text-xs text-gray-500 mb-1">수량</span>
          <input
            type="number"
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(Number(e.target.value))}
            placeholder="0"
            className={fieldClass}
          />
        </label>
        <label>
          <span className="block text-xs text-gray-500 mb-1">사유 (5자 이상)</span>
          <input
            type="text"
            value={reasonText}
            onChange={(e) => setReasonText(e.target.value)}
            placeholder="지급 사유..."
            className={fieldClass}
          />
        </label>
      </div>
      <button
        onClick={() => grantMutation.mutate()}
        disabled={!reasonText || reasonText.length < 5 || amount <= 0 || grantMutation.isPending}
        className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm break-words transition-colors disabled:opacity-50"
      >
        {grantMutation.isPending ? '처리 중...' : `${resourceCode === 'electricity' ? '⚡' : '🔩'} ${amount.toLocaleString()} 지급`}
      </button>
    </>
  );
}

export default function Grants() {
  const [targetId, setTargetId] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(0);

  const { data: userResults } = useQuery({
    queryKey: ['admin-users-search', searchTerm],
    queryFn: () => listUsers({ search: searchTerm, limit: 10 }),
    enabled: searchTerm.length >= 2,
  });

  const { data: grantsData, isLoading } = useQuery({
    queryKey: ['admin-grants', page],
    queryFn: () => listGrants({ limit: 20, offset: page * 20 }),
  });
  const grants = grantsData?.grants ?? [];

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">💰 재화 지급</h2>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-4 sm:mb-6">
        <h3 className="text-sm font-semibold mb-3">새 지급</h3>
        <div className="mb-3">
          <p className="block text-xs text-gray-500 mb-1">대상 사용자</p>
          {!targetId ? (
            <>
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                aria-label="대상 사용자 검색"
                placeholder="사용자 검색..."
                className={fieldClass}
              />
              {searchTerm.length >= 2 && userResults && (
                <div className="border border-gray-200 rounded-lg max-h-40 overflow-y-auto mt-1">
                  {userResults.users.length === 0 ? (
                    <p className="p-2 text-sm text-gray-400">검색 결과 없음</p>
                  ) : (
                    userResults.users.map((u) => (
                      <button
                        key={u.id}
                        onClick={() => { setTargetId(u.id); setSearchTerm(''); }}
                        className="w-full text-left flex flex-col sm:flex-row sm:items-center sm:gap-2 py-2.5 px-3 min-h-[44px] hover:bg-gray-50 text-base sm:text-sm border-b border-gray-100 last:border-0"
                      >
                        <span className="min-w-0 break-words font-medium">{u.nickname}</span>
                        <span className="min-w-0 break-all text-gray-500">{u.email}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-gray-50 rounded-lg">
              <p className="break-all text-sm font-mono">{targetId}</p>
              <button
                onClick={() => setTargetId('')}
                className="min-h-[36px] px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50"
              >
                변경
              </button>
            </div>
          )}
        </div>
        {targetId && <GrantForm targetId={targetId} />}
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
        <h3 className="text-sm font-semibold mb-3">지급 내역</h3>
        {isLoading ? (
          <p className="text-sm text-gray-400">로딩 중...</p>
        ) : grants.length === 0 ? (
          <p className="py-8 text-center text-sm text-gray-400">지급 내역이 없습니다</p>
        ) : (
          <>
            <div className="md:hidden space-y-2.5">
              {grants.map((g) => (
                <article key={g.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="break-all text-sm font-medium">{g.resourceCode}</span>
                    <strong className="break-all text-lg tabular-nums text-indigo-700">{g.amount.toLocaleString()}</strong>
                  </div>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
                    <dt className="text-gray-500">대상</dt>
                    <dd className="break-all font-mono">{g.targetUserId || '-'}</dd>
                    <dt className="text-gray-500">작업자</dt>
                    <dd className="break-all font-mono">{g.operatorId || '-'}</dd>
                  </dl>
                  <p className="break-words text-sm">{g.reasonText || '-'}</p>
                  <time className="block text-xs text-gray-500" dateTime={g.createdAt}>{new Date(g.createdAt).toLocaleString()}</time>
                </article>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 whitespace-nowrap">
                    <th className="text-left py-2 px-3 text-gray-500">시간</th>
                    <th className="text-left py-2 px-3 text-gray-500">대상</th>
                    <th className="text-left py-2 px-3 text-gray-500">작업자</th>
                    <th className="text-left py-2 px-3 text-gray-500">재화</th>
                    <th className="text-right py-2 px-3 text-gray-500">수량</th>
                    <th className="text-left py-2 px-3 text-gray-500">사유</th>
                  </tr>
                </thead>
                <tbody>
                  {grants.map((g, i) => (
                    <tr key={g.id} className={i % 2 === 0 ? '' : 'bg-gray-50'}>
                      <td className="py-2 px-3 whitespace-nowrap text-xs text-gray-500">{new Date(g.createdAt).toLocaleString()}</td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono text-xs" title={g.targetUserId}>{g.targetUserId ? `${g.targetUserId.slice(0, 8)}...` : '-'}</td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono text-xs" title={g.operatorId}>{g.operatorId ? `${g.operatorId.slice(0, 8)}...` : '-'}</td>
                      <td className="py-2 px-3 whitespace-nowrap">{g.resourceCode}</td>
                      <td className="py-2 px-3 whitespace-nowrap text-right font-medium">{g.amount.toLocaleString()}</td>
                      <td className="py-2 px-3 text-gray-500 max-w-[200px] truncate" title={g.reasonText}>{g.reasonText || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {grantsData && grantsData.total > 20 && (
          <div className="flex items-center justify-center gap-2 mt-4">
            <button onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0} className={pageButtonClass}>← 이전</button>
            <span className="text-sm text-gray-500">{page + 1} / {Math.ceil(grantsData.total / 20)}</span>
            <button onClick={() => setPage((p) => p + 1)} disabled={(page + 1) * 20 >= grantsData.total} className={pageButtonClass}>다음 →</button>
          </div>
        )}
      </div>
    </div>
  );
}
