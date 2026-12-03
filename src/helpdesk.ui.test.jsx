import { MemoryRouter, Route, Routes } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";
import { ReplyBox } from "./components/Conversation.jsx";
import Playbook from "./components/Playbook.jsx";
import { NETWORK_ERROR } from "./lib/api.js";
import { getSession, setSession } from "./lib/auth.js";
import { PLAYBOOK } from "./lib/playbook.js";
import Inbox from "./pages/Inbox.jsx";
import Login from "./pages/Login.jsx";
import Ticket from "./pages/Ticket.jsx";

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return Promise.resolve({
    ok,
    status,
    json: async () => body,
  });
}

function makeAgent(overrides = {}) {
  return {
    id: "agent-1",
    name: "Alex Agent",
    email: "agent@example.com",
    isSupportAgent: true,
    ...overrides,
  };
}

function setAgentSession(agent = makeAgent()) {
  setSession({
    token: "agent-token",
    refresh: "agent-refresh",
    user: agent,
  });
}

function makeTicket(overrides = {}) {
  return {
    id: "ticket-1",
    ticketNumber: "TSS-101",
    subject: "Checkout failing with webhook error",
    status: "open",
    priority: "normal",
    category: "payments",
    source: "ai_escalation",
    assignedTo: null,
    lastSender: "owner",
    summary: "Merchant tested keys this morning.",
    transcript: [],
    messages: [],
    createdAt: "2026-12-03T08:00:00Z",
    updatedAt: "2026-12-03T09:00:00Z",
    store: { id: "store-1", name: "Acme Store" },
    user: { id: "cust-1", name: "Sam Owner", email: "merchant@acme.test" },
    ...overrides,
  };
}

describe("Login UI", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("displays errors for non-agent 403, missing agent flag, and network failure without saving a session", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() =>
        jsonResponse({ detail: "Support agent access required." }, { ok: false, status: 403 })
      )
      .mockImplementationOnce(() =>
        jsonResponse({
          access: "tok-1",
          refresh: "ref-1",
          user: { id: "u1", email: "user@example.com", isSupportAgent: false },
        })
      )
      .mockImplementationOnce(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", fetchMock);

    render(<Login />);
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "merchant@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Support agent access required."
    );
    expect(getSession()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This account is not a support agent."
    );
    expect(getSession()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(NETWORK_ERROR);
    expect(getSession()).toBeNull();
  });

  it("reveals the Authenticator code input after an MFA challenge and completes login", async () => {
    const agent = makeAgent();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() =>
        jsonResponse(
          { mfaRequired: true, detail: "Enter the 6-digit code from your authenticator app." },
          { ok: false, status: 400 }
        )
      )
      .mockImplementationOnce(() =>
        jsonResponse({ access: "acc-mfa", refresh: "ref-mfa", user: agent })
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<Login />);
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: agent.email } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const mfaInput = await screen.findByLabelText("Authenticator code");
    expect(screen.getByRole("alert").textContent).toContain("6-digit code");
    expect(getSession()).toBeNull();

    fireEvent.change(mfaInput, { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(getSession()).toEqual({ token: "acc-mfa", refresh: "ref-mfa", user: agent });
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).mfaCode).toBe("654321");
  });

  it("blocks unauthenticated users on protected routes, transitions on agent login, and clears session on Sign out", async () => {
    const agent = makeAgent();
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const target = String(url);
        if (target.includes("/auth/login/")) {
          return jsonResponse({ access: "acc-live", refresh: "ref-live", user: agent });
        }
        if (target.includes("/auth/logout/")) {
          return jsonResponse({}, { ok: true, status: 204 });
        }
        if (target.includes("/summary/")) {
          return jsonResponse({ openUnassigned: 0 });
        }
        return jsonResponse({ count: 0, results: [] });
      })
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={["/tickets/ticket-1"]}>
        <App />
      </MemoryRouter>
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Queue" })).toBeNull();
    unmount();

    render(
      <MemoryRouter initialEntries={["/problems"]}>
        <App />
      </MemoryRouter>
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: agent.email } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const signOutBtn = await screen.findByRole("button", { name: /Sign out/i });
    expect(screen.getByRole("group", { name: "Topic" })).toBeTruthy();
    expect(getSession()?.token).toBe("acc-live");

    fireEvent.click(signOutBtn);

    await waitFor(() => {
      expect(getSession()).toBeNull();
      expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    });
  });
});

