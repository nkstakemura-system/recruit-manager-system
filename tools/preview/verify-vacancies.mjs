// 募集案件（第6弾）のローカル検証。プレビューサーバー（架空データ・メモリ内）をヘッドレスEdge/Chromeで実際に操作する。本番環境には接続しない。
// 使い方: 別ターミナルで PREVIEW_NOW=2026-12-01T12:00:00+09:00 node tools/preview/preview-server.cjs --vacancy-demo を起動（起動直後の初期データで実行）
//   node tools/preview/verify-vacancies.mjs <保存先フォルダ> <URL> [幅（カンマ区切り）]
// * 操作（B）：要素の中心を CDP のマウス操作で押す（押す前に、その位置の最前面が対象であることを確認＝重なって押せない状態を検出）。文字は CDP のキーボード入力。
// * 表示（A・C）：各状態で、縦の折り返し・横のはみ出し・画面外の部品・ボタンの文字の欠け・スクロールできない領域で切れた部品を測定し、スクリーンショットを保存する。
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), "nks-vacancies-check"));
const app = process.argv[3] || "http://127.0.0.1:5188";
const WIDTHS = (process.argv[4] || "1440,860,750,650,550,500,390").split(",").map(Number);
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(app)) throw new Error("ローカルのプレビューサーバーのみ対象です: " + app);
const browserPath = [process.env.BROWSER_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(p => p && fs.existsSync(p));
if (!browserPath) throw new Error("Edge/Chrome が見つかりません。BROWSER_PATH を指定してください");
fs.mkdirSync(path.join(out, "shots"), { recursive: true });
const port = 9450 + Math.floor(Math.random() * 30);
const profile = path.join(out, "profile");
fs.mkdirSync(profile, { recursive: true });
const browser = spawn(browserPath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--disable-sync", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 60 && !target; i += 1) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page"); } catch { await sleep(200); } }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r, { once: true }));
let seq = 0;
let cutNextPost = false;
const pending = new Map();
const jsErrors = [];
ws.addEventListener("message", ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") jsErrors.push(msg.params.exceptionDetails.exception?.description?.slice(0, 200));
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") jsErrors.push("console.error: " + msg.params.args.map(a => a.value ?? a.description).join(" ").slice(0, 200));
  if (msg.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true });
  // 通信の切断の再現：サーバーが保存した後の応答だけを途中で切る（次の POST の1回だけ）
  if (msg.method === "Fetch.requestPaused") {
    const p = msg.params;
    if (cutNextPost && p.request.method === "POST") { cutNextPost = false; send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionReset" }); }
    else send("Fetch.continueRequest", { requestId: p.requestId });
  }
});
const send = (method, params = {}) => { const id = ++seq; ws.send(JSON.stringify({ id, method, params })); return new Promise(r => pending.set(id, r)); };
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error((r.result.exceptionDetails.exception?.description || "evaluate failed").slice(0, 200));
  return r.result?.result?.value;
}
async function waitFor(expression, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await evaluate(expression).catch(() => false)) return true; await sleep(120); }
  throw new Error("待機の時間切れ: " + label);
}
const results = [];
let current = { width: 0 };
const ok = (name, value, detail = "") => { results.push({ width: current.width, name, ok: Boolean(value), detail }); if (!value) console.log(`FAIL ${current.width} ${name}${detail ? " — " + detail : ""}`); };
const byText = (text, sel = "button, a, label, summary, [role=tab], [role=option]") => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => e.getBoundingClientRect().width > 0).find(e => e.textContent.replace(/\\s+/g, "").includes(${JSON.stringify(text.replace(/\s+/g, ""))}))`;
const inModal = sel => `(() => { const m = [...document.querySelectorAll(".jm-modal")].at(-1); return m ? m.querySelector(${JSON.stringify(sel)}) : null; })()`;

// 実際のクリック：利用者がスクロールできる領域だけで画面内に移し、最前面が対象であることを確認してから中心を押す
async function realClick(sel, what) {
  const info = await evaluate(`(() => { const el = ${sel}; if (!el) return null;
    const locked = []; for (let p = el.parentElement; p; p = p.parentElement) { const cs = getComputedStyle(p); if (/hidden|clip/.test(cs.overflowX + cs.overflowY)) locked.push([p, p.scrollLeft, p.scrollTop, cs.overflowX, cs.overflowY]); }
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const moved = locked.some(([p, l, t, ox, oy]) => (/hidden|clip/.test(ox) && Math.abs(p.scrollLeft - l) > 4) || (/hidden|clip/.test(oy) && !/auto|scroll/.test(oy) && Math.abs(p.scrollTop - t) > 4));
    if (moved) return { locked: true };
    const r = el.getBoundingClientRect(); const x = r.left + Math.min(r.width / 2, Math.max(4, r.width - 4)), y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    const okHit = !!hit && (hit === el || el.contains(hit) || (el.labels && [...el.labels].some(l => l === hit || l.contains(hit))) || (el.tagName === "LABEL" && el.contains(hit)));
    return { x, y, okHit, inView: x >= 0 && x <= innerWidth && y >= 0 && y <= innerHeight, w: r.width, h: r.height, hit: hit ? hit.tagName + "." + String(hit.className).split(" ")[0] + ":" + (hit.textContent || "").trim().slice(0, 20) : "" }; })()`);
  if (!info) throw new Error(`${what}：要素が見つからない`);
  if (info.locked) throw new Error(`${what}：スクロールできない領域の外にあり押せない`);
  if (!info.inView) throw new Error(`${what}：画面内に表示できない`);
  if (!info.okHit) throw new Error(`${what}：最前面に別の要素があり押せない（${info.hit}）`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: info.x, y: info.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  await sleep(180);
}
async function typeInto(sel, text, what) {
  await realClick(sel, what);
  await evaluate(`(() => { const el = ${sel}; el.focus({ preventScroll: true }); if (el.select) el.select(); return true; })()`);
  await send("Input.insertText", { text });
  await sleep(120);
}
async function selectValue(sel, matcher, what) {
  await realClick(sel, what);
  const okSel = await evaluate(`(() => { const el = ${sel}; const o = [...el.options].find(o => ${matcher}); if (!o) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, o.value); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  if (!okSel) throw new Error(`${what}：選択肢が見つからない`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
  await sleep(120);
}
const nav = async (url, ready, label) => { await send("Page.navigate", { url: app + url }); await waitFor("document.readyState === 'complete'", "load " + label); await waitFor(ready, label, 12000); await sleep(200); };
async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(out, "shots", `${name}-${current.width}.png`), Buffer.from(r.result.data, "base64"));
}

