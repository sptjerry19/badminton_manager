// Báo chuyển khoản, lịch cố định, hạn vote, kết quả trận, bảng xếp hạng và trang cá nhân.
// Dùng chung $, api, state, money... với app.js.

// ---------- Báo chuyển khoản ----------

function renderClaims(claims = []) {
  document.querySelectorAll("[data-claim-count]").forEach((badge) => {
    badge.hidden = !claims.length;
    badge.textContent = String(claims.length);
  });
  $("claimCard").hidden = !claims.length;
  $("claimList").innerHTML = claims
    .map((claim) => {
      const id = escapeHtmlText(claim.claimId);
      const name = escapeHtmlText(claim.memberName);
      return `<div>
        <span><b>${name}</b><small>${money(claim.amount)} · ${claim.count} khoản tiền sân · ${escapeHtmlText(relativeTime(claim.createdAt))}</small></span>
        <span class="button-row">
          <button type="button" class="btn btn-ghost btn-sm" data-claim="${id}" data-confirm="" data-name="${name}">Chưa thấy tiền</button>
          <button type="button" class="btn btn-primary btn-sm" data-claim="${id}" data-confirm="1" data-name="${name}" data-amount="${claim.amount}">${icon("check", 16)}<span>Đã nhận</span></button>
        </span>
      </div>`;
    })
    .join("");
}

async function resolveClaim(event) {
  const button = event.target.closest("[data-claim]");
  if (!button) return;
  const confirm = Boolean(button.dataset.confirm);
  let reason = "";
  if (confirm) {
    if (!window.confirm(`Xác nhận đã nhận ${money(button.dataset.amount)} từ ${button.dataset.name}?`)) return;
  } else {
    reason = window.prompt(`Lý do gửi cho ${button.dataset.name} (không bắt buộc):`, "");
    if (reason === null) return;
  }
  button.disabled = true;
  try {
    const data = await api(`/api/payment-claims/${encodeURIComponent(button.dataset.claim)}`, {
      method: "PATCH",
      body: JSON.stringify({ confirm, reason })
    });
    showToast(data.message);
    await window.BasicLedger.load();
  } catch (error) {
    button.disabled = false;
    showToast(error.message, true);
  }
}

async function claimPaid() {
  const button = $("claimPaidBtn");
  button.disabled = true;
  try {
    const data = await api("/api/payment-claims", {
      method: "POST",
      body: JSON.stringify({ amount: state.userBasicBalance })
    });
    toggleModal("qrModal", false);
    showToast(data.message);
    await loadUserBasicLedger();
  } catch (error) {
    setMessage("qrMessage", error.message, true);
  } finally {
    button.disabled = false;
  }
}

// ---------- Hạn vote và số chỗ ----------

function openLimitsModal(session) {
  state.limitsSessionId = session.sessionId;
  const bits = dateBits(session.date);
  $("limitsSession").textContent = `${bits.weekday} ${bits.short} · ${session.time || ""} · ${session.location || ""}`;
  // Ô nhập hiển thị giờ Việt Nam dù máy admin đặt múi giờ nào.
  $("limitsDeadlineInput").value = session.voteDeadline
    ? new Date(new Date(session.voteDeadline).getTime() + 7 * 3600000).toISOString().slice(0, 16)
    : "";
  $("limitsMaxInput").value = session.maxPlayers || "";
  setMessage("limitsMessage", "");
  toggleModal("limitsModal", true);
}

