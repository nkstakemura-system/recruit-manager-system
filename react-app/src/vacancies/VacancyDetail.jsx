// 募集案件の詳細（第6弾）。掲載媒体ごとの掲載回、旧掲載との関係、応募者・採用、変更履歴。
// 掲載回の終了・再開はNKS内部の状態。外部サイトには何も送らない。
import React, { useCallback, useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { VISIBILITY, mediaKey } from "../../../shared/jobPostings.mjs";
import { SUCCESSION_MODES } from "../../../shared/jobVacancies.mjs";
import { CountButton, VisibilityButton, VisibilityChip } from "../postings/JobPostings";
import { VisibilityDialog } from "../postings/PostingDialogs";
import { vacanciesApi, errorText } from "./vacanciesApi";
import { AssignDialog, CloseVacancyDialog, PostingContentDialog, ReopenVacancyDialog, SuccessionDialog, VacancyDialog, VacancyPeopleModal } from "./VacancyDialogs";
import "../marketing/marketing.css";
import "../postings/postings.css";
import { JobLinkDialog } from "./JobLinkDialog";
import "./vacancies.css";

const EVENT_LABELS = { created: "登録", updated: "編集", closed: "募集終了", reopened: "再開" };
const FIELD_LABELS = { title: "管理用タイトル", department: "部署", job_type: "職種", recruit_class: "募集区分", location: "勤務地・拠点", registered_on: "登録日", creator_name: "作成者", category_id: "求人分析の職種", status: "状態" };

export default function VacancyDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [detail, setDetail] = useState(null);
  const [overview, setOverview] = useState(null);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState(null);
  const [notice, setNotice] = useState("");
  const backTo = typeof location.state?.from === "string" && location.state.from.startsWith("/vacancies") ? location.state.from : "/vacancies";
  const load = useCallback(() => Promise.all([vacanciesApi.detail(id), vacanciesApi.list()]).then(([d, o]) => {
    if (!d.ok) { setError(errorText(d, "募集案件を読み込めませんでした")); return; }
    setDetail(d.data); if (o.ok) setOverview(o.data); setError("");
  }).catch(() => setError("募集案件を読み込めませんでした。再読み込みしてください。")), [id]);
  useEffect(() => { load(); }, [load]);
  const done = message => { setDialog(null); setNotice(message); load(); };

  if (error) return <div className="jm-page jp-page"><Link to={backTo} className="jp-back">← 募集案件へ戻る</Link><p className="jm-error">{error}</p></div>;
  if (!detail) return <div className="jm-page jp-page"><p>読込中…</p></div>;
  const v = detail.vacancy;
  const open = detail.postings.filter(p => p.visibility !== "ended");
  const byMedia = detail.postings.reduce((m, p) => { const k = mediaKey(p.media) || "—"; (m[k] ||= []).push(p); return m; }, {});
  const titleOnly = pid => detail.postings.find(p => p.id === String(pid))?.title || detail.former_postings.find(p => p.id === String(pid))?.title || `求人#${pid}`;
  const codeOf = pid => detail.postings.find(p => p.id === String(pid))?.code || detail.former_postings.find(p => p.id === String(pid))?.code || null;
  const title = pid => codeOf(pid) ? `${codeOf(pid)} ${titleOnly(pid)}` : titleOnly(pid);
  const here = { state: { from: location.pathname } };
  const unrelated = detail.postings.length > 1 && detail.postings.some(p => !detail.successions.some(s => s.old_posting_id === p.id || s.new_posting_id === p.id));

  return (
    <div className="jm-page jp-page jv-page">
      <button type="button" className="jp-back" onClick={() => navigate(backTo)}>← 募集案件へ戻る</button>
      <header className="jp-detail-head">
        <div className="jp-detail-title">
          <h2 className="jm-h2"><span className="nks-code jv-code-h">{v.code}</span>{v.title}</h2>
          <div className="jp-sub">
            <span className={`jv-status is-${v.status}`}>{v.status_label}</span>
            {v.draft && <span className="jm-chip is-warn">原稿未登録（下書き）</span>}
            {[v.department, v.job_type, v.recruit_class_label, v.location].filter(Boolean).map(x => <span key={x} className="jm-chip is-muted">{x}</span>)}
          </div>
          <p className="jv-muted">登録日 {v.registered_on.replaceAll("-", "/")}・作成者 {v.creator_label}・旧・職種別分析 {detail.category?.name || "—"}</p>
        </div>
        <div className="jp-detail-actions">
          {v.status === "open" && <button type="button" className="jm-btn is-primary" onClick={() => setDialog({ type: "content" })}>＋ 掲載回を追加</button>}
          {v.status === "open" && overview?.unassigned > 0 && <button type="button" className="jm-btn" onClick={() => setDialog({ type: "existing" })}>未所属の求人を紐付け</button>}
          <button type="button" className="jm-btn" onClick={() => setDialog({ type: "edit" })}>編集</button>
          {v.status === "open"
            ? <button type="button" className="jm-btn is-danger" onClick={() => setDialog({ type: "close" })}>募集を終了</button>
            : <button type="button" className="jm-btn" onClick={() => setDialog({ type: "reopen" })}>再開する</button>}
          <Link className="jm-btn" to={`/job-marketing?vacancy=${encodeURIComponent(v.id)}`}>求人分析で見る</Link>
        </div>
      </header>
      <div className="jv-counts">
        <span>応募者数 <CountButton compact value={detail.applicants.total} label="応募者" onClick={() => setDialog({ type: "people", kind: "applied" })} /></span>
        <span>採用数 <CountButton compact value={detail.applicants.hires} label="採用" onClick={() => setDialog({ type: "people", kind: "hired" })} /></span>
        {detail.applicants.via_vacancy > 0 && <span className="jv-muted">うち掲載回不明（募集案件のみ）{detail.applicants.via_vacancy}人</span>}
      </div>
      {notice && <p className="jm-ok" role="status">{notice}</p>}

      <section className="jm-card jv-section">
        <h3 className="jm-h3">掲載回<span className="jv-muted">（求人ID・URLごと。原稿の変更は各掲載回の版として記録）</span></h3>
        {detail.postings.length === 0 && <p className="jp-empty">掲載回はまだありません。「＋ 掲載回を追加」から掲載内容を登録してください。</p>}
        {Object.entries(byMedia).map(([m, list]) => (
          <div key={m} className="jv-media">
            <h4 className="jv-media-h">{m}<span className="jv-muted">{list.length}件</span></h4>
            {list.map(p => (
              <div className="jv-row is-posting" key={p.id}>
                <div className="jv-row-main">
                  <Link to={`/jobs/${p.id}`} state={here.state} className="jp-title-link">{p.code && <span className="nks-code">{p.code}</span>}{p.title}</Link>
                  <span className="jp-sub">
                    {p.media_job_id && <span className="jp-id">求人ID（URL） {p.media_job_id}</span>}
                    {p.job_id ? <span className="jp-id">求人ID {p.job_id}</span> : !p.media_job_id && <span className="jv-muted">求人IDなし</span>}
                    <span className="jv-muted">{p.revision_no ? `第${p.revision_no}版` : "原稿未登録"}</span>
                    {p.record_count > 0 && <span className="jv-muted">実績 {p.record_count}件</span>}
                    {String(p.category_id) !== String(v.category_id) && <span className="jm-chip is-warn" title="旧・職種別分析では求人原稿の職種で集計されます">旧職種：{p.category_name}</span>}
                  </span>
                </div>
                <span className="jv-row-vis"><VisibilityChip value={p.visibility} />{p.visibility_since && <span className="jp-since">{p.visibility_since.replaceAll("-", "/")}〜</span>}</span>
                <span className="jv-row-num" data-label="応募者数">{p.applicants}</span>
                <span className="jv-row-act">
                  {(v.status === "open" || p.visibility !== "ended") && <VisibilityButton posting={p} onClick={() => setDialog({ type: "visibility", posting: p })} />}
                  {p.visibility !== "ended" && v.status === "open" && <button type="button" className="jm-btn is-small" onClick={() => setDialog({ type: "visibility", posting: p, target: "ended" })}>終了</button>}
                  <button type="button" className="jm-btn is-small" onClick={() => setDialog({ type: "assign", posting: p })}>所属を変更</button>
                </span>
              </div>
            ))}
          </div>
        ))}
      </section>

      <section className="jm-card jv-section">
        <h3 className="jm-h3">旧掲載と新しい掲載の関係</h3>
        {detail.successions.length === 0 ? <p className="jm-sub">記録はありません。</p> : (
          <ul className="jv-list">
            {detail.successions.map(s => (
              <li key={s.id}><b>{title(s.old_posting_id)}</b> → <b>{title(s.new_posting_id)}</b>：{SUCCESSION_MODES[s.mode]}（{s.decided_on.replaceAll("-", "/")}）{s.reason && `・${s.reason}`}</li>
            ))}
          </ul>
        )}
        {unrelated && <p className="jm-meta">関係が記録されていない掲載回があります（既存データの移行分など）。根拠が確認できた場合だけ記録してください。<button type="button" className="jm-link" onClick={() => setDialog({ type: "succession" })}>関係を記録する</button></p>}
      </section>

      {detail.former_postings.length > 0 && (
        <section className="jm-card jv-section">
          <h3 className="jm-h3">以前この募集案件に所属していた掲載回</h3>
          <ul className="jv-list">{detail.former_postings.map(p => <li key={p.id}><Link to={`/jobs/${p.id}`} state={here.state}>{p.code && <span className="nks-code">{p.code}</span>}{p.title}</Link>{p.job_id && `（求人ID ${p.job_id}）`}</li>)}</ul>
        </section>
      )}

      <details className="jm-card jv-section jv-history">
        <summary>変更・所属の履歴（{detail.events.length + detail.link_history.length}件）</summary>
        <ul className="jv-list">
          {detail.events.map(e => (
            <li key={`e${e.id}`}><span className="jv-muted">{e.created_at}</span> {EVENT_LABELS[e.kind]}
              {e.kind === "updated" && e.after_value && `：${Object.keys(e.after_value).map(k => `${FIELD_LABELS[k] || k}（${e.before_value?.[k] ?? "なし"} → ${e.after_value[k] ?? "なし"}）`).join("、")}`}
              {e.kind === "closed" && e.detail?.ended_posting_ids?.length > 0 && `：掲載回${e.detail.ended_posting_ids.length}件を内部終了`}
              {e.reason && `（理由：${e.reason}）`}</li>
          ))}
          {detail.link_history.map(l => (
            <li key={`l${l.id}`}><span className="jv-muted">{l.created_at}</span> 所属：{title(l.posting_id)} → {l.vacancy_id ? (l.vacancy_id === v.id ? "この募集案件" : (overview?.vacancies || []).find(x => x.id === l.vacancy_id)?.code || `募集案件#${l.vacancy_id}`) : "所属なし"}{l.reason && `（${l.reason}）`}</li>
          ))}
        </ul>
      </details>

      {dialog?.type === "edit" && <VacancyDialog initial={v} categories={overview?.categories || []} locations={detail.locations} onClose={() => setDialog(null)} onSaved={() => done("募集案件を保存しました。")} />}
      {dialog?.type === "existing" && <JobLinkDialog parent={v} onClose={() => setDialog(null)} onSaved={() => done("既存の求人を紐付けました。")} />}
      {dialog?.type === "content" && <PostingContentDialog vacancy={v} openPostings={open} media={overview?.media || []} onClose={() => setDialog(null)}
        onSaved={res => done(res.mode === "replace" ? `掲載回を追加し、旧掲載${res.ended_posting_ids.length}件をNKS内部で終了しました。` : "掲載回を追加しました。")} />}
      {dialog?.type === "close" && <CloseVacancyDialog detail={detail} onClose={() => setDialog(null)} onSaved={res => done(`募集を終了しました（掲載回${res.ended_posting_ids.length}件をNKS内部で終了）。`)} />}
      {dialog?.type === "reopen" && <ReopenVacancyDialog detail={detail} onClose={() => setDialog(null)} onSaved={() => done("募集案件を再開しました。過去の掲載回は再公開していません。")} />}
      {dialog?.type === "succession" && <SuccessionDialog detail={detail} onClose={() => setDialog(null)} onSaved={() => done("関係を記録しました。")} />}
      {dialog?.type === "visibility" && <VisibilityDialog posting={dialog.posting} initialTarget={dialog.target || null} onClose={() => setDialog(null)} onSaved={t => done(`「${dialog.posting.title}」を${VISIBILITY[t]}にしました。`)} />}
      {dialog?.type === "people" && <VacancyPeopleModal vacancy={v} kind={dialog.kind} onClose={() => setDialog(null)} />}
      {dialog?.type === "assign" && <AssignDialog posting={dialog.posting} vacancies={overview?.vacancies || []} categories={overview?.categories || []} onClose={() => setDialog(null)}
        onSaved={() => done(`「${dialog.posting.title}」の所属を変更しました（所属の履歴に記録）。`)} />}
    </div>
  );
}
