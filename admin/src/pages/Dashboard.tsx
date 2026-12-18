import { useQuery } from '@tanstack/react-query';
import { listUsers, listGrants, listSecurityEvents, listAuditLogs } from '../api';

function StatCard({ title, value, subtitle, color }: {
  title: string; value: string | number; subtitle?: string; color: string;
}) {
  return (
    <div className={`p-4 sm:p-5 rounded-xl shadow-sm border min-w-0 ${color}`}>
      <p className="text-sm text-gray-500 font-medium">{title}</p>
      <p className="text-xl sm:text-2xl font-bold mt-1 break-words">{value}</p>
      {subtitle && <p className="text-xs text-gray-400 mt-1">{subtitle}</p>}
    </div>
  );
}

function RecentList<T extends { id: string }>({ items, columns, renderCard, renderCells }: {
  items: T[];
  columns: string[];
  renderCard: (item: T) => React.ReactNode;
  renderCells: (item: T) => React.ReactNode;
}) {
  if (items.length === 0) {
    return <p className="text-sm text-gray-400 py-4 text-center">데이터가 없습니다</p>;
  }
  return (
    <>
      <ul className="md:hidden space-y-2.5">
        {items.map((item) => (
          <li key={item.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3.5 space-y-2 text-sm break-words">
            {renderCard(item)}
          </li>
        ))}
      </ul>
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              {columns.map((col) => (
                <th key={col} className="text-left py-2 px-3 text-gray-500 font-medium whitespace-nowrap">{col}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} className="odd:bg-gray-50">{renderCells(item)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ResultBadge({ result }: { result: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${
      result === 'success' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
    }`}>
      {result}
    </span>
  );
}

export default function Dashboard() {
  const { data: userData } = useQuery({
    queryKey: ['admin-users-count'],
    queryFn: () => listUsers({ limit: 5 }),
  });

  const { data: grantData, isLoading: loadingGrants } = useQuery({
    queryKey: ['admin-grants-recent'],
    queryFn: () => listGrants({ limit: 10 }),
  });

  const { data: securityData } = useQuery({
    queryKey: ['admin-security-recent'],
    queryFn: () => listSecurityEvents({ limit: 5, severity: 'warn' }),
  });

  const { data: auditData, isLoading: loadingAudit } = useQuery({
    queryKey: ['admin-audit-recent'],
    queryFn: () => listAuditLogs({ limit: 10 }),
  });

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">📊 대시보드</h2>

      {/* Stats cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-6 sm:mb-8">
        <StatCard
          title="총 사용자"
          value={userData?.total ?? '...'}
          color="border-indigo-200 bg-indigo-50"
        />
        <StatCard
          title="최근 감사 로그"
          value={auditData?.logs?.length ?? '...'}
          subtitle="최근 10건"
          color="border-gray-200 bg-gray-50"
        />
        <StatCard
          title="보안 이벤트 (경고)"
          value={securityData?.events?.length ?? '...'}
          subtitle="미해결 경고"
          color="border-amber-200 bg-amber-50"
        />
        <StatCard
          title="최근 지급"
          value={grantData?.grants?.length ?? '...'}
          subtitle="최근 10건"
          color="border-green-200 bg-green-50"
        />
      </div>

      {/* Recent grants */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-6">
        <h3 className="text-base font-semibold mb-3">💰 최근 재화 지급 내역</h3>
        {loadingGrants ? (
          <p className="text-sm text-gray-400">로딩 중...</p>
        ) : (
          <RecentList
            items={grantData?.grants ?? []}
            columns={['시간', '대상', '유형', '수량', '사유']}
            renderCard={(grant) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 font-medium">{grant.resourceCode}</span>
                  <span className="min-w-0 font-semibold text-green-700">{grant.amount.toLocaleString()}</span>
                </div>
                <p className="text-xs text-gray-500">대상 <span className="font-mono break-all">{grant.targetUserId}</span></p>
                <p className="text-gray-700 break-words">{grant.reasonText}</p>
                <p className="text-xs text-gray-500">{new Date(grant.createdAt).toLocaleString()}</p>
              </>
            )}
            renderCells={(grant) => (
              <>
                <td className="py-2 px-3 text-xs text-gray-500 whitespace-nowrap">{new Date(grant.createdAt).toLocaleString()}</td>
                <td className="py-2 px-3 whitespace-nowrap" title={grant.targetUserId}>{grant.targetUserId?.slice(0, 8)}...</td>
                <td className="py-2 px-3 whitespace-nowrap">{grant.resourceCode}</td>
                <td className="py-2 px-3 font-medium whitespace-nowrap">{grant.amount.toLocaleString()}</td>
                <td className="py-2 px-3 text-gray-500 max-w-[200px] truncate" title={grant.reasonText}>{grant.reasonText}</td>
              </>
            )}
          />
        )}
      </div>

      {/* Recent audit logs */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
        <h3 className="text-base font-semibold mb-3">📋 최근 감사 로그</h3>
        {loadingAudit ? (
          <p className="text-sm text-gray-400">로딩 중...</p>
        ) : (
          <RecentList
            items={auditData?.logs ?? []}
            columns={['시간', '작업자', '액션', '대상', '결과']}
            renderCard={(log) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 font-medium">{log.action}</span>
                  <ResultBadge result={log.result} />
                </div>
                <p className="text-xs text-gray-500">작업자 <span className="font-mono break-all">{log.operatorId}</span></p>
                <p className="text-xs text-gray-500">대상 <span className="font-mono break-all">{log.targetId}</span></p>
                <p className="text-xs text-gray-500">{new Date(log.createdAt).toLocaleString()}</p>
              </>
            )}
            renderCells={(log) => (
              <>
                <td className="py-2 px-3 text-xs text-gray-500 whitespace-nowrap">{new Date(log.createdAt).toLocaleString()}</td>
                <td className="py-2 px-3 font-mono text-xs whitespace-nowrap" title={log.operatorId}>{log.operatorId?.slice(0, 8)}</td>
                <td className="py-2 px-3 whitespace-nowrap">
                  <span className="px-2 py-0.5 bg-gray-100 rounded text-xs font-medium">{log.action}</span>
                </td>
                <td className="py-2 px-3 font-mono text-xs whitespace-nowrap" title={log.targetId}>{log.targetId?.slice(0, 8)}...</td>
                <td className="py-2 px-3"><ResultBadge result={log.result} /></td>
              </>
            )}
          />
        )}
      </div>
    </div>
  );
}
