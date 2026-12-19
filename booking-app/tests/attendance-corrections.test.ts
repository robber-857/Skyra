import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../app/db.server";
import BookingDetail, { action, loader } from "../app/routes/app.bookings_.$id";
import {
  attendanceBackfillOptions,
  backfillAttendance,
} from "../app/services/attendance-backfill.server";
import {
  correctAttendance,
  voidAttendance,
} from "../app/services/attendance-corrections.server";
import {
  staffBookingDetail,
  staffChangeBooking,
} from "../app/services/booking-lifecycle.server";
import { bookingOperationsData } from "../app/services/booking-operations.server";
import { entitlementBalance } from "../app/services/entitlements.server";
import { grantCashCredits } from "../app/services/manual-credits.server";
import { paidFixture } from "./paid-fixture";

const admin = vi.hoisted(() => ({
  actor: { shopId: "", actorId: "", role: "OPERATIONS" },
  admin: {},
}));
vi.mock("../app/services/context.server", () => ({
  adminContext: () => admin,
}));
vi.mock("../app/services/client-contacts.server", () => ({
  refreshClientContacts: async () => {},
}));

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    url.pathname !== "/skyra_booking_test" ||
    !["127.0.0.1:55432", "localhost:55432"].includes(url.host)
  )
    throw new Error("Use the dedicated local test database");
});
afterAll(() => db.$disconnect());

test("the staff detail route renders both controls, requires confirmation and links the correction to its history", async () => {
  const { actor, bookingId, remove, move, balance } = await fixture();
  admin.actor = actor;
  const { query, dataRoutes } = createStaticHandler([
    {
      path: "/app/bookings/:id",
      Component: BookingDetail,
      loader,
      action,
    },
  ]);
  async function visit(id: string, fields?: Record<string, string | number>) {
    const url = "https://example.test/app/bookings/" + id;
    const result = await query(
      new Request(
        url,
        fields && {
          method: "POST",
          body: new URLSearchParams(
            Object.entries(fields).map(([k, v]) => [k, String(v)]),
          ),
        },
      ),
    );
    if (result instanceof Response) return result.headers.get("Location") ?? "";
    if (result.errors) throw Object.values(result.errors)[0];
    return renderToStaticMarkup(
      createElement(StaticRouterProvider, {
        router: createStaticRouter(dataRoutes, result),
        context: result,
        hydrate: false,
      }),
    );
  }
  const markup = await visit(bookingId);
  expect(markup).toContain('id="attendance-correction"');
  expect(markup).toContain("Edit attendance");
  expect(markup).toContain("Delete attendance");
  expect(markup).toContain("Keep current credit");
  expect(markup).toContain('name="expectedSessionVersion"');
  expect(markup).not.toContain("CANCEL_WAIVE");
  expect(
    await visit(bookingId, { ...remove, action: "VOID_ATTENDANCE" }),
  ).toContain("Confirm deletion");
  expect((await balance()).consumedUnits).toBe(1);
  const location = await visit(bookingId, {
    ...remove,
    sessionId: move.sessionId,
    expectedSessionVersion: move.expectedSessionVersion,
    entitlementId: move.entitlementId,
    action: "EDIT_ATTENDANCE",
    confirmed: "later-credit",
  });
  const updatedId = location.split("/").pop()!.split("#")[0];
  expect(location).toMatch(
    /^\/app\/bookings\/[a-f0-9-]+#attendance-correction$/,
  );
  expect(await visit(updatedId)).toContain("View previous record");
  expect(await visit(bookingId)).toContain("View corrected attendance");
  const deleted = await visit(updatedId, {
    ...remove,
    bookingId: updatedId,
    action: "VOID_ATTENDANCE",
    confirmed: "delete",
    idempotencyKey: randomUUID(),
  });
  expect(deleted).toContain("Attendance deleted");
  expect(deleted).not.toContain("Delete attendance");
  expect((await balance()).availableUnits).toBe(1);
});