async function submitLimits(event) {
  event.preventDefault();
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.limitsSessionId)}/limits`, {
      method: "PATCH",
      body: JSON.stringify({ voteDeadline: $("limitsDeadlineInput").value, maxPlayers: $("limitsMaxInput").value })
    });
    toggleModal("limitsModal", false);
    showToast(data.message);
    await refreshAdminVotes();
  } catch (error) {
    setMessage("limitsMessage", error.message, true);
  }
}

// ---------- Lịch cố định ----------

function renderSchedules(schedules) {
  $("scheduleList").innerHTML = schedules.length
    ? schedules
        .map((item) => {
          const title = `${WEEKDAYS[item.weekday]} ${item.time}${item.location ? ` · ${item.location}` : ""}`;
          const detail = [
            `Tạo trước ${item.daysBefore} ngày`,
            item.deadlineHours ? `hạn vote trước ${item.deadlineHours} giờ` : "",
            item.maxPlayers ? `tối đa ${item.maxPlayers} người` : ""
          ].filter(Boolean).join(" · ");
          return `<div><span><b>${escapeHtmlText(title)}</b><small>${escapeHtmlText(detail)}</small></span>
            <button type="button" class="icon-btn danger" data-delete-schedule="${escapeHtmlText(item.scheduleId)}" data-title="${escapeHtmlText(title)}" aria-label="Xóa lịch ${escapeHtmlText(title)}">${icon("trash", 15)}</button></div>`;
        })
        .join("")
    : `<div class="empty">Chưa có lịch cố định.</div>`;
}

async function openSchedules() {
  setMessage("scheduleMessage", "");
  toggleModal("scheduleModal", true);
  try {
    renderSchedules((await api("/api/schedules")).schedules);
  } catch (error) {
    setMessage("scheduleMessage", error.message, true);
  }
}

async function submitSchedule(event) {
  event.preventDefault();
  const button = event.target.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const data = await api("/api/schedules", {
      method: "POST",
      body: JSON.stringify({
        weekday: $("scheduleWeekdayInput").value,
        time: $("scheduleTimeInput").value,
        location: $("scheduleLocationInput").value,
        daysBefore: $("scheduleDaysInput").value,
        deadlineHours: $("scheduleDeadlineInput").value,
        maxPlayers: $("scheduleMaxInput").value
      })
    });
    renderSchedules(data.schedules);
    setMessage("scheduleMessage", data.message);
    if (data.created) await loadAdminDashboard();
  } catch (error) {
    setMessage("scheduleMessage", error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function removeSchedule(event) {
  const button = event.target.closest("[data-delete-schedule]");
  if (!button || !window.confirm(`Xóa lịch ${button.dataset.title}? Các buổi đã tạo vẫn giữ nguyên.`)) return;
  try {
    const data = await api(`/api/schedules/${encodeURIComponent(button.dataset.deleteSchedule)}`, { method: "DELETE" });
    renderSchedules(data.schedules);
    setMessage("scheduleMessage", data.message);
  } catch (error) {
    setMessage("scheduleMessage", error.message, true);
  }
}

// ---------- Kết quả trận ----------

function signed(points) {
  return points > 0 ? `+${points}` : `−${Math.abs(points)}`;
}

function matchResultHtml(match) {
  if (!match.id) return "";
  if (match.winner) {
    const score = match.scoreA === null ? "" : ` ${match.scoreA}–${match.scoreB}`;
    return `<div class="match-result" data-match="${match.id}">
      <span class="badge badge-green">Đội ${match.winner === "A" ? 1 : 2} thắng${score}</span>
      <small>Đội 1 ${signed(match.points.a)} · Đội 2 ${signed(match.points.b)}</small>
      <button type="button" class="text-btn" data-winner="">Xóa kết quả</button>
    </div>`;
  }
  const score = (side, label) =>
    `<input type="number" min="0" max="99" inputmode="numeric" data-score="${side}" placeholder="–" aria-label="Điểm ${label}" />`;
  return `<div class="match-result" data-match="${match.id}">
    <button type="button" class="btn btn-ghost btn-sm" data-winner="A">Đội 1 thắng</button>
    <span class="match-score">${score("A", "đội 1")}${score("B", "đội 2")}</span>
    <button type="button" class="btn btn-ghost btn-sm" data-winner="B">Đội 2 thắng</button>
  </div>`;
}

async function saveMatchResult(event) {
  const button = event.target.closest("[data-winner]");
  if (!button) return;
  const box = button.closest("[data-match]");
  const score = (side) => box.querySelector(`[data-score="${side}"]`)?.value ?? "";
  button.disabled = true;
  try {
    const data = await api(`/api/matches/${box.dataset.match}/result`, {
      method: "PATCH",
      body: JSON.stringify({ winner: button.dataset.winner, scoreA: score("A"), scoreB: score("B") })
    });
    showToast(data.message);
    setMessage("matchMessage", "");
    await showSelectedMatches();
  } catch (error) {
    button.disabled = false;
    showToast(error.message, true);
  }
}

// ---------- Bảng xếp hạng ----------

const RANKING_PERIODS = { month: "Tháng này", quarter: "Quý", year: "Năm", all: "Tất cả" };

function isMe(entry) {
  return entry.name.toLowerCase() === String(state.auth?.memberName || "").toLowerCase();
}

async function loadRanking(tab, period = "month") {
  const { rankings } = await api(`/api/rankings?period=${period}`);
  const chips = Object.entries(RANKING_PERIODS)
    .map(([key, label]) => `<button type="button" data-period="${key}" class="${key === period ? "active" : ""}" aria-pressed="${key === period}">${label}</button>`)
    .join("");
  const rows = rankings
    .map(
      (entry) => `<div class="${isMe(entry) ? "is-me" : ""}">
        <span class="rank-person"><b class="rank-place">${entry.rank}</b>${avatar(entry.name)}<span><b>${escapeHtmlText(entry.name)}${isMe(entry) ? " (bạn)" : ""}</b><small>${entry.played} trận · thắng ${entry.wins}</small></span></span>
        <b class="${entry.points < 0 ? "negative" : "positive"}">${entry.points} điểm</b>
      </div>`
    )
    .join("");
  tab.querySelector("[data-ranking]").innerHTML = `<div class="filter-chips">${chips}</div>
    <section class="list-card ranking-card"><div class="simple-rows">${rows || `<div class="empty">Chưa có kết quả trận trong kỳ này.</div>`}</div></section>`;
}

async function loadMyRank() {
  const { rankings } = await api("/api/rankings?period=month", { loading: false });
  const mine = rankings.find(isMe);
  $("myRankNumber").textContent = mine ? `#${mine.rank}` : "#–";
  $("myRankText").textContent = mine ? `${mine.points} điểm · thắng ${mine.wins}/${mine.played} trận` : "Bạn chưa có kết quả trận";
}

