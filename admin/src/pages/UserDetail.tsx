import { useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  getUserDetail, getUserWalletLedger, getUserItemLedger, getUserBattles,
  getUserSanctions, suspendUser, unsuspendUser, createSanction, revokeSanction,
  createGrant,
} from '../api';
import GameOpsAnalysis from '../components/GameOpsAnalysis';

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`whitespace-nowrap shrink-0 min-h-[44px] px-3.5 sm:px-4 py-2 text-sm font-medium rounded-lg transition-colors ${
        active ? 'bg-indigo-100 text-indigo-700' : 'text-gray-500 hover:bg-gray-100'
      }`}
    >
      {children}
    </button>
  );
}

type HistoryColumn<T> = {
  label: string;
  render: (item: T) => React.ReactNode;
  numeric?: boolean;
};

function HistoryList<T extends { id: string }>({ items, columns, emptyText = '기록이 없습니다' }: {
  items: T[] | undefined;
  columns: HistoryColumn<T>[];
  emptyText?: string;
}) {
  if (!items?.length) return <p className="text-sm text-gray-400">{emptyText}</p>;

  return (
    <>
      <div className="md:hidden space-y-2.5">
        {items.map((item) => (
          <dl key={item.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3.5 space-y-2 text-sm">
            {columns.map(({ label, render }) => {
              const value = render(item);
              return value != null && (
                <div key={label} className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-xs text-gray-500">{label}</dt>
                  <dd className="min-w-0 text-right break-words">{value}</dd>
                </div>
              );
            })}
          </dl>
        ))}
      </div>
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm whitespace-nowrap">
          <thead>
            <tr className="border-b border-gray-200">
              {columns.map(({ label, numeric }) => (
                <th key={label} className={`py-2 px-3 text-gray-500 ${numeric ? 'text-right' : 'text-left'}`}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} className="even:bg-gray-50">
                {columns.map(({ label, render, numeric }) => (
                  <td key={label} className={`py-2 px-3 ${numeric ? 'text-right' : ''}`}>{render(item)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Timestamp({ date }: { date: string }) {
  return <time className="text-xs text-gray-500" dateTime={date}>{new Date(date).toLocaleString()}</time>;
}

const inputClass = 'w-full min-w-0 text-base sm:text-sm min-h-[44px] px-3 py-2 border border-gray-300 bg-white rounded-lg';

export default function UserDetail() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'wallet' | 'sanctions' | 'items' | 'battles'>('wallet');

  // Action forms
  const [suspendReason, setSuspendReason] = useState('');
  const [sanctionType, setSanctionType] = useState('suspension');
  const [sanctionReason, setSanctionReason] = useState('');
  const [sanctionExpiry, setSanctionExpiry] = useState('');
  const [grantCode, setGrantCode] = useState('electricity');
  const [grantAmount, setGrantAmount] = useState(0);
  const [grantReason, setGrantReason] = useState('');

  const { data: user, isLoading } = useQuery({
    queryKey: ['admin-user', id],
    queryFn: () => getUserDetail(id!),
    enabled: !!id,
  });

  const { data: walletLedger } = useQuery({
    queryKey: ['admin-user-wallet', id],
    queryFn: () => getUserWalletLedger(id!),
    enabled: !!id && tab === 'wallet',
  });

  const { data: sanctions } = useQuery({
    queryKey: ['admin-user-sanctions', id],
    queryFn: () => getUserSanctions(id!),
    enabled: !!id && tab === 'sanctions',
  });

  const { data: items } = useQuery({
    queryKey: ['admin-user-items', id],
    queryFn: () => getUserItemLedger(id!),
    enabled: !!id && tab === 'items',
  });

  const { data: battles } = useQuery({
    queryKey: ['admin-user-battles', id],
    queryFn: () => getUserBattles(id!),
    enabled: !!id && tab === 'battles',
  });

  const suspendMutation = useMutation({
    mutationFn: () => suspendUser(id!, suspendReason),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['admin-user', id] }); setSuspendReason(''); },
  });

  const unsuspendMutation = useMutation({
    mutationFn: () => unsuspendUser(id!, '관리자 해제'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-user', id] }),
  });

  const sanctionMutation = useMutation({
    mutationFn: () => createSanction(id!, sanctionType, sanctionReason, sanctionExpiry || undefined),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-user-sanctions', id] });
      setSanctionReason('');
      setSanctionExpiry('');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: ({ sId, reason }: { sId: string; reason: string }) => revokeSanction(id!, sId, reason),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-user-sanctions', id] }),
  });

  const grantMutation = useMutation({
    mutationFn: () => createGrant(id!, 'currency', grantCode, grantAmount, grantReason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-user-wallet', id] });
      setGrantAmount(0);
      setGrantReason('');
    },
  });

  if (isLoading) return <p className="text-gray-400">로딩 중...</p>;
  if (!user) return <p className="text-red-500">사용자를 찾을 수 없습니다.</p>;

  return (
    <div>
      <Link to="/users" className="inline-flex items-center min-h-[36px] py-1 text-sm text-indigo-600 hover:text-indigo-800 mb-3 sm:mb-4">← 사용자 목록</Link>

      {/* User info header */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5 mb-6">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg sm:text-xl font-bold break-words">{user.nickname}</h2>
            <p className="text-sm text-gray-500 mt-1 break-words">{user.email}</p>
            <div className="flex flex-wrap gap-2 mt-2">
              <span className={`px-2 py-0.5 rounded text-xs font-medium ${
                user.role === 'admin' ? 'bg-purple-100 text-purple-700' :
                user.role === 'operator' ? 'bg-blue-100 text-blue-700' :
                'bg-gray-100 text-gray-600'
              }`}>{user.role}</span>
              <span className={`px-2 py-0.5 rounded text-xs font-medium ${
                user.status === 'active' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
              }`}>{user.status}</span>
            </div>
          </div>
          <div className="min-w-0 sm:text-right text-sm text-gray-500">
            <p>ID: <span className="font-mono break-all">{user.id}</span></p>
            {user.playerId && <p>Player: <span className="font-mono break-all">{user.playerId}</span></p>}
          </div>
        </div>

        {/* Wallet summary */}
        {user.wallet && (
          <div className="grid grid-cols-3 gap-2 sm:gap-4 mt-4 pt-4 border-t border-gray-100">
            <div className="text-center">
              <p className="text-xs text-gray-500">⚡ 전기</p>
              <p className="text-base sm:text-lg font-bold break-words">{user.wallet.electricity?.toLocaleString()}</p>
            </div>
            <div className="text-center">
              <p className="text-xs text-gray-500">🔩 스크랩</p>
              <p className="text-base sm:text-lg font-bold break-words">{user.wallet.scrap?.toLocaleString()}</p>
            </div>
            <div className="text-center">
              <p className="text-xs text-gray-500">💰 잔액</p>
              <p className="text-base sm:text-lg font-bold break-words">{user.wallet.balance?.toLocaleString()}</p>
            </div>
          </div>
        )}
      </div>

      {/* Quick actions */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
        {/* Suspend / Unsuspend */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
          <h3 className="text-sm font-semibold mb-3">🚫 계정 제재</h3>
          {user.status === 'suspended' ? (
            <button
              type="button"
              onClick={() => unsuspendMutation.mutate()}
              disabled={unsuspendMutation.isPending}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-lg text-sm transition-colors disabled:opacity-50"
            >
              정지 해제
            </button>
          ) : (
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                aria-label="정지 사유"
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
                placeholder="정지 사유..."
                className={`${inputClass} sm:flex-1`}
              />
              <button
                type="button"
                onClick={() => suspendMutation.mutate()}
                disabled={!suspendReason || suspendMutation.isPending}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm transition-colors disabled:opacity-50"
              >
                정지
              </button>
            </div>
          )}
        </div>

        {/* Grant */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
          <h3 className="text-sm font-semibold mb-3">💰 재화 지급</h3>
          <div className="flex flex-col sm:flex-row gap-2 mb-2">
            <select aria-label="지급 재화" value={grantCode} onChange={(e) => setGrantCode(e.target.value)} className={`${inputClass} sm:flex-1`}>
              <option value="electricity">⚡ 전기</option>
              <option value="scrap">🔩 스크랩</option>
            </select>
            <input
              type="number"
              inputMode="numeric"
              aria-label="지급 수량"
              value={grantAmount}
              onChange={(e) => setGrantAmount(Number(e.target.value))}
              placeholder="수량"
              className={`${inputClass} sm:flex-1`}
            />
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              aria-label="지급 사유"
              value={grantReason}
              onChange={(e) => setGrantReason(e.target.value)}
              placeholder="지급 사유 (5자 이상)..."
              className={`${inputClass} sm:flex-1`}
            />
            <button
              type="button"
              onClick={() => grantMutation.mutate()}
              disabled={!grantReason || grantReason.length < 5 || grantAmount <= 0 || grantMutation.isPending}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm transition-colors disabled:opacity-50"
            >
              지급
            </button>
          </div>
        </div>
      </div>

      <GameOpsAnalysis userId={id!} />

      {/* Tabs */}
      <div className="flex gap-2 mb-4 overflow-x-auto pb-1 -mx-1 px-1">
        <TabButton active={tab === 'wallet'} onClick={() => setTab('wallet')}>💰 재화 원장</TabButton>
        <TabButton active={tab === 'sanctions'} onClick={() => setTab('sanctions')}>🚫 제재 내역</TabButton>
        <TabButton active={tab === 'items'} onClick={() => setTab('items')}>📦 아이템 원장</TabButton>
        <TabButton active={tab === 'battles'} onClick={() => setTab('battles')}>⚔️ 전투 기록</TabButton>
      </div>

      {/* Tab content */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-5">
        {tab === 'wallet' && (
          <>
            <h3 className="text-sm font-semibold mb-3">재화 변동 기록</h3>
            <HistoryList
              items={walletLedger?.ledger}
              columns={[
                { label: '시간', render: (entry) => <Timestamp date={entry.createdAt} /> },
                { label: '재화', render: (entry) => entry.currency },
                {
                  label: '변동', numeric: true,
                  render: ({ amount }) => (
                    <span className={`font-medium ${amount >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                      {amount >= 0 ? '+' : ''}{amount.toLocaleString()}
                    </span>
                  ),
                },
                { label: '잔액', numeric: true, render: (entry) => entry.balanceAfter.toLocaleString() },
                { label: '출처', render: (entry) => <span className="text-gray-500">{entry.source}</span> },
              ]}
            />
          </>
        )}

        {tab === 'sanctions' && (
          <>
            <h3 className="text-sm font-semibold mb-3">제재 내역</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex gap-2.5 mb-4 p-3 bg-gray-50 rounded-lg">
              <select
                aria-label="제재 유형"
                value={sanctionType}
                onChange={(e) => setSanctionType(e.target.value)}
                className={`${inputClass} lg:w-auto`}
              >
                <option value="suspension">계정 정지</option>
                <option value="battle_restriction">전투 제한</option>
                <option value="reward_restriction">보상 제한</option>
              </select>
              <input
                type="text"
                aria-label="제재 사유"
                value={sanctionReason}
                onChange={(e) => setSanctionReason(e.target.value)}
                placeholder="제재 사유 (5자 이상)..."
                className={`${inputClass} lg:flex-1`}
              />
              <input
                type="date"
                aria-label="제재 만료일"
                value={sanctionExpiry}
                onChange={(e) => setSanctionExpiry(e.target.value)}
                className={`${inputClass} lg:w-auto`}
              />
              <button
                type="button"
                onClick={() => sanctionMutation.mutate()}
                disabled={sanctionReason.length < 5 || sanctionMutation.isPending}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm whitespace-nowrap disabled:opacity-50"
              >
                제재 추가
              </button>
            </div>
            <HistoryList
              items={sanctions?.sanctions}
              emptyText="제재 내역이 없습니다"
              columns={[
                { label: '시간', render: (sanction) => <Timestamp date={sanction.createdAt} /> },
                { label: '유형', render: (sanction) => sanction.type },
                {
                  label: '사유',
                  render: ({ reasonText }) => (
                    <span className="break-words md:block md:max-w-[200px] md:truncate" title={reasonText}>{reasonText}</span>
                  ),
                },
                {
                  label: '상태',
                  render: ({ status }) => (
                    <span className={`px-2 py-0.5 rounded text-xs font-medium ${
                      status === 'active' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-600'
                    }`}>{status}</span>
                  ),
                },
                {
                  label: '관리',
                  render: (sanction) => sanction.status === 'active' ? (
                    <button
                      type="button"
                      onClick={() => revokeMutation.mutate({ sId: sanction.id, reason: '관리자 철회' })}
                      disabled={revokeMutation.isPending}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-xs font-medium disabled:opacity-50"
                    >
                      철회
                    </button>
                  ) : null,
                },
              ]}
            />
          </>
        )}

        {tab === 'items' && (
          <>
            <h3 className="text-sm font-semibold mb-3">아이템 획득 기록</h3>
            <HistoryList
              items={items?.items}
              columns={[
                { label: '시간', render: (item) => <Timestamp date={item.createdAt} /> },
                { label: '유형', render: (item) => item.itemType },
                { label: '아이템', render: (item) => <span className="font-mono text-xs break-all">{item.itemId}</span> },
                { label: '수량', numeric: true, render: (item) => item.quantity },
                { label: '출처', render: (item) => <span className="text-gray-500">{item.source}</span> },
              ]}
            />
          </>
        )}

        {tab === 'battles' && (
          <>
            <h3 className="text-sm font-semibold mb-3">전투 기록</h3>
            <HistoryList
              items={battles?.battles}
              emptyText="전투 기록이 없습니다"
              columns={[
                { label: '시작', render: (battle) => <Timestamp date={battle.startTime} /> },
                {
                  label: '스테이지',
                  render: ({ stageId }) => (
                    <span className="font-mono text-xs break-all md:block md:max-w-[16ch] md:truncate" title={stageId}>{stageId}</span>
                  ),
                },
                {
                  label: '상태',
                  render: ({ status }) => (
                    <span className={`px-2 py-0.5 rounded text-xs font-medium ${
                      status === 'completed' ? 'bg-green-100 text-green-700' :
                      status === 'active' ? 'bg-blue-100 text-blue-700' :
                      'bg-gray-100 text-gray-600'
                    }`}>{status}</span>
                  ),
                },
                { label: '처치', numeric: true, render: (battle) => battle.totalKills },
                { label: '보상', numeric: true, render: (battle) => battle.rewardScrap?.toLocaleString() },
              ]}
            />
          </>
        )}
      </div>
    </div>
  );
}
