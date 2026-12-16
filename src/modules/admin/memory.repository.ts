/**
 * Pure in-memory Admin repository backed by the shared memory database.
 *
 * Users, profiles, wallets, ledgers, sanctions, item ledger rows, battle sessions, and security
 * events are the same rows used by the other modules, mirroring the PostgreSQL schema.
 */
import type { AdminRepository, AuditLogFilter, OperatorSummary, SecurityEventFilter } from '../../core/ports/admin.port.js';
import type { User } from '../../types.js';
import { AppError } from '../../shared/errors.js';
import {
  sharedMemoryDatabase, type MemoryDatabase, type MemorySecurityEventRecord,
} from '../../core/memory/database.js';
import { findWalletRecord, memoryAdjustBalance, memoryGetLedger } from '../../core/memory/wallet.js';

const OPERATOR_PERMISSIONS = new Set([
  'admin.users.read',
  'admin.wallets.read',
  'admin.inventories.read',
  'admin.battles.read',
  'admin.users.write',
  'admin.sanctions.read',
  'admin.sanctions.write',
  'admin.grants.read',
  'admin.grants.create',
  'admin.grants.low',
  'admin.security.read',
  'admin.security.write',
  'admin.audit_logs.read',
]);

const SUPPORT_PERMISSIONS = new Set(['admin.users.read', 'admin.security.read']);

const ADMIN_ROLES: readonly string[] = ['admin', 'administrator'];
const isAdminRole = (role: string) => ADMIN_ROLES.includes(role);

