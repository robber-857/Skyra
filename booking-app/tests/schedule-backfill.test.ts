import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { afterAll, beforeAll, expect, test } from "vitest";
import db from "../app/db.server";
import {
  attendanceBackfillOptions,
  backfillAttendance,
} from "../app/services/attendance-backfill.server";
import { bookingWindow } from "../app/services/booking.server";
import { staffChangeBooking } from "../app/services/booking-lifecycle.server";
import { savePass, saveService } from "../app/services/catalog.server";
import {
  eligibleEntitlements,
  entitlementBalance,
  grantEntitlement,
} from "../app/services/entitlements.server";
import { grantCashCredits } from "../app/services/manual-credits.server";
import {
  addSessions,
  copyPreviousWeek,
  scheduleData,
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
  const yesterday = DateTime.now()
    .setZone(f.location.timezone)
    .minus({ days: 1 });
  const input = {
    serviceId: workshop.id,
    coachId: f.coach.id,
    localStart: yesterday.toISODate() + "T10:30",
    weeks: 1,
    requestId: randomUUID(),
    mode: "completed",
  };
  return { ...f, actor, input, yesterday };
}

test("a completed workshop is private and only explicit attendance spends a credit", async () => {
  const { actor, input, shop, customer, yesterday } = await fixture();
  const where = { shopId: shop.id };
  const plan = await savePass(actor, {
    name: "Workshop Pass",
    status: "ACTIVE",
    credits: 5,
    validityDays: 30,
    requestedPriceCents: 10000,
    serviceIds: [input.serviceId],
  });
  const pass = await grantCashCredits(actor, {
    customerId: customer.id,
    target: "PASS_PLAN:" + plan.id,
    units: 5,
    validityDays: 30,
    amount: "100",
    idempotencyKey: randomUUID(),
  });
  const [session] = await addSessions(actor, input);
  const date = yesterday.toISODate()!;
  expect(session).toMatchObject({
    status: "COMPLETED",
    startsAt: yesterday.startOf("day").set({ hour: 10, minute: 30 }).toJSDate(),
    endsAt: yesterday.startOf("day").set({ hour: 12 }).toJSDate(),
  });
  expect(bookingWindow(shop, session, new Date())).toBe("UNAVAILABLE");
  expect(await db.booking.count({ where })).toBe(0);
  expect(await db.bookingNotification.count({ where })).toBe(0);
  expect(await db.entitlementLedgerEntry.count({ where })).toBe(1); // Grant only.
  const nextWeek = yesterday.plus({ weeks: 1 }).toISODate()!;
  await copyPreviousWeek(actor, nextWeek, "skip");
  expect(
    await db.classSession.count({
      where: { ...where, serviceId: input.serviceId },
    }),
  ).toBe(1);

  const { options } = await attendanceBackfillOptions(actor, customer.id, date);
  expect(options).toMatchObject([
    {
      id: session.id,
      name: "DIY Workshop",
      passes: [{ id: pass.id, available: 5, laterCreditAt: null }],
    },
  ]);
  await backfillAttendance(actor, {
    sessionId: session.id,
    customerId: customer.id,
    entitlementId: pass.id,
    reason: "Walk-in attended yesterday",
    idempotencyKey: randomUUID(),
  });
  expect(await entitlementBalance(db, shop.id, pass.id)).toEqual({
    availableUnits: 4,
    reservedUnits: 0,
    consumedUnits: 1,
  });
  const week = await scheduleData(shop.id, date);
  expect(week.sessions.find((s) => s.id === session.id)).toMatchObject({
    status: "COMPLETED",
    enrolled: 1,
  });
  expect(await db.bookingNotification.count({ where })).toBe(0);
});

async function laterCreditFixture(otherService = false) {
  const { actor, customer, service, input, yesterday } = await fixture();
  const [session] = await addSessions(actor, input);
  const credit = await grantCashCredits(actor, {
    customerId: customer.id,
    target: "SERVICE:" + (otherService ? service.id : session.serviceId),
    units: 1,
    validityDays: 30,
    amount: "49",
    idempotencyKey: randomUUID(),
  });
  const request = {
    customerId: customer.id,
    sessionId: session.id,
    entitlementId: credit.id,
    reason: "Workshop paid in person and recorded today",
    idempotencyKey: randomUUID(),
  };
  return { actor, session, credit, request, date: yesterday.toISODate()! };
}

