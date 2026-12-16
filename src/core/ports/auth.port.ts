import type { User, RefreshSession, Sanction } from '../../types.js';
import type { PlayerProfile } from './player.port.js';
import type { WalletBalance } from './economy.port.js';

/**
 * Auth 저장소 — 회원가입·로그인에 필요한 모든 데이터 CRUD
 * PostgreSQL 구현체: 트랜잭션 사용
 * JSON 구현체: 순차 저장
 */
export interface AuthRepository {
  createUser(user: User): Promise<User>;
  createProfile(profile: PlayerProfile): Promise<PlayerProfile>;
  createWallet(wallet: WalletBalance): Promise<WalletBalance>;
  findUserByEmail(email: string): Promise<User | undefined>;
  findUserByNickname(nickname: string): Promise<User | undefined>;
  findUserById(id: string): Promise<User | undefined>;
  findProfileByUserId(userId: string): Promise<PlayerProfile | undefined>;
  findActiveSanctions(userId: string): Promise<Sanction[]>;
  createSession(session: RefreshSession): Promise<RefreshSession>;
  findSessionByTokenHash(tokenHash: string): Promise<RefreshSession | undefined>;
  revokeSession(tokenHash: string): Promise<void>;
}
