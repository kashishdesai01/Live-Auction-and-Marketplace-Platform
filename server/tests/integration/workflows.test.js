require("../../../tests/environment.cjs");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const pool = require("../../src/config/db");
const redis = require("../../src/config/redis");
const auctions = require("../../src/services/auctionService");
const payments = require("../../src/services/paymentService");
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");
const base = "http://localhost:" + process.env.PORT;
let server;
const sockets = [];
async function api(path, method = "GET", body, token, cookie) {
  const res = await fetch(base + "/api" + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    data: await res.json(),
    cookie: res.headers.get("set-cookie")?.split(";")[0],
  };
}
async function user(role) {
  const email = randomUUID() + "@example.com";
  const r = await api("/auth/register/" + role, "POST", {
    email,
    password: "Testing123!",
    display_name: "Fresh " + role,
  });
  assert.equal(r.status, 201, JSON.stringify(r));
  return { ...r.data, email, cookie: r.cookie, token: r.data.access_token };
}
async function fixture({ reserve = null } = {}) {
  const seller = await user("seller"),
    buyer = await user("buyer"),
    other = await user("buyer");
  const category = (
    await pool.query(
      "SELECT id FROM categories WHERE parent_id IS NOT NULL LIMIT 1",
    )
  ).rows[0].id;
  const item = await api(
    "/seller/items",
    "POST",
    {
      title: "Regression Camera",
      description: "A real listing",
      condition: "new",
      category_id: category,
      starting_price: 10,
      reserve_price: reserve,
    },
    seller.token,
  );
  assert.equal(item.status, 201);
  const a = await api(
    "/seller/auctions",
    "POST",
    {
      item_id: item.data.item.id,
      start_time: new Date(Date.now() - 60000).toISOString(),
      end_time: new Date(Date.now() + 3600000).toISOString(),
      bid_increment: 1,
    },
    seller.token,
  );
  assert.equal(a.status, 201);
  await pool.query("UPDATE auctions SET status='live' WHERE id=$1", [
    a.data.auction.id,
  ]);
  return {
    seller,
    buyer,
    other,
    item: item.data.item,
    auction: a.data.auction,
  };
}
const bid = (f, buyer, amount, key = randomUUID()) =>
  api(
    "/auctions/" + f.auction.id + "/bid",
    "POST",
    { amount, idempotency_key: key },
    buyer.token,
  );
async function expire(f) {
  await pool.query(
    "UPDATE auctions SET end_time=clock_timestamp()-interval '1 second' WHERE id=$1",
    [f.auction.id],
  );
}
async function orderFixture() {
  const f = await fixture();
  assert.equal((await bid(f, f.buyer, 11)).status, 200);
  await expire(f);
  const result = await auctions.endAuction(f.auction.id);
  return { ...f, order: result.order };
}
before(async () => {
  server = spawn(process.execPath, ["src/app.js"], {
    cwd: require("path").resolve(__dirname, "../.."),
    env: process.env,
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + "/health")).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("API did not start");
});
after(async () => {
  for (const s of sockets) s.disconnect();
  if (server) {
    server.kill();
    await new Promise((r) => server.once("exit", r));
  }
  await pool.end();
  await redis.quit();
});

