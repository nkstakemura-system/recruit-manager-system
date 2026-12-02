// 求人原稿の入力（求人URL → 媒体・求人ID → 求人タイトル → 原稿全文の貼り付け → 「原稿を解析」→ 項目ごとの確認・修正）。
// * 原稿全文は貼り付けたまま保存する（解析の成否に関係なく失わない）。
// * 解析で入れた値・手入力した値・未取得・要確認を、色と文字で区別する。手入力・修正した値は、解析を繰り返しても上書きしない。
// * Indeed のページは取得しない（URLからは媒体と求人IDだけを読み取る。タイトルは推測しない）。
import React, { useState } from "react";
import { REVISION_FIELDS, mediaKey } from "../../../shared/jobPostings.mjs";
import { MANUSCRIPT_FIELDS, fieldStatus, isIndeedUrl, mergeParsed, parseJobUrl, parseManuscript } from "../../../shared/jobManuscript.mjs";

const FIELD = Object.fromEntries(REVISION_FIELDS.map(f => [f.key, f]));
// 抽出結果の並び（左上から：短い項目 → 仕事内容 → 条件）
const RESULT_ORDER = ["employment_type", "contact_person", "job_description", "salary", "fixed_overtime", "work_hours", "break_time", "holidays", "location",
  "requirements", "benefits", "other_conditions"];
const WIDE = new Set(["job_description", "other_conditions"]);
export const STATUS_LABELS = { auto: "自動入力", edited: "手入力", missing: "未取得", review: "要確認" };
const EMPLOYMENT_TYPES = ["正社員", "パート・アルバイト", "派遣", "契約社員", "委託"];

// 解析・URLの状態（画面の中だけ。保存はしない）
// touched：人事担当者が手で入力・修正した項目（空欄にした場合を含む。解析を繰り返しても上書き・復活させない）
export const emptyManuscriptState = () => ({ auto: {}, urlAuto: {}, review: {}, notes: {}, conflicts: {}, warnings: [], parsedBody: null, urlInfo: null, touched: [] });

export function StatusBadge({ status }) {
  return <span className={`jv-st is-${status}`}>{STATUS_LABELS[status]}</span>;
}

const rowsFor = value => Math.min(12, Math.max(2, String(value || "").split("\n").length + 1));

