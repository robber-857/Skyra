import { z } from "zod";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { DomainError } from "../lib/errors.server";
import type { BookingActor } from "./booking.server";
import { requiredPhone, updateClientMutation } from "./client-contacts.server";

export const registrationQuery = `#graphql
  query MemberRegistration($id: ID!) {
    customer(id: $id) {
      id createdAt
      defaultEmailAddress { emailAddress }
      defaultPhoneNumber { phoneNumber }
    }
  }`;

const contact = z.object({
  id: z.string(),
  defaultEmailAddress: z.object({ emailAddress: z.string() }).nullable(),
  defaultPhoneNumber: z.object({ phoneNumber: z.string() }).nullable(),
});
const unavailable = () =>
  new DomainError(
    "REGISTRATION_UNAVAILABLE",
    "We couldn’t verify your contact details. Please try again.",
    503,
  );

export async function registration(actor: BookingActor, raw: unknown = {}) {
  const id = actor.accountCustomerGid || actor.customerGid;
  if (!id) throw new DomainError("LOGIN_REQUIRED", "Sign in to continue.", 401);
  const input = z
    .object({ phone: z.string(), email: z.string().email() })
    .strict()
    .or(z.object({}).strict())
    .parse(raw);
  const shop = await db.shop.findUnique({
    where: { id: actor.shopId },
    select: { domain: true, status: true, registrationRequiredFrom: true },
  });
  if (shop?.status !== "ACTIVE" || !shop.registrationRequiredFrom)
    throw unavailable();
  const { admin } = await unauthenticated.admin(shop.domain);
  async function execute(query: string, variables: Record<string, unknown>) {
    const response: Response = await admin.graphql(query, {
      variables,
      signal: AbortSignal.timeout(8000),
    });
    const body = await response.json();
    if (!response.ok || body.errors?.length || !body.data) throw unavailable();
    return body.data;
  }
  const data = await execute(registrationQuery, { id });
  const parsed = contact
    .extend({ createdAt: z.string().datetime({ offset: true }) })
    .safeParse(data.customer);
  if (!parsed.success || parsed.data.id !== id) throw unavailable();
  const customer = parsed.data;
  if (Date.parse(customer.createdAt) < shop.registrationRequiredFrom.getTime())
    return { complete: true };
  const email = customer.defaultEmailAddress?.emailAddress;
  if (!email || !z.string().email().safeParse(email).success)
    throw new DomainError(
      "EMAIL_REQUIRED",
      "Add an email address to your Shopify account and sign in again.",
    );
  if (customer.defaultPhoneNumber?.phoneNumber?.trim())
    return { complete: true };
  if (!("phone" in input)) return { complete: false, email };
  if (input.email !== email)
    throw new DomainError(
      "ACCOUNT_CHANGED",
      "Your account changed. Reload this page.",
      409,
    );
  const phone = requiredPhone.safeParse(input.phone);
  if (!phone.success)
    throw new DomainError(
      "INVALID_PHONE",
      "Enter a phone number with country code, for example +61 412 345 678.",
    );
  const result = await execute(updateClientMutation, {
    input: { id, phone: phone.data },
  });
  const update = result.customerUpdate;
  if (!Array.isArray(update?.userErrors)) throw unavailable();
  if (update.userErrors.length)
    throw new DomainError(
      "INVALID_PHONE",
      "Shopify couldn’t save this number. Check it is valid and isn’t linked to another account.",
    );
  const saved = contact.safeParse(update.customer);
  if (
    !saved.success ||
    saved.data.id !== id ||
    saved.data.defaultEmailAddress?.emailAddress !== email ||
    saved.data.defaultPhoneNumber?.phoneNumber !== phone.data
  )
    throw unavailable();
  const key = { shopId: actor.shopId, shopifyCustomerGid: id };
  const details = { email, phone: phone.data };
  await db.customerProfile.upsert({
    where: { shopId_shopifyCustomerGid: key },
    create: { ...key, ...details },
    update: details,
  });
  return { complete: true };
}

export async function requireRegistration(actor: BookingActor) {
  if (actor.customerGid && !(await registration(actor)).complete)
    throw new DomainError(
      "REGISTRATION_REQUIRED",
      "Complete your Skyra registration with your email and phone number.",
      428,
    );
}
