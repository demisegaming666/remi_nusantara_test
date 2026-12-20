-- Optional: the Worker creates these automatically on first use.
CREATE TABLE IF NOT EXISTS remi_players (
  id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, local_id TEXT,
  name TEXT NOT NULL DEFAULT 'Player', username TEXT,
  wins INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0,
  best_streak INTEGER NOT NULL DEFAULT 0, stars INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}', reg_ip_hash TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_remi_players_wins ON remi_players(wins DESC, best_streak DESC);
CREATE INDEX IF NOT EXISTS idx_remi_players_ip ON remi_players(reg_ip_hash, created_at);
