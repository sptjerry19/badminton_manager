// Cần Postgres trống dùng riêng cho test, không đọc .env:
//   TEST_POSTGRES_URL=postgres://postgres:x@localhost:5432/postgres npm run test:club
const test = require("node:test");
const assert = require("node:assert/strict");

const url = process.env.TEST_POSTGRES_URL;

test("đăng nhập, chuyển khoản, vote, lịch cố định, trận đấu", { skip: !url && "thiếu TEST_POSTGRES_URL" }, async (t) => {
  process.env.POSTGRES_URL = url;
  process.env.ADMIN_PASSWORD = "test-password";
  process.env.CRON_SECRET = "test-cron";
  process.env.VERCEL = "";
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ private_key: "k", client_email: "e" });
  const stub = (id, exports) => {
    const file = require.resolve(id);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  const pushed = [];
  stub("dotenv", { config() {} });
  stub("firebase-admin/app", { cert: (x) => x, getApps: () => [], initializeApp: () => ({}) });
  stub("firebase-admin/messaging", {
    getMessaging: () => ({
      async sendEachForMulticast({ tokens, notification }) {
        tokens.forEach((token) => pushed.push([token, notification.body]));
        return { successCount: tokens.length, failureCount: 0, responses: tokens.map(() => ({ success: true })) };
      },
    }),
  });

  const db = require("../src/postgres");
  const club = require("../src/club");
  await db.initializeDatabase();
  const app = require("../server");
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  t.after(async () => {
    server.close();
    await db.pool.end();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (cookie, method, path, body) => {
    const response = await fetch(origin + path, {
      method,
      headers: { "Content-Type": "application/json", ...(cookie && { cookie }) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0], ...(await response.json()) };
  };

  const [a, b, c, d, e] = await db.getMembers();
  for (const [index, member] of [a, b, c, d].entries()) {
    await db.updateMemberProfile(member.memberId, { phoneNumber: `090000000${index}` });
    await db.upsertPushToken(member.memberId, `token-${member.name}`);
  }
  const admin = (await call("", "POST", "/api/login", { mode: "admin", password: "test-password" })).cookie;
  const login = async (member, phoneNumber) =>
    call("", "POST", "/api/tournament/login", { mode: "user", memberName: member.name, phoneNumber });
  const balance = async (member) => db.getMemberCreditBalanceById(member.memberId);
  const play = (member, fee, extra = {}) =>
    db.createBasicSession({ date: "2026-12-24", court: "Sân 1", courtFee: fee, memberIds: [member.memberId], ...extra });

  await t.test("đăng nhập phải đúng số đã lưu và không ghi đè số", async () => {
    assert.equal((await login(a, "0999999999")).status, 400);
    assert.match((await login(e, "0900000000")).message, /chưa có số điện thoại/);
    assert.equal((await call("", "POST", "/api/login", { mode: "user", memberName: a.name, phoneNumber: "0999999999" })).status, 400);
    assert.equal((await login(a, "+84 900 000 000")).status, 200);
    assert.equal((await login(a, "900000000")).status, 200);
    assert.equal((await db.getMembers()).find((item) => item.memberId === a.memberId).phoneNumber, "0900000000");
    assert.ok(!JSON.stringify(await call("", "GET", "/api/login-options")).includes("09000"));
  });
  const userA = (await login(a, "0900000000")).cookie;
  const userB = (await login(b, "0900000001")).cookie;

  await t.test("tiền thừa đã trừ được hoàn khi bỏ đánh dấu hoặc xóa buổi, không hoàn hai lần", async () => {
    await db.addMemberCredit({ memberId: c.memberId, amount: 70000 });
    const first = await play(c, 50000);
    const second = await play(c, 40000);
    await db.settleBasicPerson({ memberId: c.memberId });
    assert.equal(await balance(c), 0);
    await db.setBasicSharePaid(first.shares[0].id, false);
    await db.setBasicSharePaid(first.shares[0].id, false);
    assert.equal(await balance(c), 50000);
    await db.deleteBasicSession(second.id);
    assert.equal(await balance(c), 70000);

    await db.settleBasicPerson({ memberId: c.memberId });
    assert.equal(await balance(c), 20000);
    const used = (await db.getPaymentHistory(c.memberId)).find((item) => item.kind === "use" && item.amount === 50000);
    await db.deleteMemberCredit(used.creditId);
    await db.setBasicSharePaid(first.shares[0].id, false);
    assert.equal(await balance(c), 70000);

    // Chiều ngược lại: bỏ đánh dấu trước thì dòng trừ tiền không còn để xóa.
    await db.settleBasicPerson({ memberId: c.memberId });
    await db.setBasicSharePaid(first.shares[0].id, false);
    const left = (await db.getPaymentHistory(c.memberId)).filter((item) => item.creditId && item.kind !== "credit");
    for (const item of left) await db.deleteMemberCredit(item.creditId);
    assert.equal(await balance(c), 70000);
  });

  await t.test("báo chuyển khoản: xác nhận chỉ tất toán các khoản lúc báo", async () => {
    await play(a, 100000);
    await db.addMemberCredit({ memberId: a.memberId, amount: 30000 });
    assert.equal((await call(userA, "POST", "/api/payment-claims", { amount: 100000 })).status, 400);
    await call(admin, "POST", "/api/push/subscribe", { token: "token-admin" });
    pushed.length = 0;
    const { claim } = await call(userA, "POST", "/api/payment-claims", { amount: 70000 });
    assert.equal(claim.amount, 70000);
    assert.deepEqual(pushed.map((item) => item[0]), ["token-admin"]);
    assert.equal((await call(userA, "POST", "/api/payment-claims", { amount: 70000 })).status, 400);
    assert.equal((await call(userA, "PATCH", `/api/payment-claims/${claim.claimId}`, { confirm: true })).status, 403);

    const later = await play(a, 60000);
    const results = await Promise.all([1, 2].map(() => call(admin, "PATCH", `/api/payment-claims/${claim.claimId}`, { confirm: true })));
    assert.deepEqual(results.map((item) => item.status).sort(), [200, 400]);
    assert.equal(await balance(a), 0);
    const ledger = await call(userA, "GET", "/api/basic");
    assert.deepEqual(ledger.sessions.flatMap((item) => item.shares).filter((item) => !item.paid).map((item) => item.id), [later.shares[0].id]);
    assert.equal(ledger.claim.status, "confirmed");
  });

  await t.test("yêu cầu lệch với sổ thì không xác nhận được; tất toán thẳng thì yêu cầu tự xong", async () => {
    const { claim } = await call(userA, "POST", "/api/payment-claims", { amount: 60000 });
    const [share] = (await call(userA, "GET", "/api/basic")).sessions.flatMap((item) => item.shares).filter((item) => !item.paid);
    await db.setBasicSharePaid(share.id, true);
    assert.match((await call(admin, "PATCH", `/api/payment-claims/${claim.claimId}`, { confirm: true })).message, /từ chối/);
    assert.equal((await club.listPendingClaims()).length, 1);
    const rejected = await call(admin, "PATCH", `/api/payment-claims/${claim.claimId}`, { confirm: false, reason: "Chưa thấy tiền" });
    assert.deepEqual(rejected.claims, []);
    assert.equal((await call(userA, "GET", "/api/basic")).claim.reason, "Chưa thấy tiền");

    await db.addMemberCredit({ memberId: a.memberId, amount: -20000, kind: "debt" });
    await call(userA, "POST", "/api/payment-claims", { amount: 20000 });
    await db.settleBasicPerson({ memberId: a.memberId });
    assert.equal(await balance(a), 0);
    assert.deepEqual(await club.listPendingClaims(), []);
  });

  await t.test("nợ từ lúc còn là khách cũng báo chuyển khoản được, tiền thừa vẫn hoàn lại", async () => {
    const old = await db.createBasicSession({ date: "2026-12-20", court: "Sân 1", courtFee: 50000, guestNames: ["Khách Cũ"] });
    const member = await db.createMember({ name: "Khách Cũ", phoneNumber: "0911222333" });
    const cookie = (await login(member, "0911222333")).cookie;
    await db.addMemberCredit({ memberId: member.memberId, amount: 20000 });
    const { claim, message } = await call(cookie, "POST", "/api/payment-claims", { amount: 30000 });
    assert.equal(claim?.amount, 30000, message);
    const own = await play(member, 5000);
    await db.settleBasicPerson({ memberId: member.memberId });
    assert.equal((await club.listPendingClaims()).length, 1, "khoản cũ chưa trả nên yêu cầu chưa xong");
    await db.deleteBasicSession(own.id);
    assert.equal((await call(admin, "PATCH", `/api/payment-claims/${claim.claimId}`, { confirm: true })).status, 200);
    assert.equal(await balance(member), 0);
    await db.setBasicSharePaid(old.shares[0].id, false);
    assert.equal(await balance(member), 20000);
    await db.deleteBasicSession(old.id);
    await db.deleteMember(member.memberId);
  });

  await t.test("không đổi tên hay đăng ký trùng tên thành viên khác được, kể cả khác hoa thường", async () => {
    const outsider = await call("", "POST", "/api/tournament/register", { name: "Người Lạ", phoneNumber: "0988777666" });
    const profile = (name) =>
      call(outsider.cookie, "POST", "/api/tournament/profile", { name, gender: "Nam", level: 5, joinSummary: true, eventIds: ["MD", "XD"] });
    const stolen = await profile(a.name.toUpperCase());
    assert.match(stolen.message, /đã có trong danh sách/);
    assert.ok(!JSON.stringify(stolen).includes("0900000000"));
    assert.equal((await profile("người lạ")).member?.memberId, outsider.member.memberId);
    await assert.rejects(db.createMember({ name: a.name.toUpperCase() }), /đã có trong danh sách/);
    await db.deleteMember(outsider.member.memberId);
  });

  await t.test("tên @admin không nhận được tin của admin", async () => {
    const fake = await db.createMember({ name: "@admin", phoneNumber: "0988777666" });
    await db.upsertPushToken(fake.memberId, "token-fake");
    assert.ok(!(await db.getPushTokensForMemberKey("@admin")).includes("token-fake"));
    await db.deleteMember(fake.memberId);
  });

  await t.test("thành viên chỉ thấy sổ và hoạt động của mình", async () => {
    const shared = await db.createBasicSession({ date: "2026-12-23", court: "Sân 2", courtFee: 90000, memberIds: [a.memberId, b.memberId], guestNames: [{ name: "Khách B", invitedBy: b.memberId }, "Khách lẻ"] });
    assert.deepEqual(shared.shares.map((item) => [item.memberName, item.memberId, item.guest]).sort(), [
      [a.name, a.memberId, false], [b.name, b.memberId, false], ["Khách B", b.memberId, true], ["Khách lẻ", "", true],
    ].sort());
    const mine = await call(userA, "GET", "/api/basic");
    assert.ok(mine.sessions.every((item) => item.shares.every((share) => share.memberId === a.memberId)));
    assert.equal(mine.sessions.find((item) => item.id === shared.id).peopleCount, 4);
    assert.deepEqual((await call(userB, "GET", "/api/basic")).sessions[0].shares.length, 2);
    const activity = await call(userB, "GET", "/api/me/activity");
    assert.deepEqual(activity.months, [{ month: "2026-12", sessions: 1, total: 46000 }].map((item) => ({ ...item, total: activity.months[0].total })));
    await db.settleBasicPerson({ memberId: b.memberId });
    assert.equal((await call(userB, "GET", "/api/me/activity")).history.length, 2);
    assert.ok((await call(userB, "GET", "/api/me/activity")).history.some((item) => item.content.includes("khách Khách B")));
  });

  const vote = (sessionId, member, status) => db.respondToSession({ sessionId, memberName: member.name, status });
  const statuses = async (sessionId) =>
    Object.fromEntries((await db.getSessionParticipants(sessionId)).map((item) => [item.memberName, item.status]));

  await t.test("đủ chỗ thì vào hàng chờ, có người hủy thì người kế tiếp lên và được báo", async () => {
    const { sessionId } = await db.createSession({ date: "2099-01-01", time: "18:00", maxPlayers: 2 });
    await vote(sessionId, a, "yes");
    await vote(sessionId, b, "yes");
    const waiting = await vote(sessionId, c, "yes");
    assert.deepEqual([waiting.status, waiting.position], ["waiting", 1]);
    assert.equal((await vote(sessionId, d, "yes")).position, 2);
    await vote(sessionId, a, "yes"); // bấm lại không mất chỗ
    assert.equal((await statuses(sessionId))[a.name], "yes");
    const [listed] = await db.listVoteSessions({ memberName: c.name });
    assert.deepEqual([listed.myStatus, listed.stats.yes, listed.stats.waiting], ["waiting", 2, 2]);

    pushed.length = 0;
    await call(userB, "POST", `/api/sessions/${sessionId}/respond`, { status: "no" });
    assert.deepEqual(pushed.map((item) => item[0]), [`token-${c.name}`]);
    assert.equal((await statuses(sessionId))[c.name], "yes");
    assert.equal((await statuses(sessionId))[d.name], "waiting");
    const raised = await db.updateSessionLimits(sessionId, { maxPlayers: "" });
    assert.deepEqual(raised.promoted.map((item) => item.memberName), [d.name]);
  });

  await t.test("vote cùng lúc không vượt số chỗ", async () => {
    const { sessionId } = await db.createSession({ date: "2099-01-02", time: "18:00", maxPlayers: 2 });
    const results = await Promise.all([a, b, c, d].map((member) => vote(sessionId, member, "yes")));
    assert.equal(results.filter((item) => item.status === "yes").length, 2);
    assert.equal(Object.values(await statuses(sessionId)).filter((item) => item === "yes").length, 2);
  });

  await t.test("quá hạn thì thành viên không vote được, admin vẫn được", async () => {
    await assert.rejects(db.createSession({ date: "2099-01-03", time: "18:00", voteDeadline: "2099-01-03T19:00" }), /trước giờ chơi/);
    const { sessionId } = await db.createSession({ date: "2099-01-03", time: "18:00", voteDeadline: "2020-01-01T10:00" });
    await assert.rejects(vote(sessionId, a, "yes"), /hết hạn/);
    await db.respondToSession({ sessionId, memberName: a.name, status: "yes", isAdmin: true });
    await db.updateSessionLimits(sessionId, { voteDeadline: "2099-01-03T12:00" });
    assert.equal((await db.getSessionById(sessionId)).voteDeadline, "2099-01-03T05:00:00.000Z");
    await vote(sessionId, b, "no");
    pushed.length = 0;
    const reminded = await call(admin, "POST", `/api/sessions/${sessionId}/remind`);
    assert.equal(reminded.push.unanswered, (await db.getMembers()).length - 2);
    assert.deepEqual(pushed.map((item) => item[0]).sort(), [c, d].map((item) => `token-${item.name}`).sort());
  });

  await t.test("dẫn khách: chỉ khi đã tham gia, không đụng thành viên hay khách người khác", async () => {
    const { sessionId } = await db.createSession({ date: "2099-01-04", time: "18:00" });
    const add = (cookie, guestName) => call(cookie, "POST", `/api/sessions/${sessionId}/guests`, { guestName });
    assert.equal((await add(userA, "Nam")).status, 400);
    await vote(sessionId, a, "yes");
    await vote(sessionId, b, "yes");
    assert.equal((await add(userA, "Nam")).status, 200);
    assert.equal((await add(userB, "nam")).status, 400);
    assert.equal((await add(userA, c.name.toUpperCase())).status, 400);
    assert.equal((await add(admin, c.name)).status, 400);
    const nam = (await db.getSessionParticipants(sessionId)).find((item) => item.memberName === "Nam");
    assert.equal(nam.invitedBy, a.memberId);
    assert.equal((await call(userB, "DELETE", `/api/sessions/${sessionId}/guests/${nam.memberId}`)).status, 400);
    assert.equal((await call(admin, "DELETE", `/api/sessions/${sessionId}/guests/${c.memberId}`)).status, 400);
    assert.equal((await add(admin, "Nam")).result.guestId, nam.memberId);
    assert.equal((await db.getSessionParticipants(sessionId)).find((item) => item.memberName === "Nam").invitedBy, a.memberId);
    assert.equal((await vote(sessionId, a, "no")).guestsOut, 1);
    assert.equal((await statuses(sessionId)).Nam, "no");
    assert.equal((await call(userA, "DELETE", `/api/sessions/${sessionId}/guests/${nam.memberId}`)).status, 200);

    await vote(sessionId, a, "yes");
    await call(userA, "POST", `/api/sessions/${sessionId}/guests`, { guestName: "Khách Mới" });
    const joined = await db.createMember({ name: "Khách Mới" });
    await vote(sessionId, joined, "yes");
    await vote(sessionId, a, "no");
    assert.equal((await statuses(sessionId))["Khách Mới"], "yes");
    await db.deleteMember(joined.memberId);
  });

  await t.test("lịch cố định tạo đúng một buổi, buổi đã hủy không tạo lại", async () => {
    // 2026-12-28 là thứ Hai; lịch thứ Tư, tạo trước 2 ngày.
    await club.createSchedule({ weekday: 3, time: "19:00", location: "Sân A", daysBefore: 2, deadlineHours: 24, maxPlayers: 8 });
    assert.deepEqual(await club.createDueSessions(new Date("2026-12-27T03:00:00Z")), []);
    const monday = new Date("2026-12-28T03:00:00Z");
    const runs = await Promise.all([club.createDueSessions(monday), club.createDueSessions(monday)]);
    assert.equal(runs.flat().length, 1);
    const created = (await db.listVoteSessions({ limit: null })).find((item) => item.date === "2026-12-30");
    assert.deepEqual([created.time, created.maxPlayers, created.voteDeadline], ["19:00", 8, "2026-12-29T12:00:00.000Z"]);
    await db.cancelVoteSession(created.sessionId);
    assert.deepEqual(await club.createDueSessions(monday), []);
    // Đúng ngày nhưng đã qua giờ chơi thì tính tuần sau.
    assert.deepEqual(await club.createDueSessions(new Date("2026-12-30T13:00:00Z")), []);
    await assert.rejects(club.createSchedule({ weekday: 3, time: "19:00", daysBefore: 9 }), /từ 1 đến 6/);
    for (const item of await club.listSchedules()) await club.deleteSchedule(item.scheduleId);
  });

  await t.test("xếp lại giữ trận đã có kết quả và không đụng buổi khác cùng ngày", async () => {
    const today = db.vietnamToday();
    const open = async (time) => {
      const { sessionId } = await db.createSession({ date: today, time });
      for (const member of [a, b, c, d]) await vote(sessionId, member, "yes");
      await call(admin, "POST", `/api/sessions/${sessionId}/matches`, { roundCount: 2 });
      return sessionId;
    };
    const [one, two] = [await open("18:00"), await open("20:00")];
    const matches = async (sessionId) => (await call(admin, "GET", `/api/matches?date=${today}&sessionId=${sessionId}`)).matches;
    const [first] = await matches(one);
    assert.equal((await matches(two)).length, 2);
    const save = (cookie, body) => call(cookie, "PATCH", `/api/matches/${first.id}/result`, body);
    assert.equal((await save(userA, { winner: "A" })).status, 403);
    assert.equal((await save(admin, { winner: "A", scoreA: 15, scoreB: 21 })).status, 400);
    assert.equal((await save(admin, { winner: "A", scoreA: 21, scoreB: 15 })).status, 200);

    await call(admin, "POST", `/api/sessions/${one}/matches`, { roundCount: 1 });
    const after = await matches(one);
    assert.deepEqual(after.map((item) => [item.round, item.winner]), [[1, "A"], [2, ""]]);
    assert.equal((await matches(two)).length, 2);

    const { rankings } = await call(userA, "GET", "/api/rankings?period=month");
    assert.deepEqual(rankings.map((item) => [item.rank, item.points]), [[1, 10], [1, 10], [3, -10], [3, -10]]);
    await save(admin, { winner: "" });
    assert.deepEqual((await call(userA, "GET", "/api/rankings")).rankings, []);
  });

  await t.test("Sheets giữ hạn vote, số chỗ và người dẫn khách khi nạp lại", async () => {
    const { sessionId } = await db.createSession({ date: "2099-02-01", time: "18:00", maxPlayers: 5, voteDeadline: "2099-02-01T12:00" });
    await vote(sessionId, a, "yes");
    await call(userA, "POST", `/api/sessions/${sessionId}/guests`, { guestName: "Hoa" });
    const before = (await db.listVoteSessions({ limit: null })).find((item) => item.sessionId === sessionId);
    const snapshot = JSON.parse(JSON.stringify(await db.getSnapshotForSheetSync()));
    await db.replaceAllDataFromSnapshot(snapshot);
    const after = (await db.listVoteSessions({ limit: null })).find((item) => item.sessionId === sessionId);
    assert.deepEqual(after, before);
  });

  await t.test("việc hằng ngày chạy hết và nhắc buổi sắp hết hạn", async () => {
    const soon = new Date(Date.now() + 3600000);
    const { sessionId } = await db.createSession({ date: "2099-03-01", time: "18:00", voteDeadline: soon.toISOString() });
    await vote(sessionId, a, "yes");
    pushed.length = 0;
    const response = await fetch(`${origin}/api/cron/today-play`, { headers: { authorization: "Bearer test-cron" } });
    const result = await response.json();
    assert.deepEqual([response.status, result.created, result.reminded], [200, [], 1]);
    const reminded = pushed.filter((item) => item[1].includes("chưa trả lời")).map((item) => item[0]);
    assert.deepEqual(reminded.sort(), [b, c, d].map((item) => `token-${item.name}`).sort());
  });
});
