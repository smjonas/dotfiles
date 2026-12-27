-- Metrics as views over `segments` and `waits`. Add your own here: changes apply the next time `activity` runs.
DROP VIEW IF EXISTS v_days;
CREATE VIEW v_days AS
SELECT day,
  round(sum(CASE WHEN presence='active' THEN end-start ELSE 0 END)/3600000.0, 2) AS active_h,
  round(sum(CASE WHEN presence='quiet' THEN end-start ELSE 0 END)/3600000.0, 2) AS quiet_h,
  round(sum(CASE WHEN presence IN ('away','locked') THEN end-start ELSE 0 END)/3600000.0, 2) AS away_h,
  round(sum(CASE WHEN presence IN ('active','quiet') AND agent_state='working' THEN end-start ELSE 0 END)/3600000.0, 2) AS watching_agent_h,
  sum(keys) AS keys, sum(clicks) AS clicks, round(sum(scroll_ms)/60000.0, 1) AS scrolling_min
FROM segments GROUP BY day;

DROP VIEW IF EXISTS v_categories;
CREATE VIEW v_categories AS
SELECT day, category, round(sum(end-start)/60000.0, 1) AS minutes
FROM segments WHERE presence='active' GROUP BY day, category;

DROP VIEW IF EXISTS v_sites;
CREATE VIEW v_sites AS
SELECT day, host,
  round(sum(CASE WHEN presence='active' THEN end-start ELSE 0 END)/60000.0, 1) AS active_min,
  round(sum(CASE WHEN presence='quiet' THEN end-start ELSE 0 END)/60000.0, 1) AS quiet_min,
  round(sum(scroll_ms)/1000.0) AS scrolling_s, sum(keys) AS keys, sum(clicks) AS clicks
FROM segments WHERE host IS NOT NULL GROUP BY day, host;

-- What runs in herdr's terminals, and herdr's own tabs (herdr:review).
DROP VIEW IF EXISTS v_programs;
CREATE VIEW v_programs AS
SELECT day, program,
  round(sum(CASE WHEN presence='active' THEN end-start ELSE 0 END)/60000.0, 1) AS active_min,
  round(sum(CASE WHEN presence='quiet' THEN end-start ELSE 0 END)/60000.0, 1) AS quiet_min, sum(keys) AS keys
FROM segments WHERE program IS NOT NULL GROUP BY day, program;

DROP VIEW IF EXISTS v_sessions;
CREATE VIEW v_sessions AS
SELECT s.day, s.session, s.origin, s.repo, x.title,
  round(sum(CASE WHEN presence='active' THEN end-start ELSE 0 END)/60000.0, 1) AS active_min,
  round(sum(CASE WHEN presence='quiet' THEN end-start ELSE 0 END)/60000.0, 1) AS quiet_min, sum(keys) AS keys
FROM segments s LEFT JOIN sessions x USING (session) WHERE s.session IS NOT NULL GROUP BY s.day, s.session;

-- Claude's own logs: complete even for the time before the recorder existed.
DROP VIEW IF EXISTS v_claude;
CREATE VIEW v_claude AS
SELECT date(start/1000, 'unixepoch', 'localtime') AS day,
  json_extract(data,'$.session') AS session, json_extract(data,'$.origin') AS origin, json_extract(data,'$.repo') AS repo,
  sum(kind='prompt' AND json_extract(data,'$.human')) AS prompts, sum(kind='turn') AS turns,
  round(sum(CASE WHEN kind='turn' THEN end-start ELSE 0 END)/60000.0, 1) AS agent_min,
  sum(kind='interrupt') AS interrupts,
  sum(kind='denial' AND json_extract(data,'$.why')='user-rejected') AS rejected, sum(kind='question') AS questions
FROM events WHERE source='claude' AND kind IN ('prompt','turn','interrupt','denial','question') GROUP BY 1, 2;