test("today's workshop credit needs separate confirmation and can be restored without changing its validity", async () => {
  const { actor, session, credit, request, date } = await laterCreditFixture();
  const { customerId } = request;
  const { shopId } = actor;
  const balance = () => entitlementBalance(db, shopId, credit.id);
  const visit = {
    shopId,
    customerId,
    serviceId: session.serviceId,
    sessionStartsAt: session.startsAt,
  };
  expect(
    await eligibleEntitlements(db, { ...visit, now: new Date() }),
  ).toHaveLength(0);
  expect(
    await eligibleEntitlements(db, {
      ...visit,
      now: credit.expiresAt!,
      forAttendanceBackfill: true,
    }),
  ).toHaveLength(0);
  const { options } = await attendanceBackfillOptions(actor, customerId, date);
  expect(options[0].passes).toMatchObject([
    {
      id: credit.id,
      available: 1,
      laterCreditAt: credit.startsAt!.toISOString(),
    },
  ]);
  await expect(backfillAttendance(actor, request)).rejects.toMatchObject({
    code: "LATER_CREDIT_CONFIRMATION",
  });
  expect(await db.booking.count({ where: { shopId } })).toBe(0);
  expect((await balance()).availableUnits).toBe(1);

  const confirmed = { ...request, confirmLaterCredit: true };
  const bookingId = await backfillAttendance(actor, confirmed);
  expect(await backfillAttendance(actor, confirmed)).toBe(bookingId);
  await expect(backfillAttendance(actor, request)).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
  });
  const entries = await db.entitlementLedgerEntry.findMany({
    where: { bookingId, entitlementId: credit.id },
    orderBy: { kind: "asc" },
  });
  expect(entries).toMatchObject([
    { kind: "CONSUME", consumedDelta: 1 },
    { kind: "RESERVE", reason: "ATTENDANCE_LATER_CREDIT" },
  ]);
  expect((await balance()).availableUnits).toBe(0);
  expect(
    await db.auditLog.count({
      where: { shopId, action: "CASH_CREDITS_GRANTED" },
    }),
  ).toBe(1);
  expect(await db.paidBookingResult.count({ where: { shopId } })).toBe(0);
  expect(await db.bookingNotification.count({ where: { shopId } })).toBe(0);
  await staffChangeBooking(actor, {
    bookingId,
    expectedVersion: 1,
    action: "CANCEL_WAIVE",
    reason: "Correct workshop attendance",
    idempotencyKey: randomUUID(),
  });
  expect(await balance()).toEqual({
    availableUnits: 1,
    reservedUnits: 0,
    consumedUnits: 0,
  });
  expect(
    await db.entitlement.findUniqueOrThrow({ where: { id: credit.id } }),
  ).toMatchObject({
    startsAt: credit.startsAt,
    expiresAt: credit.expiresAt,
    createdAt: credit.createdAt,
  });
});

test("the ledger checks staff attendance and excludes later Shopify purchases", async () => {
  const { actor, session, credit, request, date } = await laterCreditFixture();
  const { shopId } = actor;
  const { customerId } = request;
  const { entitlement: online } = await grantEntitlement({
    shopId,
    customerId,
    passPlanId: null,
    serviceId: session.serviceId,
    productMappingId: credit.productMappingId,
    sourceOrderGid: "gid://shopify/Order/567",
    sourceLineItemGid: "gid://shopify/LineItem/678",
    startsAt: credit.startsAt,
    expiresAt: credit.expiresAt,
    grantedUnits: 1,
    idempotencyKey: randomUUID(),
  });
  const { options } = await attendanceBackfillOptions(actor, customerId, date);
  expect(options[0].passes.map((p) => p.id)).toEqual([credit.id]);
  await expect(
    backfillAttendance(actor, {
      ...request,
      entitlementId: online.id,
      confirmLaterCredit: true,
    }),
  ).rejects.toMatchObject({ code: "PASS_UNAVAILABLE" });

  const booking = await db.booking.create({
    data: { shopId, customerId, sessionId: session.id, status: "ATTENDED" },
  });
  // Even a marked reservation cannot use the exception without a staff backfill.
  for (const reason of ["BOOKING_CONFIRMED", "ATTENDANCE_LATER_CREDIT"]) {
    await expect(
      db.entitlementLedgerEntry.create({
        data: {
          shopId,
          entitlementId: credit.id,
          bookingId: booking.id,
          reason,
          kind: "RESERVE",
          availableDelta: -1,
          reservedDelta: 1,
          consumedDelta: 0,
          reservationKey: randomUUID(),
          idempotencyKey: randomUUID(),
        },
      }),
    ).rejects.toThrow(
      /not active for the class|requires eligible recorded attendance/,
    );
  }
  expect((await entitlementBalance(db, shopId, credit.id)).availableUnits).toBe(
    1,
  );
});

