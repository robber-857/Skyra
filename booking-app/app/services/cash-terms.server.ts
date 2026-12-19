import type { Prisma } from "@prisma/client";

export async function recordedCashTerms(
  tx: Prisma.TransactionClient,
  shopId: string,
  ids: string[],
) {
  const results = new Map<
    string,
    { amount: string; reason: string; units: number; recordedAt: string }
  >();
  if (!ids.length) return results;
  const rows = await tx.auditLog.findMany({
    where: {
      shopId,
      entityId: { in: ids },
      action: { in: ["CASH_CREDITS_GRANTED", "CASH_CREDITS_EDITED"] },
    },
    select: { entityId: true, action: true, createdAt: true, after: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  for (const row of rows) {
    const data = row.after as {
      amount?: string;
      reason?: string;
      units?: number;
      originalRecordedAt?: string;
    } | null;
    if (!data?.amount || !data.units) continue;
    const current = results.get(row.entityId);
    if (row.action === "CASH_CREDITS_GRANTED" ? current : !current) continue;
    results.set(row.entityId, {
      amount: data.amount,
      reason: data.reason ?? "",
      units: data.units,
      recordedAt:
        current?.recordedAt ??
        data.originalRecordedAt ??
        row.createdAt.toISOString(),
    });
  }
  return results;
}
