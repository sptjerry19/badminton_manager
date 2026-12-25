// Báo chuyển khoản, lịch cố định, nhắc hạn vote, bảng xếp hạng và trang cá nhân.
const crypto = require("crypto");
const {
  query,
  withTransaction,
  vietnamToday,
  getMembers,
  createSession,
  settleBasicPerson,
  getMemberCreditBalanceById,
  getPaymentHistory,
} = require("./postgres");
const { computeRankings, periodStart } = require("./rankings");

async function findMember(memberName) {
  const result = await query(`SELECT member_id, name FROM members WHERE LOWER(name) = LOWER($1)`, [memberName]);
  if (!result.rows[0]) throw new Error("Không tìm thấy thành viên.");
  return result.rows[0];
}

// ---------- Báo đã chuyển khoản ----------

function mapClaim(row) {
  return {
    claimId: row.claim_id,
    memberId: row.member_id,
    memberName: row.member_name,
    amount: row.amount,
    count: row.share_ids.length,
    status: row.status,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
  };
}

const CLAIM_SELECT = `SELECT c.*, m.name AS member_name FROM payment_claims c JOIN members m ON m.member_id = c.member_id`;

async function listPendingClaims() {
  const result = await query(`${CLAIM_SELECT} WHERE c.status = 'pending' ORDER BY c.created_at ASC`);
  return result.rows.map(mapClaim);
}

async function getLatestClaim(memberId) {
  const result = await query(`${CLAIM_SELECT} WHERE c.member_id = $1 ORDER BY c.created_at DESC LIMIT 1`, [memberId]);
  return result.rows[0] ? mapClaim(result.rows[0]) : null;
}

async function createClaim(memberName, amount) {
  return withTransaction(async () => {
    const member = await findMember(memberName);
    await query(`SELECT 1 FROM members WHERE member_id = $1 FOR UPDATE`, [member.member_id]);
    const last = await getLatestClaim(member.member_id);
    if (last?.status === "pending") throw new Error("Bạn đã báo chuyển khoản, đang chờ admin xác nhận.");
    // Khoản không có member_id nhưng trùng tên là nợ từ lúc còn là khách, sổ của thành viên cũng tính vào.
    const shares = await query(
      `SELECT id, share_amount FROM basic_shares WHERE (member_id = $1 OR (member_id = '' AND member_name_ci = $2)) AND paid = FALSE`,
      [member.member_id, member.name.trim().toLowerCase()],
    );
    const due =
      shares.rows.reduce((sum, row) => sum + row.share_amount, 0) -
      (await getMemberCreditBalanceById(member.member_id));
    if (due <= 0) throw new Error("Bạn không có công nợ cần thanh toán.");
    if (due !== Number(amount)) throw new Error("Số tiền cần trả vừa thay đổi. Hãy tải lại trang để xem số mới.");
    await query(`INSERT INTO payment_claims(claim_id, member_id, amount, share_ids) VALUES ($1,$2,$3,$4::bigint[])`, [
      crypto.randomUUID(),
      member.member_id,
      due,
      shares.rows.map((row) => row.id),
    ]);
    return getLatestClaim(member.member_id);
  });
}

async function resolveClaim(claimId, { confirm, reason }) {
  if (typeof confirm !== "boolean") throw new Error("Thiếu lựa chọn xác nhận hoặc từ chối.");
  return withTransaction(async () => {
    const found = await query(`SELECT member_id FROM payment_claims WHERE claim_id = $1`, [claimId]);
    // Khóa thành viên trước, cùng thứ tự với tất toán trong Sổ nợ.
    await query(`SELECT 1 FROM members WHERE member_id = $1 FOR UPDATE`, [found.rows[0]?.member_id || ""]);
    const updated = await query(
      `
      UPDATE payment_claims SET status = $2, reason = $3, resolved_at = NOW()
      WHERE claim_id = $1 AND status = 'pending'
      RETURNING *
      `,
      [claimId, confirm ? "confirmed" : "rejected", confirm ? "" : String(reason || "").trim().slice(0, 200)],
    );
    const row = updated.rows[0];
    if (!row) throw new Error("Yêu cầu này đã được xử lý.");
    if (confirm) {
      await settleBasicPerson({ memberId: row.member_id, claim: { amount: row.amount, shareIds: row.share_ids } });
    }
    return getLatestClaim(row.member_id);
  });
}

// ---------- Lịch cố định hằng tuần ----------

function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

async function listSchedules() {
  const result = await query(`SELECT * FROM weekly_schedules ORDER BY (weekday + 6) % 7, time`);
  return result.rows.map((row) => ({
    scheduleId: row.schedule_id,
    weekday: row.weekday,
    time: row.time,
    location: row.location,
    note: row.note,
    daysBefore: row.days_before,
    deadlineHours: row.deadline_hours,
    maxPlayers: row.max_players,
  }));
}

