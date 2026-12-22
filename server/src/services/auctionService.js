const pool = require("../config/db");
const redis = require("../config/redis");
const { AppError } = require("../middleware/error");
const { randomUUID } = require("crypto");

function money(value) {
  const text = String(value);
  if (
    !/^\d+(\.\d{1,2})?$/.test(text) ||
    Number(value) <= 0 ||
    Number(value) > 9999999999.99
  ) {
    throw new AppError(
      "Use a positive amount with at most two decimal places",
      400,
      "INVALID_AMOUNT",
    );
  }
  return Math.round(Number(value) * 100);
}
function dates(start, end, increment) {
  if (
    !Number.isFinite(new Date(start).getTime()) ||
    !Number.isFinite(new Date(end).getTime()) ||
    new Date(end) <= new Date(start)
  ) {
    throw new AppError("End time must follow start time", 400, "INVALID_TIME");
  }
  money(increment);
}
async function createAuction(
  sellerId,
  { item_id, start_time, end_time, bid_increment = 1, reserve_price },
) {
  dates(start_time, end_time, bid_increment);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: items } = await client.query(
      "SELECT * FROM items WHERE id=$1 AND seller_id=$2 FOR UPDATE",
      [item_id, sellerId],
    );
    if (!items[0] || items[0].status !== "draft")
      throw new AppError("Item not available", 409, "INVALID_STATE");
    if (
      reserve_price !== undefined &&
      reserve_price !== null &&
      money(reserve_price) < money(items[0].starting_price)
    )
      throw new AppError(
        "Reserve must meet the starting price",
        400,
        "INVALID_RESERVE",
      );
    if (reserve_price !== undefined)
      await client.query("UPDATE items SET reserve_price=$1 WHERE id=$2", [
        reserve_price,
        item_id,
      ]);
    if (
      require("./paymentService").paymentsEnabled() &&
      process.env.PAYMENT_PROVIDER !== "demo"
    ) {
      const profile = (
        await client.query(
          "SELECT stripe_onboarding_complete FROM seller_profiles WHERE user_id=$1",
          [sellerId],
        )
      ).rows[0];
      if (!profile?.stripe_onboarding_complete)
        throw new AppError(
          "Complete payment onboarding before scheduling",
          409,
          "PAYMENT_SETUP_REQUIRED",
        );
    }
    const { rows } = await client.query(
      `INSERT INTO auctions(item_id,start_time,end_time,current_price,bid_increment,status)
      VALUES($1,$2,$3,$4,$5,'scheduled') RETURNING *`,
      [item_id, start_time, end_time, items[0].starting_price, bid_increment],
    );
    await client.query("UPDATE items SET status='active' WHERE id=$1", [
      item_id,
    ]);
    await client.query("COMMIT");
    return rows[0];
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
async function updateAuction(sellerId, id, data) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT a.*,i.seller_id FROM auctions a JOIN items i ON i.id=a.item_id WHERE a.id=$1 FOR UPDATE OF a",
      [id],
    );
    const a = rows[0];
    if (!a) throw new AppError("Auction not found", 404, "NOT_FOUND");
    if (a.seller_id !== sellerId)
      throw new AppError("Not your auction", 403, "FORBIDDEN");
    if (a.status !== "scheduled")
      throw new AppError(
        "Only scheduled auctions can be edited",
        409,
        "INVALID_STATE",
      );
    const start = data.start_time ?? a.start_time,
      end = data.end_time ?? a.end_time,
      increment = data.bid_increment ?? a.bid_increment;
    dates(start, end, increment);
    const result = await client.query(
      "UPDATE auctions SET start_time=$1,end_time=$2,bid_increment=$3 WHERE id=$4 RETURNING *",
      [start, end, increment, id],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
async function placeBid(auctionId, bidderId, amount, key) {
  const cents = money(amount);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      key || "",
    )
  )
    throw new AppError("UUID bid key required", 400, "INVALID_KEY");
  const client = await pool.connect();
  let bid, previous, categoryId, version;
  try {
    await client.query("BEGIN");
    // Global key lock prevents cross-auction replays racing the uniqueness check.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      key,
    ]);
    const replay = await client.query(
      "SELECT * FROM bids WHERE idempotency_key=$1",
      [key],
    );
    if (replay.rows[0]) {
      const b = replay.rows[0];
      if (
        b.auction_id !== auctionId ||
        b.bidder_id !== bidderId ||
        money(b.amount) !== cents
      )
        throw new AppError(
          "Bid key already used for another request",
          409,
          "IDEMPOTENCY_CONFLICT",
        );
      await client.query("COMMIT");
      return {
        accepted: true,
        duplicate: true,
        newPrice: Number(b.amount),
        bid: b,
      };
    }
    const { rows } = await client.query(
      "SELECT a.*,i.seller_id,i.category_id,i.status AS item_status FROM auctions a JOIN items i ON i.id=a.item_id WHERE a.id=$1 FOR UPDATE OF a,i",
      [auctionId],
    );
    const a = rows[0];
    const { rows: clock } = await client.query(
      "SELECT clock_timestamp() AS now",
    );
    if (
      !a ||
      a.status !== "live" ||
      a.item_status !== "active" ||
      new Date(a.end_time) <= clock[0].now ||
      new Date(a.start_time) > clock[0].now
    ) {
      await client.query("ROLLBACK");
      return { accepted: false, reason: "ended" };
    }
    if (a.seller_id === bidderId) {
      await client.query("ROLLBACK");
      return { accepted: false, reason: "own_bid" };
    }
    if (cents < money(a.current_price) + money(a.bid_increment)) {
      await client.query("ROLLBACK");
      return { accepted: false, reason: "too_low" };
    }
    const prior = await client.query(
      "SELECT bidder_id FROM bids WHERE auction_id=$1 AND status='active'",
      [auctionId],
    );
    previous = prior.rows[0]?.bidder_id;
    categoryId = a.category_id;
    if (previous === bidderId) {
      await client.query("ROLLBACK");
      return { accepted: false, reason: "already_highest" };
    }
    await client.query(
      "UPDATE bids SET status='outbid' WHERE auction_id=$1 AND status='active'",
      [auctionId],
    );
    const result = await client.query(
      "INSERT INTO bids(auction_id,bidder_id,amount,idempotency_key,status) VALUES($1,$2,$3,$4,'active') RETURNING *",
      [auctionId, bidderId, (cents / 100).toFixed(2), key],
    );
    bid = result.rows[0];
    version = (
      await client.query(
        "UPDATE auctions SET current_price=$1,version=version+1 WHERE id=$2 RETURNING version",
        [bid.amount, auctionId],
      )
    ).rows[0].version;
    if (previous)
      await client.query(
        "INSERT INTO notifications(user_id,type,payload) VALUES($1,'outbid',$2)",
        [
          previous,
          JSON.stringify({
            auction_id: auctionId,
            new_high_bid: Number(bid.amount),
          }),
        ],
      );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  // Ancillary services cannot turn a committed bid into an HTTP failure.
  try {
    await redis
      .multi()
      .lpush(`bid_velocity:${auctionId}`, Date.now())
      .ltrim(`bid_velocity:${auctionId}`, 0, 499)
      .expire(`bid_velocity:${auctionId}`, 3600)
      .exec();
  } catch (e) {
    console.warn("Bid velocity unavailable:", e.message);
  }
  try {
    if (categoryId)
      await require("./categoryService").incrementAffinity(
        bidderId,
        categoryId,
        "bid",
      );
  } catch (e) {
    console.warn("Affinity unavailable:", e.message);
  }
  try {
    const name = await pool.query(
      "SELECT display_name FROM users WHERE id=$1",
      [bidderId],
    );
    require("../sockets")
      .getIO()
      .to(`auction_${auctionId}`)
      .emit("bid_placed", {
        auctionId,
        newPrice: Number(bid.amount),
        version,
        bid: { ...bid, bidder_name: name.rows[0]?.display_name },
      });
  } catch (e) {
    console.warn("Bid broadcast unavailable:", e.message);
  }
  return {
    accepted: true,
    newPrice: Number(bid.amount),
    bid,
    outbidUserId: previous,
  };
}
async function endAuction(id) {
  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT a.*,i.reserve_price,i.title AS item_title,i.seller_id FROM auctions a JOIN items i ON i.id=a.item_id WHERE a.id=$1 AND a.status='live' AND a.end_time<=clock_timestamp() FOR UPDATE OF a,i",
      [id],
    );
    const a = rows[0];
    if (!a) {
      await client.query("ROLLBACK");
      return null;
    }
    const bids = await client.query(
      "SELECT * FROM bids WHERE auction_id=$1 ORDER BY amount DESC LIMIT 1",
      [id],
    );
    const top = bids.rows[0],
      winner =
        top &&
        (!a.reserve_price || Number(top.amount) >= Number(a.reserve_price))
          ? top
          : null;
    await client.query(
      "UPDATE auctions SET status='ended',winner_id=$1,final_price=$2,version=version+1 WHERE id=$3",
      [winner?.bidder_id ?? null, winner?.amount ?? null, id],
    );
    await client.query(
      "UPDATE bids SET status='outbid' WHERE auction_id=$1 AND status='active'",
      [id],
    );
    if (winner)
      await client.query("UPDATE bids SET status='won' WHERE id=$1", [
        winner.id,
      ]);
    await client.query("UPDATE items SET status=$1 WHERE id=$2", [
      winner ? "sold" : "ended",
      a.item_id,
    ]);
    let order = null;
    if (winner) {
      const orders = await client.query(
        "INSERT INTO orders(auction_id,buyer_id,seller_id,amount) VALUES($1,$2,$3,$4) RETURNING *",
        [id, winner.bidder_id, a.seller_id, winner.amount],
      );
      order = orders.rows[0];
      await client.query(
        "INSERT INTO notifications(user_id,type,payload) VALUES($1,'won',$2)",
        [
          winner.bidder_id,
          JSON.stringify({
            auction_id: id,
            item_title: a.item_title,
            order_id: order.id,
            final_price: winner.amount,
          }),
        ],
      );
    }
    await client.query("COMMIT");
    result = {
      auction: {
        ...a,
        status: "ended",
        winner_id: winner?.bidder_id ?? null,
        final_price: winner?.amount ?? null,
      },
      order,
      winner,
    };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  if (result.order && require("./paymentService").paymentsEnabled()) {
    try {
      await require("./paymentService").payOrder(
        result.order.id,
        result.order.buyer_id,
      );
    } catch (e) {
      console.warn("Automatic payment deferred:", e.message);
    }
  }
  return result;
}

