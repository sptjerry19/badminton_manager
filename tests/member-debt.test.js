// Cần Postgres trống dùng riêng cho test, không đọc .env:
//   TEST_POSTGRES_URL=postgres://postgres:x@localhost:5432/postgres npm run test:debt
const test = require("node:test");
const assert = require("node:assert/strict");

const url = process.env.TEST_POSTGRES_URL;

test("ghi nợ và lịch sử thanh toán", { skip: !url && "thiếu TEST_POSTGRES_URL" }, async (t) => {
  process.env.POSTGRES_URL = url;
  const db = require("../src/postgres");
  await db.initializeDatabase();
  t.after(() => db.pool.end());

  const [a, b, c] = await db.getMembers();
  const balance = async (member) =>
    (await db.getMemberCreditSummary()).balances.find((item) => item.memberId === member.memberId)?.balance || 0;
  const historyOf = async (member) =>
    (await db.getPaymentHistory()).filter((item) => item.memberId === member.memberId);
  const play = (member, fee) =>
    db.createBasicSession({ date: "2026-12-24", court: "Sân 1", courtFee: fee, memberIds: [member.memberId] });

  await t.test("ghi nợ làm số dư âm, trừ tiền thừa thì không được âm", async () => {
    await db.addMemberCredit({ memberId: a.memberId, amount: -50000, note: "Tiền áo", kind: "debt" });
    assert.equal(await balance(a), -50000);
    await assert.rejects(db.addMemberCredit({ memberId: a.memberId, amount: -1000 }), /Không đủ tiền thừa/);
  });

  await t.test("nhắc nợ cộng nợ ghi thêm và trừ tiền thừa", async () => {
    await db.addMemberCredit({ memberId: c.memberId, amount: 30000 });
    await play(c, 100000);
    const { members } = await db.getWeeklyReminderAudience();
    const unpaid = (member) => members.find((item) => item.memberId === member.memberId).basicUnpaid;
    assert.equal(unpaid(a), 50000);
    assert.equal(unpaid(c), 70000);
    assert.equal(unpaid(b), 0);
  });

  await t.test("Đã hoàn thành trả hết tiền sân lẫn nợ, bấm trùng không cộng hai lần", async () => {
    await play(a, 80000);
    const results = await Promise.allSettled([1, 2].map(() => db.settleBasicPerson({ memberId: a.memberId })));
    assert.deepEqual(results.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await balance(a), 0);
  });

  await t.test("chỉ có nợ ghi thêm vẫn tất toán được, hết nợ thì báo lỗi", async () => {
    await db.addMemberCredit({ memberId: b.memberId, amount: -20000, kind: "debt" });
    const results = await Promise.allSettled([1, 2].map(() => db.settleBasicPerson({ memberId: b.memberId })));
    assert.deepEqual(results.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await balance(b), 0);
  });

  await t.test("tiền thừa vẫn trừ đúng khi tất toán", async () => {
    await db.settleBasicPerson({ memberId: c.memberId });
    assert.equal(await balance(c), 0);
  });

  await t.test("lịch sử có đủ loại, nội dung, ngày và bỏ phần chưa trả", async () => {
    await play(c, 10000);
    const kinds = async (member) => (await historyOf(member)).map((item) => `${item.kind}:${item.amount}`).sort();
    assert.deepEqual(await kinds(a), ["debt:50000", "debt_paid:50000", "paid:80000"]);
    assert.deepEqual(await kinds(c), ["credit:30000", "paid:100000", "use:30000"]);
    const rows = await historyOf(a);
    assert.equal(rows.find((item) => item.kind === "debt").content, "Tiền áo");
    assert.match(rows.find((item) => item.kind === "paid").content, /Sân 1/);
    assert.ok(rows.every((item) => !Number.isNaN(Date.parse(item.at))));
    const all = (await db.getPaymentHistory()).map((item) => item.at);
    assert.deepEqual(all, [...all].sort().reverse());
  });

  await t.test("xóa bản ghi nhầm thì số dư tính lại", async () => {
    await db.addMemberCredit({ memberId: b.memberId, amount: -70000, kind: "debt", note: "Nhầm" });
    const wrong = (await historyOf(b)).find((item) => item.content === "Nhầm");
    await db.deleteMemberCredit(wrong.creditId);
    assert.equal(await balance(b), 0);
    assert.ok(!(await historyOf(b)).some((item) => item.creditId === wrong.creditId));
    await assert.rejects(db.deleteMemberCredit(wrong.creditId), /Không tìm thấy/);

    // Tiền thừa ghi nhầm nhưng đã dùng trả tiền sân: người đó thực ra còn nợ phần đã dùng.
    const spent = (await historyOf(c)).find((item) => item.kind === "credit");
    await db.deleteMemberCredit(spent.creditId);
    assert.equal(await balance(c), -30000);
    assert.ok((await historyOf(c)).filter((item) => item.kind === "paid").every((item) => !item.creditId));
  });
});