async function fixture() {
  const f = await paidFixture("DROP_IN");
  const shopId = f.shop.id;
  const actor = { shopId, actorId: randomUUID(), role: "OPERATIONS" as const };
  const ended = (days: number) => {
    const startsAt = new Date(Date.now() - days * 86400000);
    const endsAt = new Date(startsAt.getTime() + 3600000);
    return db.classSession.create({
      data: {
        ...f.session,
        id: randomUUID(),
        status: "COMPLETED",
        dedupeKey: randomUUID(),
        startsAt,
        endsAt,
        busyStartsAt: startsAt,
        busyEndsAt: endsAt,
      },
    });
  };
  const [past, other] = await Promise.all([ended(1), ended(2)]);
  const grant = () =>
    grantCashCredits(actor, {
      customerId: f.customer.id,
      target: "SERVICE:" + f.service.id,
      units: 1,
      validityDays: 30,
      amount: "49",
      idempotencyKey: randomUUID(),
    });
  const credit = await grant();
  const request = {
    customerId: f.customer.id,
    sessionId: past.id,
    expectedSessionVersion: past.version,
    entitlementId: credit.id,
    confirmLaterCredit: true,
    reason: "Friday walk-in",
    idempotencyKey: randomUUID(),
  };
  const bookingId = await backfillAttendance(actor, request);
  const remove = {
    bookingId,
    expectedVersion: 1,
    idempotencyKey: randomUUID(),
    reason: "Wrong attendance",
  };
  const move = {
    ...remove,
    sessionId: other.id,
    expectedSessionVersion: other.version,
    entitlementId: credit.id,
    confirmLaterCredit: true,
  };
  const balance = (id = credit.id) => entitlementBalance(db, shopId, id);
  return {
    ...f,
    actor,
    shopId,
    past,
    other,
    grant,
    credit,
    request,
    bookingId,
    remove,
    move,
    balance,
  };
}

