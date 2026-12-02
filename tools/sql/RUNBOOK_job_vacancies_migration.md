# 募集案件 migration（006）本番反映手順書

対象：`api-server/migrations/006_job_vacancies.sql`

- 新規テーブル7件：募集案件（親）・募集案件の変更履歴・掲載回の所属の履歴・旧掲載と新しい掲載の関係・勤務地の候補・後から登録した求人ID・参照番号（`job_posting_job_ids`。求人IDなしで登録した掲載回にCSV照合用の番号を1回だけ対応付ける。求人原稿の行は変更しない）・掲載回の社内管理番号（`job_posting_codes`）
- 社内管理番号（表示・検索用の固定の識別子。DB内部の id・Indeed の jk・CSVの参照番号とは別）
  - 募集案件：`job_vacancies` の列 `code_prefix`（部署名の先頭の1文字）・`code_year`（登録日の西暦年の下2桁）・`code_seq`（接頭文字＋年ごとの連番。001から）・`code`（例：省26001。連番は最低3桁、999件を超えたら4桁以上）。一意制約・形式の制約あり。作成時は年が登録日の年と一致することをトリガーで確認し、作成後の変更はトリガーで禁止（部署名・登録日を変更しても番号は変わらない）。同じ接頭文字の部署は同じ年の連番を共有する。年は会計年度ではなく西暦年
  - 掲載回：`job_posting_codes`（例：省26001-B。A〜Z の次は AA）。最初に募集案件に所属したときに採番し、所属の訂正・解除でも変えない（追記専用）。親の番号との一致をトリガーで確認
  - 採番はAPIサーバーが書き込みの直列化ロック内で行う（同じ接頭文字・同じ募集案件の最大＋1。欠番は埋めない＝再利用しない）。既存の求人は移行画面で所属させたときに番号を追記する（求人原稿・実績の行は変更しない）
  - 新しい関数3つ：`job_posting_code_letters(integer)`・`job_vacancy_code_immutable()`・`job_posting_code_check()`
  - 求人分析の職種（旧・職種別分析の集計先 `job_vacancies.category_id`）は利用者に選ばせない。作成時にAPIが入力した職種から決める：職種名が旧職種マスタの職種名と同じ（前後の空白・全角半角の違いだけ）ならその職種（募集停止中でも再開せずに使う）、無ければ職種名のまま旧職種マスタに追加する。勤務地・似た名前では紐づけない（拠点付きの「CADオペ（ときがわ）」は、その名前で入力した場合だけ）。同じ名前とみなす職種が複数ある場合は保存せず、職種の管理で整理するよう案内する（職種の管理と同じく `job_marketing_category_events` に「作成」を記録）。似た名前・別の職種には推測で紐づけない。作成後は職種名を編集しても集計先は変えない。職種は50文字以内（旧職種マスタの上限）
  - 新しい募集案件は部署の入力が必須（番号の接頭文字に使う）。登録画面ごとの送信キー（`client_key`）で二重登録を防ぐ（募集案件は `job_vacancies.client_key`、掲載回は `job_posting_codes.client_key`。どちらも一意。媒体・参照番号を変えた再送でも二重に作らない）
- 既存テーブルの変更は3点（既存の行の値は変更しない）
  - 掲載回のNKS内部の状態（`job_marketing_posting_visibility`）に「終了・アーカイブ」（`ended`）を追加（値の種類の制約の差し替え）
  - 応募者と求人のひも付け（`candidate_job_posting_links`）に、募集案件だけのひも付けの列 `vacancy_id` を追加
  - 原稿の版（`job_marketing_posting_revisions`）に詳細項目の列6つを追加：`media_job_id`（URLの求人ID。Indeed の jk など。CSV照合用の求人ID・参照番号とは別）・`job_description`（仕事内容）・`fixed_overtime`（固定残業代）・`break_time`（休憩時間）・`requirements`（応募条件・必要資格）・`benefits`（待遇・福利厚生）。既存の版は NULL のまま。原稿全文は従来どおり `body` に保存する
- 既存の求人原稿・原稿版・公開状態・掲載状態・実績・取込履歴・応募者・選考は、変更・補正・削除しない。既存の求人原稿は自動で募集案件に所属させない（移行画面で利用者が1件ずつ確定する）。既存の応募者も自動でひも付けない。

