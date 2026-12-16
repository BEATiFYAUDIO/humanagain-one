CREATE TABLE login_consumptions (auth_token_id TEXT PRIMARY KEY REFERENCES auth_tokens(id), consumed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
