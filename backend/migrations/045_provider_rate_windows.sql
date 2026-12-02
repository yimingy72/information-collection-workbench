-- Cross-process rate windows for paid provider quotas. The first user is the
-- Tianyancha investment interface, whose 60 responses/minute limit is per exit
-- IP and therefore shared by the API and every worker process.
--
-- scope is an opaque key (for example 'tianyancha:invest:<sha256(route)[:16]>');
-- never store a proxy URL here because it may carry credentials.
CREATE TABLE provider_rate_windows (
  scope        TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  used         INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX provider_rate_windows_updated_at_idx ON provider_rate_windows (updated_at);

-- Check-and-spend in one statement. INSERT ... ON CONFLICT DO UPDATE locks the
-- existing scope row and re-evaluates the WHERE clause against the latest
-- committed version (READ COMMITTED), so concurrent callers cannot overspend.
-- The denied branch only reads the row and returns the wait; the caller sleeps
-- in asyncio after the statement finished and the connection is back in the
-- pool, never while holding the row lock.
CREATE FUNCTION claim_provider_rate_slot(
  p_scope TEXT,
  p_limit INTEGER,
  p_window_seconds DOUBLE PRECISION
) RETURNS TABLE (granted BOOLEAN, wait_seconds DOUBLE PRECISION)
LANGUAGE plpgsql AS $$
DECLARE
  current_row provider_rate_windows%ROWTYPE;
  now_ts TIMESTAMPTZ := clock_timestamp();
  retry_seconds CONSTANT DOUBLE PRECISION := 0.05;
BEGIN
  IF p_scope IS NULL OR p_scope = '' OR p_limit < 1 OR p_window_seconds <= 0 THEN
    RAISE EXCEPTION 'invalid provider rate window parameters';
  END IF;

  INSERT INTO provider_rate_windows AS windows (scope, window_start, used, updated_at)
  VALUES (p_scope, now_ts, 1, now_ts)
  ON CONFLICT (scope) DO UPDATE SET
    window_start = CASE
      WHEN windows.window_start <= now_ts - make_interval(secs => p_window_seconds)
      THEN now_ts ELSE windows.window_start END,
    used = CASE
      WHEN windows.window_start <= now_ts - make_interval(secs => p_window_seconds)
      THEN 1 ELSE windows.used + 1 END,
    updated_at = now_ts
  WHERE windows.window_start <= now_ts - make_interval(secs => p_window_seconds)
     OR windows.used < p_limit
  RETURNING windows.* INTO current_row;

  IF FOUND THEN
    RETURN QUERY SELECT TRUE, 0::DOUBLE PRECISION;
    RETURN;
  END IF;

  SELECT * INTO current_row
    FROM provider_rate_windows
   WHERE scope = p_scope;

  IF NOT FOUND THEN
    -- A concurrent cleanup removed the row after the failed upsert; retry.
    RETURN QUERY SELECT FALSE, retry_seconds;
    RETURN;
  END IF;

  RETURN QUERY SELECT FALSE,
    GREATEST(
      retry_seconds,
      EXTRACT(EPOCH FROM current_row.window_start
        + make_interval(secs => p_window_seconds) - clock_timestamp())
    )::DOUBLE PRECISION;
END;
$$;

-- Opportunistic cleanup called by the application at most once per hour.
CREATE FUNCTION cleanup_provider_rate_windows(
  p_older_than_seconds DOUBLE PRECISION DEFAULT 600
) RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  removed INTEGER;
BEGIN
  IF p_older_than_seconds <= 0 THEN
    RAISE EXCEPTION 'invalid provider rate cleanup window';
  END IF;
  DELETE FROM provider_rate_windows
   WHERE updated_at < clock_timestamp() - make_interval(secs => p_older_than_seconds);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
