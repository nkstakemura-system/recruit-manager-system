"use strict";
// NKS採用管理：ローカル専用のUIプレビュー（架空データ・メモリ内のみ）。
// PostgreSQL / Supabase / Render / .env / メール送信 / 外部API には一切接続しない。
// 選考履歴の処理は本番APIと同じ selectionService を、メモリ版の保存先で動かす。
//
// 起動: node tools/preview/preview-server.cjs            （選考履歴テーブルありの状態）
//       node tools/preview/preview-server.cjs --no-history-table （DB適用前の状態：従来の進捗更新）
//       node tools/preview/preview-server.cjs --no-marketing-table（求人分析のテーブル未作成の状態）
//       node tools/preview/preview-server.cjs --no-postings-table（求人一覧のテーブル未作成の状態＝migration 005 適用前）
//       node tools/preview/preview-server.cjs --real-csv <フォルダ>（実際のCSVを「確認待ち」として画面に渡す。自動では登録しない）
//       node tools/preview/preview-server.cjs --real-csv <フォルダ> --seed-json <JSON>（既存実績のスナップショットを先に登録して、置き換えの確認をする。JSONはリポジトリに置かない）
//       node tools/preview/preview-server.cjs --indeed-demo（Indeed 求人分析の架空データを追加する）
// 検証の基準日（PREVIEW_NOW=2026-10-29T12:00:00+09:00 など）。指定したときだけ、このプレビューの「現在時刻」を固定する
// （日付に依存する検証を実行日によらず同じ結果にするため。アプリの処理は変更しない。本番では使わない）
const PREVIEW_NOW = process.env.PREVIEW_NOW ? Date.parse(process.env.PREVIEW_NOW) : null;
if (process.env.PREVIEW_NOW && !Number.isFinite(PREVIEW_NOW)) throw new Error("PREVIEW_NOW の日時が正しくありません: " + process.env.PREVIEW_NOW);
if (PREVIEW_NOW != null) {
  const RealDate = Date;
  const started = RealDate.now();
  const now = () => PREVIEW_NOW + (RealDate.now() - started);
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(now()); }
    static now() { return now(); }
  };
}
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..", "..");
const flow = require(path.join(root, "api-server", "selectionFlow.js"));
const selection = require(path.join(root, "api-server", "selectionService.js"));
const candidateRoute = require(path.join(root, "api-server", "candidateRoute.js"));
const { createMemorySelectionStore, memoryRouteRow } = require(path.join(root, "api-server", "selectionMemoryStore.js"));
const { buildFacts } = require(path.join(root, "api-server", "dashboardFacts.js"));
const contacts = require(path.join(root, "api-server", "contactService.js"));
const marketing = require(path.join(root, "api-server", "jobMarketingService.js"));
const { createMemoryMarketingStore } = require(path.join(root, "api-server", "jobMarketingMemoryStore.js"));
const jobPostings = require(path.join(root, "api-server", "jobPostingService.js"));
const postingDeadlines = require(path.join(root, "api-server", "postingDeadlines.js"));
const { createMemoryJobPostingStore } = require(path.join(root, "api-server", "jobPostingMemoryStore.js"));
const vacancies = require(path.join(root, "api-server", "jobVacancyService.js"));
const { createMemoryVacancyStore } = require(path.join(root, "api-server", "jobVacancyMemoryStore.js"));
const jmShared = import(require("node:url").pathToFileURL(path.join(root, "shared", "jobMarketing.mjs")).href);

const dist = path.join(root, "react-app", "dist");
const indexPath = path.join(dist, "index.html");
if (!fs.existsSync(indexPath)) throw new Error("React build がありません。先に react-app で npm run build を実行してください: " + indexPath);

const historyTable = !process.argv.includes("--no-history-table");
const host = "127.0.0.1";
const port = Number(process.env.PREVIEW_PORT) || 5188;
const token = crypto.randomBytes(32).toString("hex");
const cookieName = "nks_recruit_preview";