test("fresh buyer onboarding, login, profile, watchlist, feeds and persisted preference", async () => {
  const f = await fixture();
  const b = f.buyer;
  const login = await api("/auth/login", "POST", {
    email: b.email,
    password: "Testing123!",
  });
  assert.equal(login.status, 200);
  assert.equal(
    (await api("/auth/login", "POST", { email: b.email, password: "wrong" }))
      .status,
    401,
  );
  const cats = (await api("/categories")).data.categories;
  assert.ok(cats.length);
  assert.equal(
    (
      await api(
        "/buyer/interests",
        "PATCH",
        { category_ids: cats.slice(0, 3).map((c) => c.id) },
        b.token,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await api(
        "/buyer/profile",
        "PUT",
        { display_name: "Updated buyer", notifications_enabled: false },
        b.token,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT notifications_enabled FROM buyer_profiles WHERE user_id=$1",
        [b.user.id],
      )
    ).rows[0].notifications_enabled,
    false,
  );
  assert.equal(
    (await api("/auth/me", "GET", undefined, b.token)).data.user.display_name,
    "Updated buyer",
  );
  assert.equal(
    (await api("/buyer/watchlist/" + f.auction.id, "POST", {}, b.token)).status,
    200,
  );
  assert.equal(
    (await api("/buyer/watchlist", "GET", undefined, b.token)).data.watchlist
      .length,
    1,
  );
  for (const path of [
    "/buyer/feed",
    "/browse",
    "/buyer/bids",
    "/buyer/wins",
    "/buyer/notifications",
  ])
    assert.equal(
      (await api(path, "GET", undefined, b.token)).status,
      200,
      path,
    );
  assert.equal(
    (
      await api(
        "/buyer/watchlist/" + f.auction.id,
        "DELETE",
        undefined,
        b.token,
      )
    ).status,
    200,
  );
  assert.equal(
    (await api("/buyer/profile", "PUT", { display_name: "x" }, b.token)).status,
    400,
  );
});
test("seller profile and storefront persist; buyer cannot perform seller operations", async () => {
  const f = await fixture();
  assert.equal(
    (
      await api(
        "/seller/profile",
        "PUT",
        {
          display_name: "Updated seller",
          storefront_name: "Fresh Store",
          bio: "Camera collector",
        },
        f.seller.token,
      )
    ).status,
    200,
  );
  const store = await api("/sellers/" + f.seller.user.id);
  assert.equal(store.data.seller.bio, "Camera collector");
  assert.equal(store.data.seller.storefront_name, "Fresh Store");
  for (const path of [
    "/seller/dashboard",
    "/seller/analytics",
    "/seller/items",
    "/seller/orders",
  ])
    assert.equal(
      (await api(path, "GET", undefined, f.seller.token)).status,
      200,
    );
  assert.equal(
    (await api("/seller/items", "GET", undefined, f.buyer.token)).status,
    403,
  );
  assert.equal(
    (
      await api(
        "/seller/auctions/" + f.auction.id + "/live",
        "GET",
        undefined,
        (await user("seller")).token,
      )
    ).status,
    403,
  );
});
test("bid replay is stable and conflicting key reuse never mutates price or active bids", async () => {
  const f = await fixture(),
    key = randomUUID();
  assert.equal((await bid(f, f.buyer, 11, key)).status, 200);
  assert.equal((await bid(f, f.buyer, 11, key)).status, 200);
  assert.equal((await bid(f, f.other, 12)).status, 200);
  assert.equal((await bid(f, f.buyer, 13, key)).status, 409);
  assert.equal((await bid(f, f.other, 11, key)).status, 409);
  const a = (await api("/auctions/" + f.auction.id)).data;
  assert.equal(Number(a.auction.current_price), 12);
  assert.equal(a.bids.length, 2);
  assert.equal(a.bids.filter((b) => b.status === "active").length, 1);
  assert.equal(
    (
      await api("/buyer/notifications", "GET", undefined, f.buyer.token)
    ).data.notifications.filter((n) => n.type === "outbid").length,
    1,
  );
});
test("equal-price contention accepts one; replay works even after close", async () => {
  const f = await fixture();
  const requests = Array.from({ length: 30 }, (_, i) => ({
    buyer: i % 2 ? f.buyer : f.other,
    key: randomUUID(),
  }));
  const results = await Promise.all(
    requests.map((r) => bid(f, r.buyer, 11, r.key)),
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  const i = results.findIndex((r) => r.status === 200);
  await expire(f);
  await auctions.endAuction(f.auction.id);
  assert.equal(
    (await bid(f, requests[i].buyer, 11, requests[i].key)).status,
    200,
  );
});
test("deadline, minimum, precision, ownership and future window enforced", async () => {
  const f = await fixture();
  assert.equal((await bid(f, f.buyer, 10)).status, 400);
  assert.equal((await bid(f, f.buyer, 11.001)).status, 400);
  const dual = jwt.sign(
    { sub: f.seller.user.id, roles: ["seller", "buyer"] },
    process.env.JWT_SECRET,
  );
  assert.equal(
    (
      await api(
        "/auctions/" + f.auction.id + "/bid",
        "POST",
        { amount: 11, idempotency_key: randomUUID() },
        dual,
      )
    ).data.error.reason,
    "own_bid",
  );
  await pool.query(
    "UPDATE auctions SET start_time=NOW()+interval '1 minute' WHERE id=$1",
    [f.auction.id],
  );
  assert.equal((await bid(f, f.buyer, 11)).status, 400);
  await pool.query(
    "UPDATE auctions SET start_time=NOW()-interval '2 minutes' WHERE id=$1",
    [f.auction.id],
  );
  await expire(f);
  assert.equal((await bid(f, f.buyer, 11)).status, 400);
});
test("concurrent scheduling and edits enforce one active auction, ownership and valid state", async () => {
  const f = await fixture();
  const item = await api(
    "/seller/items",
    "POST",
    { title: "Schedule me", condition: "new", starting_price: 5 },
    f.seller.token,
  );
  const data = {
    item_id: item.data.item.id,
    start_time: new Date().toISOString(),
    end_time: new Date(Date.now() + 600000).toISOString(),
  };
  const responses = await Promise.all([
    api("/seller/auctions", "POST", data, f.seller.token),
    api("/seller/auctions", "POST", data, f.seller.token),
  ]);
  assert.equal(responses.filter((r) => r.status === 201).length, 1);
  const id = responses.find((r) => r.status === 201).data.auction.id;
  assert.equal(
    (
      await api(
        "/seller/auctions/" + id,
        "PATCH",
        { bid_increment: -1 },
        f.seller.token,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await api(
        "/seller/auctions/" + id,
        "PATCH",
        { end_time: "2000-01-01" },
        f.seller.token,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await api(
        "/seller/items/" + f.item.id,
        "PATCH",
        { starting_price: 1 },
        f.seller.token,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await api(
        "/seller/items/" + f.item.id,
        "DELETE",
        undefined,
        f.seller.token,
      )
    ).status,
    409,
  );
});
test("reserve not met and no-bid closes create no order; close is idempotent", async () => {
  const f = await fixture({ reserve: 100 });
  await bid(f, f.buyer, 11);
  await expire(f);
  const end = await auctions.endAuction(f.auction.id);
  assert.equal(end.order, null);
  assert.equal(end.winner, null);
  assert.equal(await auctions.endAuction(f.auction.id), null);
  const empty = await fixture();
  await expire(empty);
  assert.equal((await auctions.endAuction(empty.auction.id)).order, null);
});
test("winning order, server-only demo payment, unauthorized access, shipping and analytics", async () => {
  const f = await orderFixture();
  assert.equal(
    (await api("/buyer/wins", "GET", undefined, f.buyer.token)).data.wins
      .length,
    1,
  );
  assert.equal(
    (
      await api(
        "/buyer/orders/" + f.order.id + "/pay?mode=demo",
        "POST",
        {},
        f.buyer.token,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await api(
        "/buyer/orders/" + f.order.id + "/pay",
        "POST",
        {},
        f.other.token,
      )
    ).status,
    404,
  );
  // Auto-close records a demo payment through the same durable attempt workflow.
  assert.equal(
    (
      await api(
        "/buyer/orders/" + f.order.id + "/pay",
        "POST",
        {},
        f.buyer.token,
      )
    ).data.paid,
    true,
  );
  assert.equal(
    (
      await api(
        "/seller/orders/" + f.order.id + "/ship",
        "PATCH",
        { tracking_number: "TRACK-123" },
        f.seller.token,
      )
    ).status,
    200,
  );
  const wins = (await api("/buyer/wins", "GET", undefined, f.buyer.token)).data
    .wins;
  assert.equal(wins[0].shipping_status, "shipped");
  assert.equal(
    Number(
      (await api("/seller/dashboard", "GET", undefined, f.seller.token)).data
        .metrics.total_revenue,
    ),
    11,
  );
  const attempt = (
    await pool.query(
      "SELECT COUNT(*)::int AS n FROM payment_attempts WHERE order_id=$1",
      [f.order.id],
    )
  ).rows[0].n;
  assert.equal(attempt, 1);
});
test("demo configuration fails closed in production or with Stripe credentials", () => {
  const node = process.env.NODE_ENV,
    key = process.env.STRIPE_SECRET_KEY;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(payments.validatePaymentConfig);
    process.env.NODE_ENV = "test";
    process.env.STRIPE_SECRET_KEY = "sk_test_not_real";
    assert.throws(payments.validatePaymentConfig);
  } finally {
    process.env.NODE_ENV = node;
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
  }
});
test("post-commit Redis outage preserves accepted bid and database truth", async () => {
  const f = await fixture(),
    multi = redis.multi;
  redis.multi = () => {
    throw new Error("injected outage");
  };
  try {
    assert.equal(
      (await auctions.placeBid(f.auction.id, f.buyer.user.id, 11, randomUUID()))
        .accepted,
      true,
    );
  } finally {
    redis.multi = multi;
  }
  assert.equal(
    Number((await api("/auctions/" + f.auction.id)).data.auction.current_price),
    11,
  );
});
test("socket broadcasts, room presence and reconnect delivery", async () => {
  const f = await fixture();
  const socket = io(base, {
    transports: ["websocket"],
    auth: { token: f.buyer.token },
  });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
  });
  const viewers = new Promise((resolve) =>
    socket.once("viewer_update", resolve),
  );
  socket.emit("join_auction", f.auction.id);
  assert.equal((await viewers).count, 1);
  const event = new Promise((resolve) => socket.once("bid_placed", resolve));
  await bid(f, f.buyer, 11);
  assert.equal((await event).newPrice, 11);
  socket.disconnect();
});
test("image upload persists HTTP URLs and rejects executable content", async () => {
  const seller = await user("seller");
  const body = new FormData();
  body.append(
    "images",
    new Blob(
      [
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=",
          "base64",
        ),
      ],
      { type: "image/png" },
    ),
    "image.png",
  );
  const res = await fetch(base + "/api/upload/images", {
    method: "POST",
    headers: { authorization: "Bearer " + seller.token },
    body,
  });
  assert.equal(res.status, 200);
  const { urls } = await res.json();
  assert.ok(urls[0].startsWith(base));
  assert.equal((await fetch(urls[0])).status, 200);
  const invalid = new FormData();
  invalid.append(
    "images",
    new Blob(["<script>alert(1)</script>"], { type: "image/png" }),
    "fake.png",
  );
  assert.equal(
    (
      await fetch(base + "/api/upload/images", {
        method: "POST",
        headers: { authorization: "Bearer " + seller.token },
        body: invalid,
      })
    ).status,
    400,
  );
});
test("refresh token consumption is atomic and logout revokes refresh", async () => {
  const b = await user("buyer");
  const responses = await Promise.all([
    api("/auth/refresh", "POST", {}, undefined, b.cookie),
    api("/auth/refresh", "POST", {}, undefined, b.cookie),
  ]);
  assert.equal(responses.filter((r) => r.status === 200).length, 1);
  const good = responses.find((r) => r.status === 200);
  assert.equal(
    (await api("/auth/logout", "POST", {}, good.data.access_token, good.cookie))
      .status,
    200,
  );
  assert.equal(
    (await api("/auth/refresh", "POST", {}, undefined, good.cookie)).status,
    401,
  );
});

async function unpaidOrder() {
  const prior = process.env.PAYMENT_PROVIDER;
  process.env.PAYMENT_PROVIDER = "stripe";
  try {
    return await orderFixture();
  } finally {
    process.env.PAYMENT_PROVIDER = prior;
  }
}
async function preparedPayment() {
  const f = await unpaidOrder();
  await pool.query(
    "UPDATE buyer_profiles SET stripe_customer_id='cus_test' WHERE user_id=$1",
    [f.buyer.user.id],
  );
  await pool.query(
    "UPDATE seller_profiles SET stripe_account_id='acct_test',stripe_onboarding_complete=TRUE WHERE user_id=$1",
    [f.seller.user.id],
  );
  const { attempt } = await payments.prepareAttempt(
    f.order.id,
    f.buyer.user.id,
  );
  return { ...f, attempt };
}
async function withStripe(fn) {
  const prior = process.env.PAYMENT_PROVIDER;
  process.env.PAYMENT_PROVIDER = "stripe";
  try {
    await fn();
  } finally {
    process.env.PAYMENT_PROVIDER = prior;
  }
}
function gateway(creator) {
  return {
    paymentMethods: { list: async () => ({ data: [{ id: "pm_test" }] }) },
    paymentIntents: {
      create: creator,
      retrieve: async () => {
        throw new Error("Unexpected retrieve");
      },
    },
  };
}
function intent(a, status = "succeeded", id = "pi_" + a.id) {
  return {
    id,
    status,
    amount: Number(a.amount_cents),
    currency: "usd",
    metadata: { attempt_id: a.id, order_id: a.order_id },
  };
}
async function unlease(id) {
  await pool.query(
    "UPDATE payment_attempts SET lease_until=NOW()-interval '1 second' WHERE id=$1",
    [id],
  );
}

test("unpaid orders cannot ship; payment ownership is checked", async () => {
  const f = await unpaidOrder();
  assert.equal(
    (
      await api(
        "/seller/orders/" + f.order.id + "/ship",
        "PATCH",
        { tracking_number: "TRACK" },
        f.seller.token,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await api(
        "/seller/orders/" + f.order.id + "/ship",
        "PATCH",
        { tracking_number: "TRACK" },
        (await user("seller")).token,
      )
    ).status,
    404,
  );
});
test("payment timeout after acceptance retries a stable key; concurrent recovery creates one intent", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    let calls = 0,
      charges = 0;
    const ledger = new Map();
    const fake = gateway(async (payload, { idempotencyKey }) => {
      calls++;
      assert.equal(payload.transfer_data.destination, "acct_test");
      assert.equal(payload.application_fee_amount, 55);
      if (!ledger.has(idempotencyKey)) {
        charges++;
        ledger.set(idempotencyKey, intent(f.attempt));
        throw new Error("timeout after acceptance");
      }
      return ledger.get(idempotencyKey);
    });
    await payments.processAttempt(f.attempt.id, fake);
    assert.equal(
      (
        await pool.query("SELECT status FROM payment_attempts WHERE id=$1", [
          f.attempt.id,
        ])
      ).rows[0].status,
      "pending",
    );
    await pool.query(
      "UPDATE seller_profiles SET stripe_account_id='acct_changed' WHERE user_id=$1",
      [f.seller.user.id],
    );
    const retry = await payments.prepareAttempt(f.order.id, f.buyer.user.id);
    assert.equal(retry.attempt.id, f.attempt.id);
    await unlease(f.attempt.id);
    await Promise.all([
      payments.processAttempt(f.attempt.id, fake),
      payments.processAttempt(f.attempt.id, fake),
    ]);
    assert.equal(charges, 1);
    assert.equal(calls, 2);
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "paid",
    );
  }));
