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
export function createCoachApi({ get }) {
  return {
    /**
     * My clients (the roster) — GET trainer/v2/clients_mobile_list.
     *
     * @param {object} [o]
     * @param {string} [o.q]        search name/email
     * @param {number} [o.page]
     * @param {number} [o.perPage]
     * @param {boolean} [o.archived]  include archived clients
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
  };
}
