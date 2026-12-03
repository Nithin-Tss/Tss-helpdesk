import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two tabs of the same browser: separate copies of api.js (each with its own in-tab state),
// sharing one localStorage and one Web Locks manager, like real tabs.
const KEY = "helpdesk_session";

function browser() {
  const store = new Map();
  const window = new EventTarget();
  window.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  let tail = Promise.resolve();
  const locks = {
    request: (_name, task) => {
      const run = tail.then(() => task());
      tail = run.catch(() => {});
      return run;
    },
  };
  return { window, locks };
}

// Backend stand-in that rotates the refresh token like apps/core/tokens.py: a used refresh token
// coming back ends the whole sign-in. The refresh token itself never comes from the client (it's
// an HttpOnly cookie the browser would attach by itself) -- `cookie` below stands in for that
// shared, browser-held cookie jar, updated only once a refresh response actually lands.
function backend() {
  let n = 1;
  let live = true;
  let cookie = "refresh-1";
  const access = () => `access-${n}`;
  const fetch = vi.fn(async (url, init) => {
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith("/api/v1/auth/refresh/")) {
      await new Promise((r) => setTimeout(r, 5)); // a real round trip, so the tabs overlap
      if (!live || cookie !== `refresh-${n}`) {
        live = false;
        return reply({ detail: "Session expired." }, 401);
      }
      n += 1;
      cookie = `refresh-${n}`;
      return reply({ access: access() });
    }
    const ok = live && init.headers.Authorization === `Bearer ${access()}`;
    return ok ? reply({ ok: true }) : reply({ detail: "expired" }, 401);
  });
  return { fetch };
}

async function openTab() {
  vi.resetModules();
  return import("./api.js");
}

const refreshCalls = (fetch) =>
  fetch.mock.calls.filter(([url]) => url.endsWith("/api/v1/auth/refresh/")).length;

