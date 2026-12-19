import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import { afterAll, beforeAll, expect, test } from "vitest";
import { AdminSessionDetailView } from "../app/components/admin-session-detail";
import db from "../app/db.server";
import { adminSessionDetail } from "../app/services/admin-session.server";
import { backfillAttendance } from "../app/services/attendance-backfill.server";
import { voidAttendance } from "../app/services/attendance-corrections.server";
import { bookingWindow } from "../app/services/booking.server";
import { saveService } from "../app/services/catalog.server";
import { entitlementBalance } from "../app/services/entitlements.server";
import { grantCashCredits } from "../app/services/manual-credits.server";
import {
  addSessions,
  removeSession,
  scheduleData,
  updateSession,
} from "../app/services/schedule.server";
import { paidFixture } from "./paid-fixture";

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    url.pathname !== "/skyra_booking_test" ||
    !["127.0.0.1", "localhost"].includes(url.hostname)
  )
    throw new Error("Dedicated local test database required");
});
afterAll(() => db.$disconnect());

async function renderDetail(
  session: Awaited<ReturnType<typeof adminSessionDetail>>,
) {
  const week = DateTime.fromJSDate(session.startsAt, { zone: session.timezone })
    .startOf("week")
    .toISODate()!;
  const { query, dataRoutes } = createStaticHandler([
    {
      path: "/",
      element: createElement(AdminSessionDetailView, { session, week }),
    },
  ]);
  const context = await query(new Request("https://example.test/"));
  if (context instanceof Response) throw context;
  return renderToStaticMarkup(
    createElement(StaticRouterProvider, {
      router: createStaticRouter(dataRoutes, context),
      context,
      hydrate: false,
    }),
  );
}

async function fixture() {
  const f = await paidFixture("DROP_IN");
  const actor = {
    shopId: f.shop.id,
    actorId: randomUUID(),
    role: "OPERATIONS" as const,
  };
  const workshop = await saveService(actor, {
    name: "DIY Workshop",
    kind: "COURSE",
    status: "ACTIVE",
    requestedPriceCents: 4900,
    durationMin: 90,
    capacity: 8,
    locationId: f.location.id,
    coachIds: [f.coach.id],
  });
  const day = DateTime.now().setZone(f.shop.timezone).minus({ days: 1 });
  const create = {
    mode: "completed",
    serviceId: workshop.id,
    coachId: f.coach.id,
    localStart: day.toISODate() + "T11:00",
    requestId: randomUUID(),
  };
  const [past] = await addSessions(actor, create);
  const edit = {
    id: past.id,
    version: past.version,
    serviceId: workshop.id,
    coachId: f.coach.id,
    localStart: day.toISODate() + "T13:30",
    capacity: 6,
  };
  return { ...f, actor, past, day, create, edit };
}

