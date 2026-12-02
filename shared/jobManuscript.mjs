// 求人URL・求人原稿（全文の貼り付け）の解析（第6弾・追補）。画面とAPIの両方で使う純粋な関数だけ。
//
// * 求人URL：媒体と、URLに含まれる求人ID（Indeed の jk など）だけを読み取る。ページの取得はしない（Indeed の自動取得はしない）。
//   URLの文字列だけでは求人タイトルは分からないため、タイトルは推測しない。
// * 求人原稿：見出し（給与・勤務時間・休日など）から項目に振り分ける。原稿全文（body）は貼り付けたまま別に保存する（解析の成否に関係なく失わない）。
//   見つからない項目は空のまま（推測で埋めない）。矛盾・曖昧な記載は値を作らず「要確認」の理由を返す。
// * 解析を繰り返したとき、人事担当者が手入力・修正した項目は上書きしない（mergeParsed）。
const nfkc = s => String(s ?? "").normalize("NFKC");
const clean = s => String(s ?? "").replace(/\r\n?/g, "\n");

// ---------- 求人URL ----------
const INDEED_HOST = /(^|\.)indeed\.[a-z.]+$/i;
const INDEED_JK = /^[0-9a-f]{16}$/i;
const MEDIA_HOSTS = [
  [INDEED_HOST, "Indeed"],
  [/(^|\.)hellowork\.mhlw\.go\.jp$/i, "ハローワーク"],
  [/(^|\.)airwork\.net$/i, "AirWORK"],
  [/(^|\.)en-gage\.net$/i, "engage"],
];
export const isIndeedUrl = url => { try { return INDEED_HOST.test(new URL(String(url).trim()).hostname); } catch { return false; } };

// 戻り値：{ ok, url（入力のまま。前後の空白だけ除く）, media, media_job_id, notes[] }
export function parseJobUrl(raw) {
  const url = String(raw ?? "").trim();
  if (!url) return { ok: false, url: "", media: null, media_job_id: null, notes: [] };
  let u;
  try { u = new URL(url); } catch { return { ok: false, url, media: null, media_job_id: null, notes: ["URLの形式が正しくありません"] }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, url, media: null, media_job_id: null, notes: ["http:// または https:// で始まるURLを入力してください"] };
  const host = u.hostname.toLowerCase();
  const media = MEDIA_HOSTS.find(([re]) => re.test(host))?.[1] || null;
  const notes = [];
  let id = null;
  if (media === "Indeed") {
    const jk = (u.searchParams.get("jk") || "").trim();
    const vjk = (u.searchParams.get("vjk") || "").trim();
    // 会社ページの求人URL（/cmp/会社名/jobs/タイトル-16桁）・求人ページ（/viewjob/16桁）の形
    let path = "";
    try { path = decodeURIComponent(u.pathname); } catch { path = u.pathname; }
    const inPath = (path.match(/(?:^|[-/])([0-9a-f]{16})\/?$/i) || [])[1] || "";
    const found = [jk, vjk, inPath].filter(x => INDEED_JK.test(x)).map(x => x.toLowerCase());
    const distinct = [...new Set(found)];
    if (distinct.length) id = distinct[0];
    if (distinct.length > 1) notes.push(`URLに複数の求人IDがあります（${distinct.join("、")}）。jk の値を使いました。求人ページで確認してください`);
    if ((jk && !INDEED_JK.test(jk)) || (vjk && !INDEED_JK.test(vjk))) notes.push("URLの求人ID（jk）の形式が想定と違います（16桁の英数字ではありません）");
    if (!id) notes.push("このURLには求人ID（jk）が含まれていません（検索結果・広告のリンクの可能性があります）。求人ページを開いたときのURLを貼り付けてください");
  }
  return { ok: true, url, media, media_job_id: id, notes };
}

// ---------- 求人原稿 ----------
// 保存する項目（REVISION_FIELDS のキー）。title は原稿にタイトルが含まれる場合だけ
export const MANUSCRIPT_FIELDS = ["title", "employment_type", "job_description", "salary", "fixed_overtime", "work_hours", "break_time", "holidays",
  "location", "requirements", "benefits", "other_conditions", "contact_person"];