async function createSchedule(payload) {
  const int = (value, min, max, label) => {
    const number = Number(value);
    if (value === "" || value === null || !Number.isInteger(number) || number < min || number > max)
      throw new Error(`${label} phải từ ${min} đến ${max}.`);
    return number;
  };
  const optional = (value, ...rest) => (value === "" || value === null || value === undefined ? null : int(value, ...rest));
  const time = String(payload.time || "");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Giờ chơi không hợp lệ.");
  await query(
    `
    INSERT INTO weekly_schedules(schedule_id, weekday, time, location, note, days_before, deadline_hours, max_players)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    `,
    [
      crypto.randomUUID(),
      int(payload.weekday, 0, 6, "Thứ"),
      time,
      String(payload.location || "").trim(),
      String(payload.note || "").trim(),
      int(payload.daysBefore, 1, 6, "Số ngày tạo trước"),
      optional(payload.deadlineHours, 1, 72, "Hạn vote trước giờ chơi"),
      optional(payload.maxPlayers, 2, 200, "Số người tối đa"),
    ],
  );
}

async function deleteSchedule(scheduleId) {
  const result = await query(`DELETE FROM weekly_schedules WHERE schedule_id = $1`, [scheduleId]);
  if (!result.rowCount) throw new Error("Không tìm thấy lịch cố định.");
}

// Tạo các buổi tới hạn. Chạy lại không tạo trùng, và buổi admin đã hủy không bị tạo lại.
async function createDueSessions(now = new Date()) {
  const today = vietnamToday(now);
  const created = [];
  for (const { schedule_id: id } of (await query(`SELECT schedule_id FROM weekly_schedules`)).rows) {
    const session = await withTransaction(async () => {
      const row = (await query(`SELECT * FROM weekly_schedules WHERE schedule_id = $1 FOR UPDATE`, [id])).rows[0];
      if (!row) return null;
      let ahead = (row.weekday - new Date(`${today}T00:00:00Z`).getUTCDay() + 7) % 7;
      const startOf = (day) => new Date(`${day}T${row.time}:00+07:00`);
      if (startOf(addDays(today, ahead)) <= now) ahead += 7;
      const date = addDays(today, ahead);
      if (ahead > row.days_before || row.last_date >= date) return null;
      await query(`UPDATE weekly_schedules SET last_date = $2 WHERE schedule_id = $1`, [id, date]);
      const existing = await query(`SELECT 1 FROM sessions WHERE date = $1 AND time = $2 LIMIT 1`, [date, row.time]);
      if (existing.rows.length) return null;
      const deadline = row.deadline_hours && new Date(startOf(date) - row.deadline_hours * 3600000);
      const payload = {
        date,
        time: row.time,
        location: row.location,
        note: row.note,
        maxPlayers: row.max_players,
        // Tạo muộn hơn cả hạn vote thì bỏ hạn, để mọi người còn vote được.
        voteDeadline: deadline && deadline > now ? deadline.toISOString() : null,
      };
      await createSession(payload, "Lịch cố định");
      return payload;
    });
    if (session) created.push(session);
  }
  return created;
}

// ---------- Nhắc vote ----------

async function getUnansweredMemberIds(sessionId) {
  const result = await query(
    `SELECT member_id FROM session_participants WHERE session_id = $1 AND status = 'pending' AND participant_type <> 'GL'`,
    [sessionId],
  );
  return result.rows.map((row) => row.member_id);
}

// Gọi mỗi ngày một lần nên mỗi buổi được nhắc đúng một lần.
async function getSessionsClosingSoon() {
  const result = await query(`
    SELECT session_id, date, time, location, vote_deadline FROM sessions
    WHERE vote_deadline > NOW() AND vote_deadline <= NOW() + INTERVAL '24 hours'
      AND vote_status <> 'cancelled' AND vote_locked = FALSE
  `);
  return result.rows.map((row) => ({
    sessionId: row.session_id,
    date: row.date,
    time: row.time,
    location: row.location,
    voteDeadline: row.vote_deadline.toISOString(),
  }));
}

// ---------- Bảng xếp hạng, trang cá nhân ----------

async function getRankings(period = "month") {
  const start = periodStart(period, vietnamToday());
  const [matches, members] = await Promise.all([
    query(`SELECT winner, team_a_json, team_b_json FROM generated_matches WHERE winner <> '' AND match_date >= $1`, [start]),
    getMembers(),
  ]);
  return computeRankings(matches.rows, members.filter((member) => member.active));
}

async function getMemberActivity(memberName) {
  const member = await findMember(memberName);
  const [months, history] = await Promise.all([
    query(
      `
      SELECT substr(b.play_date, 1, 7) AS month,
             COUNT(DISTINCT b.basic_session_id) FILTER (WHERE NOT s.guest)::int AS sessions,
             SUM(s.share_amount)::int AS total
      FROM basic_shares s
      JOIN basic_sessions b ON b.basic_session_id = s.basic_session_id
      WHERE s.member_id = $1
      GROUP BY 1 ORDER BY 1 DESC
      `,
      [member.member_id],
    ),
    getPaymentHistory(member.member_id),
  ]);
  return { months: months.rows, history };
}

module.exports = {
  listPendingClaims,
  getLatestClaim,
  createClaim,
  resolveClaim,
  listSchedules,
  createSchedule,
  deleteSchedule,
  createDueSessions,
  getUnansweredMemberIds,
  getSessionsClosingSoon,
  getRankings,
  getMemberActivity,
};
