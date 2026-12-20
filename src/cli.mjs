#!/usr/bin/env node
// Poke the Everfit API directly, and manage the stored session the MCP server reads.
//   node cli.mjs login [--save-password]     log in and store the session (prompts, hidden input)
//   node cli.mjs whoami                      show who is logged in and when the token expires
//   node cli.mjs logout                      delete the stored session
//   node cli.mjs sessions [start] [end]      list workouts (YYYY-MM-DD, default last 7 days)
//   node cli.mjs days [start] [end]          raw day-by-day payload, includes rest days
//   node cli.mjs workout <id> [--raw]        one workout
//   node cli.mjs profile
//   node cli.mjs activities [search]         activity types available to log
//   node cli.mjs log Run --duration 46 --distance 7.22km --hr 126   log a cardio session
//   node cli.mjs edit <id> --duration 46 --distance 7.5km   change a logged activity
//   node cli.mjs activity <id> | delete-activity <id>
//   node cli.mjs metrics                     body metrics you can log, with their units
//   node cli.mjs weigh 82.8 [--unit kg] [--date 2026-09-04]   log a body metric
//   node cli.mjs metric weight 82.8 [--unit kg] [--date ...]
//   node cli.mjs get <path> [k=v ...]        any endpoint, e.g. get habits/client-today
// Env (EVERFIT_EMAIL/PASSWORD, EVERFIT_TOKEN) overrides the stored session.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { createClient, decodeToken, markPrescribedDone } from "./client.mjs";
import APPS from "./apps.json" with { type: "json" };
import { clearSession, permissionWarning, readSession, sessionPath, storedClientOptions, writeSession } from "./store.mjs";

const [cmd, ...rest] = process.argv.slice(2);

// Flags that take a value; everything else starting with -- is a boolean. Listing them explicitly
// keeps `workout <id> --raw` from swallowing a following positional argument.
// Short CLI flag -> the API's field code.
const METRIC_FLAGS = {
  distance: "distance",
  hr: "avg_heart_rate",
  calories: "calories",
  elevation: "elevation_gain",
  cadence: "avg_cadence",
  power: "power",
  reps: "reps",
};
const VALUE_FLAGS = new Set(["start", "end", "duration", "note", "library", "unit", "date", "day", "time", "category", "protein", "carbs", "fat", "servings", "name", "limit", "before", "room", "partner", "reply", "app", "client", "type", "setting", "meal", "image", ...Object.keys(METRIC_FLAGS)]);
const opts = {};
const args = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith("--")) {
    args.push(a);
    continue;
  }
  const [key, inline] = a.slice(2).split(/=(.*)/s);
  if (inline !== undefined) opts[key] = inline;
  else if (VALUE_FLAGS.has(key) && rest[i + 1] !== undefined) opts[key] = rest[++i];
  else opts[key] = true;
}
const flags = new Set(Object.keys(opts).map((k) => `--${k}`)); // back-compat for boolean checks
const out = (v) => console.log(JSON.stringify(v, null, 2));
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/**
 * Read one line. On a TTY it prompts, and hidden=true suppresses the echo so a password stays off
 * the screen. Piped stdin gets no prompt and no readline terminal handling — forcing terminal mode
 * on a pipe emits escape codes and hangs, so `printf 'email\npassword\n' | everfit login` works.
 */
let pipedLines = null; // read the pipe once: closing readline mid-stream drops buffered lines

function nextPipedLine() {
  pipedLines ??= new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf.split(/\r?\n/)));
  });
  return pipedLines.then((lines) => (lines.shift() ?? "").trim());
}

function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) return nextPipedLine();
  // The prompt must go through readline: in terminal mode readline redraws the line and erases
  // anything written to the tty behind its back. So instead of muting readline, mute the stream it
  // writes to, and unmute just long enough for the prompt itself to land.
  let muted = false;
  const output = new Writable({
    write(chunk, enc, cb) {
      if (!muted) process.stderr.write(chunk, enc); // prompts on stderr keeps stdout pipeable
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stderr.write("\n"); // the muted newline the user typed
      resolve(answer.trim());
    });
    muted = hidden; // question() wrote the prompt synchronously; hide only the typing that follows
  });
}

const everfit = createClient(storedClientOptions());

