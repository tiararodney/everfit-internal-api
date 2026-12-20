// Offline self-check of the client's response shaping. Run: npm test
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mdy, setStr, sections, statusName, createClient, decodeToken, bodyMetricEntry, summarizeChatRoom, summarizeChatMessage, identityHeaders, markPrescribedDone } from "../src/client.mjs";
import { wireQuery } from "../src/firebase.mjs";
import { summarizeClient } from "../src/coach.mjs";
import { clearSession, permissionWarning, readSession, sessionPath, storedClientOptions, writeSession } from "../src/store.mjs";

assert.equal(mdy("2026-08-13"), "08-13-2026");

// --- app identities: versions live in apps.json; the server gates logins on them (14_109) ---
{
  // Byte-identical to what the iOS client has always sent — a change here is a behaviour change.
  assert.deepEqual(identityHeaders("ios-client"), {
    "x-app-type": "ios-client",
    "user-agent": "everfit/3.99.1 (io.everfit.appv2; build:2; iOS 27.2.0) Alamofire/5.12.2",
    agent: "ios",
    "agent-app-build": "3.99.1 (2)",
    "agent-device-os": "27.2",
  });
  // The coach app's identity is name (build) with its versionCode, as its BuildConfig declares.
  assert.deepEqual(identityHeaders("android-coach"), {
    "x-app-type": "android-coach",
    "user-agent": "okhttp/4.12.0",
    agent: "android",
    "agent-app-build": "2.94.1 (10976)",
    "agent-device-os": "35 (15)",
    accept: "application/json",
  });
  assert.throws(() => identityHeaders("no-such-app"), /everfit login --list-apps/);
}
assert.equal(mdy("08-13-2026"), "08-13-2026"); // already API format, passed through
// Negative offsets are future dates — the default end_date needs them to show upcoming workouts.
{
  const future = mdy(undefined, -14);
  const past = mdy(undefined, 7);
  const asDate = (s) => new Date(`${s.slice(6)}-${s.slice(0, 2)}-${s.slice(3, 5)}`);
  assert.ok(asDate(future) > new Date(), `default end_date must be in the future, got ${future}`);
  assert.ok(asDate(past) < new Date(), `default start_date must be in the past, got ${past}`);
  assert.equal(Math.round((asDate(future) - asDate(past)) / 864e5), 21); // 7 back + 14 ahead
}

const ts = {
  weight: { value: "100", set_unit: { title: "kg" } },
  reps: { value: "4-6" },
  rpe: { value: "8" },
  rest: { value: "120" },
  is_completed: true,
};
assert.equal(setStr(ts), "100kg x4-6 @RPE8 rest120 [done]");
assert.equal(setStr({ reps: { value: "" } }), "-");

assert.equal(statusName(2), "completed");
assert.equal(statusName(7), 7); // unknown code passes through

const out = sections([
  { title: " ", format: "regular", exercises: [{ supersets: [{ exercise: { title: "Bench" }, training_sets: [ts] }] }] },
]);
assert.equal(out[0].title, null); // blank trainer title collapses
assert.equal(out[0].exercises[0].exercise, "Bench");
assert.deepEqual(sections(undefined), []);

// --- token handling: a token is a cache of a login, never the source of truth ---
const jwt = (claims) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const inDays = (n) => Math.floor((Date.now() + n * 864e5) / 1000);

const decoded = decodeToken(jwt({ profileId: "abc", teamId: "t1", is_trainer: false, exp: inDays(10) }));
assert.equal(decoded.clientId, "abc"); // clientId comes free from the token, no config needed
assert.ok(decoded.expiresAt > Date.now());
assert.deepEqual(decodeToken("not-a-jwt"), {}); // garbage in, no throw

delete process.env.EVERFIT_EMAIL;
delete process.env.EVERFIT_PASSWORD;
delete process.env.EVERFIT_TOKEN;

// No creds, no token: fails with the setup message instead of hitting the network.
await assert.rejects(createClient().getProfile(), /EVERFIT_EMAIL/);

// Token past its exp and no password to renew it: refuse up front, and say why.
await assert.rejects(
  createClient({ token: jwt({ profileId: "abc", exp: inDays(-1) }) }).getProfile(),
  /token expired and no credentials/,
);

// Password present: an expired token is silently replaced, no 401 round trip needed.
{
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push(String(url));
    if (String(url).endsWith("/auth/login/"))
      return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
    assert.equal(opts.headers["x-access-token"], jwt({ profileId: "abc", exp: inDays(10) }));
    return new Response(JSON.stringify({ data: { day_data: [] } }));
  };
  try {
    const c = createClient({ email: "e", password: "p", token: jwt({ profileId: "abc", exp: inDays(-1) }) });
    await c.getProfile();
    assert.ok(calls[0].endsWith("/auth/login/"), "expired token should trigger login first");
    await c.getProfile();
    assert.equal(calls.filter((u) => u.endsWith("/auth/login/")).length, 1, "fresh token should be reused");
  } finally {
    globalThis.fetch = realFetch;
  }
}

