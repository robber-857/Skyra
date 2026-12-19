import { Prisma } from "@prisma/client";

// A correction replaces the recorded terms of one sale. Its payment date
// belongs to the original grant, even if staff transferred the credits.
export function cashPurchases(shopId: string) {
  return Prisma.sql`
    SELECT e.id, e."shopId", e."customerId", e."passPlanId", e."serviceId",
      COALESCE((g.after->>'originalRecordedAt')::timestamptz, g."createdAt") AS "recordedAt",
      CASE WHEN terms.amount ~ '^[0-9]+([.][0-9]{1,2})?$'
        THEN terms.amount::numeric * 100 END AS "amountCents",
      CASE WHEN terms.units ~ '^[0-9]{1,8}$' THEN terms.units::int END AS purchased
    FROM "Entitlement" e
    JOIN (
      SELECT DISTINCT ON ("entityId") "entityId", "createdAt", after
      FROM "AuditLog" WHERE "shopId"=${shopId}::uuid AND action='CASH_CREDITS_GRANTED'
      ORDER BY "entityId", "createdAt", id
    ) g ON g."entityId"=e.id::text
    LEFT JOIN (
      SELECT DISTINCT ON ("entityId") "entityId", after
      FROM "AuditLog" WHERE "shopId"=${shopId}::uuid AND action='CASH_CREDITS_EDITED'
      ORDER BY "entityId", "createdAt" DESC, id DESC
    ) correction ON correction."entityId"=e.id::text
    CROSS JOIN LATERAL (
      SELECT COALESCE(correction.after, g.after)->>'amount' AS amount,
        COALESCE(correction.after, g.after)->>'units' AS units
    ) terms
    WHERE e."shopId"=${shopId}::uuid AND e."sourceSystem"='MANUAL_CASH' AND e."voidedAt" IS NULL
  `;
}
