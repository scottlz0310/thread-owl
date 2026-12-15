# Thread Owl

<p align="center">
  <img src="assets/icon.png" alt="Thread Owl" width="150">
</p>

AI 支援による Pull Request レビューのための GitHub App バックエンド。

## 概要

Thread Owl は、AI 支援 PR ワークフローにおける Bot アイデンティティ・installation token 管理・リポジトリ allowlist・Webhook エントリポイント・レビュースレッド操作を提供する。

主目的は、PR レビュー操作（コメント投稿・スレッド返信・summary）の実行主体を個人 GitHub アカウントから GitHub App installation に移行し、organization メンバーまたはリポジトリ collaborator としてのレビュー専用アカウントを不要にすることである。

## 設計方針

- **GitHub App を投稿主体にする** — レビュー操作はすべて installation token を使って実行する。個人アクセストークンに依存しない
- **resolve は修正側に委ねる** — Thread Owl はレビュアー側として指摘と返信を投稿し、スレッドの resolve は PR author または repository write access を持つ修正側が行う
- **LLM を内蔵しない** — Thread Owl は LLM を持たない。ChatGPT・Claude・Codex などの認証・投稿レイヤーとして機能する
- **半自動化から始める** — 完全自動化は opt-in で後続フェーズに委ねる。初期は人間承認付きレビュー操作の安定化を優先する

## アーキテクチャ

```
LLM フロントエンド（ChatGPT / Claude / Codex）
        ↓ MCP tools（stdio / Streamable HTTP）/ internal API
Thread Owl
  ├─ GitHub App Auth（JWT → installation token → キャッシュ）
  ├─ Repository Policy（allowlist・per-repo config）
  ├─ Review Operations（PR 取得・スレッド一覧・コメント投稿・返信）
  ├─ Webhook Receiver（署名検証・重複排除・イベント正規化・キュー投入）
  ├─ MCP Server（tools + subscriptions）
  └─ Internal API（health・token-source・status）
        ↓ GitHub REST / GraphQL API
GitHub
```

## ロードマップ

| フェーズ | 内容                                   |
| -------- | -------------------------------------- |
| 0        | リポジトリ初期化（完了）               |
| 1        | GitHub App 認証 MVP                    |
| 2        | レビュー操作 MVP                       |
| 3        | MCP 統合                               |
| 4        | MCP Streamable HTTP / mcp-gateway 連携 |
| 5        | Webhook 受信                           |
| 6        | subscribe 通知                         |
| 7        | 制御付き自動化                         |
| 8        | API LLM ワーカー（opt-in）             |

詳細は [docs/roadmap.md](docs/roadmap.md) を参照。

## 動作要件

- [mise](https://mise.jdx.dev/)（開発に使う Node.js と Bun の版は `mise.toml`）
- 実行に必要な Node.js の下限は `package.json` の `engines`

## セットアップ

```bash
mise install   # mise.toml の Node.js と Bun を入れる
```

`mise install` だけでは、Node.js と Bun は PATH に入らない。[mise の公式手順](https://mise.jdx.dev/getting-started.html#_4-activate-mise)でシェルを有効化する。有効化しない場合は、以降のコマンド（開発コマンドと[ローカル実行](docs/operations.md#ローカル実行)を含む）の先頭に `mise exec --` を付ける（例: `mise exec -- bun install`）。Git フック（lefthook）も `bun` を PATH から呼ぶため、コミットする開発環境では有効化を勧める。

`mise.toml` か Dockerfile を変更するコミットでは、両者の版の一致を [共有 lint](https://github.com/scottlz0310/.github/blob/main/lint/README.md) で検査するため、Docker の起動が必要になる。

```bash
bun install
cp .env.example .env
# .env に GitHub App の認証情報を記入する
```

GitHub App の登録手順は [docs/github-app-setup.md](docs/github-app-setup.md) を参照。

## レビュー用 skill

`thread-owl-pr-reviewer` の正本は [Mcp-Docker の skills/thread-owl-pr-reviewer/](https://github.com/scottlz0310/Mcp-Docker/tree/main/skills/thread-owl-pr-reviewer) に収蔵している。各 CLI への配置・更新は `mcp-docker skill install`、配置状態の確認は `mcp-docker skill status` を使う。詳細は [skill の所在と配置](docs/skills/README.md) を参照。

## 開発コマンド

```bash
bun run check      # Biome lint + フォーマット確認
bun run typecheck  # TypeScript 型チェック
bun run test       # テスト実行
bun run build      # dist/ へコンパイル
```

## Docker イメージ

`ghcr.io/scottlz0310/thread-owl` として公開している。タグ運用は姉妹リポジトリ（mcp-gateway / review-raven）と同じモデルに揃えている。

| タグ              | 内容                                   | 発行タイミング           |
| ----------------- | -------------------------------------- | ------------------------ |
| `:latest`         | 安定リリース（最新の `vX.Y.Z` と同一） | git tag `vX.Y.Z` push 時 |
| `:X.Y.Z` / `:X.Y` | 特定バージョンの固定参照               | git tag `vX.Y.Z` push 時 |
| `:main`           | 開発ビルド（main 追従）                | main への push ごと      |

```bash
# 安定版（推奨）
docker pull ghcr.io/scottlz0310/thread-owl:latest

# 開発版（bleeding-edge）
docker pull ghcr.io/scottlz0310/thread-owl:main
```

### リリース手順

`Prepare Release` が package.json の版と CHANGELOG を更新する PR を作成する。
独立レビュー・CI・公開許可後に `chore(release): vX.Y.Z` の件名でマージすると、
同じ SHA の draft、イメージ生成・再取得検証、共通 finalize の順で公開する。
RC は prerelease とし、Docker の latest を更新しない。開発版の main 配布は従来どおり。
詳しくは [リリース手順](docs/release-automation.md) を参照する。

## GitHub App 権限

最小限必要な権限:

| 権限            | レベル             |
| --------------- | ------------------ |
| Metadata        | 読み取り           |
| Contents        | 読み取り           |
| Pull requests   | 読み取り・書き込み |
| Issues          | 読み取り・書き込み |
| Checks          | 読み取り           |
| Commit statuses | 読み取り           |

詳細は [docs/permissions.md](docs/permissions.md) を参照。

## セキュリティ

- GitHub App private key は環境変数で管理し、リポジトリにコミットしない
- Webhook 署名検証は必須
- write 操作に repository allowlist を適用し、read は GitHub App installation の repo scope に委ねる

詳細は [docs/security.md](docs/security.md) を参照。

## ライセンス

MIT
