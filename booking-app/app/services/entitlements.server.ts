import { passActivationWindow } from "./pass-activation.server";
import { Prisma, type EntitlementLedgerEntry } from "@prisma/client";
import db from "../db.server";
import { DomainError } from "../lib/errors.server";

type Tx = Prisma.TransactionClient;
type LedgerKind =
  | "RESTORE"
  | "GRANT"
  | "RESERVE"
  | "CONSUME"
  | "RELEASE"
  | "ADJUST"
  | "EXPIRE"
  | "REVOKE";

export type EntitlementBalance = {
  availableUnits: number;
  reservedUnits: number;
  consumedUnits: number;
};

function fail(code: string, message: string, status = 409): never {
  throw new DomainError(code, message, status);
}

async function lockEntitlement(tx: Tx, shopId: string, entitlementId: string) {
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
    'SELECT id FROM "Entitlement" WHERE "shopId" = $1::uuid AND id = $2::uuid FOR UPDATE',
    shopId,
    entitlementId,
  );
  if (!rows.length)
    fail("ENTITLEMENT_NOT_FOUND", "Pass entitlement not found.", 404);
}

export async function entitlementBalance(
  tx: Tx,
  shopId: string,
  entitlementId: string,
): Promise<EntitlementBalance> {
  const sums = await tx.entitlementLedgerEntry.aggregate({
    where: { shopId, entitlementId },
    _sum: {
      availableDelta: true,
      reservedDelta: true,
      consumedDelta: true,
    },
  });
  return {
    availableUnits: sums._sum.availableDelta || 0,
    reservedUnits: sums._sum.reservedDelta || 0,
    consumedUnits: sums._sum.consumedDelta || 0,
  };
}

type LedgerInput = {
  shopId: string;
  entitlementId: string;
  kind: LedgerKind;
  availableDelta: number;
  reservedDelta: number;
  consumedDelta: number;
  idempotencyKey: string;
  reservationKey?: string | null;
  bookingId?: string | null;
  reason?: string | null;
};

function sameLedgerEntry(entry: EntitlementLedgerEntry, input: LedgerInput) {
  return (
    entry.entitlementId === input.entitlementId &&
    entry.kind === input.kind &&
    entry.availableDelta === input.availableDelta &&
    entry.reservedDelta === input.reservedDelta &&
    entry.consumedDelta === input.consumedDelta &&
    entry.reservationKey === (input.reservationKey || null) &&
    entry.bookingId === (input.bookingId || null) &&
    entry.reason === (input.reason || null)
  );
}

async function ledgerReplay(tx: Tx, input: LedgerInput) {
  const entry = await tx.entitlementLedgerEntry.findUnique({
    where: {
      shopId_idempotencyKey: {
        shopId: input.shopId,
        idempotencyKey: input.idempotencyKey,
      },
    },
  });
  if (entry && !sameLedgerEntry(entry, input))
    fail(
      "IDEMPOTENCY_CONFLICT",
      "This entitlement operation key was already used.",
    );
  return entry;
}

async function appendLedgerEntry(tx: Tx, input: LedgerInput) {
  const replay = await ledgerReplay(tx, input);
  if (replay) return replay;
  return tx.entitlementLedgerEntry.create({
    data: {
      shopId: input.shopId,
      entitlementId: input.entitlementId,
      kind: input.kind,
      availableDelta: input.availableDelta,
      reservedDelta: input.reservedDelta,
      consumedDelta: input.consumedDelta,
      idempotencyKey: input.idempotencyKey,
      reservationKey: input.reservationKey || null,
      bookingId: input.bookingId || null,
      reason: input.reason || null,
    },
  });
}

export type GrantEntitlementInput = {
  shopId: string;
  customerId: string;
  passPlanId: string | null;
  serviceId?: string | null;
  productMappingId: string;
  sourceOrderGid: string;
  sourceLineItemGid: string;
  startsAt: Date | null;
  expiresAt: Date | null;
  validityDays?: number | null;
  validityMonths?: number | null;
  activationTimezone?: string;
  grantedUnits: number;
  idempotencyKey: string;
};

