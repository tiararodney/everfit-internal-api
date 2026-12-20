#!/usr/bin/env node
// MCP wrapper over client.mjs. All API logic lives in the client.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createClient, markPrescribedDone } from "./client.mjs";
import { storedClientOptions } from "./store.mjs";
import pkg from "../package.json" with { type: "json" };

// Credentials come from env or the session written by `everfit login` — never from tool arguments,
// which would put a live token through the model's context on every call.
const everfit = createClient(storedClientOptions());
const server = new McpServer({ name: "everfit", version: pkg.version });

// ponytail: every tool returns JSON text; no per-tool output schemas until a client needs them.
const json = (fn) => async (args) => {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await fn(args ?? {}), null, 1) }] };
  } catch (e) {
    // Auth failures are the user's to fix in a terminal, so say that instead of leaking a stack.
    const needsLogin = /EVERFIT_EMAIL|token expired|E_UNAUTHORIZED|2FA/.test(e.message);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: needsLogin
            ? "Not logged in to Everfit (or the stored session expired). The user needs to run " +
              "this in a terminal — it prompts for the password, which must not be sent through " +
              "this conversation:\n\n  npx -p everfit-mcp everfit login --save-password\n\n" +
              `Then retry. Underlying error: ${e.message}`
            : e.message,
        },
      ],
    };
  }
};

server.registerTool(
  "list_training_sessions",
  {
    description:
      "List my assigned Everfit workouts in a date range. Defaults to the last 7 days through the " +
      "next 14 days, so it covers both completed and upcoming sessions. Future workouts come back " +
      "with status 'not_started' and their prescribed sets; they only exist as far ahead as my " +
      "coach has scheduled them, so an empty tail means nothing is assigned yet, not an error. " +
      "Returns an assignment_id per workout to pass to get_training_session.",
    inputSchema: {
      start_date: z.string().optional().describe("YYYY-MM-DD, default 7 days ago"),
      end_date: z.string().optional().describe("YYYY-MM-DD, default 14 days ahead"),
      client_id: z.string().optional().describe("trainer accounts: whose sessions (see list_clients); defaults to me"),
    },
  },
  json((a) => everfit.listTrainingSessions({ start_date: a.start_date, end_date: a.end_date, client: a.client_id })),
);

server.registerTool(
  "get_training_session",
  {
    description: "Get one workout in full: prescribed sections/exercises/sets plus what I logged.",
    inputSchema: { assignment_id: z.string() },
  },
  json(({ assignment_id }) => everfit.getTrainingSession(assignment_id)),
);

server.registerTool(
  "get_profile",
  { description: "My Everfit client profile (name, units, timezone, trainer).", inputSchema: {} },
  json(() => everfit.getProfile()),
);

server.registerTool(
  "list_activity_types",
  {
    description:
      "Activity types available for log_activity (Run, Walk, Cycling, ...). Search by name, or " +
      "omit the query for the popular list. Each type accepts only certain metrics.",
    inputSchema: { query: z.string().optional().describe("name to search, e.g. 'run'") },
  },
  json(({ query }) =>
    everfit.searchActivityLibraries(query).then((ls) => ls.map((l) => ({ id: l._id, name: l.name, icon: l.icon }))),
  ),
);

server.registerTool(
  "log_activity",
  {
    description:
      "Log a completed cardio/activity session to my Everfit account — the '+ Activity' flow, not " +
      "a coach-assigned workout. THIS WRITES REAL DATA my coach can see, so confirm the details " +
      "with me before calling it, and do not guess at metrics I did not state. Duration comes from " +
      "the timestamps: pass duration_minutes, or start plus end. A bare distance number is in " +
      "MILES; write '7.22km' for kilometres. Metrics not accepted by the activity type are " +
      "rejected with the list of accepted ones.",
    inputSchema: {
      activity: z.string().describe("activity type name, e.g. 'Run' — see list_activity_types"),
      duration_minutes: z.number().positive().optional().describe("session length; alternative to end"),
      start: z.string().optional().describe("ISO time; defaults to duration_minutes ago (just finished)"),
      end: z.string().optional().describe("ISO time; alternative to duration_minutes"),
      distance: z.string().optional().describe("e.g. '7.22km' or '4.5mi'; a bare number means miles"),
      avg_heart_rate: z.number().optional().describe("bpm"),
      calories: z.number().optional().describe("kcal"),
      elevation_gain: z.string().optional().describe("e.g. '40m'"),
      avg_cadence: z.number().optional(),
      power: z.number().optional().describe("watts"),
      reps: z.number().optional(),
      note: z.string().optional(),
    },
  },
  json(async ({ activity, duration_minutes, start, end, note, ...metrics }) => {
    const logged = await everfit.logActivity({
      activity,
      durationMinutes: duration_minutes,
      // Default to a session that just ended — the same assumption the CLI makes.
      start: start ?? (duration_minutes != null ? new Date(Date.now() - duration_minutes * 60_000) : new Date()),
      end,
      metrics,
      note: note ?? "",
    });
    return {
      activity_id: logged._id,
      name: logged.name,
      start_time: logged.start_time,
      end_time: logged.end_time,
      tracking_fields: (logged.tracking_fields ?? []).map((f) => ({
        field: f.log_activity_field?.unique_code ?? f.log_activity_field,
        value: f.value,
        unit: f.unit?.title ?? f.unit,
      })),
      note: logged.note,
      // No delete tool exists, so tell the user how to undo this themselves.
      undo: `everfit delete-activity ${logged._id}`,
    };
  }),
);

