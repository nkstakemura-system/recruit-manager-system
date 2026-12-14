// 募集案件（親）・掲載回・原稿版の共通ルール（第6弾）。DBに接続しない純粋関数のみ（API・画面・テストで共用）。
//
// 管理構造：募集案件（親）→ 掲載媒体 → 掲載回（求人ID・URL単位＝既存の求人原稿）→ 原稿版・掲載条件の履歴
// * 求人IDが変われば別の掲載回。同じ掲載回の文言の変更は版を追加する（前の版は残す）。
// * 掲載回の所属（どの募集案件か）は追記専用の履歴。最新の行が現在の所属。既存の求人原稿は自動で所属させない。
// * 掲載回の状態はNKS内部の管理状態（掲載中・非公開・終了・アーカイブ）。外部媒体には何も送らない。
// * 月間合計しかない実績を日割り（按分）しない。途中で変更があった月は「変更を含む月」と表示し、内訳を作らない。
import { monthRange, eachDay, dayPlan, rates, sumDaily, METRICS, shiftMonth, monthOf, isDate as isMarketingDate } from "./jobMarketing.mjs";

export function vacancyError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status }, extra);
}

const text = value => typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
const nfkc = value => text(value).normalize("NFKC");
export const todayTokyo = (now = new Date()) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(now);
export const isDate = value => isMarketingDate(value);

// ---------- 募集案件（親） ----------
export const RECRUIT_CLASSES = { manager: "管理職", general: "一般", part: "パート", dispatch: "派遣", coop: "協力業者" };
export const VACANCY_STATUS = { open: "募集中", closed: "募集終了" };
// 作成者が空欄の場合の表示（ログインIDは作成者名として表示しない）
export const DEFAULT_CREATOR = "人事";
export const creatorLabel = name => text(name) || DEFAULT_CREATOR;
// 職種は旧・職種別分析の職種名（50文字以内）としても使うため50文字以内
export const VACANCY_LIMITS = { title: 200, department: 100, job_type: 50, location: 100, creator_name: 50, reason: 500 };

// 管理用タイトルの初期値（部署・職種・募集区分から作る。利用者が直接編集できる）
export function vacancyTitle({ department, job_type, recruit_class } = {}) {
  const head = [text(department), text(job_type)].filter(Boolean).join(" ");
  const cls = RECRUIT_CLASSES[recruit_class];
  return head ? (cls ? `${head}（${cls}）` : head) : "";
}

// 求人分析の職種（category_id）は利用者に選ばせない（作成時にサーバーが resolveCategory で決める。API で明示された場合だけ形式を確認する）
export function validateVacancy(body, { today } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const errors = [];
  const fieldErrors = {};
  const fail = (key, message) => { errors.push(message); if (!fieldErrors[key]) fieldErrors[key] = message; };
  const out = {};
  for (const key of ["title", "department", "job_type", "location", "creator_name"]) {
    const raw = b[key];
    if (raw != null && typeof raw !== "string") { fail(key, `${LABELS[key]}が正しくありません`); continue; }
    // 勤務地は入力した表記のまま（前後の空白だけ除く）。その他は連続する空白を1つにまとめる
    const value = key === "location" ? text(raw) : text(raw).replace(/\s+/g, " ");
    if (value.length > VACANCY_LIMITS[key]) fail(key, `${LABELS[key]}は${VACANCY_LIMITS[key]}文字以内で入力してください`);
    out[key] = value || null;
  }
  // 部署は社内管理番号（部署名の先頭の1文字＋連番）の接頭文字に使うため必須
  if (!out.department) fail("department", "部署を入力してください");
  else if (!codePrefixOf(out.department)) fail("department", "部署名には文字または数字を含めてください（社内管理番号の先頭に使います）");
  if (!out.job_type) fail("job_type", "職種を入力してください");
  if (!Object.hasOwn(RECRUIT_CLASSES, b.recruit_class)) fail("recruit_class", "募集区分を選択してください");
  out.recruit_class = b.recruit_class;
  // 管理用タイトルが空なら部署・職種・募集区分から作る
  if (!out.title) out.title = vacancyTitle(out) || null;
  if (!out.title) fail("title", "管理用タイトルを入力してください");
  const date = b.registered_on == null || b.registered_on === "" ? today : b.registered_on;
  if (!isDate(date)) fail("registered_on", "登録日は西暦4桁の正しい日付で入力してください");
  // 社内管理番号の年は登録日の西暦年の下2桁。下2桁が同じ別の世紀の年と混ざらないよう、2000〜2099年に限る
  else if (date < VACANCY_DATE_MIN || date > VACANCY_DATE_MAX) fail("registered_on", "登録日は2000年〜2099年の日付を入力してください");
  out.registered_on = date;
  // 求人分析の職種（旧・職種別分析の集計先）は利用者に選ばせない。作成時にサーバーが職種から決める（resolveCategory）。
  // API で明示された場合だけ、その職種IDの形式を確認する（存在の確認はサーバー）
  const categoryId = b.category_id == null || b.category_id === "" ? "" : String(b.category_id);
  if (categoryId && !/^\d+$/.test(categoryId)) fail("category_id", "求人分析の職種が正しくありません");
  out.category_id = categoryId || null;
  if (errors.length) throw vacancyError(400, errors.join("\n"), { code: "invalid", fields: errors, field_errors: fieldErrors });
  return out;
}
const LABELS = { title: "管理用タイトル", department: "部署", job_type: "職種", location: "勤務地・拠点", creator_name: "作成者" };
export const VACANCY_FIELDS = ["title", "department", "job_type", "recruit_class", "location", "registered_on", "creator_name", "category_id"];
// 編集前後の違い（履歴用）
export function vacancyDiff(before, after) {
  const out = { before: {}, after: {} };
  for (const k of VACANCY_FIELDS) {
    const a = before?.[k] == null ? null : String(before[k]);
    const b = after?.[k] == null ? null : String(after[k]);
    if (a !== b) { out.before[k] = a; out.after[k] = b; }
  }
  return Object.keys(out.after).length ? out : null;
}

