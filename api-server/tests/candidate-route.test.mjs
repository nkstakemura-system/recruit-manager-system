import test from "node:test";
import assert from "node:assert/strict";
import route from "../candidateRoute.js";
import flow from "../selectionFlow.js";
import selection from "../selectionService.js";
import { createMemorySelectionStore, memoryRouteRow } from "../selectionMemoryStore.js";
import { candidateFacts } from "../dashboardFacts.js";
import { buildPeriodMetrics, periodOf } from "../../shared/recruitMetrics.mjs";
import { buildHrSummary } from "../../shared/hrSummary.mjs";

const actor = "local@web";
const today = "2026-12-14";
const candidate = (overrides = {}) => ({
  id: 1, name_kanji: "架空 一郎", name_kana: "カクウ イチロウ", applied_at: "2026-10-08",
  is_coop: false, status: "1", source_type: "求人", agent_name: "Indeed",
  contact_history: [{ note: "社員応募時" }], qa_1: [{ q: "社員の質問" }], ...overrides,
});
function setup(overrides, options) {
  const c = candidate(overrides);
  const store = createMemorySelectionStore([c], options);
  const get = () => route.display(memoryRouteRow(c), true);
  const request = (fields = {}) => ({ to_coop: !c.is_coop, date: "2026-10-25",
    expected_version: get().route_version, expected_count: get().route_count ?? 0, ...fields });
  const send = body => route.transfer(store, 1, body, actor);
  const move = values => send(request(values));
  const step = async (kind, event_date = "2026-10-20") => selection.addStep(store, 1,
    { kind, event_date, expected_version: (await selection.getTimeline(store, 1)).version }, actor);
  const facts = () => candidateFacts(c, store.log(1));
  const metrics = () => buildPeriodMetrics({ facts: [facts()], asOf: today, period: periodOf(today) }).totals;
  const report = () => buildHrSummary([{ ...get(), report_steps: flow.effectiveSteps(store.log(1)) }], today, "2026-10");
  return { c, store, get, move, request, send, step, facts, metrics, report };
}

test("社員面接後に個人事業主へ。元の求人と実績を保持し商談・稼働は空欄から", async () => {
  const { c, store, step, get, move, metrics, report, facts } = setup();
  await step("interview_scheduled"); await step("interview_completed");
  const before = store.log(1);
  await move({ note: "本人の希望" });
  assert.deepEqual(store.log(1), before);
  assert.deepEqual([c.is_coop, c.status, c.name_kana, c.interview_1_date, c.expected_join_date], [true,"1","個人事業主",null,null]);
  assert.deepEqual([c.source_type, c.agent_name, c.applied_at], ["求人","Indeed","2026-10-08"]);
  assert.deepEqual(c.qa_1, []);
  assert.equal(get().route_moves[0].stage, "1次面接（完了）");
  assert.equal(get().paused.interviews.at(-1).date, "2026-10-20");
  c.interview_1_date = "2026-10-28"; c.expected_join_date = "2027-01-02"; c.status = "9";
  assert.deepEqual(report().monthly, { received: 1, interviews: 1, offers: 0 });
  assert.deepEqual(report().current, { in_selection: 0, planned_join: 0 });
  const m = metrics();
  assert.deepEqual([m.applied,m.coop_applied,m.interviews,m.joins,m.declined,m.rejected],[1,0,1,0,0,0]);
  assert.equal(facts().ended, null);
  assert.doesNotMatch(JSON.stringify(facts()), /架空|本人の希望|Indeed/);
  const list = route.display(c);
  assert.equal(list.route_state, undefined);
  assert.equal(list.route_moves, undefined);
  assert.equal(list.employee_interview_1_date,"2026-10-20");
  await assert.rejects(selection.getTimeline(store, 1), {status:400});
});