server.registerTool(
  "list_body_metrics",
  {
    description:
      "Body metrics I can log with log_body_metric (weight, steps, body_fat, ...), each with the " +
      "units it accepts. My coach controls which exist, so this list is account-specific — check " +
      "it rather than assuming a metric is available.",
    inputSchema: {
      client_id: z.string().optional().describe("trainer accounts: whose catalog (see list_clients); defaults to me"),
    },
  },
  json((a) =>
    everfit
      .listBodyMetrics({ client: a.client_id })
      .then((ms) =>
        ms.map((m) => ({
          metric: m.unique_code,
          name: m.name,
          units: (m.category?.units ?? []).map((u) => u.unique_code),
        })),
      ),
  ),
);

server.registerTool(
  "log_body_metric",
  {
    description:
      "Record a body-metric measurement (weight, steps, body fat, ...) in my Everfit account. " +
      "THIS WRITES REAL DATA my coach can see, so confirm the value with me first and never guess " +
      "a measurement I did not state. Pass the unit when I gave one; otherwise the metric's " +
      "existing unit is used. There is no delete tool — a mistaken entry has to be removed in the " +
      "Everfit app.",
    inputSchema: {
      metric: z.string().describe("metric code or name, e.g. 'weight' — see list_body_metrics"),
      value: z.number().describe("the measurement, e.g. 82.8"),
      unit: z.string().optional().describe("unit code, e.g. 'kg' or 'lb'; defaults to the metric's unit"),
      date: z.string().optional().describe("YYYY-MM-DD or ISO time; defaults to now"),
    },
  },
  json(async (a) => {
    const e = await everfit.logBodyMetric(a);
    return {
      entry_id: e._id,
      metric: e.metric_code,
      value: e.value,
      day: e.day,
      date: e.date,
      // No delete endpoint has been captured, so the app is the only way back.
      undo: "remove this entry in the Everfit app — no API delete is implemented",
    };
  }),
);

server.registerTool(
  "get_macro_day",
  {
    description:
      "My macro-nutrition day: the goal my coach set, what I have consumed so far, and each " +
      "logged meal with its name, category, time and macros. Defaults to today. Meal ids from " +
      "here are what remove_meal takes.",
    inputSchema: {
      day: z.string().optional().describe("YYYY-MM-DD, default today"),
      client_id: z.string().optional().describe("trainer accounts: whose day (see list_clients); defaults to me"),
    },
  },
  json(({ day, client_id }) => everfit.getMacroDay(day, { client: client_id })),
);

server.registerTool(
  "get_macro_report",
  {
    description:
      "My macro-nutrition totals per day against my coach's goals, over a date range. One " +
      "record per day with logged meals. Defaults to the last 7 days. For per-meal detail use " +
      "get_macro_day on a specific day.",
    inputSchema: {
      start_date: z.string().optional().describe("YYYY-MM-DD, default 7 days ago"),
      end_date: z.string().optional().describe("YYYY-MM-DD, default today"),
      client_id: z.string().optional().describe("trainer accounts: whose report (see list_clients); defaults to me"),
    },
  },
  json((a) => everfit.getMacroReport(a.start_date, a.end_date, { client: a.client_id })),
);

