# everfit-mcp

MCP server + API client for [Everfit](https://everfit.io), from the **client** side (not coach).
Reads your assigned training sessions, workout detail, and profile.

Unofficial. Reverse-engineered from iOS app traffic (v3.88.1); Everfit can change or block these
endpoints at any time.

## Install

Needs Node >= 20. Nothing else — no Python, no build step.

```bash
npx everfit-mcp            # run the MCP server over stdio
npx -p everfit-mcp everfit sessions   # or the CLI
```

Not published yet? Three ways to install it elsewhere without a registry:

```bash
npm pack                                  # produces everfit-mcp-<version>.tgz
npm i -g ./everfit-mcp-0.0.3.tgz          # copy the tarball to any machine
npx github:mistersimon/everfit-mcp        # or install straight from the git repo
git clone https://github.com/mistersimon/everfit-mcp.git && npm install   # for development
```

### Claude Code

```bash
npx -p everfit-mcp everfit login --save-password   # once, prompts for your password
claude mcp add everfit -- npx -y everfit-mcp       # no credentials in the config
```

### Claude Desktop / Cursor / any MCP client

Run `npx -p everfit-mcp everfit login --save-password` once, then in
`claude_desktop_config.json` (or the equivalent):

```json
{
  "mcpServers": {
    "everfit": {
      "command": "npx",
      "args": ["-y", "everfit-mcp"]
    }
  }
}
```

Credentials come from the stored session, so nothing secret goes in this file. Env vars still work
if you prefer them — see [Credentials](#credentials).

### Hosting it elsewhere

What a host needs to run the MCP server: Node >= 20, the ability to spawn a child process and talk
MCP over **stdio**, per-server env vars, and outbound HTTPS to `api-prod4.everfit.io`. No inbound
port, no writable disk. Any agent host meeting that runs it with `npx -y everfit-mcp` and two env
vars, exactly like Claude Code.

Two cases that need more than a config entry:

- **Host only accepts remote (HTTP) MCP servers.** This ships stdio only. The SDK's
  streamable-HTTP transport is a small addition, but an HTTP endpoint holding your Everfit
  credentials needs its own auth — don't expose it unauthenticated.
- **Runtime without Node** (React Native / Hermes, browsers, Cloudflare Workers, Deno).
  `src/server.mjs` and `src/cli.mjs` are Node-only: child process, `node:fs`, stdio. But
  `src/client.mjs` (`everfit-mcp/client`) is dependency-free
  and uses only web-standard globals (`fetch`, `URL`, `URLSearchParams`, `atob`, `Intl`) — no
  `process`, no `Buffer` — so you can import it directly and skip MCP. `npm test` asserts this by
  loading it with `process` and `Buffer` deleted.

## Credentials

Everfit has no API keys, so auth is your app email and password. Two ways to supply them.

### Recommended: `everfit login`

```bash
npx -p everfit-mcp everfit login --save-password
```

Prompts for email and password (password is not echoed) and writes a session to
`~/.config/everfit/session.json`, mode `600`. Then the MCP config needs **no credentials at all**:

```json
{ "mcpServers": { "everfit": { "command": "npx", "args": ["-y", "everfit-mcp"] } } }
```

The first login from a new machine triggers Everfit's two-factor check: Everfit emails you a
6-digit code and `everfit login` asks for it. The session file keeps the device id Everfit now
trusts, so renewals after that need no code (until Everfit's trust expires, roughly six months).

`everfit whoami` shows who is logged in and when the token expires; `everfit logout` deletes the file.

`--save-password` stores the password alongside the token so the session renews itself indefinitely.
Without it only the token is stored, and you re-run `everfit login` when it expires (~10 days).
Either way the secret sits in one `600` file you own rather than in an MCP client config, and it
never passes through the model.

Using two accounts (say, your client login and a coach login)? Set `EVERFIT_PROFILE=coach` for the
second one and the session lands in `session.coach.json` instead — both live side by side, each
remembering the API shard its token belongs to. Trainer accounts cannot use the client app's
login at all, so they authenticate with the coach app's identity instead:

```bash
EVERFIT_PROFILE=coach everfit login --app android-coach --save-password
```

The identities (and their app versions, which Everfit's login gate checks) live in `src/apps.json`.

### Or environment variables

Env always wins over the stored session, which is what you want for containers and CI.

| Variable | Purpose |
| --- | --- |
| `EVERFIT_EMAIL`, `EVERFIT_PASSWORD` | Log in on demand, renew forever. Best for containers. |
| `EVERFIT_TOKEN` | Use an existing token, no password anywhere. Get one from `everfit login`. Expires ~10 days after issue and cannot renew itself. |
| `EVERFIT_DEVICE_ID` | Device id Everfit trusts after 2FA. `everfit login` generates and stores one, so you only need this with env-only credentials: run `everfit login` once, copy `deviceId` from the session file, and set it here. Otherwise every fresh process looks like a new device and gets a 2FA challenge it cannot answer. |
| `EVERFIT_TZ` | Timezone header. Defaults to the system timezone. |
| `EVERFIT_API_BASE` | Override the API host if your account is on a different backend shard. |
| `EVERFIT_STATE_DIR` | Where the session file lives. Defaults to `$XDG_CONFIG_HOME/everfit` or `~/.config/everfit`. |

Credentials are never accepted as tool arguments. A token passed per call would sit in the model's
context and in transcripts; keeping auth in the process is the reason there is no `login` **tool**,
only a `login` **command**.

### Statelessness and token expiry

Nothing is written to disk, ever. A token is treated as a *cache of a login*, not as state:

- With email + password the client is effectively stateless. It holds a token in memory for the
  process lifetime, re-logs-in automatically ~5 minutes before the token's `exp`, and also renews
  once on an unexpected `401` (revoked token, changed password, clock skew). Restart the process,
  or run it in a fresh container, and it simply logs in again. Nothing to rotate or refresh by hand.
- With `EVERFIT_TOKEN` alone there is no way to renew, so it stops working ~10 days after issue and
  fails with `token expired and no credentials to renew it`. Fine for a shell session or CI run;
  wrong for a long-lived MCP server install.

The token is a JWT carrying `profileId` (your client id) and `exp`, so the client reads both
locally and needs no extra configuration and no probe request. Everfit's login response does
include a `refresh_token`, but no refresh endpoint appears in the captured traffic — re-login is
the refresh path, which is why the password is the durable credential.

**Whichever you choose, the secret is plaintext at rest.** `everfit login` at least confines it to
one `600` file instead of an MCP config that other tools read, and keeps it out of shell history.
On a shared box, anyone who can read that file has your Everfit account. Never bake credentials
into a container or machine image — pass them at run time. Where you can live with the 10-day
ceiling, `login` without `--save-password` (or a bare `EVERFIT_TOKEN`) limits the blast radius; a
long-lived unattended install needs the password to keep working.

## MCP tools

| Tool | Does |
| --- | --- |
| `list_training_sessions(start_date?, end_date?, client_id?)` | Workouts in a date range (`YYYY-MM-DD`). Defaults to 7 days back through 14 days ahead, so past *and* upcoming sessions appear. Returns an `assignment_id` per workout. Trainer accounts pass `client_id` for a client's sessions. |
| `get_training_session(assignment_id)` | One workout: prescribed sections/exercises/sets plus what you logged. |
| `log_workout({assignment_id, completed_note?, rating?, duration_minutes?, start?, end?, sections?})` | **Writes.** Logs a workout I did (the app's tracking flow) — the assignment becomes `completed` and my coach sees it. Defaults to as-prescribed (every set done). Returns an `undo` command. |
| `reset_workout(assignment_id)` | **Writes, destructive** to logged data. Wipes a session log — the undo for `log_workout`. |
| `move_workout({assignment_id, date})` | **Writes.** Reschedules a workout. Returns an undo that moves it back. |
| `cancel_workout(assignment_id)` | **Writes.** Cancels the session, clearing its schedule and any logged result. No un-cancel exists. |
| `copy_workout({assignment_id, date, client_id?})` | **Writes.** Copies a workout to another day (or another client). Returns the new `assignment_id` and an `undo`. |
| `high_five_workout(assignment_id)` | **Visible write with no undo** — Everfit has no remove endpoint. Cheer one of my completed workouts. |
| `rate_workout({assignment_id, rating})` | **Writes.** Rates a completed workout 1-5. |
| `get_profile()` | Your client profile (name, units, timezone, trainer). |
| `list_activity_types(query?)` | Activity types available to `log_activity` (Run, Walk, Cycling, ...). |
| `log_activity({activity, duration_minutes \| end, start?, distance?, avg_heart_rate?, ...})` | **Writes.** Logs a cardio session your coach can see. Returns the new `activity_id` and an `undo` command. |
| `list_body_metrics()` | Body metrics this account tracks (weight, steps, body_fat, ...) with the units each accepts. Your coach controls the list. |
| `log_body_metric({metric, value, unit?, date?})` | **Writes.** Records a measurement, e.g. `{metric: "weight", value: 82.8}`. Returns the new `entry_id`. No API delete — remove mistakes in the app. |
| `get_macro_day(day?)` | Macro-nutrition day: the goal your coach set, consumed totals, and each logged meal with its `meal_id`. Defaults to today. |
| `get_macro_report(start_date?, end_date?)` | Daily macro totals vs goals over a range. Defaults to the last 7 days. |
| `log_meal({calories, name?, category?, day?, time?, protein?, carbs?, fat?})` | **Writes.** Logs a meal to the macro tracker (the app's quick-add). Returns the new `meal_id` and an `undo` command. |
| `remove_meal(meal_id)` | **Writes.** Deletes a logged meal — the undo for `log_meal`. |
| `list_saved_meals(query?)` | Saved meals — reusable templates created with `save_meal`, each with its nutrition. |
| `log_saved_meal({template_id, servings?, category?, day?, time?})` | **Writes.** Logs a saved template again, scaled by servings. Returns the new `meal_id` and an `undo` command. |
| `save_meal(meal_id)` | **Writes.** Saves a logged meal as a reusable template (the app's "Save meal"). Undo with `unsave_meal`. |
| `unsave_meal(meal_id)` | **Writes.** Removes a meal from the templates. The meal stays logged. |
| `get_macro_goals(type?, client_id?)` | Macro goals per day type (training_day / rest_day) — the targets `get_macro_day` measures against. |
| `set_macro_goal({protein, carbs, fat, calories?, type?, setting?, client_id?})` | **Writes.** Sets the macro goal (the server recomputes calories from the macros). Returns an `undo` that restores the previous goal. |
| `search_foods(query)` | Search the food database — foods `log_food` can log, with their nutrition. |
| `list_food_journal(search?, saved?)` | My food diary (distinct from `log_meal`'s quick-add tracker). |
| `log_food({name, calories, protein?, carbs?, fat?, servings?, category?, day?, image?})` | **Writes.** Logs a food item to the diary (the two-step shell + item flow). Returns an `undo` that removes both. |
| `delete_food({food_id, meal_id?})` | **Writes.** Deletes a diary entry — the undo for `log_food`. |
| `save_food({food_id, saved?})` | **Writes.** Saves/un-saves a diary entry as a reusable food. |
| `list_meal_plans()` | Meal plans assigned to me (feature-gated by the coach). |
| `list_habits()` | My habits today. |
| `create_workout({title, description?, sections})` | **Writes.** Creates a library workout without assigning it (trainer accounts). Returns the `workout_id` and an `undo`. |
| `delete_library_workout(workout_id)` | **Writes, destructive.** Deletes a library workout — the undo for `create_workout`/`save_workout_to_library`. |
| `save_workout_to_library({assignment_id, saved_logged_version?})` | **Writes.** Saves an assigned workout to my library for reuse. Returns the `workout_id` and an `undo`. |
| `set_client_feature({client_id, type, state})` | **Writes.** Toggles a feature on a client's app. Returns an `undo`. |
| `get_client_note({client_id, type?})` | My note or goal about a client (coaches only). |
| `set_client_note({client_id, content, type?})` / `clear_client_note(...)` | **Writes.** Write/clear my note about a client. |
| `resend_invite({client_id, email})` | **Sends a real email** — re-sends a client invitation. |
| `list_teammates()` | My co-coaches on the workspace. |
| `list_chat_rooms(search?, include_archived?)` | Chat conversations (the coach chat inbox) with names, unread counts and last messages. The 1:1 chat with your coach is the `direct` room. |
| `read_chat_messages(room_id?, limit?, before?)` | Messages of a conversation, oldest first. Defaults to your coach chat. `before` (a message `key`) pages further back. |
| `prepare_chat_message({message, room_id?, partner_id?, reply_to?})` | **Sends nothing.** Drafts a chat message: resolves the room and returns the exact request that would post it, then stops. |
| `send_chat_message({message, room_id?, partner_id?, reply_to?})` | **Sends.** The real thing — the other side sees it. Defaults to my coach chat. Returns an `undo` that soft-deletes to a visible tombstone. |
| `edit_chat_message({room_id, message_id, content})` | **Writes.** Edits my message (adds an 'edited' marker). The output carries the `previous` text to change it back. |
| `delete_chat_message({room_id, message_id})` | **Writes, no undo.** Soft-deletes my message to a 'deleted' tombstone. |
| `react_to_message({room_id, message_id, type?})` | **Writes.** Emoji reaction (like, heart, hi_five, ...). Returns an `undo`. |
| `unreact_to_message({room_id, message_id})` | Removes my reaction — the undo for `react_to_message`. |
| `list_clients(search?, include_archived?)` | My client roster (trainer accounts). Each `client_id` feeds the `client_id` parameters elsewhere. `include_archived` lists archived clients instead of active ones. |
| `get_client_overview(client_id)` | One client at a glance (trainer accounts): profile, training compliance (assigned vs tracked), feature toggles. |
| `list_workouts(search?)` | Workouts in my library that I can assign (trainer accounts). |
| `assign_workout({workout_id, client_id, date?})` | **Writes.** Puts a workout on a client's calendar — they see it. Returns the new `assignment_id` and an `undo` command. |
| `unassign_workout(assignment_id)` | **Writes.** Removes an assigned workout — the undo for `assign_workout`. |
| `create_and_assign_workout({client_id, title, description?, date?, sections})` | **Writes.** Composes a workout and puts it on a client's calendar in one step. Sections mirror `get_training_session`'s prescribed shape. Returns the `assignment_id` and an `undo` command. |
| `invite_client({first_name, last_name, email, client_type?, send_mail?})` | **Writes.** Creates a client record and emails them an invitation (unless `send_mail: false`). Returns the `client_id` and an `undo` command. |
| `delete_client(client_id)` | **Writes, destructive.** Removes a client from the roster — the undo for `invite_client`. |

`log_activity`, `log_body_metric`, `log_meal`, `remove_meal`, `log_saved_meal`, `save_meal`,
`unsave_meal`, `set_macro_goal`, `log_food`, `delete_food`, `save_food`, `log_workout`,
`reset_workout`, `move_workout`, `cancel_workout`, `copy_workout`,
`high_five_workout`, `rate_workout`, `assign_workout`, `unassign_workout`,
`create_and_assign_workout`, `invite_client`, `delete_client`, `edit_chat_message`,
`delete_chat_message`, `react_to_message`, `create_workout`, `delete_library_workout`,
`save_workout_to_library`, `set_client_feature`, `set_client_note`, `clear_client_note`,
`resend_invite` and `send_chat_message`
are the
only tools that write. Their
descriptions tell the model to confirm details
first and not to invent numbers, but that is a prompt,
not a guarantee — an agent can create real entries in your training log. Nothing an agent does is
permanent: remove a mistaken activity with `everfit delete-activity <id>` and a mistaken meal with
`remove_meal` (both return the exact undo command). Drop the write-tool registrations from
`src/server.mjs` if you want a strictly read-only server.

Chat is now a full write surface: `send_chat_message` delivers (confirmed with me first, every
 time — the descriptions say so), `prepare_chat_message` stays as the free-to-call dry run, and
 `edit_chat_message`/`delete_chat_message`/`react_to_message` manage what is already there. The
 delete is a visible tombstone, so the undo of a send is honest about its limits.

## CLI

```bash
everfit login [--save-password]        # store a session the MCP server reads
everfit whoami                         # who is logged in, when the token expires
everfit logout                         # delete the stored session
everfit sessions [start] [end]         # workouts, YYYY-MM-DD, default -7d..+14d
everfit days [start] [end]             # raw day-by-day payload, includes rest days
everfit workout <assignment_id>        # one workout, flattened
everfit workout-log <assignment_id> [--note ...] [--rating 1-5] [--duration 45] [--dry-run]
everfit workout-reset <assignment_id>   # the undo for workout-log
everfit workout-move <id> <date> | workout-copy <id> --date <d> [--client <id>]
everfit workout-cancel <id> | workout-highfive <id> | workout-rate <id> <1-5>
everfit macro-goal [--type ...] [--client <id>]
everfit macro-goal-set --protein 150 --carbs 200 --fat 60 [--type ...] [--client <id>]
everfit food-search <query> | food-journal [search] [--saved]
everfit food-log <name> --calories N [--protein G --carbs G --fat G] [--servings N]
everfit food-delete <food_id> [--meal <id>] | food-save <id> | food-unsave <id>
everfit meal-plans | habits
everfit workout-new <spec.json> | workout-save-library <assignment_id> [--logged]
everfit workout-delete-library <workout_id>
everfit client-note <id> | client-note-set <id> <content> | client-note-clear <id>
everfit client-feature <id> <type> on|off | client-resend-invite <id> <email> | teammates
everfit workout <assignment_id> --raw  # untouched API payload
everfit profile
everfit get <path> [k=v ...]           # any endpoint, e.g. get habits/client-today
```

`get` is the escape hatch for exploring endpoints this package does not wrap yet.

### Logging a cardio session

Cardio and other non-assigned activity is a **log activity**, a different object from a coach's
workout assignment. `everfit log` creates one, the same as "+ Activity" in the app:

```bash
everfit activities                     # popular activity types
everfit activities run                 # search: Run, Trail Run, ...
everfit log Run --duration 46 --distance 7.22km --hr 126
everfit log Run --start "2026-08-12T08:55" --end "2026-08-12T09:41" --distance 4.5mi --dry-run
everfit activity <activity_id>         # read one back
everfit edit <activity_id> --duration 46 --distance 7.22km
everfit edit <activity_id> --no-hr --note "felt easy"   # --no-<metric> clears one
everfit delete-activity <activity_id>  # remove it

everfit metrics                        # body metrics you can log, with their units
everfit weigh 82.8                     # shorthand for: metric weight 82.8
everfit metric weight 82.8 --unit lb --date 2026-09-04
everfit metric steps 9432
```

### Logging meals (macro tracking)

```bash
everfit meal-day                       # today: goal, consumed, meals
everfit meal-day 2026-12-13
everfit meal-report                    # daily totals vs goals, last 7 days
everfit meal-log "Chicken rice" --calories 650 --protein 40 --carbs 70 --fat 22 --category lunch
everfit meal-remove <meal_id>          # undo a log
everfit meal-templates [search]        # saved meals (templates)
everfit meal-save <meal_id>            # save a logged meal as a template
everfit meal-unsave <meal_id>
everfit meal-log-saved <template_id> [--servings 2] [--category lunch] [--day ...]
```

### The coach chat

```bash
everfit chat-rooms [search] [--archived]  # conversations with previews of the last message
everfit chat-messages [room_id] [--limit 20] [--before <message_key>]
everfit chat-compose "see you monday" [--room <id>]   # dry run: prints the request
everfit chat-send "see you monday" [--room <id>]      # sends it — they see it
everfit chat-edit <room_id> <message_id> <text>
everfit chat-delete <room_id> <message_id>            # soft-delete tombstone, no restore
everfit chat-react <room_id> <message_id> [type] | chat-unreact <room_id> <message_id>
```

- `chat-messages` defaults to the coach chat (the `direct` room) and returns messages oldest
  first. Pass a message's `key` as `--before` to page further back through history.
- `chat-compose` **sends nothing**: it prints the exact request the app would post and stops.
  `chat-send` is the one that delivers — its undo soft-deletes to a visible 'deleted' tombstone,
  so it is worth getting the text right first.
- Chat history lives in Firebase, not in the Everfit REST API — `chat-messages` therefore needs a
  runtime with a global `WebSocket` (Node ≥ 22, browsers, React Native).

### The coaching side (trainer accounts)

Coaches log in with the coach app's identity (the client app's login refuses trainer accounts):

```bash
EVERFIT_PROFILE=coach node src/cli.mjs login --app android-coach --save-password
```

The commands themselves are role-agnostic — `EVERFIT_PROFILE` picks the seat, and `--client`
says whose data on the shared commands:

```bash
everfit clients [search] [--archived]       # the roster, with last-engaged times
everfit client <client_id>                  # profile, compliance (tracked vs assigned), toggles
everfit sessions --client <id> [start] [end]   # their assigned workouts
everfit days --client <id> [start] [end]        # the raw calendar
everfit workout <assignment_id>             # one of their workouts in full
everfit workouts [search]                  # the library of workouts I can assign
everfit assign <workout_id> --client <id> [--date YYYY-MM-DD] [--dry-run]
everfit unassign <assignment_id>           # the undo for assign
everfit invite <first> <last> <email> [--type Online|In-Person] [--no-mail] [--dry-run]
everfit delete-client <client_id>          # the undo for invite
everfit assign-new <spec.json> --client <id> [--date ...] [--dry-run]
      # compose a workout and assign it; spec = {title, description?, sections}
      # sections are get_training_session's prescribed shape — sets take
      # {reps: "4-6", weight: "100kg"} style, and units resolve against the catalog
```

- `client`'s compliance block is the "are they keeping up" glance: assigned vs. tracked
  workouts for the last 7/14 days and per week.
- **`assign` writes** — the client sees the workout on their calendar. `--dry-run` prints the
  request without sending, and the output's `undo` field is the exact `unassign` command (both
  endpoints round-trip verified).
- Everything client-side works from the coach's seat too: the training/metric/macro reads take a
  `client` parameter (that is all the app does differently), so `sessions --client` is the same
  shaping as `sessions`.
- An account can hold both a trainer and a client profile (coaches who are clients too): the
  client app's login then picks the client profile, so the plain `everfit login` stores that one
  alongside the coach session under its own `EVERFIT_PROFILE`.

- `--duration` is minutes. With no `--start`, the session is assumed to have just ended.
- Metric flags: `--distance --hr --calories --elevation --cadence --power --reps`. A bare number
  uses the field's default unit (**miles** for distance), so pass `7.22km` if you mean km.
- Each activity type accepts only some metrics. Run takes `distance`, `avg_heart_rate` and `calories`,
  and anything else is rejected with the list it does accept rather than being silently dropped.
- `--dry-run` prints the payload without sending it.
- `metric`/`weigh` take the metric's own unit unless you pass `--unit`; a metric with several units
  and no stored preference asks for one rather than guessing. `--date` accepts `YYYY-MM-DD` (logged
  at local noon) or a full ISO time. There is no delete... Remove a bad entry in the app.
- `edit` merges: the API replaces the whole record, so the client reads the current activity first
  and carries over anything you did not pass. Clear a single metric with `--no-hr`, `--no-distance`
  and so on. `rating` cannot be changed — the API accepts the field and ignores it (verified), so
  the existing value is preserved.

## Library

The package entry point is the MCP server, since that is the primary artifact. The API client is a
subpath import, and needs no MCP:

```js
import { createClient } from "everfit-mcp/client";

const everfit = createClient(); // or { email, password, token, clientId, timezone, baseUrl }
const sessions = await everfit.listTrainingSessions({ start_date: "2026-08-01" });
const detail = await everfit.getTrainingSession(sessions[0].assignment_id);
const habits = await everfit.get("habits/client-today"); // raw GET, any endpoint
```

Also exported from `everfit-mcp/client`: `decodeToken`, `mdy`, `setStr`, `sections`, `statusName`,
`summarizeAssignment`, `EverfitError` (carries `.status`, `.path`, `.body`). Importing
`everfit-mcp` gives you the MCP `server` object and its configured `everfit` client; it only
speaks stdio when run as a script, so importing it is side-effect free.

### Layout

```
src/server.mjs   MCP server (package entry point, `everfit-mcp` bin)
src/client.mjs   Everfit API client, no deps, no Node built-ins
src/coach.mjs    coach-side (trainer) methods, composed into the client
src/firebase.mjs chat message history (Firebase Realtime Database wire protocol)
src/apps.json    app identities + versions Everfit's login gate checks
src/store.mjs    session file handling (Node-only, kept out of the client)
src/cli.mjs      `everfit` bin: login/whoami/logout and direct endpoint access
test/index.mjs   npm test
```

## Known gaps

What is deliberately *not* covered, kept here so it stays a choice rather than an accident.
`docs/openapi.json` marks each endpoint as exercised or documented-only for the fine detail.

**Broken or absent server-side (nothing to wrap):**

- `export-pdf/export-workout` answers 500 on the live API regardless of inputs (2026-12-20).
- Editing a logged workout via the coach's `assignment/coach-update-tracked-workout` silently
  no-ops; the reliable edit is `workout-reset` + `workout-log` again (track refuses a second time).
- Body-metric entries have **no delete** — a mistaken weight can only be removed in the app.
- Chat message deletion is a soft delete (tombstone), and high-fives are add-once: neither has a
  real undo, and the tools say so.
- The chat *first-message* path (`inbox/v2/sendMessage`, which creates a room) is schema-verified
  from the app's models but was never exercised live — the API refuses to message a client who
  has not joined yet ("You cannot message this client type"), and every joined client already
  had a room.

**Deep surfaces, deliberately unwrapped:**

- Autoflow (automations), forum, booking/scheduling, marketplace & payments, scan-meal and
  recipes, notifications, media uploads (chat attachments), client groups/segments.
- Smaller assignment chores not worth their own tools: reorder/move exercises, section-level
  save-to-library, workout comments, achievement-seen marking, PDF-print settings, `.../start`
  (session start — `workout-log` covers the result), `.../preview`.
- Habit *completion* (only `habits/client-today` is wrapped; logging habit ticks is not).

**Infra trivia not wired:**

- `auth/refresh_token` (sessions renew by re-login instead), passkeys, 2FA resend,
  `switch_platform_token`, and the chat room-state actions (`openChat`/`ping`/`markUnread`/
  `archiveRoom` — reading deliberately marks nothing read).

## Development

```bash
npm test              # offline: response shaping, token/expiry logic, session store, prompts
node src/cli.mjs login   # run the CLI from a clone without installing
claude mcp add everfit-dev -- node "$PWD/src/server.mjs"   # register the working tree
```

See [HACKING.md](HACKING.md) for information on HTTP endpoint and header discovery,
notes on API quirks, and how to rediscover when Everfit changes the app.

## License

MIT — see [LICENSE](LICENSE).