try {
  switch (cmd) {
    case "login": {
      if (flags.has("--list-apps")) {
        // The identities live in src/apps.json; --app picks one by key.
        out(
          Object.fromEntries(
            Object.entries(APPS)
              .filter(([k]) => !k.startsWith("_"))
              .map(([k, v]) => [k, { "x-app-type": v["x-app-type"], "login-path": v["login-path"], "base-url": v["base-url"], "app-version": v["app-version"] ?? null }]),
          ),
        );
        break;
      }
      const email = process.env.EVERFIT_EMAIL || args[0] || (await ask("Everfit email: "));
      const password = process.env.EVERFIT_PASSWORD || (await ask("Password: ", { hidden: true }));
      // A stable device id is what Everfit trusts after 2FA, so reuse the stored one across logins.
      const deviceId = process.env.EVERFIT_DEVICE_ID ?? readSession()?.deviceId ?? crypto.randomUUID().toUpperCase();
      const getOtp = () => ask("Everfit emailed you a verification code: ");
      // --app picks an identity from src/apps.json: "android-coach" is how trainer accounts log in.
      const app = opts.app ?? process.env.EVERFIT_APP ?? "ios-client";
      const fresh = createClient({ email, password, deviceId, getOtp, app });
      const s = await fresh.login();
      // --save-password trades a secret at rest for a session that renews itself past 10 days.
      writeSession({
        email,
        deviceId,
        app,
        baseUrl: fresh.baseUrl,
        ...(flags.has("--save-password") ? { password } : {}),
        token: s.token,
        clientId: s.clientId,
        expiresAt: s.expiresAt,
      });
      console.error(`Logged in as ${email} (app: ${app}, role: ${s.isTrainer ? "trainer" : "client"}, shard: ${fresh.baseUrl}).`);
      console.error(`Session saved to ${sessionPath()} (mode 600).`);
      console.error(`Token expires ${iso(s.expiresAt)}.`);
      console.error(
        flags.has("--save-password")
          ? "Password stored, so the session renews itself."
          : "Password not stored — re-run `everfit login` after the token expires, or use --save-password.",
      );
      break;
    }
    case "logout":
      clearSession();
      console.error(`Removed ${sessionPath()}.`);
      break;
    case "whoami": {
      const s = readSession();
      if (!s) {
        console.error(`No stored session (${sessionPath()}). Run: everfit login`);
        process.exit(1);
      }
      const warn = permissionWarning();
      if (warn) console.error(`warning: ${warn}`);
      const expiresAt = s.expiresAt ?? decodeToken(s.token ?? "").expiresAt;
      out({
        email: s.email,
        app: s.app ?? "ios-client",
        role: decodeToken(s.token ?? "").isTrainer ? "trainer" : "client",
        baseUrl: s.baseUrl,
        clientId: s.clientId ?? decodeToken(s.token ?? "").clientId,
        expiresAt: iso(expiresAt),
        expired: expiresAt ? expiresAt < Date.now() : null,
        renewable: Boolean(s.password),
        path: sessionPath(),
      });
      break;
    }
    case "sessions":
      out(await everfit.listTrainingSessions({ start_date: args[0], end_date: args[1], client: opts.client }));
      break;
    case "days":
      out(await everfit.assignmentsRaw({ start_date: args[0], end_date: args[1], client: opts.client }));
      break;
    case "workout":
      if (!args[0]) throw new Error("usage: workout <assignment_id> [--raw]");
      out(await everfit.getTrainingSession(args[0], { raw: flags.has("--raw") }));
      break;
    case "workout-log": {
      if (!args[0]) throw new Error("usage: workout-log <assignment_id> [--note ...] [--rating 1-5] [--duration 45] [--start ISO] [--end ISO] [--dry-run]");
      // Prescribed-as-done by default: the assignment's own tree with every set marked complete.
      const raw = await everfit.getTrainingSession(args[0], { raw: true });
      const sections = markPrescribedDone(raw.sections_target ?? raw.sections);
      if (flags.has("--dry-run")) {
        out({
          method: "POST",
          path: `workout/v2/assignment/${args[0]}/track`,
          note: "sections = the prescribed tree with all sets marked done",
          completed_note: opts.note,
          rating: opts.rating ? Number(opts.rating) : undefined,
          duration_minutes: opts.duration ? Number(opts.duration) : undefined,
        });
        break;
      }
      out(
        await everfit.logWorkout({
          assignmentId: args[0],
          sections,
          completedNote: opts.note,
          rating: opts.rating ? Number(opts.rating) : undefined,
          durationMinutes: opts.duration ? Number(opts.duration) : undefined,
          startDate: opts.start,
          end: opts.end,
        }),
      );
      break;
    }
    case "workout-reset": {
      if (!args[0]) throw new Error("usage: workout-reset <assignment_id>  (undo for workout-log)");
      out(await everfit.resetWorkout(args[0]));
      break;
    }
    case "workout-move": {
      if (args.length < 2) throw new Error("usage: workout-move <assignment_id> <date>");
      out(await everfit.moveWorkout(args[0], { date: args[1] }));
      break;
    }
    case "workout-cancel": {
      if (!args[0]) throw new Error("usage: workout-cancel <assignment_id>  (no un-cancel — see output)");
      out(await everfit.cancelWorkout(args[0]));
      break;
    }
    case "workout-copy": {
      if (!args[0] || !opts.date) throw new Error("usage: workout-copy <assignment_id> --date <date> [--client <id>]");
      out(await everfit.copyWorkout(args[0], { date: opts.date, client: opts.client }));
      break;
    }
    case "workout-highfive": {
      if (!args[0]) throw new Error("usage: workout-highfive <assignment_id>  (a completed workout — no undo exists)");
      out(await everfit.highFive(args[0]));
      break;
    }
    case "workout-rate": {
      if (!args[0] || !args[1]) throw new Error("usage: workout-rate <assignment_id> <1-5>");
      out(await everfit.rateWorkout(args[0], Number(args[1])));
      break;
    }
    case "macro-goal": {
      out(await everfit.getMacroGoals({ client: opts.client, type: opts.type }));
      break;
    }
    case "macro-goal-set": {
      if (opts.protein == null || opts.carbs == null || opts.fat == null)
        throw new Error("usage: macro-goal-set --protein <g> --carbs <g> --fat <g> [--calories N] [--type training_day|rest_day] [--setting ...] [--client <id>]");
      out(
        await everfit.setMacroGoal({
          protein: Number(opts.protein),
          carbs: Number(opts.carbs),
          fat: Number(opts.fat),
          calories: opts.calories != null ? Number(opts.calories) : undefined,
          type: opts.type,
          setting: opts.setting,
          client: opts.client,
        }),
      );
      break;
    }
    case "food-search": {
      if (!args[0]) throw new Error("usage: food-search <query>");
      out(await everfit.searchFoods({ q: args.join(" ") }));
      break;
    }
    case "food-journal": {
      out(await everfit.listFoods({ search: args[0], saved: flags.has("--saved") || undefined }));
      break;
    }
    case "food-log": {
      if (!args[0] || opts.calories == null) throw new Error("usage: food-log <name> --calories N [--protein G --carbs G --fat G] [--servings N] [--category ...] [--day ...] [--image <uri>] [--client <id>]");
      out(
        await everfit.logFood({
          name: args.join(" "),
          calories: Number(opts.calories),
          protein: opts.protein != null ? Number(opts.protein) : 0,
          carbs: opts.carbs != null ? Number(opts.carbs) : 0,
          fat: opts.fat != null ? Number(opts.fat) : 0,
          servings: opts.servings != null ? Number(opts.servings) : 1,
          image: opts.image,
          category: opts.category,
          day: opts.day,
          time: opts.time,
          client: opts.client,
        }),
      );
      break;
    }
    case "food-delete": {
      if (!args[0]) throw new Error("usage: food-delete <food_id> [--meal <meal_id>]  (undo for food-log)");
      out(await everfit.deleteFood(args[0], { mealId: opts.meal }));
      break;
    }
    case "food-save":
    case "food-unsave": {
      if (!args[0]) throw new Error(`usage: ${cmd} <food_id>`);
      out(await everfit.setFoodSaved(args[0], cmd === "food-save"));
      break;
    }
    case "meal-plans": {
      out(await everfit.listMealPlans());
      break;
    }
    case "habits": {
      out(await everfit.listHabits());
      break;
    }
    case "profile":
      out(await everfit.getProfile());
      break;
    case "activities":
      out((await everfit.searchActivityLibraries(args[0])).map((l) => ({ id: l._id, name: l.name, icon: l.icon })));
      break;
    case "log": {
      if (!args[0] && !opts.library) throw new Error('usage: log <activity> --duration <min> [--distance 7.22km] [--hr 126]');
      const metrics = Object.fromEntries(Object.entries(METRIC_FLAGS).map(([flag, code]) => [code, opts[flag]]));
      const durationMinutes = opts.duration != null ? Number(opts.duration) : undefined;
      if (opts.duration != null && !Number.isFinite(durationMinutes)) throw new Error("--duration must be minutes");
      // Default to a session that just ended, which is the common case for logging after the fact.
      const start =
        opts.start ?? (durationMinutes != null ? new Date(Date.now() - durationMinutes * 60_000) : new Date());
      const activity = { activity: args[0], libraryId: opts.library, start, end: opts.end, durationMinutes, metrics, note: opts.note ?? "" };
      if (opts["dry-run"]) {
        out({ dryRun: true, ...activity, start: new Date(start).toISOString() });
        break;
      }
      const logged = await everfit.logActivity(activity);
      out({
        activity_id: logged._id,
        name: logged.name,
        start_time: logged.start_time,
        end_time: logged.end_time,
        tracking_fields: logged.tracking_fields,
        note: logged.note,
      });
      break;
    }
    case "edit": {
      if (!args[0]) throw new Error("usage: edit <activity_id> [--duration 46] [--distance 7.5km] [--note ...]");
      // Only send what was actually passed: omitted metrics keep their value, --no-<metric> clears.
      const metrics = {};
      for (const [flag, code] of Object.entries(METRIC_FLAGS)) {
        if (opts[flag] != null) metrics[code] = opts[flag];
        if (opts[`no-${flag}`]) metrics[code] = null;
      }
      const updated = await everfit.updateActivity(args[0], {
        start: opts.start,
        end: opts.end,
        durationMinutes: opts.duration != null ? Number(opts.duration) : undefined,
        metrics: Object.keys(metrics).length ? metrics : undefined,
        note: opts.note,
      });
      out({
        activity_id: updated._id,
        name: updated.name,
        start_time: updated.start_time,
        end_time: updated.end_time,
        tracking_fields: updated.tracking_fields,
        note: updated.note,
      });
      break;
    }
    case "delete-activity":
      if (!args[0]) throw new Error("usage: delete-activity <activity_id>");
      out(await everfit.deleteActivity(args[0]));
      break;
    case "activity":
      if (!args[0]) throw new Error("usage: activity <activity_id>");
      out(await everfit.getActivity(args[0]));
      break;
    case "metrics":
      out(
        (await everfit.listBodyMetrics()).map((m) => ({
          metric: m.unique_code,
          name: m.name,
          units: (m.category?.units ?? []).map((u) => u.unique_code),
        })),
      );
      break;
    // `weigh 82.8` is the everyday case; `metric <name> <value>` covers the rest.
    case "weigh":
    case "metric": {
      const [metric, value] = cmd === "weigh" ? ["weight", args[0]] : args;
      if (!metric || value == null) throw new Error("usage: metric <name> <value> [--unit kg] [--date YYYY-MM-DD]");
      const e = await everfit.logBodyMetric({ metric, value, unit: opts.unit, date: opts.date });
      out({ entry_id: e._id, metric: e.metric_code, value: e.value, unit: e.unit, day: e.day, date: e.date });
      break;
    }
    case "meal-day":
      out(await everfit.getMacroDay(args[0]));
      break;
    case "meal-report":
      out(await everfit.getMacroReport(args[0], args[1]));
      break;
    case "meal-log": {
      const logged = await everfit.logMeal({
        name: args[0],
        category: opts.category,
        day: opts.day,
        time: opts.time,
        calories: opts.calories != null ? Number(opts.calories) : null,
        protein: opts.protein != null ? Number(opts.protein) : undefined,
        carbs: opts.carbs != null ? Number(opts.carbs) : undefined,
        fat: opts.fat != null ? Number(opts.fat) : undefined,
        unit: opts.unit,
      });
      out(logged);
      break;
    }
    case "meal-remove": {
      if (!args[0]) throw new Error("usage: meal-remove <meal_id>");
      out(await everfit.removeMeal(args[0]));
      break;
    }
    case "meal-templates":
      out(await everfit.listSavedMeals({ search: args[0] }));
      break;
    case "meal-save": {
      if (!args[0]) throw new Error("usage: meal-save <meal_id>");
      out(await everfit.setMealSaved(args[0], true));
      break;
    }
    case "meal-unsave": {
      if (!args[0]) throw new Error("usage: meal-unsave <meal_id>");
      out(await everfit.setMealSaved(args[0], false));
      break;
    }
    case "meal-log-saved": {
      if (!args[0]) throw new Error("usage: meal-log-saved <template_id> [--servings 2] [--category lunch] [--day ...] [--time ...] [--name ...]");
      out(
        await everfit.logSavedMeal({
          template_id: args[0],
          servings: opts.servings != null ? Number(opts.servings) : undefined,
          name: opts.name,
          category: opts.category,
          day: opts.day,
          time: opts.time,
        }),
      );
      break;
    }
    case "chat-rooms": {
      out(await everfit.listChatRooms({ q: args[0], includeArchived: flags.has("--archived") }));
      break;
    }
    case "chat-messages": {
      out(
        await everfit.getChatMessages({
          roomId: args[0],
          limit: opts.limit ? Number(opts.limit) : undefined,
          before: opts.before,
        }),
      );
      break;
    }
    case "chat-compose": {
      if (!args.length) throw new Error('usage: chat-compose <message> [--room <id>] [--partner <id>] [--reply <key>]');
      out(
        await everfit.composeChatMessage({
          message: args.join(" "),
          roomId: opts.room,
          partnerId: opts.partner,
          replyTo: opts.reply,
        }),
      );
      break;
    }
    case "chat-send": {
      if (!args.length) throw new Error('usage: chat-send <message> [--room <id>] [--partner <id>] [--reply <key>]  (they see it — undo: chat-delete)');
      out(
        await everfit.sendChatMessage({
          message: args.join(" "),
          roomId: opts.room,
          partnerId: opts.partner,
          replyTo: opts.reply,
        }),
      );
      break;
    }
    case "chat-edit": {
      if (args.length < 3) throw new Error("usage: chat-edit <room_id> <message_id> <new text...>");
      out(await everfit.editChatMessage({ roomId: args[0], messageId: args[1], content: args.slice(2).join(" ") }));
      break;
    }
    case "chat-delete": {
      if (args.length < 2) throw new Error("usage: chat-delete <room_id> <message_id>  (soft delete, no undo)");
      out(await everfit.deleteChatMessage({ roomId: args[0], messageId: args[1] }));
      break;
    }
    case "chat-react": {
      if (args.length < 2) throw new Error("usage: chat-react <room_id> <message_id> [like|heart|haha|star_struck|hi_five|fire|celebration|trophy|...]");
      out(await everfit.reactToChatMessage({ roomId: args[0], messageId: args[1], type: args[2] ?? "like" }));
      break;
    }
    case "chat-unreact": {
      if (args.length < 2) throw new Error("usage: chat-unreact <room_id> <message_id>  (undo for chat-react)");
      out(await everfit.unreactToChatMessage({ roomId: args[0], messageId: args[1] }));
      break;
    }
    case "clients": {
      out(await everfit.listClients({ q: args[0], archived: flags.has("--archived") }));
      break;
    }
    case "client": {
      if (!args[0]) throw new Error("usage: client <client_id>  (ids from clients)");
      out({
        profile: await everfit.getClientProfile(args[0]),
        compliance: await everfit.getClientCompliance(args[0]),
        features: await everfit.getClientFeatures(args[0]),
      });
      break;
    }
    case "workouts": {
      out(await everfit.listWorkouts({ q: args[0] }));
      break;
    }
    case "assign": {
      if (!args[0]) throw new Error("usage: assign <workout_id> --client <client_id> [--date YYYY-MM-DD] [--dry-run]");
      if (!opts.client) throw new Error("assign needs --client <client_id>  (ids from clients)");
      if (flags.has("--dry-run")) {
        out({
          method: "POST",
          path: "workout/v2/assign",
          body: { workout: args[0], client: opts.client, date: opts.date, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
        });
        break;
      }
      out(await everfit.assignWorkout({ workout: args[0], client: opts.client, date: opts.date }));
      break;
    }
    case "unassign": {
      if (!args[0]) throw new Error("usage: unassign <assignment_id>  (undo for assign)");
      out(await everfit.unassignWorkout(args[0]));
      break;
    }
    case "invite": {
      if (args.length < 3) throw new Error("usage: invite <first_name> <last_name> <email> [--type Online|In-Person] [--no-mail] [--dry-run]");
      const body = {
        client_info: { first_name: args[0], last_name: args[1], email: args[2], ...(opts.type ? { client_type: opts.type } : {}) },
        send_mail: !flags.has("--no-mail"),
      };
      if (flags.has("--dry-run")) {
        out({ method: "POST", path: "trainer/invite", body });
        break;
      }
      out(
        await everfit.inviteClient({
          firstName: args[0],
          lastName: args[1],
          email: args[2],
          clientType: opts.type,
          sendMail: !flags.has("--no-mail"),
        }),
      );
      break;
    }
    case "delete-client": {
      if (!args[0]) throw new Error("usage: delete-client <client_id>  (undo for invite)");
      out(await everfit.removeClient(args[0]));
      break;
    }
    case "workout-new": {
      // Same spec as assign-new, but creates a library workout without putting it on a calendar.
      if (!args[0]) throw new Error("usage: workout-new <spec.json>  (spec = {title, sections}); undo: workout-delete-library");
      const spec = JSON.parse(readFileSync(args[0], "utf8"));
      out(await everfit.createWorkout({ title: spec.title, description: spec.description, sections: spec.sections }));
      break;
    }
    case "workout-delete-library": {
      if (!args[0]) throw new Error("usage: workout-delete-library <workout_id>  (undo for workout-new / workout-save-library)");
      out(await everfit.deleteLibraryWorkout(args[0]));
      break;
    }
    case "workout-save-library": {
      if (!args[0]) throw new Error("usage: workout-save-library <assignment_id> [--logged]");
      out(await everfit.saveWorkoutToLibrary(args[0], { isLogged: flags.has("--logged") }));
      break;
    }
    case "client-note": {
      if (!args[0]) throw new Error("usage: client-note <client_id> [--type note|goal]");
      out(await everfit.getClientNote({ client: args[0], type: opts.type }));
      break;
    }
    case "client-note-set": {
      if (args.length < 2) throw new Error("usage: client-note-set <client_id> <content...> [--type note|goal]");
      out(await everfit.setClientNote({ client: args[0], content: args.slice(1).join(" "), type: opts.type }));
      break;
    }
    case "client-note-clear": {
      if (!args[0]) throw new Error("usage: client-note-clear <client_id> [--type note|goal]  (undo for client-note-set)");
      out(await everfit.clearClientNote({ client: args[0], type: opts.type }));
      break;
    }
    case "client-feature": {
      if (args.length < 3 || !/^(on|off)$/.test(args[2])) throw new Error("usage: client-feature <client_id> <type> on|off");
      out(await everfit.setClientFeature({ client: args[0], type: args[1], state: args[2] === "on" }));
      break;
    }
    case "client-resend-invite": {
      if (args.length < 2) throw new Error("usage: client-resend-invite <client_id> <email>  (sends a real email)");
      out(await everfit.resendInvite(args[0], args[1]));
      break;
    }
    case "teammates": {
      out(await everfit.listTeammates());
      break;
    }
    case "assign-new": {
      // The spec is a JSON file: {title, description?, sections: [...]} — the sections shape is
      // the same as `workout --raw` reads back, so a workout can be edited into a spec by hand.
      if (!args[0]) throw new Error("usage: assign-new <spec.json> --client <client_id> [--date YYYY-MM-DD] [--dry-run]");
      if (!opts.client) throw new Error("assign-new needs --client <client_id>  (ids from clients)");
      const spec = JSON.parse(readFileSync(args[0], "utf8"));
      if (flags.has("--dry-run")) {
        out({
          method: "POST",
          path: "workout/v2/assignment/add",
          body: { ...spec, client: opts.client, day: opts.date },
          note: "sections_target would be mapped from spec.sections",
        });
        break;
      }
      out(
        await everfit.addAssignment({
          client: opts.client,
          date: opts.date,
          title: spec.title,
          description: spec.description,
          sections: spec.sections,
        }),
      );
      break;
    }
    case "get": {
      if (!args[0]) throw new Error("usage: get <path> [k=v ...]");
      const params = Object.fromEntries(args.slice(1).map((p) => p.split(/=(.*)/s).slice(0, 2)));
      out(await everfit.get(args[0], params));
      break;
    }
    default:
      console.error(
        "commands:\n" +
          "  login [--save-password] [--app <identity>] [--list-apps] | whoami | logout\n" +
          "  sessions [--client <id>] [start] [end]    workouts, YYYY-MM-DD, default -7d..+14d\n" +
          "  days [--client <id>] [start] [end]        raw day-by-day payload, includes rest days\n" +
          "  workout <id> [--raw] | profile\n" +
          "  workout-log <id> [--note ...] [--rating 1-5] [--duration 45] [--dry-run]\n" +
          "      logs the workout as prescribed; undo with: workout-reset <id>\n" +
          "  workout-move <id> <date> | workout-copy <id> --date <d> [--client <id>]\n" +
          "  workout-cancel <id> | workout-highfive <id> | workout-rate <id> <1-5>\n" +
          "  macro-goal [--type ...] [--client <id>]   macro goals (training/rest day)\n" +
          "  macro-goal-set --protein 150 --carbs 200 --fat 60 [--type ...] [--client <id>]\n" +
          "  food-search <query> | food-journal [search] [--saved]\n" +
          "  food-log <name> --calories N [--protein G --carbs G --fat G] [--servings N]\n" +
          "  food-delete <food_id> [--meal <id>] | food-save <id> | food-unsave <id>\n" +
          "  meal-plans | habits\n" +
          "  activities [search]                       list activity types you can log\n" +
          "  log <activity> --duration <min> [--start <time>] [--end <time>]\n" +
          "      [--distance 7.22km] [--hr 126] [--calories 500] [--elevation 40m]\n" +
          "      [--cadence 170] [--power 200] [--reps 50] [--note ...] [--dry-run]\n" +
          "  edit <activity_id> [--duration 46] [same metric flags] [--no-hr] [--note ...]\n" +
          "  activity <id> | delete-activity <id>\n" +
          "  metrics                                   body metrics you can log\n" +
          "  weigh <value> [--unit kg] [--date YYYY-MM-DD]\n" +
          "  metric <name> <value> [--unit ...] [--date ...]\n" +
          "  meal-day [day]                            macro day: goal, consumed, meals\n" +
          "  meal-report [start] [end]                 daily macro totals vs goals\n" +
          "  meal-log [name] --calories 500 [--protein 30 --carbs 60 --fat 15]\n" +
          "      [--category breakfast|lunch|dinner|snack|none] [--day ...] [--time ...]\n" +
          "  meal-remove <meal_id>\n" +
          "  meal-templates [search]                   saved meals (templates)\n" +
          "  meal-save <meal_id> | meal-unsave <meal_id>\n" +
          "  meal-log-saved <template_id> [--servings 2] [--category ...] [--day ...]\n" +
          "  chat-rooms [search] [--archived]          my chat conversations (the coach chat)\n" +
          "  chat-messages [room_id] [--limit 20] [--before <message_key>]\n" +
          "  chat-compose <message> [--room <id>] [--partner <id>] [--reply <key>]\n" +
          "      dry run: prepares the send request and stops there\n" +
          "  chat-send <message> [--room <id>] [--partner <id>] [--reply <key>]\n" +
          "      sends it (they see it); undo: chat-delete <room_id> <message_id>\n" +
          "  chat-edit <room_id> <message_id> <text> | chat-delete <room_id> <message_id>\n" +
          "  chat-react <room_id> <message_id> [type] | chat-unreact <room_id> <message_id>\n" +
          "  clients [search] [--archived]             my client roster (trainer accounts)\n" +
          "  client <client_id>                        their profile, compliance, feature toggles\n" +
          "  workouts [search]                         workout library I can assign\n" +
          "  assign <workout_id> --client <client_id> [--date YYYY-MM-DD] [--dry-run]\n" +
          "  unassign <assignment_id>                  undo an assign\n" +
          "  invite <first> <last> <email> [--type ...] [--no-mail] [--dry-run]\n" +
          "  delete-client <client_id>                 undo an invite\n" +
          "  assign-new <spec.json> --client <id> [--date ...] [--dry-run]\n" +
          "      compose a workout and assign it in one go; spec = {title, sections}\n" +
          "  workout-new <spec.json>                 library workout only (no calendar)\n" +
          "  workout-save-library <assignment_id> [--logged] | workout-delete-library <workout_id>\n" +
          "  client-note <id> [--type ...] | client-note-set <id> <content> | client-note-clear <id>\n" +
          "  client-feature <id> <type> on|off | client-resend-invite <id> <email> | teammates\n" +
          "  get <path> [k=v ...]                      any endpoint",
      );
      process.exit(1);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
