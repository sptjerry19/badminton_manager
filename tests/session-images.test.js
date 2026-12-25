// Cần Postgres trống dùng riêng cho test, không đọc .env:
//   TEST_POSTGRES_URL=postgres://postgres:x@localhost:5432/postgres npm run test:sessions
const test = require("node:test");
const assert = require("node:assert/strict");

const url = process.env.TEST_POSTGRES_URL;
const bytes = Buffer.from("anh dat san gia lap ".repeat(200));
const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;

test("ảnh đặt sân và khởi động", { skip: !url && "thiếu TEST_POSTGRES_URL" }, async (t) => {
  process.env.POSTGRES_URL = url;
  process.env.ADMIN_PASSWORD = "test-password";
  const dotenv = require.resolve("dotenv");
  require.cache[dotenv] = { id: dotenv, filename: dotenv, loaded: true, exports: { config() {} } };
  const db = require("../src/postgres");
  // Hai instance cùng khởi động trên DB trống không được lỗi.
  await Promise.all([db.initializeDatabase(), db.initializeDatabase()]);
  const app = require("../server");
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.close();
    await db.pool.end();
  });

  const login = await fetch(`${origin}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "admin", password: "test-password" }),
  });
  const headers = { cookie: login.headers.get("set-cookie").split(";")[0] };
  const { sessionId } = await db.createSession({ date: "2099-01-01", time: "18:00", pollQuestion: "Áo màu gì?" });
  const [member] = await db.getMembers();

  await t.test("danh sách chỉ chứa đường dẫn, ảnh tải riêng và cache được", async () => {
    const booked = await db.bookVoteSession(sessionId, dataUrl);
    const path = booked.bookingImageUrl;
    assert.match(path, new RegExp(`^/api/sessions/${sessionId}/booking-image\\?v=`));
    const boot = await (await fetch(`${origin}/api/bootstrap`, { headers })).json();
    assert.equal(boot.voteSessions[0].bookingImageUrl, path);
    assert.equal(boot.sessions[0].bookingImageUrl, path);
    assert.equal((await db.getUpcomingSessionForMember(member.name)).bookingImageUrl, path);
    assert.ok(!JSON.stringify(boot).includes("base64"));

    const image = await fetch(origin + path, { headers });
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.match(image.headers.get("cache-control"), /private.*immutable/);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    assert.equal((await fetch(origin + path)).status, 401);
    assert.equal((await fetch(`${origin}/api/sessions/none/booking-image`, { headers })).status, 404);
  });

  await t.test("đổi ảnh thì đường dẫn đổi, đường dẫn http giữ nguyên", async () => {
    const before = (await db.getSessionById(sessionId)).bookingImageUrl;
    const other = dataUrl.replace("base64,YW", "base64,YX"); // khác nội dung, cùng độ dài
    assert.equal(other.length, dataUrl.length);
    assert.notEqual((await db.bookVoteSession(sessionId, other)).bookingImageUrl, before);
    const link = "https://example.com/san.jpg";
    assert.equal((await db.bookVoteSession(sessionId, link)).bookingImageUrl, link);
  });

  await t.test("đồng bộ Sheets vẫn lấy ảnh gốc", async () => {
    await db.bookVoteSession(sessionId, dataUrl);
    const snapshot = await db.getSnapshotForSheetSync();
    assert.equal(snapshot.sessions.find((item) => item.sessionId === sessionId).bookingImageUrl, dataUrl);
  });

  await t.test("khởi động lại không tạo bảng lại nhưng vẫn dọn phiên hết hạn", async () => {
    await db.pool.query(
      `INSERT INTO login_sessions(sid, sess, expire) VALUES ('old', '{}', NOW() - INTERVAL '1 day')`,
    );
    const original = db.pool.query;
    let count = 0;
    db.pool.query = function counted(...args) {
      count += 1;
      return original.apply(this, args);
    };
    try {
      await db.initializeDatabase();
      assert.equal(count, 2);
      count = 0;
      await original.call(db.pool, `UPDATE schema_version SET version = 'cũ'`);
      await db.initializeDatabase();
      assert.ok(count > 40, `chỉ chạy ${count} query`);
    } finally {
      db.pool.query = original;
    }
    const old = await db.pool.query(`SELECT 1 FROM login_sessions WHERE sid = 'old'`);
    assert.equal(old.rows.length, 0);
  });

  await t.test("instance khác treo khi đang giữ khóa thì vẫn khởi động được", async () => {
    const stuck = await db.pool.connect();
    try {
      await stuck.query("BEGIN");
      await stuck.query("SELECT pg_advisory_xact_lock(hashtext('schema_version'))");
      await db.pool.query(`UPDATE schema_version SET version = 'cũ'`);
      await db.initializeDatabase();
      const { rows } = await db.pool.query(`SELECT version FROM schema_version`);
      assert.notEqual(rows[0].version, "cũ");
    } finally {
      await stuck.query("ROLLBACK");
      stuck.release();
    }
  });

  await t.test("vote và khóa vote vẫn chạy", async () => {
    await db.respondToSession({ sessionId, memberName: member.name, status: "yes" });
    const locked = await db.setVoteLocked(sessionId, true);
    assert.equal(locked.voteLocked, true);
    const [session] = await db.listVoteSessions({ memberName: member.name });
    assert.equal(session.myStatus, "yes");
  });
});
