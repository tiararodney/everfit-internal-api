// Coach-side (trainer) API methods: the surface of the "Everfit for Coach" app, reverse-engineered
// from com.everfit.coach 2.94.1 (TrainerAPI/CoachClientApi/WorkoutAPI in the decompile) and verified
// against the live API 2026-12-20. Composed into createClient()'s return, so all the shared logic
// (auth, a client's workouts/metrics/macros via the `client` parameter) stays in client.mjs — the
// endpoints are literally the same, seen from the trainer's seat. No Node built-ins here either.
//
// Trainer accounts cannot use the client app's login at all: they authenticate with the coach
// app's identity (`everfit login --app android-coach`, identities in apps.json).

const isoTime = (ms) => (ms == null ? null : new Date(ms).toISOString());

// Wire set fields are value objects ({reps: {value: "4-6"}}). Accept the read-side shape as-is,
// plain values, and "100kg"-style weights. The unit suffix resolves to the catalog's full unit
// document: the server 500s on a partial set_unit like {title: "kg"} — the read side always
// carries the whole document, so the write side must too.
function builderSet({ weight, ...rest }, units = []) {
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    if (v == null) continue;
    out[k] = k === "is_completed" ? Boolean(v) : typeof v === "object" ? v : { value: String(v) };
  }
  if (weight != null) {
    if (typeof weight === "object") out.weight = weight;
    else {
      const m = /^\s*(-?[\d.]+)\s*([a-zA-Z]*)\s*$/.exec(String(weight));
      const suffix = m?.[2]?.toLowerCase() ?? "";
      const unit = suffix ? units.find((u) => u.unique_code?.toLowerCase() === suffix || u.title?.toLowerCase() === suffix || u.name?.toLowerCase() === suffix) : null;
      if (suffix && !unit) {
        throw new Error(`unknown weight unit "${m[2]}" — one of: ${[...new Set(units.map((u) => u.unique_code))].join(", ")}`);
      }
      out.weight = { value: m ? m[1] : String(weight), ...(unit ? { set_unit: unit } : {}) };
    }
  }
  return out;
}

// Friendly sections mirror the read side's shape; this maps them onto the builder tree
// (sections_target[].exercises[].supersets[] — one superset per exercise).
function builderSection(sec, units) {
  return {
    title: sec.title ?? "",
    ...(sec.type ? { type: sec.type } : {}),
    ...(sec.format ? { format: sec.format } : {}),
    note: sec.note ?? "",
    ...(sec.round != null ? { round: sec.round } : {}),
    ...(sec.time != null ? { time: sec.time } : {}),
    exercises: (sec.exercises ?? []).map((ex) => ({
      supersets: [
        {
          exercise: ex.exercise,
          tempo: ex.tempo ?? null,
          each_side: Boolean(ex.each_side),
          note: ex.note ?? "",
          // exercise_instance is REQUIRED — a superset without it is silently dropped by the
          // server (no error, the exercise just comes back empty). The instance carries the
          // exercise id and its display title.
          exercise_instance: ex.exercise_instance ?? { exercise: ex.exercise, title: ex.exercise_title ?? "" },
          alternatives: ex.alternatives ?? [],
          training_sets: (ex.sets ?? []).map((s) => builderSet(s, units)),
        },
      ],
    })),
  };
}

