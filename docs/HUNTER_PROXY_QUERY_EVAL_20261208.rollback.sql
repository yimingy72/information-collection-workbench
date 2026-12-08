-- Hunter proxy query rollout rollback (2026-12-08).
-- Requirements:
--   1) Hold the same kernel flock: /run/lock/asset-workbench-deploy.lock
--      (keep the inode; do not unlink/replace).
--   2) Set HUNTER_SOURCE_DAILY_MAX_POINTS=0 in the deployment env (or remove
--      the line; the settings default is 0) before recreating api/worker.
--   3) Recreate only api/worker:
--      docker compose ... up -d --no-deps --no-build api worker
--      Do NOT touch postgres / ymicp / proxy-inventory-admin / nginx.
--   4) This SQL disables all query rows, disables the hunter source and
--      restores probe_interval_seconds to 21600.
BEGIN;
SET LOCAL statement_timeout = '30s';
UPDATE hunter_proxy_queries SET enabled = FALSE;
UPDATE proxy_sources
   SET enabled = FALSE,
       last_error = ''
 WHERE id = 'hunter';
UPDATE proxy_pool_settings
   SET probe_interval_seconds = 21600,
       fetch_interval_seconds = 86400,
       updated_at = now()
 WHERE id = 1;
COMMIT;