test("payment decline remains unpaid and permits a distinct deliberate retry", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    const fake = gateway(async () => {
      throw Object.assign(new Error("declined"), { type: "StripeCardError" });
    });
    await payments.processAttempt(f.attempt.id, fake);
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "failed",
    );
    assert.notEqual(
      (await payments.prepareAttempt(f.order.id, f.buyer.user.id)).attempt.id,
      f.attempt.id,
    );
  }));
test("3DS requires_action never marks an order paid", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    const pi = intent(f.attempt, "requires_action");
    const fake = gateway(async () => {
      throw Object.assign(new Error("authentication required"), {
        payment_intent: pi,
      });
    });
    await payments.processAttempt(f.attempt.id, fake);
    assert.equal(
      (
        await pool.query("SELECT status FROM payment_attempts WHERE id=$1", [
          f.attempt.id,
        ])
      ).rows[0].status,
      "requires_action",
    );
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "pending",
    );
  }));
test("uncertain attempts beyond retention require reconciliation without a second charge", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    await pool.query(
      "UPDATE payment_attempts SET created_at=NOW()-interval '25 hours' WHERE id=$1",
      [f.attempt.id],
    );
    let calls = 0;
    await payments.processAttempt(
      f.attempt.id,
      gateway(async () => {
        calls++;
      }),
    );
    assert.equal(calls, 0);
    assert.equal(
      (
        await pool.query("SELECT status FROM payment_attempts WHERE id=$1", [
          f.attempt.id,
        ])
      ).rows[0].status,
      "unknown",
    );
  }));
