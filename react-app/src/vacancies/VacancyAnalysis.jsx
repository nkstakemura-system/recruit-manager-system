// 求人分析の入口（第6弾）。初期表示は「募集案件別」（募集案件 → 掲載媒体 → 掲載回 → 原稿版）。既存の職種別の分析は「旧・職種別分析」として残す。
// * 月間合計しかないCSVを日割りしない。月の途中に原稿変更・無料／有料の切替・掲載の開始／終了がある月は「変更を含む月」と表示し、内訳を作らない。
// * 原稿変更の前後比較は、変更のない丸ごとの月の実績が前後とも揃っている場合だけ表示する。
// * 掲載回を特定しない旧管理CSVの実績（職種全体の合計）は、募集案件別には含めない（旧・職種別分析で確認する）。
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { fmtCount, fmtRate, fmtYen, monthLabel, planResolver, todayTokyo, PLAN_TYPES } from "../../../shared/jobMarketing.mjs";
import { mediaKey, VISIBILITY } from "../../../shared/jobPostings.mjs";
import { MARKER_KINDS, changesInMonth, eventMarkers, revisionComparison, scopeSeries } from "../../../shared/jobVacancies.mjs";
import JobMarketing from "../marketing/JobMarketing";
import IndeedAnalysis from "../indeed/IndeedAnalysis";
import CsvImport from "../marketing/CsvImport";
import { marketingApi } from "../marketing/marketingApi";
import { vacanciesApi } from "./vacanciesApi";
import "../marketing/marketing.css";
import "../postings/postings.css";
import "./vacancies.css";

// 求人分析の入口（2026/12 改修）。通常画面は Indeed 求人分析（月別推移・無料／有料・原稿更新）。
// 既存の画面は削除せず、URLで開く管理用の画面として残す（通常画面の下部からリンク）：
// * 職種別（?view=category。求人詳細などからの既存のリンク ?category= / ?posting= もこちら）：登録実績の修正・取消、掲載状態の履歴、職種の管理、参考求人
// * 全媒体の募集案件別（?view=vacancy）：他媒体を含む推移（通常画面からは外した）
export default function MarketingHome() {
  const [params, setParams] = useSearchParams();
  const legacyLink = params.has("category") || params.has("posting");
  const view = params.get("view") === "category" || legacyLink ? "category" : params.get("view") === "vacancy" ? "vacancy" : "indeed";
  if (view === "indeed") return <IndeedAnalysis />;
  const setView = v => { const next = new URLSearchParams(); next.set("view", v); setParams(next, { replace: true }); };
  return (
    <div className="jv-home">
      <div className="jv-home-tabs" role="tablist" aria-label="求人分析の管理用の画面">
        <Link className="jv-htab" to="/job-marketing">‹ Indeed 求人分析</Link>
        <button type="button" role="tab" aria-selected={view === "category"} className={`jv-htab${view === "category" ? " is-on" : ""}`} onClick={() => setView("category")}>旧・職種別分析</button>
        <button type="button" role="tab" aria-selected={view === "vacancy"} className={`jv-htab${view === "vacancy" ? " is-on" : ""}`} onClick={() => setView("vacancy")}>募集案件別（全媒体）</button>
      </div>
      {view === "vacancy" ? <VacancyAnalysis /> : <JobMarketing />}
    </div>
  );
}

const MARKER_COLORS = { start: "#1f7a4d", end: "#8a8f98", private: "#b26a00", revision: "#2f5fb3", paid: "#c0392b", free: "#0e8a8a" };

