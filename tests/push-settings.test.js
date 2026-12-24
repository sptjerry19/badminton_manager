const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Thay module thật bằng bản giả: không đọc .env, không chạm Postgres hay Firebase.
function stub(id, exports) {
  const file = require.resolve(id, { paths: [path.join(__dirname, "..")] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const members = ["a", "b", "c"].map((id) => ({ memberId: id, name: `Member ${id}`, active: true }));
const ledgerSession = {
  id: "s1", date: "2026-12-24", court: "Sân 1", totalFee: 100000,
  shares: [{ memberId: "a" }, { memberId: "b" }, { memberId: "" }],
};
let mutes = new Set();
let sentTokens = [];

const db = {
  getMembers: async () => members,
  getPushMutes: async () => mutes,
  setPushEnabled: async (enabled) => { enabled ? mutes.delete("*") : mutes.add("*"); },
  setPushRecipients: async ({ selected, muted }) => {
    selected.forEach((id) => mutes.delete(id));
    muted.forEach((id) => mutes.add(id));
  },
  getPushTokensForMemberKey: async (id) => [`token-${id}`],
  createBasicSession: async () => ledgerSession,
  getBasicLedger: async () => [ledgerSession],
  createNotice: async ({ content }) => ({ content }),
  getWeeklyReminderAudience: async () => ({
    session: null,
    members: members.map((m) => ({ ...m, tokens: [`token-${m.memberId}`], debtBalance: 0, basicUnpaid: 0 })),
  }),
};

process.env.VERCEL = ""; // cookie phiên không cần HTTPS khi test
process.env.ADMIN_PASSWORD = "test-password";
process.env.CRON_SECRET = "test-cron";
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ private_key: "k", client_email: "e" });
stub("dotenv", { config() {} });
stub("connect-pg-simple", (session) => session.MemoryStore);
stub("firebase-admin/app", { cert: (x) => x, getApps: () => [], initializeApp: () => ({}) });
stub("firebase-admin/messaging", {
  getMessaging: () => ({
    async sendEachForMulticast({ tokens }) {
      sentTokens.push(...tokens);
      return { successCount: tokens.length, failureCount: 0, responses: tokens.map(() => ({ success: true })) };
    },
  }),
});
stub("./src/postgres", new Proxy(db, { get: (target, key) => target[key] || (async () => {}) }));

const app = require("../server");

let server, origin, cookie;
test.before(async () => {
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${origin}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "admin", password: "test-password" }),
  });
  cookie = response.headers.get("set-cookie").split(";")[0];
});
test.after(() => server.close());
test.beforeEach(() => { mutes = new Set(); sentTokens = []; });

async function call(method, url, body, headers = { cookie }) {
  const response = await fetch(origin + url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test("tắt chung thì không gửi gì, dữ liệu vẫn lưu", async () => {
  const off = await call("PATCH", "/api/push/settings", { enabled: false });
  assert.equal(off.data.enabled, false);
  const notice = await call("POST", "/api/notices", { content: "Xin chào" });
  assert.equal(notice.data.ok, true);
  assert.match(notice.data.message, /đang tắt/);
  const weekly = await call("POST", "/api/push/test");
  assert.match(weekly.data.message, /đang tắt/);
  assert.deepEqual(sentTokens, []);

  await call("PATCH", "/api/push/settings", { enabled: true });
  await call("POST", "/api/notices", { content: "Xin chào" });
  assert.deepEqual(sentTokens.sort(), ["token-a", "token-b", "token-c"]);
});

test("người bị bỏ chọn không nhận thông báo và nhắc lịch", async () => {
  const saved = await call("PUT", "/api/push/recipients", { selected: ["a", "c"], muted: ["b"] });
  assert.deepEqual(saved.data.mutedMemberIds, ["b"]);
  await call("POST", "/api/notices", { content: "Xin chào" });
  assert.deepEqual(sentTokens.sort(), ["token-a", "token-c"]);
  sentTokens = [];
  await call("POST", "/api/push/test");
  assert.deepEqual(sentTokens.sort(), ["token-a", "token-c"]);
});

test("tính tiền chỉ gửi người trong buổi và chưa bị bỏ chọn", async () => {
  await call("POST", "/api/basic/sessions", {});
  assert.deepEqual(sentTokens.sort(), ["token-a", "token-b"]);
  sentTokens = [];
  mutes.add("b");
  await call("POST", "/api/basic/notify");
  assert.deepEqual(sentTokens, ["token-a"]);
});

test("chặn người không phải admin và dữ liệu sai", async () => {
  assert.equal((await call("GET", "/api/push/settings", undefined, {})).status, 401);
  assert.equal((await call("PATCH", "/api/push/settings", { enabled: "false" })).status, 400);
  assert.equal((await call("PUT", "/api/push/recipients", { selected: ["a"] })).status, 400);
  assert.equal(mutes.size, 0);
});
