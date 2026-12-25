// Điểm theo tổng level hai đội lúc đấu: [thắng, thua].
const POINTS = { stronger: [20, -5], equal: [10, -10], weaker: [5, -20] };

function teamLevel(team) {
  return (team || []).reduce((sum, player) => sum + (Number(player.level) || 0), 0);
}

// Nhận dòng generated_matches, trả điểm mỗi người của từng đội.
function matchPoints({ team_a_json: teamA, team_b_json: teamB, winner }) {
  if (!winner) return null;
  const points = (own, other, won) => {
    const opponent = other > own ? "stronger" : other < own ? "weaker" : "equal";
    return POINTS[opponent][won ? 0 : 1];
  };
  const [a, b] = [teamLevel(teamA), teamLevel(teamB)];
  return { a: points(a, b, winner === "A"), b: points(b, a, winner === "B") };
}

// Ngày đầu kỳ (YYYY-MM-DD) theo ngày hôm nay ở Việt Nam; "" = mọi thời gian.
function periodStart(period, today) {
  const [year, month] = today.split("-");
  if (period === "month") return `${year}-${month}-01`;
  if (period === "quarter") return `${year}-${String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
  if (period === "year") return `${year}-01-01`;
  if (period === "all") return "";
  throw new Error("Kỳ xếp hạng không hợp lệ.");
}

// Khách và thành viên đã xóa không có trong members nên không lên bảng.
function computeRankings(rows, members) {
  const table = new Map(
    members.map((member) => [member.memberId, { memberId: member.memberId, name: member.name, points: 0, played: 0, wins: 0 }]),
  );
  rows.forEach((row) => {
    const points = matchPoints(row);
    if (!points) return;
    [["A", row.team_a_json, points.a], ["B", row.team_b_json, points.b]].forEach(([side, team, delta]) =>
      team.forEach((player) => {
        const entry = table.get(player.memberId);
        if (!entry) return;
        entry.points += delta;
        entry.played += 1;
        if (row.winner === side) entry.wins += 1;
      }),
    );
  });
  const list = [...table.values()]
    .filter((entry) => entry.played)
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.name.localeCompare(b.name, "vi"));
  list.forEach((entry, index) => {
    const above = list[index - 1];
    entry.rank = above && above.points === entry.points && above.wins === entry.wins ? above.rank : index + 1;
  });
  return list;
}

module.exports = { matchPoints, periodStart, computeRankings };
