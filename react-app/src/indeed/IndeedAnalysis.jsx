// Indeed 求人分析（2026/12 改修）。分析は Indeed に限定し、①月別推移 ②無料・有料の比較 ③原稿更新の前後比較 の3画面にする。
// * 集計は shared/indeedAnalysis.mjs（既存の求人分析のルール：未取得と0件の区別・日割りしない・重複は合算しない）。
// * 実績の手入力・CSV取込は既存の画面（RecordForm・CsvImport）をそのまま使う。他媒体の管理・実績は変更しない。
// * 操作説明は上部の「マニュアル」に集約し、通常画面には説明文を置かない（判断に必要な注意だけ表示する）。
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { addDays, monthLabel, planResolver, todayTokyo } from "../../../shared/jobMarketing.mjs";
import {
  DEFAULT_WINDOW, VIEW_METRICS, WINDOW_OPTIONS, buildScopes, compareRanges, compareWindows, confounders, diffRow, displayMonths, jpDate, mdLabel,
  monthlyRows, perDay, planSegments, planSwitches, rangeAggregate, rangeLabel, revisionChanges, scopeRecords, termLabel, termOf, termsWithData, trimLeadingEmpty,
} from "../../../shared/indeedAnalysis.mjs";
import { marketingApi, errorText } from "../marketing/marketingApi";
import { vacanciesApi } from "../vacancies/vacanciesApi";
import { postingsApi } from "../postings/postingsApi";
import CsvImport from "../marketing/CsvImport";
import { PlanDialog, RecordForm } from "../marketing/MarketingForms";
import "../marketing/marketing.css";
import "./indeed.css";

const TABS = [["month", "月別推移"], ["plan", "無料・有料"], ["revision", "原稿更新"]];
const PLAN_NAMES = { free: "無料", paid: "有料", unknown: "不明", stopped: "停止", mixed: "混在" };
const SP = "　"; // 全角の空白（日付と見出しの区切り）

// ---------- 数値の表示（未取得と0を区別する） ----------
const NA = () => <span className="ia-na">未取得</span>;
const num = (v, digits = 0) => v == null ? <NA /> : v.toLocaleString("ja-JP", { maximumFractionDigits: digits, minimumFractionDigits: digits });
const pct = v => v == null ? "—" : `${v.toFixed(2)}%`;
const yen = v => v == null ? <NA /> : `${Math.round(v).toLocaleString("ja-JP")}円`;
const unitYen = v => v == null ? "—" : `${Math.round(v).toLocaleString("ja-JP")}円`;
const signed = (v, digits, unit) => {
  if (v == null) return "—";
  const s = Math.abs(v).toLocaleString("ja-JP", { maximumFractionDigits: digits, minimumFractionDigits: digits });
  return `${v > 0 ? "+" : v < 0 ? "−" : "±"}${s}${unit}`;
};
const tone = v => v == null || v === 0 ? "" : v > 0 ? "is-plus" : "is-minus";

// 比較表の1行（合計または1日平均）
function MetricCells({ agg, perDayMode }) {
  if (!agg) return <td colSpan={7} className="ia-muted">期間なし</td>;
  if (agg.status === "unsplit") return <td colSpan={7} className="ia-muted">月合計などの期間合計しかないため分けられません（日割りしません）</td>;
  if (agg.status === "overlap") return <td colSpan={7} className="ia-alert">期間が重なる実績があるため合算していません</td>;
  if (agg.status === "empty") return <td colSpan={7} className="ia-muted">実績なし（未取得）</td>;
  const v = perDayMode ? perDay(agg) : agg.totals;
  const d = perDayMode ? 1 : 0;
  return (
    <>
      <td>{agg.covered_days}日{agg.covered_days < agg.expected_days && <small className="ia-warn">／{agg.expected_days}日中</small>}</td>
      <td className="ia-key">{num(v.applies, perDayMode ? 2 : 0)}</td>
      <td>{num(v.impressions, d)}</td>
      <td>{num(v.clicks, d)}</td>
      <td>{pct(agg.rates.ctr)}</td>
      <td>{perDayMode ? (v.cost == null ? <NA /> : `${v.cost.toLocaleString("ja-JP", { maximumFractionDigits: 0 })}円`) : yen(v.cost)}</td>
      <td>{unitYen(agg.unit_cost)}</td>
    </>
  );
}
function DiffCells({ before, after, perDayMode }) {
  const ok = before?.status === "ok" && after?.status === "ok";
  if (!ok) return <td colSpan={7} className="ia-muted">比較できません</td>;
  const d = diffRow(before, after, { perDayMode });
  const dig = perDayMode ? 1 : 0;
  return (
    <>
      <td>{signed(d.covered_days, 0, "日")}</td>
      <td className={`ia-key ${tone(d.applies)}`}>{signed(d.applies, perDayMode ? 2 : 0, "")}</td>
      <td className={tone(d.impressions)}>{signed(d.impressions, dig, "")}</td>
      <td className={tone(d.clicks)}>{signed(d.clicks, dig, "")}</td>
      <td className={tone(d.ctr)}>{signed(d.ctr, 2, "pt")}</td>
      <td>{signed(d.cost, 0, "円")}</td>
      <td>{signed(d.unit_cost, 0, "円")}</td>
    </>
  );
}
const CompareHead = ({ first = "比較期間" }) => (
  <thead><tr><th>{first}</th><th>日数</th><th>応募完了</th><th>表示回数</th><th>クリック</th><th>クリック率</th><th>費用</th><th>応募単価</th></tr></thead>
);

