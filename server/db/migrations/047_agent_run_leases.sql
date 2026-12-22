-- One private execution lease per tenant-scoped run. Keep the epoch after
-- release. Heartbeats never rewrite result, revision or business timestamps.
ALTER TABLE __AGENT_RUNS_TABLE__
  ADD COLUMN IF NOT EXISTS lease_owner UUID,
  ADD COLUMN IF NOT EXISTS lease_epoch BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS __AGENT_RUNS_TABLE___lease_expiry_idx
  ON __AGENT_RUNS_TABLE__ (lease_expires_at)
  WHERE lease_owner IS NOT NULL;
