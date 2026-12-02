-- Per-profile Actual authentication method. The existing `server_password_enc`
-- column (legacy name) now holds the encrypted secret for whichever mode is
-- selected: an encrypted server password in 'password' mode, or an encrypted
-- server API key in 'apikey' mode. Nothing is decrypted or re-encrypted here;
-- existing rows keep their ciphertext and are assigned 'password' (their
-- previous behaviour).
ALTER TABLE profiles ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password'
  CHECK (auth_method IN ('password', 'apikey'));
