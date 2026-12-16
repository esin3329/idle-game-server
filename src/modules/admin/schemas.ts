import type { Context } from 'hono';
import { z } from 'zod';
import { BATTLE_POLICY } from '../../shared/battle-policy.js';

function requiredText(message: string, minimum = 1) {
  return z.string({ error: message }).min(minimum, message);
}

const reason = requiredText('사유가 필요합니다.');
const reasonText = requiredText('충분한 사유가 필요합니다 (5자 이상).', 5);
const operatorRole = z.enum(['operator', 'admin'], { error: 'role은 operator 또는 admin이어야 합니다.' });

export const reasonSchema = z.object({ reason });
export const sanctionSchema = z.object({
  type: z.enum(['suspension', 'battle_restriction', 'reward_restriction'], {
    error: '지원하지 않는 제재 유형입니다.',
  }),
  reasonText,
  reasonCode: z.string().nullish(),
  expiresAt: z.string({ error: '유효하지 않은 만료일입니다.' }).nullish(),
});

// Check the target before the expiry, as in the original admin API.
export function sanctionExpirySchema(now: Date) {
  return z.coerce.date({ error: '유효하지 않은 만료일입니다.' })
    .refine((date) => date > now, '만료일은 현재 이후여야 합니다.')
    .max(new Date(now.getTime() + 365 * 24 * 3600 * 1000), '최대 제재 기간은 365일입니다.');
}

const resourceRequired = 'resourceType, resourceCode는 필수입니다.';
const amountError = '유효한 amount가 필요합니다 (-100000 ~ 100000, 0 제외).';
const grantResource = z.object({
  resourceType: requiredText(resourceRequired).pipe(z.enum(['currency', 'item'], {
    error: 'resourceType은 currency 또는 item이어야 합니다.',
  })),
  resourceCode: requiredText(resourceRequired),
}).refine(
  ({ resourceType, resourceCode }) => resourceType !== 'currency' || ['electricity', 'scrap'].includes(resourceCode),
  '지원하지 않는 재화입니다.',
);

export const grantSchema = grantResource.and(z.object({
  reasonText,
  amount: z.number({ error: amountError }).int(amountError)
    .min(BATTLE_POLICY.MIN_GRANT_AMOUNT, amountError)
    .max(BATTLE_POLICY.MAX_GRANT_AMOUNT, amountError)
    .refine((amount) => amount !== 0, amountError),
  externalReference: z.string().nullish(),
}));

const operatorRequired = 'email, password, nickname은 필수입니다.';
export const createOperatorSchema = z.object({
  email: requiredText(operatorRequired),
  nickname: requiredText(operatorRequired),
  password: requiredText(operatorRequired).min(8, '비밀번호는 8자 이상이어야 합니다.'),
  role: operatorRole,
});

export const operatorRoleSchema = z.object({ role: operatorRole, reason });
export const securityReviewSchema = z.object({
  resolution: requiredText('resolution이 필요합니다.'),
  resolutionNote: z.string().nullish(),
});

// Admin validation errors use the first message and omit the requestId field.
// Let malformed JSON reach the application's existing INVALID_JSON handler.
export async function parseAdminBody<T>(c: Context, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
  }
  return parsed.data;
}
