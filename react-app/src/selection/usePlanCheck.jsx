import { useEffect, useRef, useState } from "react";
import { pastPlans } from "../../../shared/plannedDates.mjs";
import { formatDate, isFourDigitDate, todayTokyo } from "./selectionApi";

// ネイティブのモーダルで背面のフォームを保持し、確認中は他の操作を止める。
export function usePlanCheck() {
  const [warning, setWarning] = useState(null);
  const dialog = useRef(null);
  const pending = useRef(null);

  useEffect(() => {
    if (warning) dialog.current.showModal();
  }, [warning]);

  const checkPlans = (plans, { beforeApplied = false } = {}) => {
    if (pending.current) return false;
    if (plans.some(({ date, previous }) => date && date !== previous?.slice(0, 10) && !isFourDigitDate(date))) {
      window.alert("予定日は西暦4桁の正しい日付で入力してください");
      return false;
    }
    const dates = pastPlans(plans, todayTokyo());
    if (!dates.length) return !beforeApplied || window.confirm("受付日より前の日付です。このまま登録しますか？");
    return new Promise(resolve => {
      pending.current = resolve;
      setWarning({ dates, beforeApplied });
    });
  };

  const finish = accepted => {
    const resolve = pending.current;
    pending.current = null;
    dialog.current.close();
    setWarning(null);
    resolve?.(accepted);
  };

  const confirmation = warning && (
    <dialog ref={dialog} className="nks-plan-check" aria-label="過去の予定日の確認"
      onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}
      onCancel={e => { e.preventDefault(); finish(false); }}>
      <strong>過去の日付が指定されています。</strong>
      {warning.dates.map(({ label, date }) => (
        <div className="nks-plan-date" key={label}>{label} <time dateTime={date}>{formatDate(date)}</time></div>
      ))}
      {warning.beforeApplied && <div>受付日より前の日付です。</div>}
      <p>年や日付に間違いはありませんか？</p>
      <div className="nks-sel-buttons">
        <button type="button" className="nks-sel-btn" onClick={() => finish(false)}>修正する</button>
        <button type="button" className="nks-sel-btn nks-sel-btn-primary" onClick={() => finish(true)}>この日付で登録</button>
      </div>
    </dialog>
  );
  return [checkPlans, confirmation];
}
