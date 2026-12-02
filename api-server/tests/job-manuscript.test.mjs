// 求人URL・求人原稿（全文の貼り付け）の解析と、原稿の詳細項目の保存・版の追加（第6弾・追補）。DBには接続しない。
// 原稿の例（tests/fixtures/manuscripts）は、実際のIndeed求人の構成と数値をもとに作成した貼り付けの再現（実際の全文そのものではない）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import * as ms from "../../shared/jobManuscript.mjs";
import * as jp from "../../shared/jobPostings.mjs";

const require = createRequire(import.meta.url);
const vacancies = require("../jobVacancyService.js");
const postings = require("../jobPostingService.js");
const marketing = require("../jobMarketingService.js");
const { createMemoryMarketingStore } = require("../jobMarketingMemoryStore.js");
const { createMemorySelectionStore } = require("../selectionMemoryStore.js");
const { createMemoryJobPostingStore } = require("../jobPostingMemoryStore.js");
const { createMemoryVacancyStore } = require("../jobVacancyMemoryStore.js");

const fixture = name => fs.readFileSync(new URL(`./fixtures/manuscripts/${name}.txt`, import.meta.url), "utf8");
const REAL_URL = "https://jp.indeed.com/cmp/%E6%97%A5%E6%9C%AC%E7%92%B0%E5%A2%83%E8%A8%AD%E5%82%99%E6%A0%AA%E5%BC%8F%E4%BC%9A%E7%A4%BE-1/jobs?jk=7581be4f9d269a49&start=0&clearPrefilter=1";
const TITLE = "電気工事スタッフ（太陽光・蓄電池・エコキュート）";
const actor = "tester@web";
const rejectsWith = (promise, status, code) => assert.rejects(promise, err => err.status === status && (!code || err.code === code), `${status} ${code || ""}`);

// ---------- 求人URL ----------

test("Indeed URL: media and job ID (jk) are read from the actual URL; the URL is kept as entered; the title is not guessed", () => {
  const r = ms.parseJobUrl(`  ${REAL_URL} `);
  assert.equal(r.ok, true);
  assert.equal(r.media, "Indeed");
  assert.equal(r.media_job_id, "7581be4f9d269a49");
  assert.equal(r.url, REAL_URL);
  assert.deepEqual(r.notes, []);
  assert.equal("title" in r, false, "URLからタイトルは作らない");
});

test("other Indeed URL forms with an identifier are parsed; links without one are reported, not guessed", () => {
  const id = "7581be4f9d269a49";
  for (const url of [
    `https://jp.indeed.com/viewjob?jk=${id}&tk=1abc&from=serp&vjs=3`,
    `https://jp.indeed.com/rc/clk?jk=${id}&bb=xyz&xkcb=SoA`,
    `https://jp.indeed.com/m/viewjob?jk=${id.toUpperCase()}`,
    `https://jp.indeed.com/jobs?q=%E9%9B%BB%E6%B0%97%E5%B7%A5%E4%BA%8B&l=%E7%9B%B8%E6%A8%A1%E5%8E%9F&vjk=${id}`,
    `https://jp.indeed.com/cmp/Example-1/jobs/%E9%9B%BB%E6%B0%97%E5%B7%A5%E4%BA%8B-${id}`,
    `https://www.indeed.com/viewjob?jk=${id}`,
  ]) {
    const r = ms.parseJobUrl(url);
    assert.equal(r.media, "Indeed", url);
    assert.equal(r.media_job_id, id, url);
  }
  const ad = ms.parseJobUrl("https://jp.indeed.com/pagead/clk?mo=r&ad=-6NYlbfkN0abc&p=1");
  assert.equal(ad.media, "Indeed");
  assert.equal(ad.media_job_id, null);
  assert.match(ad.notes.join(), /求人ID（jk）が含まれていません/);
  const two = ms.parseJobUrl(`https://jp.indeed.com/jobs?q=x&jk=${id}&vjk=0123456789abcdef`);
  assert.equal(two.media_job_id, id);
  assert.match(two.notes.join(), /複数の求人ID/);
  assert.match(ms.parseJobUrl("https://jp.indeed.com/viewjob?jk=abc").notes.join(), /形式が想定と違います/);
  assert.equal(ms.parseJobUrl("https://www.hellowork.mhlw.go.jp/kensaku/GECA110010.do?kJNo=1").media, "ハローワーク");
  assert.equal(ms.parseJobUrl("https://example.com/job/1").media, null);
  assert.equal(ms.parseJobUrl("ftp://jp.indeed.com/viewjob?jk=" + id).ok, false);
  assert.equal(ms.parseJobUrl("indeed 7581").ok, false);
});

