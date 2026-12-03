# Study Together, Phones Down: prototype v0.9

A face-down focus timer for students. It works as a web page on a phone, and it records how people use it, step by step, in a PostgreSQL database with linked tables.

## Files

| File | What it is |
| --- | --- |
| `index.html`, `css/app.css` | The page and its styles (light theme; the Figtree font is kept in `vendor/fonts/`, SIL Open Font License, so no font is loaded from Google) |
| `js/app.js` | The app itself: screens, buttons, sensors, sessions, group sessions |
| `js/core.js` | Timer, face-down and stillness logic, session numbers, CSV. **The face-down settings are at the top** |
| `js/tracking.js` | Usage tracking: queue on the phone, sending, retries |
| `js/group-net.js` | Connection of a group session (public MQTT server, or between tabs) |
| `js/room-crypto.js` | Encryption and host signature for group sessions |
| `assets/voice/` | The spoken alerts ("Face down", "Face up"...) as small recorded clips, so they sound natural on every device. Made with the free Piper voice `en_US-ljspeech-high` (public domain); how to change a phrase is in `CREDITS.txt` there |
| `vendor/mqtt-5.17.0.min.js` | Copy of the MQTT library used for group sessions (exact version, MIT licence in `vendor/mqtt-LICENSE.md`) |
| `api/track.js` | Small server function that receives usage data and writes it to PostgreSQL |
| `lib/ingest.js` | Checks and cleans the incoming data, checks the phone's secret and the rate limits, then saves it in one transaction |
| `lib/db.js` | Small wrapper so the same code runs on PostgreSQL and, in the tests, on PGlite |
| `db/schema.sql` | **The database tables and views** (created automatically) |
| `vercel.json` | Tells Vercel to ship `db/schema.sql` with the server function |
| `test/` | Unit tests (`npm test`) |
| `e2e/` | Tests of the whole app in Chrome and of the API with a real PostgreSQL connection (`npm run test:e2e`) |
| `.github/workflows/test.yml` | Runs all tests on GitHub after every push |
| `package.json` | Tells the host to install the PostgreSQL driver (`pg`); test commands |