確認SQL（どちらも読み取りのみ）

- 適用前：`tools/sql/job_vacancies_precheck_readonly.sql`
- 適用後：`tools/sql/job_vacancies_postcheck_readonly.sql`

## 0. 全体の順序

1. 本番DBで適用前の確認SQLを実行（読み取りのみ）
2. migration 006 を適用（1回だけ。失敗時は全体が取り消される）
3. 適用後の確認SQLを実行（読み取りのみ）
4. commit・push
5. Render の反映を確認
6. 画面で確認（募集案件の一覧が「未作成」でないこと、既存の求人一覧・求人分析・応募者が従来どおり表示されること）

新しいAPIは、テーブルが無い間も既存機能（応募者・選考・求人一覧・求人詳細・求人分析・CSV取込）が従来どおり動き、募集案件の画面だけ「未作成」と表示する。
そのため 2 と 4〜5 の順序が前後しても既存業務は止まらない（推奨は上記の順）。

## 1. 事前確認（読み取りのみ）

```
psql -X -v ON_ERROR_STOP=1 "<接続先>" -c "BEGIN TRANSACTION READ ONLY" -c "SHOW transaction_read_only" -f tools/sql/job_vacancies_precheck_readonly.sql -c "ROLLBACK"
```

| 項目 | 期待値 |
|---|---|
| 0. `read_only` | `on` |
| 1. 新しいテーブル・列 | すべて NULL・`false`（`revision_detail_columns_exist` も `false`） |
| 2. 前提 | すべて `true` |
| 3. 差し替える制約 | `CHECK ((visibility = ANY (ARRAY['public'::text, 'private'::text])))` と `CHECK (((previous_visibility IS NULL) OR (previous_visibility = ANY (ARRAY['public'::text, 'private'::text]))))` |
| 4. 件数 | 記録しておく（適用後の 5. と比べる） |
| 5. 公開状態の値 | `public`・`private` のみ |
| 6. ロック | 0行（適用の直前にもう一度実行する） |

2026-12-01 の READ ONLY 確認では、本番の値は上の期待値と一致（ただし `revision_detail_columns_exist` の列と、社内管理番号のテーブル・関数（`job_posting_codes`・`fn_code_*`）は、その確認の後に追加した。適用の前に必ずもう一度実行する。`fn_code_*` もすべて NULL であること）（件数：職種5・求人原稿8・版6・公開状態5・掲載状態1・取込20・実績29・ひも付け0・応募者132）。

## 2. 適用

```
psql -X -v ON_ERROR_STOP=1 "<接続先>" -f api-server/migrations/006_job_vacancies.sql
```

- 前提が想定と違う・既に適用済みの場合は、何も作成・変更せずエラーで停止する（`RAISE EXCEPTION`）。
- ロック待ちは3秒で打ち切る（`lock_timeout`）。打ち切られた場合は全体が取り消されるので、1. の 6. を確認してから再実行する。

## 3. 事後確認（読み取りのみ）

```
psql -X -v ON_ERROR_STOP=1 "<接続先>" -c "BEGIN TRANSACTION READ ONLY" -c "SHOW transaction_read_only" -f tools/sql/job_vacancies_postcheck_readonly.sql -c "ROLLBACK"
```

| 項目 | 期待値 |
|---|---|
| 1. 新しいテーブル・列 | すべて NOT NULL・`true`（`revision_detail_columns_exist`・`vacancy_code_columns_exist`・`code_functions_exist` も `true`） |
| 2. 新しいテーブルの件数 | すべて 0（`posting_codes`・`revisions_with_detail` も 0） |
| 3. 制約 | 公開状態に `ended` を含む・`candidate_job_posting_links_target_check` がある・社内管理番号の制約6件（`job_vacancies_code_*` 3件・`job_posting_codes_*` 3件） |
| 4. トリガー | 16件 |
| 4-2. 番号の年の保護 | 登録日 2000〜2099年・`code_year` 0〜99 の制約、`job_vacancies_code_fixed` が `BEFORE INSERT OR UPDATE`・有効（`O`）、`has_year_check` が `true`（年の比較・例外・変更禁止の式が関数にある）、`function_def` が migration 006 の定義と同じ |
| 5. 既存の件数 | 1. の 4. と同じ |
| 6. 公開ロール | RLS 有効・`anon`／`authenticated` に SELECT 権限なし |