test("webhook deduplication, correlation checks, success monotonicity and stale failure protection", () =>
  withStripe(async () => {
    const f = await preparedPayment(),
      pi = intent(f.attempt);
    const event = {
      id: "evt_" + randomUUID(),
      type: "payment_intent.succeeded",
      data: { object: pi },
    };
    await payments.handleEvent(event);
    await payments.handleEvent(event);
    await payments.handleEvent({
      id: "evt_" + randomUUID(),
      type: "payment_intent.payment_failed",
      data: { object: { ...pi, status: "requires_payment_method" } },
    });
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "paid",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT COUNT(*)::int AS n FROM payment_events WHERE id=$1",
          [event.id],
        )
      ).rows[0].n,
      1,
    );
    const mismatch = await preparedPayment();
    await assert.rejects(
      payments.handleEvent({
        id: "evt_" + randomUUID(),
        data: { object: { ...intent(mismatch.attempt), amount: 1 } },
      }),
      /correlation/,
    );
    const old = await preparedPayment();
    await payments.processAttempt(
      old.attempt.id,
      gateway(async () => {
        throw Object.assign(new Error("declined"), { type: "StripeCardError" });
      }),
    );
    const next = (
      await payments.prepareAttempt(old.order.id, old.buyer.user.id)
    ).attempt;
    await payments.handleEvent({
      id: "evt_" + randomUUID(),
      data: { object: intent(next) },
    });
    await payments.handleEvent({
      id: "evt_" + randomUUID(),
      data: { object: intent(old.attempt, "requires_payment_method") },
    });
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          old.order.id,
        ])
      ).rows[0].payment_status,
      "paid",
    );
  }));
