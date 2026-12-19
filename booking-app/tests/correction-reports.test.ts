import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import db from "../app/db.server";
import { reportCsv } from "../app/lib/report-exports.server";
import { bookingReports } from "../app/services/booking-reports.server";
import { paidFixture } from "./paid-fixture";

beforeAll(() => {
  if (new URL(process.env.DATABASE_URL!).pathname !== "/skyra_booking_test")
    throw Error("Dedicated test database required");
});
afterAll(() => db.$disconnect());

const paidAt = new Date("2024-07-31T14:30:00Z"); // 1 August in Sydney
const correctedAt = new Date("2024-08-02T00:00:00Z");
const range = { range: "custom", from: "2024-08-01", to: "2024-08-01" };

// Use dated inserts because both audit and credit ledgers are append-only.
async function fixture() {
  const f = await paidFixture("DROP_IN", true);
  const shopId = f.shop.id;
  const actor = { shopId, actorId: "REPORT_TEST", role: "ADMIN" as const };
  const grant = async (customerId: string, transfer = false) => {
    const createdAt = transfer ? correctedAt : paidAt;
    const e = await db.entitlement.create({
      data: {
        shopId,
        customerId,
        serviceId: f.service.id,
        productMappingId: f.mapping.id,
        sourceSystem: "MANUAL_CASH",
        externalKey: randomUUID(),
        startsAt: createdAt,
        expiresAt: new Date("2099-08-01T00:00:00Z"),
        grantedUnits: 2,
        createdAt,
      },
    });
    await db.auditLog.create({
      data: {
        shopId,
        entityId: e.id,
        actorId: actor.actorId,
        action: "CASH_CREDITS_GRANTED",
        after: {
          amount: "100.00",
          units: 2,
          ...(transfer ? { originalRecordedAt: paidAt.toISOString() } : {}),
        },
        createdAt,
      },
    });
    await db.entitlementLedgerEntry.create({
      data: {
        shopId,
        entitlementId: e.id,
        kind: "GRANT",
        availableDelta: 2,
        consumedDelta: 0,
        reservedDelta: 0,
        idempotencyKey: randomUUID(),
        createdAt,
      },
    });
    return e.id;
  };
  return { ...f, shopId, actor, grant, id: await grant(f.customer.id) };
}

test("cash corrections replace terms once on the receipt date and preserve the ordinary usage cutoff", async () => {
  const { actor, shopId, id } = await fixture();
  const edit = {
    shopId,
    actorId: actor.actorId,
    entityId: id,
    action: "CASH_CREDITS_EDITED",
  };
  await db.auditLog.createMany({
    data: [
      { ...edit, after: { units: 4, amount: "160" }, createdAt: correctedAt },
      {
        ...edit,
        after: { units: 3, amount: "135.75" },
        createdAt: new Date("2024-08-03T00:00:00Z"),
      },
      {
        ...edit,
        shopId: (await paidFixture()).shop.id,
        after: { units: 1, amount: "1" },
        createdAt: new Date("2024-08-04T00:00:00Z"),
      },
    ],
  });
  for (const [prefix, delta] of [
    ["cash-correction:", 2],
    ["cash-correction:", -1],
    ["ordinary:", 3],
  ] as const) {
    await db.entitlementLedgerEntry.create({
      data: {
        shopId,
        entitlementId: id,
        kind: "ADJUST",
        availableDelta: delta,
        consumedDelta: 0,
        reservedDelta: 0,
        reason: "Test adjustment",
        idempotencyKey: prefix + randomUUID(),
        createdAt: correctedAt,
      },
    });
  }
  const report = await bookingReports(actor, range);
  expect(report.purchases).toEqual({ count: 1, valueCents: 13575 });
  expect(report.spending.rows).toMatchObject([
    {
      purchaseCount: 1,
      totalSpendCents: 13575,
      lastPurchase: paidAt.toISOString(),
    },
  ]);
  expect(report.purchaseUsage.rows).toMatchObject([
    {
      purchased: 3,
      used: 0,
      remaining: 3,
      amountCents: 13575,
      unitPriceCents: 4525,
    },
  ]);
  expect(report.unused.available).toBe(6);
  expect(report.unusedPasses.rows[0]).toMatchObject({
    purchased: 3,
    available: 6,
  });
  expect(reportCsv(report, "spending")).toContain('"135.75"');
  expect(reportCsv(report, "purchases")).toContain(
    '"135.75","3","0","3","45.25"',
  );
});