export async function grantEntitlement(input: GrantEntitlementInput) {
  return db.$transaction((tx) => grantEntitlementInTransaction(tx, input));
}

export async function grantEntitlementInTransaction(
  tx: Tx,
  input: GrantEntitlementInput,
) {
  if (
    !Number.isInteger(input.grantedUnits) ||
    input.grantedUnits <= 0 ||
    (input.expiresAt && input.startsAt && input.expiresAt <= input.startsAt) ||
    Boolean(input.expiresAt) !== Boolean(input.startsAt) ||
    (!input.startsAt &&
      (!input.passPlanId || !(input.validityMonths || input.validityDays)))
  )
    fail("INVALID_ENTITLEMENT", "Invalid Pass entitlement grant.", 400);
  {
    const mapping = await tx.productMapping.findUnique({
      where: {
        shopId_id: {
          shopId: input.shopId,
          id: input.productMappingId,
        },
      },
    });
    if (
      !mapping ||
      (input.passPlanId
        ? mapping.ownerType !== "PASS_PLAN" ||
          mapping.ownerId !== input.passPlanId ||
          !!input.serviceId
        : mapping.ownerType !== "SERVICE" ||
          mapping.ownerId !== input.serviceId)
    )
      fail("INVALID_ENTITLEMENT", "Pass product mapping does not match.", 400);
    const entitlement = await tx.entitlement.upsert({
      where: {
        shopId_sourceOrderGid_sourceLineItemGid: {
          shopId: input.shopId,
          sourceOrderGid: input.sourceOrderGid,
          sourceLineItemGid: input.sourceLineItemGid,
        },
      },
      create: {
        shopId: input.shopId,
        customerId: input.customerId,
        passPlanId: input.passPlanId,
        serviceId: input.serviceId || null,
        productMappingId: input.productMappingId,
        sourceOrderGid: input.sourceOrderGid,
        sourceLineItemGid: input.sourceLineItemGid,
        startsAt: input.startsAt,
        expiresAt: input.expiresAt,
        grantedUnits: input.grantedUnits,
        validityDays: input.validityDays,
        validityMonths: input.validityMonths,
        activationTimezone: input.activationTimezone,
      },
      update: {},
    });
    if (
      entitlement.customerId !== input.customerId ||
      entitlement.passPlanId !== input.passPlanId ||
      entitlement.serviceId !== (input.serviceId || null) ||
      entitlement.productMappingId !== input.productMappingId ||
      (input.startsAt != null &&
        entitlement.startsAt?.getTime() !== input.startsAt.getTime()) ||
      (input.expiresAt != null &&
        entitlement.expiresAt?.getTime() !== input.expiresAt.getTime()) ||
      entitlement.validityDays !== (input.validityDays ?? null) ||
      entitlement.validityMonths !== (input.validityMonths ?? null) ||
      entitlement.activationTimezone !==
        (input.activationTimezone ?? "Australia/Sydney") ||
      entitlement.grantedUnits !== input.grantedUnits
    )
      fail(
        "IDEMPOTENCY_CONFLICT",
        "This Shopify order line was already used for a different entitlement.",
      );
    await lockEntitlement(tx, input.shopId, entitlement.id);
    await appendLedgerEntry(tx, {
      shopId: input.shopId,
      entitlementId: entitlement.id,
      kind: "GRANT",
      availableDelta: input.grantedUnits,
      reservedDelta: 0,
      consumedDelta: 0,
      idempotencyKey: input.idempotencyKey,
      reason: "SHOPIFY_ORDER_PAID",
    });
    return {
      entitlement,
      balance: await entitlementBalance(tx, input.shopId, entitlement.id),
    };
  }
}