The page and the API are hosted together on **Vercel**. The page sends data to `/api/track`, and the function writes it to a **PostgreSQL** database (for example Neon's free plan). Browsers must not talk to a database directly (the password would be in the page), so a small server function sits in between.

## How the app is organised

- **First launch:** a welcome screen asks for the first name (once), then the usage-data question.
- **Home:** group first. *Start a group session* and *Join with a code*; *Study alone* is a small link below.
- **Your initial, top right:** your name, *My sessions*, *Sensor test* and *Usage data*.
- **Group session:** choose the length and the stake, share the invite, wait for at least one friend, start for everyone. Everyone appears as a phone on "the table": face-down while focusing, flipped up in red when picked up.
- **Back button** (Android, or the browser's): one step back inside the app. It never ends a running session.

## What is tracked

Nothing is recorded until the user agrees in the **Help our study?** dialog, which appears right after the welcome screen. The choice can be changed at any time under **Usage data** on the You page.

**Each person has a username**, like `koki#4821`: their first name in plain letters plus 4 random digits, made on the welcome screen. It is the person's unique ID for the study. It is shown on the **You** page; on a new phone (or after the browser was cleared) the person types it under **Used the app before?** on the welcome screen, and the new phone is linked to the same person. The 4 digits make two people with the same name different without asking a server. It is a label, not a login: the secret below is what protects the data.

Each phone also gets a random device ID (a UUID kept in the browser, shown on the **You** page) and a random secret that never leaves the phone except to our server. Typed text (names, room codes, custom penalties) is never sent inside events or session records: a group is identified by a random `room_id`, and a penalty only by its kind (`coffee`, `snacks`, `none` or `custom`). The first name is stored once, on the device row, so survey and interview answers can be matched to app data.

**The path of each user is recorded step by step.** Every opening of the app is a *visit*. Inside a visit, every screen change, every tap and every focus-session event is stored with its step number, so the exact order is known even for steps in the same millisecond, and even for steps that were kept on the phone while offline and sent during a later visit.

## The database (PostgreSQL)

Relational tables, linked by foreign keys. The full definition is in [`db/schema.sql`](db/schema.sql); the server creates the tables by itself on its first request.

```mermaid
erDiagram
    participants ||--o{ devices : "uses"
    devices ||--o{ visits : "opens the app"
    visits ||--o{ events : "contains, in order"
    devices ||--o{ focus_sessions : "records"
    rooms ||--o{ focus_sessions : "groups"
    participants { text username PK }
    devices { text device_id PK
        text username FK
        text name }
    visits { bigint visit_id PK
        text device_id FK
        timestamptz started_at
        timestamptz ended_at }
    events { bigint event_id PK
        bigint visit_id FK
        int seq
        text type
        text screen
        text target }
    rooms { text room_id PK }
    focus_sessions { bigint focus_session_id PK
        text device_id FK
        text room_id FK
        real focused_min
        int pickups }
```

| Table | One row per | Main columns |
| --- | --- | --- |
| `participants` | person | `username` (key), `first_seen_at` |
| `devices` | phone or browser | `device_id` (key), `username` → participants, `name`, `platform`, `app_version`, `first_app_version`, `created_at`, `last_seen_at`, `batches`, `event_count`, `secret_hash` (batches with another secret are refused), `previous_device_id` (only if this phone lost its secret and had to start a new ID) |
| `visits` | opening of the app | `visit_id` (key), `device_id` → devices, `started_at`, `ended_at`, `app_version`, `platform`, `demo`, `test_speed` |
| `events` | step inside a visit | `event_id` (key), `visit_id` → visits, `seq` (step number), `type`, `screen`, `target` and `label` (for taps: button ID and text), `props` (JSON with details, e.g. `from` for a screen change), `client_ts` (phone time), `received_at` |
| `rooms` | group room | `room_id` (a random ID, never the code), `first_seen_at` |
| `focus_sessions` | focus session | `focus_session_id` (key), `device_id` → devices, `room_id` → rooms (empty when solo), and the CSV export's columns without typed text: `mode`, `planned_min`, `focused_min`, `screen_off_min`, `pickups`, `pickups_per_hour`, `longest_uninterrupted_min`, `avg_uninterrupted_min`, `focus_stretches`, `self_rating`, `ended_early`, `penalty_kind`, `sensor`, `start_time`/`end_time` (phone's local time), `start_utc`/`end_utc`, `demo`, `test_speed`. Updated when the user adds their rating |
| `rate_limits` | request counter | short-lived counters per hashed IP address and per phone; old rows are deleted by the server |

Event types:

- **App use:** `consent_given`, `app_open`, `app_hidden`, `app_visible`, `screen_view` (with `from`: the previous screen), `click`
- **Focus sessions:** `session_created`, `ready`, `face_down_start`, `face_down_resume`, `pickup`, `pickup_motion` (face-down but held in the hand), `left_app`, `screen_off_while_down`, `screen_on` (with `off_sec` and `credited_sec`: the time the screen was off is added to focused time), `back_in_app`, `completed`, `stopped_early`
- **Sensor test:** `sensor_test_result`

**`screen_off_min`** is the part of `focused_min` during which the screen was off. The sensors stop while the screen is off, so this time was not watched: the phone was face-down and still when the screen went off, but someone could have used it from the lock screen (notifications) meanwhile. Decide in the analysis whether to count it, for example `focused_min - screen_off_min` for watched time only.

### Ready-made views for the path

| View | One row per | Columns |
| --- | --- | --- |
| `user_path` | step | `username`, `device_id`, `visit_id`, `step` (1, 2, 3… inside the visit), `type`, `screen`, `target`, `label`, `props`, `client_ts`, `sec_since_previous` |
| `screen_path` | screen shown | `username`, `visit_id`, `step`, `screen`, `came_from`, `entered_at`, `sec_on_screen` |
| `visit_summary` | visit | `username`, `platform`, `started_at`, `minutes`, `steps`, `screens` (e.g. `home > setup > lobby > session > summary`), `completed_a_session` |

Example, one visit of a real test run:

```
 step |      type       | screen  |   detail
------+-----------------+---------+------------
    2 | app_open        | home    |
    3 | click           | home    | btnSolo
    4 | screen_view     | setup   | home
    5 | click           | setup   | btnSetupGo
    6 | session_created | setup   |
    7 | screen_view     | session | setup
    8 | face_down_start | session |
    9 | completed       | session |
   10 | screen_view     | summary | session
```

## Setup

### 1. PostgreSQL database (Neon, free)

Either way gives you a connection string that starts with `postgresql://`.

- **From Vercel (simplest):** in your Vercel project, open **Storage → Create Database → Neon** (free plan), choose a European region and connect it to the project. Vercel adds `DATABASE_URL` to the project by itself.
- **Or at neon.tech:** create a free account and a project in a European region, then copy the connection string from **Connect**.

Nothing else to set up: the tables are created on the first request. To look at the data, use Neon's **SQL Editor** (or any PostgreSQL tool, such as DBeaver or TablePlus, with the connection string).

### 2. Vercel (hosting)

1. Put these files in the GitHub repository, keeping the `api`, `lib` and `db` folders.
2. Sign in to vercel.com with GitHub. Choose **Add New → Project** and import the repository. Framework preset: **Other**. No build command is needed.
3. Under **Environment Variables**, add:
   - `DATABASE_URL`: the connection string (required; already there if you created the database from Vercel)
   - `STATS_KEY`: any secret word, to see row counts (optional)
   - `RATE_LIMIT_IP`, `RATE_LIMIT_USER`: requests per minute allowed from one IP address (default 300) and from one phone (default 30). Optional. Raise `RATE_LIMIT_IP` if a large class shares one Wi-Fi
4. Deploy. The app is now at `https://<project>.vercel.app`; share this address instead of the GitHub Pages one.

### 3. Check that it works

- Open `https://<project>.vercel.app/api/track`. It should show `{"ok":true,"database":"connected"}`.
- Open the app on a phone, accept the dialog, and tap around.
- To see the counts: `curl -H "X-Stats-Key: <STATS_KEY>" https://<project>.vercel.app/api/track`, or run `SELECT * FROM visit_summary;` in Neon's SQL Editor. (The key goes in a header, not in the address, so it is not kept in logs or browser history.)

**Never put the connection string in the code or in GitHub.** It only goes into Vercel's environment variables.

## Protection against fake data

The tracking address is public, so anyone could send data to it. The server therefore:

- refuses data for an existing device ID unless it comes with that phone's secret (HTTP 401), so nobody can add to or rename someone else's data;
- limits requests per IP address and per phone (HTTP 429);
- only accepts the expected fields, with size limits.

Without user accounts, someone can still invent new IDs and send made-up data from them. Check for odd participants (very many events, impossible values) before the analysis.

`ALLOWED_ORIGINS` only decides which web pages may call the API from a browser. It is not a security setting.

## Group sessions

Room codes have 8 characters (shown as `ABCD EFGH`); invite links carry the code after `#`, so it never reaches the web server. Group sessions use two free public MQTT servers at the same time: every phone connects to both and sends each message to both, so two phones meet as long as one server works for both of them (a network that blocks or slows one server no longer splits the group). Status and room settings are re-sent every 5 seconds, so nobody depends on the servers keeping old messages. Every message is encrypted with a key made from the room code, on a topic name that is also made from the code, so other users of that server can neither read nor fake them. With 8 characters there are about 850 billion codes: far too many to try them all, even for someone who copies the encrypted messages. The room settings (start, end, penalty) are signed by the host, so other members cannot end the session or change the penalty. Members of the same room could still send fake status updates about each other. Group sessions need the https:// address (or localhost).

### Keeping the page on GitHub Pages

If the page must stay on GitHub Pages, set `TRACK_ENDPOINT` near the top of `index.html` to `https://<project>.vercel.app/api/track`. Then set `ALLOWED_ORIGINS=https://<user>.github.io` in Vercel.

## Tests

Needs Node.js 20 or newer. Run `npm install` once, then:

| Command | What it tests | Needs |
| --- | --- | --- |
| `npm test` | Timer and sensor logic, tracking queue, group encryption and connection, the server and the SQL views against a real PostgreSQL running inside Node (PGlite) | nothing else (a few seconds) |
| `npm run test:e2e` | The whole app in headless Chrome (solo, screen off, group sessions, tracking) and the API through the real PostgreSQL driver | Google Chrome or Chromium (set `CHROME_PATH` if it is not found). Set `TEST_DATABASE_URL` to use a real PostgreSQL server instead of PGlite (GitHub does) |
| `E2E_MQTT=1 npm run test:e2e` | Also a group session over the real public MQTT server | internet |
| `npm run serve` | Not a test: serves the app at http://127.0.0.1:8000 to try it (without the API: add `?track=0&demo=1`) | |

GitHub runs `npm test` and `npm run test:e2e` after every push (see the **Actions** tab).

The tests use the demo buttons, not real sensors. Before a study, run the in-app **Sensor test** on real phones (at least one iPhone and one Android).

## Options

- Add `?track=0` to the address to turn tracking off for a demo or test.
- `?demo=1` (buttons instead of sensors) and `?speed=N` (faster clock) still work. Data from these runs is flagged in the `demo` and `test_speed` columns.
- `?transport=local` makes group sessions work only between tabs of one browser, without the MQTT server (for testing).
- `?voice=0` turns off the spoken alerts (beeps instead). If a recorded clip cannot be played, the device's own voice is used.

## Useful queries (Neon → SQL Editor)

Leave out demo and fast-clock test runs with `WHERE NOT demo AND test_speed = 1`.

The path of one person, step by step:

```sql
SELECT visit_id, step, type, screen, target, props ->> 'from' AS came_from, client_ts, sec_since_previous
FROM user_path
WHERE username = 'koki#4821'
ORDER BY visit_id, step;
```

Most common paths through the app:

```sql
SELECT screens, count(*) AS visits
FROM visit_summary
WHERE NOT demo AND test_speed = 1
GROUP BY screens
ORDER BY visits DESC
LIMIT 20;
```

Funnel: how many people reached each step of a group session:

```sql
SELECT screen, count(DISTINCT username) AS people
FROM screen_path
WHERE screen IN ('home', 'setup', 'join', 'lobby', 'session', 'summary') AND NOT demo AND test_speed = 1
GROUP BY screen
ORDER BY people DESC;
```

Where people leave: the last screen of each visit:

```sql
SELECT DISTINCT ON (visit_id) screen AS last_screen, visit_id
FROM screen_path
ORDER BY visit_id, step DESC;
-- wrap it to count: SELECT last_screen, count(*) FROM (...) t GROUP BY last_screen ORDER BY 2 DESC;
```

Average time on each screen:

```sql
SELECT screen, round(avg(sec_on_screen), 1) AS avg_sec, count(*) AS times_shown
FROM screen_path
WHERE NOT demo AND test_speed = 1
GROUP BY screen
ORDER BY times_shown DESC;
```

Focus results per person, across all their phones:

```sql
SELECT d.username,
       count(*)                                  AS sessions,
       round(sum(f.focused_min)::numeric, 1)     AS focused_min,
       round(avg(f.pickups_per_hour)::numeric, 2) AS pickups_per_hour,
       round(avg(f.avg_uninterrupted_min)::numeric, 1) AS avg_uninterrupted_min,
       round(avg(f.self_rating)::numeric, 1)     AS rating
FROM focus_sessions f
JOIN devices d USING (device_id)
WHERE NOT f.demo AND f.test_speed = 1
GROUP BY d.username
ORDER BY d.username;
```

Who studied together, and how each did:

```sql
SELECT f.room_id, d.username, f.focused_min, f.pickups, f.start_utc
FROM focus_sessions f
JOIN devices d USING (device_id)
WHERE f.room_id IS NOT NULL
ORDER BY f.room_id, d.username;
```

Group or solo: do people focus better together?

```sql
SELECT mode, count(*) AS sessions,
       round(avg(pickups_per_hour)::numeric, 2) AS pickups_per_hour,
       round(avg(longest_uninterrupted_min)::numeric, 1) AS longest_uninterrupted_min
FROM focus_sessions
WHERE NOT demo AND test_speed = 1
GROUP BY mode;
```

Most tapped buttons:

```sql
SELECT target, label, count(*) AS taps
FROM events
WHERE type = 'click'
GROUP BY target, label
ORDER BY taps DESC;
```

To get a table into Excel: run the query, then **Export → CSV** in the SQL Editor.

## Deleting someone's data

When a participant asks (they send their username from the **You** page), one statement removes everything: their devices, visits, events and focus sessions are deleted with them (`ON DELETE CASCADE`).

```sql
DELETE FROM participants WHERE username = 'koki#4821';
```

A device without a username (very old app version): `DELETE FROM devices WHERE device_id = '<id>';`

## Notes

- If the phone is offline or the server is down, events wait on the phone (up to 500) and are sent later.
- When the page is closed, the remaining events are sent once more. The server ignores repeats.
- Group sessions still use a free public test server for live updates, separate from this database (see **Group sessions** above).
- When the screen turns off while the phone lies face-down and still, the timer cannot run, so the time is added when the app is visible again. If the planned time ran out meanwhile, the session ends at the moment it ran out.
