import { beforeEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  graphql: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  authenticate: { public: { appProxy: vi.fn() } },
  unauthenticated: {
    admin: async () => ({ admin: { graphql: mocks.graphql } }),
  },
}));
vi.mock("../app/db.server", () => ({
  default: {
    shop: { findUnique: mocks.findUnique },
    customerProfile: { upsert: mocks.upsert },
  },
}));
import { registration } from "../app/services/registration.server";
import { registeredBookingRequest } from "../app/services/booking-proxy.server";
const actor = { shopId: "shop", customerGid: "gid://shopify/Customer/123" };
const email = "new@example.com";
const customer = {
  id: actor.customerGid,
  createdAt: "2026-12-11T00:00:00Z",
  defaultEmailAddress: { emailAddress: email },
  defaultPhoneNumber: null,
};
const input = { email, phone: "+61 412 345 678" };
const lookup = (overrides = {}) =>
  mocks.graphql.mockResolvedValueOnce(
    Response.json({ data: { customer: { ...customer, ...overrides } } }),
  );
beforeEach(() => {
  vi.resetAllMocks();
  mocks.findUnique.mockResolvedValue({
    id: "shop",
    domain: "shop.myshopify.com",
    status: "ACTIVE",
    registrationRequiredFrom: new Date(customer.createdAt),
  });
});
test("pre-cutover members with no contact details pass without writes even on direct submission", async () => {
  lookup({ createdAt: "2026-12-10T23:59:59Z", defaultEmailAddress: null });
  expect(await registration(actor, input)).toEqual({ complete: true });
  expect(mocks.graphql).toHaveBeenCalledTimes(1);
  expect(mocks.upsert).not.toHaveBeenCalled();
});
test("new customer at cutover cannot book or select a child before registration", async () => {
  lookup();
  const run = vi.fn();
  const response = await registeredBookingRequest(
    new Request(
      "https://app.example/apps/skyra-booking/start?shop=shop.myshopify.com&logged_in_customer_id=123",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Skyra-Booking": "1" },
        body: JSON.stringify({ familyMemberId: "invalid" }),
      },
    ),
    run,
  );
  expect(response.status).toBe(428);
  expect(await response.json()).toMatchObject({
    code: "REGISTRATION_REQUIRED",
  });
  expect(run).not.toHaveBeenCalled();
});
test("existing number stays untouched", async () => {
  lookup({ defaultPhoneNumber: { phoneNumber: "+61422222222" } });
  expect(await registration(actor, input)).toEqual({ complete: true });
  expect(mocks.graphql).toHaveBeenCalledTimes(1);
});
test("email comes from Shopify and missing email fails closed", async () => {
  lookup();
  expect(await registration(actor)).toEqual({ complete: false, email });
  lookup({ defaultEmailAddress: null });
  await expect(registration(actor, input)).rejects.toMatchObject({
    code: "EMAIL_REQUIRED",
  });
  lookup();
  await expect(
    registration(actor, { ...input, email: "other@example.com" }),
  ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
  expect(mocks.graphql).toHaveBeenCalledTimes(3);
});
test.each(["", "  ", "()--", "abc", "123"])(
  "cannot save invalid phone %s",
  async (phone) => {
    lookup();
    await expect(registration(actor, { email, phone })).rejects.toMatchObject({
      code: "INVALID_PHONE",
    });
    expect(mocks.graphql).toHaveBeenCalledTimes(1);
  },
);
test("writes only the signed in customer's missing phone and verifies readback", async () => {
  lookup();
  mocks.graphql.mockResolvedValueOnce(
    Response.json({
      data: {
        customerUpdate: {
          customer: {
            ...customer,
            defaultPhoneNumber: { phoneNumber: "+61412345678" },
          },
          userErrors: [],
        },
      },
    }),
  );
  expect(await registration(actor, input)).toEqual({ complete: true });
  expect(mocks.graphql.mock.calls[1][1].variables.input).toEqual({
    id: actor.customerGid,
    phone: "+61412345678",
  });
  expect(mocks.upsert).toHaveBeenCalledOnce();
});
test("duplicate number fails without local changes", async () => {
  lookup();
  mocks.graphql.mockResolvedValueOnce(
    Response.json({
      data: {
        customerUpdate: { customer: null, userErrors: [{ message: "taken" }] },
      },
    }),
  );
  await expect(registration(actor, input)).rejects.toMatchObject({
    code: "INVALID_PHONE",
  });
  expect(mocks.upsert).not.toHaveBeenCalled();
});
