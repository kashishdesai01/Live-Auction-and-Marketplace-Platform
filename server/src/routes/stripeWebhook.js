const router = require("express").Router();
router.post("/", async (req, res, next) => {
  if (!process.env.STRIPE_WEBHOOK_SECRET)
    return res
      .status(503)
      .json({
        error: {
          code: "WEBHOOK_UNAVAILABLE",
          message: "Webhook is not configured",
        },
      });
  let event;
  try {
    event = require("stripe")(
      process.env.STRIPE_SECRET_KEY || "sk_test_not_configured",
    ).webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch {
    return res
      .status(400)
      .json({
        error: {
          code: "INVALID_SIGNATURE",
          message: "Invalid webhook signature",
        },
      });
  }
  if (
    ![
      "payment_intent.succeeded",
      "payment_intent.payment_failed",
      "payment_intent.requires_action",
    ].includes(event.type)
  )
    return res.json({ received: true });
  if (!event.data.object.metadata?.attempt_id)
    return res.json({ received: true });
  try {
    await require("../services/paymentService").handleEvent(event);
    res.json({ received: true });
  } catch (e) {
    next(e);
  }
});
module.exports = router;