// ---------- Trang cá nhân ----------

async function openActivity() {
  toggleModal("accountModal", false);
  $("activityBody").innerHTML = "";
  try {
    const { months, history } = await api("/api/me/activity");
    const sessions = months.reduce((sum, item) => sum + item.sessions, 0);
    const total = months.reduce((sum, item) => sum + item.total, 0);
    $("activityBody").innerHTML = `
      <div class="kpi-grid activity-kpis">
        <div class="kpi"><small>SỐ BUỔI ĐÃ CHƠI</small><strong>${sessions}</strong></div>
        <div class="kpi"><small>TỔNG TIỀN SÂN</small><strong>${money(total)}</strong></div>
      </div>
      <h3 class="sub-title">Theo tháng</h3>
      <div class="simple-rows">${
        months
          .map((item) => `<div><span><b>Tháng ${Number(item.month.slice(5))}/${item.month.slice(0, 4)}</b><small>${item.sessions} buổi</small></span><b>${money(item.total)}</b></div>`)
          .join("") || `<div class="empty">Chưa có buổi nào trong sổ.</div>`
      }</div>
      <h3 class="sub-title">Lịch sử thanh toán</h3>
      <div class="simple-rows activity-history">${history.map((item) => paymentRow(item)).join("") || `<div class="empty">Chưa có khoản nào.</div>`}</div>`;
  } catch (error) {
    $("activityBody").innerHTML = `<p class="form-note is-error">${escapeHtmlText(error.message)}</p>`;
  }
  toggleModal("activityModal", true);
}

function bindClub() {
  $("claimPaidBtn").addEventListener("click", claimPaid);
  $("claimList").addEventListener("click", resolveClaim);
  $("limitsForm").addEventListener("submit", submitLimits);
  $("openScheduleBtn").addEventListener("click", openSchedules);
  $("scheduleForm").addEventListener("submit", submitSchedule);
  $("scheduleList").addEventListener("click", removeSchedule);
  $("matchResultTables").addEventListener("click", saveMatchResult);
  $("openActivityBtn").addEventListener("click", openActivity);
  ["userRankingTabContent", "rankingTabContent"].forEach((id) =>
    $(id).addEventListener("click", (event) => {
      const chip = event.target.closest("[data-period]");
      if (chip) loadRanking($(id), chip.dataset.period).catch((error) => showToast(error.message, true));
    })
  );
}
