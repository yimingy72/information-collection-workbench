-- Hunter proxy syntax rollout, 2026-12-08 (historical activation record).
-- The old host where this ran is gone; this file is a reference for the
-- configuration, not a command that requires the old host.
-- Run only after the deploy lock is acquired and after the preflight checks.
-- Idempotent: all test/eval rows are disabled first, then the final eight are enabled.
BEGIN;
SET LOCAL statement_timeout = '30s';

-- 1) Keep only the final set enabled; all other custom/eval rows stay disabled.
UPDATE hunter_proxy_queries
   SET enabled = FALSE,
       page_size = 10,
       pages = 1;

-- 2) Two highest absolute yield statements: two pages each.
UPDATE hunter_proxy_queries
   SET enabled = TRUE,
       page_size = 10,
       pages = 2,
       running_at = NULL,
       last_run_at = NULL,
       last_error = ''
 WHERE id IN (
   '39e29d60-e018-4fb6-900d-079ab39100ae', -- SOCKS5 精准 长尾 中国电信 (total 184, 2 direct tyc hits)
   '819b38ff-49dc-4008-9ae1-224e248ab7ea'  -- EVAL R-电信-端口<5000 (total 11, 2 direct tyc hits)
 );

-- 3) Six one-page statements.  Deliberately reset last_run_at so the first
--    source refresh does not skip them as query_not_due.
UPDATE hunter_proxy_queries
   SET enabled = TRUE,
       page_size = 10,
       pages = 1,
       running_at = NULL,
       last_run_at = NULL,
       last_error = '',
       label = CASE id
         WHEN 'ca83ca22-045a-45bf-8366-62c1877d033b' THEN 'SOCKS5 电信 湖北'
         WHEN '241db506-ac8b-4e77-b140-c16918a272ed' THEN 'SOCKS5 电信 湖南'
         WHEN '40c6b69b-1899-4c25-9ddb-f93f4263505c' THEN 'SOCKS5 电信 陕西'
         WHEN '9e0b7f82-9c33-4627-86bb-dadb843daaff' THEN 'SOCKS5 电信 江苏'
         WHEN 'e3325f92-1540-4742-9167-a4e8383daf22' THEN 'SOCKS5 云ISP排除 高位端口'
         WHEN '819b38ff-49dc-4008-9ae1-224e248ab7ea' THEN 'SOCKS5 电信 端口<5000'
         ELSE label
       END
 WHERE id IN (
   'ca83ca22-045a-45bf-8366-62c1877d033b', -- 湖北 (duplicate with manual pool, still tyc_ok)
   '241db506-ac8b-4e77-b140-c16918a272ed', -- 湖南 (new tyc_ok)
   '40c6b69b-1899-4c25-9ddb-f93f4263505c', -- 陕西 (new tyc_ok)
   '9e0b7f82-9c33-4627-86bb-dadb843daaff', -- 江苏 (tyc timed out directly; later background recheck true)
   'e3325f92-1540-4742-9167-a4e8383daf22', -- 云 ISP 排除，高位端口 (new tyc_ok)
   '64bca27d-4295-4379-9b8c-1ec929caf053'  -- HTTP CONNECT 常用口 1/3 (protocol coverage only, 0 tyc)
 );

-- 4) Let the two pages of the low-port query read a new second page.
UPDATE hunter_proxy_queries
   SET pages = 2
 WHERE id = '819b38ff-49dc-4008-9ae1-224e248ab7ea';
UPDATE hunter_proxy_queries
   SET label = 'SOCKS5 电信 端口<5000'
 WHERE id = '819b38ff-49dc-4008-9ae1-224e248ab7ea';

-- 5) Enable the Hunter source, daily refresh, due immediately.
UPDATE proxy_sources
   SET enabled = TRUE,
       refresh_seconds = 86400,
       next_due_at = now(),
       last_error = ''
 WHERE id = 'hunter';

-- 6) Probe every 10 minutes; source fetch remains daily.
UPDATE proxy_pool_settings
   SET probe_interval_seconds = 600,
       fetch_interval_seconds = 86400,
       updated_at = now()
 WHERE id = 1;
COMMIT;
