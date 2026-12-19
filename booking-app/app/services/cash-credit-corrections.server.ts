import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import db from "../db.server";
import { DomainError } from "../lib/errors.server";
import { requireOperations, type Actor } from "./authorization";
import { databaseNow } from "./booking.server";
import { recordedCashTerms } from "./cash-terms.server";
import { audit, lockShop } from "./catalog.server";
import { clientName } from "./client-identity";
import {
  adjustEntitlement,
  entitlementBalance,
  revokeEntitlement,
} from "./entitlements.server";
import { cashGrantSchema, issueCashCredits } from "./manual-credits.server";

const ids = z
  .object({ customerId: z.string().uuid(), entitlementId: z.string().uuid() })
  .strict();
const count = z.preprocess(
  (v) => (v === null || v === "" ? undefined : v),
  z.coerce.number().int().nonnegative(),
);
const base = ids.extend({
  expectedRevision: count,
  expectedAvailable: count,
  expectedReserved: count,
  expectedUsed: count,
  correctionReason: z
    .string()
    .trim()
    .min(1, "Enter a reason for this correction.")
    .max(500),
  idempotencyKey: z.string().uuid(),
});
const correction = z.discriminatedUnion("intent", [
  base.extend({ intent: z.literal("delete") }),
  base.extend({
    intent: z.literal("edit"),
    newCustomerId: z.string().uuid(),
    ...cashGrantSchema.pick({
      target: true,
      amount: true,
      units: true,
      reason: true,
      validityDays: true,
    }).shape,
  }),
]);

async function loadPayment(
  tx: Prisma.TransactionClient,
  shopId: string,
  input: z.infer<typeof ids>,
) {
  const entry = await tx.entitlement.findFirst({
    where: {
      shopId,
      id: input.entitlementId,
      customerId: input.customerId,
      sourceSystem: "MANUAL_CASH",
      voidedAt: null,
      sourceOrderGid: null,
      sourceLineItemGid: null,
      status: { in: ["ACTIVE", "EXPIRED"] },
    },
    include: {
      customer: {
        select: { preferredName: true, shopifyName: true, email: true },
      },
      service: { select: { name: true } },
      passPlan: { select: { name: true } },
    },
  });
  const terms =
    entry && (await recordedCashTerms(tx, shopId, [entry.id])).get(entry.id);
  if (!entry || !terms)
    throw new DomainError(
      "NOT_FOUND",
      "This cash payment is no longer available. Refresh the client profile.",
      404,
    );
  const balance = await entitlementBalance(tx, shopId, entry.id);
  return {
    entry,
    terms,
    balance,
    target: entry.serviceId
      ? "SERVICE:" + entry.serviceId
      : "PASS_PLAN:" + entry.passPlanId,
  };
}