server.registerTool(
  "log_meal",
  {
    description:
      "Log a meal to my macro tracker (the app's quick-add). THIS WRITES REAL DATA my coach " +
      "can see, so confirm the details with me before calling it, and never guess foods or " +
      "numbers I did not state. Calories are required; protein/carbs/fat default to 0 grams. " +
      "Returns the new meal_id and an undo command (remove_meal).",
    inputSchema: {
      name: z.string().optional().describe("meal name, e.g. 'Chicken rice'"),
      category: z.enum(["breakfast", "lunch", "dinner", "snack", "none"]).optional(),
      day: z.string().optional().describe("YYYY-MM-DD, default today"),
      time: z.string().optional().describe("ISO time eaten, default now"),
      calories: z.number().describe("kcal — required"),
      protein: z.number().optional().describe("grams, default 0"),
      carbs: z.number().optional().describe("grams, default 0"),
      fat: z.number().optional().describe("grams, default 0"),
      unit: z.enum(["gram", "percent"]).optional().describe("unit for protein/carbs/fat, default gram"),
    },
  },
  json((a) => everfit.logMeal(a)),
);

server.registerTool(
  "remove_meal",
  {
    description:
      "Delete a meal I logged from my macro tracker. THIS WRITES REAL DATA — only call after " +
      "I confirm. Takes the meal_id from get_macro_day or log_meal. Also resets that day's " +
      "consumed totals, which is the intended way to undo a mistaken log_meal.",
    inputSchema: { meal_id: z.string().describe("the meal_id from get_macro_day or log_meal") },
  },
  json(({ meal_id }) => everfit.removeMeal(meal_id)),
);

server.registerTool(
  "list_saved_meals",
  {
    description:
      "My saved meals — reusable templates I created with save_meal, each with its nutrition. " +
      "Pass template ids to log_saved_meal to log one again. Optionally filter by name.",
    inputSchema: { query: z.string().optional().describe("filter by name") },
  },
  json(({ query }) => everfit.listSavedMeals({ search: query })),
);

server.registerTool(
  "log_saved_meal",
  {
    description:
      "Log one of my saved meal templates again (scaled by servings). THIS WRITES REAL DATA " +
      "my coach can see, so confirm the details with me before calling it. Takes a template_id " +
      "from list_saved_meals. Returns the new meal_id and an undo command.",
    inputSchema: {
      template_id: z.string().describe("template_id from list_saved_meals"),
      servings: z.number().positive().optional().describe("scale factor for the macros, default 1"),
      name: z.string().optional().describe("override the template's name"),
      category: z.enum(["breakfast", "lunch", "dinner", "snack", "none"]).optional(),
      day: z.string().optional().describe("YYYY-MM-DD, default today"),
      time: z.string().optional().describe("ISO time eaten, default now"),
    },
  },
  json((a) => everfit.logSavedMeal(a)),
);

server.registerTool(
  "save_meal",
  {
    description:
      "Save a meal I logged as a reusable template (the app's 'Save meal'). THIS WRITES REAL " +
      "DATA — only call after I confirm. Takes the meal_id from get_macro_day or log_meal. " +
      "Undo with unsave_meal.",
    inputSchema: { meal_id: z.string().describe("the meal_id from get_macro_day or log_meal") },
  },
  json(({ meal_id }) => everfit.setMealSaved(meal_id, true)),
);

server.registerTool(
  "unsave_meal",
  {
    description:
      "Remove a meal from my saved meal templates. THIS WRITES REAL DATA — only call after I " +
      "confirm. The meal itself stays logged.",
    inputSchema: { meal_id: z.string().describe("the meal_id the template was saved from") },
  },
  json(({ meal_id }) => everfit.setMealSaved(meal_id, false)),
);

server.registerTool(
  "list_chat_rooms",
  {
    description:
      "My Everfit chat conversations (the inbox the coach chat lives in), each with its name, " +
      "unread count and last message. The 1:1 chat with my coach is the room of type 'direct'. " +
      "Room ids from here are what read_chat_messages and prepare_chat_message take. Read-only.",
    inputSchema: {
      search: z.string().optional().describe("filter by room name or participant"),
      include_archived: z.boolean().optional().describe("default false"),
    },
  },
  json((a) => everfit.listChatRooms({ q: a.search, includeArchived: a.include_archived })),
);

server.registerTool(
  "read_chat_messages",
  {
    description:
      "Messages of one chat conversation, oldest first (default: my coach chat, the last 20). " +
      "Read-only. Each message has a 'key' — pass it as 'before' to page further back in the " +
      "history. Media messages show as a text of null with an attachment URL.",
    inputSchema: {
      room_id: z.string().optional().describe("from list_chat_rooms; defaults to my coach chat"),
      limit: z.number().int().positive().max(100).optional().describe("default 20"),
      before: z.string().optional().describe("message key — only messages older than this one"),
    },
  },
  json((a) => everfit.getChatMessages({ roomId: a.room_id, limit: a.limit, before: a.before })),
);

