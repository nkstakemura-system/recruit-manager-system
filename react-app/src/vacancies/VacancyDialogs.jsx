// 募集案件（第6弾）のダイアログ：募集案件の登録・編集、掲載内容の登録（新しい掲載回）、募集終了・再開、既存の求人の所属（移行）、掲載関係の記録、応募者一覧。
// 外部媒体（Indeed等）の掲載・停止は操作しない（NKS内部の管理状態だけを変更する）。
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  RECRUIT_CLASSES, SUCCESSION_MODES, locationSuggestions, isNewLocation, vacancyTitle, todayTokyo, isDate, vacancyCandidates, codePrefixOf, VACANCY_DATE_MIN, VACANCY_DATE_MAX,
} from "../../../shared/jobVacancies.mjs";
import { REVISION_FIELDS, VISIBILITY, mediaKey } from "../../../shared/jobPostings.mjs";
import { Field, Modal, MIN_DATE, Tip } from "../marketing/MarketingForms";
import { MediaSelect, emptyRevision } from "../postings/PostingDialogs";
import { vacanciesApi, errorText } from "./vacanciesApi";
import { MANUSCRIPT_FIELDS, mergeParsed } from "../../../shared/jobManuscript.mjs";
import { ManuscriptEditor, emptyManuscriptState, manuscriptRows } from "./ManuscriptEditor";

const LABEL = Object.fromEntries(REVISION_FIELDS.map(f => [f.key, f.label]));

// ---------- 勤務地・拠点（既存の候補を表示。新しい表記も入力したまま登録できる） ----------
export function LocationInput({ value, onChange, names = [], id = "jv-location", invalid = false }) {
  const [open, setOpen] = useState(false);
  const list = useMemo(() => locationSuggestions(value, names), [value, names]);
  const fresh = isNewLocation(value, names);
  return (
    <span className="jv-loc">
      <input id={id} className="jm-input" maxLength={100} value={value} autoComplete="off" role="combobox" aria-expanded={open && list.length > 0} aria-controls={`${id}-list`}
        aria-invalid={invalid || undefined} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} onChange={e => { onChange(e.target.value); setOpen(true); }} />
      {open && list.length > 0 && (
        <span className="jv-loc-list" id={`${id}-list`} role="listbox" aria-label="登録済みの勤務地">
          {list.map(n => <button key={n} type="button" role="option" aria-selected={n === value} className="jv-loc-opt" onMouseDown={e => e.preventDefault()} onClick={() => { onChange(n); setOpen(false); }}>{n}</button>)}
        </span>
      )}
      {/* 表記の違い（ときがわ／ときがわ町）による登録ミスに気付けるように、新しい表記のときだけ短く示す */}
      {fresh && <small className="jv-note">新しい勤務地として登録します</small>}
    </span>
  );
}