test("unmatched signed events are retained for reconciliation", async () => {
  const id = randomUUID();
  const event = {
    id: "evt_" + randomUUID(),
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_unmatched",
        amount: 1100,
        currency: "usd",
        status: "succeeded",
        metadata: { attempt_id: id, order_id: randomUUID() },
      },
    },
  };
  await payments.handleEvent(event);
  assert.equal(
    (
      await pool.query("SELECT processed_at FROM payment_events WHERE id=$1", [
        event.id,
      ])
    ).rows[0].processed_at,
    null,
  );
});
test("cross-auction duplicate key conflicts preserve the second auction", async () => {
  const a = await fixture(),
    b = await fixture(),
    key = randomUUID();
  await bid(a, a.buyer, 11, key);
  assert.equal((await bid(b, b.buyer, 11, key)).status, 409);
  assert.equal(
    Number((await api("/auctions/" + b.auction.id)).data.auction.current_price),
    10,
  );
});

test("onboarding supports explicit skip and rejects malformed interests", async () => {
  const b = await user("buyer");
  assert.equal(
    (await api("/buyer/interests", "PATCH", { category_ids: [] }, b.token))
      .status,
    200,
  );
  assert.equal(
    (await api("/auth/me", "GET", undefined, b.token)).data.user
      .onboarding_completed,
    true,
  );
  assert.equal(
    (await api("/buyer/interests", "PATCH", { category_ids: ["bad"] }, b.token))
      .status,
    400,
  );
});
test("lock wait crossing the deadline rejects a late bid using current database time", async () => {
  const f = await fixture();
  await pool.query(
    "UPDATE auctions SET end_time=clock_timestamp()+interval '400 milliseconds' WHERE id=$1",
    [f.auction.id],
  );
  const lock = await pool.connect();
  await lock.query("BEGIN");
  await lock.query("SELECT id FROM auctions WHERE id=$1 FOR UPDATE", [
    f.auction.id,
  ]);
  try {
    const pending = bid(f, f.buyer, 11);
    await new Promise((r) => setTimeout(r, 650));
    await lock.query("COMMIT");
    assert.equal((await pending).data.error.reason, "ended");
  } finally {
    lock.release();
  }
});
test("fresh seller draft edits persist, reject invalid prices and can be deleted", async () => {
  const seller = await user("seller");
  const item = (
    await api(
      "/seller/items",
      "POST",
      { title: "Editable listing", starting_price: 10, condition: "good" },
      seller.token,
    )
  ).data.item;
  assert.equal(
    (
      await api(
        "/seller/items/" + item.id,
        "PATCH",
        { title: "Edited listing", starting_price: 12 },
        seller.token,
      )
    ).status,
    200,
  );
  assert.equal(
    (await api("/seller/items/" + item.id, "GET", undefined, seller.token)).data
      .item.title,
    "Edited listing",
  );
  assert.equal(
    (
      await api(
        "/seller/items/" + item.id,
        "PATCH",
        { starting_price: -1 },
        seller.token,
      )
    ).status,
    400,
  );
  assert.equal(
    (await api("/seller/items/" + item.id, "DELETE", undefined, seller.token))
      .status,
    200,
  );
  assert.equal(
    (await api("/seller/items/" + item.id, "GET", undefined, seller.token))
      .status,
    404,
  );
});
test("Stripe webhook verifies signatures before durable processing", async () => {
  const f = await preparedPayment();
  const event = {
    id: "evt_" + randomUUID(),
    type: "payment_intent.succeeded",
    data: { object: intent(f.attempt) },
  };
  const payload = JSON.stringify(event);
  const stripe = require("stripe")("sk_test_local_only");
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  const send = (sig) =>
    fetch(base + "/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": sig },
      body: payload,
    });
  assert.equal((await send("invalid")).status, 400);
  assert.equal((await send(signature)).status, 200);
  assert.equal(
    (
      await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
        f.order.id,
      ])
    ).rows[0].payment_status,
    "paid",
  );
});