// A 401 on a token we believed was valid (revoked, password changed) renews once and retries.
{
  let logins = 0;
  let gets = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/login/")) {
      logins++;
      return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
    }
    gets++;
    return gets === 1 ? new Response("nope", { status: 401 }) : new Response(JSON.stringify({ data: { ok: true } }));
  };
  try {
    const c = createClient({ email: "e", password: "p", token: jwt({ profileId: "abc", exp: inDays(10) }) });
    assert.deepEqual(await c.getProfile(), { ok: true });
    assert.equal(logins, 1);
    assert.equal(gets, 2); // retried after renewing
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Concurrent cold starts share one login instead of racing several.
{
  let logins = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/login/")) {
      logins++;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
    }
    return new Response(JSON.stringify({ data: {} }));
  };
  try {
    const c = createClient({ email: "e", password: "p" });
    await Promise.all([c.getProfile(), c.getProfile(), c.getProfile()]);
    assert.equal(logins, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- logActivity: resolves field and unit ids from the library, or refuses ---
{
  const RUN_LIBRARY = {
    _id: "lib-run",
    name: "Run",
    icon: "🏃",
    background_icon_color: "#FCF5DE",
    log_activity_fields: [
      {
        _id: "f-cal",
        unique_code: "calories",
        unit_category: { default_unit: { unique_code: "kcal" }, units: [{ _id: "u-kcal", unique_code: "kcal" }] },
      },
      {
        _id: "f-dist",
        unique_code: "distance",
        unit_category: {
          default_unit: { unique_code: "mi" },
          units: [
            { _id: "u-mi", unique_code: "mi" },
            { _id: "u-km", unique_code: "km" },
          ],
        },
      },
      {
        _id: "f-hr",
        unique_code: "avg_heart_rate",
        unit_category: { default_unit: { unique_code: "bpm" }, units: [{ _id: "u-bpm", unique_code: "bpm" }] },
      },
    ],
  };
  const realFetch = globalThis.fetch;
  let posted = null;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/auth/login/"))
      return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
    if (u.includes("/log-activity-libraries/lib-run")) return new Response(JSON.stringify({ data: RUN_LIBRARY }));
    if (u.includes("/log-activity-categories/v2/section"))
      return new Response(JSON.stringify({ data: [{ unique_code: "cardio", libraries: [{ _id: "lib-run", name: "Run" }] }] }));
    if (u.endsWith("/log-activities")) {
      posted = JSON.parse(opts.body);
      return new Response(JSON.stringify({ data: { _id: "act-1", ...posted } }));
    }
    throw new Error(`unexpected request: ${u}`);
  };
  try {
    const c = createClient({ email: "e", password: "p" });

    await c.logActivity({
      activity: "Run",
      start: "2026-08-12T00:55:00.000Z",
      durationMinutes: 46,
      metrics: { distance: "7.22km", avg_heart_rate: 126, calories: null }, // null is dropped, not sent as 0
      note: "easy",
    });
    assert.equal(posted.log_activity_library, "lib-run");
    assert.equal(posted.icon, "🏃"); // icon/colour copied from the library, as the app does
    assert.equal(posted.start_time, "2026-08-12T00:55:00.000Z");
    assert.equal(posted.end_time, "2026-08-12T01:41:00.000Z"); // duration applied
    assert.deepEqual(posted.tracking_fields, [
      { log_activity_field: "f-dist", unit: "u-km", value: 7.22 }, // explicit unit honoured
      { log_activity_field: "f-hr", unit: "u-bpm", value: 126 }, // bare number takes default unit
    ]);

    // A bare distance must use the library's default unit (mi), not guess km.
    await c.logActivity({ libraryId: "lib-run", start: "2026-08-12T00:00:00Z", durationMinutes: 30, metrics: { distance: 5 } });
    assert.deepEqual(posted.tracking_fields, [{ log_activity_field: "f-dist", unit: "u-mi", value: 5 }]);

    // Refuse rather than silently drop what the API would ignore.
    await assert.rejects(
      c.logActivity({ libraryId: "lib-run", start: "2026-08-12T00:00:00Z", durationMinutes: 5, metrics: { power: 200 } }),
      /does not accept "power"/,
    );
    await assert.rejects(
      c.logActivity({ libraryId: "lib-run", start: "2026-08-12T00:00:00Z", durationMinutes: 5, metrics: { distance: "5furlongs" } }),
      /unit must be one of: mi, km/,
    );
    await assert.rejects(
      c.logActivity({ libraryId: "lib-run", start: "2026-08-12T00:00:00Z", end: "2026-08-11T00:00:00Z" }),
      /end time must be after start/,
    );
    await assert.rejects(c.logActivity({ libraryId: "lib-run", start: "not a date", durationMinutes: 5 }), /unparseable start/);
    await assert.rejects(c.logActivity({ libraryId: "lib-run", start: "2026-08-12T00:00:00Z" }), /needs end or durationMinutes/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- updateActivity: the API replaces the whole record, so omitted fields must be carried over ---
{
  const LIBRARY = {
    _id: "lib-run",
    name: "Run",
    icon: "🏃",
    background_icon_color: "#FCF5DE",
    log_activity_fields: [
      {
        _id: "f-cal",
        unique_code: "calories",
        unit_category: { default_unit: { unique_code: "kcal" }, units: [{ _id: "u-kcal", unique_code: "kcal" }] },
      },
      {
        _id: "f-dist",
        unique_code: "distance",
        unit_category: {
          default_unit: { unique_code: "mi" },
          units: [
            { _id: "u-mi", unique_code: "mi" },
            { _id: "u-km", unique_code: "km" },
          ],
        },
      },
      {
        _id: "f-hr",
        unique_code: "avg_heart_rate",
        unit_category: { default_unit: { unique_code: "bpm" }, units: [{ _id: "u-bpm", unique_code: "bpm" }] },
      },
    ],
  };
  const EXISTING = {
    _id: "act-1",
    name: "Run",
    log_activity_library: { _id: "lib-run" },
    icon: "🏃",
    background_icon_color: "#FCF5DE",
    rating: 4,
    log_type: "normal",
    note: "original",
    start_time: "2026-08-12T00:55:00.000Z",
    end_time: "2026-08-12T01:41:00.000Z",
    tracking_fields: [
      { log_activity_field: { unique_code: "distance" }, value: 10, unit: { unique_code: "km" } },
      { log_activity_field: { unique_code: "avg_heart_rate" }, value: 140, unit: { unique_code: "bpm" } },
    ],
  };
  const realFetch = globalThis.fetch;
  let patched = null;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/auth/login/"))
      return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
    if (u.includes("/log-activity-libraries/lib-run")) return new Response(JSON.stringify({ data: LIBRARY }));
    if (u.includes("/log-activities/act-1")) {
      if (opts.method === "PATCH") {
        patched = JSON.parse(opts.body);
        return new Response(JSON.stringify({ data: { ...EXISTING, ...patched } }));
      }
      return new Response(JSON.stringify({ data: EXISTING }));
    }
    throw new Error(`unexpected request: ${u}`);
  };
  try {
    const c = createClient({ email: "e", password: "p" });

    // Changing only the duration must not drop the metrics or the note.
    await c.updateActivity("act-1", { durationMinutes: 46 });
    assert.equal(patched.note, "original");
    assert.equal(patched.end_time, "2026-08-12T01:41:00.000Z"); // 55 + 46 min
    assert.deepEqual(patched.tracking_fields, [
      { log_activity_field: "f-dist", unit: "u-km", value: 10 },
      { log_activity_field: "f-hr", unit: "u-bpm", value: 140 },
    ]);

    // Changing one metric leaves the others intact, units included.
    await c.updateActivity("act-1", { metrics: { distance: "7.22km" } });
    assert.deepEqual(patched.tracking_fields, [
      { log_activity_field: "f-dist", unit: "u-km", value: 7.22 },
      { log_activity_field: "f-hr", unit: "u-bpm", value: 140 },
    ]);

    // null removes just that metric.
    await c.updateActivity("act-1", { metrics: { avg_heart_rate: null } });
    assert.deepEqual(patched.tracking_fields, [{ log_activity_field: "f-dist", unit: "u-km", value: 10 }]);

    // Adding a metric that was not there before.
    await c.updateActivity("act-1", { metrics: { calories: 600 } });
    assert.ok(patched.tracking_fields.some((f) => f.log_activity_field === "f-cal" && f.value === 600));

    // rating is passed through untouched — the API ignores changes to it.
    assert.equal(patched.rating, 4);

    await assert.rejects(c.updateActivity("act-1", { end: "2026-08-11T00:00:00Z" }), /end time must be after start/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- device id + 2FA: login needs x-device-token; an untrusted id gets an emailed code to verify ---
{
  const realFetch = globalThis.fetch;
  const seen = [];
  const trusted = new Set();
  globalThis.fetch = async (url, opts) => {
    seen.push({ url: String(url), headers: opts.headers, body: opts.body });
    // As observed live: verify-otp succeeds without a token, and from then on the device is trusted.
    if (String(url).endsWith("/2fa/verify-otp")) {
      trusted.add(opts.headers["x-device-token"]);
      return new Response(JSON.stringify({ data: { verified: true } }));
    }
    if (!trusted.has(opts.headers["x-device-token"]))
      return new Response(JSON.stringify({ requires_2fa: true, two_fa_token: "2fa-t" }));
    return new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }));
  };
  try {
    // No way to ask for the code (the MCP server): say how to fix it instead of hanging.
    await assert.rejects(createClient({ email: "e", password: "p", deviceId: "DEV-1" }).login(), /2FA.*everfit login/);
    assert.equal(seen[0].headers["x-device-token"], "DEV-1");

    seen.length = 0;
    const s = await createClient({ email: "e", password: "p", deviceId: "DEV-1", getOtp: async () => " 123456 " }).login();
    assert.equal(s.clientId, "abc");
    const verify = seen[1];
    assert.match(verify.url, /\/auth\/2fa\/verify-otp$/);
    assert.equal(verify.headers["x-access-token"], "2fa-t"); // the 2FA token stands in for the access token
    assert.equal(verify.headers["x-device-token"], "DEV-1"); // same id gets trusted
    assert.deepEqual(JSON.parse(verify.body), { code: "123456", two_fa_token: "2fa-t" });
    assert.ok(seen[2].url.endsWith("/auth/login/"), "re-login after verify to get a real token");
    assert.ok(s.token && s.expiresAt > Date.now() + 864e5, "session must carry the token, not a stub");

    // No id given: a random one is still sent, since login is refused without any.
    seen.length = 0;
    await createClient({ email: "e", password: "p", getOtp: async () => "1" }).login();
    assert.match(seen[0].headers["x-device-token"], /^[0-9A-F-]{36}$/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- error bodies: condensed for humans and model context, full body kept on the error ---
{
  const realFetch = globalThis.fetch;
  const html = "<html>\n<head><title>502 Bad Gateway</title></head>\n<body>...</body>\n</html>";
  globalThis.fetch = async (url) =>
    String(url).endsWith("/auth/login/")
      ? new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }))
      : new Response(html, { status: 502 });
  try {
    const e = await createClient({ email: "e", password: "p" }).getProfile().catch((err) => err);
    assert.match(e.message, /502 Bad Gateway \(upstream gateway error, usually transient/);
    assert.doesNotMatch(e.message, /<html>/); // the page itself must not reach the message
    assert.equal(e.body, html); // still available for debugging
    assert.equal(e.status, 502);
  } finally {
    globalThis.fetch = realFetch;
  }

  // A JSON API error surfaces just its message.
  globalThis.fetch = async (url) =>
    String(url).endsWith("/auth/login/")
      ? new Response(JSON.stringify({ token: jwt({ profileId: "abc", exp: inDays(10) }), user: { _id: "abc" } }))
      : new Response(JSON.stringify({ error: "E_NOT_FOUND", message: "Log activity not found" }), { status: 404 });
  try {
    const e = await createClient({ email: "e", password: "p" }).getActivity("nope").catch((err) => err);
    assert.match(e.message, /404 Log activity not found/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Each app identity logs in on its own endpoint and shard; the trainer gate is per identity.
{
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers, body: init.body?.toString() });
    return new Response(JSON.stringify({ token: jwt({ profileId: "t1", is_trainer: true, exp: inDays(10) }), user: { _id: "t1" } }));
  };
  try {
    await createClient({ email: "e", password: "p", deviceId: "DEV-1", app: "android-coach" }).login();
    const coach = calls[0];
    assert.match(coach.url, /api-prod3\.everfit\.io\/api\/v3\/auth\/login$/, "coach login goes to v3/auth/login on its shard");
    assert.equal(coach.headers["x-app-type"], "android-coach");
    assert.equal(coach.headers["x-device-token"], "DEV-1"); // login without a device id is refused
    assert.ok(coach.headers["x-request-id"], "every call carries a request id");

    calls.length = 0;
    await createClient({ email: "e", password: "p", deviceId: "DEV-1" }).login();
    assert.match(calls[0].url, /api-prod4\.everfit\.io\/api\/auth\/login\/$/, "default identity stays the iOS client");
    assert.equal(calls[0].headers["x-app-type"], "ios-client");
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- session store: state lives in a file the user owns, not in the MCP config or model context ---
{
  const dir = mkdtempSync(join(tmpdir(), "everfit-store-"));
  process.env.EVERFIT_STATE_DIR = dir;
  const path = sessionPath();
  assert.equal(readSession(path), null); // absent session is normal, not an error

  writeSession({ email: "e@x.com", token: "t", clientId: "abc", expiresAt: 123 }, path);
  assert.equal(readSession(path).email, "e@x.com");
  assert.equal(statSync(path).mode & 0o777, 0o600, "session file must not be world/group readable");
  assert.equal(permissionWarning(path), null);

  chmodSync(path, 0o644);
  assert.match(permissionWarning(path), /chmod 600/); // warn, don't hard-fail

  // Rewriting an existing session must re-tighten the mode, not inherit the loose one.
  writeSession({ token: "t2" }, path);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  // Env beats the stored session, so containers and CI can override without editing files.
  writeSession({ email: "stored@x.com", password: "sp", token: "st", clientId: "sc" }, path);
  process.env.EVERFIT_EMAIL = "env@x.com";
  assert.equal(storedClientOptions(path).email, "env@x.com");
  assert.equal(storedClientOptions(path).password, "sp"); // unset in env, falls back to stored
  delete process.env.EVERFIT_EMAIL;
  assert.equal(storedClientOptions(path).email, "stored@x.com");

  // A renewed token is written back, so the next process start does not need to log in again.
  storedClientOptions(path).onSession({ token: "renewed", clientId: "abc", expiresAt: 999 });
  assert.equal(readSession(path).token, "renewed");
  assert.equal(readSession(path).password, "sp", "renewal must not drop the stored password");

  // With no session file, onSession must not create one out of env-only config.
  clearSession(path);
  storedClientOptions(path).onSession({ token: "x", clientId: "y", expiresAt: 1 });
  assert.equal(readSession(path), null, "env-only config must not start persisting state");

  rmSync(dir, { recursive: true, force: true });
  delete process.env.EVERFIT_STATE_DIR;
}

// --- named profiles: a client account and a coach account coexist, each with its own shard ---
{
  const dir = mkdtempSync(join(tmpdir(), "everfit-profile-"));
  process.env.EVERFIT_STATE_DIR = dir;

  // The default profile is plain session.json; EVERFIT_PROFILE selects a named one.
  process.env.EVERFIT_PROFILE = "coach";
  const coachPath = sessionPath();
  assert.match(coachPath, /session\.coach\.json$/);
  delete process.env.EVERFIT_PROFILE;
  assert.match(sessionPath(), /session\.json$/);
  assert.notEqual(sessionPath(), coachPath);

  // The session records the shard its token belongs to; env still wins.
  writeSession({ email: "c@x.com", token: "t", baseUrl: "https://app.everfit.io/api" }, coachPath);
  assert.equal(storedClientOptions(coachPath).baseUrl, "https://app.everfit.io/api");
  process.env.EVERFIT_API_BASE = "https://example.invalid/api";
  assert.equal(storedClientOptions(coachPath).baseUrl, "https://example.invalid/api");
  delete process.env.EVERFIT_API_BASE;

  // Renewal must keep the shard next to the token — a renewed token on the wrong base is useless.
  storedClientOptions(coachPath).onSession({ token: "t2", clientId: "x", expiresAt: 1 });
  assert.equal(readSession(coachPath).baseUrl, "https://app.everfit.io/api");

  rmSync(dir, { recursive: true, force: true });
  delete process.env.EVERFIT_STATE_DIR;
}

// The interactive prompts only misbehave on a real tty — readline in terminal mode erases anything
// written to the terminal behind its back, which silently swallowed the prompt twice. Needs a pty,
// so this runs only where expect(1) exists.
if (existsSync("/usr/bin/expect")) {
  const dir = mkdtempSync(join(tmpdir(), "everfit-tty-"));
  const script = join(dir, "login.exp");
  writeFileSync(
    script,
    [
      "set timeout 20",
      // Unreachable API: we only care about the prompts, not a successful login.
      `spawn env EVERFIT_STATE_DIR=${dir} EVERFIT_API_BASE=http://127.0.0.1:1 ` +
        `${process.execPath} ${fileURLToPath(new URL("../src/cli.mjs", import.meta.url))} login`,
      'expect "Everfit email: "',
      'send "typed@example.com\\r"',
      'expect "Password: "',
      'send "hunter2\\r"',
      "expect eof",
    ].join("\n"),
  );
  const r = spawnSync("/usr/bin/expect", [script], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  assert.match(r.stdout, /Everfit email: /, "email prompt was erased by readline");
  assert.match(r.stdout, /typed@example\.com/, "typed email should echo");
  assert.match(r.stdout, /Password: /, "password prompt was erased by readline");
  assert.doesNotMatch(r.stdout, /hunter2/, "password must never be echoed to the terminal");
}

// client.mjs must load and work with no `process` and no `Buffer` — Hermes/RN, browsers, Workers.
{
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `const p = ${JSON.stringify(new URL("../src/client.mjs", import.meta.url).href)};
     delete globalThis.process; delete globalThis.Buffer;
     const m = await import(p);
     const t = "x." + btoa(JSON.stringify({ profileId: "abc", exp: 2 ** 40 })) + ".y";
     if (m.decodeToken(t).clientId !== "abc") throw new Error("decodeToken broke");
     if (m.createClient({ token: t }).session.clientId !== "abc") throw new Error("createClient broke");`,
  ]);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0, `client.mjs needs Node globals: ${stderr}`);
}

// The server must serve when executed as a script — including through a bin symlink, which is how
// every MCP client launches it. Regression guard: a realpath mismatch here silently serves nothing.
const { execPath } = process;
const link = join(tmpdir(), `everfit-mcp-test-${process.pid}.mjs`);
symlinkSync(fileURLToPath(new URL("../src/server.mjs", import.meta.url)), link);
try {
  const child = spawn(execPath, [link], { env: { ...process.env, EVERFIT_EMAIL: "x", EVERFIT_PASSWORD: "y" } });
  child.stdin.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }) + "\n",
  );
  let stdout = "";
  for await (const chunk of child.stdout) {
    stdout += chunk;
    if (stdout.includes("\n")) break;
  }
  child.kill();
  assert.match(stdout, /"serverInfo"/, "server did not respond to initialize when run as a script");
} finally {
  unlinkSync(link);
}


// --- body metrics: the catalog owns the unit ids, so resolution is where this can go wrong ---
{
  const KG = "5c40aa79690c9d44eafb575c";
  const LB = "5c40aa79690c9d44eafb575d";
  const catalog = [
    {
      unique_code: "weight",
      name: "Weight",
      unit: { _id: KG },
      category: { units: [{ _id: LB, unique_code: "lb" }, { _id: KG, unique_code: "kg" }] },
    },
    { unique_code: "steps", name: "Steps", category: { units: [{ _id: "s1", unique_code: "steps" }] } },
    { unique_code: "neck_65d5", name: "Neck", category: { units: [{ _id: "c1", unique_code: "cm" }, { _id: "i1", unique_code: "in" }] } },
  ];
  // The metric's own unit wins when none is asked for — not the first in the list.
  assert.deepEqual(bodyMetricEntry(catalog, "weight", 82.8), { unique_code: "weight", value: 82.8, unit: KG });
  assert.equal(bodyMetricEntry(catalog, "weight", 182, "lb").unit, LB);
  assert.equal(bodyMetricEntry(catalog, "weight", "182lb").unit, LB); // unit suffix on the value
  assert.equal(bodyMetricEntry(catalog, "Weight", 82.8).value, 82.8); // display name
  assert.equal(bodyMetricEntry(catalog, "neck", 40, "cm").unique_code, "neck_65d5"); // team-scoped code
  assert.equal(bodyMetricEntry(catalog, "steps", 9000).unit, "s1"); // sole unit needs no default
  assert.throws(() => bodyMetricEntry(catalog, "vo2", 50), /available: weight, steps/);
  assert.throws(() => bodyMetricEntry(catalog, "weight", 82.8, "stone"), /must be one of: lb, kg/);
  assert.throws(() => bodyMetricEntry(catalog, "neck", 40), /needs an explicit unit/); // ambiguous
  assert.throws(() => bodyMetricEntry(catalog, "weight", "heavy"), /unparseable/);
}

// logBodyMetric shapes the POST body the iOS app sends, and buckets a bare date at local noon.
{
  const sent = [];
  const client = createClient({ token: jwt({ profileId: "c1", exp: inDays(10) }), clientId: "c1" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    sent.push({ u, body: init?.body && JSON.parse(init.body) });
    const data = u.includes("get-full-list-client-body-metric")
      ? [{ unique_code: "weight", name: "Weight", unit: { _id: "kgid" }, category: { units: [{ _id: "kgid", unique_code: "kg" }] } }]
      : { _id: "e1", metric_code: "weight", value: 82.8, day: "09-04-2026" };
    return new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });
  };
  try {
    const e = await client.logBodyMetric({ metric: "weight", value: 82.8, date: "2026-09-04" });
    assert.equal(e._id, "e1");
    const post = sent.at(-1);
    assert.match(post.u, /body-metric-entry\/add-entry$/);
    assert.equal(post.body.client, "c1");
    assert.equal(post.body.unique_code, "weight");
    assert.equal(post.body.value, 82.8);
    assert.equal(post.body.unit, "kgid");
    // Local noon, so the server's day bucket cannot slip a day either side of UTC.
    assert.equal(new Date(post.body.date).getDate(), 4);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- meals: quick-add shape is minimal on purpose (input_type/source trigger a server-side bug) ---
{
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init.body;
    sent.push({ u, body });
    if (u.endsWith("/auth/login/"))
      return new Response(JSON.stringify({ token: jwt({ profileId: "c1", exp: inDays(10) }), user: { _id: "c1" } }));
    if (u.endsWith("/macro/add-meal"))
      return new Response(JSON.stringify({ data: { _id: "journal-1", value: "macro-1", day: body.day, title: body.title } }));
    if (u.includes("get-macro-day-view"))
      return new Response(
        JSON.stringify({
          data: {
            meals: [
              {
                _id: "meal-1",
                title: "Chicken rice",
                category_name: "lunch",
                logged_time: "2026-12-13T12:00:00.000Z",
                value: { _id: "macro-1", calories: 500, protein: 30, carbs: 60, fat: 15 },
              },
            ],
            mealSummary: { value: { calories: 500 } },
            goal: { value: { calories: 1825 } },
          },
        }),
      );
    if (u.endsWith("/macro/remove-meal")) return new Response(JSON.stringify({ success: true }));
    throw new Error(`unexpected request: ${u}`);
  };
  try {
    const c = createClient({ email: "e", password: "p" });
    const logged = await c.logMeal({ name: "Chicken rice", category: "lunch", calories: 500, protein: 30, carbs: 60, fat: 15, day: "2026-12-13" });
    const post = sent.find((s) => s.u.endsWith("/macro/add-meal")).body;

    // The regression contract: these fields make the server create the record WITHOUT its
    // meal entry (rollup-only ghost, undeletable). Verified against the live API 2026-12-13.
    assert.equal("input_type" in post, false, "input_type must never be sent");
    assert.equal("source" in post, false, "source must never be sent");
    assert.equal("food_type" in post, false, "food_type must never be sent");
    assert.equal(post.day, "12-13-2026");
    assert.deepEqual(post.macro, { type: "gram", protein: 30, carbs: 60, fat: 15, calories: 500 });
    assert.equal(post.title, "Chicken rice");
    assert.equal(post.category_name, "lunch");
    assert.ok(post.logged_time);

    // The deletable id comes from the day listing, joined via the macro doc id.
    assert.equal(logged.meal_id, "meal-1");
    assert.equal(logged.macro_id, "macro-1");

    await c.removeMeal(logged.meal_id);
    const del = sent.find((s) => s.u.endsWith("/macro/remove-meal")).body;
    assert.deepEqual(del, { client: "c1", mealId: "meal-1" });

    await assert.rejects(c.logMeal({ calories: 100, category: "brunch" }), /category must be one of/);
    await assert.rejects(c.logMeal({ name: "x" }), /needs calories/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- saved meals: templates carry their own nutrition; re-logging is scaling + add-meal ---
{
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init.body;
    sent.push({ u, method: init.method ?? "GET", body });
    if (u.endsWith("/auth/login/"))
      return new Response(JSON.stringify({ token: jwt({ profileId: "c1", exp: inDays(10) }), user: { _id: "c1" } }));
    if (u.includes("/macro-saved-meal?") || u.endsWith("/macro-saved-meal"))
      return new Response(
        JSON.stringify({
          data: {
            data: [
              {
                _id: "tpl-1",
                macro_meal_id: "meal-1",
                title: "Oats",
                source: "QUICK_ADD",
                input_value_as_text: "1 bowl",
                nutrition: { calories: 300, protein: 10, carbs: 50, fat: 8 },
              },
            ],
          },
        }),
      );
    if (u.includes("/macro-saved-meal/macro-meals/")) return new Response(JSON.stringify({ success: true }));
    if (u.endsWith("/macro/add-meal"))
      return new Response(JSON.stringify({ data: { _id: "journal-2", value: "macro-2", day: body.day, title: body.title } }));
    if (u.includes("get-macro-day-view"))
      return new Response(
        JSON.stringify({
          data: {
            meals: [
              {
                _id: "meal-2",
                title: "Oats x2",
                value: { _id: "macro-2", calories: 600, protein: 20, carbs: 100, fat: 16 },
              },
            ],
          },
        }),
      );
    throw new Error(`unexpected request: ${u}`);
  };
  try {
    const c = createClient({ email: "e", password: "p" });

    const list = await c.listSavedMeals();
    assert.equal(list[0].template_id, "tpl-1");
    assert.equal(list[0].meal_id, "meal-1");
    assert.equal(list[0].serving, "1 bowl");

    // The API's 422 message humanizes the enum ("updated at"), but only snake_case
    // values pass — "updated at"/"title lowercase" are rejected in any encoding.
    const listReq = sent.find((s) => s.method === "GET" && s.u.includes("/macro-saved-meal?"));
    assert.match(listReq.u, /sorter=updated_at/);
    assert.doesNotMatch(listReq.u, /updated(%20|\+)at/);

    // Save/unsave: id goes in both path and body, exactly as the app sends it.
    await c.setMealSaved("meal-1", true);
    const patch = sent.find((s) => s.method === "PATCH");
    assert.match(patch.u, /macro-saved-meal\/macro-meals\/meal-1$/);
    assert.deepEqual(patch.body, { mealId: "meal-1", is_saved: true });

    // Re-logging scales the template's macros and routes through the quick-add body.
    const logged = await c.logSavedMeal({ template_id: "tpl-1", servings: 2 });
    const post = sent.filter((s) => s.u.endsWith("/macro/add-meal")).at(-1).body;
    assert.deepEqual(post.macro, { type: "gram", protein: 20, carbs: 100, fat: 16, calories: 600 });
    assert.equal(post.title, "Oats"); // the template's name, unless overridden
    assert.equal("input_type" in post, false);
    assert.equal("source" in post, false);
    assert.equal(logged.meal_id, "meal-2");

    await assert.rejects(c.logSavedMeal({ template_id: "tpl-1", servings: 0 }), /positive number/);
    await assert.rejects(c.logSavedMeal({ template_id: "nope" }), /no saved meal/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- coach chat: rooms and messages shape, and the write path stops before sending ---
{
  const room = summarizeChatRoom({
    room_id: "r1",
    type: "direct",
    room_name: "CKC Onlinecoaching Christian",
    unread: 2,
    chat_user: { _id: "u1", first_name: "Christian", last_name: "K" },
    last_message: {
      message_id: "-PKEY",
      sender: "u1",
      sender_info: { first_name: "Christian", last_name: "K" },
      content: "hi",
      time: 1797353379406,
    },
  });
  assert.equal(room.partner.name, "Christian K");
  assert.equal(room.last_message.key, "-PKEY"); // the paging cursor for getChatMessages
  assert.equal(room.last_message.sent_at, new Date(1797353379406).toISOString());

  const msg = summarizeChatMessage("-PKEY", {
    content: "hello",
    sender: "u1",
    sender_info: { first_name: "Christian", last_name: "K" },
    timestamp: 1797353379406,
  });
  assert.equal(msg.from, "Christian K");
  assert.equal(msg.text, "hello");
  assert.equal(msg.deleted, undefined); // absent, not false — keeps output small
  assert.equal(summarizeChatMessage("k2", { was_deleted: true, system_message_type: 3 }).deleted, true);
}

// wireQuery mirrors the app's paging: orderByKey().limitToLast(n), endAt(key) inclusive.
assert.deepEqual(wireQuery({ limit: 20 }), { i: ".key", l: 20, vf: "r" });
assert.deepEqual(wireQuery({ limit: 20, endAt: "-PKEY" }), { i: ".key", l: 20, vf: "r", ep: "-PKEY" });
assert.deepEqual(wireQuery({}), { i: ".key" });

// composeChatMessage builds the app's two send bodies but must never POST them.
{
  const ROOMS = {
    data: {
      total: 1,
      data: [
        {
          room_id: "r1",
          type: "direct",
          room_name: "Coach",
          chat_user: { _id: "u1", first_name: "Christian", last_name: "K" },
          last_message: { message_id: "-PKEY", sender: "u1", content: "hi", time: 1 },
        },
      ],
    },
  };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    sent.push({ u: String(url), method: init.method ?? "GET", body: init.body && JSON.parse(init.body) });
    return new Response(JSON.stringify(ROOMS), { headers: { "content-type": "application/json" } });
  };
  try {
    const c = createClient({ token: jwt({ profileId: "c1", exp: inDays(10) }), clientId: "c1" });

    // Existing room: the app's MessageRequest for POST v2/inbox/messages.
    const prepared = await c.composeChatMessage({ message: "  see you monday  " });
    assert.equal(prepared.status, "not sent");
    assert.deepEqual(prepared.request, {
      method: "POST",
      path: "v2/inbox/messages",
      body: { room_id: "r1", message: "see you monday" },
    });
    assert.equal(prepared.to.name, "Coach");

    // Quoting: the reply id rides along as reply_message_id.
    const quoted = await c.composeChatMessage({ message: "yes", roomId: "r1", replyTo: "-PKEY" });
    assert.equal(quoted.request.body.reply_message_id, "-PKEY");

    // No room yet: the create-room body keeps chat_id and drops room_id.
    const first = await c.composeChatMessage({ message: "hi", partnerId: "u1" });
    assert.deepEqual(first.request, {
      method: "POST",
      path: "inbox/v2/sendMessage",
      body: { message: "hi", chat_id: "u1" },
    });

    await assert.rejects(c.composeChatMessage({ message: "   " }), /non-empty message/);
    await assert.rejects(c.composeChatMessage({ message: "x", roomId: "r1", partnerId: "u1" }), /not both/);
    await assert.rejects(c.composeChatMessage({ message: "x", roomId: "nope" }), /no chat room nope/);

    assert.equal(
      sent.filter((s) => s.method !== "GET").length,
      0,
      "compose must not send anything — the write path stops before the POST",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// getChatMessages reads history from Firebase: the wire auth and query shapes are the contract,
// and the `before` bound is inclusive on the wire, so the boundary message must be dropped.
{
  const realFetch = globalThis.fetch;
  const realWS = globalThis.WebSocket;
  const sockets = [];
  const FakeWS = class {
    constructor(url) {
      this.url = String(url);
      this.sent = [];
      sockets.push(this);
      setTimeout(() => this.onopen?.(), 0);
    }
    send(s) {
      const m = JSON.parse(s);
      this.sent.push(m);
      const r = m.d.r;
      if (m.d.a === "auth") {
        // The auth reply echoes the token back and arrives split into two transport frames.
        const doc = JSON.stringify({ t: "d", d: { r, b: { s: "ok", d: { auth: { user_id: "me" } } } } });
        const half = Math.ceil(doc.length / 2);
        this.onmessage?.({ data: "2" });
        this.onmessage?.({ data: doc.slice(0, half) });
        this.onmessage?.({ data: doc.slice(half) });
      } else if (m.d.a === "q") {
        this.onmessage?.({ data: JSON.stringify({ t: "d", d: { b: { p: m.d.b.p, d: FakeWS.value } } }) });
        this.onmessage?.({ data: JSON.stringify({ t: "d", d: { r, b: { s: "ok", d: {} } } }) });
      }
    }
    close() {}
  };
  globalThis.WebSocket = FakeWS;
  FakeWS.value = {
    "-PK2": { content: "second", sender: "u1", timestamp: 2 },
    "-PK1": { content: "first", sender: "me", timestamp: 1 },
  };
  const chatPosts = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (init.method && init.method !== "GET") chatPosts.push({ u, method: init.method, body: init.body && JSON.parse(init.body) });
    if (u.includes("get-firebase-token")) return new Response(JSON.stringify({ firebase_token: "custom-tok" }));
    if (u.includes("signInWithCustomToken")) return new Response(JSON.stringify({ idToken: "id-tok" }));
    return new Response(JSON.stringify({ data: { total: 0, data: [] } }));
  };
  try {
    const c = createClient({ token: jwt({ profileId: "c1", exp: inDays(10) }), clientId: "c1" });
    const got = await c.getChatMessages({ roomId: "r1", limit: 20 });
    assert.deepEqual(
      got.messages.map((m) => m.key),
      ["-PK1", "-PK2"],
      "messages come oldest first",
    );
    const ws = sockets[0];
    assert.match(ws.url, /wss:\/\/everfit-136b3\.firebaseio\.com\/\.ws\?v=5&ns=everfit-136b3$/);
    const auth = ws.sent.find((m) => m.d.a === "auth");
    assert.deepEqual(auth.d.b, { cred: "id-tok" }); // bare cred: noauth/gauth are refused by the server
    const q = ws.sent.find((m) => m.d.a === "q");
    assert.equal(q.d.b.p, "messages/r1");
    assert.deepEqual(q.d.b.q, { i: ".key", l: 20, vf: "r" });

    // Paging: one extra message is asked for and the inclusive boundary is filtered out.
    FakeWS.value = { "-PK1": { content: "first", sender: "me", timestamp: 1 }, "-PK0": { content: "old", sender: "me", timestamp: 0 } };
    const older = await c.getChatMessages({ roomId: "r1", limit: 1, before: "-PK1" });
    assert.deepEqual(
      older.messages.map((m) => m.key),
      ["-PK0"],
    );
    const q2 = sockets.at(-1).sent.find((m) => m.d.a === "q");
    assert.deepEqual(q2.d.b.q, { i: ".key", l: 2, vf: "r", ep: "-PK1" });

    // The chat extras (round-trip verified live on a self-chat 2026-12-20): edit carries the
    // previous text for an undo, delete is a soft delete with none, reactions add and remove.
    FakeWS.value = { "-PK2": { content: "second", sender: "u1", timestamp: 2 } };
    const edited = await c.editChatMessage({ roomId: "r1", messageId: "-PK2", content: "new text" });
    assert.equal(edited.previous, "second");
    const edit = chatPosts.find((s) => s.u.endsWith("v2/inbox/messages/edit"));
    assert.deepEqual(edit.body, { room_id: "r1", message_id: "-PK2", content: "new text" });

    const deleted = await c.deleteChatMessage({ roomId: "r1", messageId: "-PK2" });
    assert.equal(deleted.undo, null); // soft delete — nothing restores the text
    assert.deepEqual(chatPosts.find((s) => s.u.endsWith("inbox/deleteMessage")).body, {
      chat_id: "c1",
      message_id: "-PK2",
      room_id: "r1",
    });

    const reacted = await c.reactToChatMessage({ roomId: "r1", messageId: "-PK2", type: "hi_five" });
    assert.equal(reacted.undo, "everfit chat-unreact r1 -PK2");
    assert.deepEqual(chatPosts.find((s) => s.method === "PUT").body, {
      target_type: "chat_message",
      inbox_room_id: "r1",
      inbox_message_id: "-PK2",
      type: "hi_five",
    });
    await c.unreactToChatMessage({ roomId: "r1", messageId: "-PK2" });
    assert.match(chatPosts.find((s) => s.method === "DELETE").u, /reaction\?target_type=chat_message&inbox_room_id=r1&inbox_message_id=-PK2$/);
    await assert.rejects(c.editChatMessage({ roomId: "r1" }), /needs roomId and messageId/);

    // sendChatMessage composes through composeChatMessage and then POSTs it — the one method
    // that crosses the line (round-trip verified live 2026-12-20). Its undo is the soft delete.
    globalThis.WebSocket = realWS; // send goes over REST, no firebase read needed
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      chatPosts.push({ u, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) });
      if (u.includes("v2/inbox/rooms"))
        return new Response(JSON.stringify({ data: { total: 1, data: [{ room_id: "r1", type: "direct", room_name: "Coach" }] } }), {
          headers: { "content-type": "application/json" },
        });
      return new Response(JSON.stringify({ data: { message_id: "-PK9", room_id: "r1", content: "hello there" } }), {
        headers: { "content-type": "application/json" },
      });
    };
    const sentMsg = await c.sendChatMessage({ message: "hello there", roomId: "r1" });
    assert.deepEqual(
      { room_id: sentMsg.room_id, message_id: sentMsg.message_id, sent: sentMsg.sent },
      { room_id: "r1", message_id: "-PK9", sent: true },
    );
    assert.equal(sentMsg.undo, "everfit chat-delete r1 -PK9");
    const post = chatPosts.find((s) => s.method === "POST" && s.u.endsWith("v2/inbox/messages"));
    assert.deepEqual(post.body, { room_id: "r1", message: "hello there" });
    await assert.rejects(c.sendChatMessage({ message: "  " }), /non-empty message/);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realWS;
  }
}

// --- coach side: roster summaries, and the shared endpoints read a client with `client` ---
{
  // summarizeClient trims the roster row to what a coach needs.
  const s = summarizeClient({
    _id: "c1",
    first_name: "Kris",
    last_name: "Wilson",
    email: "k@demo",
    timezone: "America/Los_Angeles",
    client_type: "In-Person",
    client_connection: 1,
    is_archived: false,
    last_engaged: 1797353379406,
  });
  assert.equal(s.client_id, "c1");
  assert.equal(s.name, "Kris Wilson");
  assert.equal(s.last_engaged, new Date(1797353379406).toISOString());
  assert.equal(s.archived, false);

  const calls = [];
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    sent.push({ u, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) });
    const data = u.includes("clients_mobile_list")
      ? { data: [{ _id: "c1", first_name: "Kris", last_name: "Wilson", is_archived: false }], total: 1 }
      : u.includes("dashboard/mobile")
      ? { data: { last7Days: { total: 3, tracked: 1 } } }
      : u.includes("feature_preferences")
      ? { data: [{ type: "training", title: "Training", state: true }] }
      : u.includes("simple_client_profile")
      ? { data: { _id: "c1", first_name: "Kris", last_name: "Wilson", trainers: [{ trainer: "t1", active: true, updatedAt: 1 }] } }
      : u.endsWith("workout/v2/assign")
      ? { data: { _id: "a1", day: "12-28-2026" } }
      : u.endsWith("trainer/invite")
      ? { data: { _id: "c2", full_name: "API Smoke", email: "api-smoke@example.com" } }
      : u.endsWith("workout/v2/assignment/add")
      ? { data: { _id: "a2", day: "12-29-2026" } }
      : u.includes("unit/category/list")
      ? { data: [{ name: "Weight", unique_code: "weight", default_unit: { unique_code: "kg" }, units: [{ _id: "u-kg", unique_code: "kg", title: "kg", name: "Kilogram" }, { _id: "u-lb", unique_code: "lb", title: "lb", name: "Pound" }] }] }
      : u.includes("list_mobile")
      ? { data: [{ _id: "w1", title: "Lower Body" }], total: 1 }
      : u.includes("assignments/mobile")
      ? { day_data: [] }
      : u.includes("get-full-list-client-body-metric")
      ? { data: [] }
      : { data: {} };
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  };
  try {
    const c = createClient({ token: jwt({ profileId: "t1", is_trainer: true, exp: inDays(10) }), clientId: "t1" });

    const roster = await c.listClients({ q: "kris" });
    assert.equal(roster.total, 1);
    assert.equal(roster.clients[0].client_id, "c1");
    assert.match(calls.at(-1), /trainer\/v2\/clients_mobile_list\?/);
    assert.match(calls.at(-1), /search=kris/);

    const profile = await c.getClientProfile("c1");
    assert.equal(profile.trainers[0].id, "t1");
    assert.deepEqual(await c.getClientCompliance("c1"), { last7Days: { total: 3, tracked: 1 } });
    assert.equal((await c.getClientFeatures("c1"))[0].enabled, true);

    // The shared client-side reads take a `client` override — same endpoints, the coach's seat.
    await c.listTrainingSessions({ client: "c1" });
    assert.match(calls.at(-1), /workout\/v2\/assignments\/mobile\?/);
    assert.match(calls.at(-1), /client=c1/);
    await c.listBodyMetrics({ client: "c1" });
    assert.match(calls.at(-1), /clientId=c1/);

    // The coach write: the app's {workout, client, date, timezone} to workout/v2/assign,
    // and the delete endpoint as its undo (round trip verified live 2026-12-20).
    assert.equal((await c.listWorkouts()).workouts[0].workout_id, "w1");
    const assigned = await c.assignWorkout({ workout: "w1", client: "c1", date: "2026-12-28" });
    assert.equal(assigned.assignment_id, "a1");
    assert.equal(assigned.undo, "everfit unassign a1");
    const post = sent.find((s) => s.method === "POST");
    assert.match(post.u, /workout\/v2\/assign$/);
    assert.equal(post.body.workout, "w1");
    assert.equal(post.body.client, "c1");
    assert.equal(post.body.date, "2026-12-28");
    assert.ok(post.body.timezone, "the endpoint refuses an assign without a timezone");
    await assert.rejects(c.assignWorkout({ client: "c1" }), /needs a workout id/);
    await assert.rejects(c.assignWorkout({ workout: "w1" }), /needs a client id/);

    await c.unassignWorkout("a1");
    assert.match(sent.find((s) => s.method === "DELETE").u, /workout\/v2\/assignment\/a1\/delete$/);

    // invite_client writes {client_info, send_mail} — the app's shape — and delete_client is the
    // app's two-step undo: archive first, delete second (a direct delete is refused with 406).
    const invited = await c.inviteClient({ firstName: "API", lastName: "Smoke", email: "api-smoke@example.com", clientType: "Online", sendMail: false });
    assert.equal(invited.client_id, "c2");
    assert.equal(invited.undo, "everfit delete-client c2");
    const invite = sent.find((s) => s.method === "POST" && s.u.endsWith("trainer/invite"));
    assert.deepEqual(invite.body, {
      client_info: { first_name: "API", last_name: "Smoke", email: "api-smoke@example.com", client_type: "Online" },
      send_mail: false,
    });
    await assert.rejects(c.inviteClient({ lastName: "x", email: "e" }), /needs a first name/);

    await c.removeClient("c2");
    const steps = sent.filter((s) => s.method === "POST" && /archive-clients|trainer\/client\/delete/.test(s.u));
    assert.match(steps[0].u, /archive-clients$/);
    assert.deepEqual(steps[0].body, { clients: ["c2"] });
    assert.match(steps[1].u, /trainer\/client\/delete$/);
    assert.deepEqual(steps[1].body, { clients: ["c2"] });

    // The builder: friendly sections map onto sections_target[].exercises[].supersets[], sets
    // become value objects ("100kg" splits into value + set_unit), and the undo is the plain
    // assignment delete — the workout a builder assignment carries lives inside it.
    const built = await c.addAssignment({
      client: "c1",
      title: "Test WOD",
      date: "2026-12-29",
      sections: [
        {
          title: "Main",
          type: "workout",
          format: "regular",
          exercises: [{ exercise: "ex1", sets: [{ reps: "4-6", weight: "100kg" }, { reps: 5, is_completed: true }] }],
        },
      ],
    });
    assert.equal(built.assignment_id, "a2");
    assert.equal(built.undo, "everfit unassign a2");
    const add = sent.find((s) => s.method === "POST" && s.u.endsWith("workout/v2/assignment/add"));
    assert.equal(add.body.day, "12-29-2026"); // YYYY-MM-DD in, the API's MM-DD-YYYY out
    assert.equal(add.body.author, "t1"); // the logged-in trainer
    assert.equal(add.body.share, 0);
    const ss = add.body.sections_target[0].exercises[0].supersets[0];
    assert.equal(ss.exercise, "ex1");
    // exercise_instance is required by the wire (a superset without it is silently dropped).
    assert.deepEqual(ss.exercise_instance, { exercise: "ex1", title: "" });
    // "100kg" splits into value + the catalog's FULL unit document — a partial set_unit like
    // {title: "kg"} makes the server 500.
    assert.deepEqual(ss.training_sets[0], {
      reps: { value: "4-6" },
      weight: { value: "100", set_unit: { _id: "u-kg", unique_code: "kg", title: "kg", name: "Kilogram" } },
    });
    assert.deepEqual(ss.training_sets[1], { reps: { value: "5" }, is_completed: true });
    await assert.rejects(
      c.addAssignment({ client: "c1", title: "x", sections: [{ exercises: [{ exercise: "ex1", sets: [{ weight: "100stone" }] }] }] }),
      /unknown weight unit/,
    );
    await assert.rejects(c.addAssignment({ client: "c1", title: "x" }), /at least one section/);
    await assert.rejects(c.addAssignment({ title: "x", sections: [{}] }), /needs a client id/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- training log: the app's track flow ({timezone, ISO start/end, sections}) and its undo ---
{
  // markPrescribedDone is the "did it as prescribed" mapping: every set completed, ids intact.
  const tree = [
    {
      _id: "s1",
      title: "Main",
      exercises: [{ supersets: [{ _id: "ss1", exercise: "ex1", training_sets: [{ _id: "t1", reps: { value: "5" }, is_completed: false }] }] }],
    },
  ];
  const done = markPrescribedDone(tree);
  assert.equal(done[0].exercises[0].supersets[0].training_sets[0].is_completed, true);
  assert.equal(done[0].exercises[0].supersets[0]._id, "ss1"); // ids pass through to the wire

  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    sent.push({ u, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) });
    const data = u.includes("get-assignment")
      ? { data: { day: "12-31-2026", client: "c1", sections_target: [] } }
      : u.endsWith("/track")
      ? { data: { status: 2, sections_complete: [{}] } }
      : u.includes("update-workout-date")
      ? { data: { day: "01-06-2027" } }
      : u.endsWith("/copy")
      ? { data: { _id: "a3", day: "01-07-2027" } }
      : { data: {} };
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  };
  try {
    const c = createClient({ token: jwt({ profileId: "c1", exp: inDays(10) }), clientId: "c1", timezone: "Europe/Berlin" });
    const logged = await c.logWorkout({
      assignmentId: "a1",
      sections: done,
      completedNote: "felt good",
      rating: 4,
      durationMinutes: 45,
      end: "2026-12-31T10:45:00.000Z",
    });
    assert.equal(logged.status, "completed");
    assert.equal(logged.undo, "everfit workout-reset a1");
    const post = sent.find((s) => s.method === "POST" && s.u.endsWith("/track"));
    assert.equal(post.body.timezone, "Europe/Berlin");
    assert.equal(post.body.date, "2026-12-31T10:45:00.000Z"); // the session end — the API calls it `date`
    assert.equal(post.body.duration, 2700); // seconds
    assert.equal(post.body.completed_note, "felt good");
    assert.equal(post.body.rating, 4);
    assert.equal(post.body.sections[0].exercises[0].supersets[0].training_sets[0].is_completed, true);
    await assert.rejects(c.logWorkout({ assignmentId: "a1" }), /sets marked done/);

    await c.resetWorkout("a1");
    assert.match(sent.find((s) => s.method === "POST" && s.u.endsWith("/reset")).u, /assignment\/a1\/reset$/);

    // The lifecycle: move (its undo moves it back), copy (its undo unassigns the copy),
    // cancel/high-five (add-once, honestly no undo), rate (completed only, hence 1-5 check).
    const moved = await c.moveWorkout("a1", { date: "2027-01-06" });
    assert.equal(moved.day, "01-06-2027");
    assert.equal(moved.undo, "everfit workout-move a1 12-31-2026");
    assert.match(sent.find((s) => s.method === "PUT" && s.u.endsWith("update-workout-date/a1")).body.date, /^\d{4}-\d{2}-\d{2}$/); // YYYY-MM-DD — this endpoint's convention

    const copied = await c.copyWorkout("a1", { date: "2027-01-07" });
    assert.equal(copied.assignment_id, "a3");
    assert.equal(copied.undo, "everfit unassign a3");
    const cp = sent.find((s) => s.method === "POST" && s.u.endsWith("/copy"));
    assert.equal(cp.body.assignment, "a1");
    assert.equal(cp.body.client, "c1"); // defaults to the assignment's own client

    assert.equal((await c.cancelWorkout("a1")).undo, null); // no un-cancel exists
    assert.equal((await c.highFive("a1")).undo, null); // add-once, no remove endpoint
    await c.rateWorkout("a1", 3);
    assert.deepEqual(sent.find((s) => s.method === "PUT" && s.u.endsWith("updateResult")).body, { rating: 3 });
    await assert.rejects(c.rateWorkout("a1", 7), /1-5/);
    await assert.rejects(c.moveWorkout("a1", {}), /needs a date/);
    await assert.rejects(c.copyWorkout("a1"), /needs a date/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- nutrition: macro goals (set + restore) and the two-step food journal ---
{
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    sent.push({ u, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) });
    const data = u.includes("get-macro-goal")
      ? { data: [{ type: "training_day", setting: "all_macro", updatedAt: 1, value: { calories: 1800, protein: 110, carbs: 160, fat: 80 } }] }
      : u.endsWith("set-macro-goal")
      ? { data: { value: { calories: 2030, protein: 140, carbs: 210, fat: 70 } } }
      : u.endsWith("macro/add-meal")
      ? { data: { value: "m1", title: "Oats", day: "12-20-2026", logged_time: "x", category_name: "snack" } }
      : u.includes("get-macro-day-view")
      ? { data: { meals: [{ _id: "meal1", title: "Oats", value: { _id: "m1" } }] } }
      : u.endsWith("log-food-macros") && init.method === "POST"
      ? { data: { _id: "f1" } }
      : { data: {} };
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  };
  try {
    const c = createClient({ token: jwt({ profileId: "c1", exp: inDays(10) }), clientId: "c1" });

    // Goals: the wire is {type, macro: {...}, setting} — MacroSetGoalRequest — and the undo
    // restores the previous numbers (the server recomputes calories from P*4+C*4+F*9).
    const goal = await c.setMacroGoal({ protein: 140, carbs: 210, fat: 70, calories: 2100 });
    assert.deepEqual(goal.goal, { calories: 2030, protein: 140, carbs: 210, fat: 70 });
    assert.equal(goal.undo, "everfit macro-goal-set --type training_day --setting all_macro --protein 110 --carbs 160 --fat 80");
    const gp = sent.find((s) => s.u.endsWith("set-macro-goal"));
    assert.deepEqual(gp.body.macro, { type: "gram", calories: 2100, protein: 140, carbs: 210, fat: 70 });
    assert.equal(gp.body.setting, "all_macro");
    await assert.rejects(c.setMacroGoal({ protein: 1 }), /needs protein, carbs and fat/);

    // The food journal is two steps: the add-meal shell plus the log-food-macros item (whose
    // `image` demands a URI), joined back to the shell's meal_id by the day listing.
    const food = await c.logFood({ name: "Oats", calories: 300, protein: 10, category: "snack" });
    assert.deepEqual({ food_id: food.food_id, meal_id: food.meal_id }, { food_id: "f1", meal_id: "meal1" });
    assert.equal(food.undo, "everfit food-delete f1 --meal meal1");
    const fi = sent.find((s) => s.method === "POST" && s.u.endsWith("log-food-macros"));
    assert.equal(fi.body.macro_log, "m1");
    assert.match(fi.body.image, /^https:\/\//); // the endpoint rejects a non-URI image
    assert.deepEqual(fi.body.nutrition, { type: "gram", calories: 300, protein: 10, carbs: 0, fat: 0 });

    await c.deleteFood("f1", { mealId: "meal1" });
    assert.match(sent.find((s) => s.method === "DELETE").u, /log-food-macros\/delete\/f1$/);
    assert.ok(sent.some((s) => s.u.endsWith("macro/remove-meal") && s.body.mealId === "meal1"));

    // A failed item must not leave a phantom shell meal behind.
    const bad = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) =>
      String(url).endsWith("log-food-macros") && init.method === "POST"
        ? new Response("nope", { status: 400 })
        : bad(url, init);
    await assert.rejects(c.logFood({ name: "X", calories: 1 }), /log-food-macros/);
    assert.ok(sent.some((s) => s.u.endsWith("macro/remove-meal") && s.body.mealId === "meal1"), "rollback removes the shell");
    globalThis.fetch = bad;
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- coach extras: library create/save, client notes and features, resend, teammates ---
{
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    sent.push({
      u,
      method: init.method ?? "GET",
      body: init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body && JSON.parse(init.body),
    });
    const data = u.includes("unit/category/list")
      ? { data: [] }
      : u.endsWith("workout/v2/add")
      ? { data: { _id: "w9", title: "WOD" } }
      : u.includes("saveToLibrary")
      ? { data: { _id: "w10" } }
      : u.includes("feature_preferences")
      ? { data: [{ type: "training", state: true }] }
      : u.includes("client_info/detail")
      ? { data: "my note" }
      : u.includes("team/list_member")
      ? { data: [{ _id: "t2", first_name: "Co", last_name: "Coach", email: "co@x" }] }
      : { data: {} };
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  };
  try {
    const c = createClient({ token: jwt({ profileId: "t1", is_trainer: true, exp: inDays(10) }), clientId: "t1" });

    // createWorkout stores the tree under `sections` (assignments call theirs sections_target).
    const w = await c.createWorkout({ title: "WOD", sections: [{ title: "Main", exercises: [{ exercise: "ex1", sets: [{ reps: 5 }] }] }] });
    assert.equal(w.undo, "everfit workout-delete-library w9");
    const add = sent.find((s) => s.u.endsWith("workout/v2/add"));
    assert.ok(Array.isArray(add.body.sections) && add.body.sections.length === 1);
    assert.equal("sections_target" in add.body, false);
    await c.deleteLibraryWorkout("w9");
    assert.ok(sent.some((s) => s.method === "DELETE" && s.u.endsWith("workout/v2/delete/w9")));

    // saveToLibrary carries is_logged (the app's two variants).
    const saved = await c.saveWorkoutToLibrary("a1", { isLogged: true });
    assert.equal(saved.workout_id, "w10");
    assert.equal(saved.undo, "everfit workout-delete-library w10");
    assert.deepEqual(sent.find((s) => s.u.includes("saveToLibrary")).body, { is_logged: true });

    // Feature toggle is form-encoded (the PUT's Retrofit fields) and the undo flips it back.
    const feat = await c.setClientFeature({ client: "c1", type: "training", state: false });
    assert.equal(feat.undo, "everfit client-feature c1 training on");
    const fu = sent.find((s) => s.u.includes("feature_preferences/update"));
    assert.deepEqual(fu.body, { client: "c1", type: "training", state: "false" });

    // Notes: the same endpoint writes and clears (empty content is the app's own removal flow).
    const note = await c.setClientNote({ client: "c1", content: "my note" });
    assert.equal(note.undo, "everfit client-note-clear c1 --type note");
    assert.deepEqual(sent.find((s) => s.u.endsWith("client_info/add")).body, { client: "c1", type: "note", content: "my note" });
    assert.equal((await c.getClientNote({ client: "c1" })).content, "my note");
    await c.clearClientNote({ client: "c1" });
    assert.equal(sent.filter((s) => s.u.endsWith("client_info/add")).at(-1).body.content, "");

    // Resend sends a real email — the body is the app's {invite_to_connect, email}.
    const rr = await c.resendInvite("c2", "api-smoke@example.com");
    assert.equal(rr.sent, true);
    assert.deepEqual(sent.find((s) => s.u.includes("client/resend/")).body, { invite_to_connect: true, email: "api-smoke@example.com" });

    assert.equal((await c.listTeammates())[0].name, "Co Coach");
    await assert.rejects(c.setClientNote({ client: "c1" }), /needs content/);
    await assert.rejects(c.createWorkout({ title: "x" }), /at least one section/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log("ok");