// ---------- 募集案件の登録・編集 ----------
// 説明文・例文は置かない。必須項目は保存時に確認し、足りない項目の直下にだけエラーを出す。
// 社内管理番号（部署名の先頭の1文字＋連番）は登録時にサーバーが採番する（編集で部署名を変えても番号は変わらない）
const newKey = () => (globalThis.crypto?.randomUUID?.() || `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
// 送信キー：1回の登録操作（同じ画面）の中では、結果が確定する（成功・登録済み）まで同じキーで再送する（通信が切れても二重に登録しない）。
// その操作の中で送った内容は、すべてそのキーに結び付けて覚える（途中で内容を直して再送した場合も含む）。
// 画面を開き直した場合は、結果が未確定の前回の操作で送ったことのある内容と同じときだけ同じキーを使う
// （同じ内容の再登録は「登録済み」として前回の結果へ進み、別の内容は新しいキーで登録する）
// 結果が未確定の操作は複数あり得るため、範囲（募集案件の登録・募集案件ごとの掲載回）ごとにすべて覚える（ページを読み込み直すまで）
const pending = new Map(); // scope → [{ key, fps: Set（送った内容） }]
function sendKey(sessionRef, scope, body) {
  const fp = JSON.stringify(body);
  const list = pending.get(scope) || [];
  let entry = sessionRef.current ? list.find(e => e.key === sessionRef.current) : list.find(e => e.fps.has(fp));
  if (!entry) { entry = { key: sessionRef.current || newKey(), fps: new Set() }; list.push(entry); }
  entry.fps.add(fp);
  pending.set(scope, list);
  sessionRef.current = entry.key;
  return entry.key;
}
// 結果が確定した操作（成功・登録済み）のキーだけを解除する
const settled = (scope, sessionRef) => { pending.set(scope, (pending.get(scope) || []).filter(e => e.key !== sessionRef.current)); };
export function VacancyDialog({ initial = null, categories = [], locations = [], onClose, onSaved }) {
  const today = todayTokyo();
  const [form, setForm] = useState(() => initial
    ? { title: initial.title, department: initial.department || "", job_type: initial.job_type, recruit_class: initial.recruit_class, location: initial.location || "",
      registered_on: initial.registered_on, creator_name: initial.creator_name || "", reason: "" }
    : { title: "", department: "", job_type: "", recruit_class: "", location: "", registered_on: today, creator_name: "", reason: "" });
  // 管理用タイトルは部署・職種・募集区分から自動で作る。利用者が直接編集したら自動更新しない
  const [titleTouched, setTitleTouched] = useState(Boolean(initial));
  // 求人分析の職種（旧・職種別分析の集計先）は選ばせない：登録時にサーバーが入力した職種から決める（旧職種マスタに無ければ職種名のまま追加）。編集では変えない
  const [errors, setErrors] = useState({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const sessionKey = useRef(null);
  const auto = vacancyTitle(form);
  const set = (k, v) => {
    setForm(f => {
      const next = { ...f, [k]: v };
      if (!titleTouched && ["department", "job_type", "recruit_class"].includes(k)) next.title = vacancyTitle(next);
      return next;
    });
    setErrors(e => (e[k] ? { ...e, [k]: "" } : e)); setError("");
  };
  const jobTypes = useMemo(() => [...new Set(categories.map(c => c.name.replace(/（.*?）/g, "")))], [categories]);
  function validate() {
    const e = {};
    if (!form.department.trim()) e.department = "部署を入力してください";
    else if (!codePrefixOf(form.department)) e.department = "部署名には文字または数字を含めてください";
    if (!form.job_type.trim()) e.job_type = "職種を入力してください";
    if (!form.recruit_class) e.recruit_class = "募集区分を選択してください";
    if (!isDate(form.registered_on)) e.registered_on = "西暦4桁の正しい日付を入力してください";
    else if (form.registered_on < VACANCY_DATE_MIN || form.registered_on > VACANCY_DATE_MAX) e.registered_on = "2000年〜2099年の日付を入力してください";
    if (form.job_type.trim().length > 50) e.job_type = "職種は50文字以内で入力してください";
    // 管理用タイトルは空なら部署・職種・募集区分から自動で作る（部署・職種があれば必ず作れるため、ここでは確認しない）
    return e;
  }
  async function submit() {
    if (sending.current) return;
    const e = validate();
    setErrors(e);
    if (Object.values(e).some(Boolean)) { setError(""); return; }
    sending.current = true; setBusy(true);
    const body = { ...form, title: form.title.trim() || auto };
    const res = initial ? await vacanciesApi.update(initial.id, { ...body, expected_version: initial.version })
      : await vacanciesApi.create({ ...body, client_key: sendKey(sessionKey, "vacancy", body) });
    setBusy(false);
    // 応答の本文（登録したID）まで受け取れた場合だけ、登録の結果が確定したとみなす
    if (res.ok && res.data?.id) { if (!initial) settled("vacancy", sessionKey); onSaved(res.data.id); return; }
    // 同じ送信キーで登録済み（応答が届かず再送した場合など）は、登録済みの募集案件へ進む（二重に作らない）
    if (!initial && res.data?.code === "already_saved" && res.data?.vacancy_id) { settled("vacancy", sessionKey); onSaved(res.data.vacancy_id); return; }
    sending.current = false;
    if (res.data?.field_errors) { setErrors(res.data.field_errors); setError(""); return; }
    setError(errorText(res, "保存できませんでした"));
  }
  const err = k => errors[k] || "";
  return (
    <Modal title={initial ? `募集案件を編集（${initial.code}）` : "募集案件を登録"} onClose={onClose} wide>
      <div className="jm-form-grid is-two jv-vacancy-form">
        <Field label="部署" htmlFor="jv-dept" error={err("department")}>
          <input id="jv-dept" className="jm-input" maxLength={100} value={form.department} onChange={e => set("department", e.target.value)} aria-invalid={!!err("department") || undefined} />
        </Field>
        <Field label="職種" htmlFor="jv-job-type" error={err("job_type")}>
          <input id="jv-job-type" className="jm-input" list="jv-job-types" maxLength={50} value={form.job_type} onChange={e => set("job_type", e.target.value)} aria-invalid={!!err("job_type") || undefined} />
          <datalist id="jv-job-types">{jobTypes.map(t => <option key={t} value={t} />)}</datalist>
        </Field>
        <Field label="募集区分" span error={err("recruit_class")}>
          <div className="jm-seg" role="radiogroup" aria-label="募集区分">
            {Object.entries(RECRUIT_CLASSES).map(([k, l]) => (
              <label key={k} className={form.recruit_class === k ? "is-on" : ""}><input type="radio" name="jv-class" checked={form.recruit_class === k} onChange={() => set("recruit_class", k)} />{l}</label>
            ))}
          </div>
        </Field>
        <Field label="勤務地・拠点" htmlFor="jv-location">
          <LocationInput value={form.location} names={locations} onChange={v => set("location", v)} />
        </Field>
        <Field label="登録日" htmlFor="jv-registered" error={err("registered_on")}>
          <input id="jv-registered" type="date" className="jm-input" min={VACANCY_DATE_MIN} max={VACANCY_DATE_MAX} value={form.registered_on} onChange={e => set("registered_on", e.target.value)} aria-invalid={!!err("registered_on") || undefined} />
        </Field>
        <Field label="作成者" htmlFor="jv-creator">
          <input id="jv-creator" className="jm-input" maxLength={50} value={form.creator_name} onChange={e => set("creator_name", e.target.value)} />
        </Field>
        <Field label="管理用タイトル" htmlFor="jv-title" span error={err("title")}
          aside={titleTouched && auto && form.title !== auto ? <button type="button" className="jm-link" onClick={() => { setTitleTouched(false); setForm(f => ({ ...f, title: auto })); }}>自動作成に戻す</button> : null}>
          <input id="jv-title" className="jm-input" maxLength={200} value={form.title} onChange={e => { setTitleTouched(true); setForm(f => ({ ...f, title: e.target.value })); setErrors(x => ({ ...x, title: "" })); }} aria-invalid={!!err("title") || undefined} />
        </Field>
        {initial && <Field label="変更の理由（任意）" htmlFor="jv-reason" span><input id="jv-reason" className="jm-input" maxLength={500} value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} /></Field>}
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>{busy ? "保存中…" : initial ? "保存する" : "保存して掲載内容の入力へ"}</button>
      </div>
    </Modal>
  );
}

// ---------- 掲載内容の登録（新しい掲載回） ----------
const MEDIA_REQUIRED = "掲載媒体を選択してください";
// openPostings: この募集案件の未終了の掲載回（あれば旧掲載の扱い A／B の選択を必須にする）
export function PostingContentDialog({ vacancy, openPostings = [], media = [], onClose, onSaved }) {
  const today = todayTokyo();
  const [step, setStep] = useState("input");
  const [form, setForm] = useState({ ...emptyRevision(), media: "", job_id: "", effective_date: today });
  const [ms, setMs] = useState(emptyManuscriptState);
  const [fetching, setFetching] = useState(false);
  const [notice, setNotice] = useState("");
  const [rel, setRel] = useState({ mode: "", old: openPostings.map(p => p.id), confirm: false, reason: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // 連続クリック・再送で同じ掲載回を二重に登録しない（送信中は再送しない。サーバーも同じ送信キーの2回目を止める）
  const sending = useRef(false);
  const sessionKey = useRef(null);
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setError(""); };
  const setFormClear = updater => { setForm(updater); setError(""); };
  // 許可した媒体の公開ページ（Indeed 以外）からの取得。取得した値は解析と同じく、手入力した項目を上書きしない
  // 取得の完了時は、取得を始めた時点ではなく最新の入力に反映する（取得中の入力を巻き戻さない）
  const formRef = useRef(form); formRef.current = form;
  const msRef = useRef(ms); msRef.current = ms;
  async function fetchUrl() {
    const requested = form.url;
    setNotice(""); setFetching(true);
    const res = await vacanciesApi.fetchContent(requested);
    setFetching(false);
    if (!res.ok) { setNotice(errorText(res, "取得できませんでした")); return; }
    if (!res.data.ok) { setNotice(`${res.data.message}（求人ページの文章を「求人原稿（全文）」に貼り付けて解析してください）`); return; }
    const cur = formRef.current;
    const st = msRef.current;
    if (cur.url !== requested) { setNotice("取得中に求人URLが変更されたため、取得した内容は使いませんでした。もう一度取得してください"); return; }
    // 原稿全文が入力済みなら、取得した本文で置き換えない（貼り付けた全文を失わない）。手入力した項目も上書きしない
    const keys = ["title", ...(cur.body.trim() ? [] : ["body"]), ...MANUSCRIPT_FIELDS].filter((k, i, a) => a.indexOf(k) === i);
    const merged = mergeParsed(cur, st.auto, { fields: res.data.fields || {} }, keys, st.touched || []);
    setForm(merged.form);
    setMs(s => ({ ...s, auto: merged.auto, conflicts: { ...s.conflicts, ...merged.conflicts }, parsedBody: merged.form.body, review: {}, warnings: [] }));
    setNotice("公開ページの内容を仮入力しました。保存する前に内容を確認してください。");
  }
  function check() {
    if (!form.media.trim()) return MEDIA_REQUIRED;
    if (form.url && !/^https?:\/\/\S+$/i.test(form.url.trim())) return "求人URLは http:// または https:// で始まるURLを入力してください";
    if (form.body.length > 20000) return "求人原稿（全文）は20,000文字以内にしてください";
    const over = REVISION_FIELDS.find(f => (form[f.key] || "").length > f.max);
    if (over) return `${over.label}は${over.max.toLocaleString()}文字以内にしてください`;
    if (!isDate(form.effective_date) || form.effective_date > today) return "掲載開始日は本日以前の西暦4桁の日付を入力してください";
    if (openPostings.length) {
      if (!rel.mode) return "旧掲載の扱い（A：終了して新しく掲載／B：続けて同時に掲載）を選択してください";
      if (rel.mode === "replace" && !rel.old.length) return "終了する旧掲載を選択してください";
      if (rel.mode === "replace" && !rel.confirm) return "旧掲載をNKS内部で終了してよいか確認してください";
    }
    return "";
  }
  async function submit() {
    if (sending.current) return;
    sending.current = true; setBusy(true);
    const relation = openPostings.length ? { mode: rel.mode, old_posting_ids: rel.old, confirm_end: rel.confirm, reason: rel.reason } : undefined;
    const scope = `posting:${vacancy.id}`;
    // 照合する内容は原稿・媒体などの入力だけ（旧掲載の扱いは、前回の保存で旧掲載の状態が変わると一致しなくなるため含めない）
    const res = await vacanciesApi.addPosting(vacancy.id, { ...form, relation, client_key: sendKey(sessionKey, scope, form) });
    setBusy(false);
    if (res.ok && res.data?.id) { settled(scope, sessionKey); onSaved(res.data); return; }
    // 同じ送信キーで登録済み（応答が届かずに再送した場合）：登録済みの掲載回として扱う（二重に作らない）
    if (res.data?.code === "already_saved" && res.data?.posting_id) {
      settled(scope, sessionKey);
      onSaved({ id: res.data.posting_id, vacancy_id: String(vacancy.id), ended_posting_ids: [], mode: null, already_saved: true });
      return;
    }
    sending.current = false;
    setError(errorText(res, "登録できませんでした")); setStep("input");
  }
  const rows = manuscriptRows(form, ms);
  const reviewCount = rows.filter(r => r.status === "review").length;
  return (
    <Modal title={`掲載内容の登録：${vacancy.code ? vacancy.code + " " : ""}${vacancy.title}`} onClose={onClose} wide size="xl">
      {step === "input" ? (
        <>
          <ManuscriptEditor form={form} setForm={setFormClear} ms={ms} setMs={setMs} onFetch={fetchUrl} fetching={fetching}
            head={<>
              <label className={error === MEDIA_REQUIRED ? "is-error" : undefined}><span className="jm-label-row">掲載媒体</span><MediaSelect value={form.media} options={media} onChange={v => set("media", v)} />
                {error === MEDIA_REQUIRED && <small className="jm-field-error" role="alert">{MEDIA_REQUIRED}</small>}</label>
              <label><span className="jm-label-row">参照番号（任意）<Tip text="CSV取込の照合に使う番号（Indeed のCSVの参照番号など）。URLの求人IDとは別の番号です。分からない場合は空欄で登録し、後から求人詳細で登録できます。" label="参照番号" /></span>
                <input id="jv-ref-no" className="jm-input" maxLength={200} value={form.job_id} onChange={e => set("job_id", e.target.value)} /></label>
            </>} />
          {notice && <p className="jm-notice" role="status">{notice}</p>}
          <div className="jm-form-grid is-two">
            <label>掲載開始日<input type="date" className="jm-input" min={MIN_DATE} max={today} value={form.effective_date} onChange={e => set("effective_date", e.target.value)} /></label>
          </div>
          {openPostings.length > 0 && <RelationPicker openPostings={openPostings} rel={rel} setRel={v => { setRel(v); setError(""); }} />}
          {error && error !== MEDIA_REQUIRED && <p className="jm-error" role="alert">{error}</p>}
          <div className="jm-actions">
            <button type="button" className="jm-btn" onClick={onClose}>{vacancy.draft ? "あとで登録する" : "キャンセル"}</button>
            <button type="button" className="jm-btn is-primary" onClick={() => { const p = check(); if (p) setError(p); else setStep("confirm"); }}>内容を確認する</button>
          </div>
          {vacancy.draft && <p className="jm-meta">登録しないで閉じた場合は「原稿未登録（下書き）」として残ります。</p>}
        </>
      ) : (
        <>
          <p className="jm-lead">次の内容で掲載回を登録します（未取得の項目は空欄のまま保存します）。管理番号は登録時に「{vacancy.code}-英字」で採番します。</p>
          {reviewCount > 0 && <p className="jm-alert">要確認の項目が{reviewCount}件あります。内容を確認してから登録してください（そのままでも登録できます）。</p>}
          <div className="jm-table-wrap">
            <table className="jm-table jv-confirm-table">
              <tbody>
                <tr><th scope="row">掲載媒体</th><td>{mediaKey(form.media)}</td></tr>
                <tr className={!form.url ? "jv-missing" : undefined}><th scope="row">求人URL</th><td className="jv-pre">{form.url || <span className="jv-miss-note">未入力</span>}</td></tr>
                <tr className={!form.media_job_id ? "jv-missing" : undefined}><th scope="row">求人ID（URL）</th><td>{form.media_job_id || <span className="jv-miss-note">未入力</span>}</td></tr>
                <tr><th scope="row">参照番号（CSV照合用）</th><td>{form.job_id || <span className="jv-muted">なし（後から求人詳細で1回だけ登録できます）</span>}</td></tr>
                <tr><th scope="row">求人タイトル</th><td>{form.title || <span className="jv-miss-note">{`未入力：「${vacancy.title}」で登録`}</span>}</td></tr>
                {rows.map(r => (
                  <tr key={r.key} className={r.status === "missing" ? "jv-missing" : r.status === "review" ? "jv-review" : undefined}>
                    <th scope="row">{r.label}</th>
                    <td className="jv-pre">{r.value || <span className="jv-miss-note">未取得</span>}
                      {r.status === "review" && r.review.map(m => <small key={m} className="jv-ms-msg is-review">要確認：{m}</small>)}</td>
                  </tr>
                ))}
                <tr><th scope="row">求人原稿（全文）</th><td>{form.body
                  ? <details className="jv-body-preview"><summary>{form.body.length.toLocaleString()}文字（貼り付けたまま保存）</summary><div className="jv-pre">{form.body}</div></details>
                  : <span className="jv-miss-note">未入力</span>}</td></tr>
                <tr><th scope="row">掲載開始日</th><td>{form.effective_date.replaceAll("-", "/")}</td></tr>
                {openPostings.length > 0 && <tr><th scope="row">旧掲載の扱い</th><td>{SUCCESSION_MODES[rel.mode]}{rel.mode === "replace" && `（終了する旧掲載：${openPostings.filter(p => rel.old.includes(p.id)).map(p => p.title).join("、")}）`}{rel.reason && `／理由：${rel.reason}`}</td></tr>}
              </tbody>
            </table>
          </div>
          {rel.mode === "replace" && <p className="jm-alert">選択した旧掲載は、NKS内部で「終了・アーカイブ」になります。Indeed・ハローワーク等の外部サイトの掲載は停止されません。</p>}
          {error && <p className="jm-error" role="alert">{error}</p>}
          <div className="jm-actions">
            <button type="button" className="jm-btn" disabled={busy} onClick={() => setStep("input")}>戻って修正</button>
            <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>{busy ? "登録中…" : "この内容で登録"}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

// 旧掲載の扱い（A：旧掲載を終了して新しく掲載／B：旧掲載を続けて同時に掲載）。どちらも関係・日付・理由を履歴に残す
export function RelationPicker({ openPostings, rel, setRel }) {
  return (
    <fieldset className="jv-relation">
      <legend>旧掲載の扱い</legend>
      {[["replace", "A：旧掲載を終了して新しく掲載"], ["parallel", "B：旧掲載を続けて同時に掲載"]].map(([k, l]) => (
        <label key={k} className="jm-check"><input type="radio" name="jv-rel" checked={rel.mode === k} onChange={() => setRel({ ...rel, mode: k, confirm: false })} />{l}</label>
      ))}
      {rel.mode === "replace" && (
        <div className="jv-rel-old">
          <span className="jm-field-label">終了する旧掲載</span>
          {openPostings.map(p => (
            <label key={p.id} className="jm-check"><input type="checkbox" checked={rel.old.includes(p.id)} onChange={e => setRel({ ...rel, confirm: false, old: e.target.checked ? [...rel.old, p.id] : rel.old.filter(x => x !== p.id) })} />
              {p.code && <span className="nks-code">{p.code}</span>}{mediaKey(p.media)}：{p.title}{p.job_id ? `（求人ID ${p.job_id}）` : ""}<span className={`jp-vis is-${p.visibility || "unset"}`}>{p.visibility ? VISIBILITY[p.visibility] : "要設定"}</span></label>
          ))}
          <label className="jm-check jv-confirm"><input type="checkbox" checked={rel.confirm} onChange={e => setRel({ ...rel, confirm: e.target.checked })} />選択した旧掲載をNKS内部で終了します（外部サイトの掲載は停止しません）</label>
        </div>
      )}
      {rel.mode && <label className="jv-rel-reason">理由（任意）<input className="jm-input" maxLength={500} value={rel.reason} onChange={e => setRel({ ...rel, reason: e.target.value })} /></label>}
    </fieldset>
  );
}

// ---------- 募集終了・再開 ----------
export function CloseVacancyDialog({ detail, onClose, onSaved }) {
  const today = todayTokyo();
  const v = detail.vacancy;
  const targets = detail.postings.filter(p => p.visibility !== "ended");
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    if (!isDate(date) || date > today) { setError("終了日は本日以前の西暦4桁の日付を入力してください"); return; }
    setBusy(true);
    const res = await vacanciesApi.close(v.id, { expected_version: v.version, confirm: true, effective_date: date, reason });
    setBusy(false);
    if (res.ok) onSaved(res.data); else setError(errorText(res, "終了できませんでした"));
  }
  return (
    <Modal title="募集を終了" onClose={onClose}>
      <p className="jm-lead jv-close-q">「{v.code} {v.title}」のすべての募集を終了しますか？個別の終了は各求人から行ってください。</p>
      {targets.length ? (
        <>
          <p className="jm-sub">次の掲載回をNKS内部で「終了・アーカイブ」にします（{targets.length}件）。外部サイトの掲載は停止しません。</p>
          <ul className="jv-list">{targets.map(p => <li key={p.id}>{p.code && <span className="nks-code">{p.code}</span>}{mediaKey(p.media)}：{p.title}{p.job_id ? `（求人ID ${p.job_id}）` : ""}</li>)}</ul>
        </>
      ) : <p className="jm-sub">終了する掲載回はありません（募集案件だけを募集終了にします）。</p>}
      <div className="jm-form-grid is-two">
        <label>終了日<input type="date" className="jm-input" min={MIN_DATE} max={today} value={date} onChange={e => { setDate(e.target.value); setError(""); }} /></label>
        <label>理由（任意）<input className="jm-input" maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-danger" disabled={busy} onClick={submit}>すべての募集を終了する</button>
      </div>
    </Modal>
  );
}

export function ReopenVacancyDialog({ detail, onClose, onSaved }) {
  const v = detail.vacancy;
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    const res = await vacanciesApi.reopen(v.id, { expected_version: v.version, reason });
    setBusy(false);
    if (res.ok) onSaved(); else setError(errorText(res, "再開できませんでした"));
  }
  return (
    <Modal title="募集案件を再開" onClose={onClose}>
      <p className="jm-lead">「{v.code} {v.title}」を募集中に戻します。</p>
      <p className="jm-alert">過去の掲載回は再公開されません。再公開する掲載回は、掲載回ごとに選んで再開してください（新しい求人IDで掲載する場合は、掲載回を追加してください）。</p>
      <label className="jm-block">理由（任意）<input className="jm-input" maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>再開する</button>
      </div>
    </Modal>
  );
}

// ---------- 既存の求人（掲載回）の所属（移行・訂正） ----------
export function AssignDialog({ initialTarget = "", posting, vacancies = [], categories = [], onClose, onSaved }) {
  const candidates = useMemo(() => vacancyCandidates(posting, vacancies), [posting, vacancies]);
  const [target, setTarget] = useState(posting.vacancy_id || initialTarget);
  const [reason, setReason] = useState("");
  const [mismatch, setMismatch] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const cat = id => categories.find(c => String(c.id) === String(id))?.name || "不明";
  const chosen = vacancies.find(v => v.id === target);
  async function submit() {
    if (!target && !posting.vacancy_id) { setError("所属させる募集案件を選択してください"); return; }
    if (posting.vacancy_id && !reason.trim()) { setError("所属を変更・解除する理由を入力してください（訂正の履歴に残ります）"); return; }
    setBusy(true);
    const res = await vacanciesApi.assign(posting.id, { vacancy_id: target || null, expected_seq: posting.vacancy_link_seq, reason, confirm_category: confirm });
    setBusy(false);
    if (res.ok) { onSaved(); return; }
    if (res.data?.code === "category_mismatch") { setMismatch(res.data.error); setConfirm(false); return; }
    setError(errorText(res, "保存できませんでした"));
  }
  return (
    <Modal title={posting.vacancy_id ? "所属の募集案件を変更" : "募集案件に所属させる"} onClose={onClose} wide>
      <p className="jm-lead">{posting.code && <span className="nks-code">{posting.code}</span>}<b>{posting.title}</b>（{mediaKey(posting.media)}{posting.job_id ? `・求人ID ${posting.job_id}` : ""}・旧職種 {cat(posting.category_id)}）</p>
      <p className="jm-sub">所属の履歴を追記します（求人原稿・実績・取込履歴は変更しません）。{posting.code ? `管理番号 ${posting.code} は変わりません。` : "管理番号は所属させる募集案件で採番します。"}</p>
      {candidates.length > 0 && (
        <div className="jv-cands"><span className="jm-field-label">候補（確定はしません）</span>
          {candidates.map(c => { const v = vacancies.find(x => x.id === c.vacancy_id); return v ? (
            <button key={c.vacancy_id} type="button" className={`jv-cand${target === c.vacancy_id ? " is-on" : ""}`} onClick={() => { setTarget(c.vacancy_id); setMismatch(""); setConfirm(false); }}>
              <b>{v.code} {v.title}</b><small>{c.reasons.join("・")}</small></button>) : null; })}
        </div>
      )}
      {posting.csv_location == null && <p className="jm-meta">この求人の実績（CSV）には勤務地が記録されていません。原本のCSV・求人ページで勤務地を確認してから選んでください。</p>}
      <label className="jm-block">所属させる募集案件
        <select className="jm-input" value={target} onChange={e => { setTarget(e.target.value); setMismatch(""); setConfirm(false); setError(""); }}>
          <option value="">{posting.vacancy_id ? "（所属を解除する）" : "選択してください"}</option>
          {vacancies.map(v => <option key={v.id} value={v.id}>{v.code} {v.title}{v.location ? `（${v.location}）` : ""}{v.status === "closed" ? "［募集終了］" : ""}</option>)}
        </select>
      </label>
      {chosen && String(chosen.category_id) !== String(posting.category_id) && !mismatch && <p className="jm-notice">この募集案件の職種（{cat(chosen.category_id)}）は、求人の旧職種（{cat(posting.category_id)}）と違います。</p>}
      <label className="jm-block">{posting.vacancy_id ? "理由" : "理由（任意）"}<input className="jm-input" maxLength={500} value={reason} onChange={e => { setReason(e.target.value); setError(""); }} /></label>
      {mismatch && (
        <div className="jm-alert" role="alert"><p>{mismatch}</p>
          <label className="jm-check jv-confirm"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />確認しました（旧・職種別分析は従来の職種のまま集計し、実績は変更しません）</label>
        </div>
      )}
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" disabled={busy || (!target && !posting.vacancy_id) || (mismatch && !confirm)} onClick={submit}>{target || !posting.vacancy_id ? "所属させる" : "所属を解除する"}</button>
      </div>
    </Modal>
  );
}

// ---------- 旧掲載と新しい掲載の関係の記録（既存データの移行用。根拠が確認できた場合だけ） ----------
export function SuccessionDialog({ detail, onClose, onSaved }) {
  const today = todayTokyo();
  const list = detail.postings;
  const [form, setForm] = useState({ old_posting_id: "", new_posting_id: "", mode: "", decided_on: today, reason: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setError(""); };
  async function submit() {
    if (!form.old_posting_id || !form.new_posting_id || form.old_posting_id === form.new_posting_id) { setError("旧掲載と新しい掲載を選択してください"); return; }
    if (!form.mode) { setError("旧掲載の扱いを選択してください"); return; }
    if (!form.reason.trim()) { setError("関係を記録する根拠を入力してください"); return; }
    setBusy(true);
    const res = await vacanciesApi.addSuccession(detail.vacancy.id, form);
    setBusy(false);
    if (res.ok) onSaved(); else setError(errorText(res, "記録できませんでした"));
  }
  const opt = p => <option key={p.id} value={p.id}>{p.code ? `${p.code} ` : ""}{mediaKey(p.media)}：{p.title}{p.job_id ? `（${p.job_id}）` : ""}</option>;
  return (
    <Modal title="旧掲載と新しい掲載の関係を記録" onClose={onClose} wide>
      <p className="jm-sub">既存の掲載回どうしの関係を、根拠が確認できた場合だけ記録します。旧掲載の状態（公開・終了）は変更しません。</p>
      <div className="jm-form-grid is-two">
        <label>旧掲載<select className="jm-input" value={form.old_posting_id} onChange={e => set("old_posting_id", e.target.value)}><option value="">選択してください</option>{list.map(opt)}</select></label>
        <label>新しい掲載<select className="jm-input" value={form.new_posting_id} onChange={e => set("new_posting_id", e.target.value)}><option value="">選択してください</option>{list.map(opt)}</select></label>
        <div className="is-span"><span className="jm-field-label">旧掲載の扱い</span>
          {Object.entries(SUCCESSION_MODES).map(([k, l]) => <label key={k} className="jm-check"><input type="radio" name="jv-succ" checked={form.mode === k} onChange={() => set("mode", k)} />{l}</label>)}
        </div>
        <label>切替日・追加日<input type="date" className="jm-input" min={MIN_DATE} max={today} value={form.decided_on} onChange={e => set("decided_on", e.target.value)} /></label>
        <label>根拠<input className="jm-input" maxLength={500} value={form.reason} onChange={e => set("reason", e.target.value)} /></label>
      </div>
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>記録する</button>
      </div>
    </Modal>
  );
}

// ---------- 応募者・採用の対象者（配下の掲載回の応募者＋募集案件だけにひも付いた応募者） ----------
export function VacancyPeopleModal({ vacancy, kind, onClose }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [state, setState] = useState({ loading: true, list: [], error: "" });
  useEffect(() => {
    let alive = true;
    vacanciesApi.candidates(vacancy.id, kind).then(res => {
      if (!alive) return;
      setState(res.ok ? { loading: false, list: res.data.candidates, error: "" } : { loading: false, list: [], error: errorText(res, "読み込めませんでした") });
    }).catch(() => alive && setState({ loading: false, list: [], error: "読み込めませんでした" }));
    return () => { alive = false; };
  }, [vacancy.id, kind]);
  const open = id => navigate(`/candidates/${id}?view=detail`, { state: { from: location.pathname + location.search, fromLabel: "募集案件へ戻る" } });
  return (
    <Modal title={`${kind === "hired" ? "採用" : "応募者"}：${vacancy.title}`} onClose={onClose} wide>
      <p className="jm-meta">{kind === "hired" ? "現在の選考状態が内定・入社予定・入社の応募者です（内定通知を採用決定として数えます）。" : "配下の掲載回の応募者と、掲載回が分からず募集案件だけにひも付いた応募者です（1人は1回だけ数えます）。"}</p>
      {state.loading ? <p>読込中…</p> : state.error ? <p className="jm-error">{state.error}</p> : state.list.length === 0 ? <p className="jm-sub">該当する応募者はいません。</p> : (
        <div className="jm-table-wrap">
          <table className="jm-table jp-people">
            <thead><tr><th>氏名</th><th>応募日</th><th>応募先</th><th>現在の選考状態</th></tr></thead>
            <tbody>
              {state.list.map(c => (
                <tr key={c.id}>
                  <td><button type="button" className="jm-link jp-name" onClick={() => open(c.id)}>{c.name}</button>{c.archived && <span className="jm-chip is-muted jp-mini">アーカイブ</span>}</td>
                  <td>{c.applied_date ? c.applied_date.replaceAll("-", "/") : "—"}</td>
                  <td>{c.target ? c.target.title : <span className="jm-chip is-muted">募集案件のみ（掲載回不明）</span>}</td>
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

export const labelOf = key => LABEL[key] || key;

// ---------- 実績の割当の訂正（誤った掲載回に登録した実績を、別の掲載回へ移す） ----------
// 元の実績は「置き換え済み」として履歴に残り、同じ数値・期間・取込元の新しい実績を移動先で追記する。同じ媒体の掲載回にだけ移せる
// 求人ID・参照番号の後からの登録（求人IDなしで登録した掲載回だけ。1回だけで、登録後は変更できない）。CSV取込の照合に使う
export function JobIdDialog({ posting, onClose, onSaved }) {
  const [jobId, setJobId] = useState("");
  const [reason, setReason] = useState("");
  const [step, setStep] = useState("input");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  async function submit() {
    if (sending.current) return;
    sending.current = true; setBusy(true);
    const res = await vacanciesApi.addJobId(posting.id, { job_id: jobId, reason, confirm: true });
    setBusy(false);
    if (res.ok) { onSaved(res.data); return; }
    sending.current = false;
    setError(errorText(res, "登録できませんでした")); setStep("input");
  }
  return (
    <Modal title="求人ID・参照番号を登録" onClose={onClose}>
      {step === "input" ? (
        <>
          <p className="jm-sub">CSV取込で実績を照合する番号です（Indeed はCSVの「参照番号」。URLの求人IDや管理番号とは別）。</p>
          <div className="jm-form-grid is-two">
            <label>求人ID・参照番号<input className="jm-input" maxLength={200} value={jobId} onChange={e => { setJobId(e.target.value); setError(""); }} /></label>
            <label>理由（任意）<input className="jm-input" maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
          </div>
          {error && <p className="jm-error" role="alert">{error}</p>}
          <div className="jm-actions">
            <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
            <button type="button" className="jm-btn is-primary" onClick={() => { if (!jobId.trim()) setError("求人ID・参照番号を入力してください"); else setStep("confirm"); }}>内容を確認する</button>
          </div>
        </>
      ) : (
        <>
          <p className="jm-lead">「{posting.code ? posting.code + " " : ""}{posting.title}」に、求人ID・参照番号「{jobId.trim()}」を登録します。</p>
          <p className="jm-alert">登録した番号は変更・削除できません。番号が正しいか、CSVの参照番号と見比べてから登録してください。</p>
          {error && <p className="jm-error" role="alert">{error}</p>}
          <div className="jm-actions">
            <button type="button" className="jm-btn" disabled={busy} onClick={() => setStep("input")}>戻って修正</button>
            <button type="button" className="jm-btn is-primary" disabled={busy} onClick={submit}>{busy ? "登録中…" : "この番号で登録"}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

export function MoveRecordDialog({ record, posting, onClose, onSaved }) {
  const [list, setList] = useState(null);
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [needConfirm, setNeedConfirm] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    vacanciesApi.list().then(res => { if (alive) setList(res.ok && res.data?.ready ? res.data.postings : []); }).catch(() => alive && setList([]));
    return () => { alive = false; };
  }, []);
  const options = (list || []).filter(p => p.id !== posting.id && p.media === posting.media);
  async function submit() {
    if (!target) { setError("移動先の掲載回を選択してください"); return; }
    if (!reason.trim()) { setError("割当を訂正する理由を入力してください"); return; }
    setBusy(true);
    const res = await vacanciesApi.moveRecord(record.id, { posting_id: target, reason, confirm_reference: confirm });
    setBusy(false);
    if (res.ok) { onSaved(); return; }
    if (res.data?.code === "posting_mismatch") { setNeedConfirm(res.data.error); setConfirm(false); return; }
    const p = res.data?.problems?.[0];
    setError(`${res.data?.csv_code || p?.csv_code ? (res.data?.csv_code || p.csv_code) + "：" : ""}${errorText(res, "訂正できませんでした")}`);
  }
  return (
    <Modal title="実績の割当を訂正" onClose={onClose} wide>
      <p className="jm-lead">{record.period_start.replaceAll("-", "/")}〜{record.period_end.replaceAll("-", "/")}の実績（表示 {record.impressions ?? "—"}・クリック {record.clicks ?? "—"}）を、別の掲載回へ移します。</p>
      <p className="jm-sub">元の実績は「置き換え済み」として履歴に残り、同じ数値・期間・取込元の実績を移動先に登録します。同じ媒体（{mediaKey(posting.media)}）の掲載回にだけ移せます。</p>
      {list == null ? <p>読込中…</p> : options.length === 0 ? <p className="jm-notice">移動できる掲載回がありません（同じ媒体の掲載回が必要です）。</p> : (
        <label className="jm-block">移動先の掲載回
          <select className="jm-input" value={target} onChange={e => { setTarget(e.target.value); setNeedConfirm(""); setConfirm(false); setError(""); }}>
            <option value="">選択してください</option>
            {options.map(p => <option key={p.id} value={p.id}>{p.code ? `${p.code} ` : ""}{p.title}{p.job_id ? `（求人ID ${p.job_id}）` : "（求人IDなし）"}{p.vacancy ? `・${p.vacancy.title}` : ""}</option>)}
          </select>
        </label>
      )}
      <label className="jm-block">理由<input className="jm-input" maxLength={500} value={reason} onChange={e => { setReason(e.target.value); setError(""); }} /></label>
      {needConfirm && (
        <div className="jm-alert" role="alert"><p>{needConfirm}</p>
          <label className="jm-check jv-confirm"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />同じ掲載であることを確認しました</label>
        </div>
      )}
      {error && <p className="jm-error" role="alert">{error}</p>}
      <div className="jm-actions">
        <button type="button" className="jm-btn" onClick={onClose}>キャンセル</button>
        <button type="button" className="jm-btn is-primary" disabled={busy || !options.length || (needConfirm && !confirm)} onClick={submit}>訂正する</button>
      </div>
    </Modal>
  );
}