// ---------- 求人原稿の解析 ----------

test("structured manuscript: every item is split into its own field; salary keeps fixed overtime, hours and excess pay; 担当者 is missing", () => {
  const text = fixture("structured");
  const r = ms.parseManuscript(text);
  const f = r.fields;
  assert.equal(f.title, TITLE);
  assert.equal(f.employment_type, "正社員");
  assert.match(f.job_description, /^未経験から“手に職”をつける施工スタッフ。\n/);
  assert.match(f.job_description, /分電盤の配線、試運転、最終確認、工具・部材管理など。$/);
  for (const part of ["月給260,000円〜500,000円。", "固定残業代30,000〜120,000円（20時間相当分）を含む。", "20時間を超える残業代は別途支給。", "昇給年1回。", "賞与年1回（7月）。",
    "住宅手当：月20,000円。", "通勤手当：月30,000円まで。", "家族手当：配偶者10,000円、子5,000円（規定あり）。"]) assert.ok(f.salary.includes(part), part);
  assert.equal(f.fixed_overtime, "固定残業代30,000〜120,000円（20時間相当分）を含む。\n20時間を超える残業代は別途支給。");
  assert.equal(f.work_hours, "8:00～18:00（休憩120分）。\n現場により前後する場合あり。\n平均所定労働時間：月163時間。");
  assert.equal(f.break_time, "120分");
  assert.equal(f.holidays, "週休2日制（土曜日・日曜日）。\n祝日、GW、夏季休暇、年末年始休暇、有給休暇。");
  assert.equal(f.location, "〒252-0243\n神奈川県相模原市中央区上溝2387-1\nJR相模線「番田駅」から徒歩15分。\n車・バイク通勤可能。転勤なし。");
  assert.equal(f.requirements, "普通自動車運転免許（AT限定可）必須。\n学歴・経験不問。\n電気工事・設備工事・太陽光・蓄電池施工経験者歓迎。");
  assert.match(f.benefits, /^社会保険完備。\n資格取得支援。\n作業着・工具貸与。/);
  assert.match(f.benefits, /原則屋内禁煙。$/);
  assert.equal(f.contact_person, "", "原稿に記載なし → 未取得");
  assert.ok(!r.found.includes("contact_person"));
  assert.deepEqual(r.review, {}, "矛盾のない原稿は要確認なし");
  assert.equal(text, fixture("structured"), "入力の全文は変更しない");
});

test("long Indeed-style paste (page chrome, emoji, repeated blocks, multiple heading styles) is still split correctly", () => {
  const r = ms.parseManuscript(fixture("indeed-long"));
  const f = r.fields;
  assert.equal(f.title, TITLE);
  assert.equal(f.employment_type, "正社員");
  assert.ok(!/応募する|求人を保存|求人を報告|提示されている/.test(Object.values(f).join("\n")), "Indeed の操作ボタン・案内の文言は項目に入れない");
  assert.match(f.salary, /月給260,000円〜500,000円/);
  assert.match(f.salary, /※固定残業代30,000〜120,000円（20時間相当分）を含む/);
  assert.match(f.salary, /家族手当：配偶者10,000円、子5,000円（規定あり）/);
  assert.equal(f.salary.match(/月給260,000円/g).length, 1, "繰り返しの給与ブロックは1回だけ");
  assert.equal(f.fixed_overtime, "※固定残業代30,000〜120,000円（20時間相当分）を含む\n※20時間を超える残業代は別途支給");
  assert.equal(f.break_time, "120分");
  assert.match(f.work_hours, /8:00～18:00（休憩120分）/);
  assert.match(f.location, /〒252-0243\n神奈川県相模原市中央区上溝2387-1\nJR相模線「番田駅」から徒歩15分/);
  assert.match(f.requirements, /普通自動車運転免許（AT限定可）/);
  assert.match(f.requirements, /【歓迎】\n・電気工事・設備工事の経験者/, "「必須」と「歓迎」の区別を残す");
  assert.match(f.benefits, /作業着・工具貸与/);
  assert.equal(f.other_conditions, "【受動喫煙対策】\n原則屋内禁煙");
  assert.match(f.job_description, /・分電盤の配線/);
  assert.equal(f.contact_person, "");
  assert.deepEqual(r.review, {});
});