export function VacancyAnalysis() {
  const [params, setParams] = useSearchParams();
  const [vac, setVac] = useState(null);
  const [mkt, setMkt] = useState(null);
  const [error, setError] = useState("");
  const [csvOpen, setCsvOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const load = useCallback(() => Promise.all([vacanciesApi.list(), marketingApi.load()]).then(([v, m]) => {
    if (!v.ok || !m.ok) { setError("求人分析のデータを読み込めませんでした"); return; }
    setVac(v.data); setMkt(m.data); setError("");
  }).catch(() => setError("求人分析のデータを読み込めませんでした。再読み込みしてください。")), []);
  useEffect(() => { load(); }, [load]);

  const vacancies = vac?.vacancies || [];
  const vacancyId = params.get("vacancy") || vacancies.find(v => v.status === "open" && v.record_count > 0)?.id || vacancies[0]?.id || "";
  const media = params.get("media") || "";
  const postingId = params.get("posting_id") || "";
  const setParam = (k, v, reset = []) => { const next = new URLSearchParams(params); if (v) next.set(k, v); else next.delete(k); reset.forEach(r => next.delete(r)); setParams(next, { replace: true }); };

  const asOf = mkt?.as_of || todayTokyo();
  const endMonth = asOf.slice(0, 7);
  const active = useMemo(() => (mkt?.records || []).filter(r => r.state === "active"), [mkt]);
  // 求人分析APIの掲載状態は取消を反映済み（state 付き）。もう一度 planEventStates を通すと取消が失われるため、そのまま使う
  const planAt = useMemo(() => planResolver(mkt?.plan_events || []), [mkt]);
  const mine = useMemo(() => (vac?.postings || []).filter(p => p.vacancy_id === vacancyId), [vac, vacancyId]);
  const mediaList = useMemo(() => [...new Set(mine.map(p => mediaKey(p.media)))], [mine]);
  const scoped = mine.filter(p => (!media || mediaKey(p.media) === media) && (!postingId || p.id === postingId));
  const ids = scoped.map(p => p.id);
  const series = useMemo(() => scopeSeries(active, { postingIds: ids, endMonth, count: 12, asOf, planAt }), [active, ids.join(","), endMonth, asOf, planAt]);
  const markers = useMemo(() => eventMarkers({ postingIds: ids, visibility: vac?.visibility || [], revisions: vac?.revisions || [], planEvents: mkt?.plan_events || [], postings: vac?.postings || [] }),
    [ids.join(","), vac, mkt]);

  if (error) return <div className="jm-page"><h2 className="jm-h2">求人分析</h2><p className="jm-error">{error}</p></div>;
  if (!vac || !mkt) return <div className="jm-page"><h2 className="jm-h2">求人分析</h2><p>読込中…</p></div>;
  if (!vac.ready) return <div className="jm-page"><h2 className="jm-h2">求人分析（募集案件別）</h2><p className="jm-alert">募集案件のテーブルが未作成のため、募集案件別の分析は使用できません。「旧・職種別分析」は従来どおり使用できます。</p></div>;
  const vacancy = vacancies.find(v => v.id === vacancyId);
  const posting = postingId ? mine.find(p => p.id === postingId) : null;
  const revisions = posting ? (vac.revisions || []).filter(r => r.posting_id === posting.id).sort((a, b) => a.revision_no - b.revision_no) : [];
  const revNo = Number(params.get("rev") || 0);
  const changeDate = posting && revNo >= 2 ? String(revisions.find(r => r.revision_no === revNo)?.created_at || "").slice(0, 10) : null;
  const cmp = changeDate ? revisionComparison(series, markers, changeDate) : null;
  const categories = mkt.categories || [];

  return (
    <div className="jm-page jv-analysis">
      <div className="jm-bar">
        <h2 className="jm-h2">求人分析（募集案件別）</h2>
        <div className="jm-bar-actions"><button type="button" className="jm-btn is-primary" onClick={() => setCsvOpen(true)}>CSV取込</button></div>
      </div>
      {notice && <p className="jm-ok" role="status">{notice}</p>}
      {!vacancies.length ? <p className="jm-notice">募集案件がまだありません。<Link to="/vacancies">募集案件</Link>から登録し、既存の求人を所属させてください。</p> : (
        <>
          <nav className="jv-drill" aria-label="分析の対象">
            <label className="jv-drill-step"><span>募集案件</span>
              <select className="jm-input" value={vacancyId} onChange={e => setParam("vacancy", e.target.value, ["media", "posting_id", "rev"])}>
                {vacancies.map(v => <option key={v.id} value={v.id}>{v.code} {v.title}{v.status === "closed" ? "（募集終了）" : ""}</option>)}
              </select>
            </label>
            <div className="jv-drill-step"><span>掲載媒体</span>
              <div className="jv-pills" role="group" aria-label="掲載媒体">
                <button type="button" className={`jv-pill${!media ? " is-on" : ""}`} onClick={() => setParam("media", "", ["posting_id", "rev"])}>すべて</button>
                {mediaList.map(m => <button key={m} type="button" className={`jv-pill${media === m ? " is-on" : ""}`} onClick={() => setParam("media", m, ["posting_id", "rev"])}>{m}</button>)}
              </div>
            </div>
            <div className="jv-drill-step"><span>掲載回</span>
              <div className="jv-pills" role="group" aria-label="掲載回">
                <button type="button" className={`jv-pill${!postingId ? " is-on" : ""}`} onClick={() => setParam("posting_id", "", ["rev"])}>すべて</button>
                {mine.filter(p => !media || mediaKey(p.media) === media).map(p => (
                  <button key={p.id} type="button" className={`jv-pill${postingId === p.id ? " is-on" : ""}`} onClick={() => setParam("posting_id", p.id, ["rev"])}>
                    {p.code || p.job_id || `求人#${p.id}`}<small>{p.visibility ? VISIBILITY[p.visibility] : "要設定"}</small></button>
                ))}
              </div>
            </div>
            {posting && (
              <div className="jv-drill-step"><span>原稿版</span>
                <div className="jv-pills" role="group" aria-label="原稿版">
                  {revisions.length === 0 && <span className="jv-muted">原稿未登録</span>}
                  {revisions.map(r => (
                    <button key={r.id} type="button" className={`jv-pill${revNo === r.revision_no ? " is-on" : ""}`} disabled={r.revision_no < 2} onClick={() => setParam("rev", String(r.revision_no))}
                      title={r.change_summary || ""}>第{r.revision_no}版<small>{String(r.created_at).slice(0, 10).replaceAll("-", "/")}</small></button>
                  ))}
                </div>
              </div>
            )}
          </nav>
          {vacancy && <p className="jv-muted">対象：{vacancy.code} {vacancy.title}{media ? ` → ${media}` : ""}{posting ? ` → ${posting.code ? posting.code + " " : ""}${posting.title}（${posting.job_id || "求人IDなし"}）` : ""}・掲載回 {ids.length}件</p>}
          {ids.length === 0 ? <p className="jm-notice">この募集案件には掲載回がありません。</p> : (
            <>
              <Chart series={series} markers={markers} />
              <MonthTable series={series} markers={markers} />
              {posting && revNo >= 2 && <Comparison cmp={cmp} changeDate={changeDate} />}
              {posting && revNo < 2 && revisions.length > 1 && <p className="jm-meta">原稿版（第2版以降）を選ぶと、変更前後の比較を表示します。</p>}
            </>
          )}
          <p className="jm-meta">掲載回を特定しない旧管理CSVの実績（職種全体の合計）は、募集案件別には含めません。<button type="button" className="jm-link" onClick={() => setParams(new URLSearchParams("view=category"), { replace: true })}>旧・職種別分析</button>で確認できます。</p>
        </>
      )}
      {csvOpen && (
        <CsvImport categories={categories} records={active} postings={mkt.postings || []} planEvents={mkt.plan_events || []} imports={mkt.imports || []} onClose={() => setCsvOpen(false)}
          onDone={res => { setCsvOpen(false); setNotice(`CSVを取り込みました（実績 ${res.ids.length}件${res.postings_created?.length ? `・新しい掲載回 ${res.postings_created.length}件` : ""}）`); load(); }} />
      )}
    </div>
  );
}

// 月別の棒グラフ（表示回数）と縦線（掲載開始・終了、原稿変更、無料／有料の切替）
function Chart({ series, markers }) {
  const W = 720, H = 220, top = 16, bottom = 34, left = 8;
  const col = (W - left * 2) / series.length;
  const max = Math.max(1, ...series.map(s => s.totals.impressions || 0));
  const xOf = date => {
    const i = series.findIndex(s => s.month === date.slice(0, 7));
    if (i < 0) return null;
    return left + col * i + col * ((Number(date.slice(8, 10)) - 1) / series[i].days_in_month);
  };
  const shown = markers.filter(m => xOf(m.date) != null);
  const kinds = [...new Set(shown.map(m => m.kind))];
  return (
    <figure className="jv-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="月別の表示回数と、掲載・原稿・掲載種別の変更日">
        {series.map((s, i) => {
          const v = s.totals.impressions;
          const h = v == null ? 0 : ((H - top - bottom) * v) / max;
          const x = left + col * i;
          const changed = s.has_monthly && changesInMonth(markers, s.month).length > 0;
          return (
            <g key={s.month}>
              {s.status === "ok" && <rect x={x + col * 0.18} y={H - bottom - h} width={col * 0.64} height={h} className={`jv-bar${changed ? " is-changed" : ""}${s.complete ? "" : " is-partial"}`}><title>{`${monthLabel(s.month)} 表示 ${fmtCount(v)}`}</title></rect>}
              {s.status === "overlap" && <text x={x + col / 2} y={H - bottom - 6} textAnchor="middle" className="jv-axis is-alert">重複</text>}
              <text x={x + col / 2} y={H - 14} textAnchor="middle" className="jv-axis">{Number(s.month.slice(5, 7))}月</text>
            </g>
          );
        })}
        {shown.map((m, i) => (
          <line key={i} x1={xOf(m.date)} x2={xOf(m.date)} y1={top - 6} y2={H - bottom} stroke={MARKER_COLORS[m.kind]} strokeWidth="2" strokeDasharray={m.kind === "revision" ? "4 3" : undefined}>
            <title>{`${m.date.replaceAll("-", "/")} ${m.label}${m.note ? `：${m.note}` : ""}`}</title>
          </line>
        ))}
      </svg>
      <figcaption className="jv-legend">
        <span><i className="jv-sw is-bar" />表示回数</span><span><i className="jv-sw is-changed" />変更を含む月</span>
        {kinds.map(k => <span key={k}><i className="jv-line" style={{ background: MARKER_COLORS[k] }} />{MARKER_KINDS[k]}</span>)}
      </figcaption>
      {shown.length > 0 && <ul className="jv-marker-list">{shown.map((m, i) => <li key={i}><i className="jv-line" style={{ background: MARKER_COLORS[m.kind] }} />{m.date.replaceAll("-", "/")} {m.label}{m.note ? `：${m.note}` : ""}</li>)}</ul>}
    </figure>
  );
}

function MonthTable({ series, markers }) {
  const rows = series.slice().reverse().filter(s => s.status !== "empty" || changesInMonth(markers, s.month).length);
  if (!rows.length) return <p className="jm-sub">直近12か月の実績はありません。</p>;
  return (
    <div className="jm-table-wrap">
      <table className="jm-table jv-month-table">
        <thead><tr><th>月</th><th className="jm-num">表示</th><th className="jm-num">クリック</th><th className="jm-num">応募開始</th><th className="jm-num">応募完了</th><th className="jm-num">クリック率</th><th className="jm-num">費用</th><th>掲載種別・変更</th></tr></thead>
        <tbody>
          {rows.map(s => {
            const changes = changesInMonth(markers, s.month);
            const changed = s.has_monthly && changes.length > 0;
            return (
              <tr key={s.month}>
                <th scope="row">{monthLabel(s.month)}{!s.complete && s.status === "ok" && <span className="jm-chip is-muted">{s.in_progress ? "集計途中" : "一部の日"}</span>}</th>
                {s.status === "ok" ? (
                  <>
                    <td className="jm-num">{fmtCount(s.totals.impressions)}</td><td className="jm-num">{fmtCount(s.totals.clicks)}</td>
                    <td className="jm-num">{fmtCount(s.totals.apply_starts)}</td><td className="jm-num">{fmtCount(s.totals.applies)}</td>
                    <td className="jm-num">{fmtRate(s.rates.ctr, 2)}</td><td className="jm-num">{s.totals.cost == null ? "未入力" : fmtYen(s.totals.cost)}</td>
                  </>
                ) : <td colSpan={6} className="jv-muted">{s.status === "overlap" ? "期間が重なる記録があるため合算していません" : "未登録"}</td>}
                <td>
                  {changed ? <span className="jm-chip is-warn" title="月間合計のため、変更前後・無料／有料の内訳は作りません">変更を含む月（内訳なし）</span>
                    : s.plan === "mixed" ? <span className="jm-chip is-warn">無料・有料の混在</span> : s.plan ? <span className="jm-chip">{PLAN_TYPES[s.plan]}</span> : null}
                  {changes.map((m, i) => <small key={i} className="jv-change">{m.date.slice(5).replace("-", "/")} {m.label}</small>)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Comparison({ cmp, changeDate }) {
  if (!cmp) return <p className="jm-notice">原稿変更（{changeDate.replaceAll("-", "/")}）の前後に、変更のない丸ごとの月の実績が揃っていないため、比較は表示しません（月間合計を日割りしません）。</p>;
  const row = (label, k, f = fmtCount) => <tr key={k}><th scope="row">{label}</th><td className="jm-num">{f(cmp.before.totals[k] ?? cmp.before.rates[k])}</td><td className="jm-num">{f(cmp.after.totals[k] ?? cmp.after.rates[k])}</td></tr>;
  return (
    <section className="jm-card jv-compare" aria-label="原稿変更の前後比較">
      <h3 className="jm-h3">原稿変更（{changeDate.replaceAll("-", "/")}）の前後比較</h3>
      <p className="jm-meta">変更のない丸ごとの月どうしを比べます（変更を含む月は使いません）。</p>
      <div className="jm-table-wrap">
        <table className="jm-table">
          <thead><tr><th /><th className="jm-num">変更前：{monthLabel(cmp.before.month)}</th><th className="jm-num">変更後：{monthLabel(cmp.after.month)}</th></tr></thead>
          <tbody>
            {row("表示回数", "impressions")}{row("クリック数", "clicks")}{row("応募開始数", "apply_starts")}{row("応募完了数", "applies")}
            <tr><th scope="row">クリック率</th><td className="jm-num">{fmtRate(cmp.before.rates.ctr, 2)}</td><td className="jm-num">{fmtRate(cmp.after.rates.ctr, 2)}</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