// ---------- 社内管理番号（表示・検索用の固定の識別子。DB内部のIDとは別） ----------
// 募集案件：部署名の先頭の1文字＋登録年の下2桁＋連番（最低3桁。999件を超えたら4桁以上）例：2026年 省26001
//   連番は「接頭文字＋年」ごとに001から。年は登録日の西暦年（会計年度ではない）。同じ接頭文字の部署は同じ年の連番を共有する
// 掲載回：募集案件の番号＋英字（A〜Z の次は AA, AB…）例：省26001-B。媒体が違っても同じ募集案件の中で連番
// * 一度付けた番号は変更・再利用しない（部署名・登録日の変更、募集終了、掲載回の所属の訂正でも変えない）
// * Indeed の URL の求人ID（jk）・CSVの参照番号とは別の番号
// 接頭文字：部署名（NFKC）の最初の文字・数字（記号・括弧・空白は飛ばす）。英字は大文字
export function codePrefixOf(department) {
  for (const ch of Array.from(nfkc(department))) {
    if (/[\p{L}\p{N}]/u.test(ch)) return ch.toUpperCase();
  }
  return "";
}
// 登録日（YYYY-MM-DD）の西暦年の下2桁（0〜99）
export const codeYearOf = registeredOn => Number(String(registeredOn).slice(0, 4)) % 100;
export const VACANCY_DATE_MIN = "2000-01-01";
export const VACANCY_DATE_MAX = "2099-12-31";
export const vacancyCode = (prefix, year, seq) => `${prefix}${String(year).padStart(2, "0")}${String(seq).padStart(3, "0")}`;
// 1→A, 26→Z, 27→AA, 28→AB, 702→ZZ, 703→AAA（26進の「0」を持たない表記）
export function postingLetters(n) {
  let k = Number(n);
  if (!Number.isInteger(k) || k < 1) throw new RangeError("掲載回の連番が正しくありません");
  let s = "";
  while (k > 0) { k -= 1; s = String.fromCharCode(65 + (k % 26)) + s; k = Math.floor(k / 26); }
  return s;
}
export const postingCode = (vacancyCodeValue, seq) => `${vacancyCodeValue}-${postingLetters(seq)}`;
// 次の連番（既存の最大＋1。欠番は埋めない＝終了・アーカイブした番号も再利用しない）
export const nextCodeSeq = (rows, match) => rows.filter(match).reduce((max, r) => Math.max(max, Number(r.code_seq ?? r.seq) || 0), 0) + 1;
// 検索用：番号・タイトル等の文字列に、入力した語がすべて含まれるか（NFKC・大文字小文字・空白を無視）
export function matchesQuery(query, values = []) {
  const words = nfkc(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = values.filter(x => x != null && x !== "").map(x => nfkc(String(x)).toLowerCase().replace(/\s/g, "")).join("\n");
  return words.every(w => hay.includes(w));
}

// ---------- 求人分析の職種（旧・職種別分析の集計先） ----------
// 新しい募集案件の、旧・職種別分析の集計先（旧職種マスタ job_marketing_categories）を、入力した職種から決める（利用者には選ばせない）。
// 推測では決めない：職種名が旧職種マスタの職種名と同じ場合だけ、その職種を使う（拠点付きの「CADオペ（ときがわ）」は、職種に「CADオペ（ときがわ）」と入力した場合だけ）。
//   1. 前後の空白を除いて完全に同じ名前の職種があれば、その職種（募集停止中でも同じ職種として扱う。再開はしない）
//   2. 全角・半角（NFKC）と空白の違いだけの同じ名前が1件あれば、その職種
//   3. 同じ名前とみなす職種が複数あれば決めない（ambiguous。職種の管理で名前を整理してもらう）
//   4. 無ければ、入力した職種名のまま新しい職種として追加する（勤務地・似た名前・別の職種には紐づけない）
// 戻り値 { id, create, ambiguous, reason }
const categoryKey = name => nfkc(name).replace(/\s+/g, " ");
export function resolveCategory({ job_type } = {}, categories = []) {
  const raw = text(job_type);
  const exact = categories.filter(c => text(c.name) === raw);
  if (exact.length === 1) return { id: String(exact[0].id), create: null, ambiguous: null, reason: "職種名が一致" };
  const same = categories.filter(c => categoryKey(c.name) === categoryKey(raw));
  if (same.length === 1) return { id: String(same[0].id), create: null, ambiguous: null, reason: "職種名が一致（全角・半角の違い）" };
  if (same.length > 1) return { id: null, create: null, ambiguous: same.map(c => c.name), reason: "同じ名前とみなす職種が複数あります" };
  return { id: null, create: raw.replace(/\s+/g, " "), ambiguous: null, reason: "旧職種マスタに同じ名前の職種が無いため、新しい職種として追加" };
}

// ---------- 勤務地の候補 ----------
// 入力した表記はそのまま保存する（別の表記に置き換えない）。候補の照合だけ NFKC・大文字小文字・空白を無視する
const squash = value => nfkc(value).toLowerCase().replace(/\s/g, "");
export function locationSuggestions(input, names = [], limit = 8) {
  const key = squash(input);
  const list = [...new Set(names.map(n => text(n)).filter(Boolean))];
  if (!key) return list.slice(0, limit);
  const starts = list.filter(n => squash(n).startsWith(key));
  const contains = list.filter(n => !squash(n).startsWith(key) && squash(n).includes(key));
  return [...starts, ...contains].slice(0, limit);
}
// 登録済みに同じ表記（前後の空白を除いて完全一致）が無ければ新しい候補
export const isNewLocation = (value, names = []) => Boolean(text(value)) && !names.some(n => text(n) === text(value));

// ---------- 掲載回の状態（NKS内部） ----------
export const POSTING_STATUS = { public: "掲載中", private: "非公開", ended: "終了・アーカイブ" };
export const postingStatusLabel = v => POSTING_STATUS[v] || "要設定";
export const isOpenPosting = v => v !== "ended";

// 掲載回の現在の所属。links: 所属の履歴（全件）→ Map(posting_id → { vacancy_id, seq, id })
export function currentVacancyOf(links = []) {
  const map = new Map();
  for (const l of links) {
    const key = String(l.posting_id);
    const prev = map.get(key);
    if (!prev || Number(l.seq) > Number(prev.seq)) map.set(key, l);
  }
  const out = new Map();
  for (const [k, l] of map) out.set(k, { vacancy_id: l.vacancy_id == null ? null : String(l.vacancy_id), seq: Number(l.seq), id: String(l.id) });
  return out;
}

// 旧掲載と新しい掲載の関係
export const SUCCESSION_MODES = { replace: "旧掲載を終了して新しく掲載", parallel: "旧掲載を続けて同時に掲載" };

// 新しい掲載回の関係の指定。open: 現在の未終了の掲載回（id の配列）
export function validateRelation(raw, open = []) {
  const r = raw && typeof raw === "object" ? raw : {};
  if (!open.length) return { mode: null, old_posting_ids: [], reason: null };
  if (!Object.hasOwn(SUCCESSION_MODES, r.mode)) throw vacancyError(400, "旧掲載の扱い（A：終了して新しく掲載／B：続けて同時に掲載）を選択してください", { code: "relation_required" });
  const ids = Array.isArray(r.old_posting_ids) ? [...new Set(r.old_posting_ids.map(String))] : [];
  if (ids.some(id => !open.includes(id))) throw vacancyError(409, "選択した旧掲載は既に終了しているか、この募集案件の掲載回ではありません。画面を読み込み直してください", { code: "stale" });
  if (r.mode === "replace") {
    if (!ids.length) throw vacancyError(400, "終了する旧掲載を選択してください", { code: "relation_required" });
    if (r.confirm_end !== true) throw vacancyError(400, "旧掲載をNKS内部で終了してよいか確認してください（外部媒体の掲載は停止しません）", { code: "confirm_required" });
  }
  const reason = text(r.reason);
  if (reason.length > VACANCY_LIMITS.reason) throw vacancyError(400, `理由は${VACANCY_LIMITS.reason}文字以内で入力してください`);
  // 同時掲載で旧掲載を選ばない場合は、未終了の掲載回すべてと同時掲載
  return { mode: r.mode, old_posting_ids: ids.length ? ids : r.mode === "parallel" ? open : [], reason: reason || null };
}

// ---------- 求人文章の貼り付けからの抽出 ----------
// 見出し（ラベル）の行、または「見出し：値」の形を探して項目に振り分ける。本文は貼り付けた全文（改行・箇条書きを保持）。
// 見つからない項目は空のまま（推測で埋めない）
const LABEL_PATTERNS = [
  ["salary", /^(給与|給料|賃金|月給|時給|年収|基本給|給与・待遇)$/],
  ["work_hours", /^(勤務時間|就業時間|勤務時間・曜日|勤務時間帯)$/],
  ["holidays", /^(休日|休暇|休日・休暇|休日休暇|休日・休暇・休業)$/],
  ["location", /^(勤務地|勤務先|就業場所|勤務場所|勤務地・アクセス)$/],
  ["employment_type", /^(雇用形態|求人タイプ|雇用期間)$/],
  ["contact_person", /^(担当者|採用担当|採用担当者|求人担当者|お問い合わせ|連絡先担当)$/],
  ["other_conditions", /^(待遇|福利厚生|待遇・福利厚生|応募資格|必要な資格|歓迎|その他|備考|加入保険|手当)$/],
  ["description", /^(仕事内容|業務内容|職務内容|仕事の内容|求人詳細|募集要項)$/],
];
const labelOf = line => {
  const head = nfkc(line).replace(/[【】■◆●▼\[\]]/g, "").replace(/[:：]$/, "").trim();
  return LABEL_PATTERNS.find(([, re]) => re.test(head))?.[0] || null;
};
export const PARSE_FIELDS = ["title", "body", "salary", "work_hours", "holidays", "other_conditions", "contact_person", "location", "employment_type"];
export function parseJobText(raw) {
  const all = String(raw ?? "").replace(/\r\n?/g, "\n");
  const lines = all.split("\n");
  const found = {};
  const add = (key, value) => {
    const v = value.replace(/\n{3,}/g, "\n\n").trim();
    if (!v) return;
    found[key] = found[key] ? `${found[key]}\n${v}` : v;
  };
  let current = null;
  let buf = [];
  const flush = () => { if (current) add(current, buf.join("\n")); buf = []; };
  for (const line of lines) {
    const inline = nfkc(line).match(/^[【■◆●▼\[]?\s*([^:：】\]]{1,12})\s*[】\]]?\s*[:：]\s*(.+)$/);
    const inlineKey = inline ? labelOf(inline[1]) : null;
    const key = labelOf(line);
    if (key) { flush(); current = key; continue; }
    if (inlineKey) { flush(); current = inlineKey; buf.push(line.slice(line.search(/[:：]/) + 1).trim()); continue; }
    if (current) buf.push(line);
  }
  flush();
  const firstLine = lines.map(l => l.trim()).find(Boolean) || "";
  const fields = {
    // 1行目が見出しでなく短い場合だけ求人タイトルの候補にする
    title: firstLine && !labelOf(firstLine) && firstLine.length <= 120 ? firstLine : "",
    body: all.trim(),
    salary: found.salary || "", work_hours: found.work_hours || "", holidays: found.holidays || "",
    other_conditions: found.other_conditions || "", contact_person: (found.contact_person || "").split("\n")[0].slice(0, 100),
    location: (found.location || "").split("\n")[0].slice(0, 200), employment_type: (found.employment_type || "").split("\n")[0].slice(0, 50),
  };
  return { fields, found: PARSE_FIELDS.filter(k => Boolean(fields[k])) };
}

