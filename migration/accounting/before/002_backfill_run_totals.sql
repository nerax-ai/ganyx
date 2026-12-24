-- One-time v2 backfill. Do not publish user_version before it succeeds.
INSERT INTO run_event_totals (run_id, sequence, bytes)
  SELECT run_id, max(sequence), sum(length(CAST(data AS BLOB))) FROM run_events GROUP BY run_id;
PRAGMA user_version = 3;