test("paste without line breaks: bracketed headings are still separated; title is not guessed; a warning asks for a check", () => {
  const text = fixture("indeed-long").replace(/\r?\n/g, "");
  const r = ms.parseManuscript(text);
  assert.equal(r.fields.title, "", "改行の無い原稿からタイトルを推測しない");
  assert.match(r.fields.salary, /^月給260,000円〜500,000円/);
  assert.equal(r.fields.fixed_overtime, "※固定残業代30,000〜120,000円（20時間相当分）を含む\n※20時間を超える残業代は別途支給");
  assert.equal(r.fields.break_time, "120分");
  assert.match(r.fields.location, /^〒252-0243神奈川県相模原市中央区上溝2387-1/);
  assert.match(r.fields.holidays, /^週休2日制（土曜日・日曜日）/);
  assert.match(r.warnings.join(), /改行がほとんどありません/);
});

test("different heading notations (＜＞, ▼, ◎, ■, inline colon) are recognised", () => {
  const f = ms.parseManuscript(fixture("alt-headings")).fields;
  assert.equal(f.title, "", "＜募集職種＞の文章をタイトルにしない");
  assert.match(f.salary, /月給26万円〜50万円/);
  assert.match(f.fixed_overtime, /固定残業代3万円〜12万円／20時間分を含む/);
  assert.match(f.fixed_overtime, /超過分は追加支給/);
  assert.equal(f.work_hours, "8時〜18時（休憩：120分）");
  assert.equal(f.break_time, "120分");
  assert.equal(f.holidays, "週休2日制（土日）、祝日、GW、夏季、年末年始");
  assert.equal(f.location, "神奈川県相模原市中央区上溝2387-1（番田駅 徒歩15分）");
  assert.equal(f.requirements, "普通自動車運転免許（AT限定可）");
  assert.equal(f.employment_type, "正社員");
  assert.equal(f.contact_person, "人事部 採用担当");
});

test("body-only paste: the title stays empty for manual input (no guessing from the first sentence)", () => {
  const r = ms.parseManuscript(fixture("body-only"));
  assert.equal(r.fields.title, "");
  assert.equal(r.fields.salary, "月給260,000円〜500,000円");
  assert.equal(r.fields.work_hours, "8:00～18:00（休憩120分）");
  assert.equal(r.fields.holidays, "週休2日制（土曜日・日曜日）、祝日");
  assert.equal(ms.parseManuscript("営業スタッフ募集\n明るい職場です").fields.title, "営業スタッフ募集");
  assert.match(ms.parseManuscript("営業スタッフ募集\n明るい職場です").warnings.join(), /見出し.*見つかりませんでした/);
});

test("contradictions and ambiguous conditions are flagged 要確認 instead of being resolved by guessing", () => {
  const r = ms.parseManuscript(fixture("conflicts"));
  const has = (k, re) => assert.ok((r.review[k] || []).some(m => re.test(m)), `${k}: ${JSON.stringify(r.review[k])}`);
  has("salary", /月給の下限が複数あります（250,000円、260,000円）/);
  has("fixed_overtime", /時間数の記載が見つかりません/);
  has("fixed_overtime", /超えた分の支給の記載が見つかりません/);
  has("work_hours", /勤務時間の記載が複数あります/);
  has("break_time", /休憩時間の記載が複数あります（120分、60分）/);
  assert.equal(r.fields.break_time, "120分／60分", "どちらかに決めない");
  has("holidays", /年間休日の日数が複数あります（120日、105日）/);
  has("employment_type", /雇用形態の記載が複数あります（正社員、契約社員）/);
  has("location", /郵便番号が複数あります/);
  // 「26万円」と「260,000円」は同じ金額として扱う（矛盾にしない）
  assert.equal(ms.parseManuscript("給与\n月給 26万円 ～ 50万円\n月給260,000円〜500,000円\n未経験から月給26万円スタート").review.salary, undefined);
});

test("fields over the length limit are not cut; they are flagged so nothing is silently lost", () => {
  const long = "仕事内容\n" + "あ".repeat(8100);
  const r = ms.parseManuscript(long);
  assert.equal(r.fields.job_description.length, 8100);
  assert.match(r.review.job_description.join(), /8,000文字を超えています/);
});