// 今日（日本時間）から days 日後の YYYY-MM-DD
const shiftDays = days => { const d = new Date(flow.todayTokyo() + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
// 架空データ（実在の人物・応募者ではない）
const blank = { tel: [], email: [], qa_1: [], qa_2: [], work_history: [], licenses: [], family: [], contact_history: [], is_deleted: false, is_retired: false };
const candidates = [
  { ...blank, id: 900001, name_kanji: "表示確認用・山田", name_kana: "ヒョウジカクニンヨウ ヤマダ", status: 1, applied_at: "2026-10-20", experience: "経験者", source_type: "求人", agent_name: "架空求人媒体", job_title: "施工管理", employment_type: "正社員", tel: ["000-0000-0001"], primary_contact: "tel_0", birth_date: "1989-01-07", graduation_year: "2007", work_history: [{ company: "架空建設", start_year: "2007", end_year: "2019", is_same_industry: true, is_same_job: false }], licenses: [{ name: "架空資格", date: "2019" }], created_at: "2026-10-20T01:00:00Z" },
  { ...blank, id: 900002, name_kanji: "表示確認用・佐藤", name_kana: "ヒョウジカクニンヨウ サトウ", status: 2, applied_at: "2026-10-14", experience: "未経験者", source_type: "紹介", agent_name: "架空紹介者", contact_history: [{ date: "2026-10-15", tel: true, email: false }], created_at: "2026-10-14T01:00:00Z" },
  { ...blank, id: 900003, name_kanji: "表示確認用・鈴木", name_kana: "ヒョウジカクニンヨウ スズキ", status: 3, applied_at: "2026-10-01", interview_1_date: "2026-10-27", experience: "経験者", source_type: "求人", created_at: "2026-10-01T01:00:00Z" },
  { ...blank, id: 900004, name_kanji: "表示確認用・高橋", name_kana: "ヒョウジカクニンヨウ タカハシ", status: 4, applied_at: "2026-09-18", interview_1_date: "2026-09-25", interview_2_date: "2026-10-09", interview_2_attendee: "架空部長", experience: "経験者", source_type: "人材紹介", agent_name: "架空エージェント", introducer_fee: 300000, tel: ["000-0000-0004"], email: ["preview4a@example.invalid", "preview4b@example.invalid"], primary_contact: "email_1", created_at: "2026-09-18T01:00:00Z" },
  { ...blank, id: 900005, name_kanji: "表示確認用・田中", name_kana: "ヒョウジカクニンヨウ タナカ", status: 5, applied_at: "2026-08-19", interview_1_date: "2026-09-02", offer_date: "2026-10-01", expected_join_date: "2026-11-01", experience: "経験者", source_type: "人材紹介", agent_name: "架空エージェント", introducer_fee: 250000, job_title: "CADオペレーター", planned_department: "設計部", employment_type: "正社員", created_at: "2026-08-19T01:00:00Z" },
  { ...blank, id: 900006, name_kanji: "表示確認用・伊藤", name_kana: "ヒョウジカクニンヨウ イトウ", status: 9, applied_at: "2026-09-05", interview_1_date: "2026-09-12", decline_reason: "1次面接辞退: 架空の理由（他社決定）", experience: "未経験者", source_type: "求人", created_at: "2026-09-05T01:00:00Z" },
  { ...blank, id: 900007, name_kanji: "表示確認用・渡辺", name_kana: "ヒョウジカクニンヨウ ワタナベ", status: 6, applied_at: "2026-07-01", interview_1_date: "2026-07-08", offer_date: "2026-07-20", expected_join_date: "2026-08-01", experience: "経験者", source_type: "新卒", agent_name: "架空学校", created_at: "2026-07-01T01:00:00Z" },
  // 不整合な既存データの例（status 1 なのに内定日がある）→ 選考の更新は409で停止し、自動補正しない
  { ...blank, id: 900009, name_kanji: "表示確認用・小林", name_kana: "ヒョウジカクニンヨウ コバヤシ", status: 1, applied_at: "2026-09-01", offer_date: "2026-09-20", experience: "不明", source_type: "その他", created_at: "2026-09-01T01:00:00Z" },
  // 従来データの例（受付のまま1次面接日だけが登録されている。未来日・過去日）→ 受付のまま1次面接予定として表示し、実施は推定しない
  { ...blank, id: 900010, name_kanji: "表示確認用・加藤", name_kana: "ヒョウジカクニンヨウ カトウ", status: 1, applied_at: "2026-10-05", interview_1_date: shiftDays(14), experience: "経験者", source_type: "求人", created_at: "2026-10-05T01:00:00Z" },
  { ...blank, id: 900011, name_kanji: "表示確認用・吉田", name_kana: "ヒョウジカクニンヨウ ヨシダ", status: 1, applied_at: "2026-09-20", interview_1_date: shiftDays(-14), experience: "未経験者", source_type: "求人", created_at: "2026-09-20T01:00:00Z" },
  { ...blank, id: 900008, name_kanji: "表示確認用・協力担当", name_kana: "架空工業株式会社", is_coop: true, status: 1, applied_at: "2026-10-10", company_name: "架空工業株式会社", created_at: "2026-10-10T01:00:00Z" },
  // 期別ダッシュボード確認用（第3弾）。選考履歴は起動時に seedHistory で本番と同じ選考APIから登録する
  { ...blank, id: 900012, name_kanji: "表示確認用・中村", name_kana: "ヒョウジカクニンヨウ ナカムラ", status: 1, applied_at: "2026-08-05", tel: ["000-0000-0012"], primary_contact: "tel_0", source_type: "求人", created_at: "2026-08-05T01:00:00Z" },
  { ...blank, id: 900013, name_kanji: "表示確認用・山本", name_kana: "ヒョウジカクニンヨウ ヤマモト", status: 1, applied_at: "2026-09-03", email: ["preview13@example.invalid"], primary_contact: "email_0", source_type: "求人", created_at: "2026-09-03T01:00:00Z" },
  { ...blank, id: 900014, name_kanji: "表示確認用・中島", name_kana: "ヒョウジカクニンヨウ ナカジマ", status: 1, applied_at: "2026-08-28", source_type: "人材紹介", created_at: "2026-08-28T01:00:00Z" },
  { ...blank, id: 900015, name_kanji: "表示確認用・前田", name_kana: "ヒョウジカクニンヨウ マエダ", status: 1, applied_at: "2026-03-02", source_type: "紹介", created_at: "2026-03-02T01:00:00Z" },
  { ...blank, id: 900017, name_kanji: "表示確認用・岡田", name_kana: "ヒョウジカクニンヨウ オカダ", status: 1, applied_at: "2026-09-10", source_type: "求人", created_at: "2026-09-10T01:00:00Z" },
  { ...blank, id: 900018, name_kanji: "表示確認用・後藤", name_kana: "ヒョウジカクニンヨウ ゴトウ", status: 1, applied_at: "2026-09-25", source_type: "求人", created_at: "2026-09-25T01:00:00Z" },
  // 旧データ（選考履歴なし）の終了。終了日は記録が無いため「終了日不明」
  { ...blank, id: 900016, name_kanji: "表示確認用・藤田", name_kana: "ヒョウジカクニンヨウ フジタ", status: 9, applied_at: "2026-01-15", interview_1_date: "2026-01-22", interview_2_date: "2026-02-01", decline_reason: "2次面接辞退: 架空の理由", source_type: "求人", created_at: "2026-01-15T01:00:00Z" },
];
const expenses = [
  { id: 800001, payee: "架空求人媒体", amount: 120000, expense_date: "2026-09-01" },
  { id: 800002, payee: "架空エージェント", amount: 300000, expense_date: "2026-10-01" },
  { id: 800003, payee: "架空求人媒体", amount: 80000, expense_date: "2026-03-01" },
];
const store = createMemorySelectionStore(candidates, { ready: historyTable });
const contactStore = contacts.createMemoryContactStore(candidates);
const marketingTable = !process.argv.includes("--no-marketing-table");
const marketingStore = createMemoryMarketingStore({ ready: marketingTable });
const postingsTable = marketingTable && !process.argv.includes("--no-postings-table");
// 募集案件（第6弾）。--no-vacancies-table で migration 006 適用前（未作成。原稿の詳細項目の列も無い）を再現する。--vacancy-demo で募集案件の架空データを追加する
const vacanciesTable = postingsTable && !process.argv.includes("--no-vacancies-table");
const postingStore = createMemoryJobPostingStore({ marketingStore, candidates, selectionStore: store, ready: postingsTable, revisionExt: vacanciesTable });
const vacancyStore = createMemoryVacancyStore({ postingStore, ready: vacanciesTable });
// 求人一覧・応募者のひも付け・CSV取込は、募集案件のテーブルが有れば募集案件に対応した保存先を使う（本番の server.js と同じ）
const pstore = vacanciesTable ? vacancyStore : postingStore;
const vacancyDemo = process.argv.includes("--vacancy-demo");
// Indeed 求人分析（2026/12 改修）の架空データ（無料→有料→無料、原稿の複数回更新、月合計だけの求人、期間重複、未収集日・未取得）
const indeedDemo = process.argv.includes("--indeed-demo");

// 実CSVの確認（--real-csv <フォルダ>）。Indeedのレポート（EngagementSummary_*.csv・JobsCampaigns_*.csv）と旧管理CSV（求人マーケティング*.csv）だけを読み取り、
// メモリ上に「確認待ち」として保持する。職種・年・「応募」の意味などは画面で利用者が確定し、取込後もメモリ内のみ（DB・Gitには入らない）。
// このモードでは架空の求人分析データは登録しない（実データと混ざらないようにする）。
const realCsvAt = process.argv.indexOf("--real-csv");
const realCsvDir = realCsvAt > 0 && process.argv[realCsvAt + 1] ? path.resolve(process.argv[realCsvAt + 1]) : null;
const pendingFiles = [];
if (realCsvAt > 0 && !realCsvDir) throw new Error("--real-csv にはCSVのフォルダを指定してください");
if (realCsvDir) {
  for (const name of fs.readdirSync(realCsvDir).filter(n => /^(EngagementSummary_[\w-]*|JobsCampaigns_.*|求人マーケティング.*)\.csv$/i.test(n)).sort()) {
    const bytes = fs.readFileSync(path.join(realCsvDir, name));
    if (bytes.length > 2 * 1024 * 1024) continue;
    pendingFiles.push({ name, size: bytes.length, hash: crypto.createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") });
  }
}
// 既存実績のスナップショット（--seed-json <JSON>）。[{ category, period_start, period_end, plan_type, impressions, clicks, apply_starts, applies, cost, source, source_meta }]
// 本番と同じ jobMarketingService で登録する（期間が重なる記録は理由付きで重ねて登録）。メモリ内のみ。
const seedJsonAt = process.argv.indexOf("--seed-json");
const seedJson = seedJsonAt > 0 && process.argv[seedJsonAt + 1] ? path.resolve(process.argv[seedJsonAt + 1]) : null;
if (seedJsonAt > 0 && !seedJson) throw new Error("--seed-json にはJSONファイルを指定してください");
async function seedSnapshot(file) {
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  const { categories } = await marketing.overview(marketingStore);
  for (const row of rows) {
    const category = categories.find(c => c.name === row.category);
    if (!category) throw new Error("スナップショットの職種が見つかりません: " + row.category);
    const { category: _name, ...values } = row;
    const body = { record: { media: "Indeed", ...values, category_id: category.id } };
    const check = await marketing.saveRecord(marketingStore, { ...body, dry_run: true }, "preview-snapshot@web");
    const overlap = check.problems.some(p => p.code === "overlap");
    await marketing.saveRecord(marketingStore, overlap ? { ...body, allow_overlap: true, overlap_reason: "旧管理CSVの集計期間が重なっているため（合算しない）" } : body, "preview-snapshot@web");
  }
}

async function pendingList() {
  const view = await marketing.overview(marketingStore);
  const activeImports = new Set(view.records.filter(r => r.state === "active" && r.import_id).map(r => r.import_id));
  const imported = new Set(view.imports.filter(i => activeImports.has(i.id)).map(i => i.file_hash));
  return { files: pendingFiles.map(p => ({ ...p, imported: imported.has(p.hash) })) };
}

// 求人分析の架空実績（第4弾）。本番と同じ jobMarketingService で登録する。
// * 営業：7・8月は月間合計（無料）、9/1〜10/26は日別（架空のCSV取込）。10/14に無料→有料へ切替（日別のため切替日で正確に分かれる）
// * 電気工事士：8月（無料）・9月（9/15に有料へ切替。月間合計しかないため「内訳不明」）・10月（有料）
// CADオペ（ときがわ）・CADオペ（本社）は、実際のCSVの取込確認用に未登録のまま残す。
async function seedMarketing() {
  const { categories } = await marketing.overview(marketingStore);
  const id = name => categories.find(c => c.name === name).id;
  const by = "preview-seed@web";
  const save = (name, start, end, values, extra = {}) => marketing.saveRecord(marketingStore, {
    record: { category_id: id(name), media: "Indeed", period_start: start, period_end: end, plan_type: "free", ...values }, ...extra,
  }, by);
  const plan = (name, status, effective_date, extra = {}) => marketing.savePlanEvent(marketingStore, { category_id: id(name), status, effective_date, ...extra }, by);

  await plan("営業", "free", "2026-07-01", { note: "架空：初回掲載（無料）" });
  await save("営業", "2026-07-01", "2026-07-31", { impressions: 820, clicks: 41, apply_starts: 3, applies: 2, note: "架空：初回掲載" });
  await save("営業", "2026-08-01", "2026-08-31", { impressions: 760, clicks: 18, apply_starts: 1, applies: 1, note: "架空：タイトルを「法人営業スタッフ」に変更" });
  // 架空の日別データ（決まった計算式で作る。10/14以降は表示・クリックが多く、1日1,000円の費用あり）
  const daily = [];
  for (let t = Date.UTC(2026, 8, 1), i = 0; t <= Date.UTC(2026, 9, 26); t += 86400000, i += 1) {
    const date = new Date(t).toISOString().slice(0, 10);
    const paid = date >= "2026-10-14";
    const wave = (i * 7) % 11;
    daily.push({
      date, impressions: (paid ? 96 : 42) + wave * (paid ? 3 : 1), clicks: (paid ? 5 : 2) + (wave % 3), apply_starts: i % (paid ? 3 : 6) === 0 ? 1 : 0,
      applies: i % (paid ? 6 : 12) === 0 ? 1 : 0, cost: paid ? 1000 : null,
    });
  }
  await marketing.importCsv(marketingStore, {
    file_name: "EngagementSummary_20260901_20261026_架空.csv", file_hash: "f".repeat(63) + "1", format: "indeed",
    entries: [{ record: { category_id: id("営業"), media: "Indeed", period_start: "2026-09-01", period_end: "2026-10-26", plan_type: "unknown", daily, note: "架空：9/10 給与表記を月給に統一、10/14 タイトルに「未経験歓迎」を追加" } }],
  }, by);
  await plan("営業", "paid", "2026-10-14", { budget: "30000", note: "架空：タイトル変更と同時に有料掲載（1日1,000円）" });

  await plan("電気工事士", "free", "2026-08-01");
  await save("電気工事士", "2026-08-01", "2026-08-31", { impressions: 240, clicks: 9, apply_starts: 0, applies: 0, note: "架空：タイトルキャッチコピー変更" });
  await save("電気工事士", "2026-09-01", "2026-09-30", { impressions: 410, clicks: 16, apply_starts: null, applies: 1, plan_type: "unknown", note: "架空：9/15から有料掲載（月間合計のみ）" });
  await plan("電気工事士", "paid", "2026-09-15", { budget: "15000" });
  await save("電気工事士", "2026-10-01", "2026-10-26", { impressions: 620, clicks: 25, apply_starts: 3, applies: 1, plan_type: "paid", cost: 13000 });

  const ref = (name, values) => marketing.createReference(marketingStore, { category_id: id(name), ...values }, by);
  await ref("電気工事士", { company_name: "架空電設株式会社", job_title: "電気工事士（未経験可）", url: "https://example.com/jobs/denki-1", memo: "架空：資格手当の金額を明記", checked_on: "2026-10-20" });
  await ref("電気工事士", { company_name: "架空電工有限会社", memo: "架空：URL未登録の例" });
  await ref("営業", { company_name: "架空商事株式会社", job_title: "ルート営業", url: "https://example.org/sales?id=1", checked_on: "2026-10-15" });
}

// 求人一覧の架空データ（第5弾）。本番と同じ jobPostingService で登録する（求人分析の実績は追加しない）。
// * CSV由来を想定した求人2件（求人原稿のみ・初版未登録・公開状態は未設定＝要設定）
// * 版・公開履歴のある求人3件（ハローワーク：公開中・2版、Indeed：公開→非公開、AirWORK：求人IDなし）
// * 応募者のひも付けは、求人経路の架空応募者の一部だけ（実データでは自動でひも付けない）
async function seedPostings() {
  const { categories } = await marketing.overview(marketingStore);
  const id = name => categories.find(c => c.name === name).id;
  const by = "preview-seed@web";
  await postingStore.transaction(async tx => {
    await tx.insertPosting({ category_id: id("営業"), media: "Indeed", external_key: "id:fictional-sales-001", job_id: "fictional-sales-001", title: "架空：ルート営業（新規開拓なし）", actor: by });
    await tx.insertPosting({ category_id: id("CADオペ（本社）"), media: "Indeed", external_key: "id:fictional-cad-001", job_id: "fictional-cad-001", title: "架空：CADオペレーター/設計補助", actor: by });
  });
  const body1 = ["架空の求人内容です。", "・太陽光パネルの設置工事", "・蓄電池の配線工事", "未経験の方も先輩が丁寧に教えます。"].join("\n");
  const common = { location: "架空県架空市", employment_type: "正社員", work_hours: "8:00〜17:00（休憩60分）", holidays: "日曜・祝日、隔週土曜", contact_person: "架空担当" };
  const hw = await jobPostings.createPosting(postingStore, {
    category_id: id("電気工事士"), media: "ハローワーク", job_id: "00000-00000001", visibility: "public", effective_date: "2026-10-01",
    title: "架空：電気工事士（太陽光・蓄電池）", body: body1, salary: "月給25万円〜35万円", ...common,
  }, by);
  await jobPostings.addRevision(postingStore, hw.id, {
    expected_revision_no: 1, title: "架空：電気工事士（太陽光・蓄電池）", body: body1 + "\n資格手当あり。", salary: "月給27万円〜37万円（資格手当込み）", ...common,
    change_summary: "給与を2万円引き上げ、資格手当を追記", change_reason: "応募が少ないため（架空）",
  }, by);
  // 求人原稿ごとの実績（2025年10月。既存の求人分析の検証で比べる直近12か月には入らない月）。求人一覧の「実績あり」から求人分析の対象求人へ移動する確認用
  await marketing.saveRecord(marketingStore, { record: { category_id: id("電気工事士"), posting_id: hw.id, media: "Indeed", period_start: "2025-10-01", period_end: "2025-10-31",
    plan_type: "free", impressions: 120, clicks: 9, apply_starts: 1, applies: 0 } }, by);
  await marketing.savePlanEvent(marketingStore, { category_id: id("電気工事士"), posting_id: hw.id, status: "free", effective_date: "2026-10-01", note: "架空：ハローワークは無料掲載" }, by);
  const sales = await jobPostings.createPosting(postingStore, {
    category_id: id("営業"), media: "Indeed", job_id: "fictional-sales-002", visibility: "public", effective_date: "2026-09-01",
    title: "架空：法人営業スタッフ", body: "架空の求人内容です（法人営業）。", employment_type: "正社員", salary: "月給24万円〜",
  }, by);
  await jobPostings.setVisibility(postingStore, sales.id, { expected_seq: 1, visibility: "private", effective_date: "2026-10-20", reason: "架空：採用予定数に達したため" }, by);
  const air = await jobPostings.createPosting(postingStore, {
    category_id: id("CADオペ（ときがわ）"), media: "エアワーク", visibility: "public", effective_date: "2026-10-05",
    title: "架空：設備CADオペレーター（施工図）", body: "架空の求人内容です（CAD）。", employment_type: "パート・アルバイト",
  }, by);
  const link = (candidateId, postingId) => jobPostings.setCandidateLink(postingStore, candidateId, { posting_id: postingId, expected_link_id: null, reason: "架空データ" }, by);
  const p1 = (await jobPostings.overview(postingStore)).postings.find(p => p.job_id === "fictional-sales-001").id;
  await link(900001, p1);
  await link(900003, hw.id);
  await link(900018, hw.id);
  await link(900017, hw.id);
  await link(900012, sales.id);
  await link(900013, sales.id);
  await link(900016, sales.id);
  await link(900010, air.id);
}

// 募集案件の架空データ（第6弾・--vacancy-demo）。本番と同じ形のデータを架空の値で再現する（実在の求人・応募者ではない）。
// * CAD：勤務地（CSV）がときがわ町の求人が「本社」、相模原市の求人が「ときがわ」に割り当てられている（本番の誤割当と同じ形。補正しない）
// * 営業：旧ID（募集終了）と新ID（募集中）の2つの掲載回。関係は未記録（根拠なく確定しない）
// * 空調：手入力の掲載回（求人IDなし）とCSVの掲載回の2つを同じ募集案件の別掲載回として所属（⑫A）
// * 分析：原稿変更（9/15）と有料への切替（10/15）があり、月間合計しかない実績（7〜11月）。9月・10月は「変更を含む月」
async function seedVacancies() {
  const m = await jmShared;
  const by = "preview-seed@web";
  const created = await marketing.createCategory(marketingStore, { name: "空調設備工事スタッフ" }, by).catch(() => null);
  const cats = (await marketing.overview(marketingStore)).categories;
  const cat = name => cats.find(c => c.name === name).id;
  const HEADER = ["求人名", "参照番号", "勤務地", "ステータス", "表示回数", "クリック数", "クリック率", "応募開始数", "応募数", "費用", "通貨"];
  let hashSeq = 0;
  const importJobs = async (rows, categoryId, month, planType = "free") => {
    const range = m.monthRange(month);
    const fileName = `JobsCampaigns_${range.start.replaceAll("-", "")}_${range.end.replaceAll("-", "")}_架空.csv`;
    const parsed = m.parseIndeedJobs([HEADER, ...rows], fileName);
    const entries = parsed.postings.map(p => m.jobsPostingRecord(p, { categoryId, periodStart: range.start, periodEnd: range.end, planType, periodConfirmed: true, filePeriod: { start: range.start, end: range.end } }));
    hashSeq += 1;
    return marketing.importCsv(pstore, { file_name: fileName, file_hash: "e".repeat(60) + String(hashSeq).padStart(4, "0"), format: "indeed_jobs", entries }, by);
  };
  await importJobs([["架空：CADオペレーター/設計補助", "fic-a072", "埼玉県比企郡ときがわ町", "募集終了", "16", "6", "0.375", "0", "0", "0", "JPY"]], cat("CADオペ（本社）"), "2026-10");
  await importJobs([["架空：設備CADオペレーター(施工図)", "fic-89b6", "神奈川県相模原市中央区", "募集終了", "458", "87", "0.19", "2", "2", "0", "JPY"]], cat("CADオペ（ときがわ）"), "2026-10", "paid");
  await importJobs([["架空：ルート営業（旧ID）", "fic-sales-old", "", "募集終了", "52", "6", "0.115", "1", "1", "0", "JPY"]], cat("営業"), "2026-05");
  await importJobs([["架空：ルート営業（旧ID）", "fic-sales-new", "", "募集中", "106", "7", "0.066", "0", "0", "0", "JPY"]], cat("営業"), "2026-06");
  const hvac = cat("空調設備工事スタッフ");
  const months = [["2026-07", 1651, 74, 0, 0], ["2026-08", 1817, 97, 1, 1], ["2026-09", 1971, 80, 1, 1], ["2026-10", 1829, 96, 1, 0], ["2026-11", 2274, 91, 4, 4]];
  for (const [mo, imp, clk, st, ap] of months)
    await importJobs([["架空：空調設備工事スタッフ（経験者）", "fic-hvac-1", "神奈川県相模原市中央区", "募集中", String(imp), String(clk), "0.05", String(st), String(ap), "30000", "JPY"]], hvac, mo, mo >= "2026-10" ? "paid" : "free");
  const view = await jobPostings.overview(pstore);
  const pid = jobId => view.postings.find(p => p.job_id === jobId).id;
  // 空調の手入力の掲載回（求人IDなし）と、CSVの掲載回の原稿版（9/15 に第2版）・掲載状態（10/15 に有料へ切替）
  const manual = await jobPostings.createPosting(pstore, { category_id: hvac, media: "Indeed", title: "架空：【1人親方・正社員同時募集】空調設備工事スタッフ", body: "架空の求人内容です。\n・空調設備の設置\n・保守点検", visibility: "public", effective_date: "2026-11-24" }, by);
  const hvacCsv = pid("fic-hvac-1");
  await postingStore.transaction(async tx => {
    await tx.insertRevision({ posting_id: hvacCsv, revision_no: 1, title: "架空：空調設備工事スタッフ（経験者）", body: "架空の初版", actor: by, created_at: "2026-07-01 09:00" });
    await tx.insertRevision({ posting_id: hvacCsv, revision_no: 2, title: "架空：空調設備工事スタッフ（経験者・未経験歓迎）", body: "架空の第2版\n・未経験歓迎を追記", salary: "月給30万円〜", change_summary: "タイトルに未経験歓迎を追加・給与を明記", change_reason: "架空：応募開始が少ないため", actor: by, created_at: "2026-09-15 10:00" });
    await tx.insertVisibility({ posting_id: hvacCsv, seq: 1, previous_visibility: null, visibility: "public", effective_date: "2026-07-01", reason: null, actor: by });
  });
  await marketing.savePlanEvent(marketingStore, { category_id: hvac, posting_id: hvacCsv, status: "free", effective_date: "2026-07-01" }, by);
  await marketing.savePlanEvent(marketingStore, { category_id: hvac, posting_id: hvacCsv, status: "paid", effective_date: "2026-10-15", budget: "30000", note: "架空：有料掲載へ切替" }, by);
  const vac = body => vacancies.createVacancy(vacancyStore, { registered_on: "2026-11-24", ...body }, by);
  const vHvac = await vac({ department: "工事部", job_type: "空調設備工事スタッフ", recruit_class: "general", location: "相模原市中央区", category_id: hvac });
  await vac({ department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "ときがわ町", category_id: cat("CADオペ（ときがわ）") });
  await vac({ department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "相模原市中央区", category_id: cat("CADオペ（本社）"), creator_name: "架空 総務" });
  const vSales = await vac({ department: "営業部", job_type: "ルート営業", recruit_class: "general", location: "ときがわ", category_id: cat("営業") });
  await vac({ department: "電気工事部", job_type: "電気工事士", recruit_class: "part", location: "ときがわ", category_id: cat("電気工事士") }); // 原稿未登録（下書き）
  const assign = (postingId, vacancyId) => vacancies.assignPosting(vacancyStore, postingId, { vacancy_id: vacancyId, expected_seq: 0, reason: "架空：移行", confirm_category: true }, by);
  await assign(hvacCsv, vHvac.id);
  await assign(manual.id, vHvac.id);
  await assign(pid("fic-sales-old"), vSales.id);
  await assign(pid("fic-sales-new"), vSales.id);
  // 応募者：掲載回へのひも付け・募集案件だけのひも付け・内定（採用数）
  candidates.push({ ...blank, id: 900030, name_kanji: "表示確認用・募集案件内定", name_kana: "ヒョウジカクニンヨウ", status: 5, applied_at: "2026-11-05", source_type: "求人", agent_name: "Indeed", created_at: "2026-11-05T01:00:00Z" });
  const link = (cid, value) => jobPostings.setCandidateLink(pstore, cid, { ...value, expected_link_id: null, reason: "架空データ" }, by);
  await link(900030, { posting_id: hvacCsv });
  await link(900011, { vacancy_id: vHvac.id });
  return created;
}

// Indeed 求人分析（2026/12 改修）の架空データ（--indeed-demo）。本番と同じ CSV取込・募集案件・求人一覧・掲載状態のAPIで登録する（実在の求人・応募者ではない）。
// * 省エネ環境部 電気工事スタッフ：Indeed の日別CSV（2026/6/1〜12/16）。無料→有料（11/16）→無料（12/1）。原稿は 9/16・11/16 に更新（11/16 は有料化と同じ日）。
//   8/20 は記録なし（未収集日）、10/5 はクリック数が空欄（未取得）。同じ募集案件のハローワークの掲載回の実績は Indeed 分析に含めない
// * 営業部 ルート営業スタッフ：JobsCampaigns（求人別の月合計）だけ（7〜11月）。10/15 に有料へ切替（月の途中のため、月合計は日割りせず前後に分けない）。
//   9/10〜9/20 の手入力が9月の月合計と重なる（重ねて登録した例。9月は合算しない）。原稿は 8/20 に更新
async function seedIndeed() {
  const m = await jmShared;
  const by = "preview-seed@web";
  let hashSeq = 0;
  const hash = () => { hashSeq += 1; return "d".repeat(60) + String(hashSeq).padStart(4, "0"); };
  // 募集案件（職種は新しい職種として追加される。既存の架空実績の職種とは混ざらない）
  const vElec = await vacancies.createVacancy(vacancyStore, { registered_on: "2026-06-01", department: "省エネ環境部", job_type: "電気工事スタッフ", recruit_class: "general", location: "ときがわ町" }, by);
  const vSales = await vacancies.createVacancy(vacancyStore, { registered_on: "2026-07-01", department: "営業部", job_type: "ルート営業スタッフ", recruit_class: "general", location: "ときがわ町" }, by);
  // 日別CSV（決まった計算式の架空の値）
  const daily = [];
  for (const date of m.eachDay("2026-06-01", "2026-12-16")) {
    if (date === "2026-08-20") continue; // 記録なし（未収集日）
    const i = Number(date.slice(5, 7)) * 31 + Number(date.slice(8, 10));
    const paid = date >= "2026-11-16" && date <= "2026-11-30";
    const afterRev = date >= "2026-09-16";
    const impressions = (paid ? 128 : afterRev ? 54 : 41) + (i * 7) % 13;
    const clicks = date === "2026-10-05" ? null : Math.round(impressions * (paid ? 0.041 : afterRev ? 0.05 : 0.032)) + (i % 2);
    const applies = paid ? (i % 7 === 0 ? 1 : 0) : (i % 23 === 0 ? 1 : 0);
    daily.push({ date, impressions, clicks, apply_starts: applies + (i % 11 === 0 ? 1 : 0), applies, cost: paid ? 1200 : 0 });
  }
  await marketing.importCsv(pstore, {
    file_name: "EngagementSummary_20260601_20261216_架空.csv", file_hash: hash(), format: "indeed",
    entries: [{ record: { category_id: vElec.category_id, media: "Indeed", period_start: "2026-06-01", period_end: "2026-12-16", plan_type: "free", daily },
      posting: { job_id: "fic-elec-01", job_title: "架空：電気工事スタッフ" }, target: { vacancy_id: vElec.id } }],
  }, by);
  // JobsCampaigns（月合計）
  const HEADER = ["求人名", "参照番号", "勤務地", "ステータス", "表示回数", "クリック数", "クリック率", "応募開始数", "応募数", "費用", "通貨"];
  const months = [["2026-07", 812, 30, 2, 1, 0], ["2026-08", 760, 25, 1, 1, 0], ["2026-09", 905, 36, 2, 2, 0], ["2026-10", 1320, 52, 3, 2, 16000], ["2026-11", 1610, 63, 4, 3, 30000]];
  for (const [mo, imp, clk, st, ap, cost] of months) {
    const range = m.monthRange(mo);
    const fileName = `JobsCampaigns_${range.start.replaceAll("-", "")}_${range.end.replaceAll("-", "")}_架空.csv`;
    const parsed = m.parseIndeedJobs([HEADER, ["架空：ルート営業スタッフ（新規開拓なし）", "fic-sales-10", "埼玉県比企郡ときがわ町", "募集中", String(imp), String(clk), "0.04", String(st), String(ap), String(cost), "JPY"]], fileName);
    const entries = parsed.postings.map(p => ({ ...m.jobsPostingRecord(p, { categoryId: vSales.category_id, periodStart: range.start, periodEnd: range.end, planType: mo >= "2026-11" ? "paid" : "free", periodConfirmed: true, filePeriod: { start: range.start, end: range.end } }), target: { vacancy_id: vSales.id } }));
    await marketing.importCsv(pstore, { file_name: fileName, file_hash: hash(), format: "indeed_jobs", entries }, by);
  }
  const view = await jobPostings.overview(pstore);
  const pid = jobId => view.postings.find(p => p.job_id === jobId).id;
  const elec = pid("fic-elec-01");
  const sales = pid("fic-sales-10");
  // 原稿版（版の登録日が原稿の変更日）・掲載の開始
  await postingStore.transaction(async tx => {
    const base = { location: "埼玉県比企郡ときがわ町", employment_type: "正社員", salary: "月給25万円〜35万円", work_hours: "8:00〜17:00（休憩60分）", holidays: "日曜・祝日、隔週土曜", actor: by };
    await tx.insertRevision({ posting_id: elec, revision_no: 1, title: "架空：電気工事スタッフ", body: "架空の求人内容です。\n・電気設備の工事\n・点検", ...base, created_at: "2026-06-01 09:00" });
    await tx.insertRevision({ posting_id: elec, revision_no: 2, title: "架空：電気工事スタッフ（太陽光・蓄電池・エコキュート）", body: "架空の求人内容です。\n・太陽光パネル・蓄電池・エコキュートの設置工事\n・点検", ...base,
      change_summary: "見出しに工事内容を追加", change_reason: "架空：クリック率が低いため", created_at: "2026-09-16 10:00" });
    await tx.insertRevision({ posting_id: elec, revision_no: 3, title: "架空：電気工事スタッフ（太陽光・蓄電池・エコキュート）", body: "【仕事内容】太陽光パネル・蓄電池・エコキュートの設置工事です。\n架空の求人内容です。\n・点検", ...base,
      salary: "月給27万円〜37万円（資格手当込み）", change_summary: "仕事内容を冒頭に移動・給与を更新", change_reason: "架空：有料掲載の開始に合わせて見直し", created_at: "2026-11-16 08:30" });
    await tx.insertVisibility({ posting_id: elec, seq: 1, previous_visibility: null, visibility: "public", effective_date: "2026-06-01", reason: null, actor: by });
    await tx.insertRevision({ posting_id: sales, revision_no: 1, title: "架空：ルート営業スタッフ", body: "架空の求人内容です（ルート営業）。", employment_type: "正社員", actor: by, created_at: "2026-07-01 09:00" });
    await tx.insertRevision({ posting_id: sales, revision_no: 2, title: "架空：ルート営業スタッフ（新規開拓なし）", body: "架空の求人内容です（ルート営業・新規開拓なし）。", employment_type: "正社員",
      change_summary: "タイトルに「新規開拓なし」を追加", actor: by, created_at: "2026-08-20 11:00" });
    await tx.insertVisibility({ posting_id: sales, seq: 1, previous_visibility: null, visibility: "public", effective_date: "2026-07-01", reason: null, actor: by });
  });
  // 掲載状態（掲載回ごと）：電気工事は 無料→有料→無料、営業は月の途中で有料へ
  const plan = (categoryId, postingId, status, effective_date, extra = {}) => marketing.savePlanEvent(marketingStore, { category_id: categoryId, posting_id: postingId, status, effective_date, ...extra }, by);
  await plan(vElec.category_id, elec, "free", "2026-06-01");
  await plan(vElec.category_id, elec, "paid", "2026-11-16", { budget: "18000", note: "架空：有料掲載を15日間" });
  await plan(vElec.category_id, elec, "free", "2026-12-01", { note: "架空：無料掲載に戻す" });
  await plan(vSales.category_id, sales, "free", "2026-07-01");
  await plan(vSales.category_id, sales, "paid", "2026-10-15", { budget: "30000" });
  // 9月の月合計と重なる手入力（理由を付けて重ねて登録。9月は合算しない）
  await marketing.saveRecord(pstore, { record: { category_id: vSales.category_id, posting_id: sales, media: "Indeed", period_start: "2026-09-10", period_end: "2026-09-20", plan_type: "free", impressions: 300, clicks: 12, applies: 1, source: "manual" },
    allow_overlap: true, overlap_reason: "架空：期間の重なりの確認用" }, by);
  // 同じ募集案件のハローワークの掲載回（Indeed 分析には含めない）
  const hw = await jobPostings.createPosting(pstore, { category_id: vElec.category_id, media: "ハローワーク", job_id: "00000-90001", visibility: "public", effective_date: "2026-06-01", title: "架空：電気工事スタッフ（ハローワーク）", body: "架空" }, by);
  await vacancies.assignPosting(vacancyStore, hw.id, { vacancy_id: vElec.id, expected_seq: 0, reason: "架空", confirm_category: true }, by);
  await marketing.saveRecord(pstore, { record: { category_id: vElec.category_id, posting_id: hw.id, media: "ハローワーク", period_start: "2026-10-01", period_end: "2026-10-31", plan_type: "free", impressions: 9999, clicks: 999, applies: 9 } }, by);
}

// 架空の選考履歴（実際の操作と同じく selectionService 経由で追記する）
async function seedHistory() {
  const step = async (id, kind, event_date, extra = {}) => {
    const v = await selection.getTimeline(store, id);
    await selection.addStep(store, id, { expected_version: v.version, kind, event_date, ...extra }, "preview-seed@web");
  };
  const interview = async (id, ...dates) => {
    for (const date of dates) { await step(id, "interview_scheduled", date); await step(id, "interview_completed", date); }
  };
  await interview(900012, "2026-08-12", "2026-08-26");
  await step(900012, "offer", "2026-09-01");
  await step(900012, "join_planned", "2026-10-01");
  await step(900012, "joined", "2026-10-01");
  await interview(900013, "2026-09-10", "2026-09-24", "2026-10-08");
  await step(900013, "rejected", "2026-10-15");
  await interview(900014, "2026-09-04");
  await step(900014, "offer", "2026-09-15");
  await step(900014, "declined", "2026-09-20", { note: "架空の理由（他社決定）" });
  await interview(900015, "2026-03-10", "2026-03-20");
  await step(900015, "offer", "2026-04-01");
  await step(900015, "join_planned", "2026-05-01");
  await step(900015, "joined", "2026-05-01");
  await interview(900017, "2026-09-17");
  await interview(900018, "2026-10-02");
  const v = await selection.getTimeline(store, 900018);
  await selection.correctStep(store, 900018, v.records.at(-1).id, { expected_version: v.version, event_date: "2026-10-03", reason: "架空の訂正" }, "preview-seed@web");
  // 選考履歴を残したまま論理削除（実績は集計に残る）
  candidates.find(c => c.id === 900017).is_deleted = true;
}

function send(res, code, payload, extra = {}) {
  const data = Buffer.from(JSON.stringify(payload));
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(data);
}
const signedIn = req => (req.headers.cookie || "").split(";").some(c => c.trim() === `${cookieName}=${token}`);
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1048576) { reject(new Error("body too large")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(body ? JSON.parse(body) : {}); } catch (err) { reject(err); } });
    req.on("error", reject);
  });
}