test("deleting a manual visit restores one original credit, even on retries, and leaves an audit trail without a customer cancellation", async () => {
  const { actor, shopId, bookingId, remove, balance, credit, past } =
    await fixture();
  const results = await Promise.all([
    voidAttendance(actor, remove),
    voidAttendance(actor, remove),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0]).toMatchObject({
    bookingId,
    status: "CANCELLED",
    version: 2,
  });
  expect(await balance()).toEqual({
    availableUnits: 1,
    reservedUnits: 0,
    consumedUnits: 0,
  });
  expect(
    await db.entitlementLedgerEntry.count({
      where: { shopId, bookingId, kind: "RESTORE" },
    }),
  ).toBe(1);
  expect(
    await db.auditLog.count({
      where: { shopId, entityId: bookingId, action: "ATTENDANCE_VOIDED" },
    }),
  ).toBe(1);
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
  expect(
    await db.entitlement.findUnique({ where: { id: credit.id } }),
  ).toMatchObject({
    createdAt: credit.createdAt,
    startsAt: credit.startsAt,
    expiresAt: credit.expiresAt,
  });
  expect((await bookingOperationsData(actor)).pagination.totalCount).toBe(0);
  await db.classSession.update({
    where: { id: past.id },
    data: { startsAt: new Date(past.startsAt.getTime() + 60000) },
  });
  const archived = await staffBookingDetail(actor, bookingId);
  expect(archived.booking.voidedAt).toBeInstanceOf(Date);
  expect(archived.manualAttendance?.archivedSession?.startsAt).toEqual(
    past.startsAt,
  );
  await expect(
    voidAttendance(actor, { ...remove, reason: "Changed reason" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(
    voidAttendance(actor, {
      ...remove,
      idempotencyKey: randomUUID(),
      expectedVersion: 2,
    }),
  ).rejects.toMatchObject({ code: "INVALID_BOOKING_STATE" });
});

test("an edit can move the last consumed credit and replace its source without double charging", async () => {
  const {
    actor,
    shopId,
    bookingId,
    move,
    other,
    balance,
    grant,
    credit,
    customer,
  } = await fixture();
  const date = DateTime.fromJSDate(other.startsAt, {
    zone: other.timezone,
  }).toISODate();
  const preview = await attendanceBackfillOptions(actor, customer.id, date, {
    bookingId,
    entitlementId: credit.id,
  });
  expect(
    preview.options.find((option) => option.id === other.id)?.passes,
  ).toMatchObject([{ id: credit.id, available: 1 }]);
  expect((await balance()).availableUnits).toBe(0);
  const corrected = await correctAttendance(actor, move);
  expect(corrected.bookingId).not.toBe(bookingId);
  expect(await correctAttendance(actor, move)).toEqual(corrected);
  expect(
    (await staffBookingDetail(actor, bookingId)).manualAttendance
      ?.replacementBookingId,
  ).toBe(corrected.bookingId);
  expect(
    (await staffBookingDetail(actor, corrected.bookingId)).booking.sessionId,
  ).toBe(other.id);
  expect(await balance()).toEqual({
    availableUnits: 0,
    reservedUnits: 0,
    consumedUnits: 1,
  });
  const second = await grant();
  await correctAttendance(actor, {
    ...move,
    bookingId: corrected.bookingId,
    entitlementId: second.id,
    idempotencyKey: randomUUID(),
  });
  expect((await balance()).availableUnits).toBe(1);
  expect((await balance(second.id)).consumedUnits).toBe(1);
  expect((await bookingOperationsData(actor)).bookings).toHaveLength(1);
  expect(
    await db.auditLog.count({
      where: { shopId, action: "CASH_CREDITS_GRANTED" },
    }),
  ).toBe(2);
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
  expect(await db.paidBookingResult.count({ where: { shopId } })).toBe(0);
});

test("rejected edits roll back both the void and the restored credit", async () => {
  const { actor, shopId, move, other, request, bookingId, balance } =
    await fixture();
  await expect(
    correctAttendance(actor, { ...move, confirmLaterCredit: undefined }),
  ).rejects.toMatchObject({ code: "LATER_CREDIT_CONFIRMATION" });
  await expect(
    correctAttendance(actor, { ...move, expectedSessionVersion: 2 }),
  ).rejects.toMatchObject({ code: "STALE_SESSION" });
  await expect(
    backfillAttendance(actor, {
      ...request,
      sessionId: other.id,
      expectedSessionVersion: 2,
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "STALE_SESSION" });
  await expect(
    correctAttendance(actor, { ...move, entitlementId: randomUUID() }),
  ).rejects.toMatchObject({ code: "PASS_UNAVAILABLE" });
  await db.booking.create({
    data: {
      shopId,
      sessionId: other.id,
      customerId: request.customerId,
      status: "ATTENDED",
    },
  });
  await expect(correctAttendance(actor, move)).rejects.toMatchObject({
    code: "ALREADY_BOOKED",
  });
  expect((await staffBookingDetail(actor, bookingId)).booking).toMatchObject({
    status: "ATTENDED",
    version: 1,
    voidedAt: null,
  });
  expect(
    await db.entitlementLedgerEntry.count({
      where: { shopId, bookingId, kind: "RESTORE" },
    }),
  ).toBe(0);
  expect((await balance()).consumedUnits).toBe(1);
});

test("reason-only edits preserve the original visit and enforce version, scope and manual-record checks", async () => {
  const { actor, shopId, bookingId, remove, move, past, customer, session } =
    await fixture();
  const change = {
    ...move,
    sessionId: past.id,
    confirmLaterCredit: undefined,
    reason: "Friday afternoon workshop",
  };
  await expect(
    correctAttendance({ ...actor, role: "COACH" }, change),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    voidAttendance({ ...actor, shopId: randomUUID() }, remove),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const ordinary = await db.booking.create({
    data: {
      shopId,
      sessionId: session.id,
      customerId: customer.id,
      status: "ATTENDED",
    },
  });
  await expect(
    voidAttendance(actor, { ...remove, bookingId: ordinary.id }),
  ).rejects.toMatchObject({ code: "NOT_MANUAL_ATTENDANCE" });
  expect(await correctAttendance(actor, change)).toMatchObject({
    bookingId,
    version: 2,
  });
  expect(
    (await staffBookingDetail(actor, bookingId)).manualAttendance?.reason,
  ).toBe(change.reason);
  expect(
    await db.entitlementLedgerEntry.count({ where: { shopId, bookingId } }),
  ).toBe(2);
  await expect(
    voidAttendance(actor, { ...remove, idempotencyKey: randomUUID() }),
  ).rejects.toMatchObject({ code: "STALE_BOOKING" });
  await staffChangeBooking(actor, {
    ...remove,
    action: "CANCEL_WAIVE",
    expectedVersion: 2,
    idempotencyKey: randomUUID(),
  });
  expect(
    (await staffBookingDetail(actor, bookingId)).booking.voidedAt,
  ).toBeInstanceOf(Date);
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
});
