import { buildSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
const source = buildSync({
  entryPoints: [
    new URL(
      "../theme-extension-src/attempt.js",
      import.meta.url,
    ).pathname.replace(/^\/(\w:)/, "$1"),
  ],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
}).outputFiles[0].text;
function accountUrl(config: unknown, origin = "http://127.0.0.1:9292") {
  const window = {
    location: new URL(origin),
    SkyraBookingAttempt: undefined as unknown as (root: unknown) => {
      accountUrl: () => string;
    },
  };
  runInNewContext(source, {
    window,
    URL,
    document: {
      querySelector: () => ({ textContent: JSON.stringify(config) }),
      dispatchEvent: () => {},
    },
    Event: class {},
  });
  return window
    .SkyraBookingAttempt({ dataset: { surface: "home" } })
    .accountUrl();
}
test.each([
  "/account",
  "/en/account",
  "https://shopify.com/102807240996/account?locale=en",
  "javascript:alert(1)",
  "https://user:password@example.com/account",
  undefined,
])(
  "Account checks registration on the hosted shop before following any account route: %s",
  (route) => {
    expect(
      accountUrl({
        shopDomain: "skyra-booking-dev.myshopify.com",
        accountUrl: route,
      }),
    ).toBe("https://skyra-booking-dev.myshopify.com/?skyra_account=1");
  },
);
test("missing domain supports a hosted storefront", () => {
  expect(accountUrl({}, "https://skyrastudio.com.au")).toBe(
    "https://skyrastudio.com.au/?skyra_account=1",
  );
});
