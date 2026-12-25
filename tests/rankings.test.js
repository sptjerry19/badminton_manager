const test = require("node:test");
const assert = require("node:assert/strict");
const { matchPoints, periodStart, computeRankings } = require("../src/rankings");

const team = (...players) => players.map(([memberId, level]) => ({ memberId, name: memberId, level }));
const row = (a, b, winner) => ({ team_a_json: a, team_b_json: b, winner });

test("điểm theo tổng level hai đội", () => {
  const strong = team(["a", 6], ["b", 6]);
  const weak = team(["c", 5], ["d", 5]);
  assert.deepEqual(matchPoints(row(strong, weak, "A")), { a: 5, b: -5 });
  assert.deepEqual(matchPoints(row(strong, weak, "B")), { a: -20, b: 20 });
  assert.deepEqual(matchPoints(row(weak, weak, "A")), { a: 10, b: -10 });
  assert.equal(matchPoints(row(strong, weak, "")), null);
});

test("khách không lên bảng, bằng điểm và số trận thắng thì đồng hạng", () => {
  const members = ["a", "b", "c", "d"].map((id) => ({ memberId: id, name: id }));
  const ranks = computeRankings([row(team(["a", 5], ["g_1", 5]), team(["b", 5], ["c", 5]), "A")], members);
  assert.deepEqual(
    ranks.map((item) => [item.name, item.rank, item.points, item.wins, item.played]),
    [["a", 1, 10, 1, 1], ["b", 2, -10, 0, 1], ["c", 2, -10, 0, 1]],
  );
});

test("ngày đầu kỳ", () => {
  assert.equal(periodStart("month", "2026-12-25"), "2026-12-01");
  assert.equal(periodStart("quarter", "2026-12-25"), "2026-10-01");
  assert.equal(periodStart("quarter", "2026-03-31"), "2026-01-01");
  assert.equal(periodStart("year", "2026-12-25"), "2026-01-01");
  assert.throws(() => periodStart("tuần", "2026-12-25"));
});