export async function eligibleEntitlements(
  tx: Tx,
  input: {
    shopId: string;
    customerId: string;
    serviceId: string;
    sessionStartsAt: Date;
    now: Date;
    forAttendanceBackfill?: boolean;
    // Preview only. Writes must restore the original before checking eligibility.
    previewReturnedCreditId?: string;
  },
) {
  const entitlements = await tx.entitlement.findMany({
    where: {
      shopId: input.shopId,
      customerId: input.customerId,
      status: "ACTIVE",
      OR: [
        { startsAt: null, expiresAt: null },
        {
          startsAt: { lte: input.sessionStartsAt },
          expiresAt: { gt: input.sessionStartsAt },
        },
        // Only staff recording a past visit may offer a later cash credit.
        // The original class date remains authoritative for every Pass.
        ...(input.forAttendanceBackfill
          ? [
              {
                sourceSystem: "MANUAL_CASH",
                serviceId: input.serviceId,
                passPlanId: null,
                startsAt: { gt: input.sessionStartsAt, lte: input.now },
                expiresAt: { gt: input.now },
              },
            ]
          : []),
      ],
      AND: [
        {
          OR: [
            {
              passPlan: {
                // Catalogue status controls new sales, not credits already owned.
                services: {
                  some: {
                    shopId: input.shopId,
                    serviceId: input.serviceId,
                  },
                },
              },
            },
            { passPlanId: null, serviceId: input.serviceId },
          ],
        },
      ],
    },
    include: { passPlan: true, service: true, ledgerEntries: true },
    orderBy: [{ expiresAt: "asc" }, { createdAt: "asc" }],
  });
  return entitlements.flatMap((entitlement) => {
    const balance = entitlement.ledgerEntries.reduce<EntitlementBalance>(
      (result, entry) => ({
        availableUnits: result.availableUnits + entry.availableDelta,
        reservedUnits: result.reservedUnits + entry.reservedDelta,
        consumedUnits: result.consumedUnits + entry.consumedDelta,
      }),
      { availableUnits: 0, reservedUnits: 0, consumedUnits: 0 },
    );
    if (
      input.forAttendanceBackfill &&
      input.previewReturnedCreditId === entitlement.id &&
      balance.consumedUnits > 0
    ) {
      balance.availableUnits++;
      balance.consumedUnits--;
    }
    return balance.availableUnits > 0
      ? [
          {
            id: entitlement.id,
            passPlanId: entitlement.passPlanId,
            name:
              entitlement.passPlan?.name ||
              entitlement.service?.name ||
              "Class credit",
            grantedUnits: entitlement.grantedUnits,
            expiresAt: entitlement.expiresAt,
            activationMode: entitlement.activationMode,
            laterCreditAt:
              entitlement.startsAt &&
              entitlement.startsAt > input.sessionStartsAt
                ? entitlement.startsAt.toISOString()
                : null,
            ...balance,
          },
        ]
      : [];
  });
}

export async function introOfferEligible(
  tx: Tx,
  shopId: string,
  customerId: string,
) {
  const [entitlements, bookings] = await Promise.all([
    tx.entitlement.count({
      where: {
        shopId,
        customerId,
        status: { in: ["ACTIVE", "EXPIRED", "REVOKED"] },
        voidedAt: null,
      },
    }),
    tx.booking.count({
      where: { shopId, customerId, status: { not: "CANCELLED" } },
    }),
  ]);
  return entitlements === 0 && bookings === 0;
}

