import { getSession, setSession } from "./auth.js";

export const API_URL =
  import.meta.env.VITE_API_URL || (import.meta.env.DEV ? "http://localhost:8000" : "");

export const NETWORK_ERROR = "Unable to reach the server. Please try again.";

// Turns a DRF error body into one readable sentence
export function errorMessage(data, fallback) {
  if (!data || typeof data !== "object") return fallback;
  if (typeof data.detail === "string") return data.detail;
  for (const value of Object.values(data)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") return first;
  }
  return fallback;
}

// The refresh token lives only in an HttpOnly cookie the browser sends by itself, and works once:
// the server ends the whole sign-in if an already-used one comes back. All tabs share that cookie,
// so only one refresh may run at a time across every tab: a lock shared by all tabs of this site,
// plus one shared attempt per tab for concurrent 401s.
const REFRESH_LOCK = "helpdesk-auth-refresh";

function withTabLock(task) {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(REFRESH_LOCK, task);
  }
  return task(); // no Web Locks (very old browser or non-secure origin): this tab only
}

let refreshing = null;
// `expiredToken` is the access token the server rejected.
function refreshSession(expiredToken) {
  refreshing ??= withTabLock(async () => {
    const session = getSession();
    if (!session?.token) return false;
    // Another tab refreshed while this one waited (or before its request came back): use its token.
    if (session.token !== expiredToken) return true;
    try {
      const res = await fetch(`${API_URL}/api/v1/auth/refresh/`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
      });
      if (res.status === 401) {
        setSession(null);
        return false;
      }
      if (!res.ok) return false; // rate limit / server error: keep the session, fail this request only
      const tokens = await res.json();
      setSession({ ...session, token: tokens.access });
      return true;
    } catch {
      return false;
    }
  })
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function send(path, { method = "GET", body, form } = {}) {
  let usedToken;
  const run = () => {
    const headers = {};
    usedToken = getSession()?.token;
    if (usedToken) headers.Authorization = `Bearer ${usedToken}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    // credentials: "include" so the browser attaches/accepts the refresh-token cookie on sign-in
    // and sign-out (its Path scopes it to /api/v1/auth/, so other calls just ignore it)
    return fetch(`${API_URL}${path}`, {
      method,
      headers,
      credentials: "include",
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
  };
  let res = await run();
  if (res.status === 401 && getSession()?.token && (await refreshSession(usedToken)))
    res = await run();
  return res;
}

async function call(path, options, fallback) {
  let res;
  try {
    res = await send(path, options);
  } catch {
    return { ok: false, status: 0, error: NETWORK_ERROR };
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.ok) return { ok: true, status: res.status, data };
  return { ok: false, status: res.status, data, error: errorMessage(data, fallback) };
}

export const apiGet = (path) => call(path, {}, "Could not load this. Please try again.");
export const apiPost = (path, body) =>
  call(path, { method: "POST", body }, "Could not send. Please try again.");
export const apiPatch = (path, body) =>
  call(path, { method: "PATCH", body }, "Could not save. Please try again.");
export function apiUpload(path, field, file) {
  const form = new FormData();
  form.append(field, file);
  return call(path, { method: "POST", form }, "Upload failed. Please try again.");
}

// Sign in. Resolves { ok: true } | { ok: false, error, mfaRequired? }. Non-staff accounts are refused and not kept.
export async function signIn({ email, password, mfaCode }) {
  let res;
  try {
    res = await fetch(`${API_URL}/api/v1/auth/login/`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        rememberMe: false,
        audience: "helpdesk",
        ...(mfaCode ? { mfaCode } : {}),
      }),
    });
  } catch {
    return { ok: false, error: NETWORK_ERROR };
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (data?.mfaRequired) return { ok: false, mfaRequired: true, error: data.detail };
    return { ok: false, error: errorMessage(data, "Could not sign in.") };
  }
  if (!data.user?.isSupportAgent) {
    return { ok: false, error: "This account is not a support agent." };
  }
  setSession({ token: data.access, refresh: data.refresh, user: data.user });
  return { ok: true };
}

export async function signOut() {
  const session = getSession();
  setSession(null);
  if (!session?.token) return;
  try {
    await fetch(`${API_URL}/api/v1/auth/logout/`, {
      method: "POST",
      credentials: "include", // the refresh-token cookie, not just the body, tells the server which sign-in
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh: session.refresh }),
    });
  } catch {
    /* already signed out locally */
  }
}
