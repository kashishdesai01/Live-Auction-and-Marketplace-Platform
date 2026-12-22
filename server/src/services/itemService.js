const pool = require("../config/db");
const { AppError } = require("../middleware/error");

function validateItem(data) {
  if (
    typeof data.title !== "string" ||
    data.title.trim().length < 3 ||
    data.title.length > 255
  )
    throw new AppError(
      "Title must be 3–255 characters",
      400,
      "VALIDATION_ERROR",
    );
  for (const field of ["starting_price", "reserve_price"])
    if (
      data[field] !== undefined &&
      data[field] !== null &&
      (!/^\d+(\.\d{1,2})?$/.test(String(data[field])) ||
        Number(data[field]) <= 0)
    )
      throw new AppError(
        "Use positive prices with at most two decimal places",
        400,
        "VALIDATION_ERROR",
      );
  if (
    data.reserve_price &&
    Number(data.reserve_price) < Number(data.starting_price)
  )
    throw new AppError(
      "Reserve must meet starting price",
      400,
      "INVALID_RESERVE",
    );
  if (!["new", "like_new", "good", "fair", "poor"].includes(data.condition))
    throw new AppError("Invalid condition", 400, "VALIDATION_ERROR");
  if (
    data.image_urls &&
    (!Array.isArray(data.image_urls) ||
      data.image_urls.length > 10 ||
      data.image_urls.some(
        (url) => typeof url !== "string" || !/^https?:\/\//.test(url),
      ))
  )
    throw new AppError("Use uploaded image URLs", 400, "INVALID_IMAGE");
}
async function createItem(sellerId, data) {
  validateItem(data);
  const {
    title,
    description,
    category_id,
    subcategory_id,
    image_urls,
    condition,
    starting_price,
    reserve_price,
  } = data;

  const { rows } = await pool.query(
    `INSERT INTO items (seller_id, title, description, category_id, subcategory_id, image_urls, condition, starting_price, reserve_price, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft')
     RETURNING *`,
    [
      sellerId,
      title,
      description,
      category_id,
      subcategory_id || null,
      image_urls || [],
      condition,
      starting_price,
      reserve_price || null,
    ],
  );
  return rows[0];
}

async function updateItem(sellerId, itemId, data) {
  const existing = await getItemById(itemId);
  if (!existing) throw new AppError("Item not found", 404, "NOT_FOUND");
  if (existing.seller_id !== sellerId)
    throw new AppError("Not your item", 403, "FORBIDDEN");
  validateItem({ ...existing, ...data });
  if (existing.status !== "draft")
    throw new AppError("Only draft items can be edited", 409, "INVALID_STATE");
  if (data.status !== undefined)
    throw new AppError(
      "Status changes require an auction transition",
      400,
      "INVALID_STATE",
    );

  const fields = [
    "title",
    "description",
    "category_id",
    "subcategory_id",
    "image_urls",
    "condition",
    "starting_price",
    "reserve_price",
  ];
  const updates = [];
  const values = [];
  let idx = 1;

  for (const field of fields) {
    if (data[field] !== undefined) {
      updates.push(`${field} = $${idx++}`);
      values.push(data[field]);
    }
  }
  if (updates.length === 0) return existing;

  updates.push(`updated_at = NOW()`);
  values.push(itemId);

  const { rows } = await pool.query(
    `UPDATE items SET ${updates.join(", ")} WHERE id = $${idx} AND status='draft' RETURNING *`,
    values,
  );
  if (!rows[0])
    throw new AppError("Item is no longer a draft", 409, "INVALID_STATE");
  return rows[0];
}

async function deleteItem(sellerId, itemId) {
  const existing = await getItemById(itemId);
  if (!existing) throw new AppError("Item not found", 404, "NOT_FOUND");
  if (existing.seller_id !== sellerId)
    throw new AppError("Not your item", 403, "FORBIDDEN");

  if (existing.status !== "draft")
    throw new AppError("Only draft items can be deleted", 409, "INVALID_STATE");
  const result = await pool.query(
    "DELETE FROM items WHERE id=$1 AND status='draft' RETURNING id",
    [itemId],
  );
  if (!result.rows[0])
    throw new AppError("Item is no longer a draft", 409, "INVALID_STATE");
  return { deleted: true };
}

