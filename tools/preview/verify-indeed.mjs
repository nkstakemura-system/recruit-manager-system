// Indeed 求人分析（2026/12 改修）のローカル検証。プレビューサーバー（架空データ）をヘッドレスEdge/Chromeで操作する。
// 本番環境には接続しない。データはプレビューの --indeed-demo が作る架空の求人・実績だけを使う。
// 使い方: 別ターミナルで基準日を固定してプレビューを起動
//   PREVIEW_NOW=2026-12-17T12:00:00+09:00 PREVIEW_PORT=5191 node tools/preview/preview-server.cjs --indeed-demo
//   node tools/preview/verify-indeed.mjs <保存先フォルダ> [URL] [--manual <マニュアル画像の保存先>]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const manualAt = args.indexOf("--manual");
const manualDir = manualAt >= 0 ? path.resolve(args[manualAt + 1]) : "";
const plain = manualAt >= 0 ? args.filter((a, i) => i !== manualAt && i !== manualAt + 1) : args;
const out = path.resolve(plain[0] || path.join(os.tmpdir(), "nks-indeed-check"));
const app = plain[1] || "http://127.0.0.1:5191";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(app)) throw new Error("ローカルのプレビューサーバーのみ対象です: " + app);
const browserPath = [
  process.env.BROWSER_PATH,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find(p => p && fs.existsSync(p));
if (!browserPath) throw new Error("Edge/Chrome が見つかりません。BROWSER_PATH を指定してください");
const port = 9336;
fs.mkdirSync(out, { recursive: true });
if (manualDir) fs.mkdirSync(manualDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nks-indeed-profile-"));
const browser = spawn(browserPath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--disable-sync", "--window-size=1440,1000", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i += 1) {
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page"); } catch { await sleep(200); }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map();
const problems = [];
ws.addEventListener("message", ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") problems.push("exception: " + msg.params.exceptionDetails.exception?.description);
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push("console.error: " + msg.params.args.map(a => a.value ?? a.description).join(" "));
  if (msg.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: false });
});
function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise(r => pending.set(id, r));
}
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed: " + expression.slice(0, 80));
  return r.result?.result?.value;
}
async function waitFor(expression, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await evaluate(expression)) return true; await sleep(150); }
  throw new Error("timeout: " + label);
}
let viewport = { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false };
async function setViewport(v) { viewport = v; await send("Emulation.setDeviceMetricsOverride", v); await sleep(300); }
async function shot(name, dir = out) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(dir, name + ".png"), Buffer.from(r.result.data, "base64"));
}
const steps = [];
const ok = (name, value, detail = "") => { steps.push({ name, value: Boolean(value), detail }); console.log(`${value ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };
const helpers = `
  window.__q = (sel, scope = document) => scope.querySelector(sel);
  window.__qa = (sel, scope = document) => [...scope.querySelectorAll(sel)];
  window.__set = (el, value) => {
    const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  window.__btn = (text, scope = document) => [...scope.querySelectorAll("button")].find(b => b.textContent.trim() === text);
  window.__click = (text, scope = document) => { const b = window.__btn(text, scope); if (!b) return false; b.click(); return true; };
  window.__clickStarts = (text, scope = document) => { const b = [...scope.querySelectorAll("button")].find(x => x.textContent.trim().startsWith(text)); if (!b) return false; b.click(); return true; };
  window.__scope = prefix => { const s = __q(".ia-scope"); const o = [...s.options].find(x => x.textContent.startsWith(prefix)); if (!o) return false; __set(s, o.value); return o.value; };
  window.__rowOf = label => __qa(".ia-table tbody tr").find(tr => tr.cells[0] && tr.cells[0].innerText.startsWith(label));
  window.__cells = label => { const r = __rowOf(label); return r ? [...r.cells].map(c => c.innerText.trim()) : null; };
  window.__h2 = () => (__q(".ia-card .ia-cap h2") || {}).innerText || "";
  window.__notes = () => __qa(".ia-notes li").map(l => l.innerText).join("\\n");
  true`;
async function go(url, ready, label) {
  await send("Page.navigate", { url: app + url });
  await waitFor(`document.readyState === "complete" && (${ready})`, label, 10000);
  await evaluate(helpers);
}
const settle = () => sleep(350);

try {
  await send("Page.enable"); await send("Runtime.enable"); await send("DOM.enable");
  const clock = await fetch(app + "/api/preview/clock").then(r => r.ok ? r.json() : { pinned: false }).catch(() => ({ pinned: false }));
  if (!clock.pinned) throw new Error("基準日を固定して起動してください（PREVIEW_NOW=2026-12-17T12:00:00+09:00）");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const R = Date; const base = R.parse(${JSON.stringify(clock.now)}); const t0 = R.now();
    const now = () => base + (R.now() - t0); window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(now()); } static now() { return now(); } }; })();` });
  await setViewport(viewport);
  await send("Page.navigate", { url: app + "/" });
  await waitFor("document.readyState === 'complete'", "load");
  await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "preview", password: "preview-only" }) }).then(r => r.status)`);

  // ---------- 1. 初期表示・対象の選択 ----------
  await go("/job-marketing", "!!document.querySelector('.ia-page .ia-table')", "indeed page");
  ok("求人分析の初期表示は Indeed 求人分析（左メニューは維持）", await evaluate(`__q(".ia-title").innerText === "Indeed 求人分析" && !!document.querySelector('nav a[href="/job-marketing"]')`));
  const options = await evaluate(`[...__q(".ia-scope").options].map(o => o.textContent)`);
  ok("求人の選択肢：Indeed の募集案件・未所属の掲載回・職種全体（掲載回の指定なし）", options.some(o => o.startsWith("省26001")) && options.some(o => o.startsWith("営26001")) && options.some(o => o.includes("（掲載回の指定なし）")), options.join(" / "));
  ok("他媒体だけの求人は選択肢に出ない", !options.some(o => o.includes("ハローワーク")));
  ok("通常画面に他媒体の分析（媒体の切替）が無い", await evaluate(`!document.querySelector(".jv-pill") && !document.body.innerText.includes("掲載媒体 すべて")`));

  // ---------- 2. 月別推移（電気工事スタッフ：日別CSV） ----------
  await evaluate(`__scope("省26001")`); await settle(); await evaluate(helpers);
  await waitFor(`location.search.includes("scope=v")`, "scope in url");
  const elecScope = await evaluate(`new URLSearchParams(location.search).get("scope")`);
  if (manualDir) { await shot("indeed-month", manualDir); }
  await shot("01-month-elec");
  ok("月別推移：見出しは西暦4桁（2026年6月〜2026年12月）", (await evaluate("__h2()")) === "2026年6月〜2026年12月", await evaluate("__h2()"));
  ok("期の境目（54期）を破線で表示し、推移は続けて表示", await evaluate(`__qa(".ia-bar.is-term").length === 1 && __q(".ia-bar.is-term").dataset.term === "54期" && __qa(".ia-bar").length === 7`));
  const oct = await evaluate(`__cells("2026年10月")`);
  ok("10月：表示回数はハローワークの実績を含まない（1,852）", oct && oct[3] === "1,852", JSON.stringify(oct));
  ok("10月：クリック数の欠損は「未取得」（0と区別）", oct && oct[4] === "未取得" && oct[5] === "—", JSON.stringify(oct));
  const aug = await evaluate(`__cells("2026年8月")`);
  ok("8月：記録の無い日がある月は「30/31日分」（0件として扱わない）", aug && aug[0].includes("54期") && aug[0].includes("30/31日分"), JSON.stringify(aug));
  const nov = await evaluate(`__cells("2026年11月")`);
  ok("11月：有料切替と原稿更新を表示、費用・応募単価", nov && nov[1].includes("無料") && nov[1].includes("有料") && nov[1].includes("あり") && !nov[1].includes("11月16日") && nov[2] === "4" && nov[6] === "18,000円" && nov[7] === "4,500円", JSON.stringify(nov));
  const dec = await evaluate(`__cells("2026年12月")`);
  ok("12月：集計途中・有料→無料の切替", dec && dec[0].includes("集計途中") && dec[1].includes("無料") && dec[1].includes("あり"), JSON.stringify(dec));
  ok("表の列：掲載月／掲載・変更点／応募完了／表示回数／クリック／クリック率／費用／応募単価", await evaluate(`__qa(".ia-table thead th").map(t => t.innerText).join("|") === "掲載月|掲載・変更点|応募完了|表示回数|クリック|クリック率|費用|応募単価"`));
  ok("有料の月はグラフの色を変える", await evaluate(`__qa(".ia-bar i.is-paid").length === 1`));
  await evaluate(`__click("クリック", __q(".ia-seg"))`); await settle();
  ok("グラフの切替：クリック（11月 142）", await evaluate(`__q(".ia-bars").getAttribute("aria-label") === "月別のクリック" && __qa(".ia-bar")[5].querySelector("strong").innerText === "142"`));
  await evaluate(`__click("表示回数", __q(".ia-seg"))`); await settle();
  ok("グラフの切替：表示回数（10月 1,852）", await evaluate(`__q(".ia-bars").getAttribute("aria-label") === "月別の表示回数" && __qa(".ia-bar")[4].querySelector("strong").innerText === "1,852"`));
  await evaluate(`__click("応募完了", __q(".ia-seg"))`); await settle();
  await evaluate(`__set(__q(".ia-cap select"), "53")`); await settle();
  ok("期の選択：53期は2025年8月〜2026年7月の12か月", (await evaluate("__h2()")) === "2025年8月〜2026年7月" && await evaluate(`__qa(".ia-bar").length === 12`), await evaluate("__h2()"));
  await evaluate(`__set(__q(".ia-cap select"), "recent")`); await settle();

  // ---------- 3. 無料・有料 ----------
  await evaluate(`__click("あり", __rowOf("2026年11月"))`); await settle();
  ok("変更履歴は日付と内容の2列", await evaluate(`__qa(".ia-history[open] tbody tr").length === 2 && __q(".ia-history[open] a").href.includes("?revision=") && __q(".ia-history[open]").innerText.includes("2026/11/16")`));
  await evaluate(`__clickStarts("無料 → 有料", __q(".ia-history[open]"))`);
  await waitFor(`location.search.includes("tab=plan") && !!document.querySelector(".ia-pick")`, "plan tab");
  await evaluate(helpers);
  ok("月別推移の「11月16日 無料 → 有料」から無料・有料の比較へ", (await evaluate("__h2()")) === "2026年11月16日　有料掲載を開始", await evaluate("__h2()"));
  ok("切替が複数（11月16日・12月1日）", await evaluate(`__qa(".ia-pick button").map(b => b.innerText).join("|") === "2026年11月16日　無料 → 有料|2026年12月1日　有料 → 無料"`));
  let before = await evaluate(`__cells("無料　")`), after = await evaluate(`__cells("有料　")`);
  ok("前後各15日（既定）：無料 11/1〜15・有料 11/16〜30、日数と各指標", before && before[0] === "無料　2026年11月1日〜15日" && before[1] === "15日" && after[0] === "有料　2026年11月16日〜30日" && after[1] === "15日" && after[2] === "3" && after[6] === "18,000円", JSON.stringify([before, after]));
  ok("増減の行", await evaluate(`__cells("増減")[2] === "+2"`), JSON.stringify(await evaluate(`__cells("増減")`)));
  ok("同じ期間の原稿更新を注意表示", (await evaluate("__notes()")).includes("原稿更新（11月16日）"), await evaluate("__notes()"));
  await shot("02-plan-15");
  if (manualDir) await shot("indeed-plan", manualDir);
  await evaluate(`__set(__q(".ia-ctrl select"), "7")`); await settle();
  ok("比較期間 7日：無料 11/9〜15", (await evaluate(`__cells("無料　")`))?.[0] === "無料　2026年11月9日〜15日");
  await evaluate(`__set(__q(".ia-ctrl select"), "30")`); await settle();
  before = await evaluate(`__cells("無料　")`);
  ok("比較期間 30日：無料 10/17〜11/15（有料の期間は11/30まで）", before?.[0] === "無料　2026年10月17日〜11月15日" && (await evaluate(`__cells("有料　")`))[0] === "有料　2026年11月16日〜30日", JSON.stringify(before));
  ok("日数が違うときは1日平均を案内", (await evaluate("__notes()")).includes("1日平均"));
  await evaluate(`__click("1日平均")`); await settle();
  ok("1日平均：増減（1日平均）・小数表示", await evaluate(`__cells("増減（1日平均）") !== null && /\\./.test(__cells("有料　")[2])`), JSON.stringify(await evaluate(`__cells("有料　")`)));
  await evaluate(`__set(__q(".ia-ctrl select"), "all")`); await settle();
  before = await evaluate(`__cells("無料　")`);
  ok("切替前後の期間全体：無料 6/1〜11/15（クリック欠損日を含むため未取得）", before?.[0] === "無料　2026年6月1日〜11月15日" && before[4] === "未取得", JSON.stringify(before));
  await evaluate(`__click("合計")`); await evaluate(`__set(__q(".ia-ctrl select"), "15")`); await settle();
  await evaluate(`__clickStarts("2026年12月1日")`); await settle();
  after = await evaluate(`__cells("無料　")`);
  ok("12月1日（有料→無料）：無料の期間は今日まで", (await evaluate("__h2()")) === "2026年12月1日　無料掲載に変更" && after?.[0] === "無料　2026年12月1日〜15日", JSON.stringify(after));
  ok("掲載期間の一覧（無料・有料・無料）", await evaluate(`__qa(".ia-table")[1].tBodies[0].rows.length === 3`));
  ok("切替画面に「月別推移に戻る」", await evaluate(`!!__btn("‹ 月別推移に戻る")`));

  // ---------- 4. 原稿更新 ----------
  await evaluate(`__click("原稿更新", __q(".ia-row .ia-tabs"))`);
  await waitFor(`!!document.querySelector(".ia-diffs") || document.body.innerText.includes("原稿の内容が見つかりません")`, "revision detail");
  await evaluate(helpers);
  ok("原稿の更新日が複数（9月16日・11月16日）", await evaluate(`__qa(".ia-pick button").map(b => b.innerText).join("|") === "2026年9月16日　第2版|2026年11月16日　第3版"`));
  ok("最新の更新（11月16日）を表示", (await evaluate("__h2()")).startsWith("2026年11月16日　仕事内容を冒頭に移動"), await evaluate("__h2()"));
  ok("同時の有料化を注意（原稿だけの効果とは判断できない）", (await evaluate("__notes()")).includes("無料→有料の切替") && (await evaluate("__notes()")).includes("原稿の変更だけの効果とは判断できません"), await evaluate("__notes()"));
  ok("変更前後の内容（給与条件）", await evaluate(`__q(".ia-diffs").innerText.includes("給与条件") && __q(".ia-diffs").innerText.includes("月給27万円")`));
  await shot("03-revision-1116");
  if (manualDir) await shot("indeed-revision", manualDir);
  await evaluate(`__clickStarts("2026年9月16日")`);
  await waitFor(`(document.querySelector(".ia-card .ia-cap h2") || {}).innerText?.startsWith("2026年9月16日")`, "rev 9/16");
  before = await evaluate(`__cells("更新前　")`); after = await evaluate(`__cells("更新後　")`);
  ok("9月16日：前後各15日（9/1〜15・9/16〜30）、どちらも無料", before?.[0] === "更新前　2026年9月1日〜15日" && after?.[0] === "更新後　2026年9月16日〜30日" && (await evaluate("__notes()")).includes("どちらも無料掲載"), JSON.stringify([before, after, await evaluate("__notes()")]));
  await evaluate(`__set(__q(".ia-ctrl select"), "30")`); await settle();
  before = await evaluate(`__cells("更新前　")`);
  ok("比較期間 30日：8/17〜9/15、8/20 の欠損日を「29日／30日中」と表示", before?.[0] === "更新前　2026年8月17日〜9月15日" && before[1].startsWith("29日") && before[1].includes("30日中"), JSON.stringify(before));
  await evaluate(`__set(__q(".ia-ctrl select"), "14")`); await settle();
  ok("比較期間 14日：9/2〜15", (await evaluate(`__cells("更新前　")`))?.[0] === "更新前　2026年9月2日〜15日");
  ok("原稿更新画面に「切替前後の期間全体」は出さない", await evaluate(`![...__q(".ia-ctrl select").options].some(o => o.value === "all")`));
  await evaluate(`__set(__q(".ia-ctrl select"), "15")`); await settle();

  // ---------- 5. 営業（月合計のCSV・月途中の切替・期間の重複） ----------
  await evaluate(`__scope("営26001")`); await settle(); await evaluate(helpers);
  await evaluate(`__click("月別推移", __q(".ia-row .ia-tabs"))`); await settle(); await evaluate(helpers);
  const sep = await evaluate(`__cells("2026年9月")`);
  ok("期間が重なる実績（CSVと手入力）は合算しない", sep && sep[2].includes("合算していません"), JSON.stringify(sep));
  const soct = await evaluate(`__cells("2026年10月")`);
  ok("月合計のCSV：期間合計の表示、月途中（10月15日）の切替", soct && soct[0].includes("期間合計") && soct[1].includes("あり") && soct[1].includes("有料"), JSON.stringify(soct));
  await evaluate(`__click("無料・有料", __q(".ia-row .ia-tabs"))`); await settle(); await evaluate(helpers);
  ok("月の途中の切替で月合計しかない場合は日割りせず「分けられません」", await evaluate(`__cells("無料　")[1].includes("分けられません") && __cells("有料　")[1].includes("分けられません")`), JSON.stringify(await evaluate(`__cells("無料　")`)));
  await shot("04-plan-sales-unsplit");

  // ---------- 6. 職種全体（掲載回の指定なし） ----------
  const cat = options.find(o => o.includes("（掲載回の指定なし）"));
  await evaluate(`__scope(${JSON.stringify(cat)})`); await settle(); await evaluate(helpers);
  await evaluate(`__click("月別推移", __q(".ia-row .ia-tabs"))`); await settle();
  ok("職種全体（掲載回の指定なし）を表示", await evaluate(`!!__q(".ia-bars") && __q(".ia-scope").selectedOptions[0].textContent.includes("（掲載回の指定なし）")`), cat);
  await evaluate(`__click("原稿更新", __q(".ia-row .ia-tabs"))`); await settle();
  ok("原稿の版が無い対象は案内を表示", await evaluate(`document.body.innerText.includes("原稿の更新（第2版以降）がまだありません")`));

  // ---------- 7. マニュアル・実績入力・CSV取込 ----------
  await go(`/job-marketing?scope=${elecScope}`, "!!document.querySelector('.ia-table')", "elec");
  await evaluate(`__click("実績入力")`);
  await waitFor(`!!document.querySelector(".jm-modal")`, "record form");
  ok("実績入力：既存の入力画面、掲載回を選択済み", await evaluate(`[...document.querySelectorAll(".jm-modal select")].some(s => s.selectedOptions[0] && s.selectedOptions[0].textContent.includes("26001-A"))`),
    await evaluate(`[...document.querySelectorAll(".jm-modal select")].map(s => s.selectedOptions[0]?.textContent).join(" / ")`));
  await sleep(300);
  if (manualDir) await shot("indeed-entry", manualDir);
  await shot("05-record-form");
  await evaluate(`__click("キャンセル", __q(".jm-modal")) || __click("閉じる", __q(".jm-modal"))`);
  await waitFor(`!document.querySelector(".jm-modal")`, "close record form");
  await evaluate(`__click("CSV取込")`);
  await waitFor(`!!document.querySelector(".jm-drop")`, "csv import");
  const cover = await evaluate(`(() => { const b = __q(".jm-backdrop").getBoundingClientRect(); return b.left <= 0 && b.top <= 0 && b.right >= innerWidth && b.bottom >= innerHeight; })()`);
  ok("CSV取込：既存の取込画面（背景は画面全体を覆う）", cover);
  await evaluate(`__click("キャンセル", __q(".jm-modal")) || __click("閉じる", __q(".jm-modal")) || __click("×", __q(".jm-modal"))`);
  await waitFor(`!document.querySelector(".jm-modal")`, "close csv");
  await evaluate(`__click("？ マニュアル")`);
  await waitFor(`!!document.querySelector(".ia-manual")`, "manual");
  const manual = [];
  for (const label of ["月別推移", "無料・有料", "原稿更新", "実績入力・CSV"]) {
    await evaluate(`__click(${JSON.stringify(label)}, __q(".ia-manual"))`);
    await waitFor(`__q(".ia-manual img").complete`, "manual image " + label);
    manual.push(await evaluate(`({ src: __q(".ia-manual img").getAttribute("src"), w: __q(".ia-manual img").naturalWidth, text: __q(".ia-manual-text").innerText.length })`));
  }
  ok("マニュアル：4項目とも実際の画面の画像と説明", manual.every(m => m.w > 0 && m.text > 20), JSON.stringify(manual));
  await shot("06-manual");
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
  await waitFor(`!document.querySelector(".ia-manual")`, "manual closed");

  // ---------- 8. 既存の画面への導線 ----------
  await go("/job-marketing?view=category", "!!document.querySelector('.jm-kpis') || !!document.querySelector('.jm-tab')", "category view");
  ok("旧・職種別分析（?view=category）は従来どおり", await evaluate(`!!__q(".jv-home-tabs") && __qa(".jv-htab").some(t => t.innerText.includes("Indeed 求人分析"))`));
  await go("/job-marketing?view=vacancy", "!!document.querySelector('.jv-chart') || !!document.querySelector('.jv-drill') || document.body.innerText.includes('募集案件')", "vacancy view");
  ok("募集案件別（全媒体、?view=vacancy）は従来どおり", await evaluate(`__qa(".jv-htab").some(t => t.classList.contains("is-on") && t.innerText.includes("募集案件別"))`));
  const mk = await evaluate(`fetch("/api/job-marketing").then(r => r.json())`);
  const c0 = mk.categories[0];
  await go(`/job-marketing?category=${c0.id}`, "!!document.querySelector('.jm-tab')", "legacy category link");
  ok("求人詳細などからの職種リンク（?category=）は旧・職種別分析を開く", await evaluate(`!!__q(".jm-tab.is-on")`));
  const vacId = elecScope.slice(1);
  await go(`/job-marketing?vacancy=${vacId}`, "!!document.querySelector('.ia-table')", "vacancy link");
  ok("募集案件詳細からのリンク（?vacancy=）は Indeed 求人分析で該当の求人を開く", await evaluate(`__q(".ia-scope").value === ${JSON.stringify(elecScope)}`));
  await go("/jobs", "document.body.innerText.length > 100", "jobs");
  ok("求人一覧は従来どおり表示", await evaluate(`!!document.querySelector(".jp-list") || document.body.innerText.includes("求人")`));
  await go("/candidates", "document.body.innerText.length > 100", "candidates");
  ok("応募者一覧は従来どおり表示", true);

  // 掲載期限の入力とダッシュボード通知：架空求人だけを操作し、元の期限に戻す。
  const deadlineData = await evaluate('fetch("/api/posting-deadlines").then(r=>r.json())');
  const targetDeadline = deadlineData.deadlines.find(r => r.media === "Indeed" && r.start <= deadlineData.as_of);
  if (!targetDeadline) throw new Error("期限試験用の公開中Indeed求人がありません");
  await go("/jobs/" + targetDeadline.id, "!!document.querySelector('.nks-deadline-detail .nks-deadline-line')", "deadline detail");
  ok("掲載期限の入力が求人詳細にある", await evaluate('__click("期限を変更")'));
  await waitFor('!!document.querySelector("#posting-deadline-date")', "deadline input");
  ok("標準日付入力と4桁年", await evaluate('__q("#posting-deadline-date").type==="date" && __q("#posting-deadline-date").max==="9999-12-31"'));
  await evaluate(`__set(__q("#posting-deadline-date"), ${JSON.stringify(deadlineData.as_of)})`);
  await evaluate('__click("保存",__q(".nks-deadline-detail"))');
  await waitFor('document.querySelector(".nks-deadline-detail")?.innerText.includes("本日期限")', "saved deadline");
  ok("保存した期限は求人詳細に反映", await evaluate('__q(".nks-deadline-detail").innerText.includes("手動設定")'));
  await shot("07-posting-deadline");
  await go("/", "!!document.querySelector('.nks-deadline-alerts')", "deadline alerts");
  const alertLink = await evaluate(`__qa(".nks-deadline-alerts a").find(a=>a.getAttribute("href")==="/jobs/${targetDeadline.id}")?.textContent`);
  ok("ダッシュボードに期限警告と求人リンク", Boolean(alertLink), alertLink);
  await shot("08-deadline-dashboard");
  await evaluate(`__qa(".nks-deadline-alerts a").find(a=>a.getAttribute("href")==="/jobs/${targetDeadline.id}").click()`);
  await waitFor(`location.pathname==="/jobs/${targetDeadline.id}" && !!document.querySelector(".nks-deadline-detail .nks-deadline-line")`, "open from deadline alert");
  ok("通知から該当求人へ移動", true);
  await setViewport({ width:390,height:844,deviceScaleFactor:2,mobile:true });
  await evaluate('__click("期限を変更")');
  ok("スマートフォンで期限欄が画面幅内", await evaluate(`(()=>{const r=__q(".nks-deadline-detail");return r.scrollWidth<=r.clientWidth+1})()`));
  await shot("09-deadline-mobile");
  if (targetDeadline.manual) {
    await evaluate(`__set(__q("#posting-deadline-date"), ${JSON.stringify(targetDeadline.deadline)})`);
    await evaluate('__click("保存",__q(".nks-deadline-detail"))');
  } else {
    await evaluate('__click("自動目安に戻す") || __click("期限設定を解除")');
  }
  await waitFor('!!document.querySelector(".nks-deadline-line") && !document.querySelector("#posting-deadline-date")', "restore original deadline");
  const restored = await evaluate(`fetch("/api/posting-deadlines").then(r=>r.json()).then(d=>d.deadlines.find(r=>r.id===${JSON.stringify(targetDeadline.id)}))`);
  ok("元の期限に戻せる", restored.deadline === targetDeadline.deadline && restored.manual === targetDeadline.manual);
  await setViewport({ width:1440,height:1000,deviceScaleFactor:1,mobile:false });

  // ---------- 9. スマートフォン ----------
  for (const width of [390, 320]) {
    await setViewport({ width, height: 844, deviceScaleFactor: 2, mobile: true });
    for (const [tab, name] of [["", "month"], ["plan", "plan"], ["revision", "revision"]]) {
      await go(`/job-marketing?scope=${elecScope}${tab ? `&tab=${tab}` : ""}`, "!!document.querySelector('.ia-card')", `mobile ${width} ${name}`);
      await sleep(tab === "revision" ? 800 : 300);
      const m = await evaluate(`({ doc: document.documentElement.scrollWidth, page: __q(".ia-page").scrollWidth, pageW: __q(".ia-page").clientWidth, inner: innerWidth })`);
      ok(`スマートフォン ${width}px：${name} は横にはみ出さない（表は表の中で横スクロール）`, m.doc <= m.inner && m.page <= m.pageW + 1, JSON.stringify(m));
      await shot(`m${width}-${name}`);
    }
  }
  await setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  ok("画面のエラー（例外・console.error）が無い", problems.length === 0, problems.join(" / "));
} catch (e) {
  ok("検証の途中で停止", false, e.message);
  await shot("zz-error").catch(() => null);
} finally {
  ws.close();
  browser.kill();
}
const failed = steps.filter(s => !s.value);
fs.writeFileSync(path.join(out, "result.json"), JSON.stringify({ steps, problems }, null, 2));
console.log(`\n${steps.length - failed.length}/${steps.length} PASS（スクリーンショット：${out}）`);
process.exit(failed.length ? 1 : 0);
