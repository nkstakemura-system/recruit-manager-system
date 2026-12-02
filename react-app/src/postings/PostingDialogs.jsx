// 求人一覧・求人詳細のダイアログ（求人の登録・内容の修正・公開／非公開の切替・応募者一覧）。
import React, { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { MEDIA, OTHER_MEDIA, REVISION_FIELDS, VISIBILITY, canonicalMedia, isDate, mediaKey, revisionDiff, similarMedia, todayTokyo } from "../../../shared/jobPostings.mjs";
import { CategoryManager, Modal, MIN_DATE, MAX_DATE } from "../marketing/MarketingForms";
import { postingsApi, errorText } from "./postingsApi";
import { ManuscriptEditor, emptyManuscriptState } from "../vacancies/ManuscriptEditor";

const EMPLOYMENT_TYPES = ["正社員", "パート・アルバイト", "派遣", "契約社員", "委託"];
const DETAIL_FIELDS = REVISION_FIELDS.filter(f => f.key !== "title" && f.key !== "body");

// 求人内容の入力欄（タイトル・全文は常に表示し、その他の項目は折り畳む）
// missing：自動取得・抽出で値が取れなかった項目（色で区別して表示する。未入力のままでも保存できる）
// optionalTitle：募集案件からの掲載回の登録（未入力なら管理用タイトルを使う）
// ext：原稿の詳細項目（migration 006 の列）を使えるか（使えない間は詳細項目を出さない）
export function RevisionFields({ form, set, openDetails, missing = null, optionalTitle = false, ext = false, errors = {} }) {
  const details = DETAIL_FIELDS.filter(f => ext || !f.ext);
  const filled = details.some(f => form[f.key]);
  return (
    <>
      <label className={`jm-block${miss(missing, "title")}${errors.title ? " is-error" : ""}`}><span className="jm-label-row">{optionalTitle ? "求人タイトル（任意）" : "求人タイトル"}<MissNote missing={missing} k="title" /></span>
        <input className="jm-input" maxLength={200} value={form.title} onChange={e => set("title", e.target.value)} />
        {errors.title && <small className="jm-field-error" role="alert">{errors.title}</small>}
      </label>
      <label className={`jm-block${miss(missing, "body")}`}><span className="jm-label-row">求人内容（全文）<MissNote missing={missing} k="body" /></span>
        <textarea className="jp-body-input" rows={9} maxLength={20000} value={form.body} onChange={e => set("body", e.target.value)} />
      </label>
      <details className="jp-fold" open={openDetails || filled || Boolean(missing)}>
        <summary>勤務地・雇用形態・給与などの詳細項目</summary>
        <div className="jm-form-grid is-two">
          {details.map(f => (
            <label key={f.key} className={`${f.multiline ? "is-span" : ""}${miss(missing, f.key)}`}><span className="jm-label-row">{f.label}<MissNote missing={missing} k={f.key} /></span>
              {f.key === "employment_type" ? (
                <>
                  <input className="jm-input" list="jp-employment-types" maxLength={f.max} value={form[f.key]} onChange={e => set(f.key, e.target.value)} />
                  <datalist id="jp-employment-types">{EMPLOYMENT_TYPES.map(t => <option key={t} value={t} />)}</datalist>
                </>
              ) : f.multiline
                ? <textarea className="jm-input" rows={2} maxLength={f.max} value={form[f.key]} onChange={e => set(f.key, e.target.value)} />
                : <input className="jm-input" type={f.key === "url" ? "url" : "text"} maxLength={f.max} value={form[f.key]} onChange={e => set(f.key, e.target.value)} />}
            </label>
          ))}
        </div>
      </details>
    </>
  );
}

// 取得・抽出できなかった項目の表示（色と文字の両方で示す）
const miss = (missing, key) => missing && missing.includes(key) ? " jv-missing" : "";
function MissNote({ missing, k }) {
  return missing && missing.includes(k) ? <span className="jv-miss-note">未取得</span> : null;
}

export const emptyRevision = () => Object.fromEntries(REVISION_FIELDS.map(f => [f.key, ""]));

// 掲載媒体の選択（既定の媒体＋登録済みの媒体＋その他の入力）
export function MediaSelect({ value, onChange, options }) {
  const list = options?.length ? options : MEDIA.map(m => m.name);
  const known = !value || list.includes(value);
  const [other, setOther] = useState(!known);
  const same = other && value ? canonicalMedia(value, list) : null;
  const near = other && value && !list.includes(same) ? similarMedia(value, list) : [];
  return (
    <>
      <select className="jm-input" value={other ? OTHER_MEDIA : value} onChange={e => {
        if (e.target.value === OTHER_MEDIA) { setOther(true); onChange(""); } else { setOther(false); onChange(e.target.value); }
      }}>
        <option value="">選択してください</option>
        {list.map(m => <option key={m} value={m}>{m}</option>)}
        <option value={OTHER_MEDIA}>その他（入力）</option>
      </select>
      {other && <input className="jm-input" maxLength={50} value={value} onChange={e => onChange(e.target.value)} aria-label="媒体名" />}
      {other && same && list.includes(same) && (
        <span className="jp-media-hint">「{same}」として登録されます（表記をそろえます）。<button type="button" className="jm-link" onClick={() => { setOther(false); onChange(same); }}>選択肢から選ぶ</button></span>
      )}
      {near.length > 0 && (
        <span className="jp-media-hint">登録済みの媒体：{near.map(n => <button key={n} type="button" className="jm-link" onClick={() => { setOther(false); onChange(n); }}>{n}</button>)}（同じ媒体なら選んでください）</span>
      )}
    </>
  );
}

export function NewPostingDialog({ categories, media, onClose, onSaved, onCategoriesChanged, ext = false }) {
  const today = todayTokyo();
  const [form, setForm] = useState({ ...emptyRevision(), category_id: "", media: "", job_id: "", visibility: "public", effective_date: today });
  // 職種は求人分析の「職種の管理」と同じマスタ。「＋」で職種の管理を開き、追加した職種を選択済みにする（入力中の内容は保持）
  const [cats, setCats] = useState(categories);
  const [catOpen, setCatOpen] = useState(false);
  useEffect(() => { setCats(categories); }, [categories]);
  const [error, setError] = useState("");
  // 未入力・誤りのある項目ごとのエラー（該当欄の直下に表示）
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setError(""); setErrors(e => (e[k] ? { ...e, [k]: "" } : e)); };
  function fieldErrors() {
    const e = {};
    if (!form.category_id) e.category_id = "職種を選択してください";
    if (!form.media.trim()) e.media = "掲載媒体を選択してください";
    if (!form.title.trim()) e.title = "求人タイトルを入力してください";
    if (form.visibility && (!isDate(form.effective_date) || form.effective_date > today)) e.effective_date = "本日以前の西暦4桁の日付を入力してください";
    return e;
  }
  function check() {
    const e = fieldErrors();
    setErrors(e);
    return Object.values(e).find(Boolean) || "";
  }
  // 連続クリック・再送で同じ求人を二重に登録しない（送信中は再送しない。サーバーも同じ送信キーの2回目を止める）
  const sending = useRef(false);
  const [clientKey] = useState(() => (globalThis.crypto?.randomUUID?.() || `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 32));
  // 保存の前に確認画面を表示する（入力内容は戻って修正しても保持）
  const [step, setStep] = useState("input");
  async function submit() {
    if (sending.current) return;
    const problem = check();
    if (problem) { setStep("input"); return; }
    sending.current = true; setBusy(true);
    const res = await postingsApi.create({ ...form, visibility: form.visibility || null, client_key: clientKey });
    setBusy(false);
    if (res.ok) { onSaved(res.data.id); return; }
    sending.current = false;
    setError(errorText(res, "登録できませんでした")); setStep("input");
  }
  const catName = cats.find(c => String(c.id) === String(form.category_id))?.name || "";
  const filled = REVISION_FIELDS.filter(f => !["title", "body"].includes(f.key) && (ext || !f.ext) && String(form[f.key] || "").trim());
  if (step === "confirm") return (
    <Modal title="求人を登録" onClose={onClose} wide>
      <p className="jm-lead">次の内容で求人を登録します（第1版として保存）。</p>
      <div className="jm-table-wrap">
        <table className="jm-table jv-confirm-table">
          <tbody>
            <tr><th scope="row">職種</th><td>{catName}</td></tr>
            <tr><th scope="row">掲載媒体</th><td>{mediaKey(form.media)}</td></tr>
            <tr><th scope="row">求人ID・参照番号</th><td>{form.job_id || "なし"}</td></tr>
            <tr><th scope="row">求人タイトル</th><td>{form.title}</td></tr>
            <tr><th scope="row">求人内容（全文）</th><td>{form.body ? `${form.body.length.toLocaleString()}文字（貼り付けたまま保存）` : "なし"}</td></tr>
            {filled.map(f => <tr key={f.key}><th scope="row">{f.label}</th><td>{form[f.key]}</td></tr>)}
            <tr><th scope="row">公開状態</th><td>{form.visibility ? `${VISIBILITY[form.visibility]}（${form.effective_date.replaceAll("-", "/")}）` : "未設定（後で設定）"}</td></tr>
          </tbody>
        </table>
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" disabled={busy} onClick={() => setStep("input")}>戻って修正</button>
        <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>{busy ? "登録中…" : "この内容で登録"}</button>
      </div>
    </Modal>
  );
  return (
    <Modal title="求人を登録" onClose={onClose} wide escape={!catOpen}>
      <div className="jm-form-grid">
        <label className={errors.category_id ? "is-error" : undefined}>職種
          <span className="jp-select-add">
            <select className="jm-input" value={form.category_id} onChange={e => set("category_id", e.target.value)}>
              <option value="">選択してください</option>
              {cats.map(c => <option key={c.id} value={c.id}>{c.name}{c.is_active ? "" : "（募集停止中）"}</option>)}
            </select>
            <button type="button" className="jm-btn is-small jp-add-btn" aria-label="職種を追加（職種の管理）" title="職種を追加（職種の管理）" onClick={() => setCatOpen(true)}>＋</button>
          </span>
          {errors.category_id && <small className="jm-field-error" role="alert">{errors.category_id}</small>}
        </label>
        <label className={errors.media ? "is-error" : undefined}>掲載媒体<MediaSelect value={form.media} options={media} onChange={v => set("media", v)} />{errors.media && <small className="jm-field-error" role="alert">{errors.media}</small>}</label>
        <label className="is-span">求人ID・参照番号（任意）
          <input className="jm-input" maxLength={200} value={form.job_id} onChange={e => set("job_id", e.target.value)} />
        </label>
      </div>
      <RevisionFields form={form} set={set} ext={ext} errors={errors} />
      <div className="jp-vis-pick">
        <span className="jm-field-label">公開状態</span>
        {[["public", "公開中"], ["private", "非公開"], ["", "未設定（後で設定）"]].map(([v, l]) => (
          <label key={v || "none"} className="jm-check"><input type="radio" name="jp-new-vis" checked={form.visibility === v} onChange={() => set("visibility", v)} />{l}</label>
        ))}
        {form.visibility && (
          <label className="jp-inline-date">{form.visibility === "public" ? "公開開始日" : "非公開日"}
            <input type="date" className="jm-input" min={MIN_DATE} max={today} value={form.effective_date} onChange={e => set("effective_date", e.target.value)} />
            {errors.effective_date && <small className="jm-field-error" role="alert">{errors.effective_date}</small>}
          </label>
        )}
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" onClick={() => { if (!check()) { setError(""); setStep("confirm"); } }}>内容を確認する</button>
      </div>
      {catOpen && (
        <CategoryManager categories={cats} onClose={() => setCatOpen(false)}
          onSaved={() => onCategoriesChanged?.().then(list => { if (Array.isArray(list)) setCats(list); })}
          onCreated={created => {
            if (!created?.id) return;
            setCats(list => list.some(c => String(c.id) === String(created.id)) ? list : [...list, { id: String(created.id), name: created.name, is_active: true }]);
            set("category_id", String(created.id));
            setCatOpen(false);
          }} />
      )}
    </Modal>
  );
}

// 項目の直下にエラーを表示した場合の印（下部のエラー表示は出さない）
const FIELD_PROBLEM = "field";
// 求人原稿の登録・編集（保存のたびに新しい版を追加し、前の版は修正履歴に残す）。原稿が未登録の求人は、CSVの確認済み情報（求人名・URL）を初期値にする
export function RevisionDialog({ detail, onClose, onSaved }) {
  const current = detail.current;
  const csv = detail.csv;
  const ext = detail.revision_ext === true;
  const [form, setForm] = useState(() => current
    ? { ...Object.fromEntries(REVISION_FIELDS.map(f => [f.key, current[f.key] ?? ""])), change_summary: "", change_reason: "" }
    : { ...emptyRevision(), title: detail.posting.csv_title || detail.posting.title || "", url: csv?.job_url || "", location: csv?.location || "", change_summary: "", change_reason: "" });
  const [ms, setMs] = useState(emptyManuscriptState);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  // 連続クリックで同じ版を二重に送らない（サーバーも版の番号の確認で2回目を止める）
  const sending = useRef(false);
  const [step, setStep] = useState("input");
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setError(""); setErrors(e => (e[k] ? { ...e, [k]: "" } : e)); };
  // 保存する値（詳細項目の列が無い間は送らない）と、現在の版との違い（確認画面に表示）
  const body = Object.fromEntries(Object.entries(form).filter(([k]) => ext || !REVISION_FIELDS.find(f => f.key === k)?.ext));
  const changes = revisionDiff(current, Object.fromEntries(REVISION_FIELDS.map(f => [f.key, (f.multiline ? String(body[f.key] ?? "").replace(/\r\n?/g, "\n").trim() : String(body[f.key] ?? "").trim().replace(/\s+/g, " ")) || null])));
  function check() {
    // 未入力の必須項目は、該当欄の直下に表示する
    const e = {};
    if (!form.title.trim()) e.title = "求人タイトルを入力してください";
    if (current && !form.change_summary.trim()) e.change_summary = "修正内容を入力してください";
    setErrors(e);
    if (Object.keys(e).length) return FIELD_PROBLEM;
    const over = REVISION_FIELDS.find(f => (ext || !f.ext) && (form[f.key] || "").length > f.max);
    if (over) return `${over.label}は${over.max.toLocaleString()}文字以内にしてください`;
    if (current && !changes.length) return "求人内容に変更がありません";
    return "";
  }
  async function submit() {
    if (sending.current) return;
    sending.current = true; setBusy(true);
    const res = await postingsApi.addRevision(detail.posting.id, { ...body, expected_revision_no: current ? current.revision_no : 0 });
    setBusy(false);
    if (res.ok) { onSaved(res.data.revision_no); return; }
    sending.current = false;
    setError(errorText(res, "保存できませんでした")); setStale(res.status === 409);
  }
  const saveLabel = current ? "新しい版として保存" : "求人原稿を登録";
  if (step === "confirm") return (
    <Modal title={current ? `求人原稿を編集（第${current.revision_no + 1}版として保存）` : "求人原稿を登録"} onClose={onClose} wide size={ext ? "xl" : ""}>
      <p className="jm-lead">{current ? `次の${changes.length}項目を変更して、第${current.revision_no + 1}版として保存します（第${current.revision_no}版までの内容は修正履歴に残ります）。` : "次の内容で求人原稿（第1版）を登録します。"}</p>
      <div className="jm-table-wrap">
        <table className="jm-table jv-confirm-table jp-diff">
          <thead><tr><th>項目</th><th>{current ? "修正前 → 修正後" : "内容"}</th></tr></thead>
          <tbody>
            {changes.map(c => (
              <tr key={c.key}><th scope="row">{c.label}</th><td>
                {c.key === "body"
                  ? <details className="jv-body-preview"><summary>{current ? `${(c.before || "").length.toLocaleString()}文字 → ` : ""}{(c.after || "").length.toLocaleString()}文字（貼り付けたまま保存）</summary><div className="jv-pre">{c.after}</div></details>
                  : <>{current && <><span className="jp-before">{c.before ?? "（なし）"}</span><span aria-hidden="true"> → </span></>}<span className="jp-after">{c.after ?? "（削除）"}</span></>}
              </td></tr>
            ))}
            {current && <tr><th scope="row">修正内容</th><td>{form.change_summary}{form.change_reason && `（理由：${form.change_reason}）`}</td></tr>}
          </tbody>
        </table>
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        {stale && <button type="button" className="jm-btn" onClick={() => window.location.reload()}>画面を読み込み直す</button>}
        <button type="button" className="jm-btn" disabled={busy} onClick={() => { setStep("input"); setError(""); setStale(false); }}>戻って修正</button>
        <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>{busy ? "保存中…" : saveLabel}</button>
      </div>
    </Modal>
  );
  return (
    <Modal title={current ? `求人原稿を編集（第${current.revision_no + 1}版として保存）` : "求人原稿を登録"} onClose={onClose} wide size={ext ? "xl" : ""}>
      {!current && (csv || detail.posting.csv_title) && <p className="jm-sub is-info">CSVの確認済みの情報（求人名{csv?.job_url ? "・求人URL" : ""}）を入力済みです。その他の項目は推測で補完していません。</p>}
      {ext
        ? <ManuscriptEditor form={form} setForm={updater => { setForm(updater); setError(""); setErrors({}); }} ms={ms} setMs={setMs} titleError={errors.title || ""} />
        : <RevisionFields form={form} set={set} errors={errors} />}
      {current && (
        <div className="jm-form-grid is-two">
          <label className={errors.change_summary ? "is-error" : undefined}>修正内容<input className="jm-input" maxLength={500} value={form.change_summary} onChange={e => set("change_summary", e.target.value)} />
            {errors.change_summary && <small className="jm-field-error" role="alert">{errors.change_summary}</small>}</label>
          <label>修正理由（任意）<input className="jm-input" maxLength={500} value={form.change_reason} onChange={e => set("change_reason", e.target.value)} /></label>
        </div>
      )}
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" onClick={() => { const problem = check(); if (!problem) { setError(""); setStep("confirm"); } else setError(problem === FIELD_PROBLEM ? "" : problem); }}>内容を確認する</button>
      </div>
    </Modal>
  );
}

// 公開／非公開／終了・アーカイブの切替（NKS内部の管理状態。外部サイトは変更しない）。
// 終了・アーカイブした掲載回の再開は、確認と理由を必須にする（募集案件の再開では再公開しない）
const DATE_LABELS = { public: "公開開始日", private: "非公開日", ended: "終了日" };
export function VisibilityDialog({ posting, onClose, onSaved, initialTarget = null }) {
  const today = todayTokyo();
  const current = posting.visibility;
  const reopening = current === "ended";
  const [target, setTarget] = useState(initialTarget || (current === "public" ? "private" : current === "private" ? "public" : ""));
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const label = DATE_LABELS[target] || "公開開始日";
  async function submit() {
    if (!target) { setError("公開状態を選択してください"); return; }
    if (!isDate(date) || date > today) { setError(`${label}は本日以前の西暦4桁の日付を入力してください`); return; }
    if (posting.visibility_since && date < posting.visibility_since) { setError(`日付は直前の切替日（${posting.visibility_since}）以降を入力してください`); return; }
    if (reopening && (!confirm || !reason.trim())) { setError("終了した掲載回を再開するには、確認と理由の入力が必要です"); return; }
    setBusy(true);
    const res = await postingsApi.setVisibility(posting.id, { visibility: target, effective_date: date, reason, expected_seq: posting.visibility_seq, confirm_reopen: reopening ? confirm : undefined });
    setBusy(false);
    if (res.ok) onSaved(target); else setError(errorText(res, "変更できませんでした"));
  }
  // 未設定（要設定）の求人は、従来どおり公開中・非公開から選ぶ（終了は状態を設定した後に選べる）
  // 「終了・アーカイブ」は migration 006 の適用後だけ（適用前のDBは公開・非公開しか保存できない）。posting.vacancy は 006 適用後だけ値を持つ
  const endable = posting.vacancy !== undefined || posting.vacancy_id !== undefined;
  const choices = [["public", "公開中"], ["private", "非公開"], ["ended", "終了・アーカイブ"]].filter(([v]) => v !== current && !(reopening && v === "ended") && !(current == null && v === "ended") && !(v === "ended" && !endable));
  const title = current == null ? "公開状態を設定" : reopening ? "終了した掲載回を再開しますか？" : target === "ended" ? "この掲載回を終了しますか？" : target === "private" ? "この求人を非公開にしますか？" : "この求人を公開しますか？";
  return (
    <Modal title={title} onClose={onClose}>
      <p className="jm-lead">{posting.code && <span className="nks-code">{posting.code}</span>}<b>{posting.title}</b><span className={`jp-vis is-${current || "unset"}`}>{current ? VISIBILITY[current] : "要設定"}</span>{target && <><span aria-hidden="true">→</span><span className={`jp-vis is-${target}`}>{VISIBILITY[target]}</span></>}</p>
      <div className="jp-vis-pick" role="radiogroup" aria-label="変更後の状態">
        {choices.map(([v, l]) => (
          <label key={v} className="jm-check"><input type="radio" name="jp-vis" checked={target === v} onChange={() => { setTarget(v); setError(""); }} />{l}</label>
        ))}
      </div>
      <div className="jm-form-grid is-two">
        <label>{label}<input type="date" className="jm-input" min={posting.visibility_since || MIN_DATE} max={today || MAX_DATE} value={date} onChange={e => { setDate(e.target.value); setError(""); }} /></label>
        <label>{reopening ? "理由" : "理由（任意）"}<input className="jm-input" maxLength={500} value={reason} onChange={e => { setReason(e.target.value); setError(""); }} /></label>
      </div>
      {reopening && <label className="jm-check jv-confirm"><input type="checkbox" checked={confirm} onChange={e => { setConfirm(e.target.checked); setError(""); }} />終了した掲載回を再開します（NKS内部の状態だけを変更し、外部サイトの掲載は変更しません）</label>}
      <p className="jm-meta">NKS内部の管理状態です。Indeed・ハローワークなどの外部サイトの掲載は変更されません。</p>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className={`jm-btn ${target === "private" || target === "ended" ? "is-danger" : "is-primary"}`} disabled={busy} onClick={submit}>{current == null ? "設定する" : target === "ended" ? "終了する" : target === "private" ? "はい" : reopening ? "再開する" : "公開する"}</button>
      </div>
    </Modal>
  );
}

// 応募者・採用の対象者一覧。氏名から既存の応募者詳細へ移動する（戻る先として現在の画面・絞り込みを渡す）
export function CandidatesModal({ posting, kind, onClose }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [state, setState] = useState({ loading: true, list: [], error: "" });
  useEffect(() => {
    let alive = true;
    postingsApi.candidates(posting.id, kind).then(res => {
      if (!alive) return;
      setState(res.ok ? { loading: false, list: res.data.candidates, error: "" } : { loading: false, list: [], error: errorText(res, "読み込めませんでした") });
    }).catch(() => alive && setState({ loading: false, list: [], error: "読み込めませんでした" }));
    return () => { alive = false; };
  }, [posting.id, kind]);
  const onList = location.pathname === "/jobs";
  const open = id => navigate(`/candidates/${id}?view=detail`, { state: {
    from: location.pathname + location.search, fromLabel: onList ? "求人一覧へ戻る" : "求人詳細へ戻る",
    // 求人詳細から開いた場合は、その求人詳細の戻り先（一覧の絞り込み）も渡す
    listFrom: onList ? null : (typeof location.state?.from === "string" ? location.state.from : null),
  } });
  return (
    <Modal title={`${kind === "hired" ? "採用" : "応募者"}：${posting.title}`} onClose={onClose} wide>
      <p className="jm-meta">{kind === "hired" ? "現在の選考状態が内定・入社予定・入社の応募者です。" : "この求人を応募経路として登録した応募者です（求人分析のCSVの応募数とは別）。"}</p>
      {state.loading ? <p>読込中…</p> : state.error ? <p className="jm-error">{state.error}</p> : state.list.length === 0 ? <p className="jm-sub">該当する応募者はいません。</p> : (
        <div className="jm-table-wrap">
          <table className="jm-table jp-people">
            <thead><tr><th>氏名</th><th>応募日</th><th>応募経路</th><th>現在の選考状態</th></tr></thead>
            <tbody>
              {state.list.map(c => (
                <tr key={c.id}>
                  <td><button type="button" className="jm-link jp-name" onClick={() => open(c.id)}>{c.name}</button>{c.archived && <span className="jm-chip is-muted jp-mini">アーカイブ</span>}</td>
                  <td>{c.applied_date ? c.applied_date.replaceAll("-", "/") : "—"}</td>
                  <td>{c.source_type || "未設定"}{c.agent_name ? `（${c.agent_name}）` : ""}</td>
                  <td><span className={`jp-sel${c.hired ? " is-hired" : ""}`}>{c.selection_label}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

export const mediaLabelOf = value => mediaKey(value) || "—";