async function getSellerItems(sellerId, { status, page = 1, limit = 20 } = {}) {
  page = Math.max(1, Number(page) || 1);
  limit = Math.min(100, Math.max(1, Number(limit) || 24));
  const offset = (page - 1) * limit;
  const conditions = ["i.seller_id = $1"];
  const values = [sellerId];
  let idx = 2;

  if (status) {
    conditions.push(`i.status = $${idx++}`);
    values.push(status);
  }

  const { rows } = await pool.query(
    `SELECT i.*, a.id AS auction_id, a.status AS auction_status, c.name as category_name, sc.name as subcategory_name,
            (SELECT COUNT(*) FROM auctions a WHERE a.item_id = i.id) as auction_count
     FROM items i
     LEFT JOIN auctions a ON a.item_id=i.id AND a.status IN ('scheduled','live')
     LEFT JOIN categories c ON c.id = i.category_id
     LEFT JOIN categories sc ON sc.id = i.subcategory_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY i.created_at DESC LIMIT $${idx++} OFFSET $${idx}`,
    [...values, limit, offset],
  );
  return rows;
}

async function getItemById(itemId) {
  const { rows } = await pool.query(
    `SELECT i.*, u.display_name as seller_name, u.avatar_url as seller_avatar,
            sp.storefront_name, sp.avg_rating as seller_rating, sp.is_verified_seller,
            c.name as category_name, sc.name as subcategory_name
     FROM items i
     JOIN users u ON u.id = i.seller_id
     LEFT JOIN seller_profiles sp ON sp.user_id = i.seller_id
     LEFT JOIN categories c ON c.id = i.category_id
     LEFT JOIN categories sc ON sc.id = i.subcategory_id
     WHERE i.id = $1`,
    [itemId],
  );
  return rows[0] || null;
}

async function getItems({
  q,
  category_id,
  subcategory_id,
  condition,
  price_min,
  price_max,
  sort = "newest",
  page = 1,
  limit = 24,
} = {}) {
  const conditions = ["i.status = 'active'", "a.id IS NOT NULL"];
  const values = [];
  let idx = 1;

  if (category_id) {
    const slot = idx++;
    conditions.push(
      `(i.category_id=$${slot} OR i.category_id IN (SELECT id FROM categories WHERE parent_id=$${slot}))`,
    );
    values.push(category_id);
  }
  if (subcategory_id) {
    conditions.push(`i.subcategory_id = $${idx++}`);
    values.push(subcategory_id);
  }
  if (condition) {
    conditions.push(`i.condition = $${idx++}`);
    values.push(condition);
  }
  if (price_min) {
    conditions.push(`i.starting_price >= $${idx++}`);
    values.push(price_min);
  }
  if (price_max) {
    conditions.push(`i.starting_price <= $${idx++}`);
    values.push(price_max);
  }
  if (q) {
    conditions.push(`i.search_vector @@ plainto_tsquery('english', $${idx++})`);
    values.push(q);
  }

  const orderMap = {
    newest: "i.created_at DESC",
    price_asc: "i.starting_price ASC",
    price_desc: "i.starting_price DESC",
    ending_soon: "a.end_time ASC NULLS LAST",
    most_bids: "(SELECT COUNT(*) FROM bids WHERE auction_id=a.id) DESC",
  };
  const orderBy = orderMap[sort] || "i.created_at DESC";
  page = Math.max(1, Number(page) || 1);
  limit = Math.min(100, Math.max(1, Number(limit) || 24));
  const offset = (page - 1) * limit;

  const { rows } = await pool.query(
    `SELECT i.*, COUNT(*) OVER() AS total_count, c.name as category_name, sc.name as subcategory_name,
            a.id as auction_id, a.status as auction_status, a.end_time, a.current_price
     FROM items i
     LEFT JOIN categories c ON c.id = i.category_id
     LEFT JOIN categories sc ON sc.id = i.subcategory_id
     LEFT JOIN auctions a ON a.item_id = i.id AND a.status IN ('live','scheduled')
     WHERE ${conditions.join(" AND ")}
     ORDER BY ${orderBy}, i.id
     LIMIT $${idx++} OFFSET $${idx}`,
    [...values, limit, offset],
  );
  return rows;
}

module.exports = {
  createItem,
  updateItem,
  deleteItem,
  getSellerItems,
  getItemById,
  getItems,
};
