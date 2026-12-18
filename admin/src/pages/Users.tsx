import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { listUsers } from '../api';

function RoleBadge({ role }: { role: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${
      role === 'admin' ? 'bg-purple-100 text-purple-700' :
      role === 'operator' ? 'bg-blue-100 text-blue-700' :
      'bg-gray-100 text-gray-600'
    }`}>
      {role}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${
      status === 'active' ? 'bg-green-100 text-green-700' :
      status === 'suspended' ? 'bg-red-100 text-red-700' :
      'bg-gray-100 text-gray-600'
    }`}>
      {status}
    </span>
  );
}

const paginationButton = 'min-h-[44px] px-4 py-2 border border-gray-300 bg-white rounded-lg text-sm font-medium disabled:opacity-50 whitespace-nowrap';

export default function Users() {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(0);
  const limit = 20;

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin-users', search, statusFilter, page],
    queryFn: () => listUsers({ limit, offset: page * limit, search: search || undefined, status: statusFilter || undefined }),
  });

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(0);
  };

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">🔍 사용자 검색</h2>

      <form onSubmit={handleSearch} className="flex flex-col sm:flex-row gap-2.5 sm:gap-3 mb-5 sm:mb-6">
        <input
          type="text"
          aria-label="이메일 또는 닉네임 검색"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(0); }}
          placeholder="이메일 또는 닉네임 검색..."
          className="w-full min-w-0 sm:flex-1 min-h-[44px] text-base sm:text-sm px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
        />
        <div className="flex gap-2.5 sm:contents">
          <select
            aria-label="사용자 상태"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setPage(0); }}
            className="min-w-0 flex-1 sm:flex-none min-h-[44px] text-base sm:text-sm px-3 py-2 border border-gray-300 bg-white rounded-lg"
          >
            <option value="">전체 상태</option>
            <option value="active">활성</option>
            <option value="suspended">정지</option>
            <option value="disabled">비활성</option>
          </select>
          <button
            type="submit"
            className="w-full sm:w-auto flex-1 sm:flex-none min-h-[44px] text-base sm:text-sm px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg transition-colors"
          >
            검색
          </button>
        </div>
      </form>

      {isLoading && <p className="text-gray-400">로딩 중...</p>}
      {error && <p className="text-red-500 break-words">{error.message}</p>}

      {data && (
        <>
          <p className="text-sm text-gray-500 mb-3">총 {data.total}명</p>
          <div className="md:hidden space-y-3">
            {data.users.length === 0 && <p className="py-8 text-center text-sm text-gray-400">검색 결과가 없습니다</p>}
            {data.users.map((user) => (
              <Link
                key={user.id}
                to={`/users/${user.id}`}
                className="block bg-white rounded-xl shadow-sm border border-gray-200 p-4 space-y-2.5 hover:border-indigo-300 focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 font-semibold break-words">{user.nickname}</p>
                  <span className="shrink-0 text-sm text-indigo-600 font-medium">상세 →</span>
                </div>
                <p className="text-sm text-gray-600 break-all">{user.email}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <RoleBadge role={user.role} />
                  <StatusBadge status={user.status} />
                  <span className="ml-auto text-xs text-gray-500">가입일 {new Date(user.createdAt).toLocaleDateString()}</span>
                </div>
              </Link>
            ))}
          </div>

          <div className="hidden md:block bg-white rounded-xl shadow-sm border border-gray-200 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 whitespace-nowrap">
                <tr>
                  <th className="text-left py-3 px-4 font-medium text-gray-500">닉네임</th>
                  <th className="text-left py-3 px-4 font-medium text-gray-500">이메일</th>
                  <th className="text-left py-3 px-4 font-medium text-gray-500">역할</th>
                  <th className="text-left py-3 px-4 font-medium text-gray-500">상태</th>
                  <th className="text-left py-3 px-4 font-medium text-gray-500">가입일</th>
                  <th aria-label="상세" className="py-3 px-4" />
                </tr>
              </thead>
              <tbody>
                {data.users.length === 0 ? (
                  <tr><td colSpan={6} className="py-8 text-center text-gray-400">검색 결과가 없습니다</td></tr>
                ) : (
                  data.users.map((user) => (
                    <tr key={user.id} className="even:bg-gray-50">
                      <td className="py-3 px-4 font-medium min-w-28 max-w-xs break-words">{user.nickname}</td>
                      <td className="py-3 px-4 text-gray-600 min-w-48 max-w-sm break-words">{user.email}</td>
                      <td className="py-3 px-4"><RoleBadge role={user.role} /></td>
                      <td className="py-3 px-4"><StatusBadge status={user.status} /></td>
                      <td className="py-3 px-4 text-gray-500 text-xs whitespace-nowrap">{new Date(user.createdAt).toLocaleDateString()}</td>
                      <td className="px-4 whitespace-nowrap">
                        <Link
                          to={`/users/${user.id}`}
                          className="inline-flex items-center min-h-[44px] text-indigo-600 hover:text-indigo-800 text-sm font-medium"
                        >
                          상세 →
                        </Link>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {data.total > limit && (
            <div className="flex items-center justify-center gap-2 mt-4">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0}
                className={paginationButton}
              >
                ← 이전
              </button>
              <span className="text-sm text-gray-500">
                {page + 1} / {Math.ceil(data.total / limit)}
              </span>
              <button
                type="button"
                onClick={() => setPage((p) => p + 1)}
                disabled={(page + 1) * limit >= data.total}
                className={paginationButton}
              >
                다음 →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