test("an unused transfer retains the original sale day and deleting it removes all report and CSV rows", async () => {
  const { actor, shopId, id, grant, customer } = await fixture();
  const recipient = await db.customerProfile.create({
    data: { shopId, shopifyCustomerGid: "gid://shopify/Customer/456" },
  });
  const voidGrant = (id: string) =>
    db.entitlement.update({
      where: { id },
      data: { status: "REVOKED", voidedAt: correctedAt },
    });
  await voidGrant(id);
  const replacement = await grant(recipient.id, true);
  await db.auditLog.create({
    data: {
      shopId,
      entityId: replacement,
      actorId: actor.actorId,
      action: "CASH_CREDITS_EDITED",
      after: { units: 2, amount: "85.50" },
      createdAt: new Date("2024-08-03T00:00:00Z"),
    },
  });
  const report = await bookingReports(actor, range);
  expect(report.purchases).toEqual({ count: 1, valueCents: 8550 });
  expect(report.spending.rows).toMatchObject([
    { customerId: recipient.id, lastPurchase: paidAt.toISOString() },
  ]);
  expect(report.purchaseUsage.rows).toMatchObject([
    {
      purchaseId: replacement,
      purchasedAt: paidAt.toISOString(),
      amountCents: 8550,
      remaining: 2,
    },
  ]);
  expect(report.unusedPasses.rows).toMatchObject([
    { entitlementId: replacement },
  ]);
  const old = await bookingReports(actor, { ...range, customer: customer.id });
  expect(old.purchaseUsage.rows).toEqual([]);
  const later = await bookingReports(actor, {
    range: "custom",
    from: "2024-08-02",
    to: "2024-08-03",
  });
  expect(later.purchases.count).toBe(0);
  expect(later.purchaseUsage.rows).toEqual([]);
  await voidGrant(replacement);
  const cleared = await bookingReports(actor, range);
  expect(cleared.purchases).toEqual({ count: 0, valueCents: 0 });
  expect(cleared.unused.available).toBe(0);
  for (const kind of ["purchases", "spending", "unused"] as const)
    expect(reportCsv(cleared, kind).split("\r\n")).toHaveLength(1);
});

test("deleting past attendance clears its earlier usage without hiding ordinary cancellations", async () => {
  const { actor, shopId, id, session, customer } = await fixture();
  const startsAt = new Date("2024-08-01T01:00:00Z");
  const endsAt = new Date("2024-08-01T02:00:00Z");
  await db.classSession.update({
    where: { id: session.id },
    data: { startsAt, endsAt, busyStartsAt: startsAt, busyEndsAt: endsAt },
  });
  const data = { shopId, customerId: customer.id, sessionId: session.id };
  await db.booking.create({ data: { ...data, status: "CANCELLED" } });
  const attendance = await db.booking.create({
    data: { ...data, status: "ATTENDED" },
  });
  const entry = {
    shopId,
    bookingId: attendance.id,
    entitlementId: id,
    reservationKey: randomUUID(),
    reason: "Test attendance",
  };
  for (const [
    kind,
    availableDelta,
    reservedDelta,
    consumedDelta,
    createdAt,
  ] of [
    ["RESERVE", -1, 1, 0, endsAt],
    ["CONSUME", 0, -1, 1, endsAt],
    ["RESTORE", 1, 0, -1, correctedAt],
  ] as const) {
    await db.entitlementLedgerEntry.create({
      data: {
        ...entry,
        kind,
        availableDelta,
        reservedDelta,
        consumedDelta,
        createdAt,
        idempotencyKey: randomUUID(),
      },
    });
  }
  const before = await bookingReports(actor, range);
  expect(before.counts).toEqual({ ATTENDED: 1, CANCELLED: 1 });
  expect(before.purchaseUsage.rows[0]).toMatchObject({ used: 1, remaining: 1 });
  await db.booking.update({
    where: { id: attendance.id },
    data: { status: "CANCELLED", voidedAt: correctedAt },
  });
  const after = await bookingReports(actor, range);
  expect(after.counts).toEqual({ CANCELLED: 1 });
  expect(after.purchaseUsage.rows[0]).toMatchObject({
    used: 0,
    remaining: 2,
    reserved: 0,
  });
  await db.classSession.update({
    where: { id: session.id },
    data: { status: "CANCELLED", voidedAt: correctedAt },
  });
  const deleted = await bookingReports(actor, range);
  expect(deleted.sessionCount).toBe(0);
  expect(deleted.counts).toEqual({});
});
