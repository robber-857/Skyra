import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import db from "../db.server";
import { DomainError } from "../lib/errors.server";
import { requireOperations, type Actor } from "./authorization";
import { backfillAttendanceInTransaction } from "./attendance-backfill.server";
import { databaseNow } from "./booking.server";
import { audit } from "./catalog.server";
import { restoreConsumedCredit } from "./entitlements.server";

const voidInput = z
  .object({
    bookingId: z.string().uuid(),
    expectedVersion: z.coerce.number().int().positive(),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: z.string().uuid(),
  })
  .strict();
const editInput = voidInput.extend({
  sessionId: z.string().uuid(),
  expectedSessionVersion: z.coerce.number().int().positive(),
  entitlementId: z.string().uuid(),
  confirmLaterCredit: z.literal(true).optional(),
});
type Correction = z.output<typeof voidInput> | z.output<typeof editInput>;
const resultSchema = z.object({
  bookingId: z.string().uuid(),
  status: z.enum(["ATTENDED", "CANCELLED"]),
  version: z.number().int(),
  checkedInAt: z.null(),
});

export function manualAttendance(
  tx: Prisma.TransactionClient,
  shopId: string,
  bookingId: string,
) {
  return tx.bookingChange.findFirst({
    where: {
      shopId,
      bookingId,
      actorKind: "STAFF",
      action: "BACKFILL_ATTENDANCE",
      fromStatus: "NOT_RECORDED",
      toStatus: "ATTENDED",
    },
  });
}

