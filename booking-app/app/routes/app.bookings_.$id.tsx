import { RescheduleForm } from "../components/reschedule-form";
import {
  rescheduleOptions,
  staffReschedule,
} from "../services/booking-reschedule.server";
import { useState } from "react";
import { randomUUID } from "node:crypto";
import {
  Form,
  Link,
  redirect,
  useLoaderData,
  useActionData,
  useNavigation,
  type LoaderFunctionArgs,
  type ActionFunctionArgs,
} from "react-router";
import { DateTime } from "luxon";
import { adminContext } from "../services/context.server";
import {
  staffBookingDetail,
  staffChangeBooking,
} from "../services/booking-lifecycle.server";
import { refreshClientContacts } from "../services/client-contacts.server";
import { publicError } from "../lib/errors.server";
import { BookingActions } from "../components/booking-actions";
import { Feedback, Field, Status } from "../components/admin-ui";
import { attendanceBackfillOptions } from "../services/attendance-backfill.server";
import {
  correctAttendance,
  voidAttendance,
} from "../services/attendance-corrections.server";
import { AttendanceBackfillForm } from "../components/attendance-backfill-form";
export const headers = () => ({ "Cache-Control": "private, no-store" });
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, admin } = await adminContext(request);
  let detail = await staffBookingDetail(actor, params.id!);
  let warning: string | null = null;
  try {
    await refreshClientContacts(actor, admin.graphql, [
      detail.booking.customerId,
    ]);
    detail = await staffBookingDetail(actor, params.id!);
  } catch (error) {
    warning = publicError(error).error;
  }
  let options: Awaited<ReturnType<typeof rescheduleOptions>>["options"] = [];
  let optionsError: string | null = null;
  if (
    detail.booking.status === "CONFIRMED" &&
    !detail.booking.checkedInAt &&
    new Date(detail.now).getTime() <=
      detail.booking.session.startsAt.getTime() - 12 * 3600000
  ) {
    try {
      options = (
        await rescheduleOptions(
          { kind: "STAFF", actor },
          { bookingId: params.id! },
        )
      ).options;
    } catch (e) {
      optionsError = publicError(e).error;
    }
  }
  const { booking, manualAttendance } = detail;
  const attendanceDate = new URL(request.url).searchParams.get(
    "attendanceDate",
  );
  let attendanceOptions = null;
  if (manualAttendance?.entitlementId && booking.status === "ATTENDED") {
    try {
      attendanceOptions = await attendanceBackfillOptions(
        actor,
        booking.customerId,
        attendanceDate ??
          DateTime.fromJSDate(booking.session.startsAt, {
            zone: booking.session.timezone,
          }).toISODate(),
        {
          bookingId: booking.id,
          entitlementId: manualAttendance.entitlementId,
        },
      );
    } catch (error) {
      optionsError = publicError(error).error;
    }
  }
  return {
    ...detail,
    warning,
    options,
    optionsError,
    attendanceOptions,
    editingAttendance: !!attendanceDate,
    idempotencyKey: randomUUID(),
  };
}
export async function action({ request, params }: ActionFunctionArgs) {
  const { actor } = await adminContext(request);
  if (request.method !== "POST")
    throw new Response("Method not allowed", { status: 405 });
  try {
    const input = Object.fromEntries(await request.formData());
    if (input.bookingId !== params.id)
      throw new Response("Booking mismatch", { status: 400 });
    if (input.action === "RESCHEDULE") {
      const moved = await staffReschedule(actor, input);
      return redirect(`/app/bookings/${moved.bookingId}`);
    }
    if (
      input.action === "VOID_ATTENDANCE" ||
      input.action === "EDIT_ATTENDANCE"
    ) {
      const { action, confirmed, ...change } = input;
      if (action === "VOID_ATTENDANCE") {
        if (confirmed !== "delete")
          return { error: "Confirm deletion and the return of one credit." };
        await voidAttendance(actor, change);
        return {
          message:
            "Attendance deleted. One credit returned to the original balance. No payment was refunded.",
        };
      }
      if (confirmed !== "on" && confirmed !== "later-credit")
        return { error: "Confirm attendance and the selected credit." };
      const updated = await correctAttendance(actor, {
        ...change,
        ...(confirmed === "later-credit" && { confirmLaterCredit: true }),
      });
      if (updated.bookingId === params.id)
        return {
          message: "Attendance reason updated. Credit balance unchanged.",
        };
      return redirect(
        `/app/bookings/${updated.bookingId}#attendance-correction`,
      );
    }
    const result = await staffChangeBooking(actor, input);
    return {
      message:
        "Booking updated: " + result.status.toLowerCase().replaceAll("_", " "),
    };
  } catch (error) {
    if (error instanceof Response) throw error;
    return publicError(error);
  }
}
export default function BookingDetail() {
  const {
    booking: b,
    timeline,
    rescheduledFrom,
    rescheduledTo,
    now,
    idempotencyKey,
    options,
    optionsError,
    manualAttendance,
    attendanceOptions,
    editingAttendance,
    warning,
  } = useLoaderData<typeof loader>();
  const canCorrect =
    manualAttendance &&
    !b.voidedAt &&
    ["ATTENDED", "NO_SHOW"].includes(b.status);
  const session = manualAttendance?.archivedSession ?? b.session;
  const busy = useNavigation().state !== "idle";
  const [confirmedKey, setConfirmedKey] = useState<string>();
  const deleteConfirmed = confirmedKey === idempotencyKey;
  const bookingActions = (
    <BookingActions
      key={b.version}
      booking={b}
      startsAt={b.session.startsAt}
      endsAt={b.session.endsAt}
      now={now}
      idempotencyKey={idempotencyKey}
      manualAttendance={!!manualAttendance}
    />
  );
  return (
    <main className="workspace">
      <Link to="/app/bookings">Back to bookings</Link>
      <h1>{session.service.name}</h1>
      {warning && (
        <p className="feedback error" role="alert">
          {warning}
        </p>
      )}
      <Feedback result={useActionData<typeof action>()} />
      <section className="panel">
        <h2>Booking details</h2>
        {rescheduledFrom && (
          <p>
            Moved from{" "}
            <Link to={`/app/bookings/${rescheduledFrom}`}>
              previous booking
            </Link>
            .
          </p>
        )}
        {rescheduledTo && (
          <p>
            Moved to{" "}
            <Link to={`/app/bookings/${rescheduledTo}`}>new booking</Link>.
          </p>
        )}
        <p>
          {DateTime.fromJSDate(new Date(session.startsAt), {
            zone: session.timezone,
          }).toFormat("d LLL yyyy · h:mm a")}{" "}
          · {session.timezone}
        </p>
        <p>
          {session.coach.name} · {session.location.name}
        </p>
        <p className="muted">Booking {b.id}</p>
        <p>
          <strong>Client: </strong>
          <Link to={`/app/clients/${b.customerId}`}>{b.customerName}</Link>
        </p>
        {b.voidedAt ? (
          <p role="status">
            Attendance deleted. One credit was returned to its original balance.
            {manualAttendance?.replacementBookingId && (
              <>
                {" "}
                <Link
                  to={`/app/bookings/${manualAttendance.replacementBookingId}`}
                >
                  View corrected attendance
                </Link>
              </>
            )}
          </p>
        ) : (
          <Status>{b.status}</Status>
        )}
        <div className="booking-comment">
          <h3>Customer note for this booking</h3>
          <p className="client-note">
            {b.customerComment || "No note provided for this booking."}
          </p>
        </div>
        {b.checkedInAt && (
          <p>
            Checked in at{" "}
            {DateTime.fromJSDate(new Date(b.checkedInAt), {
              zone: session.timezone,
            }).toFormat("h:mm a")}
          </p>
        )}
        {optionsError && (
          <p role="alert" className="feedback error">
            {optionsError}
          </p>
        )}
        <RescheduleForm
          bookingId={b.id}
          version={b.version}
          idempotencyKey={idempotencyKey}
          options={options}
        />
        {!manualAttendance && bookingActions}
      </section>
      {canCorrect && manualAttendance && (
        <section className="panel" id="attendance-correction">
          <h2>Past attendance</h2>
          {manualAttendance.replacesBookingId && (
            <p role="status">
              Attendance corrected. One credit used.{" "}
              <Link to={`/app/bookings/${manualAttendance.replacesBookingId}`}>
                View previous record
              </Link>
            </p>
          )}
          <p className="client-note">{manualAttendance.reason}</p>
          <p>
            Wrong client? Delete this attendance first, then use Record past
            attendance in the correct{" "}
            <Link to="/app/clients">client profile</Link>.
          </p>
          {attendanceOptions && manualAttendance.entitlementId && (
            <details open={editingAttendance}>
              <summary>Edit attendance</summary>
              <AttendanceBackfillForm
                key={idempotencyKey}
                data={attendanceOptions}
                clientName={b.customerName}
                idempotencyKey={idempotencyKey}
                editing={{
                  bookingId: b.id,
                  version: b.version,
                  sessionId: b.sessionId,
                  entitlementId: manualAttendance.entitlementId,
                  reason: manualAttendance.reason,
                }}
              />
            </details>
          )}
          <details key={idempotencyKey}>
            <summary>Delete attendance</summary>
            <Form method="post" className="booking-action-form">
              <input type="hidden" name="bookingId" value={b.id} />
              <input type="hidden" name="expectedVersion" value={b.version} />
              <input
                type="hidden"
                name="idempotencyKey"
                value={idempotencyKey}
              />
              <input type="hidden" name="action" value="VOID_ATTENDANCE" />
              <p>
                Return 1 credit to its original balance. The expiry date stays
                the same. No customer email or refund is issued. The correction
                stays in the audit history.
              </p>
              <Field label="Reason for deletion">
                <textarea
                  name="reason"
                  required
                  minLength={3}
                  maxLength={500}
                  rows={2}
                  onChange={() => setConfirmedKey(undefined)}
                />
              </Field>
              <label className="booking-confirm-check">
                <input
                  type="checkbox"
                  required
                  name="confirmed"
                  value="delete"
                  checked={deleteConfirmed}
                  onChange={(e) =>
                    setConfirmedKey(
                      e.target.checked ? idempotencyKey : undefined,
                    )
                  }
                />
                Delete this {b.session.service.name} attendance for{" "}
                {b.customerName} and return one credit.
              </label>
              <button
                className="danger-text"
                disabled={busy || !deleteConfirmed}
              >
                Delete attendance
              </button>
            </Form>
          </details>
          <details>
            <summary>Change attendance status</summary>
            {bookingActions}
          </details>
        </section>
      )}
      <section className="panel">
        <h2>Credit history</h2>
        {b.entitlementLedgerEntries.map((e) => (
          <p key={e.id}>
            {e.kind} · Available {e.availableDelta} · Reserved {e.reservedDelta}{" "}
            · Used {e.consumedDelta}
          </p>
        ))}
        {!b.entitlementLedgerEntries.length && (
          <p>No linked credit history. This booking requires review.</p>
        )}
      </section>
      <section className="panel">
        <h2>Booking timeline</h2>
        {timeline.map((e) => (
          <article className="record" key={e.id}>
            <div>
              <h3>{e.action.replaceAll("_", " ")}</h3>
              <p>
                {e.fromStatus} → {e.toStatus}
              </p>
              <p>{e.reason}</p>
              <p className="muted">
                {DateTime.fromJSDate(new Date(e.createdAt), {
                  zone: session.timezone,
                }).toFormat("d LLL yyyy · h:mm a")}{" "}
                · {e.actorKind}
              </p>
            </div>
          </article>
        ))}
        {!timeline.length && <p className="muted">No booking changes yet.</p>}
      </section>
    </main>
  );
}