describe("Inbox UI", () => {
  beforeEach(() => {
    localStorage.clear();
    setAgentSession();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function filterTickets(tickets, params) {
    const status = params.get("status") || "";
    const priority = params.get("priority") || "";
    const category = params.get("category") || "";
    const assigned = params.get("assigned") || "";
    const q = (params.get("q") || "").trim().toLowerCase();

    return tickets.filter((t) => {
      if (status === "active" && ["resolved", "closed"].includes(t.status)) return false;
      if (status && status !== "active" && status !== "all" && t.status !== status) return false;
      if (priority && t.priority !== priority) return false;
      if (category && t.category !== category) return false;
      if (assigned === "me" && t.assignedTo?.id !== "agent-1") return false;
      if (assigned === "unassigned" && t.assignedTo) return false;
      if (q && !`${t.ticketNumber} ${t.subject}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  it("renders default active tickets, updates saved views and dropdowns, filters rendered rows, and resets with Clear", async () => {
    const agent = makeAgent();
    const tickets = [
      makeTicket({
        id: "t-1",
        ticketNumber: "TSS-101",
        subject: "Razorpay webhook missing",
        status: "open",
        priority: "urgent",
        category: "payments",
        assignedTo: null,
      }),
      makeTicket({
        id: "t-2",
        ticketNumber: "TSS-102",
        subject: "Domain SSL pending verification",
        status: "in_progress",
        priority: "normal",
        category: "domains",
        assignedTo: agent,
      }),
      makeTicket({
        id: "t-3",
        ticketNumber: "TSS-103",
        subject: "Awaiting customer address",
        status: "waiting_on_customer",
        priority: "low",
        category: "shipping",
        assignedTo: agent,
      }),
      makeTicket({
        id: "t-4",
        ticketNumber: "TSS-104",
        subject: "Resolved tax rounding issue",
        status: "resolved",
        priority: "normal",
        category: "payments",
        assignedTo: agent,
      }),
    ];
    const listParams = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const params = new URL(String(url), "http://localhost").searchParams;
        const matched = filterTickets(tickets, params);
        if (params.get("limit") === "1") {
          return jsonResponse({ count: matched.length, results: matched.slice(0, 1) });
        }
        listParams.push(params);
        return jsonResponse({ count: matched.length, results: matched });
      })
    );

    render(
      <MemoryRouter initialEntries={["/"]}>
        <Inbox />
      </MemoryRouter>
    );

    expect(await screen.findByText("Razorpay webhook missing")).toBeTruthy();
    expect(screen.getByText("Domain SSL pending verification")).toBeTruthy();
    expect(screen.getByText("Awaiting customer address")).toBeTruthy();
    expect(screen.queryByText("Resolved tax rounding issue")).toBeNull();
    expect(screen.getByLabelText("Status").value).toBe("active");

    const nav = screen.getByRole("navigation", { name: "Saved views" });
    expect(
      within(nav)
        .getByRole("button", { name: /^All active/ })
        .getAttribute("aria-current")
    ).toBe("true");

    fireEvent.click(within(nav).getByRole("button", { name: /^Needs a reply/ }));
    await waitFor(() => {
      expect(screen.getByText("Razorpay webhook missing")).toBeTruthy();
      expect(screen.queryByText("Domain SSL pending verification")).toBeNull();
    });

    fireEvent.click(within(nav).getByRole("button", { name: /^Assigned to me/ }));
    await waitFor(() => {
      expect(screen.getByText("Domain SSL pending verification")).toBeTruthy();
      expect(screen.queryByText("Razorpay webhook missing")).toBeNull();
    });

    fireEvent.click(within(nav).getByRole("button", { name: /^Urgent/ }));
    await waitFor(() => {
      expect(screen.getByText("Razorpay webhook missing")).toBeTruthy();
      expect(screen.queryByText("Domain SSL pending verification")).toBeNull();
    });

    fireEvent.click(within(nav).getByRole("button", { name: /^Waiting on customer/ }));
    await waitFor(() => {
      expect(screen.getByText("Awaiting customer address")).toBeTruthy();
      expect(screen.queryByText("Razorpay webhook missing")).toBeNull();
    });

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
    expect(await screen.findByText("Resolved tax rounding issue")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Category"), { target: { value: "payments" } });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "urgent" } });
    fireEvent.change(screen.getByLabelText("Assigned"), { target: { value: "unassigned" } });

    await waitFor(() => {
      expect(screen.getByText("Razorpay webhook missing")).toBeTruthy();
      expect(screen.queryByText("Resolved tax rounding issue")).toBeNull();
    });

    const searchInput = screen.getByLabelText("Search tickets");
    fireEvent.change(searchInput, { target: { value: "  Razorpay  " } });
    fireEvent.submit(searchInput.closest("form"));
    await waitFor(() => {
      expect(listParams.at(-1).get("q")).toBe("Razorpay");
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Status").value).toBe("active");
      expect(screen.getByLabelText("Priority").value).toBe("");
      expect(screen.getByLabelText("Category").value).toBe("");
      expect(screen.getByLabelText("Assigned").value).toBe("");
      expect(screen.getByText("Domain SSL pending verification")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    });
  });

  it("paginates with Previous and Next, resets page on filter change, and shows accurate empty states", async () => {
    const listRequests = [];
    let emptyMode = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const params = new URL(String(url), "http://localhost").searchParams;
        if (params.get("limit") === "1") {
          return jsonResponse({ count: emptyMode ? 0 : 30, results: [] });
        }
        listRequests.push(params);
        if (emptyMode) {
          return jsonResponse({ count: 0, results: [] });
        }
        const offset = Number(params.get("offset") || 0);
        const ticket = makeTicket({
          id: `p-${offset}`,
          ticketNumber: `TSS-${200 + offset}`,
          subject: offset === 0 ? "Page one ticket" : "Page two ticket",
        });
        return jsonResponse({ count: 30, results: [ticket] });
      })
    );

    render(
      <MemoryRouter initialEntries={["/"]}>
        <Inbox />
      </MemoryRouter>
    );

    await screen.findByText("Page one ticket");
    expect(screen.getByRole("button", { name: "Previous" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Next" }).disabled).toBe(false);
    expect(screen.getByText("Page 1 of 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Page two ticket");
    expect(listRequests.at(-1).get("offset")).toBe("25");
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" }).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await screen.findByText("Page one ticket");
    expect(listRequests.at(-1).get("offset")).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Page two ticket");

    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "high" } });
    await waitFor(() => {
      expect(listRequests.at(-1).get("priority")).toBe("high");
      expect(listRequests.at(-1).get("offset")).toBe("0");
      expect(screen.getByText("Page 1 of 2")).toBeTruthy();
    });

    emptyMode = true;
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "low" } });
    expect(await screen.findByText("No tickets match")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all active tickets" })).toBeTruthy();

    const nav = screen.getByRole("navigation", { name: "Saved views" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Needs a reply/ }));
    expect(await screen.findByText("Nobody is waiting for a reply")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show all active tickets" })).toBeNull();
  });
});

describe("Ticket Reply UI and Playbook UI", () => {
  beforeEach(() => {
    localStorage.clear();
    setAgentSession();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderTicket(ticketId = "ticket-1") {
    return render(
      <MemoryRouter initialEntries={[`/tickets/${ticketId}`]}>
        <Routes>
          <Route path="/tickets/:ticketId" element={<Ticket />} />
        </Routes>
      </MemoryRouter>
    );
  }

  function stubTicketFetch({ initialTicket, onPatch, onMessage, onUpload } = {}) {
    let currentTicket = initialTicket;
    return vi.stubGlobal(
      "fetch",
      vi.fn((url, init = {}) => {
        const target = String(url);
        if (target.includes("/events/")) {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError"))
            );
          });
        }
        if (target.endsWith("/agents/")) {
          return jsonResponse([{ id: "agent-1", name: "Alex Agent" }]);
        }
        if (target.endsWith("/attachments/") && init.method === "POST") {
          return onUpload(init.body);
        }
        if (target.endsWith("/messages/") && init.method === "POST") {
          const body = JSON.parse(init.body);
          const custom = onMessage ? onMessage(body, currentTicket) : null;
          if (custom && !custom.ok) return custom.response;
          currentTicket = {
            ...currentTicket,
            status: body.status || currentTicket.status,
            messages: [
              ...currentTicket.messages,
              {
                id: `msg-${currentTicket.messages.length + 1}`,
                senderType: "staff",
                senderName: "Alex Agent",
                isInternal: Boolean(body.internal),
                body: body.message,
                attachments: (body.attachments || []).map((id) => ({
                  id,
                  url: `https://cdn/${id}.png`,
                  name: id,
                })),
                createdAt: "2026-12-03T10:00:00Z",
              },
            ],
          };
          return jsonResponse(currentTicket);
        }
        if (target.includes("/tickets/ticket-1/") && init.method === "PATCH") {
          const patch = JSON.parse(init.body);
          onPatch?.(patch);
          currentTicket = {
            ...currentTicket,
            ...(patch.status ? { status: patch.status } : {}),
            ...(patch.assignedTo !== undefined
              ? {
                  assignedTo: patch.assignedTo
                    ? { id: patch.assignedTo, name: "Alex Agent" }
                    : null,
                }
              : {}),
          };
          return jsonResponse(currentTicket);
        }
        return jsonResponse(currentTicket);
      })
    );
  }

  it("gates unassigned tickets behind Join chat, hides Playbook Use in reply, and unlocks composer on join", async () => {
    const patches = [];
    stubTicketFetch({
      initialTicket: makeTicket({ assignedTo: null, status: "open" }),
      onPatch: (p) => patches.push(p),
    });

    renderTicket();
    const joinBtn = await screen.findByRole("button", { name: "Join chat" });
    expect(screen.queryByLabelText("Message")).toBeNull();

    const firstPayment = PLAYBOOK.find((p) => p.category === "payments");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(firstPayment.problem) }));
    expect(screen.queryByRole("button", { name: "Use in reply" })).toBeNull();

    fireEvent.click(joinBtn);
    expect(await screen.findByLabelText("Message")).toBeTruthy();
    expect(patches).toEqual([{ assignedTo: "agent-1", status: "in_progress" }]);
    expect(screen.getByRole("button", { name: "Use in reply" })).toBeTruthy();
  });

  it("validates empty replies, preserves draft on failure, clears draft and updates thread on success, and supports Cmd/Ctrl+Enter", async () => {
    const sentPayloads = [];
    let failNext = false;

    stubTicketFetch({
      initialTicket: makeTicket({ assignedTo: makeAgent() }),
      onMessage: (body) => {
        sentPayloads.push(body);
        if (failNext) {
          return {
            ok: false,
            response: jsonResponse({ detail: "Delivery failed." }, { ok: false, status: 500 }),
          };
        }
        return { ok: true };
      },
    });

    renderTicket();
    const textarea = await screen.findByLabelText("Message");

    fireEvent.change(textarea, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Send to merchant" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Write a message.");
    expect(sentPayloads).toHaveLength(0);

    failNext = true;
    fireEvent.change(textarea, { target: { value: "Kept across error" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to merchant" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Delivery failed.");
    expect(textarea.value).toBe("Kept across error");

    failNext = false;
    fireEvent.change(screen.getByLabelText("Then mark as"), { target: { value: "resolved" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to merchant" }));

    const thread = await screen.findByRole("list", { name: "Conversation" });
    await waitFor(() => {
      expect(within(thread).getByText("Kept across error")).toBeTruthy();
    });
    expect(textarea.value).toBe("");
    expect(sentPayloads.at(-1)).toEqual({ message: "Kept across error", status: "resolved" });

    fireEvent.change(textarea, { target: { value: "Sent via Ctrl" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await waitFor(() => {
      expect(sentPayloads.at(-1).message).toBe("Sent via Ctrl");
      expect(textarea.value).toBe("");
    });

    fireEvent.change(textarea, { target: { value: "Sent via Cmd" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(sentPayloads.at(-1).message).toBe("Sent via Cmd");
      expect(textarea.value).toBe("");
    });
  });

  it("supports Office note mode hiding reply-only controls and enforces attachment limit and removal", async () => {
    const sentPayloads = [];
    const uploadedNames = [];
    let attSeq = 0;

    stubTicketFetch({
      initialTicket: makeTicket({ assignedTo: makeAgent() }),
      onMessage: (body) => {
        sentPayloads.push(body);
        return { ok: true };
      },
      onUpload: (formData) => {
        const file = formData.get("image");
        uploadedNames.push(file.name);
        attSeq += 1;
        return jsonResponse({
          id: `att-${attSeq}`,
          url: `https://cdn/att-${attSeq}.png`,
          name: file.name,
        });
      },
    });

    renderTicket();
    const noteTab = await screen.findByRole("tab", { name: "Office note" });
    fireEvent.click(noteTab);

    expect(noteTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByLabelText("Attach images")).toBeNull();
    expect(screen.queryByLabelText("Then mark as")).toBeNull();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Internal note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() => {
      expect(sentPayloads).toEqual([{ message: "Internal note", internal: true }]);
    });

    fireEvent.click(screen.getByRole("tab", { name: "Reply to merchant" }));
    const fileInput = screen.getByLabelText("Attach images");
    const files = ["one.png", "two.png", "three.png", "four.png"].map(
      (name) => new File(["img"], name, { type: "image/png" })
    );
    fireEvent.change(fileInput, { target: { files } });

    await screen.findByAltText("three.png");
    expect(uploadedNames).toEqual(["one.png", "two.png", "three.png"]);
    expect(screen.getByRole("button", { name: "Attach image" }).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Remove two.png" }));
    expect(screen.queryByAltText("two.png")).toBeNull();
    expect(screen.getByRole("button", { name: "Attach image" }).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "With images" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to merchant" }));

    await waitFor(() => {
      expect(sentPayloads.at(-1)).toEqual({
        message: "With images",
        status: "waiting_on_customer",
        attachments: ["att-1", "att-3"],
      });
    });
  });

  it("filters Playbook topics and search, shows empty message, inserts/appends without duplication across tabs, and handles Copy reply", async () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => ++now);
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("Clipboard denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const paymentItems = PLAYBOOK.filter((p) => p.category === "payments");
    const shippingItem = PLAYBOOK.find((p) => p.category === "shipping");

    stubTicketFetch({
      initialTicket: makeTicket({ assignedTo: makeAgent(), category: "payments" }),
    });

    renderTicket();
    await screen.findByLabelText("Message");

    const topicGroup = screen.getByRole("group", { name: "Topic" });
    expect(screen.getByText(paymentItems[0].problem)).toBeTruthy();
    expect(screen.queryByText(shippingItem.problem)).toBeNull();

    fireEvent.click(within(topicGroup).getByRole("button", { name: "Shipping" }));
    expect(screen.getByText(shippingItem.problem)).toBeTruthy();

    const searchInput = screen.getByLabelText("Search common problems");
    fireEvent.change(searchInput, { target: { value: "zzzz-no-match" } });
    expect(screen.getByText("Nothing matches. Try another word.")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(within(topicGroup).getByRole("button", { name: "Payments" }));

    fireEvent.click(screen.getByRole("tab", { name: "Office note" }));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(paymentItems[0].problem) }));

    fireEvent.click(screen.getByRole("button", { name: "Copy reply" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("button", { name: "Copy reply" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy reply" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Use in reply" }));
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "Reply to merchant" }).getAttribute("aria-selected")
      ).toBe("true");
      expect(screen.getByLabelText("Message").value).toBe(paymentItems[0].reply);
    });

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hi there,   " } });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(paymentItems[1].problem) }));
    fireEvent.click(screen.getByRole("button", { name: "Use in reply" }));

    await waitFor(() => {
      expect(screen.getByLabelText("Message").value).toBe(`Hi there,\n\n${paymentItems[1].reply}`);
    });

    fireEvent.click(screen.getByRole("tab", { name: "Office note" }));
    expect(screen.getByLabelText("Message").value).toBe("");
    fireEvent.click(screen.getByRole("tab", { name: "Reply to merchant" }));
    expect(screen.getByLabelText("Message").value).toBe("");
  });

  it("ignores duplicate Playbook insert ids in ReplyBox and hides Use in reply when Playbook has no onInsert", () => {
    const onInserted = vi.fn();
    const insert = { id: 99, text: "Single insert." };

    const { rerender, unmount } = render(
      <ReplyBox onSend={vi.fn()} uploadUrl="/u" insert={insert} onInserted={onInserted} />
    );
    expect(screen.getByLabelText("Message").value).toBe("Single insert.");
    expect(onInserted).toHaveBeenCalledTimes(1);

    rerender(
      <ReplyBox onSend={vi.fn()} uploadUrl="/u" insert={{ ...insert }} onInserted={onInserted} />
    );
    expect(screen.getByLabelText("Message").value).toBe("Single insert.");
    expect(onInserted).toHaveBeenCalledTimes(1);
    unmount();

    render(<Playbook />);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(PLAYBOOK[0].problem) }));
    expect(screen.queryByRole("button", { name: "Use in reply" })).toBeNull();
  });
});
