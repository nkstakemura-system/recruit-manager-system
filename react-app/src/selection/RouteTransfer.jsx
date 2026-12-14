import { useEffect, useRef, useState } from "react";
import { selectionApi, formatDate, isFourDigitDate, todayTokyo } from "./selectionApi";

export function RouteBadge({ candidate }) {
  if (!candidate.route_count) return null;
  return <span className="nks-route-badge">{candidate.is_coop ? "個人応募から移行" : "協力業者から移行"}</span>;
}

export function RouteHistory({ candidate: c }) {
  if (!c.route_moves?.length) return null;
  const p = c.paused;
  return <details className="nks-route-history">
    <summary>移行履歴（{c.route_count}件）</summary>
    {c.route_moves.map((move, index) => <div key={index}>
      <strong>{formatDate(move.date)} {move.from_coop ? "協力業者 → 社員選考" : "社員選考 → 協力業者"}</strong>
      <div>移行前 {move.stage}</div>
      {move.note && <div>{move.note}</div>}
    </div>)}
    {c.is_coop ? p?.interviews?.map((e, i) =>
      <div key={i}>{e.label} {e.date && formatDate(e.date)}</div>) :
      <div>
        {p?.name_kana && <div>{p.name_kana}</div>}
        {p?.internal_contact && <div>社内担当 {p.internal_contact}</div>}
        {p?.interview_1_date && <div>商談 {formatDate(p.interview_1_date)}</div>}
        {p?.expected_join_date && <div>稼働予定 {formatDate(p.expected_join_date)}</div>}
      </div>}
  </details>;
}

export default function RouteTransfer({ candidate, dirty, onDone }) {
  const dialog = useRef(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState("");
  const [date, setDate] = useState("");
  const [note, setNote] = useState("");
  const [kana, setKana] = useState("");
  const toCoop = !candidate.is_coop;
  const title = toCoop ? "協力業者へ移行" : "社員選考へ移行";
  useEffect(() => {
    if (current && !dialog.current.open) dialog.current.showModal();
  }, [current]);

  const open = async () => {
    if (pending.current) return;
    if (dirty.current) {
      setError("入力中の内容を保存してから移行してください。");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { ok, data } = await selectionApi.routeInfo(candidate.id);
      if (!ok || !data?.can_transfer || Boolean(data.is_coop) !== Boolean(candidate.is_coop) ||
          data.route_count !== candidate.route_count || String(data.status) !== String(candidate.status)) {
        setError("現在の進捗では移行できません。画面を読み込み直してください。");
        return;
      }
      setDate(todayTokyo());
      setNote("");
      setKana("");
      setCurrent(data);
    } catch {
      setError("最新の進捗を取得できませんでした。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (pending.current) return;
    dialog.current.close();
    setCurrent(null);
    setError("");
  };
  const submit = async event => {
    event.preventDefault();
    if (pending.current) return;
    if (!isFourDigitDate(date)) return setError("移行日を西暦4桁で入力してください。");
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { ok, data } = await selectionApi.transfer(current.id, {
        to_coop: toCoop, expected_count: current.route_count ?? 0, expected_version: current.route_version,
        date, note, kana,
      });
      if (!ok) return setError(data?.error || "移行できませんでした。");
      onDone();
    } catch {
      setError("移行結果を確認できません。画面を読み込み直してください。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <>
    <div className="nks-route-tools">
      <RouteBadge candidate={candidate} />
      <RouteHistory candidate={candidate} />
      {candidate.can_transfer && (candidate.is_coop || ["1","2","3","4"].includes(String(candidate.status))) &&
        <button type="button" className="nks-sel-btn" onClick={open} disabled={busy}>{title}</button>}
      {!current && error && <div role="alert">{error}</div>}
    </div>
    {current && <dialog className="nks-route-dialog" ref={dialog} aria-label={title}
      onCancel={e => { e.preventDefault(); close(); }}>
      <form onSubmit={submit}>
        <h3>{title}</h3>
        <strong>{current.name_kanji} 様</strong>
        <p>{current.route_count ? "前回の進捗から再開します。" :
          toCoop ? "個人事業主として協力業者一覧に移します。" : "社員選考を受付から開始します。"}
          元の求人と履歴は残り、応募件数は増えません。</p>
        <label className="nks-sel-label">移行日
          <input required className="nks-sel-input nks-sel-date" type="date" value={date}
            min={current.route_moves?.at(-1)?.date || current.applied_at?.slice(0,10) || "1000-01-01"}
            max={todayTokyo()} onChange={e => setDate(e.target.value)} />
        </label>
        {!toCoop && !current.route_count &&
          <label className="nks-sel-label">フリガナ（任意）
            <input className="nks-sel-input" value={kana} onChange={e => setKana(e.target.value)} maxLength={100} />
          </label>}
        <label className="nks-sel-label">移行メモ（任意）
          <textarea className="nks-sel-input nks-sel-textarea" maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
        </label>
        {error && <div role="alert">{error}</div>}
        <div className="nks-sel-actions">
          <button className="nks-sel-btn nks-sel-btn-primary" type="submit" disabled={busy}>{busy ? "移行中…" : "移行を確定"}</button>
          <button className="nks-sel-btn" type="button" disabled={busy} onClick={close}>キャンセル</button>
        </div>
      </form>
    </dialog>}
  </>;
}