test("a backfill can be corrected across weeks, stays private and can be deleted once", async () => {
  const { actor, shop, service, edit, day } = await fixture();
  const { shopId } = actor;
  const { id } = edit;
  const coach = await db.coach.create({
    data: { shopId, name: "Second coach" },
  });
  await db.serviceCoach.create({
    data: { shopId, serviceId: service.id, coachId: coach.id },
  });
  expect(await adminSessionDetail(actor, id)).toMatchObject({
    canEdit: true,
    backfilled: true,
  });
  const start = day
    .minus({ weeks: 1 })
    .startOf("day")
    .set({ hour: 14, minute: 20 });
  const changed = await updateSession(actor, {
    ...edit,
    serviceId: service.id,
    coachId: coach.id,
    localStart: start.toFormat("yyyy-MM-dd'T'HH:mm"),
  });
  expect(changed).toMatchObject({
    id,
    status: "COMPLETED",
    version: edit.version + 1,
    capacity: edit.capacity,
    coachId: coach.id,
    serviceId: service.id,
    startsAt: start.toJSDate(),
    endsAt: start.plus({ minutes: service.durationMin }).toJSDate(),
    notifiedCustomers: 0,
  });
  expect(bookingWindow(shop, changed, new Date())).toBe("UNAVAILABLE");
  const week = () => scheduleData(shopId, start.toISODate()!);
  expect((await week()).sessions).toMatchObject([{ id, canCorrect: true }]);
  await expect(updateSession(actor, edit)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(removeSession(actor, edit)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const deletion = { id, version: changed.version };
  await removeSession(actor, deletion);
  await expect(removeSession(actor, deletion)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(adminSessionDetail(actor, id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect((await week()).sessions).toHaveLength(0);
  expect(await db.classSession.findUnique({ where: { id } })).toMatchObject({
    status: "CANCELLED",
    voidedAt: expect.any(Date),
  });
  const logs = await db.auditLog.findMany({
    where: { shopId, entityId: id, actorId: actor.actorId },
    orderBy: { createdAt: "asc" },
  });
  expect(logs.map((log) => log.action)).toEqual([
    "SESSION_BACKFILLED",
    "SESSION_BACKFILL_UPDATED",
    "SESSION_BACKFILL_DELETED",
  ]);
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
  expect(await db.entitlementLedgerEntry.count({ where: { shopId } })).toBe(0);
});

test("an attendance must be deleted separately and restoring its credit happens only once", async () => {
  const { actor, edit, customer, day } = await fixture();
  const { shopId } = actor;
  const credit = await grantCashCredits(actor, {
    customerId: customer.id,
    target: "SERVICE:" + edit.serviceId,
    units: 1,
    amount: "49",
    validityDays: 30,
    idempotencyKey: randomUUID(),
  });
  const bookingId = await backfillAttendance(actor, {
    customerId: customer.id,
    sessionId: edit.id,
    expectedSessionVersion: edit.version,
    entitlementId: credit.id,
    confirmLaterCredit: true,
    reason: "Record the walk-in",
    idempotencyKey: randomUUID(),
  });
  const balance = () => entitlementBalance(db, shopId, credit.id);
  const listed = async () =>
    (await scheduleData(shopId, day.toISODate()!)).sessions.find(
      (s) => s.id === edit.id,
    );
  expect(await listed()).toMatchObject({ canCorrect: false, enrolled: 1 });
  const linked = await adminSessionDetail(actor, edit.id);
  expect(linked).toMatchObject({
    canEdit: false,
    bookings: [{ id: bookingId }],
  });
  const linkedView = await renderDetail(linked);
  expect(linkedView).toContain(
    `/app/bookings/${bookingId}#attendance-correction`,
  );
  expect(linkedView).not.toContain("Delete session");
  for (const operation of [updateSession, removeSession]) {
    await expect(operation(actor, edit)).rejects.toMatchObject({
      code: "HAS_BOOKINGS",
    });
  }
  expect((await balance()).availableUnits).toBe(0);
  await voidAttendance(actor, {
    bookingId,
    expectedVersion: 1,
    reason: "Remove the wrong attendance",
    idempotencyKey: randomUUID(),
  });
  const cleared = await adminSessionDetail(actor, edit.id);
  expect(cleared).toMatchObject({
    canEdit: true,
    bookings: [],
  });
  const clearedView = await renderDetail(cleared);
  expect(clearedView).toContain(`edit=${edit.id}#schedule-editor`);
  expect(clearedView).toContain("Delete session");
  expect(await listed()).toMatchObject({ canCorrect: true, enrolled: 0 });
  const corrected = await updateSession(actor, edit);
  await removeSession(actor, { id: edit.id, version: corrected.version });
  expect(await listed()).toBeUndefined();
  expect(await balance()).toEqual({
    availableUnits: 1,
    reservedUnits: 0,
    consumedUnits: 0,
  });
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
});

test("corrections require an ended time, valid coach, capacity and free location", async () => {
  const { actor, day, create, edit } = await fixture();
  const future = day.plus({ days: 2 }).toISODate() + "T10:00";
  await expect(
    updateSession(actor, { ...edit, localStart: future }),
  ).rejects.toMatchObject({
    code: "CLASS_NOT_ENDED",
  });
  await expect(
    updateSession(actor, { ...edit, coachId: randomUUID() }),
  ).rejects.toMatchObject({
    code: "INVALID_ASSIGNMENT",
  });
  await expect(updateSession(actor, { ...edit, capacity: 0 })).rejects.toThrow();
  await addSessions(actor, {
    ...create,
    localStart: day.toISODate() + "T14:00",
    requestId: randomUUID(),
  });
  await expect(updateSession(actor, edit)).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  expect((await adminSessionDetail(actor, edit.id)).version).toBe(edit.version);
});

test("unaudited history, cross-shop requests, checkout holds and coaches remain protected", async () => {
  const { actor, edit, past, session } = await fixture();
  for (const operation of [updateSession, removeSession]) {
    await expect(
      operation({ ...actor, role: "COACH" }, edit),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      operation({ ...actor, shopId: randomUUID() }, edit),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
  // This fixture's ordinary session already has an active checkout hold.
  const id = session.id;
  const ordinary = { ...edit, id, version: session.version };
  await db.classSession.update({
    where: { id },
    data: {
      status: "COMPLETED",
      startsAt: past.startsAt,
      endsAt: past.endsAt,
      busyStartsAt: past.busyStartsAt,
      busyEndsAt: past.busyEndsAt,
    },
  });
  expect((await adminSessionDetail(actor, id)).canEdit).toBe(false);
  await expect(updateSession(actor, ordinary)).rejects.toMatchObject({
    code: "NOT_EDITABLE",
  });
  await expect(removeSession(actor, ordinary)).rejects.toMatchObject({
    code: "NOT_REMOVABLE",
  });
  await db.auditLog.create({
    data: {
      shopId: actor.shopId,
      actorId: actor.actorId,
      entityId: id,
      action: "SESSION_BACKFILLED",
    },
  });
  expect(await adminSessionDetail(actor, id)).toMatchObject({
    backfilled: true,
    canEdit: false,
    holds: 1,
  });
  for (const operation of [updateSession, removeSession]) {
    await expect(operation(actor, ordinary)).rejects.toMatchObject({
      code: "ACTIVE_HOLDS",
    });
  }
});
