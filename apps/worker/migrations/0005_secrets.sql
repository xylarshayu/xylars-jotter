-- Secret fields (ADR-0025). A PIN or one-time code a device encrypted to one laptop's own key, held
-- only until that laptop takes it (deleted as it is read) or for five minutes. Ciphertext, padded to
-- a fixed size. Not part of sync, dump or the change counter.
CREATE TABLE secrets (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,               -- 128-bit random, base64url, made by the device
  body BLOB NOT NULL,             -- age ciphertext to the receiving laptop's key, never the open key
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