server.registerTool(
  "prepare_chat_message",
  {
    description:
      "Draft a chat message to my coach: resolves the conversation and returns the exact request " +
      "that would post it — and STOPS THERE. It never sends anything and creates no data, so it " +
      "is safe to call while we polish the wording. To actually deliver it, use send_chat_message.",
    inputSchema: {
      message: z.string().describe("the message text"),
      room_id: z.string().optional().describe("target room from list_chat_rooms; defaults to my coach chat"),
      partner_id: z
        .string()
        .optional()
        .describe("profile id — prepare a first message to this person instead of an existing room"),
      reply_to: z.string().optional().describe("message key to quote"),
    },
  },
  json((a) =>
    everfit.composeChatMessage({ message: a.message, roomId: a.room_id, partnerId: a.partner_id, replyTo: a.reply_to }),
  ),
);

server.registerTool(
  "send_chat_message",
  {
    description:
      "Send a chat message (to my coach, or wherever I say). THIS SENDS — the other side sees " +
      "it, it is not a draft. Confirm the exact text and recipient with me before calling, every " +
      "time. The undo soft-deletes to a 'deleted' tombstone (visible), so getting it right the " +
      "first time matters. Defaults to my coach chat when no room is given.",
    inputSchema: {
      message: z.string(),
      room_id: z.string().optional().describe("from list_chat_rooms; defaults to my coach chat"),
      partner_id: z.string().optional().describe("profile id — a first message creates the conversation"),
      reply_to: z.string().optional().describe("message key to quote"),
    },
  },
  json((a) => everfit.sendChatMessage({ message: a.message, roomId: a.room_id, partnerId: a.partner_id, replyTo: a.reply_to })),
);

server.registerTool(
  "edit_chat_message",
  {
    description:
      "Edit a chat message I sent. THIS WRITES — the message gains an 'edited' marker both sides " +
      "see. Confirm the new text with me first; to undo, edit again with the returned `previous` " +
      "text.",
    inputSchema: {
      room_id: z.string().describe("from list_chat_rooms"),
      message_id: z.string().describe("the message key from read_chat_messages"),
      content: z.string().describe("the new text"),
    },
  },
  json((a) => everfit.editChatMessage({ roomId: a.room_id, messageId: a.message_id, content: a.content })),
);

server.registerTool(
  "delete_chat_message",
  {
    description:
      "Delete one of my chat messages. THIS WRITES AND HAS NO UNDO — a soft delete that leaves a " +
      "'deleted' tombstone; the text cannot be restored. Only when I explicitly ask.",
    inputSchema: { room_id: z.string(), message_id: z.string() },
  },
  json((a) => everfit.deleteChatMessage({ roomId: a.room_id, messageId: a.message_id })),
);

server.registerTool(
  "react_to_message",
  {
    description:
      "React to a chat message with an emoji (like, heart, haha, star_struck, hi_five, fire, " +
      "celebration, trophy, ...). Visible to everyone in the room — confirm before reacting. " +
      "Returns an undo (unreact_to_message).",
    inputSchema: {
      room_id: z.string(),
      message_id: z.string(),
      type: z.string().optional().describe("default 'like'"),
    },
  },
  json((a) => everfit.reactToChatMessage({ roomId: a.room_id, messageId: a.message_id, type: a.type })),
);

server.registerTool(
  "unreact_to_message",
  {
    description: "Remove my reaction from a chat message — the undo for react_to_message.",
    inputSchema: { room_id: z.string(), message_id: z.string() },
  },
  json((a) => everfit.unreactToChatMessage({ roomId: a.room_id, messageId: a.message_id })),
);

server.registerTool(
  "list_clients",
  {
    description:
      "My client roster (trainer accounts only — a client account gets a permission error). " +
      "Each client has a client_id for the other tools' client_id parameter, and a last-engaged " +
      "time. Read-only.",
    inputSchema: {
      search: z.string().optional().describe("filter by name or email"),
      include_archived: z.boolean().optional().describe("list archived clients instead of active ones; default false"),
    },
  },
  json((a) => everfit.listClients({ q: a.search, archived: a.include_archived })),
);