describe("two admin tabs in the same browser", () => {
  let server;
  beforeEach(() => {
    const { window, locks } = browser();
    vi.stubGlobal("window", window);
    vi.stubGlobal("navigator", { locks });
    server = backend();
    vi.stubGlobal("fetch", server.fetch);
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "access-1", user: { email: "a@b.c" } })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("both tabs hit an expired token together: one refresh, both stay signed in", async () => {
    const tab1 = await openTab();
    const tab2 = await openTab();
    // Make access-1 stale for the server without moving the live refresh token
    server.fetch.mockImplementationOnce(async () => new Response("{}", { status: 401 }));
    server.fetch.mockImplementationOnce(async () => new Response("{}", { status: 401 }));

    const [a, b] = await Promise.all([tab1.apiGet("/api/v1/x/"), tab2.apiGet("/api/v1/y/")]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(refreshCalls(server.fetch)).toBe(1);
    expect(JSON.parse(window.localStorage.getItem(KEY))).toMatchObject({
      token: "access-2",
    });
  });

  it("tab 1 refreshes, then tab 2 navigates: tab 2 uses the new tokens without refreshing", async () => {
    const tab1 = await openTab();
    const tab2 = await openTab();
    server.fetch.mockImplementationOnce(async () => new Response("{}", { status: 401 }));

    expect((await tab1.apiGet("/api/v1/x/")).ok).toBe(true);
    expect((await tab2.apiGet("/api/v1/y/")).ok).toBe(true);
    expect(refreshCalls(server.fetch)).toBe(1);
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
  });

  it("tab 2's request was already in flight with the old token when tab 1 refreshed", async () => {
    const tab1 = await openTab();
    const tab2 = await openTab();
    let releaseTab2;
    // Tab 2's request leaves with access-1 and its 401 comes back only after tab 1 refreshed
    server.fetch.mockImplementationOnce(
      () => new Promise((r) => (releaseTab2 = () => r(new Response("{}", { status: 401 }))))
    );
    server.fetch.mockImplementationOnce(async () => new Response("{}", { status: 401 }));

    const pending = tab2.apiGet("/api/v1/y/");
    expect((await tab1.apiGet("/api/v1/x/")).ok).toBe(true);
    releaseTab2();

    expect((await pending).ok).toBe(true);
    expect(refreshCalls(server.fetch)).toBe(1);
  });
});

describe("helpdesk authentication, session state, and ticket API helpers", () => {
  let browserEnv;

  beforeEach(() => {
    browserEnv = browser();
    vi.stubGlobal("window", browserEnv.window);
    vi.stubGlobal("navigator", { locks: browserEnv.locks });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects non-agent 403 login and stores no session", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: "Support agent access required." }), { status: 403 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const res = await api.signIn({ email: "merchant@example.com", password: "secret" });

    expect(res).toEqual({ ok: false, error: "Support agent access required." });
    expect(browserEnv.window.localStorage.getItem(KEY)).toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/api\/v1\/auth\/login\/$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      email: "merchant@example.com",
      password: "secret",
      rememberMe: false,
      audience: "helpdesk",
    });
  });

  it("rejects 200 login responses when isSupportAgent is false or missing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access: "a-1",
            refresh: "r-1",
            user: { id: "u1", email: "user@example.com", isSupportAgent: false },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access: "a-2",
            refresh: "r-2",
            user: { id: "u2", email: "user2@example.com" },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const resFalse = await api.signIn({ email: "user@example.com", password: "pw" });
    const resMissing = await api.signIn({ email: "user2@example.com", password: "pw" });

    expect(resFalse.ok).toBe(false);
    expect(resFalse.error).toBe("This account is not a support agent.");
    expect(resMissing.ok).toBe(false);
    expect(resMissing.error).toBe("This account is not a support agent.");
    expect(browserEnv.window.localStorage.getItem(KEY)).toBeNull();
  });

  it("saves the session on valid support-agent login and notifies session listeners", async () => {
    const agent = { id: "agent-1", email: "agent@example.com", isSupportAgent: true };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access: "acc-1", refresh: "ref-1", user: agent }), {
          status: 200,
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const events = [];
    browserEnv.window.addEventListener("helpdesk-session-change", () => events.push("changed"));

    const api = await openTab();
    const auth = await import("./auth.js");
    const res = await api.signIn({ email: "agent@example.com", password: "correct" });

    expect(res).toEqual({ ok: true });
    expect(auth.getSession()).toEqual({ token: "acc-1", refresh: "ref-1", user: agent });
    expect(events).toEqual(["changed"]);
  });

  it("handles MFA challenge responses and retries with mfaCode", async () => {
    const agent = { id: "agent-1", email: "agent@example.com", isSupportAgent: true };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ mfaRequired: true, detail: "Enter your 6-digit authenticator code." }),
          { status: 400 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access: "acc-mfa", refresh: "ref-mfa", user: agent }), {
          status: 200,
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const challenge = await api.signIn({ email: "agent@example.com", password: "pw" });
    expect(challenge).toEqual({
      ok: false,
      mfaRequired: true,
      error: "Enter your 6-digit authenticator code.",
    });
    expect(browserEnv.window.localStorage.getItem(KEY)).toBeNull();

    const completed = await api.signIn({
      email: "agent@example.com",
      password: "pw",
      mfaCode: "123456",
    });
    expect(completed).toEqual({ ok: true });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).mfaCode).toBe("123456");
    expect(JSON.parse(browserEnv.window.localStorage.getItem(KEY)).token).toBe("acc-mfa");
  });

  it("handles validation errors, errorMessage formats, and network errors without saving a session", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ email: ["Enter a valid email address."] }), { status: 400 })
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    expect(api.errorMessage({ non_field_errors: "Bad input" }, "Fallback")).toBe("Bad input");
    expect(api.errorMessage({}, "Fallback")).toBe("Fallback");
    expect(api.errorMessage(null, "Fallback")).toBe("Fallback");

    const validationRes = await api.signIn({ email: "bad", password: "pw" });
    expect(validationRes).toEqual({ ok: false, error: "Enter a valid email address." });

    const networkRes = await api.signIn({ email: "agent@example.com", password: "pw" });
    expect(networkRes).toEqual({ ok: false, error: api.NETWORK_ERROR });
    expect(browserEnv.window.localStorage.getItem(KEY)).toBeNull();
  });

  it("signOut clears the local session and posts refresh revocation even if network fails", async () => {
    browserEnv.window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "acc-1", refresh: "ref-1", user: { id: "a1", isSupportAgent: true } })
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const auth = await import("./auth.js");

    await api.signOut();
    expect(auth.getSession()).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/v1\/auth\/logout\/$/);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ refresh: "ref-1" });

    browserEnv.window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "acc-2", refresh: "ref-2", user: { id: "a1", isSupportAgent: true } })
    );
    await api.signOut();
    expect(auth.getSession()).toBeNull();
  });

  it("recovers from corrupted session JSON and supports PATCH/POST/upload ticket calls", async () => {
    browserEnv.window.localStorage.setItem(KEY, "{corrupt-json");
    const api = await openTab();
    const auth = await import("./auth.js");
    expect(auth.getSession()).toBeNull();

    browserEnv.window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "acc-live", refresh: "ref-live", user: { id: "a1" } })
    );
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "att-1" }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.apiPatch("/api/v1/platform/support/tickets/t1/", {
      assignedTo: "a1",
      status: "in_progress",
    });
    await api.apiPost("/api/v1/platform/support/tickets/t1/messages/", {
      message: "Internal check",
      internal: true,
    });
    const file = new File(["img"], "shot.png", { type: "image/png" });
    await api.apiUpload("/api/v1/platform/support/tickets/t1/attachments/", "image", file);

    expect(fetchMock.mock.calls[0][1].method).toBe("PATCH");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      assignedTo: "a1",
      status: "in_progress",
    });
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      message: "Internal check",
      internal: true,
    });
    expect(fetchMock.mock.calls[2][1].body).toBeInstanceOf(FormData);
    expect(fetchMock.mock.calls[2][1].body.get("image").name).toBe("shot.png");
  });

  it("apiGet, apiPost, apiPatch, and apiUpload handle auth headers, error fallbacks, and network failures", async () => {
    browserEnv.window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "acc-live", refresh: "ref-live", user: { id: "a1" } })
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("not-json", { status: 500 }))
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(new Response("not-json", { status: 502 }))
      .mockResolvedValueOnce(new Response("not-json", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Image too large." }), { status: 400 })
      );
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();

    const getErr = await api.apiGet("/api/v1/platform/support/tickets/?status=active");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer acc-live");
    expect(getErr).toEqual({
      ok: false,
      status: 500,
      data: null,
      error: "Could not load this. Please try again.",
    });

    const netErr = await api.apiGet("/api/v1/platform/support/tickets/");
    expect(netErr).toEqual({ ok: false, status: 0, error: api.NETWORK_ERROR });

    const postErr = await api.apiPost("/api/v1/platform/support/tickets/t1/messages/", {
      message: "Hello",
    });
    expect(postErr).toEqual({
      ok: false,
      status: 502,
      data: null,
      error: "Could not send. Please try again.",
    });

    const patchErr = await api.apiPatch("/api/v1/platform/support/tickets/t1/", { status: "open" });
    expect(patchErr).toEqual({
      ok: false,
      status: 500,
      data: null,
      error: "Could not save. Please try again.",
    });

    const uploadErr = await api.apiUpload(
      "/api/v1/platform/support/tickets/t1/attachments/",
      "image",
      new File(["x"], "big.png", { type: "image/png" })
    );
    expect(uploadErr).toEqual({
      ok: false,
      status: 400,
      data: { detail: "Image too large." },
      error: "Image too large.",
    });
  });

  it("signIn uses fallback error on non-JSON 500 and signOut skips fetch when already signed out", async () => {
    const fetchMock = vi.fn(async () => new Response("server error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const res = await api.signIn({ email: "agent@example.com", password: "pw" });
    expect(res).toEqual({ ok: false, error: "Could not sign in." });
    expect(browserEnv.window.localStorage.getItem(KEY)).toBeNull();

    fetchMock.mockClear();
    await api.signOut();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("clears session when refresh returns 401 and keeps session when refresh hits rate limit", async () => {
    browserEnv.window.localStorage.setItem(
      KEY,
      JSON.stringify({ token: "acc-1", refresh: "ref-1", user: { id: "a1" } })
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "expired" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "slow down" }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "expired" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "invalid" }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const api = await openTab();
    const auth = await import("./auth.js");

    const rateLimited = await api.apiGet("/api/v1/platform/support/tickets/");
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.status).toBe(401);
    expect(auth.getSession()?.refresh).toBe("ref-1");

    const revoked = await api.apiGet("/api/v1/platform/support/tickets/");
    expect(revoked.ok).toBe(false);
    expect(revoked.status).toBe(401);
    expect(auth.getSession()).toBeNull();
  });
});
