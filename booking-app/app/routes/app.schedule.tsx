import { useState } from "react";
import { DateTime } from "luxon";
import {
  Form,
  useLoaderData,
  useActionData,
  useNavigation,
  Link,
  type LoaderFunctionArgs,
  type ActionFunctionArgs,
} from "react-router";
import { adminContext } from "../services/context.server";
import { catalogData } from "../services/catalog.server";
import {
  addSessions,
  publishWeek,
  copyPreviousWeek,
  removeSession,
  scheduleData,
  updateSession,
} from "../services/schedule.server";
import { publicError } from "../lib/errors.server";
import { Feedback, Field, Status } from "../components/admin-ui";
import { CopyWeekForm } from "../components/copy-week-form";
import { DeleteSessionForm } from "../components/delete-session-form";
import {
  SCHEDULE_MIN_DATE,
  SCHEDULE_MAX_DATE,
  SCHEDULE_MIN_LOCAL_START,
  SCHEDULE_MAX_LOCAL_START,
} from "../lib/schedule-range";

const periods = [
  { key: "morning", label: "Morning", start: 0, end: 12 },
  { key: "afternoon", label: "Afternoon", start: 12, end: 17 },
  { key: "evening", label: "Evening", start: 17, end: 24 },
] as const;

export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, shop } = await adminContext(request);
  const day =
    new URL(request.url).searchParams.get("week") ||
    DateTime.now().setZone(shop.timezone).toISODate()!;
  return {
    ...(await scheduleData(actor.shopId, day)),
    ...(await catalogData(actor.shopId)),
    editId: new URL(request.url).searchParams.get("edit"),
    requestId: crypto.randomUUID(),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { actor } = await adminContext(request);
  const form = await request.formData();
  try {
    if (form.get("intent") === "add") {
      const fields = Object.fromEntries(form);
      if (fields.mode === "completed" && fields.confirmed !== "on")
        return { error: "Confirm that the class took place before saving." };
      const sessions = await addSessions(actor, fields);
      if (fields.mode === "completed") {
        const session = sessions[0];
        const when = DateTime.fromJSDate(session.startsAt, {
          zone: session.timezone,
        }).toFormat("ccc d LLL yyyy, h:mm a");
        return {
          completedId: session.id,
          message: `Completed session saved for ${when}. No students added or credits used.`,
        };
      }
      return { message: sessions.length + " draft session(s) saved." };
    }
    if (form.get("intent") === "update") {
      const session = await updateSession(actor, Object.fromEntries(form));
      if (session.status === "COMPLETED") {
        const when = DateTime.fromJSDate(session.startsAt, {
          zone: session.timezone,
        }).toFormat("ccc d LLL yyyy, h:mm a");
        return {
          completedId: session.id,
          message: `Past session updated for ${when}. Credits and payments are unchanged.`,
        };
      }
      return {
        message: `Session updated. ${session.notifiedCustomers} student time-change email(s) queued. View session details for email status.`,
      };
    }
    if (form.get("intent") === "copy") {
      const mode = form.get("copyMode") ?? "skip";
      const result = await copyPreviousWeek(
        actor,
        String(form.get("week")),
        mode,
      );
      return {
        message:
          mode === "skip"
            ? `${result.copied} draft session(s) copied. ${result.skippedConflicts} conflicting occurrence(s) skipped. ${result.preserved} identical session(s) kept. ${result.skippedUnavailable} past or unavailable occurrence(s) skipped. Existing sessions and bookings were kept.`
            : `${result.copied} draft session(s) copied. ${result.replaced} conflicting session(s) replaced. ${result.preserved} identical session(s) kept. ${result.cancelledBookings} booking(s) cancelled with credits returned.`,
      };
    }
    if (form.get("intent") === "publish") {
      const publication = await publishWeek(actor, String(form.get("week")));
      return {
        message:
          publication.published +
          " session(s) published." +
          (publication.skipped.length
            ? " " +
              publication.skipped.length +
              " past session(s) skipped and kept as draft."
            : ""),
        skipped: publication.skipped,
      };
    }
    if (form.get("intent") === "remove") {
      await removeSession(actor, Object.fromEntries(form));
      return { message: "Session deleted from Weekly Schedule." };
    }
    return { error: "Unknown action." };
  } catch (error) {
    return publicError(error);
  }
}

