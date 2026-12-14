export const calendarDate = (now = new Date()) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(now);

const text = value => typeof value === "string" && value.trim() ? value.trim() : null;
const dateOnly = value => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? calendarDate(value) : "";
  if (typeof value !== "string") return "";
  if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? calendarDate(date) : "";
  }
  return value.slice(0, 10);
};
const flagged = value => value === true || value === "true" || value === "t" || value === 1;

export function isActiveApplicant(candidate, asOf) {
  const retiredOn = dateOnly(candidate.retirement_date);
  return !flagged(candidate.is_coop) && !flagged(candidate.is_deleted) &&
    !flagged(candidate.is_retired) && (!retiredOn || retiredOn > asOf);
}

export function getPlannedJoiners(candidates, asOf = calendarDate()) {
  return candidates.filter(candidate => {
    const date = dateOnly(candidate.expected_join_date);
    return isActiveApplicant(candidate, asOf) &&
      ["5", "6"].includes(String(candidate.status)) &&
      /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= asOf;
  }).map(joinerFields).sort((a, b) => a.expected_join_date.localeCompare(b.expected_join_date));
}

function joinerFields(candidate) {
  return {
    id: candidate.id,
    name_kanji: text(candidate.name_kanji),
    expected_join_date: dateOnly(candidate.expected_join_date),
    planned_department: text(candidate.planned_department),
    job_title: text(candidate.job_title),
    employment_type: text(candidate.employment_type),
  };
}

// 月を指定した会議報告のみ。採用管理の「直近の入社予定」は従来の当日基準を使う。
function monthEndJoiners(active, month, asOf) {
  const byMonthEnd = date => Boolean(date) && date.slice(0, 7) <= month;
  const joiners = [];
  for (const candidate of active) {
    const steps = candidate.report_steps;
    const status = String(candidate.status);
    let offered, planned;
    if (steps) {
      const offer = steps.findLast(e => e.kind === "offer");
      if (!offer) continue;
      offered = dateOnly(offer.event_date);
      if (steps.some(e => ["joined", "declined", "rejected", "no_contact"].includes(e.kind)
          && (!e.event_date || byMonthEnd(e.event_date)))) continue;
      // The live candidate column might already contain a later plan or actual start.
      planned = dateOnly(steps.findLast(e => e.kind === "join_planned")?.event_date);
    } else {
      // 履歴のない旧データ。辞退日や内定日を推測して過去の欄を埋めない。
      if (!["5", "6"].includes(status)) continue;
      offered = dateOnly(candidate.offer_date);
      planned = dateOnly(candidate.expected_join_date);
      if (status === "6" && !planned) continue;
    }
    if (offered ? !byMonthEnd(offered) : !(status === "5" && month === asOf.slice(0, 7))) continue;
    if (planned && (!/^\d{4}-\d{2}-\d{2}$/.test(planned) || byMonthEnd(planned))) continue;
    joiners.push(joinerFields({ ...candidate, expected_join_date: planned }));
  }
  return joiners.sort((a, b) => Number(!a.expected_join_date) - Number(!b.expected_join_date)
    || a.expected_join_date.localeCompare(b.expected_join_date));
}

export function reportMonth(value, asOf = calendarDate()) {
  const month = value === undefined ? asOf.slice(0, 7) : value;
  if (typeof month !== "string" || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new RangeError("Invalid report month");
  }
  return month;
}

// Until completion flags exist, interview dates on/before today count as conducted.
export function countCompletedInterviews(candidates, month, asOf) {
  return candidates.reduce((total, candidate) => total +
    [candidate.interview_1_date, candidate.interview_2_date].filter(value => {
      const date = dateOnly(value);
      return /^\d{4}-\d{2}-\d{2}$/.test(date) && date.startsWith(month + "-") && date <= asOf;
    }).length, 0);
}

export function monthlyResults(candidates, month, asOf = calendarDate()) {
  // 受付実績は移行で付け替えない。協力業者としての商談・稼働予定は集計に入れない。
  const active = candidates.filter(c => isActiveApplicant(c, asOf) ||
    (typeof c.origin_coop === "boolean" && isActiveApplicant({ ...c, is_coop: false }, asOf)));
  const inMonth = value => /^\d{4}-\d{2}-\d{2}$/.test(dateOnly(value)) && dateOnly(value).startsWith(month + "-");
  return {
    received: active.filter(c => !c.origin_coop && inMonth(c.applied_at)).length,
    interviews: active.reduce((sum, c) => {
      if (typeof c.origin_coop === "boolean" && c.report_steps)
        return sum + c.report_steps.filter(e => e.kind === "interview_completed" && inMonth(e.event_date) && e.event_date <= asOf).length;
      const employee = c.is_coop ? { interview_1_date: c.prior_interview_1, interview_2_date: c.prior_interview_2 } : c;
      return sum + countCompletedInterviews([employee], month, asOf);
    }, 0),
    offers: active.filter(c => !c.is_coop && inMonth(c.offer_date)).length,
  };
}

export function buildHrSummary(candidates, asOf = calendarDate(), requestedMonth) {
  const report_month = reportMonth(requestedMonth, asOf);
  const active = candidates.filter(candidate => isActiveApplicant(candidate, asOf));
  const statuses = { received: "1", contacting: "2", interview1: "3", interview2: "4", offered: "5" };
  const counts = Object.fromEntries(Object.entries(statuses).map(([name, status]) =>
    [name, active.filter(candidate => String(candidate.status) === status).length]));
  const monthlyReport = requestedMonth !== undefined;
  const planned_joiners = monthlyReport ? monthEndJoiners(active, report_month, asOf) : getPlannedJoiners(active, asOf);
  return { as_of: asOf, report_month, ...(monthlyReport ? { joiners_month: report_month } : {}), counts: { ...counts, planned_join: planned_joiners.length }, monthly: monthlyResults(candidates, report_month, asOf), current: { in_selection: active.filter(candidate => ["1", "2", "3", "4"].includes(String(candidate.status))).length, planned_join: planned_joiners.length }, planned_joiners };
}