/** One client as the coach sees them (trainer/v2/clients_mobile_list and friends). */
export function summarizeClient(c) {
  return {
    client_id: c._id,
    name: c.full_name ?? `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim(),
    email: c.email ?? null,
    timezone: c.timezone ?? null,
    type: c.client_type ?? null, // e.g. "In-Person" — the coach's own classification
    connection: c.client_connection ?? null,
    archived: Boolean(c.is_archived),
    last_engaged: isoTime(c.last_engaged),
  };
}

/**
 * @param {object} core the createClient() closure: its get/send/login
 */
export function createCoachApi({ get, send, login, mdy }) {
  return {
    /**
     * My clients (the roster) — GET trainer/v2/clients_mobile_list.
     *
     * @param {object} [o]
     * @param {string} [o.q]        search name/email
     * @param {number} [o.page]
     * @param {number} [o.perPage]
     * @param {boolean} [o.archived]  list archived clients instead of active ones
     */
    async listClients({ q, page = 1, perPage = 20, archived = false } = {}) {
      const res = await get("trainer/v2/clients_mobile_list", {
        page,
        per_page: perPage,
        search: q,
        is_archived: archived,
      });
      const clients = (res.data ?? []).map(summarizeClient);
      return { total: res.total ?? clients.length, clients };
    },

    /** Search clients (and past clients) by name/email — GET trainer/searchClient. */
    async searchClients(q) {
      if (!q) throw new Error("searchClients needs a query");
      const res = await get("trainer/searchClient", { q });
      return { clients: (res.data ?? []).map(summarizeClient) };
    },

    /** One client's profile card — GET client_management/simple_client_profile. */
    async getClientProfile(clientId) {
      if (!clientId) throw new Error("getClientProfile needs a client id — see listClients");
      const d = (await get("client_management/simple_client_profile", { clientId: clientId })).data ?? {};
      return {
        ...summarizeClient(d),
        trainers: (d.trainers ?? []).map((t) => ({ id: t.trainer, active: t.active, since: isoTime(t.updatedAt) })),
      };
    },

    /**
     * Training compliance: how many assigned workouts the client has vs. actually tracked,
     * for the last 7/14 days, this week and next — GET workout/v2/assignment/dashboard/mobile.
     * The coach's "are they keeping up" glance.
     */
    async getClientCompliance(clientId, { timezone } = {}) {
      if (!clientId) throw new Error("getClientCompliance needs a client id — see listClients");
      const tz = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
      return (await get("workout/v2/assignment/dashboard/mobile", { client: clientId, timezone: tz })).data ?? {};
    },

    /** Per-client feature toggles (training, workout comments, ...) — trainer/client_info/feature_preferences. */
    async getClientFeatures(clientId) {
      if (!clientId) throw new Error("getClientFeatures needs a client id — see listClients");
      const res = await get("trainer/client_info/feature_preferences", { client: clientId });
      return (res.data ?? []).map((f) => ({ type: f.type, title: f.title, enabled: f.state }));
    },

    /** Workouts in my library — the pool I assign to clients. GET workout/v2/list_mobile. */
    async listWorkouts({ q, page = 1, perPage = 20 } = {}) {
      const res = await get("workout/v2/list_mobile", { page, per_page: perPage, q });
      const workouts = (res.data ?? []).map((w) => ({ workout_id: w._id, title: w.title ?? null }));
      return { total: res.total ?? workouts.length, workouts };
    },

    /**
     * Assign a workout from my library to a client's calendar — POST workout/v2/assign.
     * THIS WRITES: the client sees the workout. The body is the app's {workout, client, date,
     * timezone} and was validated with a create-and-delete round trip (2026-12-20); undo with
     * unassignWorkout — the returned `undo` field has the exact command.
     *
     * @param {object} a
     * @param {string} a.workout    workout id from listWorkouts
     * @param {string} a.client     client id from listClients
     * @param {string} [a.date]     YYYY-MM-DD or ISO; defaults to today
     * @param {string} [a.timezone] defaults to the system timezone
     */
    async assignWorkout({ workout, client, date, timezone } = {}) {
      if (!workout) throw new Error("assignWorkout needs a workout id — see listWorkouts");
      if (!client) throw new Error("assignWorkout needs a client id — see listClients");
      const body = {
        workout,
        client,
        date: date ?? new Date().toISOString().slice(0, 10),
        timezone: timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
      };
      const res = await send("POST", "workout/v2/assign", body);
      const a = res.data ?? res;
      return {
        assignment_id: a._id,
        day: a.day ?? body.date,
        client_id: client,
        workout_id: workout,
        undo: `everfit unassign ${a._id}`,
      };
    },

    /**
     * Remove an assigned workout from a client's calendar — the undo for assignWorkout and
     * addAssignment (the workout a builder assignment carries lives inside it, so this removes
     * the whole thing).
     */
    async unassignWorkout(assignmentId) {
      if (!assignmentId) throw new Error("unassignWorkout needs an assignment id");
      await send("DELETE", `workout/v2/assignment/${assignmentId}/delete`);
      return { assignment_id: assignmentId, removed: true };
    },

    /**
     * Unit categories with the full unit documents that sets carry as set_unit —
     * GET unit/category/list. For composing workouts (addAssignment resolves weight suffixes
     * against this automatically).
     */
    async listUnits() {
      const cats = await get("unit/category/list");
      return (cats.data ?? cats).map((cat) => ({
        category: cat.name ?? cat.unique_code,
        default_unit: cat.default_unit?.unique_code ?? null,
        units: (cat.units ?? []).map((u) => ({ code: u.unique_code, title: u.title ?? u.name, id: u._id })),
      }));
    },

    /**
     * Compose a workout and assign it in one POST — workout/v2/assignment/add, the app's
     * workout builder. THIS WRITES: the client sees the workout on their calendar. Round-trip
     * verified 2026-12-20 (sections survive read-back intact); undo with unassignWorkout — the
     * returned `undo` field has the command.
     *
     * Sections mirror the read side's shape. Exercise ids come from an existing workout's detail
     * (sections[].exercises[].supersets[].exercise) — there is no exercise-search endpoint here
     * yet. Sets accept plain values ({reps: "4-6", weight: "100kg", rpe: "8", rest: "120"}) or the
     * read side's value objects; a weight unit suffix resolves against the unit catalog
     * (listUnits) to the full document the wire requires.
     *
     * @param {object} a
     * @param {string} a.client       client id from listClients
     * @param {string} a.title
     * @param {Array}  a.sections     [{title?, type?, format?, note?, round?, time?,
     *                                 exercises: [{exercise, tempo?, each_side?, note?, sets: [...]}]}]
     * @param {string} [a.description]
     * @param {string} [a.date]       YYYY-MM-DD or MM-DD-YYYY; defaults to today
     */
    async addAssignment({ client, title, description, sections = [], date } = {}) {
      if (!client) throw new Error("addAssignment needs a client id — see listClients");
      if (!title) throw new Error("addAssignment needs a title");
      if (!sections.length) throw new Error("addAssignment needs at least one section with exercises");
      // Only fetch the catalog when a set actually carries a unit suffix.
      const needsUnits = sections.some((s) => (s.exercises ?? []).some((e) => (e.sets ?? []).some((set) => typeof set.weight === "string" && /[a-zA-Z]/.test(set.weight))));
      const cats = needsUnits ? (await get("unit/category/list")).data ?? [] : [];
      const units = cats.flatMap((cat) => cat.units ?? []);
      const body = {
        title,
        description: description ?? "",
        day: mdy(date),
        author: (await login()).clientId,
        share: 0,
        client,
        sections_target: sections.map((s) => builderSection(s, units)),
      };
      const res = await send("POST", "workout/v2/assignment/add", body);
      const a = res.data ?? res;
      return {
        assignment_id: a._id,
        day: a.day ?? body.day,
        client_id: client,
        title,
        sections: sections.length,
        undo: `everfit unassign ${a._id}`,
      };
    },

    /**
     * Invite someone to be my client — POST trainer/invite. THIS WRITES: creates a client record,
     * and unless sendMail is false it emails them an invitation. Round-trip verified 2026-12-20
     * with a throwaway invitee; undo with removeClient (the returned `undo` field has the command).
     *
     * @param {object} a
     * @param {string} a.firstName
     * @param {string} a.lastName
     * @param {string} a.email
     * @param {string} [a.clientType]  the roster's classification, e.g. "Online" or "In-Person"
     * @param {boolean} [a.sendMail]   default true (the app's behaviour); false creates quietly
     */
    async inviteClient({ firstName, lastName, email, clientType, sendMail = true } = {}) {
      if (!firstName) throw new Error("inviteClient needs a first name");
      if (!lastName) throw new Error("inviteClient needs a last name");
      if (!email) throw new Error("inviteClient needs an email");
      const res = await send("POST", "trainer/invite", {
        client_info: {
          first_name: firstName,
          last_name: lastName,
          email,
          ...(clientType ? { client_type: clientType } : {}),
        },
        send_mail: Boolean(sendMail),
      });
      const d = res.data ?? res;
      return {
        client_id: d._id,
        name: d.full_name ?? `${firstName} ${lastName}`,
        email: d.email ?? email,
        invitation_link: d.invitation_link ?? null,
        undo: `everfit delete-client ${d._id}`,
      };
    },

    /**
     * Remove a client from my roster — the undo for inviteClient. THIS WRITES, and it is the
     * app's own two-step: an active client must be archived before it can be deleted (the delete
     * refuses otherwise with 406). Round-trip verified 2026-12-20.
     */
    async removeClient(clientId) {
      if (!clientId) throw new Error("removeClient needs a client id");
      await send("POST", "v3/client-management/archive-clients", { clients: [clientId] });
      await send("POST", "trainer/client/delete", { clients: [clientId] });
      return { client_id: clientId, removed: true };
    },

    /**
     * Create a workout in my library WITHOUT assigning it — POST workout/v2/add. THIS WRITES.
     * Note the wire quirk: a library workout's tree is `sections` (assignments call theirs
     * `sections_target`); both are the same builder shape addAssignment takes. Undo with
     * deleteLibraryWorkout. Round-trip verified 2026-12-20.
     */
    async createWorkout({ title, description, sections = [] } = {}) {
      if (!title) throw new Error("createWorkout needs a title");
      if (!sections.length) throw new Error("createWorkout needs at least one section with exercises");
      const cats = (await get("unit/category/list")).data ?? [];
      const units = cats.flatMap((cat) => cat.units ?? []);
      const res = await send("POST", "workout/v2/add", {
        title,
        description: description ?? "",
        share: 0,
        author: (await login()).clientId,
        sections: sections.map((s) => builderSection(s, units)),
      });
      const w = res.data ?? res;
      return {
        workout_id: w._id,
        title,
        sections: sections.length,
        undo: `everfit workout-delete-library ${w._id}`,
      };
    },

    /** Delete a library workout — the undo for createWorkout (and for saveWorkoutToLibrary). */
    async deleteLibraryWorkout(workoutId) {
      if (!workoutId) throw new Error("deleteLibraryWorkout needs a workout id");
      await send("DELETE", `workout/v2/delete/${workoutId}`);
      return { workout_id: workoutId, removed: true };
    },

    /**
     * Save an assignment's workout to my library — POST workout/v2/assignment/{id}/saveToLibrary
     * ({is_logged: false} keeps the prescribed version; true saves what was actually logged).
     * THIS WRITES: a new library workout appears. Undo with deleteLibraryWorkout. Round-trip
     * verified 2026-12-20.
     */
    async saveWorkoutToLibrary(assignmentId, { isLogged = false } = {}) {
      if (!assignmentId) throw new Error("saveWorkoutToLibrary needs an assignment id");
      const res = await send("POST", `workout/v2/assignment/${assignmentId}/saveToLibrary`, { is_logged: Boolean(isLogged) });
      const w = res.data ?? res;
      return {
        workout_id: w._id ?? null,
        from_assignment: assignmentId,
        saved_logged_version: Boolean(isLogged),
        undo: w._id ? `everfit workout-delete-library ${w._id}` : "delete the saved copy from the library (it is in list_workouts)",
      };
    },

    /**
     * Set a per-client feature toggle (training, workout comments, ...) — PUT
     * trainer/client_info/feature_preferences/update (form-encoded, like the app). THIS WRITES:
     * it changes what the client's app shows them. The undo flips it back. Round-trip verified
     * 2026-12-20.
     */
    async setClientFeature({ client, type, state } = {}) {
      if (!client || !type) throw new Error("setClientFeature needs client and type — see getClientFeatures");
      const prev = ((await get("trainer/client_info/feature_preferences", { client })).data ?? []).find((f) => f.type === type);
      await send("PUT", "trainer/client_info/feature_preferences/update", new URLSearchParams({ client, type, state: String(Boolean(state)) }));
      return {
        client_id: client,
        type,
        state: Boolean(state),
        previous: prev ? Boolean(prev.state) : null,
        undo: prev ? `everfit client-feature ${client} ${type} ${prev.state ? "on" : "off"}` : null,
      };
    },

    /**
     * My note/goal about a client — GET trainer/client_info/detail?type=note|goal. The endpoint
     * returns the content as a bare string.
     */
    async getClientNote({ client, type = "note" } = {}) {
      if (!client) throw new Error("getClientNote needs a client id");
      const res = await get("trainer/client_info/detail", { client, type });
      return { client_id: client, type, content: res.data ?? null };
    },

    /**
     * Write my note/goal about a client — POST trainer/client_info/add {client, type, content}.
     * THIS WRITES (visible to me and any co-coaches, not the client). The app's own removal flow
     * is the same endpoint with EMPTY content — that is the undo. Round-trip verified 2026-12-20.
     */
    async setClientNote({ client, type = "note", content } = {}) {
      if (!client) throw new Error("setClientNote needs a client id");
      if (content == null) throw new Error("setClientNote needs content (empty string clears the note)");
      await send("POST", "trainer/client_info/add", { client, type, content });
      return {
        client_id: client,
        type,
        content,
        undo: `everfit client-note-clear ${client} --type ${type}`,
      };
    },

    /** Clear my note/goal about a client (the app sends empty content) — the undo for setClientNote. */
    async clearClientNote({ client, type = "note" } = {}) {
      if (!client) throw new Error("clearClientNote needs a client id");
      await send("POST", "trainer/client_info/add", { client, type, content: "" });
      return { client_id: client, type, content: null };
    },

    /**
     * Re-send a client's invitation email — POST trainer/client/resend/{id}. THIS SENDS AN
     * EMAIL to them. Round-trip verified 2026-12-20 against an undeliverable throwaway address.
     */
    async resendInvite(clientId, email) {
      if (!clientId || !email) throw new Error("resendInvite needs the client id and their email");
      const res = await send("POST", `trainer/client/resend/${clientId}`, { invite_to_connect: true, email });
      return { client_id: clientId, email, sent: true, note: "this sends a real email to that address" };
    },

    /** My teammates (co-coaches on the workspace) — GET team/list_member. */
    async listTeammates() {
      const res = await get("team/list_member");
      return (res.data ?? []).map((t) => ({
        id: t._id,
        name: t.full_name ?? `${t.first_name ?? ""} ${t.last_name ?? ""}`.trim(),
        email: t.email ?? t.profile_email ?? null,
      }));
    },
  };
}
