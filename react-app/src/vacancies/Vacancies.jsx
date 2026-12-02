// 募集案件の一覧（第6弾）。募集案件（親）→ 掲載媒体 → 掲載回 → 原稿版 の起点。
// 「未所属の求人（移行）」では、既存の求人原稿を利用者が1件ずつ確認して募集案件に所属させる（自動では所属させない）。
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { VISIBILITY, mediaKey } from "../../../shared/jobPostings.mjs";
import { matchesQuery, vacancyCandidates } from "../../../shared/jobVacancies.mjs";
import { Tip } from "../marketing/MarketingForms";
import { CountButton } from "../postings/JobPostings";
import { vacanciesApi, errorText } from "./vacanciesApi";
import { AssignDialog, PostingContentDialog, VacancyDialog, VacancyPeopleModal } from "./VacancyDialogs";
import "../marketing/marketing.css";
import "../postings/postings.css";
import "./vacancies.css";

const VIEWS = [["open", "募集中"], ["closed", "募集終了"], ["all", "すべて"], ["unassigned", "未所属の求人（移行）"]];

export default function Vacancies() {
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState(null);
  const [notice, setNotice] = useState("");
  const view = VIEWS.some(([v]) => v === params.get("view")) ? params.get("view") : "open";
  // 検索：社内管理番号（省26001・省26001-B）・タイトル・部署・職種・勤務地。掲載回の番号でも、その掲載回が所属する募集案件を表示する
  const [query, setQuery] = useState("");
  const load = useCallback(() => vacanciesApi.list().then(res => {
    if (!res.ok) { setError(errorText(res, "募集案件を読み込めませんでした")); return null; }
    setData(res.data); setError("");
    return res.data;
  }).catch(() => { setError("募集案件を読み込めませんでした。再読み込みしてください。"); return null; }), []);
  useEffect(() => { load(); }, [load]);
  const setView = v => { const next = new URLSearchParams(params); if (v === "open") next.delete("view"); else next.set("view", v); setParams(next, { replace: true }); };
  const counts = useMemo(() => ({
    open: data?.vacancies.filter(v => v.status === "open").length || 0, closed: data?.vacancies.filter(v => v.status === "closed").length || 0,
    all: data?.vacancies.length || 0, unassigned: data?.unassigned || 0,
  }), [data]);
  const shown = useMemo(() => (data?.vacancies || []).filter(v => (view === "all" || v.status === view)
    && matchesQuery(query, [v.code, v.title, v.department, v.job_type, v.location, ...(data?.postings || []).filter(p => p.vacancy_id === v.id).flatMap(p => [p.code, p.title])])), [data, view, query]);
  const unassigned = useMemo(() => (data?.postings || []).filter(p => p.vacancy_id == null && matchesQuery(query, [p.code, p.title, p.job_id, p.media])), [data, query]);
  const fromState = { state: { from: location.pathname + location.search } };

  if (error) return <div className="jm-page jp-page"><h2 className="jm-h2">募集案件</h2><p className="jm-error">{error}</p></div>;
  if (!data) return <div className="jm-page jp-page"><h2 className="jm-h2">募集案件</h2><p>読込中…</p></div>;
  if (!data.ready) return (
    <div className="jm-page jp-page"><h2 className="jm-h2">募集案件</h2>
      <p className="jm-alert">募集案件のテーブルが未作成のため、募集案件は使用できません（データベースの準備後に使用できます）。求人一覧・求人分析・応募者管理は従来どおり使用できます。</p>
    </div>
  );
  // 掲載内容の登録へ（新規登録の直後、または「原稿未登録（下書き）」から再開）
  const openContent = async vacancyId => {
    const res = await vacanciesApi.detail(vacancyId);
    if (!res.ok) { setNotice(errorText(res, "募集案件を読み込めませんでした")); return; }
    setDialog({ type: "content", detail: res.data });
  };
  return (
    <div className="jm-page jp-page jv-page">
      <div className="jp-top">
        <h2 className="jm-h2">募集案件</h2>
        <button type="button" className="jm-btn is-primary" onClick={() => setDialog({ type: "new" })}>＋ 募集案件を登録</button>
      </div>
      <p className="jm-meta">募集案件 → 掲載媒体 → 掲載回（求人ID・URLごと）→ 原稿版 の順に管理します。状態はNKS内部の管理状態で、外部サイトの掲載は変更しません。</p>
      <div className="jm-tabs jp-tabs" role="tablist" aria-label="募集案件の絞り込み">
        {VIEWS.map(([v, l]) => (
          <button key={v} type="button" role="tab" aria-selected={view === v} className={`jm-tab${view === v ? " is-on" : ""}`} onClick={() => setView(v)}>{l}<span className="jm-dot">{counts[v]}</span></button>
        ))}
      </div>
      <div className="jv-search">
        <input type="search" className="jm-input" value={query} onChange={e => setQuery(e.target.value)} aria-label="募集案件を検索（管理番号・タイトル・部署・職種・勤務地）" placeholder="管理番号・タイトルで検索" />
      </div>
      {notice && <p className="jm-ok" role="status">{notice}</p>}

      {view !== "unassigned" ? (
        <div className="jv-list-rows">
          {shown.length === 0 && query.trim() && <p className="jp-empty">「{query.trim()}」に一致する募集案件はありません。</p>}
          {shown.length === 0 && !query.trim() && <p className="jp-empty">{view === "open" ? "募集中の募集案件はありません。" : "該当する募集案件はありません。"}{data.unassigned > 0 && " 既存の求人は「未所属の求人（移行）」から募集案件に所属させてください。"}</p>}
          {shown.map(v => (
            <div className="jv-row" key={v.id}>
              <div className="jv-row-main">
                <Link to={`/vacancies/${v.id}`} state={fromState.state} className="jp-title-link"><span className="nks-code">{v.code}</span>{v.title}</Link>
                <span className="jp-sub">
                  {[v.department, v.job_type, v.recruit_class_label, v.location].filter(Boolean).map(x => <span key={x}>{x}</span>)}
                  <span className="jv-muted">登録 {v.registered_on.replaceAll("-", "/")}・作成 {v.creator_label}</span>
                </span>
                <span className="jv-chips">
                  <span className={`jv-status is-${v.status}`}>{v.status_label}</span>
                  {v.draft
                    ? <button type="button" className="jp-flag is-action" onClick={() => openContent(v.id)}>原稿未登録（下書き）：掲載内容を登録</button>
                    : <span className="jv-muted">掲載回 {v.posting_count}（公開中 {v.public_postings}）{v.media.length > 0 && `・${v.media.join("・")}`}</span>}
                </span>
              </div>
              <span className="jv-row-num" data-label="応募者数"><CountButton value={v.applicants} label="応募者" onClick={() => setDialog({ type: "people", vacancy: v, kind: "applied" })} /></span>
              <span className="jv-row-num" data-label="採用数"><CountButton value={v.hires} label="採用" onClick={() => setDialog({ type: "people", vacancy: v, kind: "hired" })} /></span>
              <span className="jv-row-act"><button type="button" className="jm-btn is-small" onClick={() => navigate(`/vacancies/${v.id}`, fromState)}>詳細</button></span>
            </div>
          ))}
        </div>
      ) : (
        <MigrationList postings={unassigned} data={data} onAssign={p => setDialog({ type: "assign", posting: p })} fromState={fromState} />
      )}

      {dialog?.type === "new" && <VacancyDialog categories={data.categories} locations={data.locations} onClose={() => setDialog(null)}
        onSaved={async id => { setDialog(null); await load(); openContent(id); }} />}
      {dialog?.type === "content" && (
        <PostingContentDialog vacancy={dialog.detail.vacancy} media={data.media} openPostings={dialog.detail.postings.filter(p => p.visibility !== "ended")}
          onClose={() => { setDialog(null); if (dialog.detail.vacancy.draft) setNotice(`「${dialog.detail.vacancy.title}」を原稿未登録（下書き）として保存しました。後から掲載内容を登録できます。`); load(); }}
          onSaved={res => { setDialog(null); setNotice("掲載内容を登録しました。"); load(); navigate(`/vacancies/${res.vacancy_id}`, fromState); }} />
      )}
      {dialog?.type === "assign" && <AssignDialog posting={dialog.posting} vacancies={data.vacancies} categories={data.categories} onClose={() => setDialog(null)}
        onSaved={() => { setDialog(null); setNotice(`「${dialog.posting.title}」を募集案件に所属させました（所属の履歴に記録）。`); load(); }} />}
      {dialog?.type === "people" && <VacancyPeopleModal vacancy={dialog.vacancy} kind={dialog.kind} onClose={() => setDialog(null)} />}
    </div>
  );
}

