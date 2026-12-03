import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { apiGet, apiPatch, apiPost } from "../lib/api.js";
import { useSession } from "../lib/auth.js";
import {
  AGENTS_API,
  CATEGORIES,
  CATEGORY_LABEL,
  PRIORITIES,
  PRIORITY_LABEL,
  SLOW_POLL_MS,
  STATUSES,
  STATUS_LABEL,
  TICKETS_API,
  buildReplyPayload,
  clock,
  label,
  usePoll,
  useTicketLive,
} from "../lib/tickets.js";
import {
  ErrorNote,
  PadNumber,
  PillSelect,
  PriorityBadge,
  Segmented,
  SourceBadge,
  StatusBadge,
  primaryButton,
} from "../components/ui.jsx";
import Icon from "../components/Icon.jsx";
import { ReplyBox, Thread } from "../components/Conversation.jsx";
import Playbook from "../components/Playbook.jsx";

/*
 * One ticket. This is where the executive takes over from the help assistant: the AI summary and the chat the
 * customer already had with it are shown above the live conversation, so the customer never repeats themselves.
 * Refreshes every 5 seconds while the tab is visible.
 */
export default function Ticket() {
  const { ticketId } = useParams();
  return <TicketView key={ticketId} ticketId={ticketId} />;
}

