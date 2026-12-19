-- Keep the original rows for audit and ledger references. Ordinary cancellations
-- and revocations continue to appear in history.
ALTER TABLE "ClassSession" ADD COLUMN "voidedAt" TIMESTAMPTZ,
  ADD CONSTRAINT "ClassSession_void_check" CHECK ("voidedAt" IS NULL OR status='CANCELLED');
ALTER TABLE "Booking" ADD COLUMN "voidedAt" TIMESTAMPTZ,
  ADD CONSTRAINT "Booking_void_check" CHECK ("voidedAt" IS NULL OR (
    status='CANCELLED' AND "sourceOrderGid" IS NULL AND "sourceLineItemGid" IS NULL
    AND "checkoutId" IS NULL AND "ownedAttemptId" IS NULL
  ));
ALTER TABLE "Entitlement" ADD COLUMN "voidedAt" TIMESTAMPTZ,
  ADD CONSTRAINT "Entitlement_void_check" CHECK ("voidedAt" IS NULL OR (
    status='REVOKED' AND "sourceSystem"='MANUAL_CASH' AND "sourceOrderGid" IS NULL
    AND "sourceLineItemGid" IS NULL
  ));

ALTER TABLE "BookingChange" DROP CONSTRAINT "BookingChange_action_check";
ALTER TABLE "BookingChange" ADD CONSTRAINT "BookingChange_action_check"
CHECK (action IN (
  'CANCEL', 'CANCEL_WAIVE', 'CHECK_IN', 'COMPLETE', 'NO_SHOW', 'RESCHEDULE',
  'AUTO_COMPLETE', 'BACKFILL_ATTENDANCE', 'EDIT_ATTENDANCE', 'VOID_ATTENDANCE'
));
