import { test, expect, Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
require("../environment.cjs");
const pool = require("../../server/src/config/db");
const redis = require("../../server/src/config/redis");
const auctions = require("../../server/src/services/auctionService");
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=",
  "base64",
);
async function register(page: Page, role: "buyer" | "seller") {
  const email = randomUUID() + "@example.com";
  await page.goto("/register");
  await page
    .getByRole("button", { name: new RegExp("^" + role + " ", "i") })
    .click();
  await page
    .getByLabel("Display name", { exact: true })
    .fill("Browser " + role);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("Testing123!");
  await page
    .getByRole("button", {
      name: new RegExp("Create " + role + " Account", "i"),
    })
    .click();
  await expect(page).toHaveURL(
    role === "buyer" ? /buyer\/onboarding/ : /seller\/dashboard/,
  );
  return email;
}
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("Testing123!");
  await page.getByRole("button", { name: /log in|sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}
async function createListing(page: Page, title: string) {
  await page.goto("/seller/items/new");
  await page.getByLabel("Item title").fill(title);
  await page.getByLabel("Category", { exact: true }).selectOption({ index: 1 });
  await page
    .getByLabel("Description")
    .fill("Persistent browser test image and listing");
  await page.getByRole("button", { name: /continue/i }).click();
  await page.locator("input[type=file]").setInputFiles({
    name: "camera.png",
    mimeType: "image/png",
    buffer: image,
  });
  await expect(page.getByRole("status")).toHaveCount(0);
  await page.getByRole("button", { name: /continue/i }).click();
  await page.getByLabel("Starting price").fill("10");
  await page
    .getByRole("button", {
      name: /create listing|publish listing|save listing/i,
    })
    .click();
  await expect(page).toHaveURL(/seller\/items$/);
  await expect(page.getByText(title, { exact: true })).toBeVisible();
}
test.afterAll(async () => {
  await pool.end();
  await redis.quit();
});

test("fresh buyer registration → onboarding → feed → profile persists across reload and login", async ({
  page,
}) => {
  const email = await register(page, "buyer");
  await page.getByRole("button", { name: /Trading Cards/ }).click();
  await page.getByRole("button", { name: /Explore 1 category/i }).click();
  await expect(page).toHaveURL(/\/feed$/);
  await expect(page.getByRole("heading", { name: "Your Feed" })).toBeVisible();
  await expect(page.getByText("Unable to load auctions.")).toHaveCount(0);
  await page.goto("/buyer/settings");
  await page
    .getByLabel("Display name", { exact: true })
    .fill("Buyer Persistent");
  await page.getByRole("button", { name: /save/i }).click();
  await expect(page.getByText("Profile updated successfully.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Display name", { exact: true })).toHaveValue(
    "Buyer Persistent",
  );
  await page.context().clearCookies();
  await login(page, email);
  await page.goto("/buyer/settings");
  await expect(page.getByLabel("Display name", { exact: true })).toHaveValue(
    "Buyer Persistent",
  );
});
test("fresh seller profile → image upload → listing → scheduling without Stripe in demo", async ({
  page,
}) => {
  const email = await register(page, "seller");
  await page.goto("/seller/settings");
  await page.getByLabel("Storefront name").fill("Browser Camera Store");
  await page.getByLabel("Store bio").fill("Persistent seller description");
  await page
    .getByLabel("Display name", { exact: true })
    .fill("Seller Persistent");
  await page.getByRole("button", { name: "Save Storefront" }).click();
  await expect(page.getByText(/successfully/)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Storefront name")).toHaveValue(
    "Browser Camera Store",
  );
  const title = "Camera " + randomUUID();
  await createListing(page, title);
  const seller = (
    await pool.query("SELECT id FROM users WHERE email=$1", [email])
  ).rows[0];
  const item = (
    await pool.query("SELECT * FROM items WHERE seller_id=$1 AND title=$2", [
      seller.id,
      title,
    ])
  ).rows[0];
  expect(item.image_urls[0]).toMatch(/^http:\/\/localhost:55119\/uploads\//);
  expect((await page.request.get(item.image_urls[0])).ok()).toBeTruthy();
  await page.getByRole("button", { name: "Actions for " + title }).click();
  await page.getByRole("menuitem", { name: "Schedule Auction" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByLabel("Start time", { exact: true }).fill("2026-01-01T12:00");
  await page.getByLabel("End time", { exact: true }).fill("2027-01-01T12:00");
  await page
    .getByRole("button", { name: "Schedule Auction", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
});
test("two fresh buyers bid live, watch, reconnect, win; seller ships and buyer sees tracking", async ({
  browser,
}) => {
  const sellerContext = await browser.newContext(),
    buyerContext = await browser.newContext(),
    otherContext = await browser.newContext();
  const sellerPage = await sellerContext.newPage(),
    buyerPage = await buyerContext.newPage(),
    otherPage = await otherContext.newPage();
  try {
    const email = await register(sellerPage, "seller");
    const title = "Live " + randomUUID();
    await createListing(sellerPage, title);
    const seller = (
      await pool.query("SELECT id FROM users WHERE email=$1", [email])
    ).rows[0];
    const item = (
      await pool.query("SELECT id FROM items WHERE seller_id=$1 AND title=$2", [
        seller.id,
        title,
      ])
    ).rows[0];
    const a = await auctions.createAuction(seller.id, {
      item_id: item.id,
      start_time: new Date(Date.now() - 60000).toISOString(),
      end_time: new Date(Date.now() + 3600000).toISOString(),
      bid_increment: 1,
    });
    await pool.query("UPDATE auctions SET status='live' WHERE id=$1", [a.id]);
    await register(buyerPage, "buyer");
    await register(otherPage, "buyer");
    await buyerPage.goto("/auctions/" + a.id);
    await otherPage.goto("/auctions/" + a.id);
    await expect(buyerPage.getByText("2 watching")).toBeVisible();
    await buyerPage
      .getByRole("button", { name: "Watch auction", exact: true })
      .click();
    await expect(
      buyerPage.getByRole("button", { name: "Remove from watchlist" }),
    ).toBeVisible();
    await buyerPage.getByRole("button", { name: "Bid", exact: true }).click();
    await expect(
      buyerPage.getByText("$11.00", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      otherPage.getByText("$11.00", { exact: true }).first(),
    ).toBeVisible();
    await otherPage.getByRole("button", { name: "Bid", exact: true }).click();
    await expect(
      buyerPage.getByText("$12.00", { exact: true }).first(),
    ).toBeVisible();
    const third = await otherPage.request.post(
      "http://localhost:55119/api/auth/register/buyer",
      {
        data: {
          email: randomUUID() + "@example.com",
          display_name: "Missed Bid Buyer",
          password: "Testing123!",
        },
      },
    );
    const thirdUser = await third.json();
    await buyerContext.setOffline(true);
    const missed = await otherPage.request.post(
      "http://localhost:55119/api/auctions/" + a.id + "/bid",
      {
        headers: { authorization: "Bearer " + thirdUser.access_token },
        data: { amount: 14, idempotency_key: randomUUID() },
      },
    );
    expect(missed.ok()).toBeTruthy();
    await buyerContext.setOffline(false);
    await expect(
      buyerPage.getByText("$14.00", { exact: true }).first(),
    ).toBeVisible();
    // Confirm the next bid uses the reconciled authoritative price.
    await buyerPage.getByRole("button", { name: "Bid", exact: true }).click();
    await expect(
      otherPage.getByText("$15.00", { exact: true }).first(),
    ).toBeVisible();
    await sellerPage.goto(`/seller/auctions/${a.id}/live`);
    await expect(
      sellerPage.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible();
    await expect(
      sellerPage.getByText("$15.00", { exact: true }).first(),
    ).toBeVisible();
    await pool.query(
      "UPDATE auctions SET end_time=NOW()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    const end = await auctions.endAuction(a.id);
    expect(end.order).toBeTruthy();
    await buyerPage.goto("/buyer/wins");
    await expect(buyerPage.getByText(title, { exact: true })).toBeVisible();
    await expect(buyerPage.getByText("Payment Confirmed")).toBeVisible();
    await sellerPage.goto("/seller/orders");
    await sellerPage
      .getByRole("button", { name: "Mark Shipped", exact: true })
      .click();
    await sellerPage
      .getByRole("dialog")
      .locator("input[type=text]")
      .fill("BROWSER-TRACK-1");
    await sellerPage
      .getByRole("button", { name: /confirm|save|mark shipped/i })
      .last()
      .click();
    await buyerPage.reload();
    await expect(buyerPage.getByText("TRK: BROWSER-TRACK-1")).toBeVisible();
    await buyerPage.goto("/buyer/notifications");
    await expect(buyerPage.getByText(/outbid/i).first()).toBeVisible();
  } finally {
    await sellerContext.close();
    await buyerContext.close();
    await otherContext.close();
  }
});
test("mobile discovery and failed login show usable feedback", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/browse");
  await expect(page.locator("main")).toBeVisible();
  await page.goto("/search?q=camera");
  await page.getByRole("button", { name: /filters/i }).click();
  await expect(
    page.getByRole("heading", { name: "Filters", exact: true }),
  ).toBeVisible();
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("missing@example.com");
  await page.getByLabel("Password", { exact: true }).fill("Testing123!");
  await page.getByRole("button", { name: /log in|sign in/i }).click();
  await expect(page.getByText("Invalid email or password")).toBeVisible();
});

test("seller draft edit, delete confirmation, dashboard and analytics links", async ({
  page,
}) => {
  await register(page, "seller");
  const title = "Editable " + randomUUID();
  await createListing(page, title);
  await page.getByRole("button", { name: "Actions for " + title }).click();
  await page.getByRole("menuitem", { name: "Edit Details" }).click();
  await expect(
    page.getByRole("heading", { name: "Edit listing" }),
  ).toBeVisible();
  await page.getByLabel("Item title").fill(title + " updated");
  await page.getByLabel("Starting price").fill("22");
  await page.getByRole("button", { name: "Save listing" }).click();
  await expect(page).toHaveURL(/seller\/items$/);
  await expect(
    page.getByText(title + " updated", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Actions for " + title + " updated" })
    .click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("menuitem", { name: "Delete Item" }).click();
  await expect(page.getByText(title + " updated", { exact: true })).toHaveCount(
    0,
  );
  await page.goto("/seller/dashboard");
  await page
    .getByRole("link", { name: "Auctions Schedule & manage auctions" })
    .click();
  await expect(page).toHaveURL(/seller\/items$/);
  await page.goto("/seller/analytics");
  await expect(
    page.getByRole("heading", { name: /analytics/i }).first(),
  ).toBeVisible();
});
test("buyer can skip interests and reach the feed", async ({ page }) => {
  await register(page, "buyer");
  await page.getByRole("button", { name: "Skip for now", exact: true }).click();
  await expect(page).toHaveURL(/\/feed$/);
  await expect(page.getByText("Unable to load auctions.")).toHaveCount(0);
});
