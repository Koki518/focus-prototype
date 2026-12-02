-- Study Together, Phones Down: database tables (PostgreSQL).
-- The server runs this file by itself on its first request, so there is nothing to set up by hand.
-- Every statement can run again safely. You can also paste it into your database's SQL editor.
--
--   participants 1 ── n devices 1 ── n visits 1 ── n events
--                          │
--                          └── n focus_sessions n ── 1 rooms
--
-- A participant is a person (username, like koki#4821). A device is one phone or browser. A visit is
-- one opening of the app. An event is one step inside a visit: a screen, a tap, a pick-up...

CREATE TABLE IF NOT EXISTS participants (
  username       text PRIMARY KEY CHECK (username ~ '^[a-z0-9_]{1,16}#[0-9]{4}$'),
  first_seen_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devices (
  device_id           text PRIMARY KEY,                     -- random ID made by the phone
  username            text REFERENCES participants ON DELETE CASCADE,
  name                text,                                 -- first name typed in the app
  secret_hash         text NOT NULL,                        -- batches with another secret are refused
  platform            text,
  app_version         text,
  first_app_version   text,
  previous_device_id  text,                                 -- set if this phone lost its secret (claimed, not proven)
  created_at          timestamptz NOT NULL,
  last_seen_at        timestamptz NOT NULL,
  batches             integer NOT NULL DEFAULT 0,
  event_count         integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS devices_username ON devices (username);

CREATE TABLE IF NOT EXISTS visits (
  visit_id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id        text NOT NULL REFERENCES devices ON DELETE CASCADE,
  client_visit_id  text NOT NULL,                           -- made by the app each time it is opened
  started_at       timestamptz NOT NULL,                    -- first event of the visit
  ended_at         timestamptz NOT NULL,                    -- latest event of the visit
  app_version      text,
  platform         text,
  demo             boolean NOT NULL DEFAULT false,          -- demo buttons instead of sensors
  test_speed       real NOT NULL DEFAULT 1,                 -- fast clock for testing; 1 = real time
  UNIQUE (device_id, client_visit_id)
);

CREATE TABLE IF NOT EXISTS events (
  event_id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  visit_id         bigint NOT NULL REFERENCES visits ON DELETE CASCADE,
  client_event_id  text NOT NULL,
  seq              integer,                                 -- step number inside the visit (0, 1, 2...)
  type             text NOT NULL,                           -- screen_view, click, pickup, completed...
  screen           text,                                    -- screen the person was on
  target           text,                                    -- for taps: the button's ID
  label            text,                                    -- for taps: the button's text
  props            jsonb,                                   -- extra details (from, focused_sec, pickups...)
  client_ts        timestamptz NOT NULL,                    -- time on the phone
  received_at      timestamptz NOT NULL,                    -- time the server got it
  UNIQUE (visit_id, client_event_id)                        -- the same event sent twice is stored once
);
CREATE INDEX IF NOT EXISTS events_visit_order ON events (visit_id, seq, client_ts);
CREATE INDEX IF NOT EXISTS events_type ON events (type, client_ts);

CREATE TABLE IF NOT EXISTS rooms (
  room_id        text PRIMARY KEY,                          -- random ID of a group room (never its code)
  first_seen_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS focus_sessions (
  focus_session_id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id                  text NOT NULL REFERENCES devices ON DELETE CASCADE,
  client_session_id          text NOT NULL,
  room_id                    text REFERENCES rooms,         -- empty for solo sessions
  mode                       text,                          -- solo or group
  planned_min                real,
  focused_min                real,
  screen_off_min             real,                          -- part of focused_min with the screen off
  pickups                    integer,
  pickups_per_hour           real,
  longest_uninterrupted_min  real,
  avg_uninterrupted_min      real,
  focus_stretches            integer,
  self_rating                integer,
  ended_early                text,
  penalty_kind               text,                          -- coffee, snacks, none or custom (never the text)
  sensor                     text,
  start_time                 text,                          -- phone's local time, easy to read
  end_time                   text,
  start_utc                  timestamptz,
  end_utc                    timestamptz,
  app_version                text,
  demo                       boolean NOT NULL DEFAULT false,
  test_speed                 real NOT NULL DEFAULT 1,
  created_at                 timestamptz NOT NULL,
  updated_at                 timestamptz NOT NULL,
  UNIQUE (device_id, client_session_id)
);
CREATE INDEX IF NOT EXISTS focus_sessions_room ON focus_sessions (room_id);

-- Request counters for the rate limits. Old rows are deleted by the server now and then.
CREATE TABLE IF NOT EXISTS rate_limits (
  key         text PRIMARY KEY,
  count       integer NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- ---------- Views: ready-made tables for the analysis ----------

-- Every step of every visit, in order, with who did it and how long after the previous step.
CREATE OR REPLACE VIEW user_path AS
SELECT
  d.username,
  v.device_id,
  e.visit_id,
  row_number() OVER w                                                   AS step,
  e.type,
  e.screen,
  e.target,
  e.label,
  e.props,
  e.client_ts,
  round(extract(epoch FROM e.client_ts - lag(e.client_ts) OVER w)::numeric, 1) AS sec_since_previous,
  v.demo,
  v.test_speed
FROM events e
JOIN visits v ON v.visit_id = e.visit_id
JOIN devices d ON d.device_id = v.device_id
WINDOW w AS (PARTITION BY e.visit_id ORDER BY e.seq NULLS LAST, e.client_ts, e.event_id);

-- Only the screens of each visit, in order, with the time spent on each.
CREATE OR REPLACE VIEW screen_path AS
SELECT
  username, device_id, visit_id,
  row_number() OVER w                    AS step,
  screen,
  props ->> 'from'                       AS came_from,
  client_ts                              AS entered_at,
  round(extract(epoch FROM coalesce(lead(client_ts) OVER w, last_ts) - client_ts)::numeric, 1) AS sec_on_screen,
  demo, test_speed
FROM (
  SELECT p.*, max(p.client_ts) OVER (PARTITION BY p.visit_id) AS last_ts
  FROM user_path p
) s
WHERE type IN ('app_open', 'screen_view')
WINDOW w AS (PARTITION BY visit_id ORDER BY step);

-- One row per visit: how it started, how far it got, how long it lasted.
CREATE OR REPLACE VIEW visit_summary AS
SELECT
  v.visit_id, d.username, v.device_id, v.platform, v.app_version, v.started_at, v.ended_at,
  round(extract(epoch FROM v.ended_at - v.started_at)::numeric / 60, 1)     AS minutes,
  (SELECT count(*) FROM events e WHERE e.visit_id = v.visit_id)::int        AS steps,
  (SELECT string_agg(sp.screen, ' > ' ORDER BY sp.step) FROM screen_path sp WHERE sp.visit_id = v.visit_id) AS screens,
  EXISTS (SELECT 1 FROM events e WHERE e.visit_id = v.visit_id AND e.type = 'completed')         AS completed_a_session,
  v.demo, v.test_speed
FROM visits v
JOIN devices d ON d.device_id = v.device_id;
