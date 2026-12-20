// Coach-side (trainer) API methods: the surface of the "Everfit for Coach" app, reverse-engineered
// from com.everfit.coach 2.94.1 (TrainerAPI/CoachClientApi/WorkoutAPI in the decompile) and verified
// against the live API 2026-12-20. Composed into createClient()'s return, so all the shared logic
// (auth, a client's workouts/metrics/macros via the `client` parameter) stays in client.mjs — the
// endpoints are literally the same, seen from the trainer's seat. No Node built-ins here either.
//
// Trainer accounts cannot use the client app's login at all: they authenticate with the coach
// app's identity (`everfit login --app android-coach`, identities in apps.json).

const isoTime = (ms) => (ms == null ? null : new Date(ms).toISOString());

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
export function createCoachApi({ get, send }) {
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

    /** Remove an assigned workout from a client's calendar — the undo for assignWorkout. */
    async unassignWorkout(assignmentId) {
      if (!assignmentId) throw new Error("unassignWorkout needs an assignment id");
      await send("DELETE", `workout/v2/assignment/${assignmentId}/delete`);
      return { assignment_id: assignmentId, removed: true };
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
  };
}
