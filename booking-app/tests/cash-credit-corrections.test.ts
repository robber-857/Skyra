import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import db from "../app/db.server";
import { adminClientDetail } from "../app/services/admin-clients.server";
import { bookingReports } from "../app/services/booking-reports.server";
import {
  cashCreditDetails,
  correctCashCredit,
} from "../app/services/cash-credit-corrections.server";
import {
  adjustEntitlement,
  consumeEntitlementReservation,
  entitlementBalance,
} from "../app/services/entitlements.server";
import { grantCashCredits } from "../app/services/manual-credits.server";
import { bookClientIntoSession } from "../app/services/staff-booking.server";
import { paidFixture } from "./paid-fixture";

beforeAll(() => {
  if (new URL(process.env.DATABASE_URL!).pathname !== "/skyra_booking_test")
    throw Error("Dedicated test database required");
});
afterAll(() => db.$disconnect());

type Credit = Awaited<ReturnType<typeof cashCreditDetails>>;

function remove(credit: Credit) {
  return {
    customerId: credit.customerId,
    entitlementId: credit.id,
    expectedRevision: credit.revision,
    expectedAvailable: credit.availableUnits,
    expectedReserved: credit.reservedUnits,
    expectedUsed: credit.consumedUnits,
    correctionReason: "Wrong receipt",
    idempotencyKey: randomUUID(),
    intent: "delete",
  };
}

function edit(credit: Credit) {
  return {
    ...remove(credit),
    intent: "edit",
    newCustomerId: credit.customerId,
    target: credit.target,
    validityDays: credit.validityDays,
    units: credit.units,
    amount: credit.amount,
    reason: credit.reason,
  };
}

async function fixture(kind: "DROP_IN" | "NEW_PASS" = "DROP_IN") {
  const f = await paidFixture(kind, true);
  const shopId = f.shop.id;
  const actor = { shopId, actorId: randomUUID(), role: "ADMIN" as const };
  const grant = await grantCashCredits(actor, {
    customerId: f.customer.id,
    target:
      kind === "DROP_IN" ? "SERVICE:" + f.service.id : "PASS_PLAN:" + f.plan.id,
    validityDays: 14,
    units: 3,
    amount: "144.00",
    reason: "Original receipt",
    idempotencyKey: randomUUID(),
  });
  const ids = { customerId: f.customer.id, entitlementId: grant.id };
  const original = await cashCreditDetails(actor, ids);
  const other = await db.customerProfile.create({
    data: { shopId, shopifyCustomerGid: "gid://shopify/Customer/999" },
  });
  return { ...f, other, shopId, actor, grant, ids, original };
}

