import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listAuditLogs } from '../api';

const pageButtonClass = 'min-h-[44px] px-4 py-2 border border-gray-300 bg-white rounded-lg text-sm font-medium disabled:opacity-50';

function ActionBadge({ action }: { action: string }) {
  return <span className="break-all px-2 py-0.5 bg-gray-100 rounded text-xs font-medium">{action}</span>;
}

function ResultBadge({ result }: { result: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${
      result === 'success' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
    }`}>{result}</span>
  );
}

export default function AuditLogs() {
  const [action, setAction] = useState('');
  const [page, setPage] = useState(0);

  const { data, isLoading } = useQuery({
    queryKey: ['admin-audit-logs', action, page],
    queryFn: () => listAuditLogs({
      limit: 50,
      offset: page * 50,
      action: action || undefined,
    }),
  });
  const logs = data?.logs ?? [];

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">📋 감사 로그</h2>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 mb-5 sm:mb-6">
        <select
          aria-label="액션"
          value={action}
          onChange={(e) => { setAction(e.target.value); setPage(0); }}
          className="w-full sm:w-auto text-base sm:text-sm min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 outline-none"
        >
          <option value="">전체 액션</option>
          <option value="user_suspended">계정 정지</option>
          <option value="user_unsuspended">정지 해제</option>
          <option value="operator_grant">재화 지급</option>
          <option value="operator_login">운영자 로그인</option>
          <option value="operator_created">운영자 생성</option>
          <option value="role_changed">역할 변경</option>
          <option value="security_event_reviewed">보안 검토</option>
          <option value="account.sanctioned">제재 생성</option>
          <option value="account.unsanctioned">제재 철회</option>
        </select>
        <span className="text-sm text-gray-500">
          {data ? `총 ${data.total}건` : ''}
        </span>
      </div>

      {isLoading ? (
        <p className="text-gray-400">로딩 중...</p>
      ) : logs.length === 0 ? (
        <p className="bg-white rounded-xl shadow-sm border border-gray-200 py-8 text-center text-sm text-gray-400">감사 로그가 없습니다</p>
      ) : (
        <>
          <div className="md:hidden space-y-3">
            {logs.map((log) => (
              <article key={log.id} className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <ActionBadge action={log.action} />
                  <ResultBadge result={log.result} />
                </div>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
                  <dt className="text-gray-500">작업자</dt>
                  <dd className="break-all font-mono">{log.operatorId || '-'}</dd>
                  <dt className="text-gray-500">대상 유형</dt>
                  <dd className="break-all">{log.targetType || '-'}</dd>
                  <dt className="text-gray-500">대상 ID</dt>
                  <dd className="break-all font-mono">{log.targetId || '-'}</dd>
                </dl>
                <p className="break-words text-sm">{log.reasonText || '-'}</p>
                <time className="block text-xs text-gray-500" dateTime={log.createdAt}>{new Date(log.createdAt).toLocaleString()}</time>
              </article>
            ))}
          </div>

          <div className="hidden md:block bg-white rounded-xl shadow-sm border border-gray-200 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr className="whitespace-nowrap">
                  <th className="text-left py-3 px-4 text-gray-500">시간</th>
                  <th className="text-left py-3 px-4 text-gray-500">작업자</th>
                  <th className="text-left py-3 px-4 text-gray-500">액션</th>
                  <th className="text-left py-3 px-4 text-gray-500">대상 유형</th>
                  <th className="text-left py-3 px-4 text-gray-500">대상 ID</th>
                  <th className="text-left py-3 px-4 text-gray-500">사유</th>
                  <th className="text-left py-3 px-4 text-gray-500">결과</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log, i) => (
                  <tr key={log.id} className={i % 2 === 0 ? '' : 'bg-gray-50'}>
                    <td className="py-3 px-4 whitespace-nowrap text-xs text-gray-500">{new Date(log.createdAt).toLocaleString()}</td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono text-xs" title={log.operatorId}>{log.operatorId ? `${log.operatorId.slice(0, 8)}...` : '-'}</td>
                    <td className="py-3 px-4 whitespace-nowrap"><ActionBadge action={log.action} /></td>
                    <td className="py-3 px-4 whitespace-nowrap text-xs text-gray-500">{log.targetType || '-'}</td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono text-xs" title={log.targetId}>{log.targetId ? `${log.targetId.slice(0, 12)}...` : '-'}</td>
                    <td className="py-3 px-4 max-w-[200px] truncate text-gray-500" title={log.reasonText}>{log.reasonText || '-'}</td>
                    <td className="py-3 px-4 whitespace-nowrap"><ResultBadge result={log.result} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {data && data.total > 50 && (
        <div className="flex items-center justify-center gap-2 mt-4">
          <button onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0} className={pageButtonClass}>← 이전</button>
          <span className="text-sm text-gray-500">{page + 1} / {Math.ceil(data.total / 50)}</span>
          <button onClick={() => setPage((p) => p + 1)} disabled={(page + 1) * 50 >= data.total} className={pageButtonClass}>다음 →</button>
        </div>
      )}
    </div>
  );
}