test.each(["EXPIRED", "REVOKED", "other service", "other client"])(
  "confirmation cannot spend a later credit for %s",
  async (scenario) => {
    const { actor, credit, request, date } = await laterCreditFixture(
      scenario === "other service",
    );
    const { shopId } = actor;
    if (scenario === "EXPIRED" || scenario === "REVOKED")
      await db.entitlement.update({
        where: { id: credit.id },
        data: { status: scenario },
      });
    if (scenario === "other client") {
      const other = await db.customerProfile.create({
        data: { shopId, shopifyCustomerGid: "gid://shopify/Customer/456" },
      });
      request.customerId = other.id;
    }
    const { options } = await attendanceBackfillOptions(
      actor,
      request.customerId,
      date,
    );
    expect(options[0].passes).toHaveLength(0);
    await expect(
      backfillAttendance(actor, { ...request, confirmLaterCredit: true }),
    ).rejects.toMatchObject({
      code: "PASS_UNAVAILABLE",
    });
    expect(await db.booking.count({ where: { shopId } })).toBe(0);
    expect(await db.entitlementLedgerEntry.count({ where: { shopId } })).toBe(
      1,
    );
  },
);

test("past sessions require staff, explicit completion, one occurrence and an elapsed duration", async () => {
  const { actor, input, location } = await fixture();
  await expect(
    addSessions({ ...actor, role: "COACH" }, input),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    addSessions(actor, { ...input, mode: undefined }),
  ).rejects.toMatchObject({
    code: "PAST_SESSION",
  });
  await expect(
    addSessions(actor, { ...input, weeks: 4 }),
  ).rejects.toMatchObject({
    code: "BACKFILL_REPEAT",
  });
  // UTC keeps the in-progress time unambiguous during the Sydney DST change.
  await db.location.update({
    where: { id: location.id },
    data: { timezone: "UTC" },
  });
  for (const minutes of [-30, 60]) {
    const localStart = DateTime.utc()
      .plus({ minutes })
      .toFormat("yyyy-MM-dd'T'HH:mm");
    await expect(
      addSessions(actor, { ...input, localStart }),
    ).rejects.toMatchObject({
      code: "CLASS_NOT_ENDED",
    });
  }
  expect(
    await db.classSession.count({ where: { serviceId: input.serviceId } }),
  ).toBe(0);
});

test("retries write one audit entry, changed requests and overlapping backfills are rejected", async () => {
  const { actor, input, yesterday } = await fixture();
  const [[session], [retry]] = await Promise.all([
    addSessions(actor, input),
    addSessions(actor, input),
  ]);
  expect(retry.id).toBe(session.id);
  expect(
    await db.auditLog.count({
      where: {
        entityId: session.id,
        action: "SESSION_BACKFILLED",
        actorId: actor.actorId,
      },
    }),
  ).toBe(1);
  const overlap = { ...input, localStart: yesterday.toISODate() + "T11:00" };
  await expect(addSessions(actor, overlap)).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
  });
  await expect(
    addSessions(actor, { ...overlap, requestId: randomUUID() }),
  ).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  expect(
    await db.classSession.count({ where: { serviceId: input.serviceId } }),
  ).toBe(1);
});
