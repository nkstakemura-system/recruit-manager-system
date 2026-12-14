import test from "node:test";
import assert from "node:assert/strict";
import { pastPlans, legacyPlans } from "../../shared/plannedDates.mjs";

const today = "2027-01-01";
const past = "2026-12-31";
const check = (kind, date, previous) => pastPlans([{ kind, date, previous }], today);
for (const kind of ["interview_scheduled", "join_planned", "work_planned"]) {
  test(kind + " warns only for new or changed past dates", () => {
    assert.equal(check(kind, past).length, 1);
    assert.equal(check(kind, past, "2026-12-30").length, 1);
    for (const value of ["", null, today, "2027-01-02", "2026-02-29", "20260-12-25"]) {
      assert.deepEqual(check(kind, value), []);
    }
    assert.deepEqual(check(kind, past, past), []);
    assert.deepEqual(check(kind, past, past + "T00:00:00.000Z"), []);
  });
}
test("completed events and profile dates are not plans", () => {
  for (const kind of ["interview_completed", "offer", "joined", "declined", "contacting", "document_received", "birth_date", "applied_at"]) {
    assert.deepEqual(check(kind, past), []);
  }
});
test("legacy dates use saved values and separate individual interviews from company activity", () => {
  const draft = { interview_1_date: "2026-12-01", interview_2_date: "2026-12-05", expected_join_date: past };
  const saved = { interview_1_date: "2026-12-01T10:00:00Z" };
  assert.deepEqual(pastPlans(legacyPlans(draft, saved), today), [
    { label: "2次面接予定日", date: "2026-12-05" }, { label: "入社予定日", date: past },
  ]);
  assert.deepEqual(pastPlans(legacyPlans(draft, { is_coop: true }), today), [{ label: "稼働予定日", date: past }]);
});
