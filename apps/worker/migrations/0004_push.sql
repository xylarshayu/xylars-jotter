-- Web push (ADR-0024). One row per browser that asked to be told when a question waits. Pushes
-- carry no payload, so the subscription's encryption keys are not stored. Not part of sync, dump
-- or the change counter.
CREATE TABLE push_subscriptions (
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,         -- the push service's URL for this browser (allowlisted hosts)
  device_id TEXT,                 -- the device session that subscribed; null through Access
  created_at INTEGER NOT NULL,
  last_push_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, endpoint)
);
