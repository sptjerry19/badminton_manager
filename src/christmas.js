// Trang quà Giáng sinh: bạn bè treo điều ước, admin đặt ảnh quà cho từng người.
// Mỗi người bạn được nhận diện bằng một mã bí mật (token) do server cấp; DB chỉ giữ hash của mã.
const crypto = require("crypto");
const express = require("express");

const LIMITS = { name: 60, wish: 600, gift: 160, note: 160, maxWishes: 500 };
// Ảnh gửi dạng base64 trong JSON; giữ dưới giới hạn 2 MB của express.json.
const MAX_IMAGE_BYTES = 1.2 * 1024 * 1024;
const IMAGE_RE = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function newToken() {
  return crypto.randomBytes(18).toString("base64url");
}

function isToken(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(value);
}

function cleanText(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function validateWish(body) {
  const wish = {
    name: cleanText(body?.name, LIMITS.name),
    wish: cleanText(body?.wish, LIMITS.wish),
    gift: cleanText(body?.gift, LIMITS.gift),
  };
  if (!wish.name || !wish.wish || !wish.gift) {
    throw Object.assign(new Error("Bạn cần điền tên, lời chúc và món quà mong muốn."), { status: 400 });
  }
  return wish;
}

// Trả về { mime, buffer } hoặc ném lỗi 400.
function parseImageDataUrl(dataUrl) {
  const match = IMAGE_RE.exec(String(dataUrl || ""));
  if (!match) {
    throw Object.assign(new Error("Ảnh quà phải là JPEG, PNG, WebP hoặc GIF."), { status: 400 });
  }
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error("Ảnh quà quá lớn (tối đa 1,2 MB)."), { status: 400 });
  }
  return { mime: match[1], buffer };
}