// form: 入力値、setForm: (updater) => void、ms: 解析の状態、setMs、ext: 詳細項目（migration 006 の列）を使えるか
// head: 媒体・参照番号など、URL・タイトルの行に並べる入力（掲載回の登録だけ）
export function ManuscriptEditor({ form, setForm, ms, setMs, ext = true, head = null, onFetch = null, fetching = false, titleError = "" }) {
  const keys = MANUSCRIPT_FIELDS.filter(k => FIELD[k] && (ext || !FIELD[k].ext));
  const results = RESULT_ORDER.filter(k => keys.includes(k));
  const [parseNote, setParseNote] = useState("");
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  // 利用者の入力（手入力・修正として記録する）
  const edit = (k, v) => { set(k, v); setMs(s => (s.touched || []).includes(k) ? s : { ...s, touched: [...(s.touched || []), k] }); };

  // 求人URL：媒体・求人ID（URL）を読み取る。手で変えた値は上書きしない
  function changeUrl(value) {
    const info = parseJobUrl(value);
    setForm(f => {
      const next = { ...f, url: value };
      const auto = ms.urlAuto;
      if (info.media && (!f.media || f.media === auto.media)) next.media = info.media;
      if (ext && info.media_job_id && (!f.media_job_id || f.media_job_id === auto.media_job_id)) next.media_job_id = info.media_job_id;
      if (ext && !info.media_job_id && f.media_job_id && f.media_job_id === auto.media_job_id) next.media_job_id = "";
      return next;
    });
    setMs(s => ({ ...s, urlInfo: value.trim() ? info : null, urlAuto: { media: info.media || s.urlAuto.media, media_job_id: info.media_job_id || "" } }));
  }

  function parse() {
    if (!form.body.trim()) { setParseNote("求人原稿の全文を貼り付けてから解析してください"); return; }
    const parsed = parseManuscript(form.body);
    const merged = mergeParsed(form, ms.auto, parsed, keys, ms.touched || []);
    setForm(() => merged.form);
    setMs(s => ({ ...s, auto: merged.auto, review: parsed.review, notes: parsed.notes, conflicts: merged.conflicts, warnings: parsed.warnings, parsedBody: form.body }));
    const kept = Object.keys(merged.conflicts).length;
    setParseNote(`原稿を解析しました（${keys.filter(k => merged.form[k]).length}項目に値あり・${keys.filter(k => !merged.form[k]).length}項目は未取得）。${kept ? `手入力した${kept}項目は上書きしていません。` : ""}保存する前に内容を確認してください。`);
  }
  const applyParsed = k => {
    const value = ms.conflicts[k];
    set(k, value);
    setMs(s => { const conflicts = { ...s.conflicts }; delete conflicts[k]; return { ...s, conflicts, auto: { ...s.auto, [k]: value }, touched: (s.touched || []).filter(x => x !== k) }; });
  };
  const keepMine = k => setMs(s => { const conflicts = { ...s.conflicts }; delete conflicts[k]; return { ...s, conflicts }; });

  const parsedOnce = ms.parsedBody != null;
  const status = k => fieldStatus(k, form, ms.auto, ms.review);
  const url = ms.urlInfo;
  const indeed = isIndeedUrl(form.url);
  const urlMismatch = ext && url?.media_job_id && form.media_job_id && form.media_job_id.trim().toLowerCase() !== url.media_job_id;
  const mediaMismatch = url?.media && form.media && "media" in form && mediaKey(form.media) !== mediaKey(url.media);

  // 手入力した値と今回の解析結果が違う項目（値は変えずに、解析結果を並べて選べるようにする）
  const conflictBox = k => ms.conflicts[k] != null && (
    <div className="jv-ms-conflict" role="note">
      <small>手入力した値を残しています。今回の解析結果：</small>
      <span className="jv-pre">{ms.conflicts[k]}</span>
      <span className="jv-ms-conflict-act">
        <button type="button" className="jm-btn is-small" onClick={() => applyParsed(k)}>解析結果を使う</button>
        <button type="button" className="jm-btn is-small" onClick={() => keepMine(k)}>手入力の値のまま</button>
      </span>
    </div>
  );

  const field = k => {
    const f = FIELD[k];
    const st = parsedOnce ? status(k) : null;
    const value = form[k] ?? "";
    const id = `jv-ms-${k}`;
    return (
      <div key={k} className={`jv-ms-field${WIDE.has(k) ? " is-wide" : ""}${st ? ` is-${st}` : ""}`}>
        {/* ラベルが入力欄を包む（既存の画面と同じ構造。項目名の直後に状態を表示） */}
        <label className="jv-ms-control">{f.label}{st && <StatusBadge status={st} />}
        {f.multiline
          ? <textarea id={id} className="jm-input" rows={rowsFor(value)} maxLength={Math.max(f.max, value.length)} value={value} onChange={e => edit(k, e.target.value)} />
          : k === "employment_type"
            ? <><input id={id} className="jm-input" list="jv-ms-emp" maxLength={Math.max(f.max, value.length)} value={value} onChange={e => edit(k, e.target.value)} />
              <datalist id="jv-ms-emp">{EMPLOYMENT_TYPES.map(t => <option key={t} value={t} />)}</datalist></>
            : <input id={id} className="jm-input" maxLength={Math.max(f.max, value.length)} value={value} onChange={e => edit(k, e.target.value)} />}
        </label>
        {value.length > f.max && <small className="jv-ms-msg is-review">{f.max.toLocaleString()}文字を超えています（{value.length.toLocaleString()}文字）。保存する前に短くしてください</small>}
        {st === "review" && ms.review[k].map(m => <small key={m} className="jv-ms-msg is-review">{m}</small>)}
        {conflictBox(k)}
      </div>
    );
  };

  const titleStatus = parsedOnce || form.title ? status("title") : null;
  return (
    <div className="jv-ms">
      <div className="jv-ms-head">
        <label className="jv-ms-url">求人URL
          <span className="jv-url-row">
            <input className="jm-input" type="url" maxLength={2000} value={form.url} onChange={e => changeUrl(e.target.value)} aria-label="求人URL" />
            {onFetch && form.url && !indeed && <button type="button" className="jm-btn is-small" disabled={fetching} onClick={onFetch}>{fetching ? "取得中…" : "公開ページから取得"}</button>}
          </span>
          {url && url.ok && (url.media || url.media_job_id) && (
            <small className="jv-ms-msg is-ok">URLから読み取り：{[url.media && `媒体 ${url.media}`, url.media_job_id && `求人ID ${url.media_job_id}`].filter(Boolean).join("・")}{indeed && "（Indeed のページは取得しません。原稿は下に貼り付けてください）"}</small>
          )}
          {url && url.notes.map(n => <small key={n} className="jv-ms-msg is-review">{n}</small>)}
          {urlMismatch && <small className="jv-ms-msg is-review">URLの求人ID（{url.media_job_id}）と、入力した求人ID（URL）が違います</small>}
          {mediaMismatch && <small className="jv-ms-msg is-review">URLの媒体（{url.media}）と、選択した掲載媒体（{form.media}）が違います</small>}
        </label>
        <div className={`jv-ms-title${titleStatus ? ` is-${titleStatus}` : ""}`}>
          <label className="jv-ms-control">求人タイトル{titleStatus && <StatusBadge status={titleStatus} />}{ms.notes.title && titleStatus === "auto" && <span className="jv-muted">（{ms.notes.title}）</span>}
            <input id="jv-ms-title" className="jm-input" maxLength={200} value={form.title} onChange={e => edit("title", e.target.value)} />
          </label>
          {titleError && <small className="jm-field-error" role="alert">{titleError}</small>}
          {conflictBox("title")}
        </div>
        <div className="jv-ms-ids">
          {head}
          {ext && (
            <label><span className="jm-label-row">求人ID（URL）</span>
              <input className="jm-input" maxLength={100} value={form.media_job_id} onChange={e => edit("media_job_id", e.target.value)} />
            </label>
          )}
        </div>
      </div>

      <div className="jv-ms-body">
        <label className="jv-ms-label" htmlFor="jv-ms-body">求人原稿（全文）<span className="jv-muted">{form.body.length.toLocaleString()} / 20,000文字</span></label>
        <textarea id="jv-ms-body" className="jp-body-input" rows={12} value={form.body} onChange={e => set("body", e.target.value)} />
        {form.body.length > 20000 && <small className="jv-ms-msg is-review">原稿全文は20,000文字までです（{form.body.length.toLocaleString()}文字）。保存できません</small>}
        <div className="jv-ms-parse">
          <button type="button" className="jm-btn is-primary" onClick={parse} disabled={!form.body.trim()}>{parsedOnce ? "原稿を再解析" : "原稿を解析"}</button>
          {parsedOnce && ms.parsedBody !== form.body && <small className="jv-ms-msg is-review">解析した後に原稿が変更されています。必要なら再解析してください（手入力した項目は上書きしません）</small>}
        </div>
        {parseNote && <p className="jm-notice" role="status">{parseNote}</p>}
        {ms.warnings.map(w => <p key={w} className="jv-ms-msg is-review">{w}</p>)}
      </div>

      <div className="jv-ms-results" aria-label="抽出結果">
        {parsedOnce && <div className="jv-ms-legend">抽出結果：{Object.keys(STATUS_LABELS).map(s => <StatusBadge key={s} status={s} />)}</div>}
        <div className="jv-ms-grid">{results.map(field)}</div>
      </div>
    </div>
  );
}

// 確認画面の行（項目・値・状態）
export function manuscriptRows(form, ms, ext = true) {
  return MANUSCRIPT_FIELDS.filter(k => k !== "title" && FIELD[k] && (ext || !FIELD[k].ext)).map(k => ({
    key: k, label: FIELD[k].label, value: form[k] || "",
    status: ms.parsedBody != null ? fieldStatus(k, form, ms.auto, ms.review) : (form[k] ? "edited" : "missing"),
    review: ms.review[k] || [],
  }));
}
