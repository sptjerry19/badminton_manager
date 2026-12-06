const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const {
  createChristmasRouter,
  validateWish,
  parseImageDataUrl,
  cleanText,
  MAX_IMAGE_BYTES,
} = require("../src/christmas");

// Pool giả: chỉ hiểu đúng các câu SQL mà router dùng.
function fakePool() {
  const rows = [];
  let nextId = 1;
  const now = () => new Date().toISOString();
  const pick = (r) => r && { ...r };
  return {
    rows,
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      if (q.startsWith("CREATE TABLE")) return { rows: [], rowCount: 0 };
      if (q.startsWith("SELECT COUNT(*)")) return { rows: [{ n: rows.length }] };
      if (q.startsWith("INSERT INTO christmas_wishes")) {
        const [token_hash, name, wish, gift] = params;
        const row = { id: nextId++, token_hash, name, wish, gift, created_at: now(), updated_at: now(), gift_image: null, gift_mime: "", gift_note: "", gift_at: null };
        rows.push(row);
        return { rows: [pick(row)], rowCount: 1 };
      }
      if (q.startsWith("UPDATE christmas_wishes SET name")) {
        const row = rows.find((r) => r.token_hash === params[0]);
        if (!row) return { rows: [], rowCount: 0 };
        Object.assign(row, { name: params[1], wish: params[2], gift: params[3], updated_at: now() });
        return { rows: [pick(row)], rowCount: 1 };
      }
      if (q.startsWith("SELECT gift_image, gift_mime FROM christmas_wishes WHERE token_hash")) {
        const row = rows.find((r) => r.token_hash === params[0] && r.gift_at);
        return { rows: row ? [pick(row)] : [] };
      }
      if (q.startsWith("SELECT gift_image, gift_mime FROM christmas_wishes WHERE id")) {
        const row = rows.find((r) => r.id === params[0] && r.gift_at);
        return { rows: row ? [pick(row)] : [] };
      }
      if (q.includes("FROM christmas_wishes WHERE token_hash")) {
        const row = rows.find((r) => r.token_hash === params[0]);
        return { rows: row ? [pick(row)] : [] };
      }
      if (q.includes("FROM christmas_wishes ORDER BY")) return { rows: rows.map(pick) };
      if (q.startsWith("UPDATE christmas_wishes SET gift_image = $2")) {
        const row = rows.find((r) => r.id === params[0]);
        if (!row) return { rows: [], rowCount: 0 };
        Object.assign(row, { gift_image: params[1], gift_mime: params[2], gift_note: params[3], gift_at: now() });
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (q.startsWith("UPDATE christmas_wishes SET gift_note")) {
        const row = rows.find((r) => r.id === params[0] && r.gift_image);
        if (!row) return { rows: [], rowCount: 0 };
        Object.assign(row, { gift_note: params[1], gift_at: now() });
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (q.startsWith("SELECT 1 FROM christmas_wishes")) {
        const n = rows.filter((r) => r.id === params[0]).length;
        return { rows: [], rowCount: n };
      }
      if (q.startsWith("UPDATE christmas_wishes SET gift_image = NULL")) {
        const row = rows.find((r) => r.id === params[0]);
        if (row) Object.assign(row, { gift_image: null, gift_mime: "", gift_note: "", gift_at: null });
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (q.startsWith("DELETE FROM christmas_wishes")) {
        const i = rows.findIndex((r) => r.id === params[0]);
        if (i >= 0) rows.splice(i, 1);
        return { rows: [], rowCount: i >= 0 ? 1 : 0 };
      }
      throw new Error("SQL chưa được giả lập: " + q);
    },
  };
}

async function startApp() {
  const pool = fakePool();
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  // Giả lập session: header x-test-role quyết định quyền.
  app.use((req, _res, next) => {
    const role = req.get("x-test-role");
    req.session = role ? { authenticated: true, role } : {};
    next();
  });
  const requireAdmin = (req, res, next) =>
    req.session.role === "admin" ? next() : res.status(403).json({ message: "forbidden" });
  app.use("/api/christmas", createChristmasRouter({ pool, requireAdmin }));
  const server = await new Promise((ok) => {
    const s = app.listen(0, () => ok(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/christmas`;
  const call = async (path, { method = "GET", body, token, role } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers["X-Wish-Token"] = token;
    if (role) headers["x-test-role"] = role;
    const res = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    const type = res.headers.get("content-type") || "";
    const data = type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, type };
  };
  return { pool, server, call };
}

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("validateWish làm sạch và bắt buộc đủ trường", () => {
  assert.deepEqual(validateWish({ name: "  An ", wish: "Chúc\u0007 vui", gift: "Sách" }), {
    name: "An",
    wish: "Chúc vui",
    gift: "Sách",
  });
  assert.throws(() => validateWish({ name: "An", wish: "", gift: "x" }), /điền tên/);
  assert.equal(cleanText("a".repeat(100), 60).length, 60);
});

test("parseImageDataUrl chỉ nhận ảnh hợp lệ và giới hạn dung lượng", () => {
  assert.equal(parseImageDataUrl(PNG_1PX).mime, "image/png");
  assert.throws(() => parseImageDataUrl("data:text/html;base64,PGI+"), /JPEG, PNG/);
  const big = "data:image/jpeg;base64," + Buffer.alloc(MAX_IMAGE_BYTES + 10).toString("base64");
  assert.throws(() => parseImageDataUrl(big), /quá lớn/);
});

test("luồng đầy đủ: treo tất, chưa có quà, admin đặt quà, bạn mở quà", async (t) => {
  const { pool, server, call } = await startApp();
  t.after(() => server.close());

  // Chưa có mã: không có điều ước.
  assert.deepEqual((await call("/me")).data, { wish: null });

  // Treo tất lần đầu: server cấp mã, DB chỉ giữ hash.
  const created = await call("/wish", { method: "POST", body: { name: "An", wish: "Chúc vui", gift: "Găng tay" } });
  assert.equal(created.status, 201);
  const token = created.data.token;
  assert.match(token, /^[A-Za-z0-9_-]{20,64}$/);
  assert.notEqual(pool.rows[0].token_hash, token);
  assert.equal(created.data.wish.hasGift, false);

  // Sửa điều ước bằng mã cũ: không tạo bản ghi mới.
  const edited = await call("/wish", { method: "POST", token, body: { name: "An", wish: "Chúc vui hơn", gift: "Găng tay len" } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.token, token);
  assert.equal(pool.rows.length, 1);

  // Chưa có quà.
  assert.equal((await call("/me", { token })).data.wish.hasGift, false);
  assert.equal((await call("/me/gift-image", { token })).status, 404);

  // Người thường không vào được xưởng quà.
  assert.equal((await call("/admin/wishes")).status, 403);
  assert.equal((await call("/admin/wishes", { role: "user" })).status, 403);
  assert.equal((await call("/admin/status")).data.admin, false);

  // Admin thấy danh sách, không thấy mã.
  const list = await call("/admin/wishes", { role: "admin" });
  assert.equal(list.data.wishes.length, 1);
  assert.equal(list.data.wishes[0].wish, "Chúc vui hơn");
  assert.equal("token_hash" in list.data.wishes[0], false);
  const id = list.data.wishes[0].id;

  // Chỉ sửa lời nhắn khi chưa có ảnh: bị từ chối.
  const noImage = await call(`/admin/wishes/${id}/gift`, { method: "PUT", role: "admin", body: { note: "Hi" } });
  assert.equal(noImage.status, 400);

  // Đặt quà.
  const put = await call(`/admin/wishes/${id}/gift`, { method: "PUT", role: "admin", body: { imageDataUrl: PNG_1PX, note: "Giáng sinh vui!" } });
  assert.equal(put.status, 200);

  const me = (await call("/me", { token })).data.wish;
  assert.equal(me.hasGift, true);
  assert.equal(me.giftNote, "Giáng sinh vui!");
  const img = await call("/me/gift-image", { token });
  assert.equal(img.status, 200);
  assert.equal(img.type, "image/png");
  assert.equal(img.data.subarray(1, 4).toString(), "PNG");

  // Mã khác không xem được quà của An.
  const other = await call("/wish", { method: "POST", body: { name: "Bình", wish: "Vui", gift: "Kẹo" } });
  assert.equal((await call("/me/gift-image", { token: other.data.token })).status, 404);

  // Sửa lời nhắn, giữ ảnh.
  await call(`/admin/wishes/${id}/gift`, { method: "PUT", role: "admin", body: { note: "Thương!" } });
  assert.equal((await call("/me", { token })).data.wish.giftNote, "Thương!");

  // Gỡ quà rồi xoá điều ước.
  await call(`/admin/wishes/${id}/gift`, { method: "DELETE", role: "admin" });
  assert.equal((await call("/me", { token })).data.wish.hasGift, false);
  await call(`/admin/wishes/${id}`, { method: "DELETE", role: "admin" });
  assert.equal((await call("/me", { token })).data.wish, null);
});

test("mã không hợp lệ bị bỏ qua và tạo điều ước mới", async (t) => {
  const { pool, server, call } = await startApp();
  t.after(() => server.close());
  const r = await call("/wish", { method: "POST", token: "bad token!", body: { name: "C", wish: "W", gift: "G" } });
  assert.equal(r.status, 201);
  assert.equal(pool.rows.length, 1);
  assert.equal((await call("/wish", { method: "POST", body: { name: "", wish: "W", gift: "G" } })).status, 400);
});