server.registerTool(
  "get_client_overview",
  {
    description:
      "One client at a glance (trainer accounts): their profile, training compliance — assigned " +
      "vs actually tracked workouts for the last 7/14 days and per week, the 'are they keeping " +
      "up' view — and their feature toggles. Read-only. For the workouts themselves use " +
      "list_training_sessions with their client_id.",
    inputSchema: { client_id: z.string().describe("from list_clients") },
  },
  json(async (a) => ({
    profile: await everfit.getClientProfile(a.client_id),
    compliance: await everfit.getClientCompliance(a.client_id),
    features: await everfit.getClientFeatures(a.client_id),
  })),
);

server.registerTool(
  "list_workouts",
  {
    description:
      "Workouts in my library that I can assign to clients (trainer accounts). Each has a " +
      "workout_id for assign_workout. Read-only.",
    inputSchema: { search: z.string().optional().describe("filter by title") },
  },
  json((a) => everfit.listWorkouts({ q: a.search })),
);

server.registerTool(
  "assign_workout",
  {
    description:
      "Assign a workout from my library to a client's calendar (trainer accounts). THIS WRITES " +
      "REAL DATA the client sees on their calendar — confirm the client, workout and date with me " +
      "before calling, and never guess them. Returns the new assignment_id and an undo command.",
    inputSchema: {
      workout_id: z.string().describe("from list_workouts"),
      client_id: z.string().describe("from list_clients"),
      date: z.string().optional().describe("YYYY-MM-DD, default today"),
    },
  },
  json((a) => everfit.assignWorkout({ workout: a.workout_id, client: a.client_id, date: a.date })),
);

server.registerTool(
  "unassign_workout",
  {
    description:
      "Remove an assigned workout from a client's calendar (trainer accounts). THIS WRITES — " +
      "it is the undo for assign_workout, which returns the exact assignment_id to pass here.",
    inputSchema: { assignment_id: z.string().describe("the assignment_id from assign_workout") },
  },
  json((a) => everfit.unassignWorkout(a.assignment_id)),
);

server.registerTool(
  "invite_client",
  {
    description:
      "Invite someone to be my client (trainer accounts). THIS WRITES REAL DATA — it creates a " +
      "client record and, unless I say otherwise, emails them an invitation. Confirm the name, " +
      "email and whether to send the email with me before calling. Returns the new client_id and " +
      "an undo command.",
    inputSchema: {
      first_name: z.string(),
      last_name: z.string(),
      email: z.string().describe("their email address"),
      client_type: z.string().optional().describe("roster classification, e.g. 'Online' or 'In-Person'"),
      send_mail: z.boolean().optional().describe("default true — false creates the record without emailing them"),
    },
  },
  json((a) =>
    everfit.inviteClient({ firstName: a.first_name, lastName: a.last_name, email: a.email, clientType: a.client_type, sendMail: a.send_mail }),
  ),
);

server.registerTool(
  "delete_client",
  {
    description:
      "Remove a client from my roster (trainer accounts). THIS WRITES AND IS DESTRUCTIVE — " +
      "only as the undo for invite_client (which returns the exact client_id), or when I " +
      "explicitly ask to remove someone. Never call this to 'tidy up'.",
    inputSchema: { client_id: z.string().describe("the client_id from invite_client or list_clients") },
  },
  json((a) => everfit.removeClient(a.client_id)),
);

server.registerTool(
  "create_and_assign_workout",
  {
    description:
      "Compose a workout and put it on a client's calendar in one step (trainer accounts). THIS " +
      "WRITES REAL DATA the client sees — confirm the client, date, title and the workout content " +
      "with me before calling. Sections mirror get_training_session's prescribed shape; exercise " +
      "ids come from an existing workout (get_training_session's raw output or `workout --raw`). " +
      "Returns the assignment_id and an undo command.",
    inputSchema: {
      client_id: z.string().describe("from list_clients"),
      title: z.string(),
      description: z.string().optional(),
      date: z.string().optional().describe("YYYY-MM-DD, default today"),
      sections: z
        .array(
          z.object({
            title: z.string().optional(),
            type: z.string().optional().describe("e.g. 'warm_up', 'workout', 'cool_down'"),
            format: z.string().optional().describe("e.g. 'regular', 'amrap'"),
            note: z.string().optional(),
            exercises: z.array(
              z.object({
                exercise: z.string().describe("exercise id from an existing workout"),
                tempo: z.string().optional(),
                each_side: z.boolean().optional(),
                note: z.string().optional(),
                sets: z
                  .array(z.any())
                  .describe("e.g. [{reps: '4-6', weight: '100kg', rpe: '8', rest: '120'}]"),
              }),
            ),
          }),
        )
        .describe("the workout's sections"),
    },
  },
  json((a) =>
    everfit.addAssignment({ client: a.client_id, title: a.title, description: a.description, date: a.date, sections: a.sections }),
  ),
);

