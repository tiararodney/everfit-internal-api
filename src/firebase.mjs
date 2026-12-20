// Firebase Realtime Database access for the coach chat (inbox). Chat messages live in Firebase,
// not in the Everfit REST API: there is no REST endpoint that lists them, on any client.
// Usable standalone: import { signInWithCustomToken, rtdbGet } from "./firebase.mjs"
//
// Two quirks force the hand-rolled wire protocol below (reverse-engineered from the web app's
// firebase-js-sdk, verified against the live database 2026-12-20):
//
// 1. RTDB REST is unusable for Everfit. The custom token from profile/get-firebase-token embeds
//    the whole profile (a ~9.6 KB `trainer` claim), so the ID token it mints is ~14 KB. RTDB REST
//    authenticates via `?auth=` or `Authorization: Bearer`, and the front-end nginx rejects
//    request lines/headers over ~8 KB with a bare `400 Bad Request`. The SDKs never hit this
//    because they authenticate inside the WebSocket payload instead.
// 2. The SDK's auth message works only in one shape: action "auth" with the bare ID token as
//    `cred`. "gauth" (what the SDK picks for tokens without a `claims` claim) comes back
//    `permission_denied`, and adding the SDK's `noauth: true` flag makes the server reject the
//    message outright ("Error on incoming message").
//
// No `process` on Hermes/browsers/Workers — read env defensively so this file loads anywhere.
// Needs a global WebSocket (browsers, React Native, Node >= 22).

const env = typeof process === "undefined" ? {} : (process.env ?? {});

// Public API keys are not secrets — this one ships in every APK and web bundle (Everfit's
// Firebase project). It only gates sign-in, which still needs a valid custom token.
const API_KEY = env.EVERFIT_FIREBASE_API_KEY ?? "AIzaSyAFjyyLKdsCjat7PKwGpZ5jbE2WhSjDmRg";
// The chat database is one Firebase project for all Everfit accounts (databaseURL in the app).
const DB_HOST = env.EVERFIT_FIREBASE_DB ?? "everfit-136b3.firebaseio.com";
const NS = DB_HOST.replace(/\.firebaseio\.com$/, "");

/**
 * Exchange an Everfit custom token (GET profile/get-firebase-token) for a Firebase ID token.
 * Custom tokens are single-use sign-in credentials; ID tokens are what RTDB auth accepts and
 * expire in an hour, so mint one per call chain rather than storing it.
 */
export async function signInWithCustomToken(customToken) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!r.ok || !j.idToken) {
    throw new Error(`firebase sign-in failed: ${r.status} ${j.error?.message ?? JSON.stringify(j).slice(0, 200)}`);
  }
  return j.idToken;
}

/**
 * Translate a friendly query to the wire format the SDK sends (`queryObject()` in firebase-js-sdk).
 * `i: ".key"` orders by the push key, which is the message order both apps page with.
 * Bounds are INCLUSIVE and key-index queries accept neither name bounds (sn/en) — the server
 * rejects those with "Too many parameters for key index".
 */
export function wireQuery({ limit, endAt } = {}) {
  const q = { i: ".key" };
  if (limit != null) {
    q.l = limit;
    q.vf = "r"; // limitToLast
  }
  if (endAt != null) q.ep = endAt; // orderByKey().endAt(key), inclusive
  return q;
}

/**
 * One-shot read of an RTDB path. Opens a connection, authenticates, registers the query and
 * resolves with the value once the server has answered; the socket is closed after.
 *
 * The wire framing (the SDK's websocket transport): a text frame that is only digits is a frame
 * count, and that many following frames join into one JSON document — messages above 16 KB
 * (like the auth response, which echoes the 14 KB token back) arrive split.
 *
 * @param {object} o
 * @param {string} o.idToken   Firebase ID token from signInWithCustomToken()
 * @param {string} o.path      e.g. "messages/<roomId>"
 * @param {object} [o.query]   output of wireQuery()
 * @returns {Promise<*>} the node value, or null when the path is empty
 */
export async function rtdbGet({ idToken, path, query, timeoutMs = 15000 } = {}) {
  const WS = globalThis.WebSocket;
  if (typeof WS === "undefined") {
    throw new Error("no global WebSocket — chat reads need a browser, React Native, or Node >= 22");
  }

  const ws = new WS(`wss://${DB_HOST}/.ws?v=5&ns=${NS}`);
  let done = false;
  let timer;
  const finish = (fn, v) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try {
      ws.close();
    } catch {
      // already gone
    }
    fn(v);
  };

  return await new Promise((resolve, reject) => {
    timer = setTimeout(() => finish(reject, new Error(`rtdb ${path}: timed out after ${timeoutMs}ms`)), timeoutMs);
    ws.onerror = () => finish(reject, new Error(`rtdb ${path}: WebSocket error`));
    ws.onclose = () => finish(reject, new Error(`rtdb ${path}: connection closed before a reply`));

    // Reassemble transport frames (see the note above).
    let frames = null;
    let authenticated = false;
    let got; // the data event, which the server may deliver before or after the query's "ok"
    ws.onmessage = (m) => {
      let str = String(m.data);
      if (frames === null && /^\d{1,6}$/.test(str)) {
        frames = { count: Number(str), parts: [] };
        return;
      }
      if (frames !== null) {
        frames.parts.push(str);
        if (frames.parts.length < frames.count) return;
        str = frames.parts.join("");
        frames = null;
      }
      let j;
      try {
        j = JSON.parse(str);
      } catch {
        return; // not our protocol (or a partial we failed to reassemble)
      }
      const d = j.t === "d" ? j.d : null;
      if (!d) return; // control frames: handshake ("h"), pings, resets — nothing to do

      if (d.r === 1) {
        // auth reply
        if (d.b?.s !== "ok") finish(reject, new Error(`rtdb auth: ${d.b?.s ?? "no reply"}${d.b?.d ? ` (${d.b.d})` : ""}`));
        else {
          authenticated = true;
          // Only ask once auth has landed, the order the SDK's queue flush produces.
          ws.send(
            JSON.stringify({
              t: "d",
              d: { r: 2, a: "q", b: { p: path, ...(query ? { q: query, t: 2 } : {}), h: "" } },
            }),
          );
        }
        return;
      }
      if (!authenticated) return;
      if (d.r === 2) {
        // query reply: "ok" ends the response; a non-ok status is the whole answer
        if (d.b?.s !== "ok") finish(reject, new Error(`rtdb ${path}: ${d.b?.s ?? "query failed"}${d.b?.d ? ` (${d.b.d})` : ""}`));
        else finish(resolve, got ?? null);
        return;
      }
      // data event: {b: {p: <path>, d: <value>}} — the server sends these before the "ok"
      if (d.b?.p !== undefined && d.b.d !== undefined) got = d.b.d;
    };

    ws.onopen = () => {
      // Wire messages are wrapped as {t:"d", d:{r, a, b}}: r is the request id the reply echoes.
      ws.send(JSON.stringify({ t: "d", d: { r: 1, a: "auth", b: { cred: idToken } } }));
    };
  });
}