// 未所属の求人（既存の求人原稿）。候補は表示するだけで確定しない
function MigrationList({ postings, data, onAssign, fromState }) {
  if (!postings.length) return <p className="jp-empty">{data.unassigned > 0 ? "検索に一致する未所属の求人はありません。" : "未所属の求人はありません。すべての求人が募集案件に所属しています。"}</p>;
  const cat = id => data.categories.find(c => String(c.id) === String(id))?.name || "不明";
  return (
    <>
      <p className="jm-notice">既存の求人（掲載回）を1件ずつ確認して募集案件に所属させます。求人原稿・原稿版・掲載状態・実績・取込履歴はそのまま残り、所属の履歴だけを追記します。
        部署・勤務地・募集区分・旧掲載との関係（終了して切替／同時掲載）は自動では確定しません。</p>
      <div className="jv-list-rows">
        {postings.map(p => {
          const cands = vacancyCandidates(p, data.vacancies).slice(0, 2);
          return (
            <div className="jv-row" key={p.id}>
              <div className="jv-row-main">
                <Link to={`/jobs/${p.id}`} state={fromState.state} className="jp-title-link">{p.code && <span className="nks-code">{p.code}</span>}{p.title}</Link>
                <span className="jp-sub">
                  {!p.code && <span className="jv-muted" title="募集案件に所属させると、その募集案件の番号＋英字で採番します">管理番号：所属時に採番</span>}
                  <span title="旧・職種別分析で集計する職種">旧職種：{cat(p.category_id)}</span><span>{mediaKey(p.media)}</span>
                  {p.job_id && <span className="jp-id">求人ID {p.job_id}</span>}
                  <span className={`jp-vis is-${p.visibility || "unset"}`}>{p.visibility ? VISIBILITY[p.visibility] : "要設定"}</span>
                  {p.record_count > 0 && <span className="jv-muted">実績 {p.record_count}件</span>}
                  <span className="jv-muted">CSVの勤務地：{p.csv_location || "記録なし"}<Tip text="原本CSVの勤務地。記録が無い場合は、原本のCSV・求人ページで確認してから所属させてください。" /></span>
                </span>
                {cands.length > 0 && <span className="jv-muted">候補：{cands.map(c => { const cv = data.vacancies.find(v => v.id === c.vacancy_id); return `${cv?.code} ${cv?.title}（${c.reasons.join("・")}）`; }).join("／")}</span>}
              </div>
              <span className="jv-row-act"><button type="button" className="jm-btn is-small is-primary" onClick={() => onAssign(p)} disabled={!data.vacancies.length}>募集案件に所属させる</button></span>
            </div>
          );
        })}
      </div>
      {!data.vacancies.length && <p className="jm-meta">先に「＋ 募集案件を登録」で募集案件を作成してください。</p>}
    </>
  );
}
