# MCP サーバー

`POST /api/mcp` はステートレスな Streamable HTTP MCP エンドポイントです。

## 提供ツール

アクセストークンのスコープで利用できるツールが決まります。`mcp:read` だけのトークンには読み取り専用のツールのみを公開し、データを変更するツールは `mcp:write` もある場合だけ公開します。スコープにないツールは一覧から隠し、呼び出しを拒否します。

- **材料 (`ingredients`)**: `list_ingredients`, `get_ingredient`, `create_ingredient`, `update_ingredient`, `delete_ingredient`
- **Inventia 連携**: `search_inventia_items`, `link_inventia_item`, `get_ingredient_stock`, `consume_recipe_stock`
- **レシピ (`recipes`)**: `list_recipes`, `get_recipe`, `create_recipe`, `update_recipe`, `delete_recipe`, `calculate_purchase_list`
- **定番食品 (`foods`)**: `list_foods`, `get_food`, `create_food`, `update_food`, `delete_food`
- **画像 (`images`)**: `upload_image`, `create_image_upload`, `set_recipe_images`
- **食事記録 (`meals`)**: `list_meals`, `get_meal`, `record_meal`, `update_meal`, `delete_meal`（食事の記録は Cho に保存し、Inventia の在庫は変更しません）

## 認証

`POST /api/mcp` は共有の OAuth 2.1 認可サーバー `https://mcp-auth.nikomaru.dev` が発行したアクセストークンだけを受け付けます。トークンは Service Binding `AUTH_SERVER` の `validateToken` で検証します。

- 保護リソースのメタデータ（RFC 9728）は `/.well-known/oauth-protected-resource/api/mcp` で公開します。OAuth に対応した MCP クライアントは、エンドポイントの URL だけで認可を開始できます。
- トークンがない・無効・期限切れの場合は `401`、`mcp:read` がない場合は `403`、認可サーバーに接続できない場合は `503` を返します。
- 設定画面で発行した `cho_mcp_...` クライアントキーは `/api/mcp` では使えません。

## Cloudflare Access 設定

設定画面および管理 API（`/api/mcp/tokens`, `/api/mcp/usage`）はアプリ本体と同様に Cloudflare Access で保護します。帯域外の管理用 Bearer シークレットは不要です。

Cloudflare Access のバイパス対象には、以下のパスのみを設定してください。

- `/api/mcp`
- `/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/*`（OAuth のメタデータ）
- `/api/mcp/uploads/*`（`create_image_upload` が発行する署名付き画像アップロード URL。署名と有効期限で認可するため MCP トークンは不要）

> [!WARNING]
>
> - `/api/mcp/uploads/*` をバイパスに含めないと、エージェントが `curl` 等で画像を PUT する際に Access のサインイン画面で失敗します。
> - `/api/mcp/tokens`、`/api/mcp/usage`、または `/api/*` 全体をバイパスしてはいけません。他の API はアプリ側の Bearer 認証を持たないため、全体バイパスすると保護されなくなります。

ブラウザーから `/api/mcp` を呼ぶ場合は `MCP_ALLOWED_ORIGINS` に Origin の完全一致リストを設定します。Origin ヘッダーがない MCP クライアントは許可し、Origin がある要求は許可リストにない場合に拒否します。

## クライアントキー管理（旧方式）

> [!IMPORTANT]
> クライアントキーでは `/api/mcp` に接続できません。発行済みキーの確認と失効、過去の利用状況の参照のために画面と管理 API を残しています。

Cho は `@better-auth/api-key` と D1（`mcp_api_tokens`）を使用して `cho_mcp_...` クライアントキーを生成・検証します。設定画面（`/_app/settings`）の「MCP クライアントキー」から以下の操作を行えます。

- **キー発行**: キー名、許可ツール、有効期限（7日、30日、90日、無期限）を指定して発行します。
- **ワンタイム表示と接続スニペット**: キー本体（`cho_mcp_...`）は発行時の一度のみ表示され、Hermes CLI・MCP JSON（VS Code / Claude Desktop 用）・`curl` テストコマンドのスニペットをコピーできます。
- **キー一覧と失効**: 発行済みキーのプレフィックス、許可ツール、作成日時、有効期限、失効状態、最終利用日時を確認し、即座に失効（Revoke）できます。
- **利用状況ダッシュボード**: 過去 30 日間の UTC 日別アクティビティチャート、ツール別・キー別の呼び出し件数と最終利用日を確認できます。

## 使用状況の集計とプレビュー保護

- `GET /api/mcp/usage` は直近 30 日のアクティビティサマリー（`summary`）とトークン・ツールごとの集計（`usage`）を返します。
- 集計はクライアントキーに紐づくため、OAuth での呼び出しは記録しません。表示されるのは移行前の利用分だけです。
- 引数、応答、食事データ、エラー本文、トークン文字列は使用状況テーブルに保存しません。
- PR Preview は Production D1 を共有するため、Worker 設定で `MCP_MANAGEMENT_ENABLED="false"` が設定され、トークン管理・利用状況 API は `503` で拒否されます。トークンの発行や管理は Production 環境で行ってください。
