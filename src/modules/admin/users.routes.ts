import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import { parseBoundedInt } from '../../core/http/validate.js';
import { getAdminRepo } from '../../provider.js';
import { requirePermission } from '../../shared/jwt-auth.js';
import { getUserDetail } from './service.js';

const usersRoutes = new Hono<AppEnv>();

usersRoutes.get('/users', requirePermission('admin.users.read'), async (c) => {
  const repo = await getAdminRepo();
  const limit = parseBoundedInt(c.req.query('limit'), 20, 1, 100);
  const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const search = c.req.query('search');
  const statusFilter = c.req.query('status');

  const { users: rows, total } = await repo.listUsers(limit, offset, search, statusFilter);

  return c.json({ users: rows, limit, offset, total });
});

usersRoutes.get('/users/:id', requirePermission('admin.users.read'), async (c) => {
  const userId = c.req.param('id')!;
  const user = await getUserDetail(userId);
  if (!user) return c.json({ error: '사용자를 찾을 수 없습니다.', code: 'NOT_FOUND' }, 404);
  return c.json(user);
});

usersRoutes.get('/users/:id/wallet-ledger', requirePermission('admin.wallets.read'), async (c) => {
  const userId = c.req.param('id')!;
  const repo = await getAdminRepo();
  const ledger = await repo.getUserLedger(userId);
  return c.json({ ledger });
});

usersRoutes.get('/users/:id/item-ledger', requirePermission('admin.inventories.read'), async (c) => {
  const userId = c.req.param('id')!;
  const repo = await getAdminRepo();
  const items = await repo.getUserItems(userId);
  return c.json({ items });
});

usersRoutes.get('/users/:id/battles', requirePermission('admin.battles.read'), async (c) => {
  const userId = c.req.param('id')!;
  const repo = await getAdminRepo();
  const battles = await repo.getUserBattles(userId);
  return c.json({ battles });
});

usersRoutes.get('/users/:id/idle-rewards', requirePermission('admin.wallets.read'), async (c) => {
  const userId = c.req.param('id')!;
  const repo = await getAdminRepo();
  const logs = await repo.getIdleRewardLogs(userId);
  return c.json({ idleRewards: logs });
});

export default usersRoutes;
