export interface AppVariables {
  requestId: string;
  userId: string;
  playerId?: string;
  role: string;
  idempotencyKey: string;
  parsedBody: unknown;
  commitOnError?: boolean;
}

export interface AppEnv {
  Variables: AppVariables;
}