server.registerTool(
  "log_workout",
  {
    description:
      "Log a workout I did against one of my assignments (the app's tracking flow) — the " +
      "assignment becomes 'completed' and my coach sees it. THIS WRITES REAL DATA — confirm " +
      "which workout, and the note/rating if any, with me before calling. By default it logs the " +
      "assignment as prescribed (every set done); pass sections only for a partial or edited log " +
      "(the assignment's prescribed tree with sets marked is_completed). Returns an undo command.",
    inputSchema: {
      assignment_id: z.string().describe("from list_training_sessions"),
      completed_note: z.string().optional().describe("the session note my coach sees"),
      rating: z.number().int().min(1).max(5).optional(),
      duration_minutes: z.number().positive().optional().describe("session length; default: now back to now"),
      start: z.string().optional().describe("ISO session start; defaults to end minus duration"),
      end: z.string().optional().describe("ISO session end; defaults to now"),
      sections: z.array(z.any()).optional().describe("the assignment's prescribed tree with sets marked done; omit for as-prescribed"),
    },
  },
  json(async (a) => {
    let sections = a.sections;
    if (!sections) {
      const raw = await everfit.getTrainingSession(a.assignment_id, { raw: true });
      sections = markPrescribedDone(raw.sections_target ?? raw.sections);
    }
    return everfit.logWorkout({
      assignmentId: a.assignment_id,
      sections,
      completedNote: a.completed_note,
      rating: a.rating,
      durationMinutes: a.duration_minutes,
      startDate: a.start,
      end: a.end,
    });
  }),
);

server.registerTool(
  "reset_workout",
  {
    description:
      "Wipe what was logged against an assignment (trainer's client or me). THIS WRITES AND IS " +
      "DESTRUCTIVE to logged data — only as the undo for log_workout (which returns the exact " +
      "assignment_id), or when I explicitly ask to clear a session log.",
    inputSchema: { assignment_id: z.string().describe("the assignment_id from log_workout") },
  },
  json((a) => everfit.resetWorkout(a.assignment_id)),
);

server.registerTool(
  "move_workout",
  {
    description:
      "Move a scheduled workout to another day (the app's reschedule). THIS WRITES — confirm the " +
      "workout and the new date with me first. Returns an undo that moves it back.",
    inputSchema: {
      assignment_id: z.string().describe("from list_training_sessions"),
      date: z.string().describe("YYYY-MM-DD, the new day"),
    },
  },
  json((a) => everfit.moveWorkout(a.assignment_id, { date: a.date })),
);

server.registerTool(
  "cancel_workout",
  {
    description:
      "Cancel a workout session (the app's 'cancel workout'). THIS WRITES: it clears the " +
      "session's schedule and any logged result, and there is NO un-cancel. Confirm with me " +
      "first; to restore afterwards, log it again or remove the assignment.",
    inputSchema: { assignment_id: z.string() },
  },
  json((a) => everfit.cancelWorkout(a.assignment_id)),
);

server.registerTool(
  "copy_workout",
  {
    description:
      "Copy a scheduled workout to another day — handy for repeating a session (the app's " +
      "copy/paste). THIS WRITES: creates a new assignment. Confirm the source, day and client " +
      "with me first. Returns the new assignment_id and an undo command.",
    inputSchema: {
      assignment_id: z.string().describe("the assignment to copy"),
      date: z.string().describe("YYYY-MM-DD, the copy's day"),
      client_id: z.string().optional().describe("defaults to the assignment's own client"),
    },
  },
  json((a) => everfit.copyWorkout(a.assignment_id, { date: a.date, client: a.client_id })),
);

server.registerTool(
  "high_five_workout",
  {
    description:
      "High-five one of my completed workouts — a cheer the client sees on their session. Mild, " +
      "but it is visible to them and Everfit has NO remove endpoint for it (add-once), so ask me " +
      "before sending one. Only completed workouts take a high-five.",
    inputSchema: { assignment_id: z.string() },
  },
  json((a) => everfit.highFive(a.assignment_id)),
);

server.registerTool(
  "rate_workout",
  {
    description:
      "Rate one of my completed workouts 1-5 (my coach sees it). THIS WRITES — confirm the " +
      "rating with me first. Only completed workouts can be rated; log_workout can set the " +
      "rating at log time instead.",
    inputSchema: { assignment_id: z.string(), rating: z.number().int().min(1).max(5) },
  },
  json((a) => everfit.rateWorkout(a.assignment_id, a.rating)),
);