export async function cashCreditDetails(actor: Actor, raw: unknown) {
  requireOperations(actor);
  const input = ids.parse(raw),
    shopId = actor.shopId;
  return db.$transaction(
    async (tx) => {
      const { entry, terms, balance, target } = await loadPayment(
        tx,
        shopId,
        input,
      );
      const linked = balance.consumedUnits > 0 || balance.reservedUnits > 0;
      const bookings = linked
        ? await tx.booking.findMany({
            where: {
              shopId,
              customerId: entry.customerId,
              voidedAt: null,
              status: { not: "CANCELLED" },
              entitlementLedgerEntries: {
                some: { shopId, entitlementId: entry.id, kind: "RESERVE" },
              },
            },
            select: {
              id: true,
              status: true,
              session: {
                select: {
                  startsAt: true,
                  timezone: true,
                  service: { select: { name: true } },
                },
              },
            },
            orderBy: { session: { startsAt: "desc" } },
          })
        : [];
      return {
        ...terms,
        ...balance,
        linked,
        target,
        id: entry.id,
        revision: entry.revision,
        customerId: entry.customerId,
        name: clientName(entry.customer),
        email: entry.customer.email,
        className:
          entry.service?.name ?? entry.passPlan?.name ?? "Class credit",
        validityDays: entry.serviceId ? (entry.validityDays ?? 30) : 30,
        expiresAt: entry.expiresAt?.toISOString() ?? null,
        timezone: entry.activationTimezone,
        bookings: bookings.map((b) => ({
          id: b.id,
          status: b.status,
          name: b.session.service.name,
          startsAt: b.session.startsAt.toISOString(),
          timezone: b.session.timezone,
        })),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function correctCashCredit(actor: Actor, raw: unknown) {
  requireOperations(actor);
  const input = correction.parse(raw),
    shopId = actor.shopId;
  return db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const shop = await tx.shop.findFirst({
      where: { id: shopId, status: "ACTIVE" },
    });
    if (!shop) throw new DomainError("NOT_FOUND", "Studio not found.", 404);
    const request = { ...input, actorId: actor.actorId };
    const prior = await tx.auditLog.findFirst({
      where: {
        shopId,
        entityId: input.idempotencyKey,
        action: "CASH_CORRECTION_SAVED",
      },
    });
    if (prior) {
      const saved = prior.after as {
        request: unknown;
        result: { customerId: string; entitlementId: string };
      };
      if (!isDeepStrictEqual(request, saved.request))
        throw new DomainError(
          "IDEMPOTENCY_CONFLICT",
          "This correction was already submitted. Refresh before trying again.",
          409,
        );
      return saved.result;
    }
    await tx.$queryRaw`SELECT id FROM "Entitlement" WHERE "shopId"=${shopId}::uuid AND "customerId"=${input.customerId}::uuid AND id=${input.entitlementId}::uuid FOR UPDATE`;
    const { entry, terms, balance, target } = await loadPayment(
      tx,
      shopId,
      input,
    );
    const { availableUnits, reservedUnits, consumedUnits } = balance;
    if (
      entry.revision !== input.expectedRevision ||
      availableUnits !== input.expectedAvailable ||
      reservedUnits !== input.expectedReserved ||
      consumedUnits !== input.expectedUsed
    )
      throw new DomainError(
        "STALE_CREDIT",
        "The payment or balance has changed. Reload and check it before saving.",
        409,
      );

    const before = {
      ...terms,
      ...balance,
      target,
      customerId: entry.customerId,
      expiresAt: entry.expiresAt,
    };
    const operation = {
      shopId,
      entitlementId: entry.id,
      reason: input.correctionReason,
      idempotencyKey: "cash-correction:" + input.idempotencyKey,
    };
    let result = { customerId: entry.customerId, entitlementId: entry.id };
    if (
      input.intent === "delete" ||
      input.target !== target ||
      input.newCustomerId !== entry.customerId
    ) {
      if (reservedUnits || consumedUnits)
        throw new DomainError(
          "CREDIT_IN_USE",
          "Delete the linked attendance to return its credit or release the reservation first. Then reload this payment.",
          409,
        );
      if (input.intent === "edit") {
        if (entry.status !== "ACTIVE")
          throw new DomainError(
            "CLOSED_CREDIT",
            "An expired balance cannot be transferred.",
          );
        const keepDates =
          target === input.target ||
          (entry.serviceId && input.target.startsWith("SERVICE:"));
        const replacement = await issueCashCredits(
          tx,
          actor,
          {
            customerId: input.newCustomerId,
            target: input.target,
            amount: input.amount,
            reason: input.reason,
            units: input.units,
            validityDays:
              keepDates && entry.serviceId
                ? (entry.validityDays ?? 30)
                : input.validityDays,
            idempotencyKey: randomUUID(),
          },
          {
            originalRecordedAt: terms.recordedAt,
            replacesId: entry.id,
            startsAt: keepDates ? entry.startsAt : null,
            expiresAt: keepDates ? entry.expiresAt : null,
          },
        );
        // Keep any separate balance adjustments distinct from the purchased quantity.
        const adjusted = availableUnits - terms.units;
        if (input.units + adjusted < 0)
          throw new DomainError(
            "INVALID_BALANCE",
            "The adjusted balance cannot be negative.",
          );
        const adjustments = await tx.entitlementLedgerEntry.findMany({
          where: {
            shopId,
            entitlementId: entry.id,
            kind: "ADJUST",
            NOT: { idempotencyKey: { startsWith: "cash-correction:" } },
          },
          orderBy: { availableDelta: "desc" },
        });
        if (
          adjustments.reduce((total, a) => total + a.availableDelta, 0) !==
          adjusted
        )
          throw new DomainError(
            "CREDIT_HISTORY",
            "Review this credit history before transferring its balance.",
          );
        for (const adjustment of adjustments) {
          await tx.entitlementLedgerEntry.create({
            data: {
              shopId,
              entitlementId: replacement.id,
              kind: "ADJUST",
              availableDelta: adjustment.availableDelta,
              reservedDelta: 0,
              consumedDelta: 0,
              reason: adjustment.reason,
              createdAt: adjustment.createdAt,
              idempotencyKey: "cash-transfer-adjustment:" + adjustment.id,
            },
          });
        }
        result = {
          customerId: replacement.customerId,
          entitlementId: replacement.id,
        };
      }
      await revokeEntitlement(tx, operation);
      await tx.entitlement.update({
        where: { id: entry.id },
        data: { voidedAt: await databaseNow(tx) },
      });
      await audit(tx, actor, "CASH_CREDITS_VOIDED", entry.id, before, {
        correctionReason: input.correctionReason,
        replacementId: input.intent === "edit" ? result.entitlementId : null,
      });
    } else {
      const delta = input.units - terms.units;
      if (
        !delta &&
        Number(input.amount) === Number(terms.amount) &&
        input.reason === terms.reason
      )
        throw new DomainError(
          "NO_CHANGE",
          "Change the client, class, credits, amount or receipt before saving.",
        );
      if (
        delta &&
        (entry.status !== "ACTIVE" ||
          availableUnits + delta < 0 ||
          input.units < consumedUnits + reservedUnits)
      )
        throw new DomainError(
          "INVALID_BALANCE",
          "The new quantity must cover all used and reserved credits. Return any incorrect attendance first.",
        );
      if (delta) await adjustEntitlement(tx, { ...operation, units: delta });
      await tx.entitlement.update({
        where: { id: entry.id },
        data: { revision: { increment: 1 } },
      });
      await audit(tx, actor, "CASH_CREDITS_EDITED", entry.id, before, {
        amount: input.amount,
        units: input.units,
        reason: input.reason,
        correctionReason: input.correctionReason,
        customerId: entry.customerId,
        target,
        originalRecordedAt: terms.recordedAt,
      });
    }
    await audit(
      tx,
      actor,
      "CASH_CORRECTION_SAVED",
      input.idempotencyKey,
      null,
      { request, result },
    );
    return result;
  });
}