export const MANUSCRIPT_LIMITS = { title: 200, employment_type: 50, job_description: 8000, salary: 1000, fixed_overtime: 1000, work_hours: 1000, break_time: 200,
  holidays: 1000, location: 200, requirements: 4000, benefits: 4000, other_conditions: 4000, contact_person: 100 };

// 見出しの表記（記号・絵文字・コロンを除いて完全一致）。"_skip" は Indeed の画面の区切り（項目ではない）
const SECTIONS = [
  ["title", ["求人タイトル", "求人名", "求人の名称", "タイトル"]],
  ["employment_type", ["雇用形態", "求人タイプ", "雇用区分", "雇用の形態", "雇用形態・契約期間", "雇用形態・雇用期間"]],
  ["job_description", ["仕事内容", "業務内容", "職務内容", "仕事の内容", "お仕事内容", "具体的な仕事内容", "業務の内容", "求人内容", "仕事内容・アピールポイント",
    "アピールポイント", "この仕事の魅力", "仕事の魅力", "PRポイント", "職種・仕事内容", "募集職種"]],
  ["salary", ["給与", "給料", "賃金", "給与・報酬", "給与詳細", "給与・待遇", "給与・賞与", "報酬", "月給・給与"]],
  ["work_hours", ["勤務時間", "就業時間", "勤務時間・曜日", "勤務時間帯", "勤務スケジュール", "シフト・勤務時間", "勤務時間・休憩", "勤務時間・休憩時間", "労働時間", "勤務体系"]],
  ["holidays", ["休日", "休暇", "休日・休暇", "休日休暇", "休日・休暇・休業", "休日休暇制度", "休日・休暇制度", "年間休日"]],
  ["location", ["勤務地", "勤務先", "就業場所", "勤務場所", "勤務地・アクセス", "アクセス", "勤務地住所", "勤務地の住所", "勤務地・交通", "交通"]],
  ["requirements", ["応募資格", "応募条件", "求める人材", "必要な資格", "必須条件", "資格", "歓迎", "歓迎条件", "歓迎スキル", "求める経験", "応募要件", "対象となる方",
    "こんな方を歓迎", "こんな方を歓迎します", "必要な経験・資格", "経験・資格", "求めるスキル", "必須スキル", "応募資格・条件", "歓迎する人材", "求める人物像", "必要な経験", "学歴"]],
  ["benefits", ["待遇", "福利厚生", "待遇・福利厚生", "福利厚生・待遇", "待遇・福利", "手当", "諸手当", "加入保険", "社会保険", "保険"]],
  ["contact_person", ["担当者", "採用担当", "採用担当者", "求人担当者", "お問い合わせ", "連絡先", "問い合わせ先", "採用担当窓口", "応募先・担当者"]],
  ["other_conditions", ["その他", "備考", "その他条件", "その他の条件", "選考プロセス", "選考の流れ", "応募方法", "試用期間", "受動喫煙対策", "受動喫煙防止措置", "喫煙",
    "研修", "教育制度", "研修制度", "定年", "契約期間"]],
  ["_skip", ["求人詳細", "求人の詳細", "フルジョブディスクリプション", "仕事の詳細", "募集要項"]],
];
const LABELS = new Map(SECTIONS.flatMap(([key, list]) => list.map(l => [nfkc(l), key])));
const LABEL_ALT = [...LABELS.keys()].sort((a, b) => b.length - a.length).map(l => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
// 見出しの前後の記号（絵文字は \p{Extended_Pictographic}）
const SYMBOLS = "【】■□◆◇●○◎▼▽▲△★☆▶▷►◀・※＜＞<>［］\\[\\]「」『』〔〕（）()|｜=＝~〜_＊*#＃♪♦✓✔✅☑\\u{FE0F}\\s\\-";
const EDGE = new RegExp(`^[${SYMBOLS}\\p{Extended_Pictographic}]+|[${SYMBOLS}\\p{Extended_Pictographic}]+$`, "gu");
// タイトルの前後の飾り（絵文字・星など。括弧は残す）
const DECOR = /^[\s★☆♪◆◇■□●○◎▼▽▲△▶▷►※✓✔✅☑\p{Extended_Pictographic}\u{FE0F}]+|[\s★☆♪◆◇■□●○◎▼▽▲△▶▷►※✓✔✅☑\p{Extended_Pictographic}\u{FE0F}]+$/gu;
const headOf = line => nfkc(line).replace(EDGE, "").replace(/[:：]$/, "").replace(/について$/, "").replace(EDGE, "").trim();
const labelOf = line => {
  const h = headOf(line);
  return h.length && h.length <= 20 ? LABELS.get(h) || null : null;
};
// 「【給与】月給…」「■給与：月給…」「給与：月給…」の形（見出しと値が同じ行）
const INLINE = new RegExp(`^[${SYMBOLS}\\p{Extended_Pictographic}]*(${LABEL_ALT})(?:について)?\\s*(?:[】＞>\\]」』]\\s*[:：]?|[:：])\\s*(.+)$`, "u");
// 改行が無くなった貼り付け：行の途中の「【見出し】」「■見出し」「。見出し：」の前で改行する
const SPLIT_BRACKET = new RegExp(`(?<=\\S)\\s*([【■◆◇●◎▼★☆▶＜<\\[]\\s*(?:${LABEL_ALT})\\s*(?:[】＞>\\]]|[:：]))`, "gu");
const SPLIT_COLON = new RegExp(`(?<=[。！!）)])\\s*((?:${LABEL_ALT})\\s*[:：])`, "gu");

// Indeed の画面の操作ボタン・案内の文言（項目には入れない。原稿全文には残る）
const NOISE = [/^(応募する|今すぐ応募|保存|保存する|求人を保存|求人を報告|報告する|この求人を報告|共有|共有する|閉じる|続きを読む|もっと見る|詳細を見る|新しいタブで開く)$/,
  /^提示されている.*(です|ます)。?$/, /^求人プロフィール/, /^Indeed\s*(で|に|の)/i, /^\d+\s*件のレビュー/, /^(求人を|この求人に)(応募|保存)/, /^&nbsp;$/];
const isNoise = line => { const t = nfkc(line).trim(); return NOISE.some(re => re.test(t)); };
const dedupeKey = line => nfkc(line).replace(/[\s・●■◆◇○◎★☆※✓✔▶►\p{Extended_Pictographic}]/gu, "").replace(/[。．.、,]$/, "");

function joinLines(lines) {
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    const line = raw.replace(/[ \t　]+$/u, "");
    if (!line.trim()) { if (out.length && out[out.length - 1] !== "") out.push(""); continue; }
    if (isNoise(line)) continue;
    const k = dedupeKey(line);
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    out.push(line.trim());
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

// 金額（「26万」「260,000」）を円に
const yen = (n, man) => { const v = Number(String(n).replace(/[,，]/g, "")); return Number.isFinite(v) ? Math.round(man ? v * 10000 : v) : null; };
const fmtYen = n => `${n.toLocaleString("ja-JP")}円`;
function salaryAmounts(textAll) {
  const t = nfkc(textAll);
  const out = [];
  const re = /(月給|月収|基本給|時給|日給|年収|年俸)\s*([\d,]+(?:\.\d+)?)\s*(万)?\s*円?\s*(?:(?:[~〜\-–]|から)\s*(?:([\d,]+(?:\.\d+)?)\s*(万)?\s*円?)?)?/g;
  for (const m of t.matchAll(re)) {
    const unit = m[1] === "月収" || m[1] === "基本給" ? "月給" : m[1] === "年俸" ? "年収" : m[1];
    // 固定残業代の金額の行は給与の金額として比べない
    const before = t.slice(Math.max(0, m.index - 8), m.index);
    if (/固定残業|みなし/.test(before)) continue;
    // 「26〜50万円」は下限も万円
    const min = yen(m[2], m[3] || (m[5] && Number(String(m[2]).replace(/,/g, "")) < 1000 ? m[5] : ""));
    const max = m[4] ? yen(m[4], m[5] || m[3]) : null;
    if (min) out.push({ unit, min, max });
  }
  return out;
}
const minutesOf = s => { const t = nfkc(s); const h = t.match(/(\d+(?:\.\d+)?)\s*時間/); const m = t.match(/(\d+)\s*分/); return (h ? Math.round(Number(h[1]) * 60) : 0) + (m ? Number(m[1]) : 0) || null; };

function breakTimes(textAll) {
  const t = nfkc(textAll);
  const out = [];
  for (const m of t.matchAll(/休憩(?:時間)?\s*[:：]?\s*[(（]?\s*(?:(\d{1,2}:\d{2}\s*[~〜\-–]\s*\d{1,2}:\d{2})|(\d+(?:\.\d+)?\s*時間(?:\s*\d+\s*分)?|\d+\s*分))/g)) {
    out.push(m[1] ? { text: m[1].replace(/\s+/g, ""), minutes: null } : { text: m[2].replace(/\s+/g, ""), minutes: minutesOf(m[2]) });
  }
  return out;
}
function timeRanges(section) {
  const t = nfkc(section).replace(/休憩(?:時間)?\s*[:：]?\s*[(（]?\s*\d{1,2}:\d{2}\s*[~〜\-–]\s*\d{1,2}:\d{2}/g, "");
  return [...t.matchAll(/(\d{1,2})\s*[:時]\s*(\d{2})?\s*分?\s*[~〜\-–]\s*(\d{1,2})\s*[:時]\s*(\d{2})?/g)].map(m => `${Number(m[1])}:${m[2] || "00"}〜${Number(m[3])}:${m[4] || "00"}`);
}
const EMPLOYMENT = /(正社員|契約社員|パート・アルバイト|パート|アルバイト|派遣社員|派遣|業務委託|嘱託社員|嘱託|新卒|インターン|臨時職員)/;

// 原稿全文を項目に振り分ける。戻り値：{ fields, found, review: { key: [理由] }, notes: { key: 補足 } }
export function parseManuscript(raw) {
  const original = clean(raw);
  // 改行の欠落を補う（解析用。保存する全文は original のまま）
  const prepared = original.replace(SPLIT_BRACKET, "\n$1").replace(SPLIT_COLON, "\n$1");
  const lines = prepared.split("\n");
  const sections = new Map();
  const push = (key, line) => { if (!sections.has(key)) sections.set(key, []); sections.get(key).push(line); };
  let current = null;
  let firstContent = null;
  // 同じ項目に入る2つ目以降の見出し（「求める人材」の後の「歓迎」など）と「その他」の見出しは、区別が失われないよう見出しの文字を残す
  const used = new Map();
  const startSection = (key, label) => {
    current = key;
    if (key === "_skip") return;
    const seen = used.get(key) || new Set();
    const hasContent = (sections.get(key) || []).some(l => l.trim());
    push(key, "");
    if ((key === "other_conditions" || hasContent) && !seen.has(label)) push(key, `【${label}】`);
    seen.add(label); used.set(key, seen);
  };
  for (const line of lines) {
    const key = labelOf(line);
    if (key) { startSection(key, headOf(line)); continue; }
    const inline = nfkc(line).match(INLINE);
    const inlineKey = inline ? LABELS.get(nfkc(inline[1])) : null;
    if (inlineKey) {
      startSection(inlineKey, nfkc(inline[1]));
      if (inlineKey !== "_skip") push(inlineKey, line.slice(line.search(/[】＞>\]」』:：]/) + 1).replace(/^\s*[:：]\s*/, "").trim());
      continue;
    }
    if (firstContent == null && line.trim() && !isNoise(line)) firstContent = { line: line.trim(), current };
    if (current && current !== "_skip") push(current, line);
  }
  const sec = key => joinLines(sections.get(key) || []);
  const fields = Object.fromEntries(MANUSCRIPT_FIELDS.map(k => [k, ""]));
  const review = {};
  const notes = {};
  const flag = (key, message) => { (review[key] ||= []).includes(message) || review[key].push(message); };

  for (const key of ["job_description", "salary", "work_hours", "holidays", "location", "requirements", "benefits", "other_conditions"]) fields[key] = sec(key);

  // 求人タイトル：見出し「求人タイトル」→ Indeed のページタイトルの形（「タイトル - 会社名 - 勤務地 - Indeed」）→ 原稿の1行目（見出し・文章でない短い行）
  const titleSec = sec("title").split("\n").find(Boolean);
  const pageTitle = original.split("\n").map(l => l.trim()).find(l => / [-|｜] Indeed(\.com)?\s*$/i.test(nfkc(l)));
  if (titleSec) { fields.title = titleSec; notes.title = "見出し「求人タイトル」から抽出"; }
  else if (pageTitle) { fields.title = pageTitle.split(/\s[-|｜]\s/)[0].trim(); notes.title = "求人ページのタイトルから抽出"; }
  else if (firstContent && firstContent.current == null) {
    const l = firstContent.line.replace(DECOR, "").trim();
    const n = nfkc(l);
    if (l.length >= 2 && l.length <= 80 && !/[。！!？?]/.test(n) && !/^(月給|時給|日給|年収|〒|\d|・)/.test(n) && !/[:：]/.test(n) && !/^(株式会社|有限会社)|(株式会社|有限会社|合同会社)$/.test(n)) {
      fields.title = l; notes.title = "原稿の1行目から抽出";
    }
  }

  // 雇用形態：見出しの値。無い場合は Indeed の見出し行「月給 26万円 ～ 50万円 - 正社員」の形だけ
  // 見出しの後の行のうち、雇用形態の語で始まる短い行だけ（後に続く宣伝文などは入れない）
  const empSec = sec("employment_type").split("\n").filter(l => l && l.length <= 30 && EMPLOYMENT.test(nfkc(l)));
  const empHeader = original.split("\n").map(l => nfkc(l).trim()).map(l => l.match(new RegExp(`\\s[-–ー]\\s*${EMPLOYMENT.source}\\s*$`))?.[1]).filter(Boolean);
  const empValues = [...new Set([...empSec.map(x => x.replace(/^[・●■\s]+/, "").replace(/[。.]$/, "").trim()), ...empHeader])].filter(Boolean);
  if (empValues.length) fields.employment_type = empValues.join("、");
  const empKinds = new Set(empValues.map(x => nfkc(x).match(EMPLOYMENT)?.[1]).filter(Boolean));
  if (empKinds.size > 1) flag("employment_type", `雇用形態の記載が複数あります（${[...empKinds].join("、")}）`);

  // 給与：見出しが無い場合は、金額の書かれた行を集める（要確認）
  if (!fields.salary) {
    const lines = original.split("\n").filter(l => /(月給|時給|日給|年収|年俸)\s*[\d０-９]/.test(nfkc(l)) && !labelOf(l));
    if (lines.length) { fields.salary = joinLines(lines); flag("salary", "「給与」の見出しが無いため、金額の書かれた行を集めました"); }
  }
  // 給与の金額の矛盾（同じ単位で下限・上限が違う）
  const amounts = salaryAmounts(original);
  for (const unit of new Set(amounts.map(a => a.unit))) {
    const list = amounts.filter(a => a.unit === unit);
    const mins = [...new Set(list.map(a => a.min))];
    const maxs = [...new Set(list.map(a => a.max).filter(x => x != null))];
    if (mins.length > 1) flag("salary", `${unit}の下限が複数あります（${mins.map(fmtYen).join("、")}）`);
    if (maxs.length > 1) flag("salary", `${unit}の上限が複数あります（${maxs.map(fmtYen).join("、")}）`);
  }
  if (new Set(amounts.map(a => a.unit)).size > 1) flag("salary", `給与の単位が複数あります（${[...new Set(amounts.map(a => a.unit))].join("、")}）`);

  // 固定残業代：記載のある行と、超過分の支給の行（給与の欄にもそのまま残す）
  // 改行が無い貼り付けでも1文ずつ判定する（「。」「※」「【」で区切る）
  const allLines = prepared.split("\n").flatMap(l => l.split(/(?<=。)|(?=※)|(?=【)/)).map(l => l.trim()).filter(Boolean);
  const fo = allLines.filter(l => /固定残業|みなし残業|固定時間外|みなし時間外/.test(nfkc(l)));
  const excess = allLines.filter(l => /(超え|超過|超える).{0,20}(残業|時間外|分).{0,20}(支給|支払)|(残業|時間外)(代|手当)?.{0,6}(別途|追加|全額)\s*支給/.test(nfkc(l)));
  if (fo.length) {
    // 超過分の支給の文は、文末（「支給しません」「支給いたします」などの活用・否定を含む）までを残す。
    // 改行の無い貼り付けで後ろの文が続く場合だけ、その活用の後で区切る（「支給」で切って否定を落とさない）
    // 「支給」の後は、15文字以内の文末（です・ます・ません・ない・なし・外・。・）まで残す（「支給対象外です」「支給しません」の否定を落とさない）
    const sentenceOf = l => {
      const m = l.match(/^.*?(支給|支払)/);
      if (!m) return l;
      const rest = l.slice(m[0].length);
      // 数字が出たら次の文（「昇給年1回」など）とみなして含めない。文末の後の「。」「）」も残す
      const end = rest.match(/^[^。※【\n0-9０-９]{0,15}?(です|ません|ます|ない|なし|外|。|）|\))(?:です|ます|でした)?[。）)]?/);
      if (end) return m[0] + end[0];
      return m[0] + (rest.match(/^[ぁ-んー]*/) || [""])[0];
    };
    // 「。」で終わる完結した文は全文を残す（「支給しますが、管理職は対象外です。」の例外条件を落とさない）。
    // 文の区切りが無い（改行の無い貼り付けで後ろの文が続く）場合だけ、上の規則で区切る
    const excessText = excess.map(l => /[。．]$/.test(l.trim()) ? l : sentenceOf(l));
    fields.fixed_overtime = joinLines([...fo, ...excessText]);
    // 否定・条件付きの記載（支給しない・対象外・〜の場合のみなど）は、区切る前の文全体で判定し、意味を判断せず要確認にする（「みなし残業」の「なし」は除く）
    if (excess.some(l => /ない|ません|無し|なし|対象外|除く|限り|場合のみ|ただし|但し/.test(nfkc(l).replace(/みなし/g, ""))))
      flag("fixed_overtime", "固定残業時間を超えた分の支給について、否定・条件付きの記載があります。原稿を確認してください");
    const hours = [...new Set(fo.flatMap(l => [...nfkc(l).matchAll(/(\d+(?:\.\d+)?)\s*時間/g)].map(m => Number(m[1]))))];
    if (!hours.length) flag("fixed_overtime", "固定残業代の時間数の記載が見つかりません");
    if (hours.length > 1) flag("fixed_overtime", `固定残業代の時間数が複数あります（${hours.map(h => h + "時間").join("、")}）`);
    if (!excess.length) flag("fixed_overtime", "固定残業時間を超えた分の支給の記載が見つかりません");
    if (!/固定残業|みなし/.test(nfkc(fields.salary))) flag("salary", "固定残業代の記載が給与の欄にありません（固定残業代の欄を確認してください）");
  }

  // 休憩時間：記載が1種類だけなら値にする。複数あれば並べて要確認
  const breaks = breakTimes(original);
  const distinct = [...new Map(breaks.map(b => [b.minutes ?? b.text, b])).values()];
  if (distinct.length) fields.break_time = distinct.map(b => b.text).join("／");
  if (distinct.length > 1) flag("break_time", `休憩時間の記載が複数あります（${distinct.map(b => b.text).join("、")}）`);

  // 勤務時間：時刻の範囲が複数ある（シフト制・現場による等）場合は要確認
  const ranges = [...new Set(timeRanges(fields.work_hours))];
  if (ranges.length > 1) flag("work_hours", `勤務時間の記載が複数あります（${ranges.join("、")}）`);
  if (!fields.work_hours) {
    const lines = original.split("\n").filter(l => timeRanges(l).length && !/休憩/.test(l) && !labelOf(l));
    if (lines.length) { fields.work_hours = joinLines(lines); flag("work_hours", "「勤務時間」の見出しが無いため、時刻の書かれた行を集めました"); }
  }

  // 休日：年間休日の日数の矛盾
  const holidaysN = [...new Set([...nfkc(original).matchAll(/年間休日\s*[:：]?\s*(\d{2,3})\s*日/g)].map(m => Number(m[1])))];
  if (holidaysN.length > 1) flag("holidays", `年間休日の日数が複数あります（${holidaysN.map(n => n + "日").join("、")}）`);

  // 勤務地：郵便番号が複数ある場合は要確認
  const zips = [...new Set([...nfkc(fields.location).matchAll(/〒?\s*(\d{3})-(\d{4})/g)].map(m => `${m[1]}-${m[2]}`))];
  if (zips.length > 1) flag("location", `勤務地の郵便番号が複数あります（${zips.join("、")}）。複数の勤務地の可能性があります`);

  // 求人担当者：見出しの1行目
  fields.contact_person = sec("contact_person").split("\n").find(Boolean) || "";

  // 文字数の上限（超える場合は値を切らずに要確認。原稿全文には全て残る）
  for (const k of MANUSCRIPT_FIELDS) {
    if (fields[k].length > MANUSCRIPT_LIMITS[k]) flag(k, `${MANUSCRIPT_LIMITS[k].toLocaleString()}文字を超えています（${fields[k].length.toLocaleString()}文字）。保存する前に短くしてください（原稿全文には全て残ります）`);
  }
  // 原稿全体の注意（改行がほとんど無い貼り付けは、見出しの区切りを判別できないことがある）
  const warnings = [];
  const lineCount = original.split("\n").filter(l => l.trim()).length;
  if (original.trim().length > 300 && lineCount < 5) warnings.push("原稿の改行がほとんどありません。見出しの区切りを判別できない項目があります。抽出結果を原稿と見比べて確認してください");
  if (original.trim() && !MANUSCRIPT_FIELDS.some(k => k !== "title" && fields[k])) warnings.push("見出し（給与・勤務時間・休日など）が見つかりませんでした。項目は手入力してください");
  return { fields, found: MANUSCRIPT_FIELDS.filter(k => Boolean(fields[k])), review, notes, warnings };
}

// ---------- 解析の繰り返し：手入力・修正した値は上書きしない ----------
// form：画面の入力値、auto：前回の解析で入れた値（キーごと）、parsed：今回の解析結果（parseManuscript の戻り値）
// 戻り値：{ form, auto, conflicts: { key: 今回の解析結果 } }
//   * 空欄 → 解析結果を入れる
//   * 前回の解析のまま（手で変えていない）→ 今回の解析結果に置き換える（今回取れなければ空欄に戻す）
//   * 手入力・修正した値 → 変えない。解析結果と違えば conflicts に入れる（画面で「解析結果を使う」を選べる）
// touched：人事担当者が手で入力・修正（空欄にした場合を含む）した項目のキー。手で空欄にした項目は解析で復活させない
export function mergeParsed(form, auto, parsed, keys = MANUSCRIPT_FIELDS, touched = []) {
  const next = { ...form };
  const nextAuto = { ...auto };
  const conflicts = {};
  const manual = new Set(touched);
  for (const k of keys) {
    const value = parsed.fields[k] || "";
    const cur = form[k] ?? "";
    const untouched = (!cur && !manual.has(k)) || (Object.hasOwn(auto, k) && auto[k] === cur);
    if (untouched) {
      next[k] = value;
      if (value) nextAuto[k] = value; else delete nextAuto[k];
    } else if (value && value !== cur) {
      conflicts[k] = value;
    }
  }
  return { form: next, auto: nextAuto, conflicts };
}

// 項目の状態：auto（解析で入力・未修正）／edited（手入力・修正）／missing（未取得）／review（要確認）
export function fieldStatus(key, form, auto, review) {
  if (review?.[key]?.length && Object.hasOwn(auto, key) && auto[key] === form[key]) return "review";
  if (!form[key]) return "missing";
  if (Object.hasOwn(auto, key) && auto[key] === form[key]) return "auto";
  return "edited";
}

// 勤務地の候補に使う名前（郵便番号の行・アクセスの行を除いた1行目）
export function locationName(value) {
  for (const raw of String(value ?? "").split("\n")) {
    const line = raw.replace(/^\s*〒?\s*[0-9０-９]{3}\s*[-－ー]\s*[0-9０-９]{4}\s*/, "").trim();
    if (line) return line.slice(0, 100);
  }
  return "";
}