function listRow(c) {
  const latest = historyTable && !c.is_coop ? store.latest(c.id) : null;
  c = candidateRoute.display(c);
  // 本番と同じく、従来データの「受付のまま1次面接日のみ」は既存の status で表示する
  if (!latest || flow.isUnconfirmedLegacyInterview(latest)) return c;
  return {
    ...c, latest_selection_kind: latest.kind, latest_selection_stage: latest.stage_number,
    ...flow.listSelectionFields(latest.kind, latest.stage_number, latest.event_date),
  };
}

async function selectionCall(res, work) {
  try {
    send(res, 200, await work());
  } catch (err) {
    send(res, err.status || 500, { error: err.status ? err.message : "Local preview error", code: err.code, fields: err.fields, field_errors: err.field_errors, posting_id: err.posting_id, vacancy_id: err.vacancy_id, problems: err.problems });
  }
}
const actor = "preview@web";

const previewFeedback = require(path.join(root,"api-server","feedback.js")).memory();
async function api(req, res, pathname) {
  const method = req.method;
  if (pathname === "/api/auth/login" && method === "POST") {
    const input = await readBody(req);
    if (input.username !== "preview" || input.password !== "preview-only") return send(res, 401, { error: "Only preview credentials are accepted" });
    return send(res, 200, { user: { username: "preview" } }, { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/` });
  }
  if (pathname === "/api/auth/me" && method === "GET")
    return signedIn(req) ? send(res, 200, { user: { username: "preview" } }) : send(res, 401, { error: "Authentication required" });
  if (pathname === "/api/auth/logout" && method === "POST")
    return send(res, 200, { ok: true }, { "Set-Cookie": `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
  // 検証スクリプト用：固定した基準日（未指定なら pinned: false）。ブラウザ側の時刻も同じ日時に固定するために使う（時刻だけでデータは返さない）
  if (pathname === "/api/preview/clock" && method === "GET") return send(res, 200, { pinned: PREVIEW_NOW != null, now: PREVIEW_NOW == null ? null : new Date().toISOString() });
  if (!signedIn(req)) return send(res, 401, { error: "Authentication required" });

  // 本番と同じ求人一覧API（jobPostingService）をメモリ保存先で実行する
  if (pathname === "/api/feedback/status") return send(res,200,{enabled:true});
  if (pathname === "/api/feedback" && method === "POST") {
    const [status,data] = await previewFeedback(await readBody(req),actor);
    return send(res,status,data);
  }
  if (pathname === "/api/posting-deadlines" && method === "GET") return selectionCall(res, () => postingDeadlines.list(pstore));
  if (pathname === "/api/job-postings") {
    if (method === "GET") return selectionCall(res, () => jobPostings.overview(pstore));
    if (method === "POST") { const body = await readBody(req); return selectionCall(res, () => jobPostings.createStandalone(pstore, body, actor)); }
  }
  const jp = /^\/api\/job-postings\/(\d+)(?:\/(candidates|revisions|visibility|vacancy|job-id|deadline))?$/.exec(pathname);
  if (jp) {
    const [, postingId, part] = jp;
    if (!part && method === "GET") return selectionCall(res, () => jobPostings.detail(pstore, postingId));
    if (part === "candidates" && method === "GET") return selectionCall(res, () => jobPostings.candidates(pstore, postingId, new URL(req.url, "http://x").searchParams.get("kind")));
    const body = method === "POST" ? await readBody(req) : {};
    if (part === "revisions" && method === "POST") return selectionCall(res, () => jobPostings.addRevision(pstore, postingId, body, actor));
    if (part === "deadline" && method === "POST") return selectionCall(res, () => postingDeadlines.save(pstore, postingId, body, actor));
    if (part === "visibility" && method === "POST") return selectionCall(res, () => jobPostings.setVisibility(pstore, postingId, body, actor));
    if (part === "vacancy" && method === "POST") return selectionCall(res, () => vacancies.assignPosting(vacancyStore, postingId, body, actor));
    if (part === "job-id" && method === "POST") return selectionCall(res, () => vacancies.addPostingJobId(vacancyStore, postingId, body, actor));
    return send(res, 404, { error: "Not found" });
  }
  const cjp = /^\/api\/candidates\/(\d+)\/job-posting$/.exec(pathname);
  if (cjp && method === "GET") return selectionCall(res, () => jobPostings.candidateLink(pstore, cjp[1]));

  // 本番と同じ募集案件API（jobVacancyService）をメモリ保存先で実行する。URLからの取得は、プレビューでは許可した媒体なし（Indeed等は貼り付けで抽出）
  if (pathname === "/api/job-vacancies") {
    if (method === "GET") return selectionCall(res, () => vacancies.overview(vacancyStore));
    if (method === "POST") { const body = await readBody(req); return selectionCall(res, () => vacancies.createVacancy(vacancyStore, body, actor, { requireKey: true })); }
  }
  if (pathname === "/api/job-vacancies/fetch-content" && method === "POST") {
    const body = await readBody(req);
    return selectionCall(res, () => vacancies.fetchContent(body, { allowedHosts: String(process.env.JOB_FETCH_ALLOWED_HOSTS || "").split(",").filter(Boolean), allowPrivate: process.env.JOB_FETCH_ALLOW_PRIVATE === "1" }));
  }
  const jv = /^\/api\/job-vacancies\/(\d+)(?:\/(close|reopen|postings|successions|candidates))?$/.exec(pathname);
  if (jv) {
    const [, vacancyId, part] = jv;
    if (!part && method === "GET") return selectionCall(res, () => vacancies.detail(vacancyStore, vacancyId));
    if (part === "candidates" && method === "GET") return selectionCall(res, () => vacancies.candidates(vacancyStore, vacancyId, new URL(req.url, "http://x").searchParams.get("kind")));
    const body = method === "POST" || method === "PUT" ? await readBody(req) : {};
    if (!part && method === "PUT") return selectionCall(res, () => vacancies.updateVacancy(vacancyStore, vacancyId, body, actor));
    if (part === "close" && method === "POST") return selectionCall(res, () => vacancies.closeVacancy(vacancyStore, vacancyId, body, actor));
    if (part === "reopen" && method === "POST") return selectionCall(res, () => vacancies.reopenVacancy(vacancyStore, vacancyId, body, actor));
    if (part === "postings" && method === "POST") return selectionCall(res, () => vacancies.addPosting(vacancyStore, vacancyId, body, actor));
    if (part === "successions" && method === "POST") return selectionCall(res, () => vacancies.addSuccession(vacancyStore, vacancyId, body, actor));
    return send(res, 404, { error: "Not found" });
  }

  // 本番と同じ求人分析API（jobMarketingService）をメモリ保存先で実行する
  if (pathname === "/api/job-marketing" && method === "GET")
    return selectionCall(res, async () => ({ ...(await marketing.overview(vacanciesTable ? vacancyStore : marketingStore)), ...(realCsvDir ? { preview_pending_files: true } : {}) }));
  if (pathname === "/api/job-marketing/pending-files" && method === "GET") return selectionCall(res, pendingList);
  const jm = /^\/api\/job-marketing\/(categories|plan-events|records|imports|references)(?:\/(\d+)(?:\/(void|move))?)?$/.exec(pathname);
  if (jm) {
    const [, kind, itemId, action] = jm;
    const body = method === "GET" || method === "DELETE" ? {} : await readBody(req);
    if (kind === "categories" && !itemId && method === "POST") return selectionCall(res, () => marketing.createCategory(marketingStore, body, actor));
    if (kind === "categories" && itemId && method === "PATCH") return selectionCall(res, () => marketing.updateCategory(marketingStore, itemId, body, actor));
    if (kind === "plan-events" && !itemId && method === "POST") return selectionCall(res, () => marketing.savePlanEvent(marketingStore, body, actor));
    if (kind === "plan-events" && itemId && action === "void" && method === "POST") return selectionCall(res, () => marketing.voidPlanEvent(marketingStore, itemId, body, actor));
    if (kind === "records" && !itemId && method === "POST") return selectionCall(res, () => marketing.saveRecord(vacanciesTable ? vacancyStore : marketingStore, body, actor));
    if (kind === "records" && itemId && action === "void" && method === "POST") return selectionCall(res, () => marketing.voidRecord(marketingStore, itemId, body, actor));
    if (kind === "records" && itemId && action === "move" && method === "POST") return selectionCall(res, () => marketing.moveRecord(vacanciesTable ? vacancyStore : marketingStore, itemId, body, actor));
    if (kind === "imports" && !itemId && method === "POST") return selectionCall(res, () => marketing.importCsv(vacanciesTable ? vacancyStore : marketingStore, body, actor));
    if (kind === "references" && !itemId && method === "POST") return selectionCall(res, () => marketing.createReference(marketingStore, body, actor));
    if (kind === "references" && itemId && method === "PUT") return selectionCall(res, () => marketing.updateReference(marketingStore, itemId, body, actor));
    if (kind === "references" && itemId && method === "DELETE") return selectionCall(res, () => marketing.deleteReference(marketingStore, itemId, actor));
    return send(res, 404, { error: "Not found" });
  }

  const transfer = /^\/api\/candidates\/(\d+)\/transfer$/.exec(pathname);
  if (transfer && method === "POST") {
    const body = await readBody(req);
    return selectionCall(res, () => candidateRoute.transfer(store, transfer[1], body, actor));
  }
  // 本番と同じ選考履歴API（selectionService）をメモリ保存先で実行する
  const sel = /^\/api\/candidates\/(\d+)\/selection(?:\/(events|applied-date|contact-history)(?:\/([\w-]+)\/(correction|void))?)?$/.exec(pathname);
  if (sel) {
    const [, id, part, eventId, action] = sel;
    if (!historyTable) return send(res, 503, { error: "選考履歴テーブルが未作成のため、選考履歴機能は使用できません", code: "selection_unavailable" });
    if (!part && method === "GET") return selectionCall(res, () => selection.getTimeline(store, id));
    const body = await readBody(req);
    if (part === "events" && !eventId && method === "POST") return selectionCall(res, () => selection.addStep(store, id, body, actor));
    if (part === "events" && action === "correction" && method === "POST") return selectionCall(res, () => selection.correctStep(store, id, eventId, body, actor));
    if (part === "events" && action === "void" && method === "POST") return selectionCall(res, () => selection.voidStep(store, id, eventId, body, actor));
    if (part === "applied-date" && method === "PATCH") return selectionCall(res, () => selection.setAppliedDate(store, id, body, actor));
    if (part === "contact-history" && method === "PATCH") return selectionCall(res, () => selection.setContactHistory(store, id, body, actor));
    return send(res, 404, { error: "Not found" });
  }

  if (pathname === "/api/dashboard/facts" && method === "GET") {
    const events = historyTable ? candidates.flatMap(c => store.log(c.id).map(e => ({ ...e, candidate_id: String(c.id) }))) : [];
    return send(res, 200, { as_of: flow.todayTokyo(), history_table: historyTable, facts: buildFacts(candidates, events) });
  }
  if (pathname === "/api/candidates") {
    if (method === "GET") return send(res, 200, candidates.map(listRow));
    if (method === "POST") {
      const body = await readBody(req);
      // 本番と同じく、求人の選択は応募者の登録と同時に保存する（求人の保存に失敗したら応募者も登録しない）
      const { job_posting: link, ...fields } = body;
      delete fields.route_state;
      const candidate = { ...blank, ...fields, id: 900000 + candidates.length + 1, status: body.status || 1, applied_at: body.applied_at || flow.todayTokyo(), created_at: new Date().toISOString() };
      candidates.unshift(candidate);
      if (link && typeof link === "object" && ((link.posting_id != null && link.posting_id !== "") || (link.vacancy_id != null && link.vacancy_id !== ""))) {
        try {
          if (!postingsTable) throw Object.assign(new Error(jobPostings.UNAVAILABLE_MESSAGE), { status: 503, code: "postings_unavailable" });
          await pstore.transaction(tx => jobPostings.applyLink(tx, { id: String(candidate.id), is_coop: candidate.is_coop === true, source_type: candidate.source_type ?? null }, { posting_id: link.posting_id, vacancy_id: link.vacancy_id, expected_link_id: null, reason: link.reason }, actor));
        } catch (err) {
          candidates.splice(candidates.indexOf(candidate), 1);
          return send(res, err.status || 500, { error: err.status ? err.message : "Local preview error", code: err.code });
        }
      }
      return send(res, 200, candidate);
    }
  }
  // 本番と同じ連絡先API（contactService）をメモリ保存先で実行する
  const contact = /^\/api\/candidates\/([^/]+)\/contacts$/.exec(pathname);
  if (contact && method === "PATCH") {
    const body = await readBody(req);
    try {
      return send(res, 200, await contacts.updateContacts(contactStore, contact[1], body));
    } catch (err) {
      return send(res, err.status || 500, err.status
        ? { error: err.message, code: err.code, field: err.field, current: err.current }
        : { error: "Local preview error" });
    }
  }
  const one = /^\/api\/candidates\/(\d+)(?:\/(restore|physical))?$/.exec(pathname);
  if (one) {
    const index = candidates.findIndex(c => String(c.id) === one[1]);
    if (index < 0) return send(res, 404, { error: "Not Found" });
    const c = candidates[index];
    if (method === "GET" && !one[2])
      return send(res, 200, historyTable ? candidateRoute.display(memoryRouteRow(c), true) : c);
    if (method === "PUT" && !one[2]) {
      const body = await readBody(req);
      // 本番PUTと同じ判定：選考履歴がある応募者の管理種別変更、個人応募の選考列（古い画面）は409
      // （この判定から保存までは同期処理のため、途中で選考履歴が追加されることはない）
      const isCoop = Object.prototype.hasOwnProperty.call(body, "is_coop") ? Boolean(body.is_coop) : c.is_coop === true;
      try { candidateRoute.guardPut(c, body, isCoop); }
      catch (err) { return send(res, err.status, { error: err.message, code: err.code }); }
      const conflict = flow.candidatePutConflict({
        managed: historyTable, currentIsCoop: c.is_coop === true, nextIsCoop: isCoop, hasHistory: store.log(c.id).length > 0, body,
      });
      if (conflict) return send(res, 409, { error: conflict.message, code: conflict.code });
      if (typeof body.birth_date === "string" && /^[+-]?\d{5,}/.test(body.birth_date.trim())) {
        return send(res, 400, { error: "生年月日は西暦4桁で入力してください" });
      }
      // 本番と同じく、卒業年・職歴・資格の5桁以上の年は保存しない
      const longYear = v => (typeof v === "string" ? /^\s*\d{5,}\s*$/.test(v) : Number.isInteger(v) && v > 9999);
      const years = [body.graduation_year,
        ...(Array.isArray(body.work_history) ? body.work_history.flatMap(w => [w?.start_year, w?.end_year]) : []),
        ...(Array.isArray(body.licenses) ? body.licenses.map(l => l?.date) : [])];
      if (years.some(longYear)) return send(res, 400, { error: "年は西暦4桁で入力してください" });
      // 本番と同じく、求人のひも付けは送られた場合だけ保存する（失敗したら他の項目も保存しない）
      // 本番と同じく、保存後に協力業者・求人以外の応募経路になるのに求人へのひも付けが残る場合は保存しない（409）。
      // 判定は本番と同じ値で行う（本番のPUTは source_type が送られなければ NULL にするため、省略時は「求人以外」として判定する）。
      // ※プレビューの保存自体は従来どおり送られた項目だけ（既存の検証のため）。判定だけを本番に合わせる
      const nextCandidate = { id: String(c.id), is_coop: c.route_state ? candidateRoute.originalCoop(c) : isCoop, source_type: body.source_type || null };
      if (postingsTable) {
        try {
          await pstore.transaction(async tx => {
            if (Object.prototype.hasOwnProperty.call(body, "job_posting")) await jobPostings.applyLink(tx, nextCandidate, body.job_posting, actor);
            await jobPostings.assertLinkConsistent(tx, nextCandidate);
          });
        } catch (err) {
          return send(res, err.status || 500, { error: err.status ? err.message : "Local preview error", code: err.code });
        }
      } else if (Object.prototype.hasOwnProperty.call(body, "job_posting")) {
        return send(res, 503, { error: jobPostings.UNAVAILABLE_MESSAGE, code: "postings_unavailable" });
      }
      // 送られた項目だけを保存（送られなかった選考列は保持）。
      // 本番と同じく、連絡先（tel・email・primary_contact）は連絡先APIだけが更新する
      const contactOwned = ["tel", "email", "primary_contact", "route_state", "route_version",
        "route_count", "origin_coop", "employee_interview_1_date", "can_transfer", "paused", "route_moves"];
      if (c.route_state) contactOwned.push("applied_at");
      for (const [key, value] of Object.entries(body)) if (key !== "id" && key !== "job_posting" && !contactOwned.includes(key)) c[key] = value;
      return send(res, 200, { message: "更新完了" });
    }
    if (method === "PATCH" && one[2] === "restore") {
      Object.assign(c, { is_deleted: false, is_retired: false, retirement_date: null });
      return send(res, 200, { message: "復元しました" });
    }
    if (method === "DELETE") {
      if (one[2] === "physical") candidates.splice(index, 1);
      else c.is_deleted = true;
      return send(res, 200, { message: "削除しました" });
    }
  }
  if (pathname === "/api/expenses") {
    if (method === "GET") return send(res, 200, expenses);
    if (method === "POST") {
      const item = { ...await readBody(req), id: 800000 + expenses.length + 1 };
      expenses.push(item);
      return send(res, 200, item);
    }
  }
  const expense = /^\/api\/expenses\/(\d+)$/.exec(pathname);
  if (expense) {
    const index = expenses.findIndex(e => String(e.id) === expense[1]);
    if (index < 0) return send(res, 404, { error: "Not Found" });
    if (method === "DELETE") { expenses.splice(index, 1); return send(res, 200, { message: "削除しました" }); }
    if (method === "PUT") { Object.assign(expenses[index], await readBody(req)); return send(res, 200, expenses[index]); }
  }
  return send(res, 404, { error: "Preview endpoint not implemented" });
}

const contentTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8", ".png": "image/png", ".ico": "image/x-icon",
};

(historyTable ? seedHistory() : Promise.resolve()).then(() => marketingTable && !realCsvDir && !seedJson ? seedMarketing() : null)
  .then(() => postingsTable && !realCsvDir && !seedJson ? seedPostings() : null)
  .then(() => vacanciesTable && vacancyDemo ? seedVacancies() : null)
  .then(() => vacanciesTable && indeedDemo && !realCsvDir && !seedJson ? seedIndeed() : null)
  .then(() => marketingTable && seedJson ? seedSnapshot(seedJson) : null).then(() => http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, `http://${host}:${port}`).pathname;
    if (pathname.startsWith("/api/")) return await api(req, res, pathname);
    let target = path.resolve(dist, "." + decodeURIComponent(pathname));
    if (target !== dist && !target.startsWith(dist + path.sep)) return send(res, 403, { error: "Forbidden" });
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) target = indexPath;
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(target)] || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    fs.createReadStream(target).pipe(res);
  } catch {
    send(res, 500, { error: "Local preview error" });
  }
}).listen(port, host, () => {
  console.log("=== NKS採用管理：DB接続なしのローカルプレビュー ===");
  console.log(`URL: http://${host}:${port}/`);
  if (PREVIEW_NOW != null) console.log(`基準日を固定: ${process.env.PREVIEW_NOW}（検証用）`);
  console.log("ログイン名: preview / パスワード: preview-only");
  console.log(historyTable ? "モード: 選考履歴テーブルあり（第2弾の新しい選考更新）" : "モード: 選考履歴テーブルなし（DB適用前の従来動作）");
  if (realCsvDir) console.log(`求人分析: 実CSV ${pendingFiles.length}件を確認待ちとして読み込み（未登録・メモリ内のみ）：${pendingFiles.map(p => p.name).join("、")}`);
  else console.log(marketingTable ? "求人分析: 架空実績あり（営業・電気工事士に無料→有料の切替。CADオペ2職種はCSV取込確認用に未登録）" : "求人分析: テーブル未作成の状態");
  console.log(postingsTable ? "求人一覧: 架空の求人5件（CSV由来を想定した初版未登録・要設定2件を含む）" : "求人一覧: テーブル未作成の状態（migration 005 適用前）");
  console.log(`架空データ ${candidates.length} 件。更新はメモリ内のみで、終了すると消えます。終了: Ctrl+C`);
}));