server.registerTool(
  "get_macro_goals",
  {
    description:
      "My macro-nutrition goals per day type (training_day / rest_day): the targets my coach set " +
      "that get_macro_day measures against. Trainer accounts pass client_id. Read-only.",
    inputSchema: {
      type: z.string().optional().describe("'training_day' or 'rest_day'; omit for both"),
      client_id: z.string().optional().describe("trainer accounts: whose goals"),
    },
  },
  json((a) => everfit.getMacroGoals({ type: a.type, client: a.client_id })),
);

server.registerTool(
  "set_macro_goal",
  {
    description:
      "Set my macro-nutrition goal for a day type (trainer accounts set it for a client). THIS " +
      "WRITES REAL DATA — confirm the numbers with me first and never invent them. The server " +
      "recomputes calories from the macros (protein*4 + carbs*4 + fat*9). Returns an undo that " +
      "restores the previous goal.",
    inputSchema: {
      protein: z.number().describe("grams"),
      carbs: z.number().describe("grams"),
      fat: z.number().describe("grams"),
      calories: z.number().optional().describe("advisory — recomputed server-side"),
      type: z.string().optional().describe("'training_day' (default) or 'rest_day'"),
      setting: z.string().optional().describe("'all_macro' (default) | 'protein_calories' | 'calories_only'"),
      client_id: z.string().optional().describe("trainer accounts: whose goal"),
    },
  },
  json((a) =>
    everfit.setMacroGoal({
      protein: a.protein,
      carbs: a.carbs,
      fat: a.fat,
      calories: a.calories,
      type: a.type,
      setting: a.setting,
      client: a.client_id,
    }),
  ),
);

server.registerTool(
  "search_foods",
  {
    description:
      "Search the food database (nutrition-ai) — foods I can log with log_food, each with its " +
      "nutrition. Read-only.",
    inputSchema: { query: z.string(), page: z.number().optional(), per_page: z.number().optional() },
  },
  json((a) => everfit.searchFoods({ q: a.query, page: a.page, perPage: a.per_page })),
);

server.registerTool(
  "list_food_journal",
  {
    description: "My logged-food journal (the food diary, distinct from the meal tracker's log_meal). Read-only.",
    inputSchema: {
      search: z.string().optional(),
      saved: z.boolean().optional().describe("only saved (reusable) entries"),
      page: z.number().optional(),
      per_page: z.number().optional(),
    },
  },
  json((a) => everfit.listFoods({ search: a.search, saved: a.saved, page: a.page, perPage: a.per_page })),
);

server.registerTool(
  "log_food",
  {
    description:
      "Log a food item to my food diary (the app's food-journal flow — distinct from log_meal's " +
      "quick-add). THIS WRITES REAL DATA my coach can see — confirm the food and numbers with me " +
      "first. Returns the food_id and an undo that removes both the entry and its meal shell.",
    inputSchema: {
      name: z.string(),
      calories: z.number(),
      protein: z.number().optional().describe("grams, default 0"),
      carbs: z.number().optional().describe("grams, default 0"),
      fat: z.number().optional().describe("grams, default 0"),
      servings: z.number().optional().describe("default 1"),
      category: z.string().optional().describe("breakfast | lunch | dinner | snack | none"),
      day: z.string().optional().describe("YYYY-MM-DD, default today"),
      image: z.string().optional().describe("a photo URI; a placeholder is used when omitted"),
      client_id: z.string().optional().describe("trainer accounts: whose diary"),
    },
  },
  json((a) =>
    everfit.logFood({
      name: a.name,
      calories: a.calories,
      protein: a.protein,
      carbs: a.carbs,
      fat: a.fat,
      servings: a.servings,
      category: a.category,
      day: a.day,
      image: a.image,
      client: a.client_id,
    }),
  ),
);

server.registerTool(
  "delete_food",
  {
    description:
      "Delete a food-diary entry (and its meal shell when meal_id is given). THIS WRITES — it is " +
      "the undo for log_food, which returns the exact ids to pass here.",
    inputSchema: {
      food_id: z.string(),
      meal_id: z.string().optional().describe("the entry's meal shell, from log_food"),
    },
  },
  json((a) => everfit.deleteFood(a.food_id, { mealId: a.meal_id })),
);

server.registerTool(
  "save_food",
  {
    description:
      "Save or unsave a food-diary entry as a reusable food. Mild write — confirm before saving " +
      "someone else's food to my list.",
    inputSchema: { food_id: z.string(), saved: z.boolean().optional().describe("default true; false unsaves") },
  },
  json((a) => everfit.setFoodSaved(a.food_id, a.saved ?? true)),
);