function TicketView({ ticketId }) {
  const me = useSession()?.user?.id;
  const [ticket, setTicket] = useState(null);
  const [agents, setAgents] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState("reply");
  const [after, setAfter] = useState("waiting_on_customer");
  const [insert, setInsert] = useState(null);
  const alive = useRef(true);
  const loaded = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const base = `${TICKETS_API}${ticketId}/`;
  const load = useCallback(async () => {
    const res = await apiGet(base);
    if (!alive.current) return;
    if (res.ok) {
      loaded.current = true;
      setTicket(res.data);
      setError("");
    } else if (!loaded.current) setError(res.error);
  }, [base]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    apiGet(AGENTS_API).then((res) => alive.current && res.ok && setAgents(res.data));
  }, [load]);
  useTicketLive(`${base}events/`, load);
  usePoll(load, SLOW_POLL_MS); // safety net; the live stream above does the real work

  const change = async (patch) => {
    setBusy(true);
    setError("");
    const res = await apiPatch(base, patch);
    if (!alive.current) return;
    setBusy(false);
    if (res.ok) setTicket(res.data);
    else setError(res.error);
  };

  const send = async ({ message, attachments }) => {
    const res = await apiPost(
      `${base}messages/`,
      buildReplyPayload({ message, attachments, status: after, internal: mode === "note" })
    );
    if (!res.ok) return { ok: false, error: res.error };
    if (alive.current) setTicket(res.data);
    return { ok: true };
  };

  if (error && !ticket) return <ErrorNote>{error}</ErrorNote>;
  if (!ticket)
    return (
      <div aria-label="Loading ticket" className="max-w-3xl animate-pulse space-y-3">
        <span className="block h-4 w-24 rounded-sm bg-ink/[0.07]" />
        <span className="block h-7 w-2/3 rounded-sm bg-ink/[0.08]" />
        <span className="block h-28 rounded-[6px] bg-ink/[0.05]" />
      </div>
    );

  const joined = Boolean(ticket.assignedTo);
  const customerName = ticket.user?.name || ticket.user?.email || "Merchant";
  const details = [
    ["Store", ticket.store?.name],
    ["Store ID", ticket.store?.id],
    ...(ticket.user
      ? [...(ticket.user.name ? [["Name", ticket.user.name]] : []), ["Email", ticket.user.email]]
      : [["Requester", "Former user"]]),
    ["Created", clock(ticket.createdAt)],
    ...(ticket.resolvedAt ? [["Resolved", clock(ticket.resolvedAt)]] : []),
  ];

  const useReply = (text) => {
    setMode("reply");
    setInsert({ id: Date.now(), text });
  };

  const clearInsert = (id) => setInsert((cur) => (cur?.id === id ? null : cur));

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:gap-8">
      <div className="min-w-0 space-y-4">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 rounded-[5px] text-sm font-semibold text-muted transition-colors hover:text-ink"
        >
          <Icon name="arrowLeft" className="h-4 w-4" />
          Queue
        </Link>

        <section className="rounded-[6px] border border-line-strong bg-sheet shadow-[var(--shadow-sheet)]">
          <div className="px-5 pb-4 pt-5 sm:px-6">
            <PadNumber value={ticket.ticketNumber} className="text-sm" />
            <h1 className="mt-1 break-words text-[24px] font-extrabold leading-tight tracking-[-0.02em] text-carbon">
              {ticket.subject}
            </h1>
            <p className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1.5">
              <StatusBadge status={ticket.status} />
              <PriorityBadge priority={ticket.priority} />
              <SourceBadge source={ticket.source} />
              <span className="tnum inline-flex items-center gap-1.5 text-[13px] text-muted">
                <Icon name="clock" className="h-4 w-4" />
                Opened {clock(ticket.createdAt)}
              </span>
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {joined && (
                <PillSelect
                  label="Assigned to"
                  aria-label="Assigned to"
                  disabled={busy}
                  value={ticket.assignedTo?.id || ""}
                  onChange={(e) => change({ assignedTo: e.target.value || null })}
                >
                  <option value="">Unassigned</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.id === me ? `${a.name} (me)` : a.name}
                    </option>
                  ))}
                </PillSelect>
              )}
              <PillSelect
                label="Status"
                aria-label="Status"
                disabled={busy}
                value={ticket.status}
                onChange={(e) => change({ status: e.target.value })}
              >
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {label(STATUS_LABEL, s)}
                  </option>
                ))}
              </PillSelect>
              <PillSelect
                label="Priority"
                aria-label="Priority"
                disabled={busy}
                value={ticket.priority}
                onChange={(e) => change({ priority: e.target.value })}
              >
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {label(PRIORITY_LABEL, p)}
                  </option>
                ))}
              </PillSelect>
              <PillSelect
                label="Category"
                aria-label="Category"
                disabled={busy}
                value={ticket.category}
                onChange={(e) => change({ category: e.target.value })}
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {label(CATEGORY_LABEL, c)}
                  </option>
                ))}
              </PillSelect>
            </div>
          </div>
          {error && (
            <div className="border-t border-line px-5 py-3 sm:px-6">
              <ErrorNote>{error}</ErrorNote>
            </div>
          )}
        </section>

        {ticket.summary && (
          <section
            aria-label="What the assistant gathered"
            className="rounded-[6px] border border-assistant-edge bg-assistant px-5 py-4 sm:px-6"
          >
            <h2 className="flex items-center gap-2 text-[13px] font-bold text-ink">
              <Icon name="sparkles" className="h-4 w-4" />
              Assistant's copy: what it gathered
            </h2>
            <p className="mt-1.5 max-w-[72ch] whitespace-pre-wrap break-words text-[15px] leading-[1.6] text-ink">
              {ticket.summary}
            </p>
          </section>
        )}

        <section
          aria-label="Conversation"
          className="rounded-[6px] border border-line-strong bg-sheet shadow-[var(--shadow-sheet)]"
        >
          <h2 className="flex items-center gap-2 border-b border-line px-5 py-3 text-[13px] font-bold sm:px-6">
            <Icon name="headset" className="h-4 w-4 text-muted" />
            Conversation with {customerName}
          </h2>
          <div className="px-5 py-5 sm:px-6">
            {ticket.transcript?.length > 0 && (
              <>
                <ol aria-label="Chat with the assistant" className="space-y-3">
                  {ticket.transcript.map((turn, i) => {
                    const isCustomer = turn.role === "user";
                    return (
                      <li
                        key={i}
                        className={`flex flex-col ${isCustomer ? "items-start" : "items-end"}`}
                      >
                        <span className="mb-1 px-0.5 text-[12px] font-semibold text-muted">
                          {isCustomer ? customerName : "Assistant"}
                        </span>
                        <div
                          className={`max-w-[min(85%,42rem)] whitespace-pre-wrap break-words rounded-[6px] px-4 py-2.5 text-[14px] leading-[1.55] ${
                            isCustomer
                              ? "border border-line bg-wash text-ink"
                              : "border border-assistant-edge bg-assistant text-ink"
                          }`}
                        >
                          {turn.content}
                        </div>
                      </li>
                    );
                  })}
                </ol>
                <div
                  role="separator"
                  className="my-6 flex items-center gap-3 text-[12px] font-bold text-carbon"
                >
                  <span className="perf h-px flex-1" />
                  <span className="inline-flex items-center gap-1.5">
                    <Icon name="userCheck" className="h-3.5 w-3.5" />
                    Handed to the team
                  </span>
                  <span className="perf h-px flex-1" />
                </div>
              </>
            )}
            {ticket.messages.length === 0 ? (
              !ticket.transcript?.length && <p className="text-sm text-muted">No messages yet.</p>
            ) : (
              <Thread messages={ticket.messages} />
            )}
          </div>

          {!joined ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-wash px-5 py-4 sm:px-6">
              <p className="flex items-center gap-2 text-sm text-muted">
                <Icon name="info" className="h-4 w-4 shrink-0" />
                Take this ticket to reply to the merchant.
              </p>
              <button
                type="button"
                disabled={busy || !me}
                onClick={() =>
                  change({
                    assignedTo: me,
                    status: ticket.status === "open" ? "in_progress" : undefined,
                  })
                }
                className={primaryButton}
              >
                <Icon name="userCheck" className="h-4 w-4" />
                Join chat
              </button>
            </div>
          ) : (
            <div className="border-t border-line px-5 pb-5 pt-4 sm:px-6">
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <Segmented
                  aria-label="What you are writing"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { id: "reply", text: "Reply to merchant", icon: "send", tone: "text-carbon" },
                    { id: "note", text: "Office note", icon: "lock", tone: "text-ink" },
                  ]}
                />
                <span className="hidden text-[12px] text-muted sm:block">
                  {mode === "note"
                    ? "Only support staff see office notes. The merchant is not notified."
                    : "The merchant sees this on their support page and by email."}
                </span>
              </div>
              <ReplyBox
                key={mode}
                onSend={send}
                uploadUrl={`${base}attachments/`}
                allowImages={mode === "reply"}
                note={mode === "note"}
                insert={insert}
                onInserted={clearInsert}
              >
                {mode === "reply" && (
                  <PillSelect
                    label="Then mark as"
                    value={after}
                    onChange={(e) => setAfter(e.target.value)}
                  >
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {label(STATUS_LABEL, s)}
                      </option>
                    ))}
                  </PillSelect>
                )}
              </ReplyBox>
            </div>
          )}
        </section>
      </div>

      <aside className="space-y-5 xl:sticky xl:top-20">
        <section
          aria-label="Store and requester"
          className="rounded-[6px] border border-line-strong bg-sheet shadow-[var(--shadow-sheet)]"
        >
          <h2 className="flex items-center gap-2 border-b border-line px-4 py-3 text-[13px] font-bold">
            <Icon name="store" className="h-4 w-4 text-muted" />
            Store and requester
          </h2>
          <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 text-[13px]">
            {details.map(([k, v]) => (
              <Fragment key={k}>
                <dt className="text-muted">{k}</dt>
                <dd className="tnum break-words font-medium">{v}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
        <Playbook
          key={ticket.category}
          category={ticket.category === "other" ? "all" : ticket.category}
          onInsert={joined ? useReply : undefined}
        />
      </aside>
    </div>
  );
}
