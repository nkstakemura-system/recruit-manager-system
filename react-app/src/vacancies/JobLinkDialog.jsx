import React, { useEffect, useState } from "react";
import { Modal } from "../marketing/MarketingForms";
import { vacanciesApi } from "./vacanciesApi";
import { AssignDialog, PostingContentDialog, VacancyDialog } from "./VacancyDialogs";
import "./vacancies.css";

export function JobLinkDialog({ posting, parent, onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [choice, setChoice] = useState("");
  const [create, setCreate] = useState(false);
  const [createdId, setCreatedId] = useState("");
  const [existing, setExisting] = useState(null);
  useEffect(() => {
    let active = true;
    vacanciesApi.list().then(res => {
      if (!active) return;
      if (!res.ok || !res.data?.ready) return setError("募集案件を取得できません。閉じて再度お試しください。");
      setData(res.data);
      if (createdId) setChoice(createdId);
    }).catch(() => { if (active) setError("募集案件を取得できません。"); });
    return () => { active = false; };
  }, [createdId]);

  const item = posting && data?.postings.find(p => p.id === posting.id);
  const stale = posting && data && (!item || (item.vacancy_id ?? null) !== (posting.vacancy?.id ?? null));
  const open = data?.vacancies.filter(v => v.status === "open") || [];
  const destination = open.find(v => v.id === parent?.id);
  const unavailable = stale || (parent && data && !destination);
  if (error || !data || unavailable) return (
    <Modal title="募集案件" onClose={onClose}>
      <p role="status">{error || (unavailable ? "所属または募集状況が変わりました。画面を更新してください。" : "読込中…")}</p>
    </Modal>
  );
  if (item || existing) return (
    <AssignDialog posting={item || existing} vacancies={destination ? [destination] : data.vacancies}
      initialTarget={destination?.id} categories={data.categories} onClose={onClose} onSaved={onSaved} />
  );
  if (create) return (
    <VacancyDialog categories={data.categories} locations={data.locations} onClose={() => setCreate(false)}
      onSaved={id => { setData(null); setCreate(false); setCreatedId(id); }} />
  );
  const selected = open.find(v => v.id === choice);
  if (selected && (confirmed || createdId)) return (
    <PostingContentDialog vacancy={selected} media={data.media}
      openPostings={data.postings.filter(p => p.vacancy_id === choice && p.visibility !== "ended")}
      onClose={onClose} onSaved={res => onSaved(res.id)} />
  );
  const unassigned = data.postings.filter(p => p.vacancy_id == null);
  return (
    <Modal title={parent ? "未所属の求人を紐付け" : "求人を登録"} onClose={onClose}>
      {parent && <p className="jm-lead">{destination.code} {destination.title}</p>}
      <label className="jm-block">{parent ? "未所属の求人" : "募集案件"}
        <select className="jm-input" value={choice} onChange={e => setChoice(e.target.value)}>
          <option value="">選択してください</option>
          {parent ? unassigned.map(p => <option key={p.id} value={p.id}>{p.media} · {p.title}（{p.job_id || "#" + p.id}）</option>)
            : open.map(v => <option key={v.id} value={v.id}>{v.code} {v.title} {v.location}</option>)}
        </select>
      </label>
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        {parent ? <button type="button" disabled={!choice} className="jm-btn is-primary" onClick={() => setExisting(unassigned.find(p => p.id === choice))}>所属を確認</button>
          : <button type="button" className="jm-btn" onClick={() => setCreate(true)}>＋ 募集案件を登録</button>}
        {!parent && <button type="button" className="jm-btn is-primary" disabled={!selected} onClick={() => setConfirmed(true)}>掲載内容の登録へ</button>}
      </div>
    </Modal>
  );
}