// ---------- 公開ページの求人データ（schema.org JobPosting の JSON-LD）からの抽出 ----------
const decodeEntities = s => String(s).replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
// HTML の本文を改行・箇条書きを保った文章にする
export function htmlToText(html) {
  return decodeEntities(String(html ?? "")
    .replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\n・").replace(/<\/\s*li\s*>/gi, "").replace(/<\/\s*(p|div|ul|ol|h\d|tr)\s*>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function salaryText(s) {
  if (!s || typeof s !== "object") return typeof s === "string" ? s : "";
  const v = s.value && typeof s.value === "object" ? s.value : s;
  const unit = { HOUR: "時給", DAY: "日給", WEEK: "週給", MONTH: "月給", YEAR: "年収" }[String(v.unitText || "").toUpperCase()] || "";
  const fmt = n => n == null || n === "" ? "" : Number(n).toLocaleString("ja-JP");
  const range = v.minValue != null || v.maxValue != null ? `${fmt(v.minValue)}${v.maxValue != null ? "〜" + fmt(v.maxValue) : "〜"}` : fmt(v.value);
  return range ? `${unit}${range}${s.currency === "JPY" || !s.currency ? "円" : " " + s.currency}` : "";
}
export function extractJobPosting(html) {
  const blocks = [...String(html ?? "").matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  const items = [];
  for (const b of blocks) {
    try {
      const data = JSON.parse(b.trim());
      const walk = x => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") { if (x["@graph"]) walk(x["@graph"]); items.push(x); } };
      walk(data);
    } catch { /* 壊れたJSON-LDは無視 */ }
  }
  const jp = items.find(x => [].concat(x["@type"] || []).includes("JobPosting"));
  if (!jp) return { fields: {}, found: [] };
  const loc = [].concat(jp.jobLocation || [])[0]?.address;
  const address = loc && typeof loc === "object" ? [loc.addressRegion, loc.addressLocality, loc.streetAddress].filter(Boolean).join("") : typeof loc === "string" ? loc : "";
  const emp = [].concat(jp.employmentType || []).map(e => ({ FULL_TIME: "正社員", PART_TIME: "パート・アルバイト", CONTRACTOR: "業務委託", TEMPORARY: "派遣・契約", INTERN: "インターン" }[String(e).toUpperCase()] || String(e))).join("・");
  const fields = {
    title: text(jp.title).slice(0, 200), body: htmlToText(jp.description).slice(0, 20000), salary: salaryText(jp.baseSalary).slice(0, 1000),
    work_hours: text(jp.workHours).slice(0, 1000), holidays: "", other_conditions: text(jp.jobBenefits ? htmlToText(jp.jobBenefits) : "").slice(0, 4000),
    contact_person: "", location: address.slice(0, 200), employment_type: emp.slice(0, 50),
  };
  return { fields, found: PARSE_FIELDS.filter(k => Boolean(fields[k])) };
}

// 自動取得しない媒体（利用規約・robots.txt で求人ページの自動取得が許可されていない）。文章の貼り付けで抽出する
export const NO_FETCH_HOSTS = [/(^|\.)indeed\.(com|jp)$/i, /(^|\.)indeed\.[a-z.]+$/i];
export function fetchPolicy(url, allowedHosts = []) {
  let u;
  try { u = new URL(String(url)); } catch { return { ok: false, code: "url_invalid", message: "URLが正しくありません" }; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return { ok: false, code: "url_invalid", message: "http:// または https:// のURLを入力してください" };
  if (NO_FETCH_HOSTS.some(re => re.test(u.hostname)))
    return { ok: false, code: "not_allowed", message: "Indeed の求人ページは自動取得できません（robots.txt・利用規約で自動取得が許可されていません）。求人ページを開いて文章をコピーし、「文章を貼り付けて抽出」を使ってください" };
  const allowed = allowedHosts.map(h => String(h).toLowerCase().trim()).filter(Boolean);
  if (!allowed.some(h => u.hostname.toLowerCase() === h || u.hostname.toLowerCase().endsWith("." + h)))
    return { ok: false, code: "not_allowed", message: "この媒体（サイト）は自動取得の対象として登録されていません（利用規約の確認が済んだサイトだけ取得します）。求人の文章を貼り付けて抽出してください" };
  return { ok: true, url: u.toString(), host: u.hostname.toLowerCase() };
}
// robots.txt の判定（User-agent: * と指定のエージェントの Disallow / Allow。最長一致）
export function robotsAllows(robotsTxt, path, agent = "nks-recruit-manager") {
  const groups = [];
  let cur = null;
  for (const raw of String(robotsTxt ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase(); const v = m[2].trim();
    if (k === "user-agent") { if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); }
    else if ((k === "disallow" || k === "allow") && cur) cur.rules.push({ allow: k === "allow", path: v });
  }
  const mine = groups.filter(g => g.agents.some(a => a !== "*" && agent.toLowerCase().includes(a)));
  const rules = (mine.length ? mine : groups.filter(g => g.agents.includes("*"))).flatMap(g => g.rules).filter(r => r.path);
  let best = null;
  for (const r of rules) {
    const re = new RegExp("^" + r.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

// ---------- CSV取込のエラーコード ----------
// code: サーバー・画面の判定コード → 利用者向けのコード・原因・対処・管理者の確認項目
export const CSV_ERRORS = {
  "CSV-E001": { title: "同じCSVを取込済み", cause: "同じ内容のファイル（同じ識別値）が既に取り込まれ、その実績が有効です。", action: "取込履歴を確認してください。修正する場合は、登録済みの実績を取消してから取り込んでください。", admin: "取込記録（job_marketing_imports）の file_hash と、その取込の有効な実績" },
  "CSV-E002": { title: "同じ掲載回・同じ期間の有効な実績あり", cause: "登録先の掲載回に、同じ集計期間の有効な実績が既にあります（二重計上になるため、そのままは登録できません）。", action: "既存の実績を置き換えるか、取込を中止してください。", admin: "重なる実績のID・期間・取込記録" },
  "CSV-E003": { title: "期間の重複", cause: "登録先の掲載回（または掲載回を特定しない職種全体の記録）に、期間の一部が重なる有効な実績があります。", action: "旧実績を置き換えるか、重複を承知で理由を入力して登録してください（重なる期間は合算しません）。", admin: "重なる実績のID・重なる日付" },
  "CSV-E004": { title: "求人IDの不一致", cause: "CSVの参照番号（求人ID）と、選択した掲載回の求人IDが一致しません。求人IDが変わった掲載は別の掲載回です。", action: "参照番号が一致する掲載回を選ぶか、「新しい掲載回として登録」を選んでください。", admin: "CSVの参照番号、選択した掲載回のID・external_key" },
  "CSV-E005": { title: "募集案件の不一致", cause: "参照番号が一致する掲載回は、選択した募集案件とは別の募集案件（または別の職種）に属しています。", action: "登録先の募集案件を確認してください。所属が誤っている場合は、移行画面で掲載回の所属を訂正してから取り込んでください。", admin: "掲載回の所属の履歴（job_vacancy_posting_links）・求人原稿の職種" },
  "CSV-E006": { title: "媒体の不一致", cause: "CSVの媒体と、選択した掲載回の媒体が違います。", action: "同じ媒体の掲載回を選んでください。", admin: "CSVの形式・掲載回の媒体" },
  "CSV-E007": { title: "取消済みの実績の再登録", cause: "同じ掲載回・同じ期間の実績は、以前に取消されています。", action: "取消の理由を確認し、再登録してよい場合は「取消済みの再登録を確認しました」を選んでください。", admin: "取消された実績のID・取消の理由と日時" },
  "CSV-E008": { title: "終了済みの掲載回", cause: "登録先の掲載回はNKS内部で終了・アーカイブ済みで、集計期間が終了日より後です。", action: "掲載回を確認してください。再掲載の実績であれば新しい掲載回として登録するか、掲載回を再開してください。", admin: "掲載回の状態の履歴（終了日）" },
  "CSV-E009": { title: "期間の不整合", cause: "集計期間が確認されていないか、ファイル名の期間・掲載開始日と合いません。", action: "集計期間を確認してください（作成日・最終更新日は集計期間ではありません）。", admin: "ファイル名から読み取った期間・入力した期間・掲載開始日" },
  "CSV-E010": { title: "求人IDの重複", cause: "同じ求人IDが、この取込の中で別々の登録先に割り当てられているか、既に別の掲載回で使われています。", action: "同じ求人IDは1つの掲載回にだけ登録してください。", admin: "求人原稿の media・external_key の一意制約" },
  "CSV-E011": { title: "CSV形式が不明", cause: "対応している形式（Indeed の JobsCampaigns・EngagementSummary、旧管理表）として読み取れません。", action: "Indeed からダウンロードした元のCSVか、旧管理表のCSVを選んでください。", admin: "判定した形式・見出し行" },
  "CSV-E012": { title: "同時取込の競合", cause: "他の画面の取込・修正と同時に保存されたため、判定の前提が変わりました。", action: "画面を読み込み直して、もう一度確認してから取り込んでください。", admin: "同じ時刻の取込記録・置き換え対象の状態" },
  // 追加（第6弾の再設計で必要になった判定）
  "CSV-E013": { title: "旧掲載の扱いが未確定", cause: "募集案件に新しい掲載回を追加するときの、旧掲載の扱い（A：終了して新しく掲載／B：同時に掲載）が選ばれていないか、1回の取込で同じ募集案件に新しい掲載回を2件以上追加しようとしています。", action: "旧掲載の扱いを選んでください。同じ募集案件に複数の新しい掲載回を追加する場合は、1件ずつ取り込んでください。", admin: "募集案件の未終了の掲載回・この取込の新しい掲載回" },
};
const CODE_MAP = {
  duplicate_file: "CSV-E001", same_period: "CSV-E002", overlap: "CSV-E003", overlap_reason: "CSV-E003", replace_unrelated: "CSV-E003", scope_unconfirmed: "CSV-E003",
  posting_mismatch: "CSV-E004", posting_category: "CSV-E005", vacancy_mismatch: "CSV-E005", media_mismatch: "CSV-E006", voided_reregister: "CSV-E007",
  posting_ended: "CSV-E008", period: "CSV-E009", period_unconfirmed: "CSV-E009", posting_duplicate: "CSV-E010", format: "CSV-E011",
  stale: "CSV-E012", replace_twice: "CSV-E012", concurrent: "CSV-E012", relation_required: "CSV-E013", confirm_required: "CSV-E013",
};
export const csvCodeOf = code => CODE_MAP[code] || null;
// 問題（サーバーの problems の1件）→ 画面表示用（コード・原因・対処・管理者向けの詳細）
export function csvErrorOf(problem) {
  const code = problem?.csv_code || csvCodeOf(problem?.code);
  const info = code ? CSV_ERRORS[code] : null;
  const ids = [
    ...(problem?.conflicts || []).map(c => `実績#${c.id}（${c.period_start}〜${c.period_end}）`),
    ...(problem?.related || []).map(String),
  ];
  return { code, title: info?.title || "登録できません", message: problem?.message || "", cause: info?.cause || "", action: info?.action || "", admin: info?.admin || "", details: ids };
}

// ---------- 掲載回単位の月別集計（募集案件・媒体・掲載回） ----------
// records: 有効な実績（activeRecords 済み）。postingIds: 対象の掲載回（求人原稿）ID。media: 指定時はその媒体だけ
// 同じ掲載回の同じ日に2件以上あれば重複として合算しない（既存の職種別の集計と同じ規則）。月をまたぐ月間合計は計上しない（按分しない）
export function scopeAggregate(records, { postingIds, media = null, month, asOf, planAt }) {
  const ids = new Set((postingIds || []).map(String));
  const range = monthRange(month);
  const lastExpected = asOf && asOf < range.end ? asOf : range.end;
  const future = Boolean(asOf) && range.start > asOf;
  const parts = [];
  const spanning = [];
  for (const r of records) {
    if (r.posting_id == null || !ids.has(String(r.posting_id)) || (media && r.media !== media)) continue;
    if (r.period_end < range.start || r.period_start > range.end) continue;
    if (Array.isArray(r.daily) && r.daily.length) {
      const rows = r.daily.filter(d => d.date >= range.start && d.date <= range.end);
      if (rows.length) parts.push({ record: r, dates: rows.map(d => d.date), rows });
    } else if (r.period_start >= range.start && r.period_end <= range.end) {
      parts.push({ record: r, dates: eachDay(r.period_start, r.period_end), rows: null });
    } else spanning.push(r);
  }
  const seen = new Map();
  const overlapDates = new Set();
  for (const p of parts) {
    const key = String(p.record.posting_id);
    for (const date of p.dates) {
      const keys = seen.get(date) || new Set();
      if (keys.has(key)) overlapDates.add(date);
      keys.add(key);
      seen.set(date, keys);
    }
  }
  const covered = [...seen.keys()].sort();
  const coveredSet = new Set(covered);
  const missing = future ? [] : eachDay(range.start, lastExpected).filter(d => !coveredSet.has(d));
  const overlap = overlapDates.size > 0;
  const totals = {};
  for (const key of [...METRICS, "cost"]) {
    if (!parts.length || overlap) { totals[key] = null; continue; }
    let sum = 0;
    for (const p of parts) {
      const value = p.rows ? (key === "cost" && p.rows.every(d => d.cost == null) ? null : sumDaily(p.rows, key)) : p.record[key];
      if (value == null) { sum = null; break; }
      sum += value;
    }
    totals[key] = sum == null ? null : key === "cost" ? Math.round(sum * 100) / 100 : sum;
  }
  // 掲載種別：日別の値がある記録だけ日ごとに判定。月間合計の記録は、月の途中で履歴の切替があれば「混在」（内訳を作らない）
  const planTypes = [...new Set(parts.flatMap(p => p.dates.map(d => dayPlan(planAt, p.record, d))))];
  const status = !parts.length ? "empty" : overlap ? "overlap" : "ok";
  return {
    month, status, totals, rates: rates(totals), days_in_month: range.days, covered_days: covered.length, missing_dates: missing,
    in_progress: Boolean(asOf) && !future && range.end > asOf, future,
    // 月をまたぐ月間合計（按分しないため計上できない記録）がある月は、丸ごとの月として扱わない
    // 実績のある掲載回ごとに、全日の実績が揃っている場合だけ丸ごとの月（ある掲載回だけ欠ける月を丸ごとの月にしない）
    complete: status === "ok" && missing.length === 0 && spanning.length === 0 && !(Boolean(asOf) && range.end > asOf)
      && [...new Set(parts.map(p => String(p.record.posting_id)))].every(pid => new Set(parts.filter(p => String(p.record.posting_id) === pid).flatMap(p => p.dates)).size === range.days),
    plan: planTypes.length === 0 ? null : planTypes.length === 1 ? planTypes[0] : "mixed",
    record_ids: parts.map(p => String(p.record.id)), postings: new Set(parts.map(p => String(p.record.posting_id))).size,
    // 月間合計（日別の値が無い）の記録を含む月。途中に変更があれば「変更を含む月」（内訳を作らない）
    has_monthly: parts.some(p => !p.rows), spanning: spanning.map(r => String(r.id)), overlap_dates: [...overlapDates].sort(),
  };
}
export function scopeSeries(records, { postingIds, media = null, endMonth, count = 12, asOf, planAt }) {
  return Array.from({ length: count }, (_, i) => scopeAggregate(records, { postingIds, media, month: shiftMonth(endMonth, i - count + 1), asOf, planAt }));
}

// ---------- グラフの縦線（掲載開始・終了、原稿変更、無料／有料の切替） ----------
export const MARKER_KINDS = { start: "掲載開始", end: "掲載終了", private: "非公開", revision: "原稿変更", paid: "有料へ切替", free: "無料へ切替" };
// visibility: 状態の履歴、revisions: 版（created_at は登録日時）、planEvents: 掲載状態の履歴（planEventStates 済み）
export function eventMarkers({ postingIds, visibility = [], revisions = [], planEvents = [], postings = [] }) {
  const ids = new Set((postingIds || []).map(String));
  const out = [];
  for (const v of visibility) {
    if (!ids.has(String(v.posting_id))) continue;
    const kind = v.visibility === "public" ? "start" : v.visibility === "ended" ? "end" : "private";
    out.push({ date: v.effective_date, kind, posting_id: String(v.posting_id), label: MARKER_KINDS[kind] });
  }
  for (const r of revisions) {
    if (!ids.has(String(r.posting_id)) || Number(r.revision_no) < 2) continue;
    out.push({ date: String(r.created_at || "").slice(0, 10), kind: "revision", posting_id: String(r.posting_id), label: `原稿変更（第${r.revision_no}版）`, revision_no: Number(r.revision_no), note: r.change_summary || null });
  }
  // 無料／有料の切替：その掲載回に適用される履歴（掲載回ごと・職種全体）の状態が変わった日
  const cats = new Map(postings.filter(p => ids.has(String(p.id))).map(p => [String(p.id), String(p.category_id)]));
  for (const pid of ids) {
    const cat = cats.get(pid);
    const list = planEvents.filter(e => e.kind !== "void" && e.state !== "voided" && String(e.category_id) === cat && (e.posting_id == null || String(e.posting_id) === pid))
      .slice().sort((a, b) => a.effective_date.localeCompare(b.effective_date) || Number(a.id) - Number(b.id));
    let prev = null;
    for (const e of list) {
      if ((e.status === "paid" || e.status === "free") && e.status !== prev) out.push({ date: e.effective_date, kind: e.status, posting_id: pid, label: MARKER_KINDS[e.status] });
      prev = e.status;
    }
  }
  return out.filter(m => isDate(m.date)).sort((a, b) => a.date.localeCompare(b.date));
}
// その月の途中（1日以外）にある変更（原稿変更・無料／有料の切替・掲載の開始／終了）。月間合計の月は「変更を含む月」
export function changesInMonth(markers, month) {
  const range = monthRange(month);
  return markers.filter(m => m.date > range.start && m.date <= range.end);
}

// 原稿変更の前後比較の基準月：変更のない丸ごとの月（全日の実績があり、月の途中の変更が無い月）のうち、
// 変更日の月より前で最も新しい月と、後で最も古い月。どちらかが無ければ比較しない
export function revisionComparison(series, markers, changeDate) {
  const changeMonth = monthOf(changeDate);
  const clean = series.filter(s => s.complete && s.status === "ok" && changesInMonth(markers, s.month).length === 0);
  const before = clean.filter(s => s.month < changeMonth).at(-1) || null;
  // 変更日が1日なら、その月から変更後
  const after = clean.find(s => s.month > changeMonth || (s.month === changeMonth && changeDate === monthRange(changeMonth).start)) || null;
  return before && after ? { before, after } : null;
}

// ---------- 移行画面：既存の求人原稿の所属先の候補 ----------
// 推測では確定しない（候補の表示と理由だけ）。posting: { title, category_id, csv_location, location }
export function vacancyCandidates(posting, vacancies = []) {
  const loc = squash(posting?.csv_location || posting?.location || "");
  const title = squash(posting?.title || "");
  return vacancies.map(v => {
    const reasons = [];
    let score = 0;
    const vloc = squash(v.location || "");
    if (loc && vloc && (loc.includes(vloc) || vloc.includes(loc))) { score += 3; reasons.push("勤務地が一致（CSVの勤務地）"); }
    if (String(v.category_id) === String(posting?.category_id)) { score += 1; reasons.push("旧職種が同じ"); }
    const jt = squash(v.job_type || "");
    if (jt && title.includes(jt)) { score += 1; reasons.push("求人タイトルに職種名を含む"); }
    return { vacancy_id: String(v.id), score, reasons };
  }).filter(c => c.score > 0).sort((a, b) => b.score - a.score || Number(a.vacancy_id) - Number(b.vacancy_id));
}
