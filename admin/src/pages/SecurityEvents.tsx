import { Fragment, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { listSecurityEvents, reviewSecurityEvent } from '../api';
import type { SecurityEvent } from '../types';

const filterClass = 'w-full md:w-auto text-base sm:text-sm min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 outline-none';
const pageButtonClass = 'min-h-[44px] px-4 py-2 border border-gray-300 bg-white rounded-lg text-sm font-medium disabled:opacity-50';

function EventTypeBadge({ type }: { type: string }) {
  return <span className="break-all px-2 py-0.5 bg-gray-100 rounded text-xs">{type}</span>;
}

function SeverityBadge({ severity }: { severity: string }) {
  const color = severity === 'critical' ? 'bg-red-100 text-red-700' :
    severity === 'error' ? 'bg-orange-100 text-orange-700' :
    severity === 'warn' ? 'bg-amber-100 text-amber-700' : 'bg-blue-100 text-blue-700';
  return <span className={`px-2 py-0.5 rounded text-xs font-medium ${color}`}>{severity}</span>;
}

function ResolutionBadge({ resolution }: { resolution: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${
      resolution ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'
    }`}>{resolution || '미검토'}</span>
  );
}

export function SecurityEventList({
  events,
  reviewingId,
  onReviewChange,
}: {
  events: SecurityEvent[];
  reviewingId: string | null;
  onReviewChange: (id: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [reviewNote, setReviewNote] = useState('');
  const reviewMutation = useMutation({
    mutationFn: ({ eventId, resolution, note }: { eventId: string; resolution: string; note?: string }) =>
      reviewSecurityEvent(eventId, resolution, note),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-security-events'] }),
  });

  function changeReview(id: string | null) {
    onReviewChange(id);
    setReviewNote('');
    reviewMutation.reset();
  }

  const reviewButton = (ev: SecurityEvent) => !ev.resolution && (
    <button
      onClick={() => changeReview(reviewingId === ev.id ? null : ev.id)}
      aria-expanded={reviewingId === ev.id}
      disabled={reviewMutation.isPending}
      className="min-h-[36px] px-3 py-1.5 rounded-lg bg-indigo-50 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
    >
      {reviewingId === ev.id ? '취소' : '검토'}
    </button>
  );

  // 결정을 선택하는 즉시 저장하므로 메모를 먼저 입력할 수 있게 배치한다.
  const reviewForm = reviewingId && (
    <div className="space-y-2 border-t border-gray-200 pt-3 md:sticky md:left-0 md:w-[100cqw] md:border-0 md:p-4 md:bg-gray-50">
      <div className="flex flex-col gap-2 md:flex-row">
        <input
          type="text"
          value={reviewNote}
          onChange={(e) => setReviewNote(e.target.value)}
          aria-label="검토 노트"
          placeholder="검토 노트 (선택)..."
          disabled={reviewMutation.isPending}
          className={`${filterClass} min-w-0 md:flex-1`}
        />
        <select
          value=""
          aria-label="검토 결정"
          disabled={reviewMutation.isPending}
          onChange={(e) => {
            if (!e.target.value) return;
            // 필터 전환 후 늦게 도착한 응답이 새 목록의 검토 창을 닫지 않게 한다.
            reviewMutation.mutate(
              { eventId: reviewingId, resolution: e.target.value, note: reviewNote || undefined },
              { onSuccess: () => changeReview(null) },
            );
          }}
          className={filterClass}
        >
          <option value="">결정 선택...</option>
          <option value="dismissed">기각</option>
          <option value="confirmed">확인됨</option>
          <option value="escalated">에스컬레이션</option>
        </select>
      </div>
      <p className="text-xs text-gray-500">결정을 선택하면 바로 저장됩니다.</p>
      {reviewMutation.isError && <p role="alert" className="break-words text-sm text-red-600">{reviewMutation.error.message}</p>}
    </div>
  );

  return (
    <>
      <div className="md:hidden space-y-3">
        {events.map((ev) => (
          <article key={ev.id} className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <EventTypeBadge type={ev.eventType} />
              <SeverityBadge severity={ev.severity} />
              <ResolutionBadge resolution={ev.resolution} />
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
              <dt className="text-gray-500">사용자</dt>
              <dd className="break-all font-mono">{ev.userId || '-'}</dd>
              <dt className="text-gray-500">소스</dt>
              <dd className="break-words">{ev.source || '-'}</dd>
            </dl>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <time className="text-xs text-gray-500" dateTime={ev.occurredAt}>{new Date(ev.occurredAt).toLocaleString()}</time>
              {reviewButton(ev)}
            </div>
            {!ev.resolution && reviewingId === ev.id && reviewForm}
          </article>
        ))}
      </div>

      <div className="hidden md:block bg-white rounded-xl shadow-sm border border-gray-200 overflow-x-auto [container-type:inline-size]">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr className="whitespace-nowrap">
              <th className="text-left py-3 px-4 text-gray-500">시간</th>
              <th className="text-left py-3 px-4 text-gray-500">유형</th>
              <th className="text-left py-3 px-4 text-gray-500">심각도</th>
              <th className="text-left py-3 px-4 text-gray-500">사용자</th>
              <th className="text-left py-3 px-4 text-gray-500">소스</th>
              <th className="text-left py-3 px-4 text-gray-500">상태</th>
              <th className="text-left py-3 px-4 text-gray-500">작업</th>
            </tr>
          </thead>
          <tbody>
            {events.map((ev, i) => (
              <Fragment key={ev.id}>
                <tr className={i % 2 === 0 ? '' : 'bg-gray-50'}>
                  <td className="py-3 px-4 whitespace-nowrap text-xs text-gray-500">{new Date(ev.occurredAt).toLocaleString()}</td>
                  <td className="py-3 px-4 whitespace-nowrap"><EventTypeBadge type={ev.eventType} /></td>
                  <td className="py-3 px-4 whitespace-nowrap"><SeverityBadge severity={ev.severity} /></td>
                  <td className="py-3 px-4 whitespace-nowrap font-mono text-xs" title={ev.userId}>{ev.userId ? `${ev.userId.slice(0, 8)}...` : '-'}</td>
                  <td className="py-3 px-4 text-gray-500 max-w-[200px] truncate" title={ev.source}>{ev.source || '-'}</td>
                  <td className="py-3 px-4 whitespace-nowrap"><ResolutionBadge resolution={ev.resolution} /></td>
                  <td className="py-3 px-4 whitespace-nowrap">{reviewButton(ev)}</td>
                </tr>
                {!ev.resolution && reviewingId === ev.id && (
                  <tr><td colSpan={7} className="p-0 bg-gray-50">{reviewForm}</td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function SecurityEvents() {
  const [severity, setSeverity] = useState('');
  const [eventType, setEventType] = useState('');
  const [page, setPage] = useState(0);
  const [reviewingId, setReviewingId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['admin-security-events', severity, eventType, page],
    queryFn: () => listSecurityEvents({
      limit: 20,
      offset: page * 20,
      severity: severity || undefined,
      eventType: eventType || undefined,
    }),
  });

  const events = data?.events ?? [];

  function changePage(nextPage: number) {
    setReviewingId(null);
    setPage(nextPage);
  }

  return (
    <div>
      <h2 className="text-lg sm:text-xl font-bold mb-4 sm:mb-6">🔒 보안 이벤트</h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 md:flex gap-2.5 sm:gap-3 mb-5 sm:mb-6">
        <select aria-label="이벤트 유형" value={eventType} onChange={(e) => { setEventType(e.target.value); changePage(0); }} className={filterClass}>
          <option value="">전체 유형</option>
          <option value="battle_rejected">전투 거부</option>
          <option value="invalid_upgrade">잘못된 강화</option>
          <option value="suspicious_claim">의심스러운 수집</option>
          <option value="account_suspended">계정 정지</option>
        </select>
        <select aria-label="심각도" value={severity} onChange={(e) => { setSeverity(e.target.value); changePage(0); }} className={filterClass}>
          <option value="">전체 심각도</option>
          <option value="info">정보</option>
          <option value="warn">경고</option>
          <option value="error">오류</option>
          <option value="critical">심각</option>
        </select>
      </div>

      {isLoading ? (
        <p className="text-gray-400">로딩 중...</p>
      ) : events.length === 0 ? (
        <p className="bg-white rounded-xl shadow-sm border border-gray-200 py-8 text-center text-sm text-gray-400">보안 이벤트가 없습니다</p>
      ) : (
        <SecurityEventList events={events} reviewingId={reviewingId} onReviewChange={setReviewingId} />
      )}

      {data && data.total > 20 && (
        <div className="flex items-center justify-center gap-2 mt-4">
          <button onClick={() => changePage(page - 1)} disabled={page === 0} className={pageButtonClass}>← 이전</button>
          <span className="text-sm text-gray-500">{page + 1} / {Math.ceil(data.total / 20)}</span>
          <button onClick={() => changePage(page + 1)} disabled={(page + 1) * 20 >= data.total} className={pageButtonClass}>다음 →</button>
        </div>
      )}
    </div>
  );
}