export async function reserveEntitlementCredit(
  tx: Tx,
  input: {
    shopId: string;
    entitlementId: string;
    customerId: string;
    serviceId: string;
    sessionStartsAt: Date;
    now: Date;
    reservationKey: string;
    idempotencyKey: string;
    bookingId?: string;
    useLaterClassCredit?: boolean;
  },
) {
  await lockEntitlement(tx, input.shopId, input.entitlementId);
  let entitlement = await tx.entitlement.findUniqueOrThrow({
    where: { id: input.entitlementId },
  });
  const ledgerInput: LedgerInput = {
    shopId: input.shopId,
    entitlementId: input.entitlementId,
    kind: "RESERVE",
    availableDelta: -1,
    reservedDelta: 1,
    consumedDelta: 0,
    idempotencyKey: input.idempotencyKey,
    reservationKey: input.reservationKey,
    bookingId: input.bookingId || null,
    reason: input.useLaterClassCredit
      ? "ATTENDANCE_LATER_CREDIT"
      : "BOOKING_CONFIRMED",
  };
  const replay = await ledgerReplay(tx, ledgerInput);
  if (replay)
    return {
      entry: replay,
      balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
    };
  if (
    entitlement.shopId !== input.shopId ||
    entitlement.customerId !== input.customerId
  )
    fail("ENTITLEMENT_NOT_FOUND", "Pass entitlement not found.", 404);
  const validForVisit = input.useLaterClassCredit
    ? input.bookingId &&
      entitlement.sourceSystem === "MANUAL_CASH" &&
      entitlement.passPlanId === null &&
      entitlement.serviceId === input.serviceId &&
      entitlement.startsAt !== null &&
      entitlement.startsAt > input.sessionStartsAt &&
      entitlement.startsAt <= input.now &&
      entitlement.expiresAt !== null &&
      entitlement.expiresAt > input.now
    : (entitlement.startsAt === null ||
        entitlement.startsAt <= input.sessionStartsAt) &&
      (entitlement.expiresAt === null ||
        entitlement.expiresAt > input.sessionStartsAt);
  if (entitlement.status !== "ACTIVE" || !validForVisit)
    fail("ENTITLEMENT_UNAVAILABLE", "This Pass is not valid for the class.");
  const eligible = entitlement.passPlanId
    ? await tx.passEligibility.findUnique({
        where: {
          shopId_passPlanId_serviceId: {
            shopId: input.shopId,
            passPlanId: entitlement.passPlanId,
            serviceId: input.serviceId,
          },
        },
      })
    : entitlement.serviceId === input.serviceId;
  if (!eligible)
    fail("ENTITLEMENT_UNAVAILABLE", "This Pass cannot be used for the class.");
  const balance = await entitlementBalance(
    tx,
    input.shopId,
    input.entitlementId,
  );
  if (balance.availableUnits < 1)
    fail("ENTITLEMENT_EMPTY", "This Pass has no available class credits.");
  if (
    !entitlement.startsAt &&
    entitlement.activationMode !== "FIRST_ATTENDANCE"
  ) {
    entitlement = await tx.entitlement.update({
      where: { id: entitlement.id },
      data: {
        ...passActivationWindow(input.sessionStartsAt, entitlement),
        activationBookingId: input.bookingId || null,
      },
    });
  }
  const entry = await appendLedgerEntry(tx, ledgerInput);
  return {
    entry,
    balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
  };
}

async function settleReservation(
  tx: Tx,
  input: {
    shopId: string;
    entitlementId: string;
    reservationKey: string;
    idempotencyKey: string;
    bookingId?: string;
  },
  kind: "CONSUME" | "RELEASE",
) {
  await lockEntitlement(tx, input.shopId, input.entitlementId);
  const ledgerInput: LedgerInput = {
    shopId: input.shopId,
    entitlementId: input.entitlementId,
    kind,
    availableDelta: kind === "RELEASE" ? 1 : 0,
    reservedDelta: -1,
    consumedDelta: kind === "CONSUME" ? 1 : 0,
    idempotencyKey: input.idempotencyKey,
    reservationKey: input.reservationKey,
    bookingId: input.bookingId || null,
    reason: kind === "CONSUME" ? "CLASS_USED" : "BOOKING_CANCELLED_IN_POLICY",
  };
  const replay = await ledgerReplay(tx, ledgerInput);
  if (replay)
    return {
      entry: replay,
      balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
    };
  const reserved = await tx.entitlementLedgerEntry.findFirst({
    where: {
      shopId: input.shopId,
      entitlementId: input.entitlementId,
      reservationKey: input.reservationKey,
      kind: "RESERVE",
    },
  });
  if (!reserved)
    fail("RESERVATION_NOT_FOUND", "Reserved credit not found.", 404);
  const terminal = await tx.entitlementLedgerEntry.findFirst({
    where: {
      shopId: input.shopId,
      entitlementId: input.entitlementId,
      reservationKey: input.reservationKey,
      kind: { in: ["CONSUME", "RELEASE"] },
    },
  });
  if (terminal)
    fail(
      "RESERVATION_ALREADY_SETTLED",
      "This reserved credit was already settled.",
    );
  const entry = await appendLedgerEntry(tx, ledgerInput);
  return {
    entry,
    balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
  };
}

export const consumeEntitlementReservation = (
  tx: Tx,
  input: Parameters<typeof settleReservation>[1],
) => settleReservation(tx, input, "CONSUME");