test("re-parsing never overwrites values the HR user typed or corrected; untouched auto values follow the new parse", () => {
  const first = ms.parseManuscript(fixture("structured"));
  const start = { title: "", salary: "", contact_person: "人事 山田（架空）", work_hours: "" };
  const a = ms.mergeParsed(start, {}, first, ["title", "salary", "contact_person", "work_hours"]);
  assert.equal(a.form.title, TITLE);
  assert.equal(a.form.contact_person, "人事 山田（架空）", "手入力の値は解析で消さない");
  assert.deepEqual(a.conflicts, {}, "解析結果が空なら差分なし");
  // 人事担当者が給与を修正 → 原稿を変えて再解析
  const edited = { ...a.form, salary: "月給27万円〜（手で修正）" };
  const second = ms.parseManuscript(fixture("structured").replace("8:00～18:00", "9:00～18:00"));
  const b = ms.mergeParsed(edited, a.auto, second, ["title", "salary", "contact_person", "work_hours"]);
  assert.equal(b.form.salary, "月給27万円〜（手で修正）");
  assert.equal(b.conflicts.salary, second.fields.salary, "解析結果は別に示す（画面で選べる）");
  assert.match(b.form.work_hours, /^9:00～18:00/, "手で変えていない項目は新しい解析結果になる");
  assert.equal(ms.fieldStatus("salary", b.form, b.auto, second.review), "edited");
  assert.equal(ms.fieldStatus("work_hours", b.form, b.auto, second.review), "auto");
  assert.equal(ms.fieldStatus("fixed_overtime", { fixed_overtime: "" }, b.auto, {}), "missing");
  assert.equal(ms.fieldStatus("salary", { salary: "x" }, { salary: "x" }, { salary: ["矛盾"] }), "review");
});

test("employment type 正社員 is kept as written and never converted to the vacancy's recruit class", () => {
  assert.equal(ms.parseManuscript(fixture("structured")).fields.employment_type, "正社員");
  assert.equal(Object.values(ms.parseManuscript(fixture("structured")).fields).includes("general"), false);
});

test("location suggestions use the first address line of a multi-line location", () => {
  assert.equal(ms.locationName("〒252-0243\n神奈川県相模原市中央区上溝2387-1\nJR相模線「番田駅」から徒歩15分"), "神奈川県相模原市中央区上溝2387-1");
  assert.equal(ms.locationName("〒252-0243 神奈川県相模原市"), "神奈川県相模原市");
  assert.equal(ms.locationName("ときがわ町"), "ときがわ町");
  assert.equal(ms.locationName(""), "");
});

test("revision validation: detail fields are optional, multi-line location keeps line breaks, limits apply", () => {
  const r = jp.validateRevision({ title: "x", location: "〒252-0243\r\n神奈川県相模原市", media_job_id: " 7581be4f9d269a49 ", break_time: "120分" });
  assert.equal(r.location, "〒252-0243\n神奈川県相模原市");
  assert.equal(r.media_job_id, "7581be4f9d269a49");
  assert.equal(r.job_description, null);
  assert.throws(() => jp.validateRevision({ title: "x", job_description: "あ".repeat(8001) }), /8,000文字以内/);
  assert.deepEqual(jp.revisionDiff({ title: "x" }, { title: "x", fixed_overtime: "20時間" }).map(d => d.key), ["fixed_overtime"]);
  assert.deepEqual(jp.REVISION_EXT_KEYS, ["media_job_id", "job_description", "fixed_overtime", "break_time", "requirements", "benefits"]);
});

// ---------- 保存・版（メモリ保存先） ----------

function setup({ revisionExt = true } = {}) {
  const marketingStore = createMemoryMarketingStore();
  const selectionStore = createMemorySelectionStore([]);
  const postingStore = createMemoryJobPostingStore({ marketingStore, candidates: [], selectionStore, revisionExt });
  const store = createMemoryVacancyStore({ postingStore });
  return { marketingStore, postingStore, store };
}
const catId = async (m, name) => (await marketing.overview(m)).categories.find(c => c.name === name).id;