function parseSafeDetails(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function iso(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return undefined;
}

function resolvePlayerId(db: MemoryDatabase, userId: string): string {
  for (const profile of db.profiles.values()) {
    if (profile.userId === userId) return profile.playerId;
  }
  return userId;
}

function recordAudit(db: MemoryDatabase, entry: {
  operatorId: string;
  action: string;
  targetType: string;
  targetId: string;
  reasonCode: string;
  reasonText: string;
  result?: string;
}): void {
  db.auditLogs.unshift({
    id: crypto.randomUUID(),
    operatorId: entry.operatorId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    reasonCode: entry.reasonCode,
    reasonText: entry.reasonText,
    result: entry.result || 'success',
    createdAt: new Date().toISOString(),
  });
}

export function createMemoryAdminRepository(db: MemoryDatabase): AdminRepository {
  return {
    async listUsers(limit, offset, search, status) {
      let filtered = [...db.users.values()].map((u) => ({
        id: u.id, email: u.email, nickname: u.nickname, status: u.status, role: u.role, createdAt: u.createdAt,
      }));
      if (search) filtered = filtered.filter((u) => u.nickname.includes(search) || u.email.includes(search));
      if (status) filtered = filtered.filter((u) => u.status === status);
      return { users: filtered.slice(offset, offset + limit), total: filtered.length };
    },

    async getUserDetail(userId: string) {
      const user = db.users.get(userId);
      if (user) {
        const { passwordHash: _passwordHash, refreshToken: _refreshToken, ...safe } = user;
        return { ...safe };
      }
      const player = db.players.get(userId);
      if (!player) return null;
      return {
        id: player.id, nickname: player.nickname, electricity: player.electricity,
        electricityPerSecond: player.electricityPerSecond, createdAt: player.createdAt,
      };
    },

    async getUserWallet(userId: string) {
      const playerId = resolvePlayerId(db, userId);
      const wallet = findWalletRecord(db, playerId);
      if (!wallet) return null;
      return {
        playerId: wallet.playerId,
        electricity: wallet.electricity,
        scrap: wallet.scrap,
        electricityPerSecond: wallet.electricityPerSecond,
        lastClaimedAt: wallet.lastClaimedAt,
      };
    },

    async getUserLedger(userId: string, limit = 50) {
      const playerId = resolvePlayerId(db, userId);
      return memoryGetLedger(db, playerId, limit);
    },

    async getUserSecurityEvents(userId: string, limit = 50) {
      const playerIds = new Set(
        [...db.profiles.values()].filter((profile) => profile.userId === userId).map((profile) => profile.playerId),
      );
      return db.securityEvents
        .filter((event) => event.userId === userId || (event.playerId !== undefined && playerIds.has(event.playerId)))
        .slice(0, limit)
        .map((event) => structuredClone(event));
    },

    async getUserBattles(userId: string, limit = 50) {
      const playerIds = new Set(
        [...db.profiles.values()].filter((profile) => profile.userId === userId).map((profile) => profile.playerId),
      );
      const rows = [...db.battle.sessions.values()]
        .filter((session) => session.userId === userId || session.playerId === userId || playerIds.has(session.playerId))
        .sort((a, b) => {
          const aTime = new Date(a.createdAt).getTime();
          const bTime = new Date(b.createdAt).getTime();
          return bTime - aTime || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
        })
        .slice(0, Math.max(1, Math.min(limit, 50)))
        .map((session) => {
          const result = db.battle.results.get(session.id);
          return {
            id: session.id,
            stageId: session.stageId,
            status: session.status,
            resultCode: session.resultCode,
            totalKills: session.totalKills,
            rewardScrap: session.rewardScrap,
            createdAt: session.createdAt,
            result: result?.result ?? null,
            scrapReward: result?.scrapReward ?? null,
          };
        });
      return structuredClone(rows);
    },

    async createSanction(data: any) {
      const now = new Date();
      const hasDuplicate = [...db.sanctions.values()].some((sanction) =>
        sanction.userId === data.userId
        && sanction.type === data.type
        && sanction.status === 'active'
        && (!sanction.expiresAt || new Date(sanction.expiresAt) > now));
      if (hasDuplicate) {
        throw new AppError('동일한 형벌이 이미 활성 상태로 존재합니다.', 409, 'DUPLICATE_SANCTION');
      }
      const startsAt = iso(data.startsAt) ?? now.toISOString();
      const expiresAt = iso(data.expiresAt);
      const createdAt = iso(data.createdAt) ?? now.toISOString();
      const sanction = {
        ...data,
        id: data.id || crypto.randomUUID(),
        startsAt,
        expiresAt,
        status: 'active',
        createdAt,
      };
      db.sanctions.set(sanction.id, sanction);
      recordAudit(db, {
        operatorId: sanction.operatorId || '',
        action: 'account_sanctioned',
        targetType: 'user',
        targetId: sanction.userId,
        reasonCode: sanction.reasonCode || sanction.type,
        reasonText: sanction.reasonText || '',
      });
      return { ...sanction };
    },

    async revokeSanction(sanctionId, operatorId, reason = '') {
      const sanction = db.sanctions.get(sanctionId);
      if (!sanction) throw new AppError('제재를 찾을 수 없습니다.', 404, 'NOT_FOUND');
      const updated = {
        ...sanction,
        status: 'revoked',
        revokedAt: new Date().toISOString(),
        revokedByOperatorId: operatorId,
        revokeReason: reason,
      };
      db.sanctions.set(sanctionId, updated);
      recordAudit(db, {
        operatorId,
        action: 'account_unsanctioned',
        targetType: 'user',
        targetId: updated.userId,
        reasonCode: 'sanction_revoked',
        reasonText: reason,
      });
    },

    async createGrant(data: any) {
      const existing = data.idempotencyKey
        ? db.grants.find((grant: any) => grant.idempotencyKey === data.idempotencyKey)
        : undefined;
      if (existing) {
        const sameRequest = existing.operatorId === data.operatorId
          && existing.targetUserId === data.targetUserId
          && existing.grantType === data.grantType
          && existing.amount === data.amount
          && existing.resourceCode === data.resourceCode
          && existing.reasonText === data.reasonText;
        if (!sameRequest) throw new AppError('동일한 키가 다른 지급 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
        return { ...existing };
      }

      const id = crypto.randomUUID();
      const grant = { id, ...data, status: 'completed', createdAt: new Date().toISOString() };
      if (data.grantType === 'currency') {
        const playerId = resolvePlayerId(db, data.targetUserId);
        const adjusted = memoryAdjustBalance(db, {
          playerId,
          amount: data.amount,
          source: 'operator_grant',
          idempotencyKey: data.idempotencyKey || id,
          currency: data.resourceCode,
          reason: data.reasonText ?? '',
          referenceType: 'operator_grant',
          referenceId: id,
        });
        if (data.resourceCode === 'electricity') {
          const player = db.players.get(playerId);
          if (player) {
            player.electricity = adjusted.balanceAfter;
            player.updatedAt = new Date().toISOString();
          }
        }
      }
      db.grants.push(grant);
      recordAudit(db, {
        operatorId: data.operatorId,
        action: 'operator_grant',
        targetType: 'user',
        targetId: data.targetUserId,
        reasonCode: data.reasonCode || data.grantType,
        reasonText: data.reasonText || '',
      });
      return { ...grant };
    },

    async listAuditLogs(filter: AuditLogFilter = {}) {
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
      const offset = Math.max(filter.offset ?? 0, 0);
      const filtered = db.auditLogs.filter((log) => {
        if (filter.action && log.action !== filter.action) return false;
        if (filter.operatorId && log.operatorId !== filter.operatorId) return false;
        if (filter.targetId && log.targetId !== filter.targetId) return false;
        const created = new Date(log.createdAt);
        if (filter.startDate && created < filter.startDate) return false;
        if (filter.endDate && created > filter.endDate) return false;
        return true;
      });
      return structuredClone(filtered.slice(offset, offset + limit));
    },

    async listOperators(): Promise<OperatorSummary[]> {
      return [...db.users.values()]
        .filter((u) => ['operator', 'admin', 'administrator'].includes(u.role))
        .map((u) => ({
          id: u.id, email: u.email, nickname: u.nickname,
          role: u.role, status: u.status, createdAt: u.createdAt,
        }));
    },

    async createOperator(data) {
      const existing = [...db.users.values()].find((u) => u.email === data.email);
      if (existing) throw new AppError('이미 사용 중인 이메일입니다.', 409, 'DUPLICATE_ACCOUNT');
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const user: User = {
        id, email: data.email, nickname: data.nickname, passwordHash: data.passwordHash,
        status: 'active', role: data.role, createdAt: now, updatedAt: now,
      };
      db.users.set(id, user);
      recordAudit(db, {
        operatorId: data.grantedBy,
        action: 'operator_created',
        targetType: 'user',
        targetId: id,
        reasonCode: 'role_grant',
        reasonText: `Created ${data.role}: ${data.email}`,
      });
      return { id, email: data.email, role: data.role, status: 'active' };
    },

    async updateOperatorRole(targetId, role, operatorId, reason) {
      const user = db.users.get(targetId);
      if (!user) throw new AppError('사용자를 찾을 수 없습니다.', 404, 'NOT_FOUND');
      const activeAdmins = [...db.users.values()].filter((u) => u.status === 'active' && isAdminRole(u.role));
      if (user.status === 'active' && isAdminRole(user.role) && !isAdminRole(role) && activeAdmins.length <= 1) {
        throw new AppError('마지막 활성 관리자는 권한을 강등할 수 없습니다.', 409, 'LAST_ADMIN_PROTECTED');
      }
      const oldRole = user.role;
      user.role = role;
      user.updatedAt = new Date().toISOString();
      db.users.set(targetId, user);
      recordAudit(db, {
        operatorId,
        action: 'role_changed',
        targetType: 'user',
        targetId,
        reasonCode: 'role_grant',
        reasonText: reason,
      });
      return { id: targetId, role, oldRole };
    },

    async listSecurityEvents(filter: SecurityEventFilter = {}) {
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
      const offset = Math.max(filter.offset ?? 0, 0);
      const filtered = db.securityEvents.filter((event) => {
        if (filter.eventType && event.eventType !== filter.eventType) return false;
        if (filter.userId && event.userId !== filter.userId) return false;
        if (filter.severity && event.severity !== filter.severity) return false;
        if (filter.source && event.source !== filter.source) return false;
        const occurred = new Date(event.occurredAt);
        if (filter.startDate && occurred < filter.startDate) return false;
        if (filter.endDate && occurred > filter.endDate) return false;
        return true;
      });
      return filtered.slice(offset, offset + limit).map((event) => ({
        ...structuredClone(event),
        safeDetails: parseSafeDetails(event.safeDetails),
      }));
    },

    async reviewSecurityEvent(eventId, operatorId, resolution, resolutionNote) {
      const event = db.securityEvents.find((entry) => entry.id === eventId);
      if (!event) return false;
      event.reviewedAt = new Date().toISOString();
      event.reviewedByOperatorId = operatorId;
      event.resolution = resolution;
      event.resolutionNote = resolutionNote || '';
      return true;
    },

    async getUserSanctions(userId: string) {
      return [...db.sanctions.values()]
        .filter((sanction) => sanction.userId === userId)
        .map((sanction) => ({ ...sanction, expiresAt: sanction.expiresAt ?? null }));
    },

    async suspendUser(userId, operatorId, reason) {
      const now = new Date().toISOString();
      const user = db.users.get(userId);
      if (user) {
        user.status = 'suspended';
        user.suspendedAt = now;
        user.suspendedReason = reason;
        user.updatedAt = now;
        db.users.set(userId, user);
      }
      const sanction = {
        id: crypto.randomUUID(), userId, operatorId, type: 'suspension',
        reasonText: reason, status: 'active', startsAt: now, createdAt: now,
      };
      db.sanctions.set(sanction.id, sanction);
      recordAudit(db, {
        operatorId,
        action: 'user_suspended',
        targetType: 'user',
        targetId: userId,
        reasonCode: 'operator_action',
        reasonText: reason,
      });
    },

    async unsuspendUser(userId, operatorId, reason) {
      const now = new Date().toISOString();
      const user = db.users.get(userId);
      if (user) {
        user.status = 'active';
        delete user.suspendedAt;
        delete user.suspendedReason;
        user.updatedAt = now;
        db.users.set(userId, user);
      }
      for (const sanction of db.sanctions.values()) {
        if (sanction.userId === userId && sanction.type === 'suspension' && sanction.status === 'active') {
          sanction.status = 'revoked';
          sanction.revokedAt = now;
          sanction.revokedByOperatorId = operatorId;
          sanction.revokeReason = reason;
        }
      }
      recordAudit(db, {
        operatorId,
        action: 'user_unsuspended',
        targetType: 'user',
        targetId: userId,
        reasonCode: 'operator_action',
        reasonText: reason,
      });
    },

    async getUserItems(userId: string, limit = 50) {
      const playerId = resolvePlayerId(db, userId);
      return db.itemLedger
        .filter((entry) => entry.playerId === playerId || entry.userId === userId)
        .slice(0, limit)
        .map((entry) => ({ ...entry }));
    },

    async getIdleRewardLogs(userId: string, limit = 50) {
      const playerId = resolvePlayerId(db, userId);
      return db.currencyLedger
        .filter((entry) => (entry.playerId === playerId || entry.userId === userId) && entry.source === 'claim')
        .sort((a, b) => (a.createdAt === b.createdAt ? b.id.localeCompare(a.id) : b.createdAt.localeCompare(a.createdAt)))
        .slice(0, limit)
        .map((entry) => ({ ...entry }));
    },

    async listGrants(limit, offset, targetUserId) {
      let filtered = [...db.grants];
      if (targetUserId) filtered = filtered.filter((grant: any) => grant.targetUserId === targetUserId);
      filtered.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return structuredClone(filtered.slice(offset || 0, (offset || 0) + (limit || 50)));
    },

    async checkPermission(roleCode: string, permissionCode: string) {
      if (roleCode === 'admin' || roleCode === 'administrator') return true;
      if (roleCode === 'operator' || roleCode === 'game_master') return OPERATOR_PERMISSIONS.has(permissionCode);
      if (roleCode === 'viewer' || roleCode === 'support') return SUPPORT_PERMISSIONS.has(permissionCode);
      return false;
    },
  };
}

export const memoryAdminRepo: AdminRepository = createMemoryAdminRepository(sharedMemoryDatabase);

export function seedMemorySecurityEvent(event: Record<string, unknown>): void {
  sharedMemoryDatabase.securityEvents.unshift({
    id: crypto.randomUUID(),
    eventType: 'test_event',
    safeDetails: {},
    occurredAt: new Date().toISOString(),
    reviewedAt: null,
    resolution: null,
    ...event,
  } as MemorySecurityEventRecord);
}

export function resetMemoryAdminStores(): void {
  sharedMemoryDatabase.grants.length = 0;
  sharedMemoryDatabase.auditLogs.length = 0;
  sharedMemoryDatabase.securityEvents.length = 0;
}
