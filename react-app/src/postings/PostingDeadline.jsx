import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiFetch } from "../api";
import { isDate } from "../../../shared/jobPostings.mjs";
import "./postingDeadline.css";

const format = d => d?.replaceAll("-", "/") || "未設定";
const warning = n => n < 0 ? `期限超過（${-n}日）` : n === 0 ? "本日期限" : n === 1 ? "明日期限" : `あと${n}日`;
async function fetchRows() {
  const res = await apiFetch("/api/posting-deadlines");
  if (!res.ok) throw new Error("期限を確認できませんでした");
  const data = await res.json();
  if (!Array.isArray(data.deadlines)) throw new Error("期限を確認できませんでした");
  return data.deadlines;
}

export function DeadlineAlerts() {
  const [rows, setRows] = useState(null), [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    fetchRows().then(r => { if (active) setRows(r); }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, []);
  if (error) return <p className="nks-deadline-error" role="alert">求人の掲載期限を確認できませんでした。再読み込みしてください。</p>;
  const alerts = rows?.filter(r => r.alert) || [];
  if (!alerts.length) return null;
  return <section className="nks-deadline-alerts print-hide" aria-label="求人掲載期限の通知">
    <h3>求人掲載期限の確認 <span>{alerts.length}件</span></h3>
    <ul>{alerts.map(r => <li key={r.id}>
      <span className={r.remaining <= 0 ? "nks-deadline-danger" : "nks-deadline-soon"}>{warning(r.remaining)}</span>
      <Link to={`/jobs/${r.id}`} state={{ from: "/" }}>{r.title}</Link>
      <span className="nks-deadline-date">{r.media}　{format(r.deadline)}</span>
    </li>)}</ul>
  </section>;
}

export function PostingDeadline({ posting }) {
  const [row, setRow] = useState(null), [error, setError] = useState(""), [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(""), [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setRow(null); setError("");
    fetchRows().then(rows => {
      if (!active) return;
      const match = rows.find(r => r.id === String(posting.id) && r.visibility_seq === posting.visibility_seq);
      if (!match) setError("公開状態が変更されました。画面を再読み込みしてください。");
      else setRow(match);
    }).catch(() => { if (active) setError("掲載期限を確認できませんでした。"); });
    return () => { active = false; };
  }, [posting.id, posting.visibility_seq, reload]);
  const save = async deadline => {
    if (busy || !row) return;
    setBusy(true); setError("");
    try {
      const res = await apiFetch(`/api/job-postings/${encodeURIComponent(posting.id)}/deadline`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deadline, expected_seq: row.visibility_seq, expected_version: row.version })
      });
      const data = await res.json();
      if (!res.ok || data.ok !== true) throw new Error(data.error || "期限を保存できませんでした");
      setEditing(false); setReload(n => n + 1);
    } catch (e) { setError(e.message || "保存結果を確認できませんでした。再読み込みしてください。"); }
    finally { setBusy(false); }
  };
  return <div className="nks-deadline-detail">
    {row && <div className="nks-deadline-line">
      <b>掲載期限</b><span>{format(row.deadline)}</span>
      {row.deadline && <span className="nks-deadline-source">{row.manual ? "手動設定" : "自動目安（公開開始から1か月）"}</span>}
      {row.alert && <span className={row.remaining <= 0 ? "nks-deadline-danger" : "nks-deadline-soon"}>{warning(row.remaining)}</span>}
      {!editing && <button type="button" className="jm-btn is-small" onClick={() => { setDraft(row.deadline || row.start); setEditing(true); }}>期限を変更</button>}
    </div>}
    {row && editing && <form className="nks-deadline-line" onSubmit={e => { e.preventDefault(); if (isDate(draft) && draft >= row.start) save(draft); }}>
      <label htmlFor="posting-deadline-date">期限日</label>
      <input id="posting-deadline-date" type="date" value={draft} min={row.start} max="9999-12-31" required disabled={busy} onChange={e => setDraft(e.target.value)} />
      <button type="submit" className="jm-btn is-primary is-small" disabled={busy || !isDate(draft) || draft < row.start}>保存</button>
      {row.manual && <button type="button" className="jm-btn is-small" disabled={busy} onClick={() => save(null)}>{row.automatic ? "自動目安に戻す" : "期限設定を解除"}</button>}
      <button type="button" className="jm-btn is-small" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </form>}
    {error && <p role="alert" className="nks-deadline-error">{error}</p>}
  </div>;
}
