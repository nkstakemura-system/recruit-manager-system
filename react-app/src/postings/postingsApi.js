import { apiFetch } from "../api";

// 求人一覧API（第5弾）。失敗時も例外にせず { ok, status, data } を返す（409・503 を画面側で扱うため）。
const NETWORK_MESSAGE = "通信できませんでした。保存されたかどうかを確認できていません。画面を読み込み直して、登録済みかどうかを確認してから操作してください";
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

const base = "/api/job-postings";
const id = value => encodeURIComponent(value);

export const postingsApi = {
  list: () => request(base),
  create: body => request(base, "POST", body),
  detail: postingId => request(`${base}/${id(postingId)}`),
  candidates: (postingId, kind) => request(`${base}/${id(postingId)}/candidates?kind=${id(kind)}`),
  addRevision: (postingId, body) => request(`${base}/${id(postingId)}/revisions`, "POST", body),
  setVisibility: (postingId, body) => request(`${base}/${id(postingId)}/visibility`, "POST", body),
  candidateLink: candidateId => request(`/api/candidates/${id(candidateId)}/job-posting`),
};

export const errorText = (res, fallback) => res?.data?.error || fallback;