// 比較期間の日数と、合計／1日平均の切替
function WindowControls({ windowDays, setWindowDays, perDayMode, setPerDayMode, allowAll }) {
  return (
    <div className="ia-ctrl">
      <select aria-label="比較期間" value={String(windowDays)} onChange={e => setWindowDays(e.target.value === "all" ? "all" : Number(e.target.value))}>
        {WINDOW_OPTIONS.map(n => <option key={n} value={n}>前後各{n}日間</option>)}
        {allowAll && <option value="all">切替前後の期間全体</option>}
      </select>
      <div className="ia-seg" role="group" aria-label="表示">
        <button type="button" className={perDayMode ? "" : "is-on"} aria-pressed={!perDayMode} onClick={() => setPerDayMode(false)}>合計</button>
        <button type="button" className={perDayMode ? "is-on" : ""} aria-pressed={perDayMode} onClick={() => setPerDayMode(true)}>1日平均</button>
      </div>
    </div>
  );
}

// ---------- マニュアル（実際の画面の画像） ----------
const MANUAL = [
  { key: "month", label: "月別推移", img: "/manual/indeed-month.png",
    text: ["上部で求人を選び、グラフ右上で「応募完了・クリック・表示回数」を切り替えます。", "期は8月〜翌7月です。破線が期の境目で、推移は続けて表示します。表の「あり」で変更履歴を開きます。無料・有料の切替から比較画面へ、原稿更新から求人詳細の該当版へ移動します。", "「未取得」はデータが無いこと、「0」は0件です。月の途中だけの実績は「○/○日分」と表示します。"] },
  { key: "plan", label: "無料・有料", img: "/manual/indeed-plan.png",
    text: ["無料掲載と有料掲載が切り替わった日の前後を比べます。切替が複数ある場合は、上のボタンで選びます。", "比較期間は前後7・14・15・30日、または切替前後の期間全体です。日数が違うときは「1日平均」で比べます。", "月合計しかない期間は日割りしないため、月の途中の切替では「分けられません」と表示します。"] },
  { key: "revision", label: "原稿更新", img: "/manual/indeed-revision.png",
    text: ["求人原稿を更新した日（版の登録日）の前後の実績と、変更した内容を表示します。", "同じ期間に有料化や別の更新があると、原稿だけの効果とは判断できないため注意を表示します。", "原稿の更新は、求人一覧の求人詳細で「新しい版」を登録します。"] },
  { key: "entry", label: "実績入力・CSV", img: "/manual/indeed-entry.png",
    text: ["「CSV取込」で Indeed の EngagementSummary（日別）・JobsCampaigns（求人別の期間合計）・旧管理CSVを取り込みます。", "「実績入力」は手入力です。空欄は未取得として保存し、0件とは区別します。", "同じ求人・同じ期間の実績が既にある場合は、置き換えるか確認します（CSVと手入力を二重に数えません）。"] },
];
function Manual({ initial = "month", onClose }) {
  const [tab, setTab] = useState(initial);
  const [zoom, setZoom] = useState(false);
  const page = MANUAL.find(m => m.key === tab) || MANUAL[0];
  useEffect(() => {
    const onKey = e => { if (e.key === "Escape") { if (zoom) setZoom(false); else onClose(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, zoom]);
  return (
    <div className="jm-backdrop ia-manual-backdrop" onClick={onClose}>
      <div className="ia-manual" role="dialog" aria-modal="true" aria-label="操作マニュアル" onClick={e => e.stopPropagation()}>
        <div className="ia-cap"><h2>操作マニュアル</h2><button type="button" className="ia-btn ia-push" onClick={onClose}>閉じる</button></div>
        <div className="ia-tabs" role="tablist">
          {MANUAL.map(m => <button key={m.key} type="button" role="tab" aria-selected={tab === m.key} className={tab === m.key ? "is-on" : ""} onClick={() => { setTab(m.key); setZoom(false); }}>{m.label}</button>)}
        </div>
        <ul className="ia-manual-text">{page.text.map(t => <li key={t}>{t}</li>)}</ul>
        <button type="button" className={`ia-shot${zoom ? " is-zoom" : ""}`} onClick={() => setZoom(z => !z)} aria-label={zoom ? "画像を縮小" : "画像を拡大"}>
          <img src={page.img} alt={`${page.label}の画面の例（架空のデータ）`} />
        </button>
        <p className="ia-muted ia-small">画像は架空のデータの画面です。画像を押すと拡大・縮小します。</p>
      </div>
    </div>
  );
}

// ---------- ① 月別推移 ----------
function MonthHistory({ row, onPlan }) {
  const dialog = React.useRef(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open) dialog.current?.showModal(); }, [open]);
  const location = useLocation();
  const events = [...row.switches, ...row.changes].sort((a,b) => a.date.localeCompare(b.date));
  const plans = row.switches.length ? [...new Set(row.switches.flatMap(s => s.date.endsWith("-01") ? [s.to] : [s.from, s.to]))] : [row.plan];
  return <>
    <span className="ia-marks">
      <span className="ia-plan-tags">{plans.map(plan => plan
        ? <span key={plan} className={plan === "paid" ? "ia-badge is-paid" : "ia-badge"}>{PLAN_NAMES[plan]}</span>
        : <span key="empty" className="ia-muted">—</span>)}</span>
      {events.length ? <button className="ia-link" type="button" aria-haspopup="dialog"
        aria-label={monthLabel(row.month) + " 変更あり"} onClick={() => setOpen(true)}>あり</button>
        : <span className="ia-muted">なし</span>}
    </span>
    {open && <dialog onClose={() => setOpen(false)} ref={dialog} className="ia-history" aria-label="変更履歴">
      <div className="ia-cap"><h2>{monthLabel(row.month)}{SP}変更履歴</h2>
        <button type="button" className="ia-btn ia-push" onClick={() => dialog.current.close()}>閉じる</button>
      </div>
      <table><thead><tr><th>日付</th><th>変更内容</th></tr></thead>
        <tbody>{events.map(e => <tr key={e.to ? "plan-" + e.date : "rev-" + e.id}>
          <td>{e.date.replaceAll("-", "/")}</td>
          <td>{e.to ? <button className="ia-link" type="button" onClick={() => {dialog.current.close(); onPlan(e.date);}}>
            {PLAN_NAMES[e.from]} → {PLAN_NAMES[e.to]} ›</button>
            : <Link className="ia-link" to={"/jobs/" + encodeURIComponent(e.posting_id) + "?revision=" + encodeURIComponent(e.id)}
                state={{from:location.pathname + location.search}}>原稿更新（第{e.revision_no}版） ›</Link>}
          </td>
        </tr>)}</tbody>
      </table>
    </dialog>}
  </>;
}

function MonthView({ rows, metric, setMetric, term, setTerm, terms, onPlan, onRevision }) {
  const max = Math.max(1, ...rows.map(r => (r.status === "ok" ? r.totals[metric] || 0 : 0)));
  const first = rows[0]?.month, last = rows[rows.length - 1]?.month;
  const sub = r => r.switches.length ? r.switches.map(s => s.to === "paid" ? "有料切替" : "無料に戻す").join("・")
    : r.changes.length ? "原稿更新" : PLAN_NAMES[r.plan] || "";
  return (
    <>
      <section className="ia-card">
        <div className="ia-cap">
          <h2>{first && last ? (first === last ? monthLabel(first) : `${monthLabel(first)}〜${monthLabel(last)}`) : "月別推移"}</h2>
          <select aria-label="表示する期間" value={term} onChange={e => setTerm(e.target.value)}>
            <option value="recent">直近12か月</option>
            {terms.map(t => <option key={t} value={String(t)}>{termLabel(t)}</option>)}
          </select>
          <div className="ia-seg ia-push" role="group" aria-label="グラフの指標">
            {Object.entries(VIEW_METRICS).map(([k, l]) => <button key={k} type="button" className={metric === k ? "is-on" : ""} aria-pressed={metric === k} onClick={() => setMetric(k)}>{l}</button>)}
          </div>
        </div>
        <div className="ia-bars" role="img" aria-label={`月別の${VIEW_METRICS[metric]}`}>
          {rows.map((r, i) => {
            const v = r.status === "ok" ? r.totals[metric] : null;
            const h = v == null ? 0 : Math.max(v > 0 ? 3 : 0, (86 * v) / max);
            const jump = r.switches.length ? () => onPlan(r.switches[r.switches.length - 1].date) : r.changes.length ? () => onRevision(r.changes[r.changes.length - 1].id) : null;
            const Tag = jump ? "button" : "div";
            return (
              <Tag key={r.month} type={jump ? "button" : undefined} onClick={jump || undefined}
                className={`ia-bar${r.term_start && i > 0 ? " is-term" : ""}${jump ? " is-link" : ""}`} data-term={r.term_start && i > 0 ? `${r.term}期` : undefined}
                title={`${monthLabel(r.month)} ${VIEW_METRICS[metric]} ${v == null ? (r.status === "overlap" ? "期間重複" : "未取得") : v.toLocaleString("ja-JP")}`}>
                <span className="ia-bar-area">
                  <strong>{r.status === "overlap" ? "重複" : v == null ? "—" : v.toLocaleString("ja-JP")}</strong>
                  <i style={{ height: `${h}px` }} className={r.plan === "paid" || r.switches.some(s => s.to === "paid") ? "is-paid" : ""} />
                </span>
                <span className="ia-bar-month">{Number(r.month.slice(5, 7))}月</span>
                <small className="ia-bar-sub">{sub(r)}</small>
              </Tag>
            );
          })}
        </div>
      </section>
      <section className="ia-card">
        <div className="ia-cap"><h2>月別実績</h2><small className="ia-push ia-muted">期は8月〜翌7月（{termLabel(termOf(rows[rows.length - 1]?.month || "2026-08"))}）</small></div>
        <div className="ia-scroll">
          <table className="ia-table">
            <thead><tr><th>掲載月</th><th className="ia-left">掲載・変更点</th><th>応募完了</th><th>表示回数</th><th>クリック</th><th>クリック率</th><th>費用</th><th>応募単価</th></tr></thead>
            <tbody>
              {rows.slice().reverse().map(r => (
                <tr key={r.month} className={r.term_start ? "is-term-start" : ""}>
                  <td>
                    <span className="ia-month">{monthLabel(r.month)}</span>
                    {r.term_start && <span className="ia-term">{r.term}期</span>}
                    {r.in_progress && <span className="ia-chip">集計途中</span>}
                    {!r.in_progress && r.status === "ok" && r.missing_dates.length > 0 && <span className="ia-chip is-warn" title="記録の無い日は0件として扱っていません">{r.covered_days}/{r.expected_days}日分</span>}
                    {r.status === "ok" && r.data_kind === "period" && <span className="ia-chip is-muted" title="日別ではなく期間合計の実績">期間合計</span>}
                    {r.spanning.length > 0 && <span className="ia-chip is-warn" title="月をまたぐ期間合計は日割りせず、月別には計上していません">月またぎ未計上</span>}
                  </td>
                  <td className="ia-left">
                    <MonthHistory row={r} onPlan={onPlan} />
                  </td>
                  {r.status === "ok" ? (
                    <>
                      <td className="ia-key">{num(r.totals.applies)}</td><td>{num(r.totals.impressions)}</td><td>{num(r.totals.clicks)}</td>
                      <td>{pct(r.rates.ctr)}</td><td>{yen(r.totals.cost)}</td><td>{unitYen(r.unit_cost)}</td>
                    </>
                  ) : r.status === "overlap" ? <td colSpan={6} className="ia-alert">期間が重なる実績があるため合算していません（実績入力・CSV取込で置き換えてください）</td>
                    : <td colSpan={6} className="ia-muted">{r.future ? "" : "未取得"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

// ---------- ② 無料・有料 ----------
function PlanView({ records, segments, switches, selected, onSelect, changes, asOf, planAt, windowDays, setWindowDays, perDayMode, setPerDayMode, onPlanDialog, scope }) {
  const sw = switches.find(s => s.date === selected) || switches[switches.length - 1] || null;
  const windows = sw ? compareWindows(sw.date, { days: windowDays, asOf, floor: sw.before.start, ceil: sw.after.end }) : null;
  const cmp = sw ? compareRanges(records, windows, { asOf, planAt }) : null;
  const shown = segments.filter(s => s.status && s.start <= asOf);
  const inWindow = windows ? changes.filter(c => c.date >= (windows.before?.start || sw.date) && c.date <= (windows.after?.end || sw.date)) : [];
  return (
    <>
      {switches.length > 1 && (
        <div className="ia-pick" role="group" aria-label="切替日">
          {switches.map(s => <button key={s.date} type="button" className={sw?.date === s.date ? "is-on" : ""} onClick={() => onSelect(s.date)}>{jpDate(s.date)}{SP}{PLAN_NAMES[s.from]} → {PLAN_NAMES[s.to]}</button>)}
        </div>
      )}
      {!sw ? (
        <section className="ia-card ia-pad">
          <p className="ia-lead">この求人では、無料と有料の切替がまだありません。</p>
          <button type="button" className="ia-btn" onClick={onPlanDialog}>掲載状態を変更</button>
        </section>
      ) : (
        <section className="ia-card">
          <div className="ia-cap">
            <h2>{jpDate(sw.date)}{SP}{sw.to === "paid" ? "有料掲載を開始" : "無料掲載に変更"}</h2>
            <WindowControls {...{ windowDays, setWindowDays, perDayMode, setPerDayMode }} allowAll />
          </div>
          <div className="ia-scroll">
            <table className="ia-table">
              <CompareHead />
              <tbody>
                <tr><td>{PLAN_NAMES[sw.from]}{SP}{windows.before ? rangeLabel(windows.before.start, windows.before.end) : ""}</td><MetricCells agg={cmp.before} perDayMode={perDayMode} /></tr>
                <tr><td>{PLAN_NAMES[sw.to]}{SP}{windows.after ? rangeLabel(windows.after.start, windows.after.end) : ""}</td><MetricCells agg={cmp.after} perDayMode={perDayMode} /></tr>
                <tr className="ia-diff"><td>増減{perDayMode ? "（1日平均）" : ""}</td><DiffCells before={cmp.before} after={cmp.after} perDayMode={perDayMode} /></tr>
              </tbody>
            </table>
          </div>
          <Notes items={[
            cmp.before && cmp.after && cmp.before.covered_days !== cmp.after.covered_days && !perDayMode ? "前後で日数が違います。「1日平均」で比べてください。" : null,
            inWindow.length ? `この期間に原稿更新（${inWindow.map(c => mdLabel(c.date)).join("・")}）もあります。掲載方法だけの効果とは判断できません。` : null,
            cmp.after?.in_progress ? `${PLAN_NAMES[sw.to]}の期間は今日（${jpDate(asOf)}）までの実績です。` : null,
          ]} />
        </section>
      )}
      {shown.length > 0 && (
        <section className="ia-card">
          <div className="ia-cap"><h2>掲載期間の一覧</h2><small className="ia-muted">{scope.postingIds.length > 1 ? `掲載回${scope.postingIds.length}件の合計` : ""}</small></div>
          <div className="ia-scroll">
            <table className="ia-table">
              <CompareHead first="掲載種別・期間" />
              <tbody>
                {shown.slice().reverse().map(s => {
                  const end = s.end > asOf ? asOf : s.end;
                  const agg = rangeAggregate(records, { start: s.start, end, asOf, planAt, strict: true });
                  return (
                    <tr key={s.start} className={sw && (s.start === sw.date || addDays(s.end, 1) === sw.date) ? "is-sel" : ""}>
                      <td><span className={`ia-badge${s.status === "paid" ? " is-paid" : ""}`}>{PLAN_NAMES[s.status] || s.status}</span> {rangeLabel(s.start, end)}</td>
                      <MetricCells agg={agg} perDayMode={perDayMode} />
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

function Notes({ items }) {
  const list = items.filter(Boolean);
  if (!list.length) return null;
  return <ul className="ia-notes">{list.map(t => <li key={t}>{t}</li>)}</ul>;
}

// ---------- ③ 原稿更新 ----------
function RevisionView({ allRecords, scope, changes, selected, onSelect, switchesOf, visibility, asOf, planAt, windowDays, setWindowDays, perDayMode, setPerDayMode }) {
  const change = changes.find(c => c.id === selected) || changes[changes.length - 1] || null;
  const [detail, setDetail] = useState({});
  const pid = change?.posting_id;
  useEffect(() => {
    if (!pid || detail[pid]) return;
    let alive = true;
    postingsApi.detail(pid).then(res => { if (alive) setDetail(d => ({ ...d, [pid]: res.ok ? res.data : { error: errorText(res, "原稿の内容を読み込めませんでした") } })); });
    return () => { alive = false; };
  }, [pid, detail]);
  if (!change) {
    return (
      <section className="ia-card ia-pad">
        <p className="ia-lead">この求人では、原稿の更新（第2版以降）がまだありません。</p>
        <p className="ia-muted">原稿を更新したときは、求人一覧の求人詳細で新しい版を登録してください。</p>
      </section>
    );
  }
  const posting = change.posting || scope.postings.find(p => String(p.id) === change.posting_id);
  const postingScope = { kind: "posting", postingIds: [change.posting_id], postings: posting ? [posting] : [], categoryId: String(posting?.category_id ?? scope.categoryId) };
  const records = scopeRecords(allRecords, postingScope);
  const windows = compareWindows(change.date, { days: windowDays === "all" ? DEFAULT_WINDOW : windowDays, asOf });
  const cmp = compareRanges(records, windows, { asOf, planAt });
  const causes = confounders({ change, windows, switches: switchesOf(postingScope, records), changes, visibility });
  const plans = [cmp.before?.plan, cmp.after?.plan].filter(Boolean);
  const samePlan = plans.length === 2 && plans[0] === plans[1] && plans[0] !== "mixed" ? `どちらも${PLAN_NAMES[plans[0]]}掲載` : "";
  const d = detail[change.posting_id];
  const rev = d?.revisions?.find(r => Number(r.revision_no) === change.revision_no);
  return (
    <>
      {changes.length > 1 && (
        <div className="ia-pick" role="group" aria-label="原稿の変更日">
          {changes.map(c => <button key={c.id} type="button" className={change.id === c.id ? "is-on" : ""} onClick={() => onSelect(c.id)}>{jpDate(c.date)}{SP}第{c.revision_no}版{scope.postingIds.length > 1 && c.posting?.code ? `（${c.posting.code}）` : ""}</button>)}
        </div>
      )}
      <section className="ia-card">
        <div className="ia-cap">
          <h2>{jpDate(change.date)}{SP}{change.summary || change.title}</h2>
          <WindowControls windowDays={windowDays === "all" ? DEFAULT_WINDOW : windowDays} {...{ setWindowDays, perDayMode, setPerDayMode }} />
        </div>
        <div className="ia-scroll">
          <table className="ia-table">
            <CompareHead />
            <tbody>
              <tr><td>更新前{SP}{windows.before ? rangeLabel(windows.before.start, windows.before.end) : ""}</td><MetricCells agg={cmp.before} perDayMode={perDayMode} /></tr>
              <tr><td>更新後{SP}{windows.after ? rangeLabel(windows.after.start, windows.after.end) : ""}</td><MetricCells agg={cmp.after} perDayMode={perDayMode} /></tr>
              <tr className="ia-diff"><td>増減{perDayMode ? "（1日平均）" : ""}</td><DiffCells before={cmp.before} after={cmp.after} perDayMode={perDayMode} /></tr>
            </tbody>
          </table>
        </div>
        <Notes items={[
          causes.length ? `同じ期間に${causes.map(c => `${mdLabel(c.date)} ${c.label}`).join("・")}があります。原稿の変更だけの効果とは判断できません。` : null,
          cmp.before && cmp.after && cmp.before.covered_days !== cmp.after.covered_days && !perDayMode ? "前後で日数が違います。「1日平均」で比べてください。" : null,
          samePlan && !causes.length ? `${samePlan}です。季節や時期の影響も含まれます。` : null,
        ]} />
      </section>
      <section className="ia-card">
        <div className="ia-cap"><h2>原稿の変更点</h2><small className="ia-muted">第{change.revision_no - 1}版 → 第{change.revision_no}版{posting?.code ? `${SP}${posting.code}` : ""}</small></div>
        <div className="ia-pad-x">
          {!d ? <p className="ia-muted">読み込み中…</p> : d.error ? <p className="ia-alert">{d.error}</p> : !rev ? <p className="ia-muted">原稿の内容が見つかりません。</p>
            : rev.changes?.length ? (
              <dl className="ia-diffs">
                {rev.changes.map(c => (
                  <div key={c.key} className="ia-diff-item">
                    <dt>{c.label}</dt>
                    <dd><span className="ia-before"><small>変更前</small><Clip text={c.before} /></span><span className="ia-after"><small>変更後</small><Clip text={c.after} /></span></dd>
                  </div>
                ))}
              </dl>
            ) : <p className="ia-muted">変更した項目はありません。</p>}
          {rev?.change_reason && <p className="ia-muted">変更理由：{rev.change_reason}</p>}
        </div>
      </section>
    </>
  );
}
// 長い文章は先頭だけ表示し、押すと全文
function Clip({ text }) {
  const [open, setOpen] = useState(false);
  if (text == null || text === "") return <span className="ia-muted">（なし）</span>;
  const long = text.length > 120 || text.split("\n").length > 3;
  if (!long) return <span className="ia-text">{text}</span>;
  return (
    <span className="ia-text">
      {open ? text : `${text.split("\n").slice(0, 3).join("\n").slice(0, 120)}…`}
      <button type="button" className="ia-link" onClick={() => setOpen(o => !o)}>{open ? "閉じる" : "全文"}</button>
    </span>
  );
}

// ---------- 画面全体 ----------
export default function IndeedAnalysis() {
  const [params, setParams] = useSearchParams();
  const [mkt, setMkt] = useState(null);
  const [vac, setVac] = useState(null);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState(null);
  const [notice, setNotice] = useState("");
  const [metric, setMetric] = useState("applies");
  const [windowDays, setWindowDays] = useState(DEFAULT_WINDOW);
  const [perDayMode, setPerDayMode] = useState(false);

  const load = useCallback(() => Promise.all([marketingApi.load(), vacanciesApi.list()]).then(([m, v]) => {
    if (!m.ok) { setError(errorText(m, "求人分析のデータを読み込めませんでした")); return; }
    setMkt(m.data); setVac(v.ok ? v.data : { ready: false }); setError("");
  }).catch(() => setError("求人分析のデータを読み込めませんでした。再読み込みしてください。")), []);
  useEffect(() => { load(); }, [load]);

  const asOf = mkt?.as_of || todayTokyo();
  const active = useMemo(() => (mkt?.records || []).filter(r => r.state === "active"), [mkt]);
  const planEvents = useMemo(() => mkt?.plan_events || [], [mkt]);
  const planAt = useMemo(() => planResolver(planEvents), [planEvents]);
  const scopes = useMemo(() => !mkt?.ready ? [] : buildScopes({
    vacancies: vac?.ready ? vac.vacancies : [], vacancyPostings: vac?.ready ? vac.postings : [], postings: mkt.postings || [], categories: mkt.categories || [], records: active,
  }), [mkt, vac, active]);
  // 対象：?scope=（v募集案件・p掲載回・c職種）。募集案件詳細からの ?vacancy= も受け付ける
  const wanted = params.get("scope") || (params.get("vacancy") ? `v${params.get("vacancy")}` : "");
  const scope = scopes.find(s => s.key === wanted) || scopes.find(s => !s.closed && scopeRecords(active, s).length) || scopes[0] || null;
  const tab = TABS.some(([k]) => k === params.get("tab")) ? params.get("tab") : "month";
  const term = params.get("term") || "recent";
  const setParam = (changes) => {
    const next = new URLSearchParams(params);
    next.delete("vacancy");
    for (const [k, v] of Object.entries(changes)) { if (v == null || v === "") next.delete(k); else next.set(k, v); }
    setParams(next, { replace: false });
  };

  const records = useMemo(() => scopeRecords(active, scope), [active, scope]);
  const segmentsOf = useCallback((s, recs) => planSegments(s, recs, { planEvents, planAt, asOf }), [planEvents, planAt, asOf]);
  const segments = useMemo(() => scope ? segmentsOf(scope, records) : [], [scope, records, segmentsOf]);
  const switches = useMemo(() => planSwitches(segments), [segments]);
  const changes = useMemo(() => revisionChanges(scope, vac?.ready ? vac.revisions || [] : []), [scope, vac]);
  const terms = useMemo(() => termsWithData(records, { asOf, extraDates: [...changes.map(c => c.date), ...switches.map(s => s.date)] }), [records, asOf, changes, switches]);
  const rows = useMemo(() => {
    const list = monthlyRows(records, { months: displayMonths({ asOf, term: term === "recent" ? null : Number(term) }), asOf, planAt, switches, changes });
    return term === "recent" ? trimLeadingEmpty(list) : list;
  }, [records, asOf, term, planAt, switches, changes]);

  const done = message => { setDialog(null); setNotice(message); load(); };

  if (error) return <div className="ia-page"><h1 className="ia-title">Indeed 求人分析</h1><p className="jm-error" role="alert">{error}</p></div>;
  if (!mkt) return <div className="ia-page"><h1 className="ia-title">Indeed 求人分析</h1><p className="ia-muted">読み込み中…</p></div>;
  if (!mkt.ready) return <div className="ia-page"><h1 className="ia-title">Indeed 求人分析</h1><p className="jm-error">求人分析のテーブルが未作成のため使用できません（migrations/004_job_marketing.sql の適用が必要です）。</p></div>;

  const categories = mkt.categories || [];
  const firstPosting = scope?.postings?.[0] || null;
  const singlePosting = scope && scope.postingIds.length === 1 ? scope.postingIds[0] : "";
  const planCategory = categories.find(c => String(c.id) === String(firstPosting?.category_id ?? scope?.categoryId));
  const vacancyMissing = params.get("vacancy") && !scopes.some(s => s.key === `v${params.get("vacancy")}`);

  return (
    <div className="ia-page">
      <header className="ia-head">
        <h1 className="ia-title">Indeed 求人分析</h1>
        <button type="button" className="ia-btn ia-push" onClick={() => setDialog({ type: "manual", tab })}>？ マニュアル</button>
      </header>
      <div className="ia-row">
        <select className="ia-scope" aria-label="求人" value={scope?.key || ""} onChange={e => setParam({ scope: e.target.value, sw: "", rev: "" })} disabled={!scopes.length}>
          {!scopes.length && <option value="">Indeedの求人がありません</option>}
          {scopes.map(s => <option key={s.key} value={s.key}>{s.label}{s.closed ? "（終了）" : ""}</option>)}
        </select>
        <div className="ia-tabs" role="tablist" aria-label="表示">
          {TABS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "is-on" : ""} onClick={() => setParam({ tab: k === "month" ? "" : k })}>{l}</button>)}
        </div>
        <div className="ia-actions ia-push">
          <button type="button" className="ia-btn" onClick={() => setDialog({ type: "record" })}>実績入力</button>
          <button type="button" className="ia-btn" onClick={() => setDialog({ type: "csv" })}>CSV取込</button>
        </div>
      </div>
      {notice && <p className="jm-ok" role="status">{notice}</p>}
      {vacancyMissing && <p className="ia-notice">この募集案件には Indeed の掲載回がありません。<Link to={`/job-marketing?view=vacancy&vacancy=${encodeURIComponent(params.get("vacancy"))}`}>募集案件別（全媒体）</Link>で確認できます。</p>}

      {!scope ? (
        <section className="ia-card ia-pad"><p className="ia-lead">Indeed の実績がまだありません。「CSV取込」または「実績入力」から登録してください。</p></section>
      ) : tab === "month" ? (
        <MonthView rows={rows} metric={metric} setMetric={setMetric} term={term} setTerm={v => setParam({ term: v === "recent" ? "" : v })} terms={terms}
          onPlan={date => setParam({ tab: "plan", sw: date })} onRevision={id => setParam({ tab: "revision", rev: id })} />
      ) : tab === "plan" ? (
        <PlanView {...{ records, segments, switches, changes, asOf, planAt, windowDays, setWindowDays, perDayMode, setPerDayMode, scope }}
          selected={params.get("sw")} onSelect={date => setParam({ sw: date })} onPlanDialog={() => setDialog({ type: "plan" })} />
      ) : (
        <RevisionView allRecords={active} {...{ scope, changes, asOf, planAt, windowDays, setWindowDays, perDayMode, setPerDayMode }} visibility={vac?.visibility || []}
          switchesOf={(s, recs) => planSwitches(segmentsOf(s, recs))} selected={params.get("rev")} onSelect={id => setParam({ rev: id })} />
      )}
      {scope && tab !== "month" && <button type="button" className="ia-btn ia-back" onClick={() => setParam({ tab: "" })}>‹ 月別推移に戻る</button>}

      <p className="ia-foot">
        登録済み実績の修正・取消、掲載状態の履歴は <Link to="/job-marketing?view=category">旧・職種別分析</Link>
        {vac?.ready && <>{SP}／{SP}他媒体を含む推移は <Link to="/job-marketing?view=vacancy">募集案件別（全媒体）</Link></>}
      </p>

      {dialog?.type === "manual" && <Manual initial={dialog.tab === "month" ? "month" : dialog.tab} onClose={() => setDialog(null)} />}
      {dialog?.type === "record" && (
        <RecordForm categories={categories} postings={mkt.postings || []} records={active} defaultCategory={String(firstPosting?.category_id ?? scope?.categoryId ?? "")}
          defaultPosting={singlePosting} defaultMonth={asOf.slice(0, 7)} onClose={() => setDialog(null)} onSaved={() => done("実績を登録しました")} />
      )}
      {dialog?.type === "csv" && (
        <CsvImport categories={categories} records={active} postings={mkt.postings || []} planEvents={planEvents} imports={mkt.imports || []} onClose={() => setDialog(null)}
          onDone={res => done(`CSVを取り込みました（実績 ${res.ids.length}件${res.postings_created?.length ? `・新しい掲載回 ${res.postings_created.length}件` : ""}${res.references ? `・参考求人 ${res.references}件` : ""}）`)} />
      )}
      {dialog?.type === "plan" && planCategory && (
        <PlanDialog category={planCategory} postings={(scope?.postings || []).filter(p => String(p.category_id) === String(planCategory.id)).map(p => ({ id: String(p.id), category_id: String(p.category_id), title: p.title, job_id: p.job_id, code: p.code }))}
          initialPostingId={singlePosting} current={planAt(planCategory.id, singlePosting || null, asOf)} today={asOf}
          onClose={() => setDialog(null)} onSaved={() => done("掲載状態を変更しました（変更前の実績・履歴は残っています）")} />
      )}
    </div>
  );
}