## 4. 切り戻し

- 新しいAPIの稼働中は DROP しない（テーブル有りの判定を保持しているため）。旧コードへ戻した後に限り行う。
- 新しいテーブルが空で、`ended` の行と `vacancy_id` の値と、版の詳細項目の値（`revisions_with_detail` が 0）が無い場合だけ、次を1トランザクションで実行して元に戻せる：
  - `DROP TABLE job_posting_codes, job_posting_job_ids, job_posting_successions, job_vacancy_posting_links, job_vacancy_events, job_locations` → `ALTER TABLE candidate_job_posting_links DROP CONSTRAINT candidate_job_posting_links_target_check, DROP COLUMN vacancy_id` → `DROP TABLE job_vacancies` → `ALTER TABLE job_marketing_posting_revisions DROP COLUMN media_job_id, DROP COLUMN job_description, DROP COLUMN fixed_overtime, DROP COLUMN break_time, DROP COLUMN requirements, DROP COLUMN benefits` → 公開状態の2つの制約を 1. の 3. の定義に戻す → `DROP FUNCTION job_posting_code_check(), job_vacancy_code_immutable(), job_posting_code_letters(integer)`。
- 既に募集案件・終了・募集案件だけのひも付けが登録されている場合は、記録を失うため元に戻さない。
- 募集案件の登録で旧職種マスタ（`job_marketing_categories`）に追加された職種は、切り戻しても残す（既存の表の通常の行で、旧コードの求人分析・職種の管理でもそのまま使える。削除はトリガーで禁止）。
- 2026-12-02 に検証用DB（migration 005 まで適用）で、006 の適用 → 上の切り戻し → 適用前の確認を実行し、適用前と同じ結果（新しいテーブル・列・関数なし、制約は元の定義）になることを確認した。
- **運用上の制限**：データ登録後にアプリだけを旧コード（80e78ac）へ戻すと、次の整合性の確認が働かなくなる。
  - 募集終了の募集案件に属する掲載回の再公開の禁止、終了・アーカイブした掲載回の再開時の確認と理由
  - 募集案件だけのひも付けがある応募者の、応募経路の種別の変更時の確認（旧コードは掲載回のひも付けしか確認しない）
  - 旧コードの画面では「終了・アーカイブ」の掲載回は「要設定」と表示され、公開状態を誤って設定できてしまう
  - 旧コードは版の詳細項目（求人ID（URL）・仕事内容・固定残業代・休憩時間・応募条件・待遇）を表示しない。旧コードで原稿を編集して新しい版を保存すると、新しい版では詳細項目が空になる（過去の版の値は残る）
  そのため、データ登録後の不具合は原則として**旧コードへ戻さず修正版で対応**する。やむを得ず戻す場合は、戻している間、募集案件・掲載回の状態の変更と応募経路の種別の変更を行わないよう利用者に周知する。

## 5. 2026-12-01 登録分の取消（別作業。migration とは独立）

1. 事前確認（読み取りのみ）：`tools/sql/void_20261201_preview_readonly.sql`。期待値は11件（#17、#18、#21〜#29）、表示 15,177・クリック 730・応募開始 10・応募完了 8・費用 270,000円、11月以前に登録された有効な実績 7件。違えば実行しない。
2. 取消：本番の画面または API（`POST /api/job-marketing/records/:id/void`、理由は全件同じ「2026-12-01取込分の取消（利用者の承認による）」）で1件ずつ。途中で失敗したら停止し、1. を再実行して残りを確認する（取消済みの記録は 409 で止まる）。
3. 事後確認（読み取りのみ）：`tools/sql/void_20261201_postcheck_readonly.sql`。取消の行11件・12/1 登録の有効な実績0件・11月以前の有効な実績7件・求人原稿等の件数が不変。
4. 取消後に同じCSVを新しい掲載回の構造で取り込み直す場合は、取込画面で「取消済みの再登録」（CSV-E007）の確認が表示される。