export default function Schedule() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [mode, setMode] = useState<"draft" | "completed" | null>(null);
  const past = mode === "completed";
  const [serviceId, setServiceId] = useState("");
  const [coachId, setCoachId] = useState("");
  const [startInput, setStartInput] = useState<string>();
  const [editingId, setEditingId] = useState<string | null>(data.editId);
  const [editServiceId, setEditServiceId] = useState(
    data.sessions.find((session) => session.id === data.editId)?.serviceId ||
      "",
  );
  const [coachFilter, setCoachFilter] = useState("");
  const activeCoachIds = new Set(
    data.coaches
      .filter((coach) => coach.status === "ACTIVE")
      .map((coach) => coach.id),
  );
  const readyServices = data.services.filter(
    (service) =>
      service.status === "ACTIVE" &&
      service.requestedPriceCents > 0 &&
      service.coaches.some((assignment) =>
        activeCoachIds.has(assignment.coachId),
      ),
  );
  const pendingServices = data.services.filter(
    (service) =>
      service.status !== "INACTIVE" && !readyServices.includes(service),
  );
  const setupReason = (service: (typeof data.services)[number]) =>
    [
      service.requestedPriceCents <= 0 && "price needed",
      !service.coaches.some((assignment) =>
        activeCoachIds.has(assignment.coachId),
      ) && "assign a coach",
      service.status !== "ACTIVE" && "activate when ready",
    ]
      .filter(Boolean)
      .join(" · ");
  const selected = data.services.find((x) => x.id === serviceId);
  const zone =
    data.locations.find((location) => location.id === selected?.locationId)
      ?.timezone || data.timezone;
  const coachIds = selected?.coaches.map((x) => x.coachId) || [];
  const requested = data.sessions.find((x) => x.id === editingId);
  const editing =
    requested?.status === "COMPLETED" && !requested.canCorrect
      ? undefined
      : requested;
  const editService = data.services.find((x) => x.id === editServiceId);
  const editCoachIds = editService?.coaches.map((x) => x.coachId) || [];
  const week = DateTime.fromISO(data.week, { zone: data.timezone });
  const firstWeek = DateTime.fromISO(SCHEDULE_MIN_DATE)
    .startOf("week")
    .toISODate()!;
  const lastWeek = DateTime.fromISO(SCHEDULE_MAX_DATE)
    .startOf("week")
    .toISODate()!;
  const dateWithinRange = (date: string) =>
    date < SCHEDULE_MIN_DATE
      ? SCHEDULE_MIN_DATE
      : date > SCHEDULE_MAX_DATE
        ? SCHEDULE_MAX_DATE
        : date;
  const startValue =
    startInput ?? (past ? "" : `${dateWithinRange(data.week)}T10:00`);
  const start = DateTime.fromISO(startValue, { zone });
  const days = Array.from({ length: 7 }, (_, index) =>
    week.plus({ days: index }),
  );
  const visibleSessions = data.sessions.filter(
    (session) => !coachFilter || session.coachId === coachFilter,
  );
  const drafts = data.sessions.filter((x) => x.status === "DRAFT").length;
  const published = data.sessions.filter(
    (x) => x.status === "PUBLISHED",
  ).length;
  const completed = data.sessions.filter(
    (x) => x.status === "COMPLETED",
  ).length;

  const localStart = (value: Date | string, zone = data.timezone) =>
    DateTime.fromJSDate(new Date(value), { zone });

  const sessionButton = (session: (typeof data.sessions)[number]) => {
    const start = localStart(session.startsAt, session.timezone);
    return (
      <Link
        className={`calendar-event ${session.status.toLowerCase()}`}
        to={`/app/schedule/${session.id}`}
        aria-label={`View details for ${session.service.name}, ${start.toFormat("cccc h:mm a")}`}
      >
        <span className="calendar-event-time">{start.toFormat("HH:mm")}</span>
        <strong>{session.service.name}</strong>
        <span>
          {session.service.kind === "APPOINTMENT"
            ? "Private appointment"
            : session.service.kind === "COURSE"
              ? "Workshop"
              : "Group class"}
          {" · "}
          {session.coach.name}
        </span>
        <span>
          {session.enrolled}/{session.capacity} enrolled · {session.status}
        </span>
      </Link>
    );
  };

  return (
    <main className="workspace">
      <header className="page-head">
        <div>
          <h1>Weekly Schedule</h1>
          <p className="muted">
            Click any class to view session details and enrolled students. Times
            shown in {data.timezone}.
          </p>
        </div>
        <button
          className="primary"
          onClick={() => {
            setEditingId(null);
            setMode("draft");
          }}
        >
          Add session
        </button>
      </header>

      {mode && (
        <section className="panel schedule-editor">
          <h2>New session</h2>
          <div className="tabs" role="group" aria-label="Session type">
            <button
              type="button"
              aria-pressed={!past}
              onClick={() => setMode("draft")}
            >
              Upcoming session
            </button>
            <button
              type="button"
              aria-pressed={past}
              onClick={() => setMode("completed")}
            >
              Past session
            </button>
          </div>
          <p className="muted">
            {past
              ? "Save one class that has already ended. This session stays private. Open its details to edit or delete it."
              : "Save a future class as a draft, then publish it when ready."}
          </p>
          {readyServices.length === 0 && (
            <p className="muted">
              No classes are ready to schedule yet.{" "}
              <Link to="/app/catalog">
                Assign coaches and confirm prices in Classes &amp; Passes.
              </Link>
            </p>
          )}
          <Form method="post">
            <input type="hidden" name="intent" value="add" />
            <input type="hidden" name="mode" value={mode} />
            <input type="hidden" name="requestId" value={data.requestId} />
            <div className="form-grid">
              <Field label="Class">
                <select
                  name="serviceId"
                  required
                  value={serviceId}
                  onChange={(event) => {
                    setServiceId(event.target.value);
                    setCoachId("");
                  }}
                >
                  <option value="">Choose a class</option>
                  {readyServices.map((service) => (
                    <option key={service.id} value={service.id}>
                      {service.name} ·{" "}
                      {service.kind === "APPOINTMENT"
                        ? "Private"
                        : service.kind === "COURSE"
                          ? "Workshop"
                          : "Group"}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Coach">
                <select
                  name="coachId"
                  required
                  value={coachId}
                  onChange={(event) => setCoachId(event.target.value)}
                >
                  <option value="">Choose an eligible coach</option>
                  {data.coaches
                    .filter(
                      (coach) =>
                        coach.status === "ACTIVE" &&
                        coachIds.includes(coach.id),
                    )
                    .map((coach) => (
                      <option key={coach.id} value={coach.id}>
                        {coach.name}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label={`Date and start time (${zone})`}>
                <input
                  type="datetime-local"
                  name="localStart"
                  min={SCHEDULE_MIN_LOCAL_START}
                  max={SCHEDULE_MAX_LOCAL_START}
                  required
                  value={startValue}
                  onChange={(event) => setStartInput(event.target.value)}
                />
                {past && selected && start.isValid && (
                  <small>
                    {selected.durationMin} min · Ends{" "}
                    {start
                      .plus({ minutes: selected.durationMin })
                      .toFormat("ccc d LLL, h:mm a")}
                  </small>
                )}
              </Field>
              {past ? (
                <label className="booking-confirm-check">
                  <input
                    key={`${serviceId}:${coachId}:${startValue}:${data.requestId}`}
                    type="checkbox"
                    name="confirmed"
                    required
                  />
                  I confirm this class took place. Saving it won’t use any
                  credits or send notifications.
                </label>
              ) : (
                <Field label="Repeat weekly">
                  <select name="weeks" defaultValue="1">
                    <option value="1">This session only</option>
                    <option value="4">4 weeks</option>
                    <option value="8">8 weeks</option>
                    <option value="13">13 weeks</option>
                  </select>
                </Field>
              )}
            </div>
            <div className="actions">
              <button
                className="primary"
                disabled={busy || readyServices.length === 0}
              >
                {past ? "Save completed session" : "Save draft"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode(null);
                  setStartInput(undefined);
                  setCoachId("");
                }}
              >
                Close
              </button>
            </div>
          </Form>
        </section>
      )}

      {result && "completedId" in result ? (
        <p role="status" className="feedback">
          {result.message}{" "}
          <Link to={`/app/schedule/${result.completedId}`}>View session</Link>
          <br />
          To use one credit, open the student’s profile in{" "}
          <Link to="/app/clients">Clients</Link> and choose{" "}
          <strong>Record past attendance</strong>.
        </p>
      ) : (
        <Feedback result={result} />
      )}

      <section
        className="schedule-purpose"
        aria-label="Weekly schedule purpose"
      >
        <strong>Your week at a glance</strong>
        <span>
          Configure a class and its eligible coaches in Classes &amp; Passes,
          then choose a coach, date and time here. Published sessions feed the
          website Booking section when online booking is open.
        </span>
      </section>

      {pendingServices.length > 0 && (
        <details className="panel" aria-label="Classes awaiting setup">
          <summary>{pendingServices.length} classes awaiting setup</summary>
          <p className="muted">
            Your class catalogue is already here. Complete the price and coach
            assignment, then set the class to ACTIVE before scheduling.
          </p>
          <ul>
            {pendingServices.map((service) => (
              <li key={service.id}>
                <Link to={`/app/catalog?edit=${service.id}`}>
                  {service.name}
                </Link>
                {" — "}
                {setupReason(service)}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="schedule-toolbar">
        <div className="week-bar">
          {data.week > firstWeek ? (
            <Link
              className="button"
              to={
                "?week=" +
                dateWithinRange(week.minus({ weeks: 1 }).toISODate()!)
              }
            >
              Previous week
            </Link>
          ) : (
            <button disabled>Previous week</button>
          )}
          <Form method="get" className="week-picker">
            <label>
              <span className="visually-hidden">Week starting date</span>
              <input
                type="date"
                name="week"
                min={SCHEDULE_MIN_DATE}
                max={SCHEDULE_MAX_DATE}
                defaultValue={dateWithinRange(data.week)}
                key={data.week}
                required
              />
            </label>
            <button>Go</button>
          </Form>
          {data.week < lastWeek ? (
            <Link
              className="button"
              to={
                "?week=" + dateWithinRange(week.plus({ weeks: 1 }).toISODate()!)
              }
            >
              Next week
            </Link>
          ) : (
            <button disabled>Next week</button>
          )}
          <label className="coach-filter">
            <span className="visually-hidden">Filter by coach</span>
            <select
              value={coachFilter}
              onChange={(event) => setCoachFilter(event.target.value)}
            >
              <option value="">All coaches</option>
              {data.coaches
                .filter((coach) => coach.status === "ACTIVE")
                .map((coach) => (
                  <option key={coach.id} value={coach.id}>
                    {coach.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <div className="schedule-actions">
          <CopyWeekForm key={data.week} week={data.week} busy={busy} />
          <Form method="post">
            <input type="hidden" name="intent" value="publish" />
            <input type="hidden" name="week" value={data.week} />
            <button className="primary" disabled={busy || drafts === 0}>
              Publish week
            </button>
          </Form>
        </div>
      </div>

      {result &&
        "skipped" in result &&
        result.skipped &&
        result.skipped.length > 0 && (
          <section className="panel" aria-label="Skipped sessions">
            <h2>Skipped sessions</h2>
            <ul>
              {result.skipped.map((session) => (
                <li key={session.id}>
                  <Link to={"/app/schedule/" + session.id}>
                    {session.className}
                  </Link>
                  {" · " +
                    DateTime.fromISO(session.startsAt, {
                      zone: session.timezone,
                    }).toFormat("d LLL yyyy · h:mm a") +
                    " · " +
                    session.timezone +
                    " — " +
                    session.reason}
                </li>
              ))}
            </ul>
          </section>
        )}

      <section className="panel schedule-calendar-panel">
        <div className="schedule-calendar-head">
          <div>
            <h2>
              {week.toFormat("d MMM")} –{" "}
              {week.plus({ days: 6 }).toFormat("d MMM yyyy")}
            </h2>
            <p className="muted">
              {published} published · {drafts} draft
              {completed > 0 && ` · ${completed} completed`} · Click a class for
              details
            </p>
          </div>
          {coachFilter && (
            <button type="button" onClick={() => setCoachFilter("")}>
              Clear coach filter
            </button>
          )}
        </div>

        {data.sessions.length === 0 ? (
          <p className="empty">
            No sessions this week.{" "}
            {readyServices.length
              ? "Add a session to start planning."
              : "Complete a class in Classes & Passes to start planning."}
          </p>
        ) : (
          <>
            <div className="schedule-calendar-scroll">
              <div
                className="schedule-calendar"
                role="grid"
                aria-label="Week calendar"
              >
                <div className="calendar-corner" role="columnheader">
                  Time
                </div>
                {days.map((day) => (
                  <div
                    className="calendar-day-head"
                    role="columnheader"
                    key={day.toISODate()}
                  >
                    <span>{day.toFormat("ccc")}</span>
                    <strong>{day.toFormat("d")}</strong>
                  </div>
                ))}
                {periods.map((period) => (
                  <div className="calendar-row" role="row" key={period.key}>
                    <div className="calendar-period" role="rowheader">
                      {period.label}
                    </div>
                    {days.map((day) => {
                      const sessions = visibleSessions.filter((session) => {
                        const start = localStart(
                          session.startsAt,
                          session.timezone,
                        );
                        return (
                          start.toISODate() === day.toISODate() &&
                          start.hour >= period.start &&
                          start.hour < period.end
                        );
                      });
                      return (
                        <div
                          className="calendar-cell"
                          role="gridcell"
                          key={day.toISODate()}
                        >
                          {sessions.map((session) => (
                            <div key={session.id}>{sessionButton(session)}</div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            <div className="schedule-agenda" aria-label="Mobile week agenda">
              {days.map((day) => {
                const sessions = visibleSessions.filter(
                  (session) =>
                    localStart(
                      session.startsAt,
                      session.timezone,
                    ).toISODate() === day.toISODate(),
                );
                return (
                  <section className="agenda-day" key={day.toISODate()}>
                    <h3>{day.toFormat("cccc d MMM")}</h3>
                    {sessions.length ? (
                      sessions.map((session) => (
                        <div key={session.id}>{sessionButton(session)}</div>
                      ))
                    ) : (
                      <p className="muted">No sessions</p>
                    )}
                  </section>
                );
              })}
            </div>
          </>
        )}
      </section>

      {requested && !editing && (
        <p className="panel" id="schedule-editor" role="status">
          This session cannot currently be edited.{" "}
          <Link to={`/app/schedule/${requested.id}`}>View session details</Link>
        </p>
      )}
      {editing && (
        <section className="panel schedule-editor" id="schedule-editor">
          <div className="schedule-calendar-head">
            <div>
              <h2>
                {editing.canCorrect ? "Edit past session" : "Edit session"}
              </h2>
              <p className="muted">
                {editing.canCorrect
                  ? "Choose a class that has already ended. It stays private and no emails will be sent."
                  : `${editing.status} · ${editing.occupied}/${editing.capacity} places occupied`}
              </p>
            </div>
            <Status>{editing.status}</Status>
          </div>
          <Form method="post" key={`${editing.id}-${editing.version}`}>
            <input type="hidden" name="intent" value="update" />
            <input type="hidden" name="id" value={editing.id} />
            <input type="hidden" name="version" value={editing.version} />
            <div className="form-grid">
              <Field label="Class">
                <select
                  name={editing.occupied > 0 ? undefined : "serviceId"}
                  required
                  value={editServiceId}
                  disabled={editing.occupied > 0}
                  onChange={(event) => setEditServiceId(event.target.value)}
                >
                  {data.services
                    .filter(
                      (service) =>
                        readyServices.includes(service) ||
                        service.id === editing.serviceId,
                    )
                    .map((service) => (
                      <option key={service.id} value={service.id}>
                        {service.name} ·{" "}
                        {service.kind === "APPOINTMENT"
                          ? "Private"
                          : service.kind === "COURSE"
                            ? "Workshop"
                            : "Group"}
                      </option>
                    ))}
                </select>
                {editing.occupied > 0 && (
                  <>
                    <input
                      type="hidden"
                      name="serviceId"
                      value={editing.serviceId}
                    />
                    <small>
                      Class type is locked after a booking or checkout hold.
                    </small>
                  </>
                )}
              </Field>
              <Field label="Coach">
                <select name="coachId" required defaultValue={editing.coachId}>
                  {data.coaches
                    .filter(
                      (coach) =>
                        coach.status === "ACTIVE" &&
                        editCoachIds.includes(coach.id),
                    )
                    .map((coach) => (
                      <option key={coach.id} value={coach.id}>
                        {coach.name}
                      </option>
                    ))}
                </select>
              </Field>
              <Field
                label={`Date and start time (${data.locations.find((location) => location.id === editService?.locationId)?.timezone || editing.timezone})`}
              >
                <input
                  type="datetime-local"
                  name="localStart"
                  min={SCHEDULE_MIN_LOCAL_START}
                  max={SCHEDULE_MAX_LOCAL_START}
                  required
                  defaultValue={localStart(
                    editing.startsAt,
                    editing.timezone,
                  ).toFormat("yyyy-MM-dd'T'HH:mm")}
                />
              </Field>
              <Field label="Capacity">
                <input
                  key={editing.canCorrect ? editServiceId : editing.id}
                  type="number"
                  name="capacity"
                  min={Math.max(1, editing.occupied)}
                  max="200"
                  required
                  defaultValue={
                    !editing.canCorrect || editServiceId === editing.serviceId
                      ? editing.capacity
                      : editService?.capacity
                  }
                />
              </Field>
            </div>
            <div className="actions">
              <button className="primary" disabled={busy}>
                Save changes
              </button>
              <button type="button" onClick={() => setEditingId(null)}>
                Close
              </button>
            </div>
          </Form>
          {(editing.canCorrect ||
            editing.status === "DRAFT" ||
            new Date(editing.startsAt) > new Date()) && (
            <DeleteSessionForm
              key={`${editing.id}:${editing.version}`}
              name={editing.service.name}
              pastStart={
                editing.canCorrect
                  ? localStart(editing.startsAt, editing.timezone).toFormat(
                      "ccc d LLL yyyy, h:mm a",
                    )
                  : undefined
              }
              id={editing.id}
              version={editing.version}
              busy={busy}
            />
          )}
        </section>
      )}
    </main>
  );
}
