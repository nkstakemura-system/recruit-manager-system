import { apiFetch } from "../api";

// 募集案件API（第6弾）。失敗時も例外にせず { ok, status, data } を返す（409・503 を画面側で扱うため）。
const NETWORK_MESSAGE = "通信できませんでした。保存されたかどうかを確認できていません。画面を閉じずに、もう一度操作してください（同じ画面からの再送は、登録済みかどうかを確認します）";
async function request(url, method = "GET", body) {
  const options = { method };
  if (body !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  // 通信の失敗（応答なし）も例外にしない：送信中のまま操作できなくなるのを防ぐ。登録は送信キーで二重登録を防ぐため、同じ画面のまま再送できる
  let response;
  try { response = await apiFetch(url, options); } catch {
    return { ok: false, status: 0, data: { error: NETWORK_MESSAGE, code: "network" } };
  }
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  // 成功の応答でも本文を受け取れなかった場合は、結果を確認できない（成功として扱わない）
  if (response.ok && data == null) return { ok: false, status: response.status, data: { error: NETWORK_MESSAGE, code: "network" } };
  return { ok: response.ok, status: response.status, data };
}

const base = "/api/job-vacancies";
const id = value => encodeURIComponent(value);

export const vacanciesApi = {
  list: () => request(base),
  create: body => request(base, "POST", body),
  detail: vacancyId => request(`${base}/${id(vacancyId)}`),
  update: (vacancyId, body) => request(`${base}/${id(vacancyId)}`, "PUT", body),
  close: (vacancyId, body) => request(`${base}/${id(vacancyId)}/close`, "POST", body),
  reopen: (vacancyId, body) => request(`${base}/${id(vacancyId)}/reopen`, "POST", body),
  addPosting: (vacancyId, body) => request(`${base}/${id(vacancyId)}/postings`, "POST", body),
  addSuccession: (vacancyId, body) => request(`${base}/${id(vacancyId)}/successions`, "POST", body),
  candidates: (vacancyId, kind) => request(`${base}/${id(vacancyId)}/candidates?kind=${id(kind)}`),
  assign: (postingId, body) => request(`/api/job-postings/${id(postingId)}/vacancy`, "POST", body),
  fetchContent: url => request(`${base}/fetch-content`, "POST", { url }),
  moveRecord: (recordId, body) => request(`/api/job-marketing/records/${id(recordId)}/move`, "POST", body),
  addJobId: (postingId, body) => request(`/api/job-postings/${id(postingId)}/job-id`, "POST", body),
};

export const errorText = (res, fallback) => res?.data?.error || fallback;
