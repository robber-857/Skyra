-- A stable cutover per shop, independent of imports and app restarts.
ALTER TABLE "Shop" ADD COLUMN "registrationRequiredFrom" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
