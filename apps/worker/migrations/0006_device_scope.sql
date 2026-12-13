-- Scoped devices (ADR-0027). A JSON array of the channel ids a device session may reach; NULL
-- reaches everything, as before. The approving device sets it on the pairing, and the claim copies
-- it to the session. Channel ids are already plaintext metadata.
ALTER TABLE pairings ADD COLUMN scope TEXT;
ALTER TABLE devices ADD COLUMN scope TEXT;
