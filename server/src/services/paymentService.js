const pool = require("../config/db");
const { randomUUID } = require("crypto");
const { AppError } = require("../middleware/error");

function provider() {
  return process.env.PAYMENT_PROVIDER || "stripe";
}
function validatePaymentConfig() {
  if (!["stripe", "demo"].includes(provider()))
    throw new Error("Invalid PAYMENT_PROVIDER");
  if (
    provider() === "demo" &&
    (process.env.NODE_ENV === "production" || process.env.STRIPE_SECRET_KEY)
  ) {
    throw new Error(
      "Demo payments require a non-production environment without Stripe credentials",
    );
  }
}
function paymentsEnabled() {
  return provider() === "demo" || Boolean(process.env.STRIPE_SECRET_KEY);
}
function stripeClient() {
  if (!process.env.STRIPE_SECRET_KEY)
    throw new AppError(
      "Payments are not configured",
      503,
      "PAYMENTS_UNAVAILABLE",
    );
  return require("stripe")(process.env.STRIPE_SECRET_KEY, {
    timeout: 15000,
    maxNetworkRetries: 0,
  });
}
async function prepareAttempt(orderId, buyerId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT * FROM orders WHERE id=$1 AND buyer_id=$2 FOR UPDATE",
      [orderId, buyerId],
    );
    const order = rows[0];
    if (!order) throw new AppError("Order not found", 404, "NOT_FOUND");
    if (order.payment_status === "paid") {
      await client.query("COMMIT");
      return { order };
    }
    if (order.payment_status === "refunded")
      throw new AppError("Order was refunded", 409, "INVALID_STATE");
    if (order.current_payment_attempt_id) {
      const prior = (
        await client.query("SELECT * FROM payment_attempts WHERE id=$1", [
          order.current_payment_attempt_id,
        ])
      ).rows[0];
      if (prior && prior.status !== "failed") {
        await client.query("COMMIT");
        return { attempt: prior, order };
      }
    }
    const { rows: attempts } = await client.query(
      "INSERT INTO payment_attempts(order_id,amount_cents) VALUES($1,$2) RETURNING *",
      [order.id, Math.round(Number(order.amount) * 100)],
    );
    await client.query(
      "UPDATE orders SET current_payment_attempt_id=$1,payment_status='pending' WHERE id=$2",
      [attempts[0].id, order.id],
    );
    await client.query("COMMIT");
    return { attempt: attempts[0], order };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
