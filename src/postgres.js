const crypto = require("crypto");
const { matchPoints } = require("./rankings");
const { AsyncLocalStorage } = require("async_hooks");
const { Pool } = require("pg");
const { calculateSession } = require("./calc");
const { DEFAULT_SETTINGS, DEFAULT_FIXED_MEMBERS } = require("./config");

function nowIso() {
  return new Date().toISOString();
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeLevel(value) {
  const parsed = Math.round(toNumber(value, 5));
  if (parsed < 1) return 1;
  if (parsed > 10) return 10;
  return parsed;
}

function normalizePhone(value) {
  return String(value || "").trim();
}

function normalizeBirthday(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error("Ngày sinh phải có định dạng YYYY-MM-DD.");
  }
  return text;
}

function safeLower(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function dateTimeKey(date, time = "00:00") {
  return `${String(date || "").trim()}T${String(time || "00:00").trim()}`;
}

function parseCsvMonth(month) {
  if (!/^\d{4}-\d{2}$/.test(month))
    throw new Error("Tham số month phải có định dạng YYYY-MM.");
  return month;
}

function normalizeGender(gender) {
  const value = String(gender || "")
    .trim()
    .toLowerCase();
  if (value === "nam" || value === "male" || value === "m") return "Nam";
  if (value === "nu" || value === "nữ" || value === "female" || value === "f")
    return "Nữ";
  return "";
}

function normalizeMemberType(type) {
  const value = String(type || "")
    .trim()
    .toLowerCase();
  if (value === "cố định" || value === "co dinh" || value === "fixed")
    return "Cố định";
  if (
    value === "gl" ||
    value === "giao lưu" ||
    value === "giao luu" ||
    value === "guest"
  )
    return "GL";
  return "GL";
}

function buildMemberIdUnique(name) {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `m_${slug || "member"}_${Date.now().toString(36)}`;
}

function buildMemberId(name, index = 0) {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `m_${slug || "member"}_${index + 1}`;
}

if (!process.env.POSTGRES_URL) {
  throw new Error(
    "Thiếu POSTGRES_URL. Hãy cấu hình Vercel Postgres connection string.",
  );
}

// Node mặc định chỉ chờ 250ms cho mỗi địa chỉ IP (Happy Eyeballs) -> dễ timeout khi mạng quốc tế chậm.
require("net").setDefaultAutoSelectFamilyAttemptTimeout(5000);

const pool = new Pool({
  connectionString: process.env.POSTGRES_URL,
  ssl: process.env.POSTGRES_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
});

const txStorage = new AsyncLocalStorage();

async function query(text, params = []) {
  const client = txStorage.getStore();
  return (client || pool).query(text, params);
}

// Mọi query() gọi bên trong fn dùng chung 1 client/transaction.
// Gọi lồng nhau thì tái sử dụng transaction đang chạy.
async function withTransaction(fn) {
  if (txStorage.getStore()) return fn();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await txStorage.run(client, fn);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function isSchemaCurrent(version) {
  try {
    const result = await query(`SELECT version FROM schema_version`);
    return result.rows[0]?.version === version;
  } catch (error) {
    if (error.code === "42P01") return false; // chưa có bảng
    throw error;
  }
}

// Chỉ tạo/cập nhật bảng khi code của applySchema (hoặc dữ liệu mặc định) thay đổi.
// Cần chạy lại bằng tay: xóa dòng trong bảng schema_version rồi khởi động lại app.
async function initializeDatabase() {
  const version = crypto
    .createHash("sha256")
    .update(applySchema.toString())
    .update(JSON.stringify([DEFAULT_SETTINGS, DEFAULT_FIXED_MEMBERS]))
    .digest("hex");
  if (!(await isSchemaCurrent(version))) {
    // Nhiều instance khởi động cùng lúc: một bên tạo bảng, bên kia chờ khóa rồi kiểm tra lại.
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      // Bên giữ khóa có thể bị Vercel tạm dừng: chờ tối đa 5 giây rồi tự làm, các lệnh đều chạy lại được.
      await lock.query("SET LOCAL lock_timeout = '5s'");
      await lock
        .query("SELECT pg_advisory_xact_lock(hashtext('schema_version'))")
        .catch((error) => {
          if (error.code !== "55P03") throw error;
        });
      if (!(await isSchemaCurrent(version))) {
        await applySchema();
        await query(
          `
          INSERT INTO schema_version(id, version) VALUES (1, $1)
          ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version
          `,
          [version],
        );
      }
    } finally {
      await lock.query("ROLLBACK").catch(() => {});
      lock.release();
    }
  }
  await query(`DELETE FROM login_sessions WHERE expire < NOW()`);
}

async function applySchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS schema_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version TEXT NOT NULL
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS login_sessions (
      sid VARCHAR NOT NULL PRIMARY KEY,
      sess JSON NOT NULL,
      expire TIMESTAMP(6) NOT NULL
    );
    CREATE INDEX IF NOT EXISTS login_sessions_expire_idx ON login_sessions (expire);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      member_id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 'Cố định',
      gender TEXT NOT NULL DEFAULT '',
      birthday TEXT NOT NULL DEFAULT '',
      level INTEGER NOT NULL DEFAULT 5,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      phone_number TEXT NOT NULL DEFAULT '',
      zalo_id TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      time TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      fixed_court_cost INTEGER NOT NULL DEFAULT 0,
      extra_courts INTEGER NOT NULL DEFAULT 0,
      shuttlecock_cost INTEGER NOT NULL DEFAULT 0,
      total_cost INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'admin',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS session_participants (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      member_name_ci TEXT NOT NULL,
      participant_type TEXT NOT NULL DEFAULT 'Cố định',
      participant_level INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      responded_at TIMESTAMPTZ,
      UNIQUE (session_id, member_name_ci)
    );

    CREATE TABLE IF NOT EXISTS polls (
      poll_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      question TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS poll_answers (
      id BIGSERIAL PRIMARY KEY,
      poll_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      member_name_ci TEXT NOT NULL,
      answer TEXT NOT NULL,
      answered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (session_id, member_name_ci)
    );

    CREATE TABLE IF NOT EXISTS participants (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      date TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      gender TEXT NOT NULL DEFAULT '',
      present BOOLEAN NOT NULL DEFAULT FALSE,
      amount INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS payments (
      payment_id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS expenses (
      expense_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      date TEXT NOT NULL,
      name TEXT NOT NULL,
      total_amount INTEGER NOT NULL DEFAULT 0,
      split_method TEXT NOT NULL DEFAULT 'equal',
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS expense_participants (
      id BIGSERIAL PRIMARY KEY,
      expense_id TEXT NOT NULL,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      member_name_ci TEXT NOT NULL,
      share_amount INTEGER NOT NULL DEFAULT 0,
      split_method TEXT NOT NULL DEFAULT 'equal',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (expense_id, member_name_ci)
    );

    CREATE TABLE IF NOT EXISTS debts (
      member_id TEXT PRIMARY KEY,
      member_name TEXT NOT NULL,
      total_due INTEGER NOT NULL DEFAULT 0,
      total_paid INTEGER NOT NULL DEFAULT 0,
      balance INTEGER NOT NULL DEFAULT 0,
      last_updated TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS match_pair_history (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      pair_key TEXT NOT NULL,
      member_a TEXT NOT NULL,
      member_b TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS generated_matches (
      id BIGSERIAL PRIMARY KEY,
      match_date TEXT NOT NULL,
      session_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      match_no INTEGER NOT NULL,
      court_no INTEGER NOT NULL DEFAULT 1,
      match_time TEXT NOT NULL DEFAULT '',
      team_a_json JSONB NOT NULL,
      team_b_json JSONB NOT NULL,
      level_diff INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'scheduled',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (match_date, round, match_no)
    );

    CREATE TABLE IF NOT EXISTS generated_match_round_waiting (
      match_date TEXT NOT NULL,
      round INTEGER NOT NULL,
      waiting_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (match_date, round)
    );

    CREATE TABLE IF NOT EXISTS birthday_events (
      event_id TEXT PRIMARY KEY,
      event_name TEXT NOT NULL,
      event_date TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'admin',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS birthday_event_brands (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL,
      brand_name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS birthday_event_drinks (
      drink_id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      brand_name TEXT NOT NULL,
      drink_name TEXT NOT NULL,
      price INTEGER,
      image_url TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS birthday_drink_orders (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      member_name TEXT NOT NULL,
      drink_id TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(event_id, member_id)
    );

    CREATE TABLE IF NOT EXISTS basic_sessions (
      basic_session_id TEXT PRIMARY KEY,
      play_date TEXT NOT NULL,
      court TEXT NOT NULL,
      court_fee INTEGER NOT NULL DEFAULT 0,
      shuttle_fee INTEGER NOT NULL DEFAULT 0,
      total_fee INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS basic_shares (
      id BIGSERIAL PRIMARY KEY,
      basic_session_id TEXT NOT NULL REFERENCES basic_sessions(basic_session_id) ON DELETE CASCADE,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      member_name_ci TEXT NOT NULL,
      share_amount INTEGER NOT NULL DEFAULT 0,
      paid BOOLEAN NOT NULL DEFAULT FALSE,
      paid_at TIMESTAMPTZ,
      UNIQUE (basic_session_id, member_name_ci)
    );

    CREATE TABLE IF NOT EXISTS push_tokens (
      token TEXT PRIMARY KEY,
      member_id TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS push_tokens_member_idx ON push_tokens(member_id);

    -- Có dòng = không nhận push; member_id '*' = tắt chung. Bảng riêng để Migrate từ Sheets không ghi đè.
    CREATE TABLE IF NOT EXISTS push_mutes (
      member_id TEXT PRIMARY KEY
    );
  `);

  await query(`
    ALTER TABLE session_participants
    ADD COLUMN IF NOT EXISTS participant_type TEXT NOT NULL DEFAULT 'Cố định';
  `);
  await query(`
    ALTER TABLE session_participants
    ADD COLUMN IF NOT EXISTS participant_level INTEGER;
  `);
  await query(`
    ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS vote_status TEXT NOT NULL DEFAULT 'open';
  `);
  await query(`
    ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS booking_image_url TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS vote_locked BOOLEAN NOT NULL DEFAULT FALSE;
  `);
  await query(`
    ALTER TABLE members
    ADD COLUMN IF NOT EXISTS birthday TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE basic_sessions
    ADD COLUMN IF NOT EXISTS extra_fee INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS extra_note TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS vote_session_id TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE birthday_event_brands
    ADD CONSTRAINT birthday_event_brands_event_fk
    FOREIGN KEY (event_id) REFERENCES birthday_events(event_id) ON DELETE CASCADE;
  `).catch(() => {});
  await query(`
    ALTER TABLE birthday_event_drinks
    ADD CONSTRAINT birthday_event_drinks_event_fk
    FOREIGN KEY (event_id) REFERENCES birthday_events(event_id) ON DELETE CASCADE;
  `).catch(() => {});
  await query(`
    ALTER TABLE birthday_drink_orders
    ADD CONSTRAINT birthday_drink_orders_event_fk
    FOREIGN KEY (event_id) REFERENCES birthday_events(event_id) ON DELETE CASCADE;
  `).catch(() => {});
  await query(`
    ALTER TABLE birthday_drink_orders
    ADD CONSTRAINT birthday_drink_orders_drink_fk
    FOREIGN KEY (drink_id) REFERENCES birthday_event_drinks(drink_id) ON DELETE CASCADE;
  `).catch(() => {});

  await query(`
    CREATE TABLE IF NOT EXISTS member_credits (
      credit_id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL DEFAULT '',
      member_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS notices (
      notice_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'admin',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await query(`
    ALTER TABLE member_credits
    ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS vote_deadline TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS max_players INTEGER;

    ALTER TABLE session_participants
    ADD COLUMN IF NOT EXISTS invited_by TEXT NOT NULL DEFAULT '';

    -- guest = khách do member_id dẫn theo; credit_* = phần tiền thừa đã trừ vào khoản này, để hoàn lại được.
    ALTER TABLE basic_shares
    ADD COLUMN IF NOT EXISTS guest BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS credit_used INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS credit_id TEXT NOT NULL DEFAULT '';

    -- Một máy có thể vừa nhận tin của thành viên vừa nhận tin của admin.
    ALTER TABLE push_tokens
    ADD COLUMN IF NOT EXISTS admin BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS payment_claims (
      claim_id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      share_ids BIGINT[] NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS payment_claims_one_pending_idx ON payment_claims(member_id) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS weekly_schedules (
      schedule_id TEXT PRIMARY KEY,
      weekday INTEGER NOT NULL,
      time TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      days_before INTEGER NOT NULL,
      deadline_hours INTEGER,
      max_players INTEGER,
      last_date TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Trận gắn với buổi thay vì ngày, vì một ngày có thể có hai buổi.
    ALTER TABLE generated_matches
    ADD COLUMN IF NOT EXISTS winner TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS score_a INTEGER,
    ADD COLUMN IF NOT EXISTS score_b INTEGER;
    ALTER TABLE generated_matches DROP CONSTRAINT IF EXISTS generated_matches_match_date_round_match_no_key;
    ALTER TABLE generated_match_round_waiting ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE generated_match_round_waiting DROP CONSTRAINT IF EXISTS generated_match_round_waiting_pkey;
    UPDATE generated_match_round_waiting w SET session_id = m.session_id
    FROM generated_matches m
    WHERE w.session_id = '' AND m.match_date = w.match_date AND m.round = w.round;
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS notices_created_at_idx ON notices(created_at DESC);
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS tournaments (
      tournament_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      content_html TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS tournaments_created_at_idx
    ON tournaments(created_at DESC);
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_events (
      event_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      min_level_sum INTEGER NOT NULL DEFAULT 2,
      max_level_sum INTEGER NOT NULL DEFAULT 20,
      gender_rule TEXT NOT NULL DEFAULT 'MF',
      active BOOLEAN NOT NULL DEFAULT TRUE
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_registrations (
      member_id TEXT PRIMARY KEY,
      member_name TEXT NOT NULL,
      join_summary BOOLEAN NOT NULL DEFAULT FALSE,
      profile_completed BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Bảng cũ chưa có cột: thêm với default approved để VĐV hiện tại vẫn tham dự được.
  await query(`
    ALTER TABLE tournament_registrations
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved';
  `);
  await query(`
    ALTER TABLE tournament_registrations
    ALTER COLUMN status SET DEFAULT 'pending';
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_player_events (
      member_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      PRIMARY KEY (member_id, event_id)
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_pairs (
      pair_id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      member_a_id TEXT NOT NULL,
      member_b_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      invited_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ
    );
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS tournament_pairs_event_status_idx
    ON tournament_pairs(event_id, status);
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_matches (
      match_id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      match_no INTEGER NOT NULL,
      pair_a_id TEXT NOT NULL,
      pair_b_id TEXT NOT NULL,
      score_a INTEGER,
      score_b INTEGER,
      status TEXT NOT NULL DEFAULT 'scheduled',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (event_id, round, match_no)
    );
  `);
  await query(`
    ALTER TABLE tournament_matches
    ADD COLUMN IF NOT EXISTS play_order INTEGER NOT NULL DEFAULT 0;
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tournament_member_stats (
      member_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      played INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      points INTEGER NOT NULL DEFAULT 0,
      point_diff INTEGER NOT NULL DEFAULT 0,
      points_for INTEGER NOT NULL DEFAULT 0,
      points_against INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (member_id, event_id)
    );
  `);

  const defaultEvents = [
    ["MD", "Đôi nam", 2, 20, "MM"],
    ["XD", "Đôi nam nữ", 2, 20, "MF"],
    ["WD", "Đôi nữ", 2, 20, "FF"],
  ];
  for (const [eventId, name, minSum, maxSum, genderRule] of defaultEvents) {
    await query(
      `
      INSERT INTO tournament_events(event_id, name, min_level_sum, max_level_sum, gender_rule, active)
      VALUES ($1,$2,$3,$4,$5,TRUE)
      ON CONFLICT (event_id) DO NOTHING
      `,
      [eventId, name, minSum, maxSum, genderRule],
    );
  }
  const defaultTournamentSettings = {
    points_to_win: "21",
    registration_open: "true",
    pairing_open: "true",
  };
  for (const [key, value] of Object.entries(defaultTournamentSettings)) {
    await query(
      `
      INSERT INTO tournament_settings(key, value)
      VALUES ($1, $2)
      ON CONFLICT (key) DO NOTHING
      `,
      [key, value],
    );
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await query(
      `
      INSERT INTO settings(key, value)
      VALUES ($1, $2)
      ON CONFLICT(key) DO NOTHING
      `,
      [key, String(value)],
    );
  }

  const memberCount = await query(`SELECT COUNT(*)::int AS count FROM members`);
  if (memberCount.rows[0].count === 0) {
    const ts = nowIso();
    for (let i = 0; i < DEFAULT_FIXED_MEMBERS.length; i += 1) {
      const name = DEFAULT_FIXED_MEMBERS[i];
      await query(
        `
        INSERT INTO members(member_id, name, type, level, active, created_at, updated_at)
        VALUES ($1, $2, 'Cố định', 5, TRUE, $3, $3)
        `,
        [buildMemberId(name, i), name, ts],
      );
    }
  }
}

async function getSettings() {
  const result = await query(`SELECT key, value FROM settings`);
  const map = {};
  result.rows.forEach((row) => {
    map[row.key] = toNumber(row.value, row.value);
  });
  return {
    ...DEFAULT_SETTINGS,
    ...map,
  };
}

function mapMember(row) {
  return {
    memberId: row.member_id,
    name: row.name,
    type: row.type,
    gender: row.gender || "",
    birthday: row.birthday || "",
    level: normalizeLevel(row.level),
    active: Boolean(row.active),
    phoneNumber: row.phone_number || "",
    zaloId: row.zalo_id || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
  };
}

async function getMembers() {
  const result = await query(`SELECT * FROM members ORDER BY name ASC`);
  return result.rows.map(mapMember);
}

async function getActiveFixedMembers() {
  const result = await query(
    `SELECT * FROM members WHERE active = TRUE AND type = 'Cố định' ORDER BY name ASC`,
  );
  return result.rows.map(mapMember);
}

function normalizeVoteStatus(value) {
  const status = String(value || "open")
    .trim()
    .toLowerCase();
  if (status === "cancelled" || status === "booked") return status;
  return "open";
}

// Ảnh đặt sân nặng tới ~1MB nên chỉ trả đường dẫn; ảnh tải riêng qua getBookingImage().
// v= đổi khi ảnh đổi; chỉ tính từ độ dài và đoạn đầu để không phải đọc cả ảnh.
const SESSION_COLUMNS = `
  s.session_id, s.date, s.time, s.location, s.note, s.fixed_court_cost, s.extra_courts,
  s.shuttlecock_cost, s.total_cost, s.created_by, s.created_at, s.vote_status, s.vote_locked, s.vote_deadline, s.max_players,
  CASE WHEN left(s.booking_image_url, 5) = 'data:'
    THEN '/api/sessions/' || s.session_id || '/booking-image?v=' || octet_length(s.booking_image_url)
      || '-' || left(md5(left(s.booking_image_url, 4000)), 8)
    ELSE s.booking_image_url
  END AS booking_image_url`;

// Quá số chỗ thì "yes" thành "waiting", ai trả lời trước được trước. Tính lúc đọc nên có người
// hủy hoặc admin tăng số chỗ là người kế tiếp tự lên.
const PARTICIPANT_STATUS = `
  CASE WHEN LOWER(sp.status) = 'yes' AND s.max_players > 0 AND ROW_NUMBER() OVER (
      PARTITION BY sp.session_id, LOWER(sp.status) ORDER BY sp.responded_at NULLS LAST, sp.id
    ) > s.max_players
    THEN 'waiting' ELSE LOWER(sp.status)
  END AS status`;

async function getBookingImage(sessionId) {
  const result = await query(
    `SELECT booking_image_url FROM sessions WHERE session_id = $1`,
    [String(sessionId || "").trim()],
  );
  const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,/i.exec(
    result.rows[0]?.booking_image_url || "",
  );
  if (!match) return null;
  return {
    type: match[1].toLowerCase(),
    data: Buffer.from(match.input.slice(match[0].length), "base64"),
  };
}

function mapSessionRow(row, extras = {}) {
  return {
    sessionId: row.session_id,
    date: row.date,
    time: row.time || "",
    location: row.location || "",
    note: row.note || "",
    fixedCourtCost: toNumber(row.fixed_court_cost),
    extraCourts: toNumber(row.extra_courts),
    shuttlecockCost: toNumber(row.shuttlecock_cost),
    totalCost: toNumber(row.total_cost),
    createdBy: row.created_by || "admin",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    voteStatus: normalizeVoteStatus(row.vote_status),
    bookingImageUrl: row.booking_image_url || "",
    voteLocked: Boolean(row.vote_locked),
    voteDeadline: row.vote_deadline ? new Date(row.vote_deadline).toISOString() : "",
    maxPlayers: row.max_players || null,
    ...extras,
  };
}

async function getRecentSessions(limit = 20) {
  const sessionsResult = await query(
    `
    SELECT ${SESSION_COLUMNS} FROM sessions s
    ORDER BY date DESC, time DESC
    LIMIT $1
    `,
    [Math.max(1, limit)],
  );

  const statsResult = await query(
    `
    SELECT session_id,
           SUM(CASE WHEN status='yes' THEN 1 ELSE 0 END)::int AS yes,
           SUM(CASE WHEN status='no' THEN 1 ELSE 0 END)::int AS no,
           SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END)::int AS pending
    FROM session_participants
    GROUP BY session_id
    `,
  );
  const settledResult = await query(
    `
    SELECT session_id, COUNT(*)::int AS count
    FROM participants
    GROUP BY session_id
    `,
  );

  const statsBySession = {};
  statsResult.rows.forEach((row) => {
    statsBySession[row.session_id] = {
      yes: toNumber(row.yes),
      no: toNumber(row.no),
      pending: toNumber(row.pending),
    };
  });
  const settledBySession = {};
  settledResult.rows.forEach((row) => {
    settledBySession[row.session_id] = toNumber(row.count) > 0;
  });

  return sessionsResult.rows.map((row) =>
    mapSessionRow(row, {
      stats: statsBySession[row.session_id] || { yes: 0, no: 0, pending: 0 },
      settled: Boolean(settledBySession[row.session_id]),
    }),
  );
}

async function getSessionById(sessionId) {
  const result = await query(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE session_id = $1`, [
    sessionId,
  ]);
  const row = result.rows[0];
  if (!row) return null;
  return mapSessionRow(row);
}

async function listVoteSessions({
  includeCancelled = false,
  limit = 30,
  memberName = "",
} = {}) {
  // NULL means the full attendance history, so date/member filters include older sessions.
  const max = limit === null ? null : Math.max(1, Math.min(100, Number(limit) || 30));
  const sessionsResult = await query(
    includeCancelled
      ? `
        SELECT ${SESSION_COLUMNS} FROM sessions s
        ORDER BY date DESC, time DESC, created_at DESC
        LIMIT $1
      `
      : `
        SELECT ${SESSION_COLUMNS} FROM sessions s
        WHERE COALESCE(vote_status, 'open') <> 'cancelled'
        ORDER BY date DESC, time DESC, created_at DESC
        LIMIT $1
      `,
    [max],
  );
  if (!sessionsResult.rows.length) return [];

  const sessionIds = sessionsResult.rows.map((row) => row.session_id);
  const participantsResult = await query(
    `
    SELECT sp.session_id, sp.member_id, sp.member_name, sp.member_name_ci, sp.participant_type, sp.participant_level,
           sp.responded_at, sp.invited_by, inviter.name AS inviter_name, ${PARTICIPANT_STATUS}
    FROM session_participants sp
    JOIN sessions s ON s.session_id = sp.session_id
    LEFT JOIN members inviter ON inviter.member_id = sp.invited_by AND sp.invited_by <> ''
    WHERE sp.session_id = ANY($1::text[])
    ORDER BY sp.member_name ASC
    `,
    [sessionIds],
  );

  const chargedResult = await query(
    `
    SELECT vote_session_id, MAX(basic_session_id) AS basic_session_id
    FROM basic_sessions
    WHERE vote_session_id = ANY($1::text[])
    GROUP BY vote_session_id
    `,
    [sessionIds],
  );
  const basicIdBySession = {};
  chargedResult.rows.forEach((row) => {
    basicIdBySession[row.vote_session_id] = row.basic_session_id;
  });

  const memberNameCi = safeLower(memberName);
  const yesBySession = {};
  const membersBySession = {};
  const statsBySession = {};
  const myStatusBySession = {};
  participantsResult.rows.forEach((row) => {
    const sid = row.session_id;
    if (!statsBySession[sid])
      statsBySession[sid] = { yes: 0, no: 0, pending: 0, waiting: 0 };
    const status = String(row.status || "pending").toLowerCase();
    if (!membersBySession[sid]) membersBySession[sid] = [];
    membersBySession[sid].push({
      memberId: row.member_id || "",
      name: row.member_name,
      status: ["yes", "no", "waiting"].includes(status) ? status : "pending",
      guest: row.participant_type === "GL",
      respondedAt: row.responded_at ? new Date(row.responded_at).toISOString() : "",
      invitedBy: row.invited_by || "",
      inviterName: row.inviter_name || "",
      level:
        row.participant_level === null || row.participant_level === undefined
          ? null
          : normalizeLevel(row.participant_level),
    });
    if (memberNameCi && row.member_name_ci === memberNameCi) {
      myStatusBySession[sid] = status;
    }
    if (status === "yes") {
      statsBySession[sid].yes += 1;
      if (!yesBySession[sid]) yesBySession[sid] = [];
      yesBySession[sid].push({
        name: row.member_name,
        level:
          row.participant_level === null || row.participant_level === undefined
            ? null
            : normalizeLevel(row.participant_level),
      });
    } else if (status === "no" || status === "waiting") {
      statsBySession[sid][status] += 1;
    } else {
      statsBySession[sid].pending += 1;
    }
  });

  return sessionsResult.rows.map((row) => {
    const mapped = mapSessionRow(row, {
      stats: statsBySession[row.session_id] || { yes: 0, no: 0, pending: 0 },
      yesMembers: yesBySession[row.session_id] || [],
      members: membersBySession[row.session_id] || [],
      basicSessionId: basicIdBySession[row.session_id] || "",
    });
    if (memberNameCi) {
      mapped.myStatus = myStatusBySession[row.session_id] || "pending";
    }
    return mapped;
  });
}

function assertSessionAcceptsVotes(session) {
  if (!session) throw new Error("Không tìm thấy buổi chơi.");
  const status = normalizeVoteStatus(session.voteStatus);
  if (status === "cancelled") throw new Error("Buổi này đã bị hủy vote.");
}

function assertUserVoteNotLocked(session, isAdmin = false) {
  if (isAdmin) return;
  if (session?.voteLocked) throw new Error("Vote đã khóa. Liên hệ admin nếu cần đổi lựa chọn.");
  if (session?.voteDeadline && new Date(session.voteDeadline) <= new Date())
    throw new Error("Đã hết hạn vote. Liên hệ admin nếu cần đổi lựa chọn.");
}

// Giờ nhập từ form là giờ Việt Nam, không kèm múi giờ.
function vietnamTime(date, time) {
  return new Date(`${date}T${String(time || "").slice(0, 5)}:00+07:00`);
}

function parseVoteDeadline(value, date, time) {
  if (!value) return null;
  const [day, clock] = String(value).split("T");
  const deadline = /Z$/.test(value) ? new Date(value) : vietnamTime(day, clock);
  if (Number.isNaN(deadline.getTime())) throw new Error("Hạn vote không hợp lệ.");
  if (deadline > vietnamTime(date, time)) throw new Error("Hạn vote phải trước giờ chơi.");
  return deadline.toISOString();
}

function parseMaxPlayers(value) {
  if (value === null || value === undefined || value === "" || Number(value) === 0) return null;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 2 || max > 200) throw new Error("Số người tối đa phải từ 2 đến 200.");
  return max;
}

// Chạy fn khi đang giữ khóa buổi chơi, trả thêm promoted = người vừa từ hàng chờ lên có chỗ.
async function withSeatChange(sessionId, fn) {
  return withTransaction(async () => {
    const locked = await query(
      `SELECT max_players FROM sessions WHERE session_id = $1 FOR UPDATE`,
      [sessionId],
    );
    const waiting = locked.rows[0]?.max_players
      ? (await getSessionParticipants(sessionId)).filter((item) => item.status === "waiting")
      : [];
    const result = await fn();
    if (!waiting.length) return { ...result, promoted: [] };
    const names = new Set(waiting.map((item) => item.memberName));
    const promoted = (await getSessionParticipants(sessionId)).filter(
      (item) => item.status === "yes" && names.has(item.memberName),
    );
    return { ...result, promoted };
  });
}

async function updateSessionLimits(sessionId, { voteDeadline, maxPlayers }) {
  return withSeatChange(sessionId, async () => {
    const session = await getSessionById(sessionId);
    assertSessionAcceptsVotes(session);
    await query(`UPDATE sessions SET vote_deadline = $2, max_players = $3 WHERE session_id = $1`, [
      sessionId,
      parseVoteDeadline(voteDeadline, session.date, session.time),
      parseMaxPlayers(maxPlayers),
    ]);
    return { session: await getSessionById(sessionId) };
  });
}

async function cancelVoteSession(sessionId) {
  const session = await getSessionById(sessionId);
  if (!session) throw new Error("Không tìm thấy buổi chơi.");
  if (session.voteStatus === "cancelled") return session;
  if (session.voteStatus === "booked") {
    throw new Error("Không thể hủy buổi đã đặt sân. Hãy tạo vote mới nếu cần.");
  }
  await query(
    `UPDATE sessions SET vote_status = 'cancelled' WHERE session_id = $1`,
    [sessionId],
  );
  return getSessionById(sessionId);
}

async function setVoteLocked(sessionId, voteLocked = false) {
  const sid = String(sessionId || "").trim();
  const session = await getSessionById(sid);
  if (!session) throw new Error("Không tìm thấy buổi chơi.");
  if (session.voteStatus === "cancelled") {
    throw new Error("Không thể khóa/mở vote cho buổi đã hủy.");
  }
  const locked = Boolean(voteLocked);
  await query(`UPDATE sessions SET vote_locked = $2 WHERE session_id = $1`, [
    sid,
    locked,
  ]);
  return getSessionById(sid);
}

async function bookVoteSession(sessionId, bookingImageUrl) {
  const session = await getSessionById(sessionId);
  if (!session) throw new Error("Không tìm thấy buổi chơi.");
  if (session.voteStatus === "cancelled") {
    throw new Error("Không thể đánh dấu đã đặt cho buổi đã hủy.");
  }
  const imageUrl = String(bookingImageUrl || "").trim();
  if (!imageUrl) throw new Error("Cần upload ảnh xác nhận đã đặt sân.");
  if (imageUrl.length > 1_800_000) {
    throw new Error("Ảnh quá lớn. Hãy dùng ảnh dưới ~1.3MB.");
  }
  if (
    !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(imageUrl) &&
    !/^https?:\/\//i.test(imageUrl)
  ) {
    throw new Error("Ảnh đặt sân không hợp lệ.");
  }
  await query(
    `
    UPDATE sessions
    SET vote_status = 'booked', booking_image_url = $2
    WHERE session_id = $1
    `,
    [sessionId, imageUrl],
  );
  return getSessionById(sessionId);
}

async function getSessionParticipants(sessionId) {
  const result = await query(
    `
    SELECT sp.session_id, sp.member_id, sp.member_name, sp.participant_type, sp.participant_level, sp.responded_at,
           sp.invited_by, ${PARTICIPANT_STATUS}
    FROM session_participants sp
    JOIN sessions s ON s.session_id = sp.session_id
    WHERE sp.session_id = $1
    ORDER BY sp.member_name ASC
    `,
    [sessionId],
  );
  return result.rows.map((row) => ({
    sessionId: row.session_id,
    memberId: row.member_id,
    memberName: row.member_name,
    participantType: row.participant_type || "Cố định",
    level:
      row.participant_level !== null && row.participant_level !== undefined
        ? normalizeLevel(row.participant_level)
        : null,
    status: safeLower(row.status || "pending"),
    invitedBy: row.invited_by || "",
    respondedAt: row.responded_at
      ? new Date(row.responded_at).toISOString()
      : "",
  }));
}

async function getPollBySession(sessionId) {
  const result = await query(`SELECT * FROM polls WHERE session_id = $1`, [
    sessionId,
  ]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    pollId: row.poll_id,
    sessionId: row.session_id,
    question: row.question,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
  };
}

async function getActivePollForMember(memberName) {
  const nowKey = new Date().toISOString().slice(0, 16);
  const result = await query(
    `
    SELECT s.session_id,
           s.date,
           s.time,
           s.location,
           p.poll_id,
           p.question,
           sp.status AS my_status,
           pa.answer AS my_answer
    FROM sessions s
    INNER JOIN polls p ON p.session_id = s.session_id
    INNER JOIN session_participants sp
      ON sp.session_id = s.session_id
     AND sp.member_name_ci = $2
    LEFT JOIN poll_answers pa
      ON pa.session_id = s.session_id
     AND pa.member_name_ci = $2
    WHERE (s.date || 'T' || COALESCE(s.time, '00:00')) >= $1
      AND COALESCE(s.vote_status, 'open') <> 'cancelled'
      AND COALESCE(s.vote_locked, FALSE) = FALSE
      AND (s.vote_deadline IS NULL OR s.vote_deadline > NOW())
      AND (pa.answer IS NULL OR BTRIM(pa.answer) = '')
    ORDER BY s.date ASC, s.time ASC
    LIMIT 1
    `,
    [nowKey, safeLower(memberName)],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    sessionId: row.session_id,
    date: row.date,
    time: row.time || "",
    location: row.location || "",
    pollId: row.poll_id,
    question: row.question,
    myStatus: row.my_status || "pending",
    myAnswer: row.my_answer || "",
  };
}

async function getPollAnswersBySession(sessionId) {
  const result = await query(
    `
    SELECT poll_id, session_id, member_id, member_name, answer, answered_at
    FROM poll_answers
    WHERE session_id = $1
    ORDER BY member_name ASC
    `,
    [sessionId],
  );
  return result.rows.map((row) => ({
    pollId: row.poll_id,
    sessionId: row.session_id,
    memberId: row.member_id,
    memberName: row.member_name,
    answer: row.answer,
    answeredAt: row.answered_at ? new Date(row.answered_at).toISOString() : "",
  }));
}

async function getUpcomingSessionForMember(memberName) {
  const memberNameCi = safeLower(memberName);
  const result = await query(
    `
    SELECT ${SESSION_COLUMNS}, sp.status AS my_status
    FROM sessions s
    INNER JOIN session_participants sp
      ON sp.session_id = s.session_id
     AND sp.member_name_ci = $2
    WHERE (s.date || 'T' || COALESCE(s.time, '00:00')) >= $1
      AND COALESCE(s.vote_status, 'open') <> 'cancelled'
      AND COALESCE(s.vote_locked, FALSE) = FALSE
      AND (s.vote_deadline IS NULL OR s.vote_deadline > NOW())
    ORDER BY
      CASE WHEN sp.status = 'pending' THEN 0 ELSE 1 END,
      s.date ASC,
      s.time ASC
    LIMIT 1
    `,
    [new Date().toISOString().slice(0, 16), memberNameCi],
  );
  const row = result.rows[0];
  if (!row) return null;
  const sessionId = row.session_id;
  const poll = await getPollBySession(sessionId);
  let myPollAnswer = "";
  if (poll) {
    const answers = await getPollAnswersBySession(sessionId);
    myPollAnswer =
      answers.find((item) => safeLower(item.memberName) === memberNameCi)
        ?.answer || "";
  }
  return {
    sessionId,
    date: row.date,
    time: row.time || "",
    location: row.location || "",
    note: row.note || "",
    totalCost: toNumber(row.total_cost),
    voteStatus: normalizeVoteStatus(row.vote_status),
    bookingImageUrl: row.booking_image_url || "",
    voteLocked: Boolean(row.vote_locked),
    voteDeadline: row.vote_deadline ? new Date(row.vote_deadline).toISOString() : "",
    maxPlayers: row.max_players || null,
    myStatus: row.my_status || "pending",
    poll: poll
      ? {
          pollId: poll.pollId,
          question: poll.question,
          myAnswer: myPollAnswer,
        }
      : null,
  };
}

async function createSession(payload, createdBy = "admin") {
  const date = String(payload.date || "").trim();
  const time = String(payload.time || "").trim();
  if (!date || !time) throw new Error("Thiếu ngày hoặc giờ cho buổi chơi.");

  const sessionId = `S${Date.now()}`;
  const ts = nowIso();
  const location = String(payload.location || "").trim();
  const note = String(payload.note || "").trim();
  const pollQuestion = String(payload.pollQuestion || "").trim();
  const voteDeadline = parseVoteDeadline(payload.voteDeadline, date, time);
  const maxPlayers = parseMaxPlayers(payload.maxPlayers);

  await query(
    `
    INSERT INTO sessions(
      session_id, date, time, location, note, fixed_court_cost, extra_courts, shuttlecock_cost, total_cost, created_by, created_at, vote_status, booking_image_url, vote_locked, vote_deadline, max_players
    )
    VALUES ($1,$2,$3,$4,$5,0,0,0,0,$6,$7,'open','',FALSE,$8,$9)
    `,
    [sessionId, date, time, location, note, createdBy, ts, voteDeadline, maxPlayers],
  );

  const members = await getActiveFixedMembers();
  for (const member of members) {
    await query(
      `
      INSERT INTO session_participants(session_id, member_id, member_name, member_name_ci, participant_type, participant_level, status)
      VALUES ($1,$2,$3,$4,'Cố định',$5,'pending')
      ON CONFLICT(session_id, member_name_ci) DO NOTHING
      `,
      [
        sessionId,
        member.memberId,
        member.name,
        safeLower(member.name),
        normalizeLevel(member.level),
      ],
    );
  }

  let poll = null;
  if (pollQuestion) {
    const pollId = `P${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    await query(
      `
      INSERT INTO polls(poll_id, session_id, question, created_at)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT(session_id) DO UPDATE SET question = EXCLUDED.question
      `,
      [pollId, sessionId, pollQuestion, ts],
    );
    poll = { pollId, question: pollQuestion };
  }

  return { sessionId, totalCost: 0, poll };
}

async function settleSession(input) {
  return withTransaction(() => settleSessionTx(input));
}

async function settleSessionTx({
  sessionId,
  fixedCourtCost,
  extraCourts,
  shuttlecockCost,
  fixedMembers,
  guests,
}) {
  const targetSession = await getSessionById(sessionId);
  if (!targetSession) throw new Error("Không tìm thấy buổi chơi cần chốt.");

  const settings = await getSettings();
  const activeMembers = await getActiveFixedMembers();
  const fixedByName = {};
  (Array.isArray(fixedMembers) ? fixedMembers : []).forEach((item) => {
    const name = String(item?.name || "").trim();
    if (!name) return;
    fixedByName[safeLower(name)] = Boolean(item.present);
  });

  const payload = {
    date: targetSession.date,
    fixedCourtCost: toNumber(fixedCourtCost),
    extraCourts: Math.max(0, toNumber(extraCourts)),
    shuttlecockCost: Math.max(0, toNumber(shuttlecockCost)),
    fixedMembers: activeMembers.map((member) => ({
      name: member.name,
      present: Boolean(fixedByName[safeLower(member.name)]),
    })),
    guests: (Array.isArray(guests) ? guests : [])
      .map((item) => ({
        name: String(item?.name || "").trim(),
        gender: normalizeGender(item?.gender),
      }))
      .filter((item) => item.name),
  };
  const calcResult = calculateSession(payload, settings);
  const ts = nowIso();

  for (const member of activeMembers) {
    await query(
      `
      INSERT INTO session_participants(session_id, member_id, member_name, member_name_ci, participant_type, participant_level, status, responded_at)
      VALUES ($1,$2,$3,$4,'Cố định',$5,$6,$7)
      ON CONFLICT(session_id, member_name_ci) DO UPDATE
      SET status = EXCLUDED.status, responded_at = EXCLUDED.responded_at, member_id = EXCLUDED.member_id, participant_type = 'Cố định', participant_level = EXCLUDED.participant_level
      `,
      [
        sessionId,
        member.memberId,
        member.name,
        safeLower(member.name),
        normalizeLevel(member.level),
        fixedByName[safeLower(member.name)] ? "yes" : "no",
        ts,
      ],
    );
  }

  await query(`DELETE FROM participants WHERE session_id = $1`, [sessionId]);
  for (const participant of calcResult.participants) {
    await query(
      `
      INSERT INTO participants(session_id, date, name, type, gender, present, amount, note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'')
      `,
      [
        sessionId,
        targetSession.date,
        participant.name,
        participant.type,
        participant.gender || "",
        Boolean(participant.present),
        Math.round(toNumber(participant.amount)),
      ],
    );
  }

  await query(
    `
    UPDATE sessions
    SET fixed_court_cost = $2,
        extra_courts = $3,
        shuttlecock_cost = $4,
        total_cost = $5
    WHERE session_id = $1
    `,
    [
      sessionId,
      calcResult.fixedCourtCost,
      calcResult.extraCourts,
      calcResult.shuttlecockCost,
      calcResult.totalCost,
    ],
  );

  await recomputeDebts();
  return calcResult;
}

// Sheets có thể làm rơi số 0 đầu, nên chỉ so phần sau 0 hoặc 84.
function phoneKey(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length >= 11 && digits.startsWith("84") ? digits.slice(2) : digits.replace(/^0+/, "");
}

async function verifyMemberLogin(memberName, phoneNumber) {
  const name = String(memberName || "").trim();
  if (!name || !phoneKey(phoneNumber)) throw new Error("Bạn cần chọn thành viên và nhập số điện thoại.");
  const result = await query(
    `SELECT * FROM members WHERE LOWER(name) = LOWER($1) AND active = TRUE`,
    [name],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Thành viên không tồn tại hoặc đã bị khóa.");
  if (!phoneKey(row.phone_number))
    throw new Error("Tài khoản này chưa có số điện thoại. Nhờ admin thêm số để đăng nhập.");
  if (phoneKey(row.phone_number) !== phoneKey(phoneNumber))
    throw new Error("Số điện thoại không khớp. Nhờ admin kiểm tra nếu bạn đã đổi số.");
  return mapMember(row);
}

async function updateMemberLevel(memberName, level) {
  const result = await query(
    `
    UPDATE members
    SET level = $2, updated_at = NOW()
    WHERE LOWER(name) = LOWER($1)
    RETURNING *
    `,
    [memberName, normalizeLevel(level)],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Không tìm thấy thành viên.");
  return mapMember(row);
}

// Đăng nhập và mọi chỗ tra cứu đều không phân biệt hoa thường, nên tên cũng phải khác nhau theo cách đó.
async function assertNameFree(name, memberId = "") {
  const clash = (await getMembers()).some((item) => item.memberId !== memberId && safeLower(item.name) === safeLower(name));
  if (clash) throw new Error(`"${name}" đã có trong danh sách thành viên.`);
}

async function createMember({
  name,
  type,
  gender,
  birthday,
  phoneNumber,
  level,
  active = true,
}) {
  const safeName = String(name || "").trim();
  if (!safeName) throw new Error("Tên thành viên không được để trống.");
  await assertNameFree(safeName);
  const memberType = normalizeMemberType(type);
  const memberGender = normalizeGender(gender);
  const safeBirthday = normalizeBirthday(birthday);
  const safePhone = normalizePhone(phoneNumber);
  const safeLevel = normalizeLevel(level);
  const memberId = buildMemberIdUnique(safeName);
  const ts = nowIso();

  const result = await query(
    `
    INSERT INTO members(member_id, name, type, gender, birthday, level, active, phone_number, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
    RETURNING *
    `,
    [
      memberId,
      safeName,
      memberType,
      memberGender,
      safeBirthday,
      safeLevel,
      Boolean(active),
      safePhone,
      ts,
    ],
  );
  return mapMember(result.rows[0]);
}

async function deleteMember(memberId) {
  const safeMemberId = String(memberId || "").trim();
  if (!safeMemberId) throw new Error("Thiếu memberId.");
  const existingResult = await query(
    `SELECT * FROM members WHERE member_id = $1`,
    [safeMemberId],
  );
  const existing = existingResult.rows[0];
  if (!existing) throw new Error("Không tìm thấy thành viên cần xóa.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `
      UPDATE tournament_pairs
      SET status = 'cancelled', responded_at = NOW()
      WHERE status IN ('pending', 'locked')
        AND (member_a_id = $1 OR member_b_id = $1)
      `,
      [safeMemberId],
    );
    await client.query(
      `DELETE FROM tournament_player_events WHERE member_id = $1`,
      [safeMemberId],
    );
    await client.query(
      `DELETE FROM tournament_member_stats WHERE member_id = $1`,
      [safeMemberId],
    );
    await client.query(
      `DELETE FROM tournament_registrations WHERE member_id = $1`,
      [safeMemberId],
    );
    await client.query(
      `DELETE FROM birthday_drink_orders WHERE member_id = $1`,
      [safeMemberId],
    );
    await client.query(`DELETE FROM push_tokens WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query(`DELETE FROM payment_claims WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query(`DELETE FROM push_mutes WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query(`DELETE FROM member_credits WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query(`DELETE FROM debts WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query(`DELETE FROM members WHERE member_id = $1`, [
      safeMemberId,
    ]);
    await client.query("COMMIT");
    return {
      memberId: safeMemberId,
      name: String(existing.name || "").trim(),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateMemberProfile(memberId, payload) {
  const safeMemberId = String(memberId || "").trim();
  if (!safeMemberId) throw new Error("Thiếu memberId.");
  const existingResult = await query(
    `SELECT * FROM members WHERE member_id = $1`,
    [safeMemberId],
  );
  const existing = existingResult.rows[0];
  if (!existing) throw new Error("Không tìm thấy thành viên cần cập nhật.");

  const oldName = String(existing.name || "").trim();
  const newName = String(payload?.name || oldName).trim();
  if (!newName) throw new Error("Tên thành viên không được để trống.");
  if (safeLower(newName) !== safeLower(oldName)) await assertNameFree(newName, safeMemberId);

  const nextType = normalizeMemberType(payload?.type || existing.type || "GL");
  const nextGender = normalizeGender(payload?.gender ?? existing.gender ?? "");
  const nextBirthday = normalizeBirthday(
    payload?.birthday ?? existing.birthday ?? "",
  );
  const nextPhone = normalizePhone(
    payload?.phoneNumber ?? existing.phone_number ?? "",
  );
  const nextLevel = normalizeLevel(payload?.level ?? existing.level ?? 5);
  const nextActive =
    payload?.active === undefined
      ? Boolean(existing.active)
      : String(payload.active).toLowerCase() !== "false";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updatedMemberResult = await client.query(
      `
      UPDATE members
      SET name = $2,
          type = $3,
          gender = $4,
          birthday = $5,
          level = $6,
          active = $7,
          phone_number = $8,
          updated_at = NOW()
      WHERE member_id = $1
      RETURNING *
      `,
      [
        safeMemberId,
        newName,
        nextType,
        nextGender,
        nextBirthday,
        nextLevel,
        nextActive,
        nextPhone,
      ],
    );
    await client.query(
      `
      UPDATE session_participants
      SET member_name = $2,
          member_name_ci = $3
      WHERE member_id = $1
      `,
      [safeMemberId, newName, safeLower(newName)],
    );
    await client.query(
      `
      UPDATE poll_answers
      SET member_name = $2,
          member_name_ci = $3
      WHERE member_id = $1
      `,
      [safeMemberId, newName, safeLower(newName)],
    );
    await client.query(
      `UPDATE payments SET member_name = $2 WHERE member_id = $1`,
      [safeMemberId, newName],
    );
    await client.query(
      `UPDATE debts SET member_name = $2 WHERE member_id = $1`,
      [safeMemberId, newName],
    );
    if (oldName !== newName) {
      await client.query(
        `UPDATE participants SET name = $2 WHERE LOWER(name) = LOWER($1)`,
        [oldName, newName],
      );
    }
    await client.query("COMMIT");
    return mapMember(updatedMemberResult.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function normalizeBirthdayEventDate(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error("event date phải có định dạng YYYY-MM-DD.");
  }
  return text;
}

function normalizeBirthdayEventBrands(value) {
  const list = Array.isArray(value) ? value : [];
  const brands = list
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .filter(
      (item, idx, arr) =>
        arr.findIndex((v) => safeLower(v) === safeLower(item)) === idx,
    );
  if (!brands.length)
    throw new Error("Cần ít nhất 1 brand cho birthday event.");
  return brands;
}

function normalizeBirthdayEventDrinks(value) {
  const list = Array.isArray(value) ? value : [];
  return list
    .map((item, index) => ({
      brandName: String(item?.brandName || "").trim(),
      drinkName: String(item?.drinkName || "").trim(),
      price:
        item?.price === null ||
        item?.price === undefined ||
        String(item.price).trim() === ""
          ? null
          : Math.max(0, Math.round(toNumber(item.price))),
      imageUrl: String(item?.imageUrl || "").trim(),
      sortOrder: Math.max(0, Math.round(toNumber(item?.sortOrder, index))),
    }))
    .filter((item) => item.brandName && item.drinkName);
}

async function createBirthdayEvent(payload, createdBy = "admin") {
  const eventName = String(payload?.eventName || "").trim();
  if (!eventName) throw new Error("event_name không được để trống.");
  const eventDate = normalizeBirthdayEventDate(payload?.date);
  const description = String(payload?.description || "").trim();
  const brands = normalizeBirthdayEventBrands(payload?.brands);
  const drinks = normalizeBirthdayEventDrinks(payload?.drinks);
  if (!drinks.length) throw new Error("Cần ít nhất 1 món nước.");

  const brandSet = new Set(brands.map((item) => safeLower(item)));
  const invalidDrink = drinks.find(
    (item) => !brandSet.has(safeLower(item.brandName)),
  );
  if (invalidDrink) {
    throw new Error(
      `Món ${invalidDrink.drinkName} dùng brand không nằm trong danh sách được chọn.`,
    );
  }

  const eventId = `BE_${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `
      INSERT INTO birthday_events(event_id, event_name, event_date, description, created_by, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,NOW(),NOW())
      `,
      [eventId, eventName, eventDate, description, createdBy],
    );
    for (let i = 0; i < brands.length; i += 1) {
      await client.query(
        `
        INSERT INTO birthday_event_brands(event_id, brand_name, sort_order)
        VALUES ($1,$2,$3)
        `,
        [eventId, brands[i], i],
      );
    }
    for (let i = 0; i < drinks.length; i += 1) {
      const drink = drinks[i];
      const drinkId = `BD_${Date.now().toString(36)}_${i}_${Math.floor(Math.random() * 1000)}`;
      await client.query(
        `
        INSERT INTO birthday_event_drinks(drink_id, event_id, brand_name, drink_name, price, image_url, is_active, sort_order, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7,NOW(),NOW())
        `,
        [
          drinkId,
          eventId,
          drink.brandName,
          drink.drinkName,
          drink.price,
          drink.imageUrl,
          drink.sortOrder,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return getBirthdayEventDetail(eventId, "");
}

async function getBirthdayEvents(limit = 50) {
  const result = await query(
    `
    SELECT event_id, event_name, event_date, description, created_by, created_at, updated_at
    FROM birthday_events
    ORDER BY event_date DESC, created_at DESC
    LIMIT $1
    `,
    [Math.max(1, Number(limit || 50))],
  );
  return result.rows.map((row) => ({
    eventId: row.event_id,
    eventName: row.event_name,
    date: row.event_date,
    description: row.description || "",
    createdBy: row.created_by || "admin",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
  }));
}

async function getBirthdayEventDetail(eventId, memberName = "") {
  const safeEventId = String(eventId || "").trim();
  if (!safeEventId) throw new Error("Thiếu eventId.");
  const [eventResult, brandResult, drinkResult, orderResult] =
    await Promise.all([
      query(`SELECT * FROM birthday_events WHERE event_id = $1`, [safeEventId]),
      query(
        `SELECT brand_name, sort_order FROM birthday_event_brands WHERE event_id = $1 ORDER BY sort_order ASC, brand_name ASC`,
        [safeEventId],
      ),
      query(
        `SELECT drink_id, brand_name, drink_name, price, image_url, is_active, sort_order FROM birthday_event_drinks WHERE event_id = $1 ORDER BY brand_name ASC, sort_order ASC, drink_name ASC`,
        [safeEventId],
      ),
      query(
        `
      SELECT o.member_id, o.member_name, o.drink_id, o.quantity, o.updated_at, d.brand_name, d.drink_name
      FROM birthday_drink_orders o
      LEFT JOIN birthday_event_drinks d ON d.drink_id = o.drink_id
      WHERE o.event_id = $1
      `,
        [safeEventId],
      ),
    ]);
  const event = eventResult.rows[0];
  if (!event) throw new Error("Không tìm thấy birthday event.");
  const brands = brandResult.rows.map((row) => row.brand_name);
  const drinks = drinkResult.rows.map((row) => ({
    drinkId: row.drink_id,
    brandName: row.brand_name,
    drinkName: row.drink_name,
    price:
      row.price === null || row.price === undefined
        ? null
        : Math.round(toNumber(row.price)),
    imageUrl: row.image_url || "",
    isActive: Boolean(row.is_active),
    sortOrder: Math.round(toNumber(row.sort_order)),
  }));
  const orders = orderResult.rows.map((row) => ({
    memberId: row.member_id,
    memberName: row.member_name,
    drinkId: row.drink_id,
    drinkName: row.drink_name || "",
    brandName: row.brand_name || "",
    quantity: Math.max(1, Math.round(toNumber(row.quantity, 1))),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
  }));
  const selectedOrder =
    orders.find(
      (item) => safeLower(item.memberName) === safeLower(memberName),
    ) || null;
  return {
    eventId: event.event_id,
    eventName: event.event_name,
    date: event.event_date,
    description: event.description || "",
    createdBy: event.created_by || "admin",
    createdAt: event.created_at ? new Date(event.created_at).toISOString() : "",
    updatedAt: event.updated_at ? new Date(event.updated_at).toISOString() : "",
    brands,
    drinks,
    selectedOrder,
    orders,
  };
}

async function upsertBirthdayDrinkSelection({
  eventId,
  memberName,
  drinkId,
  quantity = 1,
}) {
  const safeEventId = String(eventId || "").trim();
  const safeDrinkId = String(drinkId || "").trim();
  const safeMemberName = String(memberName || "").trim();
  if (!safeEventId) throw new Error("Thiếu eventId.");
  if (!safeDrinkId) throw new Error("Thiếu drinkId.");
  if (!safeMemberName) throw new Error("Thiếu memberName.");
  const safeQuantity = Math.max(1, Math.round(toNumber(quantity, 1)));

  const [memberResult, drinkResult] = await Promise.all([
    query(`SELECT member_id, name FROM members WHERE LOWER(name) = LOWER($1)`, [
      safeMemberName,
    ]),
    query(
      `SELECT drink_id, event_id, brand_name, drink_name FROM birthday_event_drinks WHERE drink_id = $1 AND event_id = $2 AND is_active = TRUE`,
      [safeDrinkId, safeEventId],
    ),
  ]);
  const member = memberResult.rows[0];
  if (!member) throw new Error("Không tìm thấy member.");
  const drink = drinkResult.rows[0];
  if (!drink) throw new Error("Không tìm thấy món nước hợp lệ cho event.");

  const result = await query(
    `
    INSERT INTO birthday_drink_orders(event_id, member_id, member_name, drink_id, quantity, updated_at)
    VALUES ($1,$2,$3,$4,$5,NOW())
    ON CONFLICT(event_id, member_id) DO UPDATE
    SET member_name = EXCLUDED.member_name,
        drink_id = EXCLUDED.drink_id,
        quantity = EXCLUDED.quantity,
        updated_at = EXCLUDED.updated_at
    RETURNING *
    `,
    [safeEventId, member.member_id, member.name, safeDrinkId, safeQuantity],
  );
  const row = result.rows[0];
  return {
    eventId: row.event_id,
    memberId: row.member_id,
    memberName: row.member_name,
    drinkId: row.drink_id,
    quantity: Math.max(1, Math.round(toNumber(row.quantity, 1))),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    drinkName: drink.drink_name,
    brandName: drink.brand_name,
  };
}

async function getBirthdayEventAdminView(eventId) {
  const detail = await getBirthdayEventDetail(eventId, "");
  const grouped = {};
  detail.orders.forEach((order) => {
    const brand = order.brandName || "Khác";
    if (!grouped[brand])
      grouped[brand] = {
        brandName: brand,
        totalQuantity: 0,
        drinks: {},
        users: [],
      };
    grouped[brand].totalQuantity += order.quantity;
    grouped[brand].users.push({
      memberId: order.memberId,
      memberName: order.memberName,
      drinkId: order.drinkId,
      drinkName: order.drinkName,
      quantity: order.quantity,
      updatedAt: order.updatedAt,
    });
    if (!grouped[brand].drinks[order.drinkId]) {
      grouped[brand].drinks[order.drinkId] = {
        drinkId: order.drinkId,
        drinkName: order.drinkName,
        totalQuantity: 0,
      };
    }
    grouped[brand].drinks[order.drinkId].totalQuantity += order.quantity;
  });
  const groupedByBrand = Object.values(grouped).map((item) => ({
    brandName: item.brandName,
    totalQuantity: item.totalQuantity,
    drinks: Object.values(item.drinks).sort(
      (a, b) => b.totalQuantity - a.totalQuantity,
    ),
    users: item.users.sort((a, b) => a.memberName.localeCompare(b.memberName)),
  }));
  return {
    eventId: detail.eventId,
    eventName: detail.eventName,
    date: detail.date,
    description: detail.description,
    groupedByBrand,
    allOrders: detail.orders.sort((a, b) =>
      a.memberName.localeCompare(b.memberName),
    ),
  };
}

// Bấm lại cùng lựa chọn thì giữ giờ trả lời cũ, không mất chỗ.
const KEEP_TURN = `responded_at = CASE WHEN session_participants.status = EXCLUDED.status
  THEN COALESCE(session_participants.responded_at, EXCLUDED.responded_at) ELSE EXCLUDED.responded_at END`;

async function respondToSession(input) {
  return withSeatChange(String(input.sessionId || "").trim(), () => respondToSessionTx(input));
}

async function respondToSessionTx({
  sessionId,
  memberName,
  status,
  pollAnswer,
  isAdmin = false,
}) {
  const safeStatus = safeLower(status);
  if (!["yes", "no"].includes(safeStatus)) {
    throw new Error("Trạng thái tham gia chỉ nhận yes/no.");
  }
  const memberResult = await query(
    `SELECT * FROM members WHERE LOWER(name) = LOWER($1)`,
    [memberName],
  );
  const member = memberResult.rows[0];
  if (!member) throw new Error("Không tìm thấy thành viên.");

  const session = await getSessionById(sessionId);
  assertSessionAcceptsVotes(session);
  assertUserVoteNotLocked(session, isAdmin);

  const ts = nowIso();
  await query(
    `
    INSERT INTO session_participants(session_id, member_id, member_name, member_name_ci, participant_type, participant_level, status, responded_at)
    VALUES ($1,$2,$3,$4,'Cố định',$5,$6,$7)
    ON CONFLICT(session_id, member_name_ci) DO UPDATE
    SET status = EXCLUDED.status, ${KEEP_TURN}, invited_by = '', member_id = EXCLUDED.member_id, participant_type = 'Cố định', participant_level = EXCLUDED.participant_level
    `,
    [
      sessionId,
      member.member_id,
      member.name,
      safeLower(member.name),
      normalizeLevel(member.level),
      safeStatus,
      ts,
    ],
  );

  const poll = await getPollBySession(sessionId);
  if (poll) {
    const answerText = String(pollAnswer || "").trim();
    if (answerText) {
      await query(
        `
        INSERT INTO poll_answers(poll_id, session_id, member_id, member_name, member_name_ci, answer, answered_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(session_id, member_name_ci) DO UPDATE
        SET answer = EXCLUDED.answer, answered_at = EXCLUDED.answered_at, poll_id = EXCLUDED.poll_id, member_id = EXCLUDED.member_id
        `,
        [
          poll.pollId,
          sessionId,
          member.member_id,
          member.name,
          safeLower(member.name),
          answerText,
          ts,
        ],
      );
    }
  }

  // Người dẫn không đi thì khách của họ cũng không đi.
  const guestsOut =
    safeStatus === "no"
      ? (
          await query(
            `UPDATE session_participants SET status = 'no', responded_at = $3 WHERE session_id = $1 AND invited_by = $2 AND status = 'yes'`,
            [sessionId, member.member_id, ts],
          )
        ).rowCount
      : 0;
  const queue = session.maxPlayers
    ? (await getSessionParticipants(sessionId))
        .filter((item) => item.status === "waiting")
        .sort((x, y) => x.respondedAt.localeCompare(y.respondedAt))
    : [];
  const position = queue.findIndex((item) => item.memberId === member.member_id) + 1;
  return {
    sessionId,
    memberName: member.name,
    status: position ? "waiting" : safeStatus,
    position,
    guestsOut,
  };
}

async function answerPoll({ sessionId, memberName, answer, isAdmin = false }) {
  const answerText = String(answer || "").trim();
  if (!answerText) throw new Error("Câu trả lời poll không được để trống.");

  const session = await getSessionById(sessionId);
  if (!session) throw new Error("Không tìm thấy buổi chơi.");
  assertSessionAcceptsVotes(session);
  assertUserVoteNotLocked(session, isAdmin);

  const memberResult = await query(
    `SELECT * FROM members WHERE LOWER(name) = LOWER($1)`,
    [memberName],
  );
  const member = memberResult.rows[0];
  if (!member) throw new Error("Không tìm thấy thành viên.");

  const poll = await getPollBySession(sessionId);
  if (!poll) throw new Error("Buổi này không có poll đang mở.");

  const ts = nowIso();
  await query(
    `
    INSERT INTO poll_answers(poll_id, session_id, member_id, member_name, member_name_ci, answer, answered_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(session_id, member_name_ci) DO UPDATE
    SET answer = EXCLUDED.answer, answered_at = EXCLUDED.answered_at, poll_id = EXCLUDED.poll_id, member_id = EXCLUDED.member_id
    `,
    [
      poll.pollId,
      sessionId,
      member.member_id,
      member.name,
      safeLower(member.name),
      answerText,
      ts,
    ],
  );

  return {
    sessionId,
    pollId: poll.pollId,
    memberName: member.name,
    answer: answerText,
    answeredAt: ts,
  };
}

// Admin thêm được mọi khách; thành viên chỉ thêm và sửa khách do mình dẫn.
async function addGuestToSession(input) {
  return withSeatChange(String(input.sessionId || "").trim(), () => addGuestToSessionTx(input));
}

async function addGuestToSessionTx({
  sessionId,
  guestName,
  level = 5,
  status = "yes",
  isAdmin = false,
  inviterName = "",
}) {
  const session = await getSessionById(sessionId);
  assertSessionAcceptsVotes(session);
  assertUserVoteNotLocked(session, isAdmin);
  const name = String(guestName || "").trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Tên GL không được để trống.");
  if (name.length > 60) throw new Error("Tên người giao lưu quá dài.");
  const safeStatus = safeLower(status || "yes");
  if (!["yes", "no", "pending"].includes(safeStatus)) {
    throw new Error("Status của GL phải là yes/no/pending.");
  }

  const participants = await query(`SELECT * FROM session_participants WHERE session_id = $1`, [sessionId]);
  const existing = participants.rows.find((row) => row.member_name_ci === safeLower(name));
  const isGuest = existing?.participant_type === "GL" || existing?.member_id.startsWith("g_");
  const clash = existing
    ? !isGuest
    : (await query(`SELECT 1 FROM members WHERE LOWER(name) = LOWER($1) AND active = TRUE`, [name])).rows.length > 0;
  if (clash) throw new Error(`"${name}" là thành viên trong nhóm, không thêm làm khách được.`);

  let invitedBy = existing?.invited_by || "";
  if (!isAdmin) {
    const me = participants.rows.find(
      (row) => row.participant_type !== "GL" && row.member_name_ci === safeLower(inviterName),
    );
    if (me?.status !== "yes") throw new Error("Bạn cần chọn Có tham gia trước khi dẫn khách.");
    if (existing && existing.invited_by !== me.member_id)
      throw new Error(`"${name}" đã có trong danh sách của buổi này.`);
    invitedBy = me.member_id;
  }

  const guestId = existing?.member_id || `g_${sessionId}_${crypto.randomUUID().slice(0, 8)}`;
  await query(
    `
    INSERT INTO session_participants(session_id, member_id, member_name, member_name_ci, participant_type, participant_level, status, responded_at, invited_by)
    VALUES ($1,$2,$3,$4,'GL',$5,$6,$7,$8)
    ON CONFLICT(session_id, member_name_ci) DO UPDATE
    SET participant_type = 'GL',
        participant_level = EXCLUDED.participant_level,
        status = EXCLUDED.status,
        ${KEEP_TURN},
        invited_by = EXCLUDED.invited_by
    `,
    [sessionId, guestId, name, safeLower(name), normalizeLevel(level), safeStatus, nowIso(), invitedBy],
  );
  return {
    sessionId,
    guestId,
    guestName: name,
    status: safeStatus,
    level: normalizeLevel(level),
  };
}

async function removeGuestFromSession({ sessionId, guestId, isAdmin = false, inviterName = "" }) {
  return withSeatChange(sessionId, async () => {
    const session = await getSessionById(sessionId);
    assertSessionAcceptsVotes(session);
    assertUserVoteNotLocked(session, isAdmin);
    const result = await query(
      `
      DELETE FROM session_participants
      WHERE session_id = $1 AND member_id = $2 AND member_id LIKE 'g\\_%'
        AND ($3 OR invited_by IN (SELECT member_id FROM members WHERE LOWER(name) = LOWER($4)))
      RETURNING member_name
      `,
      [sessionId, guestId, isAdmin, inviterName],
    );
    if (!result.rows[0]) throw new Error("Không tìm thấy khách của bạn trong buổi này.");
    return { guestName: result.rows[0].member_name };
  });
}

async function addPayment(input) {
  return withTransaction(() => addPaymentTx(input));
}

async function addPaymentTx({ date, memberName, amount, note }) {
  const safeAmount = toNumber(amount);
  if (safeAmount <= 0) throw new Error("Số tiền thanh toán phải lớn hơn 0.");
  const paymentId = crypto.randomUUID();
  const paymentDate =
    String(date || "").trim() || new Date().toISOString().slice(0, 10);
  const memberResult = await query(
    `SELECT * FROM members WHERE LOWER(name) = LOWER($1)`,
    [memberName],
  );
  const member = memberResult.rows[0];
  await query(
    `
    INSERT INTO payments(payment_id, date, member_id, member_name, amount, note, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    `,
    [
      paymentId,
      paymentDate,
      member?.member_id || "",
      member?.name || String(memberName || "").trim(),
      Math.round(safeAmount),
      String(note || "").trim(),
      nowIso(),
    ],
  );
  await recomputeDebts();
}

function computeEqualShares(totalAmountRounded, participantCount) {
  const count = Math.max(0, Number(participantCount || 0));
  if (count <= 0) return [];
  const base = Math.floor(totalAmountRounded / count);
  const remainder = totalAmountRounded - base * count;
  // Distribute remainder (+1) to the first `remainder` participants so that:
  // sum(shares) == totalAmountRounded
  return Array.from({ length: count }).map(
    (_item, idx) => base + (idx < remainder ? 1 : 0),
  );
}

function buildDebtMemberIdFromName(name) {
  const key = safeLower(name);
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return `d_${hash.slice(0, 12)}`;
}

async function addExpense(input) {
  return withTransaction(() => addExpenseTx(input));
}

async function addExpenseTx({
  sessionId,
  name,
  totalAmount,
  participants,
  splitMethod,
  note,
}) {
  const safeName = String(name || "").trim();
  if (!safeName) throw new Error("Thiếu tên chi phí.");
  const safeTotal = toNumber(totalAmount);
  if (safeTotal <= 0) throw new Error("Tổng chi phí phải lớn hơn 0.");

  const safeSessionId = String(sessionId || "").trim();
  if (!safeSessionId) throw new Error("Thiếu sessionId cho chi phí.");
  const targetSession = await getSessionById(safeSessionId);
  if (!targetSession)
    throw new Error("Không tìm thấy buổi chơi để gắn chi phí.");

  const safeSplitMethod = String(splitMethod || "equal")
    .trim()
    .toLowerCase();
  if (safeSplitMethod !== "equal")
    throw new Error("Chỉ hỗ trợ split method = equal tại thời điểm hiện tại.");

  const participantNames = Array.isArray(participants)
    ? participants.map((p) => String(p || "").trim()).filter(Boolean)
    : [];
  if (!participantNames.length)
    throw new Error("Danh sách participants không được để trống.");

  const totalRounded = Math.round(safeTotal);
  const shares = computeEqualShares(totalRounded, participantNames.length);

  const participantNamesLower = participantNames.map((p) => safeLower(p));
  const membersResult = await query(
    `SELECT member_id, name FROM members WHERE LOWER(name) = ANY($1::text[])`,
    [participantNamesLower],
  );

  const memberByLower = {};
  membersResult.rows.forEach((row) => {
    memberByLower[safeLower(row.name)] = row;
  });

  const expenseId = crypto.randomUUID();
  const ts = nowIso();

  await query(
    `
      INSERT INTO expenses(expense_id, session_id, date, name, total_amount, split_method, note, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    `,
    [
      expenseId,
      safeSessionId,
      targetSession.date,
      safeName,
      totalRounded,
      "equal",
      String(note || "").trim(),
      ts,
    ],
  );

  for (let i = 0; i < participantNames.length; i += 1) {
    const pLower = participantNamesLower[i];
    const member = memberByLower[pLower];
    const memberName = participantNames[i];
    await query(
      `
        INSERT INTO expense_participants(expense_id, member_id, member_name, member_name_ci, share_amount, split_method)
        VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT(expense_id, member_name_ci) DO UPDATE
        SET member_id = EXCLUDED.member_id,
            member_name = EXCLUDED.member_name,
            share_amount = EXCLUDED.share_amount,
            split_method = EXCLUDED.split_method
      `,
      [
        expenseId,
        member?.member_id || "",
        memberName,
        pLower,
        shares[i],
        "equal",
      ],
    );
  }

  await recomputeDebts();
  return {
    expenseId,
    sessionId: safeSessionId,
    date: targetSession.date,
    name: safeName,
    totalAmount: totalRounded,
    splitMethod: "equal",
    createdAt: ts,
  };
}

async function getExpenses(limit = 50) {
  const safeLimit = Math.max(1, Number(limit || 50));
  const expensesResult = await query(
    `
      SELECT *
      FROM expenses
      ORDER BY date DESC, created_at DESC
      LIMIT $1
    `,
    [safeLimit],
  );
  const expenses = expensesResult.rows.map((row) => ({
    expenseId: row.expense_id,
    sessionId: row.session_id,
    date: row.date || "",
    name: row.name || "",
    totalAmount: Math.round(toNumber(row.total_amount)),
    splitMethod: row.split_method || "equal",
    note: row.note || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
  }));

  if (!expenses.length) return [];

  const expenseIds = expenses.map((e) => e.expenseId);
  const participantsResult = await query(
    `
      SELECT expense_id, member_name, share_amount
      FROM expense_participants
      WHERE expense_id = ANY($1::text[])
      ORDER BY created_at ASC
    `,
    [expenseIds],
  );

  const participantsByExpense = {};
  participantsResult.rows.forEach((row) => {
    const id = row.expense_id;
    if (!participantsByExpense[id]) participantsByExpense[id] = [];
    participantsByExpense[id].push({
      memberName: row.member_name || "",
      shareAmount: Math.round(toNumber(row.share_amount)),
    });
  });

  return expenses.map((e) => ({
    ...e,
    participants: participantsByExpense[e.expenseId] || [],
  }));
}

async function recomputeDebts() {
  return withTransaction(recomputeDebtsTx);
}

async function recomputeDebtsTx() {
  // Tuần tự hóa các lần recompute đồng thời; khóa tự nhả khi COMMIT/ROLLBACK.
  await query(`SELECT pg_advisory_xact_lock(hashtext('recompute_debts'))`);
  // Tuần tự: 1 client trong transaction không chạy query song song được.
  const allMembers = await getMembers();
  const activeFixedMembers = await getActiveFixedMembers();
  const participantsResult = await query(`SELECT * FROM participants`);
  const paymentsResult = await query(`SELECT * FROM payments`);
  const expenseParticipantsResult = await query(
    `SELECT * FROM expense_participants`,
  );

  const memberByName = {};
  allMembers.forEach((member) => {
    memberByName[safeLower(member.name)] = member;
  });

  const dueByName = {};
  participantsResult.rows.forEach((row) => {
    if (!row.present) return;
    const name = String(row.name || "").trim();
    if (!name) return;
    dueByName[name] = (dueByName[name] || 0) + Math.round(toNumber(row.amount));
  });

  expenseParticipantsResult.rows.forEach((row) => {
    const name = String(row.member_name || "").trim();
    if (!name) return;
    dueByName[name] =
      (dueByName[name] || 0) + Math.round(toNumber(row.share_amount));
  });

  const paidByName = {};
  paymentsResult.rows.forEach((row) => {
    const name = String(row.member_name || "").trim();
    if (!name) return;
    paidByName[name] =
      (paidByName[name] || 0) + Math.round(toNumber(row.amount));
  });

  const names = new Set([
    ...activeFixedMembers.map((member) => member.name),
    ...Object.keys(dueByName),
    ...Object.keys(paidByName),
  ]);
  const ts = nowIso();

  await query(`DELETE FROM debts`);
  for (const name of names) {
    const member = memberByName[safeLower(name)] || null;
    const totalDue = Math.round(dueByName[name] || 0);
    const totalPaid = Math.round(paidByName[name] || 0);
    const debtMemberId = member?.memberId || buildDebtMemberIdFromName(name);
    await query(
      `
      INSERT INTO debts(member_id, member_name, total_due, total_paid, balance, last_updated)
      VALUES ($1,$2,$3,$4,$5,$6)
      `,
      [
        debtMemberId,
        member?.name || name,
        totalDue,
        totalPaid,
        totalDue - totalPaid,
        ts,
      ],
    );
  }
}

async function getDebts() {
  const result = await query(`SELECT * FROM debts ORDER BY member_name ASC`);
  return result.rows.map((row) => ({
    memberId: row.member_id || "",
    memberName: row.member_name,
    totalDue: Math.round(toNumber(row.total_due)),
    totalPaid: Math.round(toNumber(row.total_paid)),
    balance: Math.round(toNumber(row.balance)),
    lastUpdated: row.last_updated
      ? new Date(row.last_updated).toISOString()
      : "",
  }));
}

async function getPayments(limit = 1000) {
  const result = await query(
    `
    SELECT * FROM payments
    ORDER BY date DESC, created_at DESC
    LIMIT $1
    `,
    [Math.max(1, limit)],
  );
  return result.rows.map((row) => ({
    paymentId: row.payment_id,
    date: row.date,
    memberId: row.member_id || "",
    memberName: row.member_name,
    amount: Math.round(toNumber(row.amount)),
    note: row.note || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
  }));
}

async function getMemberHistory(memberName, limit = 20) {
  const result = await query(
    `
    SELECT sp.session_id, sp.status, s.date, s.time, s.location, s.total_cost
    FROM session_participants sp
    LEFT JOIN sessions s ON s.session_id = sp.session_id
    WHERE sp.member_name_ci = $1
    ORDER BY s.date DESC, s.time DESC
    LIMIT $2
    `,
    [safeLower(memberName), Math.max(1, limit)],
  );
  return result.rows.map((row) => ({
    sessionId: row.session_id,
    date: row.date || "",
    time: row.time || "",
    location: row.location || "",
    status: safeLower(row.status || "pending"),
    totalCost: Math.round(toNumber(row.total_cost)),
  }));
}

async function getPairHistoryCount() {
  const result = await query(
    `SELECT pair_key, COUNT(*)::int AS count FROM match_pair_history GROUP BY pair_key`,
  );
  const map = {};
  result.rows.forEach((row) => {
    map[row.pair_key] = toNumber(row.count);
  });
  return map;
}

async function recordMatchPairs(sessionId, rounds, buildPairKey) {
  for (const roundItem of rounds) {
    for (const match of roundItem.matches) {
      const pairs = [
        [match.teamA[0].name, match.teamA[1].name],
        [match.teamB[0].name, match.teamB[1].name],
      ];
      for (const pair of pairs) {
        await query(
          `
          INSERT INTO match_pair_history(session_id, round, pair_key, member_a, member_b, created_at)
          VALUES ($1,$2,$3,$4,$5,$6)
          `,
          [
            sessionId,
            roundItem.round,
            buildPairKey(pair[0], pair[1]),
            pair[0],
            pair[1],
            nowIso(),
          ],
        );
      }
    }
  }
}

// Trận đã có kết quả được giữ lại, vòng mới xếp nối tiếp phía sau.
async function replaceGeneratedMatches(sessionId, matchDate, rounds) {
  return withTransaction(async () => {
    await query(`SELECT 1 FROM sessions WHERE session_id = $1 FOR UPDATE`, [sessionId]);
    await query(`DELETE FROM generated_matches WHERE session_id = $1 AND winner = ''`, [sessionId]);
    await query(
      `DELETE FROM generated_match_round_waiting WHERE session_id = $1 AND round NOT IN (SELECT round FROM generated_matches WHERE session_id = $1)`,
      [sessionId],
    );
    const kept = await query(
      `SELECT COALESCE(MAX(round), 0)::int AS round FROM generated_matches WHERE session_id = $1`,
      [sessionId],
    );
    for (const roundItem of rounds) {
      const round = kept.rows[0].round + roundItem.round;
      await query(
        `INSERT INTO generated_match_round_waiting(session_id, match_date, round, waiting_json) VALUES ($1,$2,$3,$4::jsonb)`,
        [sessionId, matchDate, round, JSON.stringify(roundItem.waiting)],
      );
      for (const [index, match] of roundItem.matches.entries()) {
        await query(
          `
          INSERT INTO generated_matches(match_date, session_id, round, match_no, court_no, team_a_json, team_b_json, level_diff)
          VALUES ($1,$2,$3,$4,$4,$5::jsonb,$6::jsonb,$7)
          `,
          [
            matchDate,
            sessionId,
            round,
            index + 1,
            JSON.stringify(match.teamA),
            JSON.stringify(match.teamB),
            Number(match.levelDiff || 0),
          ],
        );
      }
    }
  });
}

async function setMatchResult(matchId, { winner, scoreA, scoreB }) {
  const side = String(winner || "").toUpperCase();
  if (!["", "A", "B"].includes(side)) throw new Error("Chọn đội thắng.");
  const blank = (value) => value === null || value === undefined || value === "";
  let scores = [null, null];
  if (side && !(blank(scoreA) && blank(scoreB))) {
    scores = [scoreA, scoreB].map(Number);
    if (blank(scoreA) || blank(scoreB) || scores.some((value) => !Number.isInteger(value) || value < 0 || value > 99))
      throw new Error("Tỉ số phải là số từ 0 đến 99 cho cả hai đội.");
    if (scores[0] === scores[1] || scores[0] > scores[1] !== (side === "A"))
      throw new Error("Tỉ số không khớp với đội thắng.");
  }
  if (!/^\d+$/.test(String(matchId))) throw new Error("Không tìm thấy trận.");
  const result = await query(
    `UPDATE generated_matches SET winner = $2, score_a = $3, score_b = $4, updated_at = NOW() WHERE id = $1::bigint RETURNING id`,
    [matchId, side, ...scores],
  );
  if (!result.rows[0]) throw new Error("Không tìm thấy trận.");
}

async function getGeneratedMatchesByDate(matchDate, sessionId = "") {
  const date = String(matchDate || "").trim();
  if (!date) return { matches: [], waitingByRound: {} };
  const [result, waitingResult] = await Promise.all([
    query(
      `
      SELECT *
      FROM generated_matches
      WHERE match_date = $1 AND ($2 = '' OR session_id = $2)
      ORDER BY round ASC, match_no ASC
      `,
      [date, sessionId],
    ),
    query(
      `
      SELECT round, waiting_json
      FROM generated_match_round_waiting
      WHERE match_date = $1 AND ($2 = '' OR session_id = $2)
      ORDER BY round ASC
      `,
      [date, sessionId],
    ),
  ]);
  const waitingByRound = {};
  waitingResult.rows.forEach((row) => {
    const roundNo = Number(row.round || 1);
    waitingByRound[roundNo] = Array.isArray(row.waiting_json) ? row.waiting_json : [];
  });
  const matches = result.rows.map((row) => ({
    id: Number(row.id),
    matchDate: row.match_date,
    sessionId: row.session_id,
    round: Number(row.round || 1),
    matchNo: Number(row.match_no || 1),
    courtNo: Number(row.court_no || 1),
    matchTime: row.match_time || "",
    teamA: Array.isArray(row.team_a_json) ? row.team_a_json : [],
    teamB: Array.isArray(row.team_b_json) ? row.team_b_json : [],
    levelDiff: Number(row.level_diff || 0),
    status: row.status || "scheduled",
    winner: row.winner,
    scoreA: row.score_a,
    scoreB: row.score_b,
    points: matchPoints(row),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
  }));
  return { matches, waitingByRound };
}

async function getMonthlyReport(month) {
  const safeMonth = parseCsvMonth(month);
  const [
    members,
    sessionsResult,
    participantsResult,
    paymentsResult,
    debts,
    expensesResult,
  ] = await Promise.all([
    getActiveFixedMembers(),
    query(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE date LIKE $1`, [`${safeMonth}%`]),
    query(`SELECT * FROM participants WHERE date LIKE $1`, [`${safeMonth}%`]),
    query(`SELECT * FROM payments WHERE date LIKE $1`, [`${safeMonth}%`]),
    getDebts(),
    query(`SELECT * FROM expenses WHERE date LIKE $1`, [`${safeMonth}%`]),
  ]);

  const settledSessionSet = new Set(
    participantsResult.rows.map((row) => row.session_id),
  );
  const monthlySessions = sessionsResult.rows.filter((session) =>
    settledSessionSet.has(session.session_id),
  );
  const monthlySessionIds = new Set(
    monthlySessions.map((session) => session.session_id),
  );
  const totalSessions = monthlySessions.length;
  const totalCourtCost = monthlySessions.reduce(
    (sum, session) => sum + Math.round(toNumber(session.total_cost)),
    0,
  );
  const totalExpensesCost = expensesResult.rows.reduce(
    (sum, exp) => sum + Math.round(toNumber(exp.total_amount)),
    0,
  );
  const totalMonthlyCost = totalCourtCost + totalExpensesCost;

  const attendanceYesByMember = {};
  participantsResult.rows.forEach((item) => {
    if (!monthlySessionIds.has(item.session_id)) return;
    if (!item.present) return;
    if (String(item.type || "").trim() !== "Cố định") return;
    const memberName = String(item.name || "").trim();
    if (!memberName) return;
    attendanceYesByMember[memberName] =
      (attendanceYesByMember[memberName] || 0) + 1;
  });

  const memberStats = members.map((member) => {
    const attended = attendanceYesByMember[member.name] || 0;
    return {
      memberId: member.memberId,
      memberName: member.name,
      attendedSessions: attended,
      totalSessions,
      attendanceRate:
        totalSessions > 0 ? Number((attended / totalSessions).toFixed(2)) : 0,
    };
  });

  const paidByMember = {};
  paymentsResult.rows.forEach((payment) => {
    const key = String(payment.member_name || "").trim();
    if (!key) return;
    paidByMember[key] =
      (paidByMember[key] || 0) + Math.round(toNumber(payment.amount));
  });

  const topPayers = Object.entries(paidByMember)
    .map(([memberName, amount]) => ({ memberName, amount }))
    .sort((a, b) => b.amount - a.amount);
  // .slice(0, 5);

  const topDebtors = debts
    .filter((item) => item.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    // .slice(0, 5)
    .map((item) => ({
      memberName: item.memberName,
      balance: item.balance,
    }));

  return {
    month: safeMonth,
    totalMonthlyCost,
    totalSessions,
    attendanceByMember: memberStats,
    topDebtors,
    topPayers,
  };
}

async function getSnapshotForSheetSync() {
  const [
    settings,
    members,
    sessions,
    participants,
    sessionParticipants,
    polls,
    pollAnswers,
    payments,
    expenses,
    expenseParticipants,
    debts,
    pairHistory,
    generatedMatches,
    birthdayEvents,
    birthdayEventBrands,
    birthdayEventDrinks,
    birthdayDrinkOrders,
  ] = await Promise.all([
    getSettings(),
    query(`SELECT * FROM members ORDER BY name ASC`),
    query(`SELECT * FROM sessions ORDER BY created_at ASC`),
    query(`SELECT * FROM participants ORDER BY id ASC`),
    query(`SELECT * FROM session_participants ORDER BY id ASC`),
    query(`SELECT * FROM polls ORDER BY created_at ASC`),
    query(`SELECT * FROM poll_answers ORDER BY id ASC`),
    query(`SELECT * FROM payments ORDER BY created_at ASC`),
    query(`SELECT * FROM expenses ORDER BY created_at ASC`),
    query(`SELECT * FROM expense_participants ORDER BY id ASC`),
    query(`SELECT * FROM debts ORDER BY member_name ASC`),
    query(`SELECT * FROM match_pair_history ORDER BY id ASC`),
    query(
      `SELECT * FROM generated_matches ORDER BY match_date ASC, round ASC, match_no ASC`,
    ),
    query(
      `SELECT * FROM birthday_events ORDER BY event_date DESC, created_at DESC`,
    ),
    query(
      `SELECT * FROM birthday_event_brands ORDER BY event_id ASC, sort_order ASC, id ASC`,
    ),
    query(
      `SELECT * FROM birthday_event_drinks ORDER BY event_id ASC, brand_name ASC, sort_order ASC, drink_name ASC`,
    ),
    query(
      `SELECT * FROM birthday_drink_orders ORDER BY event_id ASC, member_name ASC`,
    ),
  ]);

  return {
    config: Object.entries(settings).map(([key, value]) => ({ key, value })),
    members: members.rows.map((row) => ({
      memberId: row.member_id,
      name: row.name,
      type: row.type,
      gender: row.gender || "",
      birthday: row.birthday || "",
      level: normalizeLevel(row.level),
      active: row.active ? "TRUE" : "FALSE",
      phoneNumber: row.phone_number || "",
      zaloId: row.zalo_id || "",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    })),
    sessions: sessions.rows.map((row) => ({
      sessionId: row.session_id,
      date: row.date,
      time: row.time || "",
      location: row.location || "",
      note: row.note || "",
      fixedCourtCost: toNumber(row.fixed_court_cost),
      extraCourts: toNumber(row.extra_courts),
      shuttlecockCost: toNumber(row.shuttlecock_cost),
      totalCost: toNumber(row.total_cost),
      createdBy: row.created_by || "admin",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
      voteStatus: normalizeVoteStatus(row.vote_status),
      bookingImageUrl: row.booking_image_url || "",
      voteLocked: Boolean(row.vote_locked),
      voteDeadline: row.vote_deadline ? new Date(row.vote_deadline).toISOString() : "",
      maxPlayers: row.max_players || "",
    })),
    participants: participants.rows.map((row) => ({
      sessionId: row.session_id,
      date: row.date,
      name: row.name,
      type: row.type,
      gender: row.gender || "",
      present: row.present ? "TRUE" : "FALSE",
      amount: toNumber(row.amount),
      note: row.note || "",
    })),
    sessionParticipants: sessionParticipants.rows.map((row) => ({
      sessionId: row.session_id,
      memberId: row.member_id,
      memberName: row.member_name,
      status: row.status,
      respondedAt: row.responded_at
        ? new Date(row.responded_at).toISOString()
        : "",
      participantType: row.participant_type,
      participantLevel: row.participant_level ?? "",
      invitedBy: row.invited_by,
    })),
    polls: polls.rows.map((row) => ({
      pollId: row.poll_id,
      sessionId: row.session_id,
      question: row.question,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
    pollAnswers: pollAnswers.rows.map((row) => ({
      pollId: row.poll_id,
      sessionId: row.session_id,
      memberId: row.member_id,
      memberName: row.member_name,
      answer: row.answer,
      answeredAt: row.answered_at
        ? new Date(row.answered_at).toISOString()
        : "",
    })),
    payments: payments.rows.map((row) => ({
      paymentId: row.payment_id,
      date: row.date,
      memberId: row.member_id,
      memberName: row.member_name,
      amount: toNumber(row.amount),
      note: row.note || "",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
    expenses: expenses.rows.map((row) => ({
      expenseId: row.expense_id,
      sessionId: row.session_id,
      date: row.date,
      name: row.name || "",
      totalAmount: toNumber(row.total_amount),
      splitMethod: row.split_method || "equal",
      note: row.note || "",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
    expenseParticipants: expenseParticipants.rows.map((row) => ({
      expenseId: row.expense_id,
      memberId: row.member_id || "",
      memberName: row.member_name || "",
      memberNameCi: row.member_name_ci || "",
      shareAmount: toNumber(row.share_amount),
      splitMethod: row.split_method || "equal",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
    debts: debts.rows.map((row) => ({
      memberId: row.member_id || "",
      memberName: row.member_name,
      totalDue: toNumber(row.total_due),
      totalPaid: toNumber(row.total_paid),
      balance: toNumber(row.balance),
      lastUpdated: row.last_updated
        ? new Date(row.last_updated).toISOString()
        : "",
    })),
    matchPairHistory: pairHistory.rows.map((row) => ({
      sessionId: row.session_id,
      round: toNumber(row.round),
      pairKey: row.pair_key,
      memberA: row.member_a,
      memberB: row.member_b,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
    generatedMatches: generatedMatches.rows.map((row) => ({
      matchDate: row.match_date,
      sessionId: row.session_id,
      round: toNumber(row.round),
      matchNo: toNumber(row.match_no),
      courtNo: toNumber(row.court_no),
      matchTime: row.match_time || "",
      teamA: row.team_a_json || [],
      teamB: row.team_b_json || [],
      levelDiff: toNumber(row.level_diff),
      status: row.status || "scheduled",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    })),
    birthdayEvents: birthdayEvents.rows.map((row) => ({
      eventId: row.event_id,
      eventName: row.event_name,
      date: row.event_date,
      description: row.description || "",
      createdBy: row.created_by || "admin",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    })),
    birthdayEventBrands: birthdayEventBrands.rows.map((row) => ({
      id: toNumber(row.id),
      eventId: row.event_id,
      brandName: row.brand_name,
      sortOrder: toNumber(row.sort_order),
    })),
    birthdayEventDrinks: birthdayEventDrinks.rows.map((row) => ({
      drinkId: row.drink_id,
      eventId: row.event_id,
      brandName: row.brand_name,
      drinkName: row.drink_name,
      price:
        row.price === null || row.price === undefined
          ? null
          : toNumber(row.price),
      imageUrl: row.image_url || "",
      isActive: row.is_active ? "TRUE" : "FALSE",
      sortOrder: toNumber(row.sort_order),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    })),
    birthdayDrinkOrders: birthdayDrinkOrders.rows.map((row) => ({
      id: toNumber(row.id),
      eventId: row.event_id,
      memberId: row.member_id,
      memberName: row.member_name,
      drinkId: row.drink_id,
      quantity: toNumber(row.quantity, 1),
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
    })),
  };
}

async function replaceAllDataFromSnapshot(snapshot) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Kết quả trận không có trong Sheets nên giữ lại cho bảng xếp hạng.
    await client.query("DELETE FROM generated_matches WHERE winner = ''");
    await client.query("DELETE FROM generated_match_round_waiting");
    await client.query("DELETE FROM birthday_drink_orders");
    await client.query("DELETE FROM birthday_event_drinks");
    await client.query("DELETE FROM birthday_event_brands");
    await client.query("DELETE FROM birthday_events");
    await client.query("DELETE FROM match_pair_history");
    await client.query("DELETE FROM debts");
    await client.query("DELETE FROM payments");
    await client.query("DELETE FROM participants");
    await client.query("DELETE FROM expense_participants");
    await client.query("DELETE FROM expenses");
    await client.query("DELETE FROM poll_answers");
    await client.query("DELETE FROM polls");
    await client.query("DELETE FROM session_participants");
    await client.query("DELETE FROM sessions");
    await client.query("DELETE FROM members");
    await client.query("DELETE FROM settings");

    for (const row of snapshot.config || []) {
      await client.query(`INSERT INTO settings(key, value) VALUES ($1,$2)`, [
        String(row.key || "").trim(),
        String(row.value ?? ""),
      ]);
    }

    for (const row of snapshot.members || []) {
      await client.query(
        `
        INSERT INTO members(member_id, name, type, gender, birthday, level, active, phone_number, zalo_id, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        `,
        [
          String(row.memberId || "").trim() || buildMemberId(row.name || "", 0),
          String(row.name || "").trim(),
          String(row.type || "Cố định").trim() || "Cố định",
          String(row.gender || "").trim(),
          normalizeBirthday(row.birthday || row.birthDay),
          normalizeLevel(row.level),
          String(row.active || "TRUE").toUpperCase() !== "FALSE",
          normalizePhone(row.phoneNumber || row.phone_number),
          String(row.zaloId || row.zalo_id || "").trim(),
          String(row.createdAt || nowIso()),
          String(row.updatedAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.sessions || []) {
      await client.query(
        `
        INSERT INTO sessions(session_id, date, time, location, note, fixed_court_cost, extra_courts, shuttlecock_cost, total_cost, created_by, created_at, vote_status, booking_image_url, vote_locked, vote_deadline, max_players)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        `,
        [
          String(row.sessionId || "").trim(),
          String(row.date || "").trim(),
          String(row.time || "").trim(),
          String(row.location || "").trim(),
          String(row.note || "").trim(),
          Math.round(toNumber(row.fixedCourtCost)),
          Math.round(toNumber(row.extraCourts)),
          Math.round(toNumber(row.shuttlecockCost)),
          Math.round(toNumber(row.totalCost)),
          String(row.createdBy || "admin"),
          String(row.createdAt || nowIso()),
          normalizeVoteStatus(row.voteStatus || row.vote_status),
          String(row.bookingImageUrl || row.booking_image_url || "").trim(),
          Boolean(row.voteLocked ?? row.vote_locked),
          row.voteDeadline || null,
          Number(row.maxPlayers) || null,
        ],
      );
    }

    for (const row of snapshot.sessionParticipants || []) {
      const memberName = String(row.memberName || "").trim();
      await client.query(
        `
        INSERT INTO session_participants(session_id, member_id, member_name, member_name_ci, status, responded_at, participant_type, participant_level, invited_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `,
        [
          String(row.sessionId || "").trim(),
          String(row.memberId || "").trim(),
          memberName,
          safeLower(memberName),
          String(row.status || "pending")
            .trim()
            .toLowerCase(),
          row.respondedAt ? String(row.respondedAt) : null,
          row.participantType || (String(row.memberId || "").startsWith("g_") ? "GL" : "Cố định"),
          Number(row.participantLevel) || null,
          String(row.invitedBy || ""),
        ],
      );
    }

    for (const row of snapshot.polls || []) {
      await client.query(
        `INSERT INTO polls(poll_id, session_id, question, created_at) VALUES ($1,$2,$3,$4)`,
        [
          String(row.pollId || "").trim(),
          String(row.sessionId || "").trim(),
          String(row.question || "").trim(),
          String(row.createdAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.pollAnswers || []) {
      const memberName = String(row.memberName || "").trim();
      await client.query(
        `
        INSERT INTO poll_answers(poll_id, session_id, member_id, member_name, member_name_ci, answer, answered_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        `,
        [
          String(row.pollId || "").trim(),
          String(row.sessionId || "").trim(),
          String(row.memberId || "").trim(),
          memberName,
          safeLower(memberName),
          String(row.answer || "").trim(),
          String(row.answeredAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.participants || []) {
      await client.query(
        `
        INSERT INTO participants(session_id, date, name, type, gender, present, amount, note)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `,
        [
          String(row.sessionId || "").trim(),
          String(row.date || "").trim(),
          String(row.name || "").trim(),
          String(row.type || "").trim(),
          String(row.gender || "").trim(),
          String(row.present || "TRUE").toUpperCase() !== "FALSE",
          Math.round(toNumber(row.amount)),
          String(row.note || "").trim(),
        ],
      );
    }

    for (const row of snapshot.payments || []) {
      await client.query(
        `
        INSERT INTO payments(payment_id, date, member_id, member_name, amount, note, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        `,
        [
          String(row.paymentId || "").trim() || crypto.randomUUID(),
          String(row.date || "").trim(),
          String(row.memberId || "").trim(),
          String(row.memberName || "").trim(),
          Math.round(toNumber(row.amount)),
          String(row.note || "").trim(),
          String(row.createdAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.expenses || []) {
      await client.query(
        `
        INSERT INTO expenses(expense_id, session_id, date, name, total_amount, split_method, note, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `,
        [
          String(row.expenseId || "").trim() || crypto.randomUUID(),
          String(row.sessionId || "").trim(),
          String(row.date || "").trim(),
          String(row.name || "").trim(),
          Math.round(toNumber(row.totalAmount)),
          String(row.splitMethod || "equal")
            .trim()
            .toLowerCase() === "equal"
            ? "equal"
            : "equal",
          String(row.note || "").trim(),
          String(row.createdAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.expenseParticipants || []) {
      await client.query(
        `
        INSERT INTO expense_participants(expense_id, member_id, member_name, member_name_ci, share_amount, split_method, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        `,
        [
          String(row.expenseId || "").trim(),
          String(row.memberId || "").trim(),
          String(row.memberName || "").trim(),
          String(row.memberNameCi || row.memberName || "")
            .trim()
            .toLowerCase(),
          Math.round(toNumber(row.shareAmount)),
          String(row.splitMethod || "equal")
            .trim()
            .toLowerCase() === "equal"
            ? "equal"
            : "equal",
          String(row.createdAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.debts || []) {
      await client.query(
        `
        INSERT INTO debts(member_id, member_name, total_due, total_paid, balance, last_updated)
        VALUES ($1,$2,$3,$4,$5,$6)
        `,
        [
          String(row.memberId || "").trim(),
          String(row.memberName || "").trim(),
          Math.round(toNumber(row.totalDue)),
          Math.round(toNumber(row.totalPaid)),
          Math.round(toNumber(row.balance)),
          String(row.lastUpdated || nowIso()),
        ],
      );
    }

    for (const row of snapshot.matchPairHistory || []) {
      await client.query(
        `
        INSERT INTO match_pair_history(session_id, round, pair_key, member_a, member_b, created_at)
        VALUES ($1,$2,$3,$4,$5,$6)
        `,
        [
          String(row.sessionId || "").trim(),
          Math.round(toNumber(row.round)),
          String(row.pairKey || "").trim(),
          String(row.memberA || "").trim(),
          String(row.memberB || "").trim(),
          String(row.createdAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.generatedMatches || []) {
      await client.query(
        `
        INSERT INTO generated_matches(
          match_date, session_id, round, match_no, court_no, match_time, team_a_json, team_b_json, level_diff, status, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12)
        `,
        [
          String(row.matchDate || "").trim(),
          String(row.sessionId || "").trim(),
          Math.round(toNumber(row.round)),
          Math.round(toNumber(row.matchNo)),
          Math.round(toNumber(row.courtNo, 1)),
          String(row.matchTime || "").trim(),
          JSON.stringify(row.teamA || []),
          JSON.stringify(row.teamB || []),
          Math.round(toNumber(row.levelDiff)),
          String(row.status || "scheduled"),
          String(row.createdAt || nowIso()),
          String(row.updatedAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.birthdayEvents || []) {
      await client.query(
        `
        INSERT INTO birthday_events(event_id, event_name, event_date, description, created_by, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        `,
        [
          String(row.eventId || "").trim(),
          String(row.eventName || "").trim(),
          String(row.date || "").trim(),
          String(row.description || "").trim(),
          String(row.createdBy || "admin").trim() || "admin",
          String(row.createdAt || nowIso()),
          String(row.updatedAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.birthdayEventBrands || []) {
      await client.query(
        `
        INSERT INTO birthday_event_brands(event_id, brand_name, sort_order)
        VALUES ($1,$2,$3)
        `,
        [
          String(row.eventId || "").trim(),
          String(row.brandName || "").trim(),
          Math.round(toNumber(row.sortOrder)),
        ],
      );
    }

    for (const row of snapshot.birthdayEventDrinks || []) {
      await client.query(
        `
        INSERT INTO birthday_event_drinks(drink_id, event_id, brand_name, drink_name, price, image_url, is_active, sort_order, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        `,
        [
          String(row.drinkId || "").trim(),
          String(row.eventId || "").trim(),
          String(row.brandName || "").trim(),
          String(row.drinkName || "").trim(),
          row.price === null ||
          row.price === undefined ||
          String(row.price).trim() === ""
            ? null
            : Math.round(toNumber(row.price)),
          String(row.imageUrl || row.image_url || "").trim(),
          String(row.isActive || "TRUE").toUpperCase() !== "FALSE",
          Math.round(toNumber(row.sortOrder)),
          String(row.createdAt || nowIso()),
          String(row.updatedAt || nowIso()),
        ],
      );
    }

    for (const row of snapshot.birthdayDrinkOrders || []) {
      await client.query(
        `
        INSERT INTO birthday_drink_orders(event_id, member_id, member_name, drink_id, quantity, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6)
        `,
        [
          String(row.eventId || "").trim(),
          String(row.memberId || "").trim(),
          String(row.memberName || "").trim(),
          String(row.drinkId || "").trim(),
          Math.max(1, Math.round(toNumber(row.quantity, 1))),
          String(row.updatedAt || nowIso()),
        ],
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function mapBasicSession(row) {
  return {
    id: row.basic_session_id,
    date: row.play_date || "",
    court: row.court || "",
    courtFee: Math.round(toNumber(row.court_fee)),
    shuttleFee: Math.round(toNumber(row.shuttle_fee)),
    extraFee: Math.round(toNumber(row.extra_fee)),
    extraNote: row.extra_note || "",
    voteSessionId: row.vote_session_id || "",
    totalFee: Math.round(toNumber(row.total_fee)),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
  };
}

function mapBasicShare(row) {
  return {
    id: String(row.id),
    memberId: row.member_id || "",
    memberName: row.member_name || "",
    guest: row.guest || !row.member_id,
    shareAmount: Math.round(toNumber(row.share_amount)),
    paid: Boolean(row.paid),
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : "",
  };
}

async function getBasicLedger() {
  const sessionsResult = await query(
    `
    SELECT * FROM basic_sessions
    ORDER BY play_date DESC, created_at DESC
    `,
  );
  const sessions = sessionsResult.rows.map(mapBasicSession);
  if (!sessions.length) return [];

  const sharesResult = await query(
    `
    SELECT * FROM basic_shares
    WHERE basic_session_id = ANY($1::text[])
    ORDER BY member_name ASC
    `,
    [sessions.map((session) => session.id)],
  );

  const sharesBySession = {};
  sharesResult.rows.forEach((row) => {
    const sessionId = row.basic_session_id;
    if (!sharesBySession[sessionId]) sharesBySession[sessionId] = [];
    sharesBySession[sessionId].push(mapBasicShare(row));
  });

  return sessions.map((session) => ({
    ...session,
    shares: sharesBySession[session.id] || [],
  }));
}

// Mỗi khách là tên, hoặc { name, invitedBy } nếu tính tiền cho thành viên dẫn họ.
function normalizeGuests(guests) {
  const byName = new Map();
  (Array.isArray(guests) ? guests : []).forEach((item) => {
    const name = String(item?.name ?? item ?? "").trim().replace(/\s+/g, " ");
    if (!name) return;
    if (name.length > 60) throw new Error("Tên người giao lưu quá dài.");
    if (!byName.has(safeLower(name)))
      byName.set(safeLower(name), { name, invitedBy: String(item?.invitedBy || "") });
  });
  return [...byName.values()];
}

async function createBasicSession({
  date,
  court,
  courtFee,
  shuttleFee,
  extraFee,
  extraNote,
  voteSessionId,
  memberIds,
  guestNames,
}) {
  const playDate = String(date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(playDate)) {
    throw new Error("Ngày đánh phải có định dạng YYYY-MM-DD.");
  }

  const safeCourt = String(court || "").trim();
  if (!safeCourt) throw new Error("Thiếu tên sân.");

  const safeCourtFee = Math.round(toNumber(courtFee));
  const safeShuttleFee = Math.round(toNumber(shuttleFee));
  const safeExtraFee = Math.round(toNumber(extraFee));
  if (safeCourtFee < 0 || safeShuttleFee < 0 || safeExtraFee < 0) {
    throw new Error("Tiền sân, tiền cầu và phát sinh không được âm.");
  }
  const safeExtraNote = String(extraNote || "").trim().slice(0, 200);
  const safeVoteSessionId = String(voteSessionId || "").trim();
  if (safeVoteSessionId && !(await getSessionById(safeVoteSessionId))) {
    throw new Error("Không tìm thấy buổi vote cần tính tiền.");
  }

  const totalFee = safeCourtFee + safeShuttleFee + safeExtraFee;
  if (totalFee <= 0) throw new Error("Tổng tiền phải lớn hơn 0.");

  const ids = Array.isArray(memberIds)
    ? [
        ...new Set(
          memberIds.map((id) => String(id || "").trim()).filter(Boolean),
        ),
      ]
    : [];
  const guestsInput = normalizeGuests(guestNames);

  let members = [];
  if (ids.length) {
    const membersResult = await query(
      `
      SELECT member_id, name
      FROM members
      WHERE active = TRUE AND member_id = ANY($1::text[])
      `,
      [ids],
    );
    if (membersResult.rows.length !== ids.length) {
      throw new Error("Có thành viên không tồn tại hoặc đã bị khóa.");
    }
    members = membersResult.rows.map((row) => ({
      memberId: row.member_id,
      name: row.name,
    }));
  }

  const activeMembers = await query(
    `SELECT member_id, name FROM members WHERE active = TRUE`,
  );
  const activeNames = new Set(
    activeMembers.rows.map((row) => safeLower(row.name)),
  );
  const activeIds = new Set(activeMembers.rows.map((row) => row.member_id));
  const guests = guestsInput.map(({ name, invitedBy }) => {
    if (activeNames.has(safeLower(name))) {
      throw new Error(
        `"${name}" đã có trong danh sách thành viên. Hãy chọn người đó thay vì thêm giao lưu.`,
      );
    }
    return { memberId: activeIds.has(invitedBy) ? invitedBy : "", name, guest: true };
  });

  const people = [...members, ...guests].sort((a, b) =>
    a.name.localeCompare(b.name, "vi", { sensitivity: "base" }),
  );
  if (!people.length) throw new Error("Chọn ít nhất một người tham gia.");

  const shares = computeEqualShares(totalFee, people.length);
  const sessionId = crypto.randomUUID();
  const ts = nowIso();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      `
      INSERT INTO basic_sessions(
        basic_session_id, play_date, court, court_fee, shuttle_fee,
        extra_fee, extra_note, vote_session_id, total_fee, created_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      `,
      [
        sessionId,
        playDate,
        safeCourt,
        safeCourtFee,
        safeShuttleFee,
        safeExtraFee,
        safeExtraNote,
        safeVoteSessionId,
        totalFee,
        ts,
      ],
    );

    for (let i = 0; i < people.length; i += 1) {
      const member = people[i];
      await client.query(
        `
        INSERT INTO basic_shares(
          basic_session_id, member_id, member_name, member_name_ci, share_amount, paid, guest
        )
        VALUES ($1,$2,$3,$4,$5,FALSE,$6)
        `,
        [
          sessionId,
          member.memberId,
          member.name,
          safeLower(member.name),
          shares[i],
          Boolean(member.guest),
        ],
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const ledger = await getBasicLedger();
  return ledger.find((session) => session.id === sessionId) || null;
}

async function insertCredit(memberId, memberName, amount, note, kind = "") {
  const creditId = crypto.randomUUID();
  await query(
    `INSERT INTO member_credits(credit_id, member_id, member_name, amount, note, created_at, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [creditId, memberId, memberName, amount, note, nowIso(), kind],
  );
  return creditId;
}

// Khóa người liên quan trước rồi mới tới khoản tiền, cùng thứ tự với tất toán để không khóa chéo.
async function lockShares(where, value) {
  await query(
    `SELECT 1 FROM members WHERE member_id IN (SELECT member_id FROM basic_shares WHERE ${where}) ORDER BY member_id FOR UPDATE`,
    [value],
  );
  return (
    await query(
      `SELECT * FROM basic_shares WHERE ${where} ORDER BY id FOR UPDATE`,
      [value],
    )
  ).rows;
}

// Trả lại tiền thừa đã trừ vào các khoản không còn tính là đã trả. Giảm ngay trên dòng đã trừ
// (hết thì xóa dòng) để sau đó không xóa dòng ấy mà được hoàn thêm lần nữa.
async function refundCredit(shares) {
  for (const row of shares.filter((item) => item.credit_used > 0)) {
    await query(`UPDATE member_credits SET amount = amount + $2 WHERE credit_id = $1`, [row.credit_id, row.credit_used]);
    await query(`DELETE FROM member_credits WHERE credit_id = $1 AND amount = 0`, [row.credit_id]);
  }
}

async function setBasicSharePaid(shareId, paid) {
  if (typeof paid !== "boolean")
    throw new Error("Thiếu trạng thái thanh toán.");
  const id = String(shareId || "").trim();
  if (!/^\d+$/.test(id)) throw new Error("Không tìm thấy phần tiền.");

  return withTransaction(async () => {
    const shares = await lockShares("id = $1::bigint", id);
    if (!shares[0]) throw new Error("Không tìm thấy phần tiền.");
    if (!paid) await refundCredit(shares);
    const result = await query(
      `
      UPDATE basic_shares
      SET paid = $2,
          paid_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
          credit_used = CASE WHEN $2 THEN credit_used ELSE 0 END
      WHERE id = $1::bigint
      RETURNING *
      `,
      [id, paid],
    );
    return mapBasicShare(result.rows[0]);
  });
}

async function settleBasicPerson(input) {
  return withTransaction(() => settleBasicPersonTx(input));
}

// Đánh dấu toàn bộ phần chưa trả và nợ ghi thêm của 1 người là đã trả. Nếu người đó có
// tiền nạp trước thì trừ phần đã dùng để không bị tính 2 lần.
// claim = { amount, shareIds }: chỉ tất toán đúng các khoản có lúc người đó báo chuyển khoản.
async function settleBasicPersonTx({ memberId, memberName, claim = null }) {
  const id = String(memberId || "").trim();
  const name = String(memberName || "").trim();
  if (!id && !name) throw new Error("Thiếu người cần cập nhật.");

  if (!id) {
    const updated = await query(
      `UPDATE basic_shares SET paid = TRUE, paid_at = NOW() WHERE member_id = '' AND member_name_ci = $1 AND paid = FALSE`,
      [safeLower(name)],
    );
    if (!updated.rowCount) throw new Error("Người này không còn phần nào chưa trả.");
    return getBasicLedger();
  }

  // Khóa theo thành viên để bấm trùng không trả nợ ghi thêm hai lần.
  const member = await query(`SELECT name FROM members WHERE member_id = $1 FOR UPDATE`, [id]);
  const balance = await getMemberCreditBalanceById(id);
  const { rows: shares } = await query(
    `
    SELECT id, share_amount FROM basic_shares
    WHERE paid = FALSE AND CASE WHEN $2::bigint[] IS NULL THEN member_id = $1 ELSE id = ANY($2::bigint[]) END
    ORDER BY id FOR UPDATE
    `,
    [id, claim ? claim.shareIds : null],
  );
  if (claim && shares.length !== claim.shareIds.length) {
    throw new Error(
      "Có khoản trong yêu cầu này đã được đánh dấu trả hoặc đã xóa. Hãy từ chối yêu cầu và xử lý trong Sổ nợ.",
    );
  }
  if (!claim && !shares.length && balance >= 0) {
    throw new Error("Người này không còn phần nào chưa trả.");
  }

  const unpaid = shares.reduce((sum, row) => sum + row.share_amount, 0);
  // Phần tiền nhận được không dùng cho tiền sân: dương = trả nợ ghi thêm, âm = lấy từ tiền thừa.
  const change = (claim ? claim.amount : Math.max(0, unpaid - balance)) - unpaid;
  let creditId = "";
  if (change) {
    const [note, kind] =
      change < 0
        ? ["Trừ vào tiền sân", ""]
        : balance < 0
          ? ["Trả nợ ghi thêm", "debt_paid"]
          : ["Tiền thừa từ chuyển khoản", ""];
    creditId = await insertCredit(id, member.rows[0]?.name || name, change, note, kind);
  }
  let credit = Math.max(0, -change);
  const used = shares.map((row) => {
    const part = Math.min(credit, row.share_amount);
    credit -= part;
    return part;
  });
  await query(
    `
    UPDATE basic_shares b
    SET paid = TRUE, paid_at = NOW(), credit_used = x.used, credit_id = $3, member_id = $4
    FROM unnest($1::bigint[], $2::int[]) AS x(id, used)
    WHERE b.id = x.id
    `,
    [shares.map((row) => row.id), used, creditId, id],
  );
  // Admin tất toán thẳng trong Sổ nợ thì yêu cầu đang chờ cũng xong, nếu mọi khoản trong đó đã trả.
  if (!claim) {
    await query(
      `
      UPDATE payment_claims c SET status = 'confirmed', resolved_at = NOW()
      WHERE member_id = $1 AND status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM basic_shares b WHERE b.id = ANY(c.share_ids) AND b.paid = FALSE)
      `,
      [id],
    );
  }
  return getBasicLedger();
}

function vietnamToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

async function getPlaysForDate(date) {
  const day = String(date || vietnamToday()).trim();
  const [mainResult, basicResult] = await Promise.all([
    query(
      `SELECT date, time, location FROM sessions WHERE date = $1 AND COALESCE(vote_status, 'open') <> 'cancelled' ORDER BY time ASC, created_at ASC`,
      [day],
    ),
    query(
      `SELECT play_date, court FROM basic_sessions WHERE play_date = $1 ORDER BY created_at ASC`,
      [day],
    ),
  ]);
  return {
    date: day,
    sessions: mainResult.rows.map((row) => ({
      date: row.date || "",
      time: row.time || "",
      location: row.location || "",
    })),
    basicSessions: basicResult.rows.map((row) => ({
      date: row.play_date || "",
      court: row.court || "",
    })),
  };
}

async function upsertPushToken(memberId, token) {
  const id = String(memberId || "").trim();
  const value = String(token || "").trim();
  if (!id) throw new Error("Thiếu thành viên.");
  if (!value || value.length > 4096)
    throw new Error("Token thông báo không hợp lệ.");
  await query(
    `
    INSERT INTO push_tokens(token, member_id, updated_at)
    VALUES ($1, $2, NOW())
    ON CONFLICT (token) DO UPDATE
      SET member_id = EXCLUDED.member_id, updated_at = NOW()
    `,
    [value, id],
  );
}

async function setAdminPushToken(token) {
  const value = String(token || "").trim();
  if (!value || value.length > 4096) throw new Error("Token thông báo không hợp lệ.");
  await query(
    `INSERT INTO push_tokens(token, member_id, admin) VALUES ($1, '', TRUE) ON CONFLICT (token) DO UPDATE SET admin = TRUE, updated_at = NOW()`,
    [value],
  );
}

async function deletePushTokens(tokens) {
  const list = (Array.isArray(tokens) ? tokens : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  if (!list.length) return;
  await query(`DELETE FROM push_tokens WHERE token = ANY($1::text[])`, [list]);
}

async function getPushMutes() {
  const result = await query(`SELECT member_id FROM push_mutes`);
  return new Set(result.rows.map((row) => row.member_id));
}

async function setPushEnabled(enabled) {
  await query(
    enabled
      ? `DELETE FROM push_mutes WHERE member_id = '*'`
      : `INSERT INTO push_mutes(member_id) VALUES ('*') ON CONFLICT DO NOTHING`,
  );
}

async function setPushRecipients({ selected, muted }) {
  await query(
    `DELETE FROM push_mutes WHERE member_id = ANY($1::text[]) AND member_id <> '*'`,
    [selected],
  );
  await query(
    `
    INSERT INTO push_mutes(member_id)
    SELECT member_id FROM members WHERE member_id = ANY($1::text[])
    ON CONFLICT DO NOTHING
    `,
    [muted],
  );
}

async function getPushTokensForMemberKey(memberKey) {
  const key = String(memberKey || "").trim();
  if (!key) return [];
  const result = await query(
    `
    SELECT pt.token
    FROM push_tokens pt
    WHERE pt.member_id = $1 OR (pt.admin AND $1 = '@admin')
    `,
    [key],
  );
  return result.rows.map((row) => row.token);
}

function pickEarlierPlay(mainRow, basicRow) {
  const mainItem = mainRow
    ? {
        date: mainRow.date || "",
        time: mainRow.time || "",
        location: mainRow.location || "",
      }
    : null;
  const basicItem = basicRow
    ? { date: basicRow.date || "", time: "", location: basicRow.location || "" }
    : null;
  if (!mainItem) return basicItem;
  if (!basicItem) return mainItem;
  if (basicItem.date < mainItem.date) return basicItem;
  if (mainItem.date < basicItem.date) return mainItem;
  return {
    date: mainItem.date,
    time: mainItem.time,
    location: mainItem.location || basicItem.location,
  };
}

async function getWeeklyReminderAudience() {
  const today = vietnamToday();
  const [members, debts, tokenResult, mainResult, basicResult, unpaidResult, credits] =
    await Promise.all([
      getActiveFixedMembers(),
      getDebts(),
      query(`SELECT token, member_id FROM push_tokens`),
      query(
        `
      SELECT date, time, location
      FROM sessions
      WHERE date >= $1
        AND COALESCE(vote_status, 'open') <> 'cancelled'
      ORDER BY date ASC, time ASC
      LIMIT 1
      `,
        [today],
      ),
      query(
        `
      SELECT play_date AS date, court AS location
      FROM basic_sessions
      WHERE play_date >= $1
      ORDER BY play_date ASC, created_at ASC
      LIMIT 1
      `,
        [today],
      ),
      query(
        `
      SELECT member_id, SUM(share_amount)::int AS unpaid
      FROM basic_shares
      WHERE paid = FALSE AND member_id <> ''
      GROUP BY member_id
      `,
      ),
      getMemberCreditSummary(),
    ]);

  const debtById = new Map();
  const debtByName = new Map();
  debts.forEach((item) => {
    if (item.memberId) debtById.set(item.memberId, item.balance);
    debtByName.set(String(item.memberName || "").toLowerCase(), item.balance);
  });
  const unpaidById = new Map(
    unpaidResult.rows.map((row) => [
      row.member_id,
      Math.round(toNumber(row.unpaid)),
    ]),
  );
  const creditById = new Map(
    credits.balances.map((item) => [item.memberId, item.balance]),
  );
  const tokensById = new Map();
  tokenResult.rows.forEach((row) => {
    const list = tokensById.get(row.member_id) || [];
    list.push(row.token);
    tokensById.set(row.member_id, list);
  });

  return {
    session: pickEarlierPlay(mainResult.rows[0], basicResult.rows[0]),
    members: members.map((member) => ({
      memberId: member.memberId,
      memberName: member.name,
      tokens: tokensById.get(member.memberId) || [],
      debtBalance: debtById.has(member.memberId)
        ? debtById.get(member.memberId)
        : debtByName.get(String(member.name || "").toLowerCase()) || 0,
      // Cùng cách tính với Sổ nợ: chưa trả − tiền thừa (âm = nợ ghi thêm).
      basicUnpaid: Math.max(
        0,
        (unpaidById.get(member.memberId) || 0) -
          (creditById.get(member.memberId) || 0),
      ),
    })),
  };
}

// kind "debt" = ghi nợ: dòng âm và được phép làm số dư âm.
async function addMemberCredit({ memberId, amount, note, kind = "" }) {
  const delta = Math.round(toNumber(amount));
  if (!delta) throw new Error("Số tiền phải khác 0.");
  const safeMemberId = String(memberId || "").trim();
  const memberResult = await query(
    `SELECT member_id, name FROM members WHERE member_id = $1`,
    [safeMemberId],
  );
  const member = memberResult.rows[0];
  if (!member) throw new Error("Không tìm thấy thành viên.");
  if (delta < 0 && kind !== "debt") {
    const current = await getMemberCreditBalanceById(member.member_id);
    if (current + delta < 0) throw new Error("Không đủ tiền thừa để trừ.");
  }
  await query(
    `
    INSERT INTO member_credits(credit_id, member_id, member_name, amount, note, created_at, kind)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    `,
    [
      crypto.randomUUID(),
      member.member_id,
      member.name,
      delta,
      String(note || "").trim(),
      nowIso(),
      kind,
    ],
  );
  return getMemberCreditSummary();
}

async function getMemberCreditBalanceById(memberId) {
  const result = await query(
    `SELECT COALESCE(SUM(amount), 0)::int AS balance FROM member_credits WHERE member_id = $1`,
    [String(memberId || "").trim()],
  );
  return Math.round(toNumber(result.rows[0]?.balance));
}

async function getMemberCreditBalanceByName(memberName) {
  const result = await query(
    `
    SELECT COALESCE(SUM(c.amount), 0)::int AS balance
    FROM member_credits c
    JOIN members m ON m.member_id = c.member_id
    WHERE LOWER(m.name) = LOWER($1)
    `,
    [String(memberName || "").trim()],
  );
  return Math.round(toNumber(result.rows[0]?.balance));
}

async function deleteMemberCredit(creditId) {
  const id = String(creditId || "").trim();
  if (!id) throw new Error("Không tìm thấy bản ghi, có thể đã được xóa.");
  await withTransaction(async () => {
    // Khóa thành viên trước, cùng thứ tự với bỏ đánh dấu và tất toán.
    await query(
      `SELECT 1 FROM members WHERE member_id = (SELECT member_id FROM member_credits WHERE credit_id = $1) FOR UPDATE`,
      [id],
    );
    const result = await query(
      `DELETE FROM member_credits WHERE credit_id = $1 RETURNING credit_id`,
      [id],
    );
    if (!result.rows[0]) throw new Error("Không tìm thấy bản ghi, có thể đã được xóa.");
    // Xóa dòng trừ tiền là đã trả lại tiền thừa, bỏ đánh dấu sau đó không hoàn thêm lần nữa.
    await query(`UPDATE basic_shares SET credit_used = 0 WHERE credit_id = $1`, [id]);
  });
}

const CREDIT_KIND_SQL = `CASE WHEN c.kind <> '' THEN c.kind WHEN c.amount > 0 THEN 'credit' ELSE 'use' END`;

// Gồm phần tiền sân đã trả và mọi lần ghi/trừ tiền thừa, ghi/trả nợ; mới nhất trước.
// shortcut: trả toàn bộ lịch sử, thêm phân trang khi có vài nghìn dòng.
async function getPaymentHistory(memberId = "") {
  const result = await query(
    `
    SELECT '' AS credit_id, s.member_id, COALESCE(m.name, s.member_name) AS member_name, 'paid' AS kind,
           s.share_amount AS amount,
           'Tiền sân ' || b.court || ' ngày ' || concat_ws('/', substr(b.play_date, 9, 2), substr(b.play_date, 6, 2), substr(b.play_date, 1, 4))
             || CASE WHEN s.guest AND s.member_id <> '' THEN ' (khách ' || s.member_name || ')' ELSE '' END AS content,
           s.paid_at AS at
    FROM basic_shares s
    JOIN basic_sessions b ON b.basic_session_id = s.basic_session_id
    LEFT JOIN members m ON m.member_id = s.member_id
    WHERE s.paid = TRUE AND ($1 = '' OR s.member_id = $1)
    UNION ALL
    SELECT c.credit_id, c.member_id, COALESCE(m.name, c.member_name), ${CREDIT_KIND_SQL},
           ABS(c.amount), c.note, c.created_at
    FROM member_credits c
    LEFT JOIN members m ON m.member_id = c.member_id
    WHERE $1 = '' OR c.member_id = $1
    ORDER BY at DESC NULLS LAST
  `,
    [memberId],
  );
  return result.rows.map((row) => ({
    creditId: row.credit_id,
    memberId: row.member_id || "",
    memberName: row.member_name || "",
    kind: row.kind,
    amount: Math.round(toNumber(row.amount)),
    content: row.content || "",
    at: row.at ? new Date(row.at).toISOString() : "",
  }));
}

async function getMemberCreditSummary() {
  const [balances, entries] = await Promise.all([
    query(`
      SELECT member_id, MAX(member_name) AS member_name, SUM(amount)::int AS balance
      FROM member_credits
      GROUP BY member_id
      HAVING SUM(amount) <> 0
      ORDER BY MAX(member_name) ASC
    `),
    query(
      `SELECT c.*, ${CREDIT_KIND_SQL} AS entry_kind FROM member_credits c ORDER BY created_at DESC LIMIT 40`,
    ),
  ]);
  return {
    balances: balances.rows.map((row) => ({
      memberId: row.member_id,
      memberName: row.member_name,
      balance: Math.round(toNumber(row.balance)),
    })),
    entries: entries.rows.map((row) => ({
      creditId: row.credit_id,
      memberId: row.member_id,
      memberName: row.member_name,
      amount: Math.round(toNumber(row.amount)),
      kind: row.entry_kind,
      note: row.note || "",
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    })),
  };
}

async function listNotices(limit = 40) {
  const safeLimit = Math.min(100, Math.max(1, Math.round(Number(limit) || 40)));
  const result = await query(
    `
    SELECT notice_id, content, created_by, created_at
    FROM notices
    ORDER BY created_at DESC
    LIMIT $1
    `,
    [safeLimit]
  );
  return result.rows.map((row) => ({
    noticeId: row.notice_id,
    content: row.content || "",
    createdBy: row.created_by || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : ""
  }));
}

async function createNotice({ content, createdBy }) {
  const text = String(content || "").trim();
  if (!text) throw new Error("Nội dung thông báo không được để trống.");
  if (text.length > 2000) throw new Error("Nội dung tối đa 2000 ký tự.");
  const noticeId = `n_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const result = await query(
    `
    INSERT INTO notices(notice_id, content, created_by, created_at)
    VALUES ($1,$2,$3,NOW())
    RETURNING notice_id, content, created_by, created_at
    `,
    [noticeId, text, String(createdBy || "admin").trim() || "admin"]
  );
  const row = result.rows[0];
  return {
    noticeId: row.notice_id,
    content: row.content || "",
    createdBy: row.created_by || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : ""
  };
}

async function deleteBasicSession(sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) throw new Error("Thiếu mã buổi.");
  await withTransaction(async () => {
    await refundCredit(await lockShares("basic_session_id = $1", id));
    const result = await query(
      `DELETE FROM basic_sessions WHERE basic_session_id = $1 RETURNING basic_session_id`,
      [id],
    );
    if (!result.rows[0]) throw new Error("Không tìm thấy buổi.");
  });
  return { id };
}

module.exports = {
  pool,
  initializeDatabase,
  getSettings,
  getMembers,
  getActiveFixedMembers,
  getRecentSessions,
  listVoteSessions,
  getSessionById,
  getBookingImage,
  getSessionParticipants,
  getPollBySession,
  getActivePollForMember,
  getPollAnswersBySession,
  getUpcomingSessionForMember,
  createSession,
  cancelVoteSession,
  setVoteLocked,
  bookVoteSession,
  settleSession,
  verifyMemberLogin,
  updateSessionLimits,
  removeGuestFromSession,
  query,
  vietnamToday,
  updateMemberLevel,
  createMember,
  updateMemberProfile,
  deleteMember,
  createBirthdayEvent,
  getBirthdayEvents,
  getBirthdayEventDetail,
  upsertBirthdayDrinkSelection,
  getBirthdayEventAdminView,
  respondToSession,
  answerPoll,
  addGuestToSession,
  addPayment,
  addExpense,
  recomputeDebts,
  withTransaction,
  getDebts,
  getPayments,
  getExpenses,
  getMemberHistory,
  getPairHistoryCount,
  recordMatchPairs,
  replaceGeneratedMatches,
  setMatchResult,
  getGeneratedMatchesByDate,
  getMonthlyReport,
  getSnapshotForSheetSync,
  replaceAllDataFromSnapshot,
  getBasicLedger,
  createBasicSession,
  setBasicSharePaid,
  settleBasicPerson,
  deleteBasicSession,
  upsertPushToken,
  setAdminPushToken,
  deletePushTokens,
  getPushMutes,
  setPushEnabled,
  setPushRecipients,
  getPushTokensForMemberKey,
  getWeeklyReminderAudience,
  getPlaysForDate,
  addMemberCredit,
  deleteMemberCredit,
  getPaymentHistory,
  getMemberCreditSummary,
  getMemberCreditBalanceById,
  getMemberCreditBalanceByName,
  listNotices,
  createNotice,
};