// 表示の測定（ページ内で実行）
const MEASURE = `(() => {
  const W = innerWidth, H = innerHeight, issues = [];
  const shown = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden"; };
  const describe = el => el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.split(" ")[0] : "") + ":" + (el.getAttribute("aria-label") || el.textContent || el.value || "").trim().replace(/\\s+/g, " ").slice(0, 24);
  const se = document.scrollingElement;
  if (se.scrollWidth > W + 1) issues.push({ kind: "ページが横にはみ出す", el: "scrollWidth " + se.scrollWidth, detail: "画面 " + W });
  // この画面は枠の中だけがスクロールする作り。文書全体が画面より高いと、左メニューを含む画面全体がずれる（位置指定の基準が無い要素など）
  if (se.scrollHeight > H + 2) issues.push({ kind: "画面全体が縦にずれる", el: "scrollHeight " + se.scrollHeight, detail: "画面 " + H });
  for (const el of document.querySelectorAll("button, a, label, span, th, td, h2, h3, h4, legend, summary, small, b, strong, p, li, option")) {
    if (!shown(el) || el.closest("svg")) continue;
    const t = (el.textContent || "").replace(/\\s+/g, "");
    if (t.length < 2 || t.length > 60) continue;
    if ([...el.children].some(c => (c.textContent || "").trim())) continue; // 文字を直接持つ要素だけ
    const range = document.createRange(); range.selectNodeContents(el);
    const tops = new Set([...range.getClientRects()].filter(r => r.width > 0).map(r => Math.round(r.top)));
    const lines = tops.size;
    if (lines >= 3 && t.length / lines <= 1.6) issues.push({ kind: "縦の折り返し", el: describe(el), detail: lines + "行" });
  }
  for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=tab]")) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (el.type === "radio" || el.type === "checkbox") { if (r.width < 1) continue; }
    if (r.right > W + 1 || r.left < -1) issues.push({ kind: "画面の外（横）", el: describe(el), detail: Math.round(r.left) + "〜" + Math.round(r.right) });
    if (el.matches("button") && el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflow !== "visible") issues.push({ kind: "ボタンの文字の欠け", el: describe(el) });
    let checkX = true, checkY = true;
    for (let p = el.parentElement; p && (checkX || checkY); p = p.parentElement) {
      const cs = getComputedStyle(p);
      const pr = p.getBoundingClientRect();
      const cutX = checkX && /hidden|clip/.test(cs.overflowX) && (r.right > pr.right + 1 || r.left < pr.left - 1);
      const cutY = checkY && /hidden|clip/.test(cs.overflowY) && (r.bottom > pr.bottom + 1 || r.top < pr.top - 1);
      if (cutX || cutY) { issues.push({ kind: "スクロールできない領域で切れる", el: describe(el), detail: describe(p) }); break; }
      if (/auto|scroll/.test(cs.overflowX)) checkX = false;
      if (/auto|scroll/.test(cs.overflowY)) checkY = false;
    }
  }
  // ダイアログの入力欄：同じ行に並んだ項目の入力欄の上端がそろうこと（「必須」・補足の文字で片方だけ下がらない）
  for (const g of document.querySelectorAll(".jm-modal .jm-form-grid, .jm-modal .jv-ms-ids, .jm-modal .jv-ms-grid")) {
    const rows = new Map();
    for (const c of g.children) {
      if (!shown(c)) continue;
      const ctl = c.querySelector("input:not([type=radio]):not([type=checkbox]), select, textarea, .jm-seg");
      if (!ctl) continue;
      const t = Math.round(c.getBoundingClientRect().top);
      if (!rows.has(t)) rows.set(t, []);
      rows.get(t).push([c, Math.round(ctl.getBoundingClientRect().top)]);
    }
    for (const list of rows.values()) {
      if (list.length < 2) continue;
      const tops = list.map(x => x[1]);
      if (Math.max(...tops) - Math.min(...tops) > 1) issues.push({ kind: "左右の入力欄の上端がずれる", el: describe(list[0][0]), detail: tops.join("/") });
    }
  }
  // 確認表は横スクロールさせない（値の列が枠の外に押し出されて見えなくなるため）
  for (const t of document.querySelectorAll(".jv-confirm-table")) {
    const wrap = t.closest(".jm-table-wrap") || t.parentElement;
    if (wrap.scrollWidth > wrap.clientWidth + 1) issues.push({ kind: "確認表の値が枠の外", el: "scrollWidth " + wrap.scrollWidth, detail: "枠 " + wrap.clientWidth });
  }
  return issues;
})()`;
// 募集案件の登録モーダルの整列（同じ行の項目名・入力欄の上端と高さ、エラーの位置と重なり、プレースホルダー・「必須」の有無）
const ALIGN = `(() => {
  const form = [...document.querySelectorAll(".jm-modal .jv-vacancy-form")].at(-1);
  if (!form) return ["フォームが無い"];
  const issues = [];
  const ctl = f => f.querySelector(".jm-input, .jm-seg");
  const rows = new Map();
  for (const f of form.querySelectorAll(":scope > .jm-field")) { const t = Math.round(f.getBoundingClientRect().top); if (!rows.has(t)) rows.set(t, []); rows.get(t).push(f); }
  for (const [, list] of rows) {
    if (list.length < 2) continue;
    const spread = a => Math.max(...a) - Math.min(...a);
    const names = list.map(f => Math.round(f.querySelector(".jm-field-name").getBoundingClientRect().top));
    const tops = list.map(f => Math.round(ctl(f).getBoundingClientRect().top));
    const hs = list.map(f => Math.round(ctl(f).getBoundingClientRect().height));
    if (spread(names) > 1) issues.push("項目名の上端がずれる " + names.join("/"));
    if (spread(tops) > 1) issues.push("入力欄の上端がずれる " + tops.join("/"));
    if (spread(hs) > 1) issues.push("入力欄の高さが違う " + hs.join("/"));
    // エラー・補足の無い通常状態では、行の高さ（各項目の高さ）が一致する
    if (!list.some(f => f.querySelector(".jm-field-error, .jm-field-note, .jv-note"))) {
      const fh = list.map(f => Math.round(f.getBoundingClientRect().height));
      if (spread(fh) > 1) issues.push("行の高さが違う " + fh.join("/"));
    }
  }
  for (const e of form.querySelectorAll(".jm-field-error")) {
    const r = e.getBoundingClientRect();
    const own = e.closest(".jm-field");
    const box = ctl(own).getBoundingClientRect();
    if (r.top < box.bottom - 1 || r.top - box.bottom > 12) issues.push("エラーが入力欄の直下に無い：" + e.textContent.slice(0, 12));
    for (const o of document.querySelectorAll(".jm-modal .jm-input, .jm-modal .jm-seg, .jm-modal .jm-actions button, .jm-modal .jm-field-name")) {
      if (own.contains(o)) continue;
      const q = o.getBoundingClientRect();
      if (q.width && r.left < q.right - 1 && r.right > q.left + 1 && r.top < q.bottom - 1 && r.bottom > q.top + 1) issues.push("エラーが他の部品に重なる：" + e.textContent.slice(0, 12));
    }
  }
  const m = form.closest(".jm-modal");
  if (m.querySelector("[placeholder]")) issues.push("入力欄に例文（placeholder）がある");
  if (m.querySelector(".jp-req")) issues.push("「必須」の文字がある");
  return issues;
})()`;
async function align(name) {
  await sleep(120);
  const issues = await evaluate(ALIGN);
  ok(`整列：${name}`, issues.length === 0, issues.slice(0, 4).join(" / "));
}
async function measure(name) {
  await sleep(150);
  const issues = await evaluate(MEASURE);
  ok(`表示：${name}`, issues.length === 0, issues.slice(0, 4).map(i => `${i.kind} ${i.el} ${i.detail || ""}`).join(" / "));
  await shot(name);
}

// 実際のIndeed求人の構成・数値をもとにした原稿（全文の貼り付けの再現）と、実際のURL。幅ごとに別の求人ID（jk）にする（同じ求人IDの二重登録は止まるため）
const MANUSCRIPT = fs.readFileSync(new URL("../../api-server/tests/fixtures/manuscripts/indeed-long.txt", import.meta.url), "utf8").replace(/\r\n?/g, "\n");
const REAL_JK = "7581be4f9d269a49";
const indeedUrl = jk => `https://jp.indeed.com/cmp/%E6%97%A5%E6%9C%AC%E7%92%B0%E5%A2%83%E8%A8%AD%E5%82%99%E6%A0%AA%E5%BC%8F%E4%BC%9A%E7%A4%BE-1/jobs?jk=${jk}&start=0&clearPrefilter=1`;
const REAL_TITLE = "電気工事スタッフ（太陽光・蓄電池・エコキュート）";
const PASTE = ["架空：検証用 CADオペレーター", "", "仕事内容", "・設備図面の作成", "・現場との調整", "", "給与", "月給25万円〜32万円", "", "勤務時間：8:30〜17:30（休憩60分）", "【休日・休暇】", "土日祝・年末年始"].join("\n");
const CSV_TEXT = "\ufeff求人名,参照番号,勤務地,ステータス,表示回数,クリック数,クリック率,応募開始数,応募数,費用,通貨\n架空：空調設備（新ID）,fic-hvac-2,神奈川県相模原市中央区,募集中,120,9,0.075,1,0,0,JPY\n";
async function dropCsv(name) {
  const b64 = Buffer.from(CSV_TEXT, "utf8").toString("base64");
  await evaluate(`(() => { const bin = atob(${JSON.stringify(b64)}); const data = Uint8Array.from(bin, c => c.charCodeAt(0)); const dt = new DataTransfer();
    dt.items.add(new File([data], ${JSON.stringify(name)}, { type: "text/csv" })); const z = document.querySelector(".jm-drop");
    z.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt })); z.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); return true; })()`);
}
async function step(name, fn) {
  try { const detail = await fn(); ok(name, true, detail || ""); }
  catch (err) { ok(name, false, err.message); await shot("fail-" + name.replace(/[^\w一-龥ぁ-んァ-ン]/g, "").slice(0, 20)).catch(() => {}); await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {}); }
}

