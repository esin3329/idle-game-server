CREATE INDEX IF NOT EXISTS idx_players_nickname ON game.players (nickname);
CREATE INDEX IF NOT EXISTS idx_bs_player_status ON game.battle_sessions (player_id, status);
CREATE INDEX IF NOT EXISTS idx_cl_player_created_id ON game.currency_ledger (player_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_as_user_status_expires ON game.account_sanctions (user_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_rs_token_hash ON game.refresh_sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_wb_player_electricity ON game.wallet_balances (electricity DESC);
