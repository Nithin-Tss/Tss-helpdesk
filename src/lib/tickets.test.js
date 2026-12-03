import { describe, expect, it } from "vitest";
import { PLAYBOOK } from "./playbook.js";
import {
  CATEGORIES,
  CATEGORY_LABEL,
  MAX_ATTACHMENTS,
  MAX_REPLY,
  PAGE_SIZE,
  PRIORITIES,
  PRIORITY_LABEL,
  STATUSES,
  STATUS_LABEL,
  buildQuery,
  buildReplyPayload,
  clock,
  label,
  validateReply,
} from "./tickets.js";

describe("buildQuery", () => {
  it("keeps only filled filters and trims the search", () => {
    expect(
      buildQuery({ status: "active", priority: "", q: "  TSS-1 " }, { limit: 25, offset: 0 })
    ).toBe("status=active&q=TSS-1&limit=25&offset=0");
  });

  it("encodes search terms and all filter parameters", () => {
    const query = buildQuery(
      {
        status: "all",
        priority: "urgent",
        category: "payments",
        assigned: "me",
        q: "refund #42 & tax",
      },
      { limit: PAGE_SIZE, offset: PAGE_SIZE }
    );
    const params = new URLSearchParams(query);
    expect(params.get("status")).toBe("all");
    expect(params.get("priority")).toBe("urgent");
    expect(params.get("category")).toBe("payments");
    expect(params.get("assigned")).toBe("me");
    expect(params.get("q")).toBe("refund #42 & tax");
    expect(params.get("limit")).toBe("25");
    expect(params.get("offset")).toBe("25");
  });

  it("drops empty filters, whitespace-only search, and handles saved-view / missing pagination", () => {
    expect(
      buildQuery({ status: "", priority: null, category: undefined, assigned: "", q: "   " })
    ).toBe("");
    expect(buildQuery({ status: "open", assigned: "unassigned" }, { limit: 1 })).toBe(
      "status=open&assigned=unassigned&limit=1"
    );
    expect(buildQuery({ status: "waiting_on_customer" }, { limit: 25, offset: 0 })).toBe(
      "status=waiting_on_customer&limit=25&offset=0"
    );
  });
});

describe("validateReply", () => {
  it("rejects empty and over-long text", () => {
    expect(validateReply("   ")).not.toBe("");
    expect(validateReply("x".repeat(MAX_REPLY + 1))).not.toBe("");
    expect(validateReply("hello")).toBe("");
  });

  it("handles null, undefined, and trimmed max length", () => {
    expect(validateReply("")).not.toBe("");
    expect(validateReply(null)).not.toBe("");
    expect(validateReply(undefined)).not.toBe("");
    expect(validateReply(`  ${"x".repeat(MAX_REPLY)}  `)).toBe("");
  });
});

describe("buildReplyPayload", () => {
  it("sends a notes as internal with no status or pictures", () => {
    expect(
      buildReplyPayload({ message: " hi ", internal: true, status: "open", attachments: ["a"] })
    ).toEqual({
      message: "hi",
      internal: true,
    });
  });

  it("sends status and attachments for a reply", () => {
    expect(buildReplyPayload({ message: "hi", status: "resolved", attachments: ["a"] })).toEqual({
      message: "hi",
      status: "resolved",
      attachments: ["a"],
    });
  });

  it("omits empty status and empty attachments on public replies", () => {
    expect(
      buildReplyPayload({
        message: "  trimmed reply  ",
        internal: false,
        status: "",
        attachments: [],
      })
    ).toEqual({
      message: "trimmed reply",
    });
  });
});

describe("PLAYBOOK entries and ticket helpers", () => {
  it("has unique non-empty IDs and valid categories across all playbook entries", () => {
    expect(PLAYBOOK.length).toBeGreaterThan(0);
    const ids = PLAYBOOK.map((entry) => entry.id);
    expect(ids.every((id) => typeof id === "string" && id.trim().length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(PLAYBOOK.length);
    for (const entry of PLAYBOOK) {
      expect(CATEGORIES).toContain(entry.category);
    }
  });

  it("has non-empty problems, checks, and replies passing validateReply", () => {
    for (const entry of PLAYBOOK) {
      expect(typeof entry.problem).toBe("string");
      expect(entry.problem.trim().length).toBeGreaterThan(0);
      expect(Array.isArray(entry.checks)).toBe(true);
      expect(entry.checks.length).toBeGreaterThan(0);
      expect(entry.checks.every((c) => typeof c === "string" && c.trim().length > 0)).toBe(true);
      expect(typeof entry.reply).toBe("string");
      expect(entry.reply.trim().length).toBeGreaterThan(0);
      expect(validateReply(entry.reply)).toBe("");
    }
  });

  it("exposes expected ticket constants, label lookup, and safe clock formatting", () => {
    expect(STATUSES).toEqual(["open", "in_progress", "waiting_on_customer", "resolved", "closed"]);
    expect(PRIORITIES).toEqual(["low", "normal", "high", "urgent"]);
    expect(CATEGORIES).toEqual(["payments", "shipping", "domains", "themes", "account", "other"]);
    expect(MAX_ATTACHMENTS).toBe(3);
    expect(PAGE_SIZE).toBe(25);
    expect(label({ open: "Open" }, "open")).toBe("Open");
    expect(label({ open: "Open" }, "custom")).toBe("custom");
    expect(clock("")).toBe("");
    expect(clock("not-a-date")).toBe("");
  });

  it("ignores unknown buildQuery keys and provides complete labels and valid clock formatting", () => {
    expect(buildQuery({ status: "active", unknown: "ignored" }, { limit: 0, offset: 0 })).toBe(
      "status=active&limit=0&offset=0"
    );
    expect(validateReply("x".repeat(MAX_REPLY + 1))).toContain(String(MAX_REPLY + 1));

    for (const s of STATUSES) expect(STATUS_LABEL[s]).toBeTruthy();
    for (const p of PRIORITIES) expect(PRIORITY_LABEL[p]).toBeTruthy();
    for (const c of CATEGORIES) expect(CATEGORY_LABEL[c]).toBeTruthy();

    expect(clock(new Date().toISOString())).toMatch(/\d{1,2}:\d{2}/);
    expect(clock("2020-05-10T10:30:00Z")).toContain("2020");
  });
});