try {
  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: app + "/" });
  await waitFor("document.readyState === 'complete'", "top");
  await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "preview", password: "preview-only" }) }).then(r => r.status)`);
  let migrated = false;
  let csvDone = false;
  for (const w of WIDTHS) {
    current = { width: w };
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: w < 600 ? 844 : 900, deviceScaleFactor: 1, mobile: w < 600 });
    console.log(`--- 幅 ${w}px`);
    let vacancyId = null;
    await step("一覧の表示・タブ", async () => {
      await nav("/vacancies", "!!document.querySelector('.jv-row')", "一覧");
      await measure("vacancies-list");
      await realClick(byText("すべて", "[role=tab]"), "すべてタブ");
      const n = await evaluate("document.querySelectorAll('.jv-row').length");
      const codes = await evaluate(`[...document.querySelectorAll(".jv-row .nks-code")].map(c => c.textContent)`);
      if (codes.length !== n || new Set(codes).size !== n) throw new Error("管理番号の表示・重複：" + codes.join(","));
      // 管理番号で検索
      await typeInto(`document.querySelector(".jv-search input")`, "設26002", "検索");
      await waitFor(`document.querySelectorAll(".jv-row").length === 1`, "検索の結果");
      const hit = await evaluate(`document.querySelector(".jv-row .nks-code").textContent`);
      if (hit !== "設26002") throw new Error("検索の結果が違う：" + hit);
      // 掲載回の番号（工26001-A）で、その掲載回が所属する募集案件を表示
      await typeInto(`document.querySelector(".jv-search input")`, "工26001-A", "検索（掲載回）");
      await waitFor(`document.querySelectorAll(".jv-row").length === 1 && document.querySelector(".jv-row .nks-code").textContent === "工26001"`, "掲載回の番号で検索");
      await measure("vacancies-search");
      await typeInto(`document.querySelector(".jv-search input")`, " ", "検索をクリア");
      return `募集案件 ${n}件（${codes.slice(0, 5).join("・")}…）`;
    });
    await step("新規登録→勤務地候補→掲載内容へ自動遷移", async () => {
      await nav("/vacancies", "!!document.querySelector('.jv-page')", "一覧");
      await realClick(byText("＋募集案件を登録"), "募集案件を登録");
      await waitFor(`!!document.querySelector(".jm-modal #jv-location")`, "登録モーダル");
      // 説明文・例文・「必須」の文字は無い。未入力で保存すると、足りない項目の直下にだけエラーを出す（他の項目・ボタンに重ならない）
      if (await evaluate(`!!document.querySelector(".jm-modal .jm-sub.is-info")`)) throw new Error("上部の説明文が残っている");
      await align("登録モーダル（エラーなし）");
      await measure("modal-vacancy-empty");
      await realClick(byText("保存して掲載内容の入力へ"), "保存（未入力）");
      await waitFor(`document.querySelectorAll(".jm-modal .jm-field-error").length >= 3`, "項目ごとのエラー");
      const errs = await evaluate(`[...document.querySelectorAll(".jm-modal .jm-field.is-error")].map(f => f.querySelector(".jm-field-name").textContent.trim())`);
      if (errs.join(",") !== "部署,職種,募集区分") throw new Error("エラーの項目が違う：" + errs.join(","));
      if (await evaluate(`!!document.querySelector(".jm-modal .jm-error")`)) throw new Error("項目以外のエラー表示がある");
      await align("登録モーダル（エラーあり）");
      await measure("modal-vacancy-errors");
      await typeInto(inModal("#jv-dept"), `検証部${w}`, "部署");
      if (await evaluate(`[...document.querySelectorAll(".jm-modal .jm-field.is-error")].some(f => f.textContent.includes("部署"))`)) throw new Error("入力した項目のエラーが消えない");
      await typeInto(inModal("input[list='jv-job-types']"), "CADオペレーター", "職種");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent === "協力業者")`, "募集区分 協力業者");
      await waitFor(`document.querySelector("#jv-title").value.endsWith("（協力業者）")`, "協力業者の自動タイトル");
      await measure("modal-vacancy-coop");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent.includes("一般"))`, "募集区分 一般");
      await typeInto(inModal("#jv-location"), "と", "勤務地");
      await waitFor(`document.querySelectorAll(".jv-loc-opt").length > 0`, "勤務地の候補");
      const sugg = await evaluate(`[...document.querySelectorAll(".jv-loc-opt")].map(o => o.textContent)`);
      if (!(sugg.includes("ときがわ") && sugg.includes("ときがわ町"))) throw new Error("候補に ときがわ・ときがわ町 が無い：" + sugg.join(","));
      await measure("modal-vacancy-new");
      await typeInto(inModal("#jv-location"), `検証町${w}`, "新しい勤務地");
      // 「求人分析の職種」の欄・文言は表示しない（登録時に入力した職種から、サーバーが旧・職種別分析の職種を決める）
      if (await evaluate(`!!document.querySelector(".jm-modal #jv-category") || !!document.querySelector(".jm-modal select") || document.querySelector(".jm-modal").innerText.includes("求人分析の職種")`))
        throw new Error("求人分析の職種の欄が表示されている");
      await waitFor(`!!document.querySelector(".jv-loc .jv-note")`, "新しい勤務地の表示");
      const title = await evaluate(`[...document.querySelectorAll(".jm-modal input")].find(i => i.maxLength === 200).value`);
      if (title !== `検証部${w} CADオペレーター（一般）`) throw new Error("管理用タイトルの自動作成が違う：" + title);
      await align("登録モーダル（入力済み）");
      await realClick(byText("保存して掲載内容の入力へ"), "保存");
      await waitFor(`[...document.querySelectorAll(".jm-modal")].some(m => (m.getAttribute("aria-label") || "").startsWith("掲載内容の登録"))`, "掲載内容のモーダルへ自動遷移");
      return title;
    });
    await step("貼り付け抽出→未取得の表示→確認→登録", async () => {
      if (await evaluate(`!!document.querySelector(".jm-modal [placeholder]") || !!document.querySelector(".jm-modal .jp-req")`)) throw new Error("掲載内容の登録に例文・「必須」が残っている");
      // 掲載媒体が未選択：媒体の欄の直下にエラー
      await realClick(byText("内容を確認する"), "確認（媒体なし）");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms-ids label.is-error .jm-field-error")`, "掲載媒体のエラー");
      // 同じ行に並んだ 掲載媒体・参照番号・求人ID（URL）の入力欄の上端がそろう（エラー表示中も）
      const ids = await evaluate(`(() => { const rows = {}; for (const l of document.querySelectorAll(".jm-modal .jv-ms-ids > label")) { const t = Math.round(l.getBoundingClientRect().top); (rows[t] ||= []).push(Math.round(l.querySelector(".jm-input, select").getBoundingClientRect().top)); } return Object.values(rows).filter(r => r.length > 1); })()`);
      if (ids.some(r => Math.max(...r) - Math.min(...r) > 1)) throw new Error("掲載媒体・参照番号・求人ID（URL）の入力欄の上端がずれる：" + JSON.stringify(ids));
      await selectValue(inModal("select"), `o.value === "Indeed"`, "掲載媒体");
      await typeInto(inModal("#jv-ref-no"), `V${w}-1`, "参照番号");
      await typeInto(inModal("#jv-ms-body"), PASTE, "求人原稿（全文）");
      await measure("modal-content-paste");
      await realClick(byText("原稿を解析"), "原稿を解析");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms-legend .jv-st")`, "未取得の表示");
      const salary = await evaluate(`document.querySelector(".jm-modal #jv-ms-salary").value.includes("月給25万円")`);
      if (!salary) throw new Error("給与が抽出されていない");
      const missingContact = await evaluate(`[...document.querySelectorAll(".jm-modal .jv-ms-field.is-missing")].some(l => l.textContent.includes("求人担当者"))`);
      if (!missingContact) throw new Error("求人担当者が未取得として表示されていない");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面");
      await measure("modal-content-confirm");
      await realClick(byText("この内容で登録"), "登録");
      await waitFor(`location.pathname.startsWith("/vacancies/") && !!document.querySelector(".jv-media")`, "詳細へ");
      vacancyId = await evaluate(`location.pathname.split("/")[2]`);
      const body = await evaluate(`fetch("/api/job-vacancies/${vacancyId}").then(r => r.json()).then(d => fetch("/api/job-postings/" + d.postings[0].id)).then(r => r.json()).then(d => d.current.body)`);
      if (!body.includes("・設備図面の作成\n・現場との調整")) throw new Error("改行・箇条書きが保持されていない");
      return "募集案件#" + vacancyId;
    });
    await step("詳細の表示・掲載回の追加（A：旧掲載を終了）", async () => {
      await measure("vacancy-detail");
      const vcode = await evaluate(`document.querySelector(".jp-detail-head h2 .nks-code")?.textContent || ""`);
      // 部署の先頭文字＋登録年の下2桁（プレビューの基準日 2026年）＋3桁以上の連番
      if (!/^検26\d{3,}$/.test(vcode)) throw new Error("募集案件の管理番号（年つき）が違う：" + vcode);
      const pcode = await evaluate(`[...document.querySelectorAll(".jv-row.is-posting .nks-code")].map(c => c.textContent)`);
      if (pcode.join() !== vcode + "-A") throw new Error("掲載回の管理番号が違う：" + pcode.join());
      await realClick(byText("＋掲載回を追加"), "掲載回を追加");
      await waitFor(`!!document.querySelector(".jm-modal .jv-relation")`, "旧掲載の扱いの選択");
      await selectValue(inModal("select"), `o.value === "ハローワーク"`, "掲載媒体");
      await typeInto(inModal("#jv-ref-no"), `V${w}-HW`, "参照番号");
      await realClick(byText("内容を確認する"), "確認（未選択）");
      await waitFor(`!!document.querySelector(".jm-modal .jm-error")`, "旧掲載の扱いが必須");
      await realClick(`[...document.querySelectorAll(".jm-modal .jv-relation label")].find(l => l.textContent.includes("A：旧掲載を終了"))`, "A");
      await realClick(`[...document.querySelectorAll(".jm-modal .jv-relation label")].find(l => l.textContent.includes("選択した旧掲載をNKS内部で終了"))`, "終了の確認");
      await measure("modal-content-relation");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面");
      await realClick(byText("この内容で登録"), "登録");
      await waitFor(`!document.querySelector(".jm-modal") && document.body.innerText.includes("旧掲載1件をNKS内部で終了")`, "登録と旧掲載の終了");
      const chips = await evaluate(`[...document.querySelectorAll(".jv-row-vis .jp-vis")].map(c => c.textContent)`);
      if (!(chips.includes("終了・アーカイブ") && chips.includes("公開中"))) throw new Error("状態が違う：" + chips.join(","));
      const codes = await evaluate(`[...document.querySelectorAll(".jv-row.is-posting .nks-code")].map(c => c.textContent).sort()`);
      if (codes.length !== 2 || !codes[0].endsWith("-A") || !codes[1].endsWith("-B")) throw new Error("掲載回の管理番号（媒体が違っても連番）が違う：" + codes.join());
      return chips.join("・") + "／" + codes.join("・");
    });
    await step("募集終了（確認文言・配下を一括終了）→再開しても再公開しない", async () => {
      await realClick(byText("募集を終了"), "募集を終了");
      await waitFor(`!!document.querySelector(".jm-modal .jv-close-q")`, "確認ダイアログ");
      const q = await evaluate(`document.querySelector(".jm-modal .jv-close-q").textContent`);
      if (!/^「.+」のすべての募集を終了しますか？個別の終了は各求人から行ってください。$/.test(q)) throw new Error("確認文言が違う：" + q);
      await measure("modal-close");
      await realClick(byText("すべての募集を終了する"), "終了する");
      await waitFor(`document.querySelector(".jv-status")?.textContent === "募集終了"`, "募集終了");
      const open = await evaluate(`[...document.querySelectorAll(".jv-row-vis .jp-vis")].filter(c => c.textContent !== "終了・アーカイブ").length`);
      if (open) throw new Error("終了していない掲載回がある");
      await realClick(byText("再開する"), "再開する");
      await waitFor(`!!document.querySelector(".jm-modal .jm-alert")`, "再開の確認");
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "再開する")`, "再開");
      await waitFor(`document.querySelector(".jv-status")?.textContent === "募集中"`, "募集中");
      const still = await evaluate(`[...document.querySelectorAll(".jv-row-vis .jp-vis")].every(c => c.textContent === "終了・アーカイブ")`);
      if (!still) throw new Error("再開で掲載回が再公開された");
      return "再開後も掲載回は終了のまま";
    });
    await step("通信切断後の再送：保存後に応答が届かなくても二重に登録しない（募集案件・掲載回）", async () => {
      if (w !== WIDTHS[0]) return "最初の幅だけ実施";
      const countOf = dept => evaluate(`fetch("/api/job-vacancies").then(r => r.json()).then(d => d.vacancies.filter(v => v.department === ${JSON.stringify(dept)}).length)`);
      await nav("/vacancies", "!!document.querySelector('.jv-page')", "一覧");
      await realClick(byText("＋募集案件を登録"), "募集案件を登録");
      await waitFor(`!!document.querySelector(".jm-modal #jv-dept")`, "登録モーダル");
      await typeInto(inModal("#jv-dept"), "通信検証部", "部署");
      await typeInto(inModal("#jv-job-type"), "営業", "職種");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent.includes("一般"))`, "一般");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/job-vacancies*", requestStage: "Response" }] });
      cutNextPost = true;
      await realClick(byText("保存して掲載内容の入力へ"), "保存（応答が切れる）");
      await waitFor(`document.querySelector(".jm-modal .jm-error")?.textContent.includes("保存されたかどうかを確認できていません")`, "通信エラーの表示");
      if (await countOf("通信検証部") !== 1) throw new Error("サーバーに保存されていない（再現の前提が違う）");
      // 既存の職種（営業）は、旧職種マスタの「営業」をそのまま使う（新しく追加しない）
      const cmp = await evaluate(`Promise.all([fetch("/api/job-vacancies").then(r => r.json()), fetch("/api/job-marketing").then(r => r.json())]).then(([o, m]) => [String(o.vacancies.find(v => v.department === "通信検証部").category_id), m.categories.filter(c => c.name === "営業").map(c => String(c.id))])`);
      if (cmp[1].length !== 1 || cmp[0] !== cmp[1][0]) throw new Error("既存の職種「営業」を使っていない：" + JSON.stringify(cmp));
      if (await evaluate(`document.querySelector(".jm-modal .jm-actions .is-primary").disabled`)) throw new Error("送信中のまま操作できない");
      await realClick(byText("保存して掲載内容の入力へ"), "同じ画面から再送");
      await waitFor(`[...document.querySelectorAll(".jm-modal")].some(m => (m.getAttribute("aria-label") || "").startsWith("掲載内容の登録"))`, "登録済みの募集案件へ進む");
      if (await countOf("通信検証部") !== 1) throw new Error("募集案件が二重に登録された");
      // 掲載回：保存後に応答が切れ、同じ画面から再送 → 登録済みとして扱い、1件だけ
      await selectValue(inModal("select"), `o.value === "Indeed"`, "掲載媒体");
      await typeInto(inModal("#jv-ms-title"), "通信検証の掲載", "求人タイトル");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面");
      cutNextPost = true;
      await realClick(byText("この内容で登録"), "登録（応答が切れる）");
      await waitFor(`!!document.querySelector(".jm-modal .jm-error")`, "通信エラーの表示（掲載回）");
      await realClick(byText("内容を確認する"), "内容を確認する（再送）");
      await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面（再送）");
      await realClick(byText("この内容で登録"), "同じ画面から再送（掲載回）");
      await waitFor(`!document.querySelector(".jm-modal")`, "登録済みとして閉じる");
      await send("Fetch.disable");
      const ov = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const vac = ov.vacancies.find(v => v.department === "通信検証部");
      const posts = ov.postings.filter(p => p.vacancy_id === vac.id);
      if (posts.length !== 1 || posts[0].code !== vac.code + "-A") throw new Error("掲載回が二重に登録された・番号が違う：" + posts.map(p => p.code).join(","));
      // 画面を閉じて開き直した場合：前回（応答が切れた操作）と同じ内容は登録済みへ進み、別の内容は新しく登録する
      const fill = async dept => {
        await realClick(byText("＋募集案件を登録"), "募集案件を登録");
        await waitFor(`!!document.querySelector(".jm-modal #jv-dept")`, "登録モーダル");
        await typeInto(inModal("#jv-dept"), dept, "部署");
        await typeInto(inModal("#jv-job-type"), "営業", "職種");
        await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent.includes("一般"))`, "一般");
      };
      const toContent = `[...document.querySelectorAll(".jm-modal")].some(m => (m.getAttribute("aria-label") || "").startsWith("掲載内容の登録"))`;
      await nav("/vacancies", "!!document.querySelector('.jv-page')", "一覧");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/job-vacancies*", requestStage: "Response" }] });
      await fill("通信検証部2");
      cutNextPost = true;
      await realClick(byText("保存して掲載内容の入力へ"), "保存（応答が切れる）");
      await waitFor(`!!document.querySelector(".jm-modal .jm-error")`, "通信エラーの表示");
      await send("Fetch.disable");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-actions button")].find(b => b.textContent.trim() === "キャンセル")`, "閉じる");
      await fill("通信検証部2");
      await realClick(byText("保存して掲載内容の入力へ"), "開き直して同じ内容で保存");
      await waitFor(toContent, "登録済みの募集案件へ進む");
      if (await countOf("通信検証部2") !== 1) throw new Error("開き直した再登録で二重に登録された");
      await realClick(byText("あとで登録する"), "あとで登録する");
      await waitFor(`!document.querySelector(".jm-modal")`, "閉じる");
      await fill("通信検証部3");
      await realClick(byText("保存して掲載内容の入力へ"), "別の内容で保存");
      await waitFor(toContent, "新しい募集案件");
      await realClick(byText("あとで登録する"), "あとで登録する");
      if (await countOf("通信検証部3") !== 1 || await countOf("通信検証部2") !== 1) throw new Error("別の内容が登録されない・前回の登録へ進んだ");
      // 掲載回：応答が切れた後に閉じて開き直し、同じ内容で再登録 → 前回の保存で旧掲載が増えていても「登録済み」として1件のまま
      await nav(`/vacancies/${vac.id}`, "!!document.querySelector('.jv-media')", "通信検証の詳細");
      const addPost = async () => {
        await realClick(byText("＋掲載回を追加"), "掲載回を追加");
        await waitFor(`!!document.querySelector(".jm-modal .jv-relation")`, "旧掲載の扱い");
        await selectValue(inModal("select"), `o.value === "Indeed"`, "掲載媒体");
        await typeInto(inModal("#jv-ms-title"), "通信検証の掲載2", "求人タイトル");
        await realClick(`[...document.querySelectorAll(".jm-modal .jv-relation label")].find(l => l.textContent.includes("B：旧掲載を続けて"))`, "B");
        await realClick(byText("内容を確認する"), "内容を確認する");
        await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面");
      };
      await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/job-vacancies*", requestStage: "Response" }] });
      await addPost();
      cutNextPost = true;
      await realClick(byText("この内容で登録"), "登録（応答が切れる）");
      await waitFor(`!!document.querySelector(".jm-modal .jm-error")`, "通信エラーの表示（掲載回2）");
      await send("Fetch.disable");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-actions button")].find(b => b.textContent.trim() === "キャンセル")`, "閉じる");
      await waitFor(`!document.querySelector(".jm-modal")`, "閉じる");
      await addPost();
      await realClick(byText("この内容で登録"), "開き直して同じ内容で登録");
      await waitFor(`!document.querySelector(".jm-modal")`, "登録済みとして閉じる（掲載回2）");
      const after = (await evaluate(`fetch("/api/job-vacancies/${vac.id}").then(r => r.json())`)).postings.map(p => p.code).sort();
      if (after.join() !== [vac.code + "-A", vac.code + "-B"].join()) throw new Error("掲載回が二重に登録された：" + after.join());
      return `${vac.code}・${posts[0].code}（各1件）`;
    });
    await step("登録年つきの番号：登録日の年で採番（2025年・2027年の登録日、年ごとに001から）", async () => {
      if (w !== WIDTHS[0]) return "最初の幅だけ実施";
      const make = async date => {
        await nav("/vacancies", "!!document.querySelector('.jv-page')", "一覧");
        await realClick(byText("＋募集案件を登録"), "募集案件を登録");
        await waitFor(`!!document.querySelector(".jm-modal #jv-dept")`, "登録モーダル");
        await typeInto(inModal("#jv-dept"), "年検証部", "部署");
        await typeInto(inModal("#jv-job-type"), "営業", "職種");
        await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent.includes("一般"))`, "一般");
        await evaluate(`(() => { const el = document.querySelector(".jm-modal #jv-registered"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(date)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
        await realClick(byText("保存して掲載内容の入力へ"), "保存");
        await waitFor(`[...document.querySelectorAll(".jm-modal")].some(m => (m.getAttribute("aria-label") || "").startsWith("掲載内容の登録"))`, "掲載内容のモーダル");
        const label = await evaluate(`[...document.querySelectorAll(".jm-modal")].at(-1).getAttribute("aria-label")`);
        await realClick(byText("あとで登録する"), "あとで登録する");
        return label.replace("掲載内容の登録：", "").split(" ")[0];
      };
      const got = [await make("2027-01-05"), await make("2025-04-01"), await make("2027-02-01")];
      if (got.join() !== "年27001,年25001,年27002") throw new Error("登録年の番号が違う：" + got.join());
      return got.join("・");
    });
    await step("下書き（掲載内容を後で登録）", async () => {
      await nav("/vacancies", "!!document.querySelector('.jv-page')", "一覧");
      await realClick(byText("＋募集案件を登録"), "募集案件を登録");
      await waitFor(`!!document.querySelector(".jm-modal #jv-location")`, "登録モーダル");
      await typeInto(inModal("#jv-dept"), "下書き部", "部署");
      // 旧職種マスタに無い職種でも、職種を選ばずにそのまま登録できる
      await typeInto(inModal("input[list='jv-job-types']"), `下書き検証${w}`, "職種");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-seg label")].find(l => l.textContent.includes("派遣"))`, "派遣");
      await align("登録モーダル（下書き）");
      await realClick(byText("保存して掲載内容の入力へ"), "保存");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms")`, "掲載内容のモーダル");
      await realClick(byText("あとで登録する"), "あとで登録する");
      await waitFor(`document.body.innerText.includes("原稿未登録（下書き）として保存しました")`, "下書きの通知");
      const row = await evaluate(`[...document.querySelectorAll(".jv-row")].find(r => r.textContent.includes("下書き検証${w}"))?.textContent || ""`);
      if (!row.includes("原稿未登録（下書き）")) throw new Error("下書きの表示が無い");
      // 旧職種マスタに無い職種は、職種名のまま旧・職種別分析の職種として追加される（推測で別の職種にしない）
      const jm = await evaluate(`fetch("/api/job-marketing").then(r => r.json())`);
      const vo = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const dv = vo.vacancies.find(v => v.job_type === `下書き検証${w}`);
      const dc = jm.categories.filter(c => c.name === `下書き検証${w}`);
      if (dc.length !== 1 || String(dv.category_id) !== String(dc[0].id)) throw new Error("新しい職種が旧職種マスタに追加されていない");
      return `下書きとして保持・旧職種マスタに「下書き検証${w}」を追加（${dv.code}）`;
    });
    await step("Indeed URL→媒体・求人ID→原稿全文→解析→手修正→再解析で上書きしない→確認→連続クリック→登録", async () => {
      if (!vacancyId) throw new Error("募集案件が未作成");
      const jk = w === WIDTHS[0] ? REAL_JK : (REAL_JK.slice(0, 12) + w.toString(16).padStart(4, "0")).slice(0, 16);
      await nav(`/vacancies/${vacancyId}`, "!!document.querySelector('.jv-media')", "詳細");
      await realClick(byText("＋掲載回を追加"), "掲載回を追加");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms")`, "掲載内容のモーダル");
      await typeInto(inModal(".jv-ms-url input"), indeedUrl(jk), "求人URL");
      await waitFor(`document.querySelector(".jm-modal .jv-ms-ids select")?.value === "Indeed"`, "媒体が Indeed になる");
      const got = await evaluate(`[document.querySelector(".jm-modal .jv-ms-ids input[maxlength='100']").value, document.querySelector(".jm-modal .jv-ms-url .is-ok")?.textContent || "", document.querySelector(".jm-modal .jv-ms-title input").value]`);
      if (got[0] !== jk) throw new Error("求人ID（URL）が違う：" + got[0]);
      if (!got[1].includes(jk)) throw new Error("URLから読み取った表示が無い");
      if (got[2] !== "") throw new Error("URLだけでタイトルが入力された：" + got[2]);
      await typeInto(inModal("#jv-ms-body"), MANUSCRIPT, "原稿全文");
      await measure("modal-ms-pasted");
      await realClick(byText("原稿を解析"), "原稿を解析");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms-legend .jv-st")`, "解析結果");
      const parsed = await evaluate(`(() => { const v = id => document.querySelector(".jm-modal #jv-ms-" + id)?.value ?? null;
        const st = id => document.querySelector(".jm-modal #jv-ms-" + id)?.closest(".jv-ms-field")?.className || "";
        return { title: document.querySelector(".jm-modal .jv-ms-title input").value, salary: v("salary"), fo: v("fixed_overtime"), br: v("break_time"), emp: v("employment_type"),
          loc: v("location"), contactSt: st("contact_person"), salarySt: st("salary"), body: document.querySelector(".jm-modal #jv-ms-body").value }; })()`);
      if (parsed.title !== REAL_TITLE) throw new Error("タイトルが抽出されていない：" + parsed.title);
      if (!/固定残業代30,000〜120,000円（20時間相当分）/.test(parsed.salary) || !/20時間を超える残業代は別途支給/.test(parsed.salary)) throw new Error("給与の固定残業代・超過分が欠けた");
      if (!/20時間相当分/.test(parsed.fo) || parsed.br !== "120分" || parsed.emp !== "正社員") throw new Error(`固定残業代・休憩・雇用形態が違う：${parsed.fo}/${parsed.br}/${parsed.emp}`);
      if (!parsed.loc.includes("〒252-0243")) throw new Error("勤務地が違う");
      if (!parsed.contactSt.includes("is-missing")) throw new Error("求人担当者が未取得の表示でない");
      if (!parsed.salarySt.includes("is-auto")) throw new Error("給与が自動入力の表示でない");
      if (parsed.body !== MANUSCRIPT) throw new Error("原稿全文が変わった");
      // 人事担当者が給与を修正 → 再解析しても上書きしない
      await typeInto(inModal("#jv-ms-salary"), "月給27万円〜（手で修正）", "給与を手で修正");
      await realClick(byText("原稿を再解析"), "原稿を再解析");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms-conflict")`, "解析結果との違いの表示");
      const kept = await evaluate(`[document.querySelector(".jm-modal #jv-ms-salary").value, document.querySelector(".jm-modal #jv-ms-salary").closest(".jv-ms-field").className]`);
      if (kept[0] !== "月給27万円〜（手で修正）" || !kept[1].includes("is-edited")) throw new Error("手入力した給与が上書きされた：" + kept[0]);
      await measure("modal-ms-parsed");
      // 長文でも入力欄が狭くならず、解析ボタンが隠れない
      const lay = await evaluate(`(() => { const m = document.querySelector(".jm-modal .jm-modal-body").getBoundingClientRect();
        const ws = [...document.querySelectorAll(".jm-modal .jv-ms-field .jm-input")].map(e => e.getBoundingClientRect().width);
        const b = document.querySelector(".jm-modal #jv-ms-body").getBoundingClientRect();
        return { min: Math.min(...ws), modal: m.width, body: b.width, bodyH: b.height }; })()`);
      const need = w >= 760 ? Math.min(240, lay.modal / 2 - 40) : lay.modal - 60;
      if (lay.min < need) throw new Error(`入力欄が狭い（最小 ${Math.round(lay.min)}px / 画面 ${Math.round(lay.modal)}px）`);
      if (lay.body < lay.modal - 60 || lay.bodyH < 180) throw new Error(`原稿全文の欄が狭い（${Math.round(lay.body)}×${Math.round(lay.bodyH)}）`);
      await realClick(`[...document.querySelectorAll(".jm-modal .jv-ms-conflict button")].find(b => b.textContent.includes("手入力の値のまま"))`, "手入力の値のまま");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await waitFor(`!!document.querySelector(".jm-modal .jv-confirm-table")`, "確認画面");
      const conf = await evaluate(`document.querySelector(".jm-modal .jv-confirm-table").innerText`);
      for (const t of [jk, REAL_TITLE, "月給27万円〜（手で修正）", "120分", "正社員"]) if (!conf.includes(t)) throw new Error("確認画面に無い：" + t);
      if (!/求人担当者\s*未取得/.test(conf)) throw new Error("確認画面で求人担当者が未取得になっていない");
      await measure("modal-ms-confirm");
      // 連続クリック（2回続けて押す）でも1件だけ登録
      const btn = await evaluate(`(() => { const b = [...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.includes("この内容で登録")); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      for (let i = 0; i < 2; i += 1) for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: btn.x, y: btn.y, button: "left", clickCount: 1 });
      await waitFor(`!document.querySelector(".jm-modal")`, "登録");
      await sleep(300);
      const same = await evaluate(`fetch("/api/job-vacancies/${vacancyId}").then(r => r.json()).then(d => d.postings.filter(p => p.media_job_id === ${JSON.stringify(jk)}))`);
      if (same.length !== 1) throw new Error("同じ求人IDの掲載回が " + same.length + " 件");
      const d = await evaluate(`fetch("/api/job-postings/${same[0].id}").then(r => r.json())`);
      if (d.current.body !== MANUSCRIPT.trim()) throw new Error("保存した原稿全文が違う");
      if (d.current.url !== indeedUrl(jk) || d.current.salary !== "月給27万円〜（手で修正）" || d.current.contact_person !== null) throw new Error("保存した項目が違う");
      return `求人#${same[0].id}（求人ID ${jk}）`;
    });
    await step("掲載回の原稿を編集→新しい版（過去の版は残る・変更項目と日時）", async () => {
      const list = await evaluate(`fetch("/api/job-vacancies/${vacancyId}").then(r => r.json()).then(d => d.postings.filter(p => p.media_job_id).map(p => p.id))`);
      const pid = list.at(-1);
      await nav(`/jobs/${pid}`, "!!document.querySelector('.jp-facts')", "求人詳細");
      const chip = await evaluate(`[...document.querySelectorAll(".jp-id")].map(e => e.textContent).join("|")`);
      if (!chip.includes("求人ID（URL）")) throw new Error("求人ID（URL）の表示が無い：" + chip);
      await realClick(byText("求人原稿を編集"), "求人原稿を編集");
      await waitFor(`!!document.querySelector(".jm-modal .jv-ms #jv-ms-break_time")`, "編集画面");
      await measure("modal-ms-edit");
      await typeInto(inModal("#jv-ms-break_time"), "90分", "休憩時間");
      await typeInto(`[...document.querySelectorAll(".jm-modal label")].find(l => l.textContent.startsWith("修正内容")).querySelector("input")`, "休憩時間を修正", "修正内容");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await waitFor(`!!document.querySelector(".jm-modal .jp-diff")`, "保存前の確認（変更する項目）");
      const diff = await evaluate(`document.querySelector(".jm-modal .jp-diff").innerText`);
      if (!diff.includes("休憩時間") || !diff.includes("120分") || !diff.includes("90分")) throw new Error("確認画面に変更前後が無い：" + diff.slice(0, 80));
      await measure("modal-revision-confirm");
      await realClick(byText("新しい版として保存"), "新しい版として保存");
      await waitFor(`!document.querySelector(".jm-modal") && document.body.innerText.includes("第2版として保存")`, "第2版");
      const d = await evaluate(`fetch("/api/job-postings/${pid}").then(r => r.json())`);
      if (d.revisions.length !== 2 || d.revisions[1].break_time !== "120分" || d.current.break_time !== "90分") throw new Error("版の履歴が違う");
      if (JSON.stringify(d.revisions[0].changes.map(c => c.key)) !== JSON.stringify(["break_time"])) throw new Error("変更項目が違う：" + d.revisions[0].changes.map(c => c.key));
      const shown = await evaluate(`document.body.innerText.includes("休憩時間") && document.body.innerText.includes("120分") && document.body.innerText.includes("90分")`);
      if (!shown) throw new Error("修正履歴に変更項目が表示されない");
      await measure("posting-detail-v2");
      // 参照番号を後から登録（1回だけ。確認してから登録）
      await realClick(byText("参照番号を登録"), "参照番号を登録");
      await typeInto(`[...document.querySelectorAll(".jm-modal label")].find(l => l.textContent.startsWith("求人ID・参照番号"))?.querySelector("input")`, `REF-${w}`, "参照番号");
      await measure("modal-jobid");
      await realClick(byText("内容を確認する"), "内容を確認する");
      await realClick(byText("この番号で登録"), "この番号で登録");
      await waitFor(`!document.querySelector(".jm-modal") && [...document.querySelectorAll(".jp-id")].some(e => e.textContent.includes("REF-${w}"))`, "参照番号の表示");
      if (await evaluate(`!![...document.querySelectorAll("button")].find(b => b.textContent === "参照番号を登録")`)) throw new Error("登録後も登録ボタンが残る");
      return `第2版（${d.revisions[0].created_at}）・参照番号 REF-${w}`;
    });
    await step("移行：未所属の求人→候補（勤務地）→旧職種の確認→所属", async () => {
      await nav("/vacancies?view=unassigned", "!!document.querySelector('.jv-row') || !!document.querySelector('.jp-empty')", "移行");
      await measure("vacancies-migration");
      const sel = `[...document.querySelectorAll(".jv-row")].find(r => r.textContent.includes("fic-a072"))?.querySelector("button")`;
      if (!(await evaluate(`!!(${sel})`))) return migrated ? "移行済み（前の幅で実施）" : (() => { throw new Error("fic-a072 が未所属の一覧に無い"); })();
      await realClick(sel, "所属させる");
      await waitFor(`!!document.querySelector(".jm-modal .jv-cand")`, "候補");
      const first = await evaluate(`document.querySelector(".jm-modal .jv-cand").textContent`);
      if (!first.includes("ときがわ町") && !first.includes("勤務地が一致")) throw new Error("勤務地の一致する候補が先頭でない：" + first);
      await measure("modal-assign");
      if (migrated) { await realClick(byText("キャンセル"), "キャンセル"); return "候補の表示のみ（所属は前の幅で実施）"; }
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "所属させる")`, "所属させる");
      await waitFor(`!!document.querySelector(".jm-modal .jm-alert")`, "旧職種の違いの確認");
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-alert label")][0]`, "確認しました");
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "所属させる")`, "所属させる");
      await waitFor(`!document.querySelector(".jm-modal") && document.body.innerText.includes("所属させました")`, "所属");
      migrated = true;
      return first.trim();
    });
    await step("分析：募集案件→掲載回→原稿版、変更を含む月・縦線・前後比較", async () => {
      const ov = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const hvac = ov.postings.find(p => p.job_id === "fic-hvac-1");
      await nav(`/job-marketing?view=vacancy&vacancy=${hvac.vacancy_id}&posting_id=${hvac.id}&rev=2`, "!!document.querySelector('.jv-chart')", "分析");
      const text = await evaluate("document.body.innerText");
      if (!text.includes("変更を含む月（内訳なし）")) throw new Error("変更を含む月の表示が無い");
      if (!text.includes("原稿変更（第2版）") || !text.includes("有料へ切替")) throw new Error("縦線の一覧が無い");
      if (!(text.includes("変更前：2026年8月") && text.includes("変更後：2026年11月"))) throw new Error("前後比較の基準月が違う");
      await measure("analysis");
      await realClick(`[...document.querySelectorAll(".jv-pill")].find(b => b.textContent.trim() === "すべて")`, "掲載媒体 すべて");
      await realClick(byText("旧・職種別分析", "[role=tab]"), "旧・職種別分析"); // 切替タブ（.jv-htab）
      await waitFor(`!!document.querySelector(".jm-kpis") || document.body.innerText.includes("職種")`, "旧・職種別分析");
      return "変更前 8月／変更後 11月";
    });
    await step("CSV取込：登録先（募集案件・B）→登録→同じCSVは CSV-E001", async () => {
      await nav("/job-marketing?view=vacancy", "!!document.querySelector('.jv-chart') ||!!document.querySelector('.jv-drill')", "分析");
      await realClick(byText("CSV取込"), "CSV取込");
      await waitFor(`!!document.querySelector(".jm-drop")`, "CSV取込モーダル");
      const name = `JobsCampaigns_20261101_20261130_${w}.csv`;
      await dropCsv(name);
      await waitFor(`!!document.querySelector(".jv-target")`, "登録先の表示");
      if (csvDone) {
        await waitFor(`!!document.querySelector(".jv-csv-problem") || document.body.innerText.includes("登録済み")`, "同じCSVの判定");
        const t = await evaluate(`document.querySelector(".jm-modal").innerText`);
        await measure("modal-csv-duplicate");
        await realClick(byText("キャンセル"), "キャンセル");
        if (!/CSV-E00[12]|登録済み/.test(t)) throw new Error("同じCSVの判定が表示されない");
        return "登録済みの判定を表示";
      }
      const ov = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const hvacVac = ov.vacancies.find(v => v.title.includes("空調"));
      const optText = await evaluate(`[...document.querySelector(".jv-target select").options].find(o => o.value === ${JSON.stringify(hvacVac.id)})?.textContent || ""`);
      if (!optText.startsWith(hvacVac.code + " ")) throw new Error("CSV取込先の選択肢に管理番号が無い：" + optText);
      await selectValue(`document.querySelector(".jv-target select")`, `o.value === ${JSON.stringify(hvacVac.id)}`, "登録先の募集案件");
      await waitFor(`!!document.querySelector(".jv-target .jv-relation")`, "旧掲載の扱い");
      await realClick(`[...document.querySelectorAll(".jv-target .jv-relation label")].find(l => l.textContent.includes("B："))`, "B：同時に掲載");
      await realClick(`[...document.querySelectorAll(".jm-modal label")].find(l => l.textContent.includes("無料") && l.closest(".jm-seg"))`, "掲載種別 無料");
      await measure("modal-csv-target");
      await waitFor(`document.querySelector(".jm-check-status")?.textContent.includes("取り込めます")`, "確認の完了", 10000);
      await realClick(`[...document.querySelectorAll(".jm-modal .jm-actions button")].find(b => b.textContent.trim() === "登録する")`, "登録する");
      await waitFor(`!document.querySelector(".jm-drop") && document.body.innerText.includes("新しい掲載回 1件")`, "取込");
      csvDone = true;
      // 同じCSVをもう一度：CSV-E001
      await realClick(byText("CSV取込"), "CSV取込");
      await waitFor(`!!document.querySelector(".jm-drop")`, "CSV取込モーダル");
      await dropCsv(name);
      await waitFor(`document.body.innerText.includes("登録済み") || !!document.querySelector(".jv-csv-problem")`, "同じCSVの判定", 10000);
      await realClick(byText("キャンセル"), "キャンセル");
      return "新しい掲載回を作成・同じCSVは登録済み";
    });
    await step("応募者：求人の選択欄に「募集案件のみ（掲載回不明）」", async () => {
      await nav("/candidates/900012?view=detail", "document.body.innerText.includes('応募経路')", "応募者詳細");
      await realClick(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "編集" && b.closest("section, div")?.textContent.includes("応募経路"))`, "応募経路の編集");
      await waitFor(`!!document.querySelector("select[name=job_posting]")`, "求人の選択欄");
      const has = await evaluate(`[...document.querySelectorAll("select[name=job_posting] option")].some(o => o.value.startsWith("v:") && o.textContent.includes("掲載回不明"))`);
      if (!has) throw new Error("募集案件のみの選択肢が無い");
      // 管理番号のある掲載回・募集案件は、選択肢の先頭に番号を表示する（番号の無い未所属の求人は従来どおり）
      const opts = await evaluate(`[...document.querySelectorAll("select[name=job_posting] option")].filter(o => o.value).map(o => [o.value, o.textContent])`);
      const codeOf = new Map((await evaluate(`fetch("/api/job-postings").then(r => r.json()).then(d => d.postings.filter(p => p.code).map(p => [p.id, p.code]))`)));
      const bad = opts.filter(([v, t]) => v.startsWith("v:") ? !/^募集案件：\S+\d{3} /.test(t) : codeOf.has(v) && !t.startsWith(codeOf.get(v) + " "));
      if (bad.length || !opts.some(([v]) => v.startsWith("v:"))) throw new Error("応募者の求人選択に管理番号が無い：" + bad.slice(0, 3).map(x => x[1]).join(" | "));
      await measure("candidate-picker");
      // 募集案件だけを選んで保存し、APIで現在のひも付けを確認する（Codex 指摘：画面から保存まで確認）
      const choice = await evaluate(`[...document.querySelectorAll("select[name=job_posting] option")].find(o => o.value.startsWith("v:")).value`);
      await selectValue(`document.querySelector("select[name=job_posting]")`, `o.value === ${JSON.stringify(choice)}`, "募集案件のみ");
      await realClick(`[...document.querySelectorAll("button")].filter(b => b.getBoundingClientRect().width > 0).find(b => b.textContent.includes("この内容を保存する"))`, "保存");
      await waitFor(`fetch("/api/candidates/900012/job-posting").then(r => r.json()).then(d => d.current_vacancy && d.current_vacancy.id === ${JSON.stringify(choice.slice(2))})`, "募集案件だけのひも付けの保存");
      return "募集案件のみで保存";
    });
    await step("所属の変更（募集案件の詳細から・理由が必須）", async () => {
      const ov = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const sales = ov.vacancies.find(v => v.title.includes("ルート営業"));
      const before = (await evaluate(`fetch("/api/job-vacancies/${sales.id}").then(r => r.json())`)).postings.length;
      if (!before) return "所属済みの掲載回なし（前の幅で移動済み）";
      await nav(`/vacancies/${sales.id}`, "!!document.querySelector('.jv-media')", "営業の詳細");
      await realClick(`[...document.querySelectorAll(".jv-row-act button")].find(b => b.textContent.trim() === "所属を変更")`, "所属を変更");
      await waitFor(`!!document.querySelector(".jm-modal select")`, "所属の変更");
      await measure("modal-assign-change");
      const other = ov.vacancies.find(v => v.id !== sales.id && v.status === "open" && v.category_id === sales.category_id) || ov.vacancies.find(v => v.id !== sales.id && v.status === "open");
      await selectValue(`[...document.querySelectorAll(".jm-modal select")].at(-1)`, `o.value === ${JSON.stringify(other.id)}`, "所属先");
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "所属させる")`, "所属させる（理由なし）");
      await waitFor(`!!document.querySelector(".jm-modal .jm-error")`, "理由が必須");
      await typeInto(`[...document.querySelectorAll(".jm-modal label.jm-block")].find(l => l.textContent.startsWith("理由")).querySelector("input")`, "検証：所属の訂正", "理由");
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "所属させる")`, "所属させる");
      if (await evaluate(`!!document.querySelector(".jm-modal .jm-alert")`)) {
        await realClick(`[...document.querySelectorAll(".jm-modal .jm-alert label")][0]`, "確認しました");
        await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "所属させる")`, "所属させる");
      }
      await waitFor(`!document.querySelector(".jm-modal") && document.body.innerText.includes("所属を変更しました")`, "所属の変更");
      const after = (await evaluate(`fetch("/api/job-vacancies/${sales.id}").then(r => r.json())`)).postings.length;
      if (after !== before - 1) throw new Error(`所属の数が違う ${before}→${after}`);
      return "所属を変更（履歴に記録）";
    });
    await step("実績の割当の訂正（求人詳細から）", async () => {
      const ov = await evaluate(`fetch("/api/job-vacancies").then(r => r.json())`);
      const hvac = ov.postings.find(p => p.job_id === "fic-hvac-1");
      await nav(`/jobs/${hvac.id}`, "!!document.querySelector('.jp-detail-head')", "求人詳細");
      await evaluate(`[...document.querySelectorAll("details")].forEach(d => { if (d.textContent.includes("求人分析の実績")) d.open = true; }); true`);
      await realClick(`[...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "この実績の割当を訂正")`, "割当を訂正");
      await waitFor(`!!document.querySelector(".jm-modal") && document.querySelector(".jm-modal").innerText.includes("置き換え済み")`, "訂正の画面");
      await measure("modal-move-record");
      await realClick(`[...document.querySelectorAll(".jm-modal button")].find(b => b.textContent.trim() === "キャンセル")`, "キャンセル");
      return "訂正の画面を表示";
    });
    await step("求人一覧（終了タブ）・求人詳細（所属の募集案件）", async () => {
      await nav("/jobs?view=all", "!!document.querySelector('.jp-list')", "求人一覧");
      await typeInto(`document.querySelector(".jp-search")`, "工26001", "求人一覧の検索");
      await waitFor(`document.querySelectorAll(".jp-row:not(.jp-head)").length >= 1 && [...document.querySelectorAll(".jp-row:not(.jp-head) .nks-code")].every(c => c.textContent.startsWith("工26001-"))`, "求人一覧の検索結果");
      await measure("jobs-search");
      await nav("/jobs?view=ended", "!!document.querySelector('.jp-list')", "求人一覧");
      await measure("jobs-ended");
      const link = await evaluate(`!!document.querySelector(".jv-parent-link")`);
      await nav(`/vacancies${vacancyId ? "/" + vacancyId : ""}`, "!!document.querySelector('.jv-page')", "詳細");
      return link ? "所属の表示あり" : "（終了の掲載回なし）";
    });
  }
} finally {
  const failed = results.filter(r => !r.ok);
  fs.writeFileSync(path.join(out, "verify-vacancies.json"), JSON.stringify({ app, widths: WIDTHS, results, jsErrors }, null, 1));
  console.log(`\n${results.length - failed.length}/${results.length} PASS（JavaScript エラー ${jsErrors.length}件）。スクリーンショット: ${path.join(out, "shots")}`);
  for (const e of jsErrors.slice(0, 5)) console.log("  JS: " + e);
  process.exitCode = failed.length || jsErrors.length ? 1 : 0;
  // ブラウザの終了を待ってから終わる（プロファイルを使い続けないように）
  spawnSync("taskkill", ["/pid", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
  process.exit();
}
