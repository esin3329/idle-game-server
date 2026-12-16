import { z } from 'zod';

export const registerSchema = z.object({
  email: z.string().email('올바른 이메일을 입력하세요.'),
  password: z.string().min(8, '비밀번호는 8자 이상이어야 합니다.'),
  nickname: z.string().min(2).max(20).regex(/^[a-zA-Z0-9가-힣 _-]+$/, '허용되지 않는 문자가 포함되어 있습니다.'),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const tokenSchema = z.object({
  refreshToken: z.string().min(1),
});
