import type { z } from 'zod';
import { getAdminRepo } from '../../provider.js';
import { BATTLE_POLICY } from '../../shared/battle-policy.js';
import { auditLog, logger } from '../../shared/logger.js';
import type { createOperatorSchema, grantSchema, operatorRoleSchema, sanctionSchema } from './schemas.js';

export function isAdminRole(role: string): boolean {
  return role === 'admin' || role === 'administrator';
}

export async function hasAnyPermission(role: string, permissions: string[]): Promise<boolean> {
  if (isAdminRole(role)) return true;
  const repo = await getAdminRepo();
  for (const permission of permissions) {
    if (await repo.checkPermission(role, permission)) return true;
  }
  return false;
}

export async function getUserDetail(userId: string) {
  const repo = await getAdminRepo();
  const user = await repo.getUserDetail(userId);
  if (!user) return null;
  const { passwordHash: _passwordHash, refreshToken: _refreshToken, ...safe } = user;
  return safe;
}

export async function setUserSuspended(targetId: string, operatorId: string, reason: string, suspended: boolean) {
  const repo = await getAdminRepo();
  if (!await repo.getUserDetail(targetId)) return false;
  if (suspended) {
    await repo.suspendUser(targetId, operatorId, reason);
  } else {
    await repo.unsuspendUser(targetId, operatorId, reason);
  }
  logger.info({ operatorId, targetId, reason, event: suspended ? 'user_suspended' : 'user_unsuspended' });
  return true;
}

export async function createSanction(
  userId: string, operatorId: string, input: z.infer<typeof sanctionSchema>, now: Date, expiresAt: Date | null,
) {
  const repo = await getAdminRepo();
  const { type, reasonCode, reasonText } = input;
  const sanctionId = crypto.randomUUID();
  await repo.createSanction({
    id: sanctionId, userId, operatorId, type, reasonCode: reasonCode || type, reasonText,
    startsAt: now, expiresAt, status: 'active', createdAt: now,
  });
  auditLog.warn({ operatorId, userId, type, reasonText, sanctionId, event: 'account.sanctioned' }, `Sanction ${type} for ${userId}`);
  return { id: sanctionId, type, status: 'active' };
}

export async function canGrant(role: string, amount: number): Promise<boolean> {
  return Math.abs(amount) < BATTLE_POLICY.HIGH_VALUE_GRANT_THRESHOLD || hasAnyPermission(role, ['admin.grants.high']);
}

export async function createGrant(
  targetUserId: string, operatorId: string, idempotencyKey: string, input: z.infer<typeof grantSchema>,
) {
  const repo = await getAdminRepo();
  const { resourceType, resourceCode, amount, reasonText, externalReference } = input;
  const result = await repo.createGrant({
    targetUserId, operatorId, grantType: resourceType, resourceCode, amount,
    reasonCode: resourceType, reasonText, externalReference: externalReference || '',
    status: 'completed', idempotencyKey,
  });
  auditLog.warn({ operatorId, targetUserId, grantType: resourceType, resourceCode, amount, reasonText, grantId: result.id, event: 'operator_grant' });
  return { status: 'completed', grantType: resourceType, resourceCode, amount, grantId: result.id };
}

export async function createOperator(operatorId: string, input: z.infer<typeof createOperatorSchema>) {
  const { email, password, nickname, role } = input;
  const { hash } = await import('bcryptjs');
  const passwordHash = await hash(password, 10);
  const repo = await getAdminRepo();
  const created = await repo.createOperator({ email, passwordHash, nickname, role, grantedBy: operatorId });
  auditLog.warn({ operatorId, newUserId: created.id, email, role, event: 'operator_created' }, `New ${role} created: ${email}`);
  return created;
}

export async function updateOperatorRole(targetId: string, operatorId: string, input: z.infer<typeof operatorRoleSchema>) {
  const { role, reason } = input;
  const repo = await getAdminRepo();
  const updated = await repo.updateOperatorRole(targetId, role, operatorId, reason);
  auditLog.warn({ operatorId, targetId, oldRole: updated.oldRole, newRole: role, reason, event: 'operator_role_changed' }, `Role changed: ${updated.oldRole} -> ${role}`);
  return { id: updated.id, role: updated.role };
}