test("register from URL + full manuscript → read back → edit → new version with field diffs; full text is stored unchanged", async () => {
  const { marketingStore, store } = setup();
  const vac = await vacancies.createVacancy(store, { department: "工事部", job_type: "電気工事スタッフ", recruit_class: "general", location: "相模原", category_id: await catId(marketingStore, "電気工事士") }, actor);
  const body = fixture("indeed-long");
  const url = ms.parseJobUrl(REAL_URL);
  const parsed = ms.parseManuscript(body).fields;
  const res = await vacancies.addPosting(store, vac.id, { media: url.media, url: url.url, media_job_id: url.media_job_id, body, ...parsed, client_key: "abcdefghijklmnop" }, actor);
  const d = await postings.detail(store, res.id);
  assert.equal(d.revision_ext, true);
  assert.equal(d.posting.media, "Indeed");
  assert.equal(d.posting.media_job_id, "7581be4f9d269a49");
  assert.equal(d.posting.job_id, null, "URLの求人IDはCSV照合用の参照番号に入れない");
  assert.equal(d.current.url, REAL_URL);
  assert.equal(d.current.title, TITLE);
  assert.equal(d.current.body, body.replace(/\r\n?/g, "\n").trim(), "原稿全文は省略せず保存");
  assert.equal(d.current.fixed_overtime, parsed.fixed_overtime);
  assert.equal(d.current.break_time, "120分");
  assert.equal(d.current.employment_type, "正社員");
  assert.equal(d.current.contact_person, null, "未取得のまま保存できる");
  assert.equal((await vacancies.detail(store, vac.id)).vacancy.recruit_class, "general", "雇用形態で募集区分を変えない");
  // 編集 → 第2版（前の版は残る）
  await postings.addRevision(store, res.id, { ...d.current, salary: d.current.salary.replace("月給260,000円〜500,000円", "月給270,000円〜500,000円"), break_time: "90分",
    change_summary: "給与と休憩を修正", expected_revision_no: 1 }, actor);
  const d2 = await postings.detail(store, res.id);
  assert.equal(d2.current.revision_no, 2);
  assert.equal(d2.revisions.length, 2);
  assert.deepEqual(d2.revisions[0].changes.map(c => c.key), ["salary", "break_time"]);
  assert.equal(d2.revisions[1].break_time, "120分", "過去の版は上書きしない");
  assert.ok(d2.revisions[0].created_at, "変更日時");
  // 同じ版の二重送信（同じ expected_revision_no）は保存しない
  await rejectsWith(postings.addRevision(store, res.id, { ...d.current, salary: "月給280,000円", change_summary: "二重", expected_revision_no: 1 }, actor), 409, "stale");
  assert.equal((await postings.detail(store, res.id)).revisions.length, 2);
});

test("double submit and duplicates: same client key, same URL job ID, same URL are rejected (nothing created twice)", async () => {
  const { marketingStore, store } = setup();
  const vac = await vacancies.createVacancy(store, { department: "電気工事部", job_type: "電気工事スタッフ", recruit_class: "general", category_id: await catId(marketingStore, "電気工事士") }, actor);
  const base = { media: "Indeed", title: TITLE, body: "原稿", client_key: "k1k1k1k1k1k1k1k1" };
  await vacancies.addPosting(store, vac.id, base, actor);
  await rejectsWith(vacancies.addPosting(store, vac.id, { ...base, relation: { mode: "parallel" } }, actor), 409, "already_saved");
  const p2 = await vacancies.addPosting(store, vac.id, { ...base, client_key: "k2k2k2k2k2k2k2k2", media_job_id: "7581be4f9d269a49", url: REAL_URL, relation: { mode: "parallel" } }, actor);
  await rejectsWith(vacancies.addPosting(store, vac.id, { ...base, client_key: "k3k3k3k3k3k3k3k3", media_job_id: "7581BE4F9D269A49", relation: { mode: "parallel" } }, actor), 409, "duplicate_media_job_id");
  await rejectsWith(vacancies.addPosting(store, vac.id, { ...base, client_key: "k4k4k4k4k4k4k4k4", url: REAL_URL, relation: { mode: "parallel" } }, actor), 409, "duplicate_url");
  assert.equal((await vacancies.detail(store, vac.id)).postings.length, 2);
  // 別の掲載回の版で同じ求人ID（URL）にすることもできない
  const p1 = (await vacancies.detail(store, vac.id)).postings.find(p => p.id !== p2.id);
  await rejectsWith(postings.addRevision(store, p1.id, { title: TITLE, media_job_id: "7581be4f9d269a49", change_summary: "x", expected_revision_no: 1 }, actor), 409, "duplicate_media_job_id");
});