test.each(["DROP_IN", "NEW_PASS"] as const)(
  "%s cash edits and deletion apply once to client balances, receipts and reports",
  async (kind) => {
    const { actor, grant, ids, original, shopId } = await fixture(kind);
    const change = {
      ...edit(original),
      units: 2,
      amount: "90.50",
      reason: "Final receipt",
    };
    const retries = await Promise.all([
      correctCashCredit(actor, change),
      correctCashCredit(actor, change),
    ]);
    expect(retries).toEqual([ids, ids]);
    await expect(
      correctCashCredit(actor, { ...change, amount: "1" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(
      correctCashCredit(actor, remove(original)),
    ).rejects.toMatchObject({ code: "STALE_CREDIT" });
    const updated = await cashCreditDetails(actor, ids);
    expect(updated).toMatchObject({
      id: grant.id,
      units: 2,
      availableUnits: 2,
      recordedAt: original.recordedAt,
      expiresAt: original.expiresAt,
      amount: change.amount,
      reason: change.reason,
    });
    expect(updated.revision).toBeGreaterThan(original.revision);
    const profile = await adminClientDetail(actor, ids.customerId);
    expect(profile.passes).toMatchObject([
      {
        id: grant.id,
        granted: 2,
        available: 2,
        remaining: 2,
        cashAmount: change.amount,
        cashReason: change.reason,
        cashRecordedAt: original.recordedAt,
      },
    ]);
    const report = await bookingReports(actor, {});
    expect(report.purchases).toEqual({ count: 1, valueCents: 9050 });
    expect(report.spending.passRevenueCents).toBe(
      kind === "NEW_PASS" ? 9050 : 0,
    );
    expect(report.purchaseUsage.rows).toMatchObject([
      {
        purchaseId: grant.id,
        purchasedAt: original.recordedAt,
        purchased: 2,
        remaining: 2,
        amountCents: 9050,
      },
    ]);
    expect(report.unusedPasses.rows).toMatchObject([
      { purchased: 2, remaining: 2 },
    ]);
    const deletion = remove(updated);
    expect(await correctCashCredit(actor, deletion)).toEqual(ids);
    expect(await correctCashCredit(actor, deletion)).toEqual(ids);
    await expect(cashCreditDetails(actor, ids)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect((await adminClientDetail(actor, ids.customerId)).passes).toEqual([]);
    const cleared = await bookingReports(actor, {});
    expect(cleared.purchases).toEqual({ count: 0, valueCents: 0 });
    expect(cleared.unusedPasses.rows).toEqual([]);
    expect(cleared.purchaseUsage.rows).toEqual([]);
    expect(
      await db.entitlement.findUnique({ where: { id: grant.id } }),
    ).toMatchObject({
      status: "REVOKED",
      voidedAt: expect.any(Date),
      grantedUnits: 3,
    });
    const ledger = await db.entitlementLedgerEntry.findMany({
      where: { shopId, entitlementId: grant.id },
      select: { kind: true, availableDelta: true },
      orderBy: { createdAt: "asc" },
    });
    expect(ledger).toEqual([
      { kind: "GRANT", availableDelta: 3 },
      { kind: "ADJUST", availableDelta: -1 },
      { kind: "REVOKE", availableDelta: -2 },
    ]);
    const logs = await db.auditLog.findMany({
      where: { shopId, entityId: grant.id },
      orderBy: { createdAt: "asc" },
    });
    expect(logs).toMatchObject([
      { action: "CASH_CREDITS_GRANTED", after: { amount: original.amount } },
      { action: "CASH_CREDITS_EDITED", after: { amount: change.amount } },
      {
        action: "CASH_CREDITS_VOIDED",
        after: { correctionReason: deletion.correctionReason },
      },
    ]);
  },
);

test("staff permissions, tenant, customer and revision guards reject unrelated or stale edits", async () => {
  const { actor, ids, original, other } = await fixture();
  const foreign = await fixture();
  const coach = { ...actor, role: "COACH" as const };
  await expect(cashCreditDetails(coach, ids)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    correctCashCredit(coach, remove(original)),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(cashCreditDetails(foreign.actor, ids)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    correctCashCredit(foreign.actor, remove(original)),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    correctCashCredit(actor, { ...remove(original), customerId: other.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    correctCashCredit(actor, {
      ...edit(original),
      newCustomerId: foreign.customer.id,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    correctCashCredit(actor, {
      ...edit(original),
      target: foreign.original.target,
    }),
  ).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
  expect(await cashCreditDetails(foreign.actor, foreign.ids)).toEqual(
    foreign.original,
  );
  expect(await cashCreditDetails(actor, ids)).toEqual(original);
  expect((await adminClientDetail(actor, other.id)).passes).toEqual([]);
  await expect(correctCashCredit(actor, edit(original))).rejects.toMatchObject({
    code: "NO_CHANGE",
  });
  await correctCashCredit(actor, {
    ...edit(original),
    reason: "Correct receipt only",
  });
  await expect(
    correctCashCredit(actor, remove(original)),
  ).rejects.toMatchObject({ code: "STALE_CREDIT" });
  expect((await cashCreditDetails(actor, ids)).availableUnits).toBe(
    original.units,
  );
});

test("reserved or used credits block deletion and transfers, even if other units are free", async () => {
  const { actor, ids, shopId, original, session, other } = await fixture();
  const bookingId = await bookClientIntoSession(actor, {
    ...ids,
    sessionId: session.id,
    reason: "Staff reservation",
    idempotencyKey: randomUUID(),
  });
  await expect(
    correctCashCredit(actor, remove(original)),
  ).rejects.toMatchObject({ code: "STALE_CREDIT" });
  const checkBlocked = async (reservedUnits: number, consumedUnits: number) => {
    const details = await cashCreditDetails(actor, ids);
    expect(details).toMatchObject({
      linked: true,
      bookings: [{ id: bookingId }],
      reservedUnits,
      consumedUnits,
      availableUnits: 2,
    });
    await expect(
      correctCashCredit(actor, remove(details)),
    ).rejects.toMatchObject({ code: "CREDIT_IN_USE" });
    await expect(
      correctCashCredit(actor, { ...edit(details), newCustomerId: other.id }),
    ).rejects.toMatchObject({ code: "CREDIT_IN_USE" });
    expect(await cashCreditDetails(actor, ids)).toEqual(details);
  };
  await checkBlocked(1, 0);
  const reserved = await db.entitlementLedgerEntry.findFirstOrThrow({
    where: { shopId, bookingId, kind: "RESERVE" },
  });
  await db.$transaction(async (tx) => {
    await consumeEntitlementReservation(tx, {
      shopId,
      bookingId,
      entitlementId: ids.entitlementId,
      reservationKey: reserved.reservationKey!,
      idempotencyKey: randomUUID(),
    });
    await tx.booking.update({
      where: { id: bookingId },
      data: { status: "ATTENDED" },
    });
  });
  await checkBlocked(0, 1);
  expect((await adminClientDetail(actor, other.id)).passes).toEqual([]);
});

test("transfer preserves the original receipt and validity dates, and rolls back an inactive target", async () => {
  const { actor, ids, shopId, original, grant, other, plan } = await fixture();
  await db.productMapping.create({
    data: { shopId, ownerType: "PASS_PLAN", ownerId: plan.id },
  });
  await db.passPlan.update({
    where: { id: plan.id },
    data: { status: "INACTIVE" },
  });
  await expect(
    correctCashCredit(actor, {
      ...edit(original),
      target: "PASS_PLAN:" + plan.id,
    }),
  ).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
  expect(await cashCreditDetails(actor, ids)).toEqual(original);
  const transfer = {
    ...edit(original),
    newCustomerId: other.id,
    validityDays: 120,
  };
  const result = await correctCashCredit(actor, transfer);
  expect(await correctCashCredit(actor, transfer)).toEqual(result);
  expect(result.entitlementId).not.toBe(grant.id);
  expect(result.customerId).toBe(other.id);
  expect(await cashCreditDetails(actor, result)).toMatchObject({
    recordedAt: original.recordedAt,
    validityDays: 14,
    expiresAt: original.expiresAt,
    amount: original.amount,
    availableUnits: original.availableUnits,
  });
  expect((await adminClientDetail(actor, ids.customerId)).passes).toEqual([]);
  expect((await adminClientDetail(actor, other.id)).passes).toMatchObject([
    {
      id: result.entitlementId,
      startsAt: grant.startsAt!.toISOString(),
      expiresAt: original.expiresAt,
    },
  ]);
  const report = await bookingReports(actor, {});
  expect(report.purchases).toEqual({ count: 1, valueCents: 14400 });
  expect(report.purchaseUsage.rows).toMatchObject([
    {
      customerId: other.id,
      purchasedAt: original.recordedAt,
      purchased: 3,
      remaining: 3,
    },
  ]);
});

test("negative adjustments stay distinct from the purchased quantity and cannot produce a negative balance", async () => {
  const { actor, ids, shopId, other } = await fixture();
  const prior = await db.$transaction((tx) =>
    adjustEntitlement(tx, {
      shopId,
      entitlementId: ids.entitlementId,
      units: -2,
      reason: "Prior balance adjustment",
      idempotencyKey: randomUUID(),
    }),
  );
  const current = await cashCreditDetails(actor, ids);
  expect(current).toMatchObject({ units: 3, availableUnits: 1 });
  for (const newCustomerId of [ids.customerId, other.id]) {
    await expect(
      correctCashCredit(actor, { ...edit(current), units: 1, newCustomerId }),
    ).rejects.toMatchObject({ code: "INVALID_BALANCE" });
  }
  expect(await db.entitlement.count({ where: { shopId } })).toBe(1);
  expect(await cashCreditDetails(actor, ids)).toEqual(current);
  const moved = await correctCashCredit(actor, {
    ...edit(current),
    units: 4,
    newCustomerId: other.id,
  });
  expect(await cashCreditDetails(actor, moved)).toMatchObject({
    units: 4,
    availableUnits: 2,
  });
  const carried = await db.entitlementLedgerEntry.findMany({
    where: { shopId, entitlementId: moved.entitlementId, kind: "ADJUST" },
  });
  expect(carried).toMatchObject([
    { availableDelta: -2, createdAt: prior.entry.createdAt },
  ]);
  expect(await entitlementBalance(db, shopId, ids.entitlementId)).toMatchObject(
    { availableUnits: 0 },
  );
});