async function getAuction(auctionId) {
  const { rows } = await pool.query(
    `SELECT a.*, i.title as item_title, i.description, i.image_urls, i.condition,
            i.seller_id, u.display_name as seller_name, sp.storefront_name,
            sp.avg_rating as seller_rating, sp.is_verified_seller,
            c.name as category_name,
            (SELECT COUNT(*) FROM bids b WHERE b.auction_id=a.id) as bid_count
     FROM auctions a
     JOIN items i ON i.id=a.item_id
     JOIN users u ON u.id=i.seller_id
     LEFT JOIN seller_profiles sp ON sp.user_id=i.seller_id
     LEFT JOIN categories c ON c.id=i.category_id
     WHERE a.id=$1`,
    [auctionId],
  );
  return rows[0] || null;
}

async function getAuctionBids(auctionId, limit = 50) {
  const { rows } = await pool.query(
    `SELECT b.*, u.display_name as bidder_name
     FROM bids b JOIN users u ON u.id=b.bidder_id
     WHERE b.auction_id=$1
     ORDER BY b.placed_at DESC LIMIT $2`,
    [auctionId, limit],
  );
  return rows;
}

async function getLiveStats(auctionId) {
  const auction = await getAuction(auctionId);
  if (!auction) throw new AppError("Auction not found", 404, "NOT_FOUND");

  // Compute bid velocity from Redis
  const velocityKey = `bid_velocity:${auctionId}`;
  const timestamps = await redis.lrange(velocityKey, 0, -1);
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const recentBids = timestamps.filter((t) => parseInt(t) > fiveMinAgo).length;
  const bidsPerMinute = recentBids / 5;

  return {
    ...auction,
    viewer_count: require("../sockets").viewerCount(auctionId),
    bids_per_minute: bidsPerMinute,
    recent_bid_count: recentBids,
  };
}

module.exports = {
  createAuction,
  updateAuction,
  placeBid,
  endAuction,
  getAuction,
  getAuctionBids,
  getLiveStats,
};
