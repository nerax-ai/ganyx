-- SQLite platform schema v3. Apply together with 002 in one write transaction.
CREATE TABLE deleted_run_keys (
  key_hash TEXT PRIMARY KEY NOT NULL,
  request_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX deleted_run_keys_expiry ON deleted_run_keys(expires_at);

CREATE TABLE run_event_totals (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes >= 0)
) STRICT;
-- Events are immutable. The totals follow inserts and session purges, including rollbacks.
CREATE TRIGGER count_run_event AFTER INSERT ON run_events BEGIN
  INSERT INTO run_event_totals VALUES (NEW.run_id, NEW.sequence, length(CAST(NEW.data AS BLOB)))
    ON CONFLICT(run_id) DO UPDATE SET sequence = max(sequence, excluded.sequence), bytes = bytes + excluded.bytes;
END;
CREATE TRIGGER uncount_run_event AFTER DELETE ON run_events BEGIN
  UPDATE run_event_totals SET bytes = bytes - length(CAST(OLD.data AS BLOB)),
    sequence = CASE WHEN sequence = OLD.sequence THEN
      coalesce((SELECT max(sequence) FROM run_events WHERE run_id = OLD.run_id), 0) ELSE sequence END
    WHERE run_id = OLD.run_id;
END;