async function applyCorrection(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: Correction,
) {
  const { shopId, actorId } = actor;
  const { bookingId, reason, idempotencyKey, expectedVersion } = input;
  const edit = "sessionId" in input ? input : null;
  const request = { ...input, actorId };
  // Use the same request key namespace as the initial attendance record.
  const key = `attendance-backfill:${shopId}:${idempotencyKey}`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
  const previous = await tx.bookingChange.findUnique({
    where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
  });
  if (previous) {
    const log = await tx.auditLog.findFirst({
      where: {
        shopId,
        entityId: bookingId,
        actorId,
        action: { in: ["ATTENDANCE_VOIDED", "ATTENDANCE_EDITED"] },
        after: { path: ["request"], equals: request },
      },
    });
    const replay = resultSchema.safeParse(
      (log?.after as { result?: unknown } | null)?.result,
    );
    if (!replay.success)
      throw new DomainError(
        "IDEMPOTENCY_CONFLICT",
        "This operation key has already been used.",
        409,
      );
    return replay.data;
  }

  const original = await tx.booking.findFirst({
    where: { shopId, id: bookingId },
    select: { sessionId: true },
  });
  const shop = await tx.shop.findFirst({
    where: { id: shopId, status: "ACTIVE" },
  });
  if (!shop || !original)
    throw new DomainError("NOT_FOUND", "Booking not found.", 404);
  // Follow the lifecycle lock order, also serializing moves in opposite directions.
  const targetId = edit?.sessionId ?? original.sessionId;
  await tx.$queryRaw`SELECT id FROM "ClassSession" WHERE "shopId" = ${shopId}::uuid AND id IN (${original.sessionId}::uuid, ${targetId}::uuid) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Booking" WHERE "shopId" = ${shopId}::uuid AND id = ${bookingId}::uuid FOR UPDATE`;
  const booking = await tx.booking.findFirstOrThrow({
    where: { shopId, id: bookingId },
    include: {
      session: {
        include: {
          service: { select: { name: true } },
          coach: { select: { name: true } },
          location: { select: { name: true } },
        },
      },
      entitlementLedgerEntries: true,
    },
  });
  const source = await manualAttendance(tx, shopId, bookingId);
  if (
    !source ||
    booking.checkoutId ||
    booking.ownedAttemptId ||
    booking.sourceOrderGid ||
    booking.sourceLineItemGid ||
    booking.checkedInAt
  )
    throw new DomainError(
      "NOT_MANUAL_ATTENDANCE",
      "Only manually recorded past attendance can be corrected here.",
      409,
    );
  if (
    booking.version !== expectedVersion ||
    booking.sessionId !== original.sessionId
  )
    throw new DomainError(
      "STALE_BOOKING",
      "This attendance changed. Refresh before continuing.",
      409,
    );
  if (booking.voidedAt || !["ATTENDED", "NO_SHOW"].includes(booking.status))
    throw new DomainError(
      "INVALID_BOOKING_STATE",
      "This attendance has already been removed.",
      409,
    );
  if (edit && booking.status !== "ATTENDED")
    throw new DomainError(
      "INVALID_BOOKING_STATE",
      "Mark this client attended before editing their attendance.",
      409,
    );

  const entries = booking.entitlementLedgerEntries;
  const reserve = entries.find((entry) => entry.kind === "RESERVE");
  const used = entries.find((entry) => entry.kind === "CONSUME");
  if (
    entries.length !== 2 ||
    !reserve?.reservationKey ||
    !used ||
    reserve.reservationKey !== used.reservationKey ||
    reserve.entitlementId !== used.entitlementId ||
    used.consumedDelta !== 1
  )
    throw new DomainError(
      "BOOKING_LEDGER_REVIEW",
      "Review the original credit history before changing this attendance.",
      409,
    );
  const { entitlementId, reservationKey } = reserve;
  const noteOnly =
    edit?.sessionId === booking.sessionId &&
    edit.entitlementId === entitlementId;
  if (noteOnly && edit.expectedSessionVersion !== booking.session.version)
    throw new DomainError(
      "STALE_SESSION",
      "This class changed. Review the class and try again.",
      409,
    );

  if (!noteOnly) {
    const nextCredit = edit?.entitlementId ?? entitlementId;
    await tx.$queryRaw`SELECT id FROM "Entitlement" WHERE "shopId" = ${shopId}::uuid AND id IN (${entitlementId}::uuid, ${nextCredit}::uuid) ORDER BY id FOR UPDATE`;
    const activation = await tx.entitlement.findFirst({
      where: {
        shopId,
        activationMode: "FIRST_ATTENDANCE",
        activationBookingId: bookingId,
        startsAt: { not: null },
      },
    });
    if (activation)
      throw new DomainError(
        "PASS_ACTIVATION_REVIEW",
        "This class activated a membership. Review its renewal before reversing attendance.",
        409,
      );
    await restoreConsumedCredit(tx, {
      shopId,
      entitlementId,
      reservationKey,
      bookingId,
      reason,
      idempotencyKey: "booking-restore:" + bookingId,
    });
  }

  const status = noteOnly ? "ATTENDED" : "CANCELLED";
  const updated = await tx.booking.update({
    where: { id: bookingId },
    data: {
      status,
      voidedAt: noteOnly ? null : await databaseNow(tx),
      version: { increment: 1 },
    },
  });
  await tx.bookingChange.create({
    data: {
      shopId,
      bookingId,
      actorKind: "STAFF",
      actorId,
      reason,
      idempotencyKey,
      action: noteOnly ? "EDIT_ATTENDANCE" : "VOID_ATTENDANCE",
      fromStatus: booking.status,
      toStatus: status,
    },
  });
  // Revalidate eligibility against the actual restored balance. Any failure
  // rolls back the void, original credit and audit rows together.
  const replacementBookingId =
    edit && !noteOnly
      ? await backfillAttendanceInTransaction(tx, actor, {
          customerId: booking.customerId,
          sessionId: edit.sessionId,
          expectedSessionVersion: edit.expectedSessionVersion,
          entitlementId: edit.entitlementId,
          ...(edit.confirmLaterCredit && { confirmLaterCredit: true }),
          reason,
          idempotencyKey: randomUUID(),
        })
      : null;
  const result = resultSchema.parse({
    bookingId: replacementBookingId ?? bookingId,
    status: replacementBookingId ? "ATTENDED" : status,
    version: replacementBookingId ? 1 : updated.version,
    checkedInAt: null,
  });
  await audit(
    tx,
    actor,
    noteOnly ? "ATTENDANCE_EDITED" : "ATTENDANCE_VOIDED",
    bookingId,
    {
      customerId: booking.customerId,
      sessionId: booking.sessionId,
      serviceId: booking.session.serviceId,
      service: booking.session.service,
      coach: booking.session.coach,
      location: booking.session.location,
      timezone: booking.session.timezone,
      startsAt: booking.session.startsAt,
      endsAt: booking.session.endsAt,
      status: booking.status,
      version: booking.version,
      originalReason: source.reason,
      entitlementId,
      reservationKey,
    },
    {
      request,
      result,
      status,
      version: updated.version,
      reason,
      replacementBookingId,
      voidedAt: updated.voidedAt,
      restoredEntitlementId: noteOnly ? null : entitlementId,
    },
  );
  return result;
}

const transactionOptions = { maxWait: 30000, timeout: 15000 };

export function voidAttendanceInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  raw: unknown,
) {
  requireOperations(actor);
  return applyCorrection(tx, actor, voidInput.parse(raw));
}

export async function voidAttendance(actor: Actor, raw: unknown) {
  return db.$transaction(
    (tx) => voidAttendanceInTransaction(tx, actor, raw),
    transactionOptions,
  );
}

export async function correctAttendance(actor: Actor, raw: unknown) {
  requireOperations(actor);
  const input = editInput.parse(raw);
  return db.$transaction(
    (tx) => applyCorrection(tx, actor, input),
    transactionOptions,
  );
}