async function applyIntent(client, intent) {
  const id = intent.metadata?.attempt_id;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return false;
  const { rows } = await client.query(
    "SELECT p.*,o.current_payment_attempt_id FROM payment_attempts p JOIN orders o ON o.id=p.order_id WHERE p.id=$1 FOR UPDATE OF p,o",
    [id],
  );
  const a = rows[0];
  if (!a) return false;
  if (
    Number(intent.amount) !== Number(a.amount_cents) ||
    intent.currency !== a.currency ||
    intent.metadata.order_id !== a.order_id ||
    (a.stripe_payment_intent_id && a.stripe_payment_intent_id !== intent.id)
  )
    throw new AppError("Payment correlation mismatch", 400, "PAYMENT_MISMATCH");
  if (a.status === "succeeded") return true;
  const status =
    intent.status === "succeeded"
      ? "succeeded"
      : intent.status === "requires_action"
        ? "requires_action"
        : intent.status === "requires_payment_method" ||
            intent.status === "canceled"
          ? "failed"
          : "processing";
  await client.query(
    "UPDATE payment_attempts SET status=$1,stripe_payment_intent_id=$2,lease_until=NULL,claim_token=NULL,error=NULL,updated_at=NOW() WHERE id=$3",
    [status, intent.id, a.id],
  );
  if (a.current_payment_attempt_id === a.id)
    await client.query(
      "UPDATE orders SET payment_status=CASE WHEN payment_status='paid' THEN 'paid' ELSE $1 END,stripe_payment_intent_id=$2 WHERE id=$3",
      [
        status === "succeeded"
          ? "paid"
          : status === "failed"
            ? "failed"
            : "pending",
        intent.id,
        a.order_id,
      ],
    );
  return true;
}
async function processAttempt(id, suppliedStripe) {
  const claim = randomUUID();
  const { rows } = await pool.query(
    `UPDATE payment_attempts SET claim_token=$1,lease_until=NOW()+INTERVAL '60 seconds',updated_at=NOW()
    WHERE id=$2 AND status IN ('pending','processing','requires_action') AND (lease_until IS NULL OR lease_until<NOW()) RETURNING *`,
    [claim, id],
  );
  const a = rows[0];
  if (!a) return;
  let contactedStripe = false;
  try {
    const order = (
      await pool.query("SELECT * FROM orders WHERE id=$1", [a.order_id])
    ).rows[0];
    if (provider() === "demo") {
      validatePaymentConfig();
      const intent = {
        id: "demo_" + a.id,
        amount: Number(a.amount_cents),
        currency: a.currency,
        status: "succeeded",
        metadata: { attempt_id: a.id, order_id: a.order_id },
      };
      return await finish(intent, claim);
    }
    const stripe = suppliedStripe || stripeClient();
    let intent;
    if (a.stripe_payment_intent_id) {
      contactedStripe = true;
      intent = await stripe.paymentIntents.retrieve(a.stripe_payment_intent_id);
    } else {
      // Never recreate an uncertain charge beyond Stripe's idempotency retention window.
      if (Date.now() - new Date(a.created_at).getTime() > 23 * 3600000) {
        await pool.query(
          "UPDATE payment_attempts SET status='unknown',error='Reconciliation required before retry',claim_token=NULL,lease_until=NULL WHERE id=$1 AND claim_token=$2",
          [a.id, claim],
        );
        return;
      }
      let payload = a.stripe_request;
      if (!payload) {
        const buyer = (
          await pool.query(
            "SELECT stripe_customer_id FROM buyer_profiles WHERE user_id=$1",
            [order.buyer_id],
          )
        ).rows[0];
        const seller = (
          await pool.query(
            "SELECT stripe_account_id,stripe_onboarding_complete FROM seller_profiles WHERE user_id=$1",
            [order.seller_id],
          )
        ).rows[0];
        if (
          !buyer?.stripe_customer_id ||
          !seller?.stripe_account_id ||
          !seller.stripe_onboarding_complete
        )
          throw new AppError(
            "Buyer card and seller payment onboarding are required",
            409,
            "PAYMENT_SETUP_REQUIRED",
          );
        const methods = await stripe.paymentMethods.list({
          customer: buyer.stripe_customer_id,
          type: "card",
        });
        if (!methods.data[0])
          throw new AppError(
            "Save a card before paying",
            409,
            "PAYMENT_METHOD_REQUIRED",
          );
        payload = {
          amount: Number(a.amount_cents),
          currency: a.currency,
          customer: buyer.stripe_customer_id,
          payment_method: methods.data[0].id,
          off_session: true,
          confirm: true,
          transfer_data: { destination: seller.stripe_account_id },
          application_fee_amount: Math.round(Number(a.amount_cents) * 0.05),
          metadata: { attempt_id: a.id, order_id: a.order_id },
        };
        const saved = await pool.query(
          "UPDATE payment_attempts SET stripe_request=$1 WHERE id=$2 AND claim_token=$3 RETURNING id",
          [payload, a.id, claim],
        );
        if (!saved.rows[0]) return;
      }
      contactedStripe = true;
      intent = await stripe.paymentIntents.create(payload, {
        idempotencyKey: a.id,
      });
    }
    await finish(intent, claim);
  } catch (e) {
    const intent = e.payment_intent || e.raw?.payment_intent;
    if (intent?.id) await finish(intent, claim);
    else {
      // Network/unknown results retain the same attempt and key. Only known pre-charge failures are terminal.
      const terminal =
        (!contactedStripe && e.isOperational) || e.type === "StripeCardError";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const owned = await client.query(
          "UPDATE payment_attempts SET status=$1,error=$2,lease_until=NOW()+INTERVAL '30 seconds',claim_token=NULL WHERE id=$3 AND claim_token=$4 RETURNING id",
          [terminal ? "failed" : "pending", e.message, a.id, claim],
        );
        if (terminal && owned.rows[0])
          await client.query(
            "UPDATE orders SET payment_status='failed' WHERE id=$1 AND current_payment_attempt_id=$2 AND payment_status<>'paid'",
            [a.order_id, a.id],
          );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
  }
}
async function finish(intent, claim) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const owned = await client.query(
      "SELECT id FROM payment_attempts WHERE id=$1 AND claim_token=$2 FOR UPDATE",
      [intent.metadata.attempt_id, claim],
    );
    if (owned.rows[0]) await applyIntent(client, intent);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
async function payOrder(id, buyerId) {
  validatePaymentConfig();
  if (!paymentsEnabled())
    throw new AppError(
      "Payments are not configured",
      503,
      "PAYMENTS_UNAVAILABLE",
    );
  const { attempt } = await prepareAttempt(id, buyerId);
  if (attempt) await processAttempt(attempt.id);
  const order = (await pool.query("SELECT * FROM orders WHERE id=$1", [id]))
    .rows[0];
  const state = order.current_payment_attempt_id
    ? (
        await pool.query(
          "SELECT status,error FROM payment_attempts WHERE id=$1",
          [order.current_payment_attempt_id],
        )
      ).rows[0]
    : null;
  let clientSecret;
  if (
    state?.status === "requires_action" &&
    order.stripe_payment_intent_id &&
    provider() === "stripe"
  )
    clientSecret = (
      await stripeClient().paymentIntents.retrieve(
        order.stripe_payment_intent_id,
      )
    ).client_secret;
  return {
    order,
    paid: order.payment_status === "paid",
    mode: provider(),
    payment_state: state?.status,
    message: state?.error,
    client_secret: clientSecret,
  };
}
async function handleEvent(event) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO payment_events(id,payload) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [event.id, event],
    );
    const record = (
      await client.query(
        "SELECT * FROM payment_events WHERE id=$1 FOR UPDATE",
        [event.id],
      )
    ).rows[0];
    if (
      !record.processed_at &&
      (await applyIntent(client, record.payload.data.object))
    )
      await client.query(
        "UPDATE payment_events SET processed_at=NOW() WHERE id=$1",
        [event.id],
      );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
let recovering = false;
async function recoverPayments() {
  if (recovering || !paymentsEnabled()) return;
  recovering = true;
  try {
    const events = await pool.query(
      "SELECT payload FROM payment_events WHERE processed_at IS NULL ORDER BY created_at LIMIT 50",
    );
    for (const e of events.rows) await handleEvent(e.payload);
    const orders = await pool.query(
      "SELECT id,buyer_id FROM orders WHERE payment_status='pending' AND current_payment_attempt_id IS NULL LIMIT 20",
    );
    for (const o of orders.rows) await payOrder(o.id, o.buyer_id);
    const pending = await pool.query(
      "SELECT id FROM payment_attempts WHERE status IN ('pending','processing') AND (lease_until IS NULL OR lease_until<NOW()) LIMIT 20",
    );
    for (const a of pending.rows) await processAttempt(a.id);
  } finally {
    recovering = false;
  }
}
module.exports = {
  validatePaymentConfig,
  paymentsEnabled,
  prepareAttempt,
  processAttempt,
  payOrder,
  handleEvent,
  recoverPayments,
};
