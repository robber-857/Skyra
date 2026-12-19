import { useState } from "react";
import { Form, useNavigation, useSearchParams } from "react-router";
import { Field } from "./admin-ui";
import type { attendanceBackfillOptions } from "../services/attendance-backfill.server";

export function AttendanceBackfillForm({
  data,
  clientName,
  idempotencyKey,
  editing,
}: {
  data: Awaited<ReturnType<typeof attendanceBackfillOptions>>;
  clientName: string;
  idempotencyKey: string;
  editing?: {
    bookingId: string;
    version: number;
    sessionId: string;
    entitlementId: string;
    reason: string;
  };
}) {
  const [searchParams] = useSearchParams();
  const [date, setDate] = useState(data.date);
  const [sessionId, setSessionId] = useState(
    data.options.find((option) => option.id === editing?.sessionId)?.id ??
      data.options[0]?.id ??
      "",
  );
  const [creditId, setCreditId] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const session = data.options.find((option) => option.id === sessionId);
  // Never preselect a later credit or silently spend a Pass instead of it.
  const hasLaterCredit = session?.passes.some((pass) => pass.laterCreditAt);
  const original =
    editing && session?.id === editing.sessionId ? editing : null;
  const selectedId =
    creditId ??
    original?.entitlementId ??
    (editing || hasLaterCredit ? "" : (session?.passes[0]?.id ?? ""));
  const keepingCredit = original?.entitlementId === selectedId;
  const credit = !keepingCredit
    ? session?.passes.find((pass) => pass.id === selectedId)
    : null;
  const canSubmit = keepingCredit || !!credit;
  const creditDate = (iso: string) =>
    new Intl.DateTimeFormat("en-AU", {
      timeZone: data.timezone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(iso));
  const busy = useNavigation().state !== "idle";
  return (
    <section className="panel" id="attendance-backfill">
      {editing ? (
        <p>
          Choose the correct class and credit for {clientName}. Available
          credits include the one that would be returned. If the change fails,
          the original attendance stays in place.
        </p>
      ) : (
        <>
          <h2>Record past attendance for {clientName}</h2>
          <p>
            Select an ended class and one available credit. Only confirm if the
            client attended.
          </p>
        </>
      )}
      <Form method="get" className="booking-action-form" preventScrollReset>
        {[...searchParams]
          .filter(([name]) => name !== "attendanceDate")
          .map(([name, value], index) => (
            <input
              key={`${name}:${index}`}
              type="hidden"
              name={name}
              value={value}
            />
          ))}
        <Field label={`Class date (${data.timezone})`}>
          <input
            type="date"
            name="attendanceDate"
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setConfirmed(false);
            }}
            max={data.today}
            required
          />
        </Field>
        <button disabled={busy}>Show classes</button>
      </Form>
      {date !== data.date ? (
        <p>Select Show classes to load this date.</p>
      ) : !data.options.length ? (
        <p>
          No ended classes available for this client on this date. Classes with
          an existing booking are excluded.
        </p>
      ) : (
        <Form
          method="post"
          className="booking-action-form"
          onChange={() => setConfirmed(false)}
        >
          {editing ? (
            <>
              <input type="hidden" name="action" value="EDIT_ATTENDANCE" />
              <input type="hidden" name="bookingId" value={editing.bookingId} />
              <input
                type="hidden"
                name="expectedVersion"
                value={editing.version}
              />
            </>
          ) : (
            <input type="hidden" name="intent" value="backfill-attendance" />
          )}
          <input
            type="hidden"
            name="expectedSessionVersion"
            value={session?.version}
          />
          <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
          <Field label="Class session">
            <select
              name="sessionId"
              value={sessionId}
              onChange={(e) => {
                setSessionId(e.target.value);
                setCreditId(undefined);
              }}
            >
              {data.options.map((option) => (
                <option key={option.id} value={option.id}>
                  {new Intl.DateTimeFormat("en-AU", {
                    timeZone: option.timezone,
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(option.startsAt))}
                  {" · "}
                  {option.name}
                  {" · "}
                  {option.coach}
                </option>
              ))}
            </select>
          </Field>
          {session && (
            <p>
              {session.location} · {session.timezone} · {session.enrolled}/
              {session.capacity} enrolled
            </p>
          )}
          {session && session.enrolled >= session.capacity && (
            <p role="status">
              This class is at capacity. Only record a client who actually
              attended.
            </p>
          )}
          <Field label="Pass or class credit">
            <select
              name="entitlementId"
              value={selectedId}
              onChange={(e) => setCreditId(e.target.value)}
              required
              disabled={!original && !session?.passes.length}
            >
              {original ? (
                <option value={original.entitlementId}>
                  Keep current credit · {original.entitlementId.slice(-8)}
                </option>
              ) : !session?.passes.length ? (
                <option value="">No eligible Pass or class credit</option>
              ) : (
                (editing || hasLaterCredit) && (
                  <option value="">Choose a Pass or class credit</option>
                )
              )}
              {session?.passes
                .filter((pass) => pass.id !== original?.entitlementId)
                .map((pass) => (
                  <option key={pass.id} value={pass.id}>
                    {pass.name}
                    {pass.laterCreditAt &&
                      ` · Added ${creditDate(pass.laterCreditAt)}`}
                    {" · "}
                    {pass.available} available · {pass.id.slice(-8)}
                  </option>
                ))}
            </select>
          </Field>
          {credit?.laterCreditAt && (
            <div role="status" className="feedback">
              <strong>Credit added after class</strong>
              <br />
              This cash credit was added on {creditDate(credit.laterCreditAt)}.
              The payment date and credit expiry will stay the same. No new
              payment will be recorded.
            </div>
          )}
          <Field
            label={
              editing ? "Attendance reason" : "Reason for recording attendance"
            }
          >
            <textarea
              name="reason"
              defaultValue={editing?.reason}
              required
              minLength={3}
              maxLength={500}
              rows={2}
            />
          </Field>
          <label className="booking-confirm-check">
            <input
              type="checkbox"
              name="confirmed"
              value={credit?.laterCreditAt ? "later-credit" : "on"}
              required
              disabled={!canSubmit}
              checked={confirmed}
              onChange={(e) => {
                e.stopPropagation();
                setConfirmed(e.target.checked);
              }}
            />{" "}
            {keepingCredit
              ? "Update only the attendance reason. The credit balance stays the same."
              : editing
                ? `I confirm ${clientName} attended this class. Return the original credit and use 1 ${credit?.name ?? "selected"} credit${credit?.laterCreditAt ? " added after class" : ""}.`
                : credit?.laterCreditAt
                  ? `I confirm ${clientName} attended this class. Use 1 ${credit.name} credit added after the class.`
                  : "This client attended the selected class. Use one credit from the selected Pass or class credit."}
          </label>
          <button
            className="primary"
            disabled={busy || !confirmed || !canSubmit}
          >
            {editing
              ? busy
                ? "Saving…"
                : "Save attendance"
              : busy
                ? "Recording…"
                : "Record attendance · Use 1 credit"}
          </button>
        </Form>
      )}
    </section>
  );
}