test("協力業者から社員へ。新規応募を増やさず、商談を面接、稼働日を入社日と扱わない", async () => {
  const { c, move, step, metrics, report, get } = setup({ is_coop: true, status: 9,
    name_kana:"架空設備", company_name:"架空設備", internal_contact:"担当", interview_1_date:"2026-10-12", expected_join_date:"2027-01-01" });
  await move({date:"2026-10-15",kana:"カクウ"});
  assert.deepEqual([c.status,c.is_coop,c.name_kana,c.company_name,c.interview_1_date,c.expected_join_date],["1",false,"カクウ",null,null,null]);
  assert.equal(get().paused.internal_contact, "担当");
  assert.deepEqual(report().monthly,{ received:0,interviews:0,offers:0 });
  assert.equal(report().current.in_selection,1);
  await step("interview_scheduled"); await step("interview_completed"); await step("offer","2026-10-24");
  await step("join_planned","2026-11-12");
  assert.deepEqual(report().monthly,{received:0,interviews:1,offers:1});
  assert.equal(report().planned_joiners[0].expected_join_date,"2026-11-12");
  await step("joined","2026-11-12");
  const m = metrics();
  assert.deepEqual([m.applied,m.coop_applied,m.interviews,m.joins],[0,1,1,1]);
});

test("往復しても各区分の前回の進捗とメモから再開でき、古い更新は拒否", async () => {
  const { c, store, move, step, get } = setup();
  await step("interview_scheduled"); await step("interview_completed");
  const oldView = await selection.getTimeline(store,1);
  const before = structuredClone(c);
  await move();
  Object.assign(c,{ internal_contact:"架空担当", status:"9", interview_1_date:"2026-10-26",
    expected_join_date:"2027-01-01", qa_1:[{q:"商談"}] });
  const oldCoop = get();
  await move({date:"2026-11-01"});
  for (const key of Object.keys(before)) assert.deepEqual(c[key],before[key],key);
  const view = await selection.getTimeline(store,1);
  assert.deepEqual(view.records,oldView.records);
  assert.equal(view.sync_issues.length,0);
  await assert.rejects(selection.addStep(store,1,{kind:"offer",event_date:"2026-11-01",expected_version:oldView.version},actor), {status:409});
  await step("interview_scheduled","2026-11-07");
  await move({date:"2026-11-04"});
  assert.equal(get().route_count,3);
  assert.deepEqual([c.status,c.internal_contact,c.interview_1_date,c.expected_join_date,c.qa_1],["9","架空担当","2026-10-26","2027-01-01",[{q:"商談"}]]);
  assert.throws(()=>route.guardPut(c,oldCoop,true),{status:409});
  assert.throws(()=>route.guardPut(c,get(),false),{status:409});
  assert.doesNotThrow(()=>route.guardPut(c,get(),true));
});

test("移行の二重送信・別画面からの変更・失敗時のロールバック", async()=>{
  const { c, request, send, step } = setup();
  const old = request();
  await step("interview_scheduled");
  await assert.rejects(send(old),{status:409});
  const now = request();
  const both = await Promise.allSettled([send(now),send(now)]);
  assert.deepEqual(both.map(x=>x.status),["fulfilled","rejected"]);
  assert.equal(c.route_state.moves.length,1);
  const other = setup({}, {failOn:"route"});
  await assert.rejects(other.move(),/rollback/);
  assert.deepEqual(other.c,candidate());
  await assert.rejects(setup({}, {ready:false}).move(),{status:503});
});

test("内定・入社・終了・削除・不整合を保護し、日付と方向を検証する", async()=>{
  for(const fields of [{status:"5"},{status:"6"},{status:"9"},{is_deleted:true},{is_retired:true},
    {retirement_date:"2026-10-01"},{offer_date:"2026-10-01"},{status:1,interview_2_date:"2026-10-21"}]) {
    const t=setup(fields);
    await assert.rejects(t.move(),{status:409});
    assert.deepEqual(t.c,candidate(fields));
  }
  const t=setup();
  for (const date of ["2026-02-30","2026-10-07","02026-10-23","9999-10-23"]) await assert.rejects(t.move({date}),{status:400});
  await assert.rejects(t.move({to_coop:false}),{status:409});
  await t.step("interview_scheduled"); await t.step("interview_completed");
  await assert.rejects(t.move({date:"2026-10-19"}),{status:400});
  await t.move();
  await assert.rejects(t.move({date:"2026-10-24"}),{status:400});
});