server.registerTool(
  "list_meal_plans",
  {
    description:
      "Meal plans assigned to me. Feature-gated: answers a permission error unless my coach " +
      "enabled Meal Plans. Read-only.",
    inputSchema: {},
  },
  json(() => everfit.listMealPlans()),
);

server.registerTool(
  "list_habits",
  { description: "My habits today and their state. Read-only.", inputSchema: {} },
  json(() => everfit.listHabits()),
);

server.registerTool(
  "create_workout",
  {
    description:
      "Create a workout in my library WITHOUT assigning it to anyone (trainer accounts). THIS " +
      "WRITES — confirm the content with me first. Sections mirror get_training_session's " +
      "prescribed shape. Returns the workout_id and an undo command.",
    inputSchema: {
      title: z.string(),
      description: z.string().optional(),
      sections: z.array(z.any()).describe("same shape as create_and_assign_workout's sections"),
    },
  },
  json((a) => everfit.createWorkout({ title: a.title, description: a.description, sections: a.sections })),
);

server.registerTool(
  "delete_library_workout",
  {
    description:
      "Delete a workout from my library (trainer accounts). THIS WRITES AND IS DESTRUCTIVE — " +
      "only as the undo for create_workout / save_workout_to_library (which return the exact " +
      "workout_id), or when I explicitly ask.",
    inputSchema: { workout_id: z.string() },
  },
  json((a) => everfit.deleteLibraryWorkout(a.workout_id)),
);

server.registerTool(
  "save_workout_to_library",
  {
    description:
      "Save one of my client's assigned workouts to my library for reuse (trainer accounts). " +
      "THIS WRITES — a new library workout appears. Pass saved_logged_version to save what was " +
      "actually logged instead of the prescribed plan. Returns the workout_id and an undo.",
    inputSchema: {
      assignment_id: z.string(),
      saved_logged_version: z.boolean().optional().describe("default false — saves the prescribed version"),
    },
  },
  json((a) => everfit.saveWorkoutToLibrary(a.assignment_id, { isLogged: a.saved_logged_version })),
);

server.registerTool(
  "set_client_feature",
  {
    description:
      "Toggle a feature for one of my clients (training, workout comments, ...) — it changes " +
      "what their app shows. THIS WRITES — confirm with me first. Returns an undo that flips it " +
      "back.",
    inputSchema: {
      client_id: z.string(),
      type: z.string().describe("from get_client_overview's features list"),
      state: z.boolean(),
    },
  },
  json((a) => everfit.setClientFeature({ client: a.client_id, type: a.type, state: a.state })),
);

server.registerTool(
  "get_client_note",
  {
    description: "My note or goal about a client (trainer accounts) — visible to coaches, not the client. Read-only.",
    inputSchema: { client_id: z.string(), type: z.string().optional().describe("'note' (default) or 'goal'") },
  },
  json((a) => everfit.getClientNote({ client: a.client_id, type: a.type })),
);

server.registerTool(
  "set_client_note",
  {
    description:
      "Write my note or goal about a client (trainer accounts) — visible to coaches, not the " +
      "client. THIS WRITES — confirm the content with me first. Returns an undo that clears it.",
    inputSchema: {
      client_id: z.string(),
      content: z.string(),
      type: z.string().optional().describe("'note' (default) or 'goal'"),
    },
  },
  json((a) => everfit.setClientNote({ client: a.client_id, content: a.content, type: a.type })),
);

server.registerTool(
  "clear_client_note",
  {
    description: "Clear my note/goal about a client (trainer accounts) — the undo for set_client_note.",
    inputSchema: { client_id: z.string(), type: z.string().optional() },
  },
  json((a) => everfit.clearClientNote({ client: a.client_id, type: a.type })),
);

server.registerTool(
  "resend_invite",
  {
    description:
      "Re-send a client's invitation email (trainer accounts). THIS SENDS A REAL EMAIL to them — " +
      "confirm the address with me first.",
    inputSchema: { client_id: z.string(), email: z.string() },
  },
  json((a) => everfit.resendInvite(a.client_id, a.email)),
);

server.registerTool(
  "list_teammates",
  { description: "My co-coaches on this workspace (trainer accounts). Read-only.", inputSchema: {} },
  json(() => everfit.listTeammates()),
);

// Run directly (including via the npm bin symlink, hence realpath) => serve. Imported => don't.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  await server.connect(new StdioServerTransport());
}

export { server, everfit };