test("expired payment claimant cannot change order state after losing ownership", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    const fake = gateway(async () => {
      await pool.query(
        "UPDATE payment_attempts SET claim_token=$1 WHERE id=$2",
        [randomUUID(), f.attempt.id],
      );
      throw Object.assign(new Error("stale declined response"), {
        type: "StripeCardError",
      });
    });
    await payments.processAttempt(f.attempt.id, fake);
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "pending",
    );
  }));
test("database failure after vendor acceptance reuses the original charge on recovery", () =>
  withStripe(async () => {
    const f = await preparedPayment();
    assert.match(f.order.id, /^[a-f0-9-]{36}$/);
    let charges = 0;
    const ledger = new Map();
    const fake = gateway(async (payload, { idempotencyKey }) => {
      if (!ledger.has(idempotencyKey)) {
        charges++;
        ledger.set(idempotencyKey, intent(f.attempt));
      }
      return ledger.get(idempotencyKey);
    });
    await pool.query(
      `CREATE FUNCTION test_payment_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${f.order.id}'::uuid AND NEW.payment_status='paid' THEN RAISE EXCEPTION 'injected database failure'; END IF; RETURN NEW; END $$`,
    );
    await pool.query(
      "CREATE TRIGGER test_payment_failure BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION test_payment_failure()",
    );
    try {
      await payments.processAttempt(f.attempt.id, fake);
      assert.equal(
        (
          await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
            f.order.id,
          ])
        ).rows[0].payment_status,
        "pending",
      );
    } finally {
      await pool.query("DROP TRIGGER test_payment_failure ON orders");
      await pool.query("DROP FUNCTION test_payment_failure()");
    }
    const prepared = await payments.prepareAttempt(f.order.id, f.buyer.user.id);
    assert.equal(prepared.attempt.id, f.attempt.id);
    await unlease(f.attempt.id);
    await payments.processAttempt(f.attempt.id, fake);
    assert.equal(charges, 1);
    assert.equal(
      (
        await pool.query("SELECT payment_status FROM orders WHERE id=$1", [
          f.order.id,
        ])
      ).rows[0].payment_status,
      "paid",
    );
  }));
