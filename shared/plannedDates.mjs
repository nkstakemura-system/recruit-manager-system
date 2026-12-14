import { isFourDigitDate } from "./wareki.mjs";

const labels = {
  interview_scheduled: "面接予定日",
  join_planned: "入社予定日",
  work_planned: "稼働予定日",
};

// 標準カレンダーの値は日付のまま比較。既存値には日時付きの応答もある。
export function pastPlans(plans, today) {
  return plans.filter(({ kind, date, previous }) =>
    Object.hasOwn(labels, kind) && isFourDigitDate(date) &&
    date !== previous?.slice(0, 10) && date < today
  ).map(({ kind, date, stage }) => ({
    label: kind === "interview_scheduled" && stage ? stage + "次面接予定日" : labels[kind],
    date,
  }));
}

export function legacyPlans(draft, saved) {
  const plan = (kind, field, stage) => ({ kind, stage, date: draft[field], previous: saved[field] });
  if (saved.is_coop) return [plan("work_planned", "expected_join_date")];
  return [
    plan("interview_scheduled", "interview_1_date", 1),
    plan("interview_scheduled", "interview_2_date", 2),
    plan("join_planned", "expected_join_date"),
  ];
}