test("before migration 006 (no detail columns): screens hide detail fields; detail values are refused instead of being dropped", async () => {
  const { marketingStore, postingStore } = setup({ revisionExt: false });
  const ov = await postings.overview(postingStore);
  assert.equal(ov.revision_ext, false);
  const category_id = await catId(marketingStore, "電気工事士");
  await rejectsWith(postings.createPosting(postingStore, { category_id, media: "Indeed", title: "x", break_time: "60分" }, actor), 409, "revision_ext_unavailable");
  const ok = await postings.createPosting(postingStore, { category_id, media: "Indeed", title: "x", salary: "月給", break_time: "" }, actor);
  const d = await postings.detail(postingStore, ok.id);
  assert.equal(d.revision_ext, false);
  assert.equal(d.current.salary, "月給");
});

test("excess-overtime sentences keep negation (not cut at 支給) and are flagged 要確認", () => {
  const r = ms.parseManuscript("給与\n月給26万円（固定残業代3万円・20時間分を含む）\n20時間を超える残業代は別途支給しません。\n賞与あり");
  assert.match(r.fields.fixed_overtime, /20時間を超える残業代は別途支給しません。/);
  assert.ok(r.review.fixed_overtime.some(m => /否定・条件付き/.test(m)));
  const collapsed = ms.parseManuscript("【給与】月給26万円※固定残業代3万円（20時間分）を含む※20時間を超える残業代は別途支給いたします昇給年1回");
  assert.match(collapsed.fields.fixed_overtime, /別途支給いたします$/m);
  assert.equal((collapsed.review.fixed_overtime || []).some(m => /否定/.test(m)), false);
});

test("a field the HR user cleared by hand is not refilled by re-parsing (shown as a choice instead)", () => {
  const parsed = ms.parseManuscript(fixture("structured"));
  const a = ms.mergeParsed({ salary: "" }, {}, parsed, ["salary"]);
  const cleared = { ...a.form, salary: "" };
  const b = ms.mergeParsed(cleared, a.auto, parsed, ["salary"], ["salary"]);
  assert.equal(b.form.salary, "");
  assert.equal(b.conflicts.salary, parsed.fields.salary);
});

test("negation/conditions after or before 支給 are kept as a sentence and flagged; みなし残業 is not mistaken for なし", () => {
  for (const [text, want] of [
    ["20時間を超える残業代は支給対象外です。", "20時間を超える残業代は支給対象外です。"],
    ["20時間を超える残業代は管理職の場合のみ別途支給します。", "20時間を超える残業代は管理職の場合のみ別途支給します。"],
  ]) {
    const r = ms.parseManuscript(`給与\n月給26万円（固定残業代3万円・20時間分を含む）\n${text}`);
    assert.ok(r.fields.fixed_overtime.includes(want), r.fields.fixed_overtime);
    assert.ok(r.review.fixed_overtime.some(m => /否定・条件付き/.test(m)), text);
  }
  const ok = ms.parseManuscript("給与\n月給26万円（みなし残業代3万円・20時間分を含む）\nみなし残業時間を超えた分は別途支給します。");
  assert.equal((ok.review.fixed_overtime || []).some(m => /否定/.test(m)), false, JSON.stringify(ok.review));
});

test("an exception after 支給 in the same sentence (…支給しますが、管理職は対象外です。) is kept in full and flagged", () => {
  const r = ms.parseManuscript("給与\n月給26万円（固定残業代3万円・20時間分を含む）\n20時間を超える残業代は支給しますが、管理職は対象外です。");
  assert.ok(r.fields.fixed_overtime.includes("20時間を超える残業代は支給しますが、管理職は対象外です。"), r.fields.fixed_overtime);
  assert.ok(r.review.fixed_overtime.some(m => /否定・条件付き/.test(m)));
  // 改行の無い原稿でも、区切る前の文で判定する
  const c = ms.parseManuscript("【給与】月給26万円※固定残業代3万円（20時間分）を含む※20時間を超える残業代は支給しますが管理職は対象外【休日】土日");
  assert.ok(c.review.fixed_overtime.some(m => /否定・条件付き/.test(m)), JSON.stringify(c.review));
});