export const releaseEntitlementReservation = (
  tx: Tx,
  input: Parameters<typeof settleReservation>[1],
) => settleReservation(tx, input, "RELEASE");

export async function adjustEntitlement(
  tx: Tx,
  input: {
    shopId: string;
    entitlementId: string;
    units: number;
    reason: string;
    idempotencyKey: string;
  },
) {
  if (
    !Number.isInteger(input.units) ||
    input.units === 0 ||
    !input.reason.trim()
  )
    fail(
      "INVALID_ADJUSTMENT",
      "A non-zero adjustment and reason are required.",
      400,
    );
  await lockEntitlement(tx, input.shopId, input.entitlementId);
  const entry = await appendLedgerEntry(tx, {
    shopId: input.shopId,
    entitlementId: input.entitlementId,
    kind: "ADJUST",
    availableDelta: input.units,
    reservedDelta: 0,
    consumedDelta: 0,
    idempotencyKey: input.idempotencyKey,
    reason: input.reason.trim(),
  });
  return {
    entry,
    balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
  };
}

async function closeEntitlement(
  tx: Tx,
  input: {
    shopId: string;
    entitlementId: string;
    idempotencyKey: string;
    reason: string;
  },
  kind: "EXPIRE" | "REVOKE",
) {
  await lockEntitlement(tx, input.shopId, input.entitlementId);
  const replay = await tx.entitlementLedgerEntry.findUnique({
    where: {
      shopId_idempotencyKey: {
        shopId: input.shopId,
        idempotencyKey: input.idempotencyKey,
      },
    },
  });
  if (replay) {
    if (
      replay.entitlementId !== input.entitlementId ||
      replay.kind !== kind ||
      replay.reason !== input.reason
    )
      fail(
        "IDEMPOTENCY_CONFLICT",
        "This entitlement operation key was already used.",
      );
    return {
      entry: replay,
      balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
    };
  }
  const balance = await entitlementBalance(
    tx,
    input.shopId,
    input.entitlementId,
  );
  if (balance.reservedUnits !== 0)
    fail(
      "ENTITLEMENT_RESERVED",
      "Release or consume reserved credits before closing this Pass.",
    );
  const entry = await appendLedgerEntry(tx, {
    shopId: input.shopId,
    entitlementId: input.entitlementId,
    kind,
    availableDelta: -balance.availableUnits,
    reservedDelta: 0,
    consumedDelta: 0,
    idempotencyKey: input.idempotencyKey,
    reason: input.reason,
  });
  await tx.entitlement.update({
    where: { id: input.entitlementId },
    data: { status: kind === "EXPIRE" ? "EXPIRED" : "REVOKED" },
  });
  return {
    entry,
    balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
  };
}

export const expireEntitlement = (
  tx: Tx,
  input: Parameters<typeof closeEntitlement>[1],
) => closeEntitlement(tx, input, "EXPIRE");

export const revokeEntitlement = (
  tx: Tx,
  input: Parameters<typeof closeEntitlement>[1],
) => closeEntitlement(tx, input, "REVOKE");

// Compensate the original consumption without rewriting payment or ledger history.
export async function restoreConsumedCredit(
  tx: Tx,
  input: {
    shopId: string;
    entitlementId: string;
    reservationKey: string;
    bookingId?: string;
    idempotencyKey: string;
    reason: string;
  },
) {
  await lockEntitlement(tx, input.shopId, input.entitlementId);
  const consumed = await tx.entitlementLedgerEntry.findFirst({
    where: {
      shopId: input.shopId,
      entitlementId: input.entitlementId,
      reservationKey: input.reservationKey,
      bookingId: input.bookingId,
      kind: "CONSUME",
    },
  });
  if (!consumed || !input.bookingId)
    fail("CONSUMPTION_NOT_FOUND", "Used booking credit not found.");
  const entry = await appendLedgerEntry(tx, {
    ...input,
    kind: "RESTORE",
    availableDelta: 1,
    reservedDelta: 0,
    consumedDelta: -1,
  });
  return {
    entry,
    balance: await entitlementBalance(tx, input.shopId, input.entitlementId),
  };
}