function createChristmasRouter({ pool, requireAdmin }) {
  const router = express.Router();
  let ready = null;

  function ensureTables() {
    if (!ready) {
      ready = pool
        .query(`
          CREATE TABLE IF NOT EXISTS christmas_wishes (
            id BIGSERIAL PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            wish TEXT NOT NULL,
            gift TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            gift_image BYTEA,
            gift_mime TEXT NOT NULL DEFAULT '',
            gift_note TEXT NOT NULL DEFAULT '',
            gift_at TIMESTAMPTZ
          );
        `)
        .catch((error) => {
          ready = null;
          throw error;
        });
    }
    return ready;
  }

  const wrap = (fn) => async (req, res) => {
    try {
      await ensureTables();
      await fn(req, res);
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error("Christmas API:", error.message);
      res.status(status).json({ message: status >= 500 ? "Có lỗi khi xử lý, thử lại sau nhé." : error.message });
    }
  };

  const tokenFrom = (req) => {
    const token = req.get("x-wish-token") || req.query.token;
    return isToken(token) ? token : null;
  };

  const publicWish = (row) =>
    row && {
      name: row.name,
      wish: row.wish,
      gift: row.gift,
      updatedAt: row.updated_at,
      hasGift: Boolean(row.gift_at),
      giftNote: row.gift_at ? row.gift_note : "",
      giftAt: row.gift_at,
    };

  // Người bạn: xem điều ước và quà của chính mình.
  router.get(
    "/me",
    wrap(async (req, res) => {
      const token = tokenFrom(req);
      if (!token) return res.json({ wish: null });
      const { rows } = await pool.query(
        "SELECT name, wish, gift, updated_at, gift_note, gift_at FROM christmas_wishes WHERE token_hash = $1",
        [hashToken(token)],
      );
      res.set("Cache-Control", "no-store");
      return res.json({ wish: publicWish(rows[0]) || null });
    }),
  );

  // Người bạn: treo mới hoặc sửa điều ước.
  router.post(
    "/wish",
    wrap(async (req, res) => {
      const data = validateWish(req.body);
      const token = tokenFrom(req);
      if (token) {
        const { rows } = await pool.query(
          `UPDATE christmas_wishes SET name = $2, wish = $3, gift = $4, updated_at = NOW()
           WHERE token_hash = $1
           RETURNING name, wish, gift, updated_at, gift_note, gift_at`,
          [hashToken(token), data.name, data.wish, data.gift],
        );
        if (rows[0]) return res.json({ token, wish: publicWish(rows[0]) });
      }
      const { rows: countRows } = await pool.query("SELECT COUNT(*)::int AS n FROM christmas_wishes");
      if (countRows[0].n >= LIMITS.maxWishes) {
        return res.status(429).json({ message: "Chiếc tất đã đầy, ông già Noel không nhận thêm thư nữa." });
      }
      const fresh = newToken();
      const { rows } = await pool.query(
        `INSERT INTO christmas_wishes (token_hash, name, wish, gift) VALUES ($1, $2, $3, $4)
         RETURNING name, wish, gift, updated_at, gift_note, gift_at`,
        [hashToken(fresh), data.name, data.wish, data.gift],
      );
      return res.status(201).json({ token: fresh, wish: publicWish(rows[0]) });
    }),
  );

  // Người bạn: ảnh quà của chính mình.
  router.get(
    "/me/gift-image",
    wrap(async (req, res) => {
      const token = tokenFrom(req);
      if (!token) return res.status(404).end();
      const { rows } = await pool.query(
        "SELECT gift_image, gift_mime FROM christmas_wishes WHERE token_hash = $1 AND gift_at IS NOT NULL",
        [hashToken(token)],
      );
      if (!rows[0]?.gift_image) return res.status(404).end();
      res.set({ "Content-Type": rows[0].gift_mime, "Cache-Control": "private, no-store" });
      return res.send(rows[0].gift_image);
    }),
  );

  // Admin: kiểm tra quyền (trang dùng để hiện nút Xưởng quà).
  router.get("/admin/status", (req, res) => res.json({ admin: req.session?.role === "admin" }));

  router.get(
    "/admin/wishes",
    requireAdmin,
    wrap(async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT id, name, wish, gift, created_at, updated_at, gift_note, gift_at
         FROM christmas_wishes ORDER BY updated_at DESC`,
      );
      res.set("Cache-Control", "no-store");
      return res.json({
        wishes: rows.map((row) => ({
          id: String(row.id),
          name: row.name,
          wish: row.wish,
          gift: row.gift,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          hasGift: Boolean(row.gift_at),
          giftNote: row.gift_note,
          giftAt: row.gift_at,
        })),
      });
    }),
  );

  router.get(
    "/admin/wishes/:id/gift-image",
    requireAdmin,
    wrap(async (req, res) => {
      const { rows } = await pool.query(
        "SELECT gift_image, gift_mime FROM christmas_wishes WHERE id = $1 AND gift_at IS NOT NULL",
        [Number(req.params.id) || 0],
      );
      if (!rows[0]?.gift_image) return res.status(404).end();
      res.set({ "Content-Type": rows[0].gift_mime, "Cache-Control": "private, no-store" });
      return res.send(rows[0].gift_image);
    }),
  );

  // Admin: đặt hoặc cập nhật quà. Bỏ trống ảnh thì giữ ảnh cũ và chỉ sửa lời nhắn.
  router.put(
    "/admin/wishes/:id/gift",
    requireAdmin,
    wrap(async (req, res) => {
      const id = Number(req.params.id) || 0;
      const note = cleanText(req.body?.note, LIMITS.note);
      let result;
      if (req.body?.imageDataUrl) {
        const { mime, buffer } = parseImageDataUrl(req.body.imageDataUrl);
        result = await pool.query(
          `UPDATE christmas_wishes SET gift_image = $2, gift_mime = $3, gift_note = $4, gift_at = NOW()
           WHERE id = $1 RETURNING id`,
          [id, buffer, mime, note],
        );
      } else {
        result = await pool.query(
          `UPDATE christmas_wishes SET gift_note = $2, gift_at = NOW()
           WHERE id = $1 AND gift_image IS NOT NULL RETURNING id`,
          [id, note],
        );
        if (!result.rowCount) {
          const exists = await pool.query("SELECT 1 FROM christmas_wishes WHERE id = $1", [id]);
          if (exists.rowCount) return res.status(400).json({ message: "Chọn ảnh món quà trước đã nhé." });
        }
      }
      if (!result.rowCount) return res.status(404).json({ message: "Không tìm thấy điều ước này." });
      return res.json({ ok: true });
    }),
  );

  router.delete(
    "/admin/wishes/:id/gift",
    requireAdmin,
    wrap(async (req, res) => {
      await pool.query(
        "UPDATE christmas_wishes SET gift_image = NULL, gift_mime = '', gift_note = '', gift_at = NULL WHERE id = $1",
        [Number(req.params.id) || 0],
      );
      return res.json({ ok: true });
    }),
  );

  router.delete(
    "/admin/wishes/:id",
    requireAdmin,
    wrap(async (req, res) => {
      await pool.query("DELETE FROM christmas_wishes WHERE id = $1", [Number(req.params.id) || 0]);
      return res.json({ ok: true });
    }),
  );

  return router;
}

module.exports = {
  createChristmasRouter,
  validateWish,
  parseImageDataUrl,
  cleanText,
  hashToken,
  isToken,
  LIMITS,
  MAX_IMAGE_BYTES,
};
