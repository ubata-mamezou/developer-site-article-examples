# npm脆弱性修正の開発・運用手順

## 対象と実行方法

GitHub Actionsの「npm audit fix」は、指定されたnpmプロジェクトをmatrixで毎日実行する。既定ブランチからの手動実行もできる。対象とブランチprefixは呼び出し側のワークフローに設定する。

再利用可能ワークフローの`test-run`は既定で`false`。`true`の場合、指定した`project`は無視して`tools/fixtures/audit-fix`に固定し、模擬npmで疑似差分を生成する。手動ワークフロー「npm audit fix test run」からテスト実行できる。

`branch-prefix`で専用ブランチ名のprefixを指定できる。再利用可能ワークフローの既定値は`automation/audit-fix`で、実行IDと試行番号を付けて作成する。ブランチ名はリポジトリで見えるため、公開リポジトリには企業環境固有の名前を指定しない。

`auto-minor`と`auto-patch`はそれぞれマイナー・パッチ更新の自動対応可否を指定し、既定はどちらも`true`。メジャー更新は常に自動対応せずIssueで追跡する。メジャーの最新版がある場合でも、同じメジャー内の許可された更新を検討する。

テスト実行では依存の追加や実際の脆弱性修正、Issue作成を行わず、フィクスチャのlockfileの整形とパッチバージョンを変更する。通常と同じ成果物の受け渡し・差分検証を経て、`automation/audit-fix-test-<実行ID>-<試行番号>`にpushする。テスト用ブランチの差分はマージしない。実際のnpmによる監査・修正やIssue作成は確認できない。
フィクスチャは外部依存を持たないテストデータのため、Dependabotの監視対象には含めない。

* 対象にはGit管理下の`package.json`と`package-lock.json`、`build`と`test`が必要。
* 対象の正式なSemVerバージョンが`package.json`、lockfileのルートと`packages[""]`で一致している必要がある。
* npm workspaces、ローカル依存や別プロジェクトから利用されるライブラリの統合検証は未対応のため停止する。
* outdatedはnpmの直接依存を対象とし、`dependencies`、`devDependencies`、`optionalDependencies`、`peerDependencies`を扱う。固定バージョン、`^`、`~`と正式な3要素バージョンのみ更新できる。複合範囲、タグ、エイリアス、プレリリースなどは自動更新せずIssueで確認する。未インストールの依存など現在・最新バージョンを判定できない場合もIssueにする。
* `latest`はnpmのlatest dist-tagで、`wanted`は指定範囲内の最大バージョン。両者が異なる場合は`wanted`も考慮する。0.xについても数字上のマイナー・パッチとして分類するため、互換性は更新後の検証とレビューで確認する。
* テスト結果はNode.js test runnerの`pass`件数を読み取る。別形式や全件スキップは未検証として停止する。
* npmの公開後待機期間は`NPM_CONFIG_MIN_RELEASE_AGE`で指定し、現在のワークフローでは7日。`npm audit`は待機期間内の修正版がある脆弱性も検出するため、監査の検出件数が0になることを更新の条件にはしない。待機期間を緩和したり、`--force`で回避したりしない。npmの除外設定等にも注意する。

### 残存する脆弱性の扱い

| 状況 | 動作 |
| --- | --- |
| 待機期間を経過し、依存制約内で修正できる | npmが選択した修正を取り込み、ビルド・テスト・再監査を行う |
| 修正版が待機期間内 | 今回は取り込まず、ほかの修正を継続する |
| 修正版なし、または現在の制約では自動修正できない | 自動変更せず、ほかの修正を継続する。既存のIssue候補生成条件は維持する |
| 取り込める変更なし | 残存をログに明示して正常終了。バージョン更新・差分保存・pushは行わない |
| 新たな脆弱性・影響箇所の追加、深刻度の上昇 | 検証失敗として差分を公開しない |

残存件数の大小だけでは判定しない。更新前後のパッケージ、インストール箇所、advisoryの識別子・影響範囲、深刻度を比較する。間接的に影響を受けるパッケージは`via`の参照先も比較し、判定不能・不正な監査結果は停止する。同じ件数でも別の脆弱性に置き換わった場合は許可しない。advisoryの影響範囲変更や依存の配置変更も、安全側に倒して停止する場合がある。

これは脆弱性が解消したことを保証する動作ではなく、既知の残存を明示して部分的な改善を進めるための判定。監査API・npmコマンド自体の失敗や、ビルド・テストの失敗は引き続き停止する。

## 処理と権限

1. 読み取り権限の修正ジョブで型チェック・ツールのテストを実行し、npm監査とoutdatedを調べる。Issue候補は成果物として保存する。
2. 更新前にビルド・テストを行い、脆弱性があれば`npm audit fix`を`--force`なしで実行する。outdatedの許可された更新を同じ候補に反映し、再インストール、ビルド、テスト、再監査を行う。
3. 修正差分がある場合、対象プロジェクトのパッチバージョンを上げる。`package.json`はバージョンと許可された直接依存の更新のみ、lockfileは対象プロジェクトのみ変更できる。想定外の変更、脆弱性の追加・深刻度の上昇、検証失敗がある場合はpushしない。既存の脆弱性の残存だけでは停止しない。変更がなければバージョンは上げない。
4. 検証に成功した差分だけを別の再利用可能な書き込みジョブで検証し、`<branch-prefix>-<実行ID>-<試行番号>`へpushする。共通ワークフロー自体はPR作成・マージ・デプロイを行わない。
5. Issue候補は別ジョブで検証し、`issues: write`を使用して作成する。修正が失敗しても候補が保存されていればIssue作成を試みる。同一プロジェクト・パッケージ・識別子のオープンIssueがあれば重複作成しない。閉じたIssueは重複対象としない。

ジョブの分離は書き込み権限を修正・テスト処理に渡さないための対策であり、生成されたlockfileやテスト結果の信頼性を保証するものではない。書き込みジョブではnpmインストールやテスト対象コードを実行しない。`contents: write`自体を専用ブランチに限定することはできないため、保護ブランチへのpushを防ぐルールを別途確認する。

Issue候補・修正差分の受け渡しは、アップロードしたステップの`artifact-id`をジョブ出力経由で渡し、ダウンロード時に`artifact-ids`で指定する。アップロード名にも対象プロジェクトのSHA-256と`GITHUB_RUN_ATTEMPT`を付け、matrixの別プロジェクトや再実行回で名前を共有しない。パス区切りを含むプロジェクト名も、固定長のハッシュにより成果物名に使用できる。IDが空または不正な場合は、全件ダウンロードへフォールバックせず停止する。Issue作成CLIには対象プロジェクトも渡し、候補内に別プロジェクトが含まれる場合はGitHub APIを呼ぶ前に停止する。

ブランチの作成・pushはローカルの複合Actionに分離している。呼び出し側でcheckout、認証、作成対象コミットを準備する。既存ブランチを検出した場合は停止するが、確認とpushの間の競合は別途考慮が必要。

脆弱性のIssueは、npm監査に`fixBlockedByReleaseAge`が含まれる場合、示された修正候補を「公開済みだが待機期間内」として追跡する。この情報がない場合は、advisoryの影響範囲と、設定されたレジストリのバージョン一覧を照合する。同じメジャー・マイナーに範囲外のパッチ版がない場合は、別系列の修正版候補が公開済みか、修正版自体が一覧に見つからないかを区別して記述する。待機情報のない結果から待機中とは推測しない。CVEが監査結果に含まれない場合はGHSAまたはnpm advisory IDを使う。インストール済みバージョンが特定できない場合は未確認として扱う。レジストリの一覧やadvisoryが完全である保証はなく、範囲外でも安全性は保証されない。関連するライブラリ側Issueの自動調査は未実装。

Issueは候補を作成した時点の情報であり、後続の更新により解消している場合もある。重複確認は本文のハッシュマーカーで行い、キーは種類・対象プロジェクト・パッケージ・識別子。説明文や検出日は含めないため、翌日に同じ脆弱性を検出したり、説明文が変わったりしてもオープンIssueがあれば新規作成しない。既存本文の自動更新は行わない。マーカーを削除した場合やIssueを閉じた場合は、新規作成される可能性がある。重複確認と作成の間には競合時間窓があり、外部からの同時作成は防げない。releaseブランチの作成は今回の対象外。

### 解消済みIssueの回収

各プロジェクトの定期実行時に、既定ブランチのlockfileを`npm audit --json`で再監査し、自動作成した脆弱性Issueを照合する。公開試行環境ではmainへの統合後にも同じ処理を実行する。既に修正されたIssueも次回実行時に回収できる。outdated Issueは対象外。

監査結果の全advisoryをプロジェクト・パッケージ・識別子で照合し、対象の脆弱性が検出されないIssueのみクローズする。Issue作成候補がないことは解消の根拠にしない。監査結果やIssueの形式が不正な場合、別形式の識別子を照合できない場合、監査後に既定ブランチが変わった場合は安全側に停止または維持する。監査は全依存種別を含め、別ジョブで`issues: write`を使用する。GitHub API・監査の失敗や不完全な結果は正常終了しない。監査結果はレジストリの情報に依存し、未知の脆弱性がないことまでは保証しない。

監査時点のコミットをClose直前に確認するが、その確認とAPI更新の間には競合時間窓がある。既存のIssue本文・マーカーの形式が変更された場合は自動回収されない。`npm audit`は依存パッケージ名とバージョンを設定されたレジストリに送るため、企業環境では送信先・情報公開の可否を事前に確認する。実際のGitHub上での自動クローズは未検証。

2026-12-01のmatrix実行では、異なるプロジェクトのIssue作成ジョブが同じ名前の成果物を取得し、同じマーカーのIssueを重複作成した。マーカー照合は複数ジョブ間の排他制御ではない。成果物IDによる受け渡し・候補の対象照合と、既存のプロジェクト単位のworkflow concurrencyを併用する。既存の重複Issueの自動クローズは行わない。

2026-12-02には、ID指定でも同名成果物の一部を取得できない問題を確認した。固定しているdownload-artifact v8.0.2は`listArtifacts({ latest: true })`で名前ごとの最新1件に絞った後、指定IDを照合する。対象IDが存在していても、この絞り込みから外れると取得に失敗するため、ID指定と一意なアップロード名の両方が必要。Sleepを追加しても名前による絞り込みは解消しない。

### 公開リポジトリでの試行専用自動統合

呼び出し側の`audit-fix.yml`は、`ubata-mamezou/developer-site-article-examples`の`main`実行に限り、生成ブランチを自動統合する。企業環境向けの共通ワークフローにはマージ処理を含めず、テスト実行用ワークフローもマージしない。

* 共通ワークフローは作成したブランチ名とコミットIDを出力し、matrixの各結果を実行回ごとに一意な成果物にも保存する。単一のmatrix出力では全件を取得できないため、後続ジョブで成果物を集約する。
* matrixの一部でも失敗した場合はマージ・削除を行わない。失敗分のみの再実行では、前の実行回の成果物は統合されない。全対象を処理するには全ジョブを再実行し、残った旧ブランチは別途確認する。
* 書き込み権限の統合ジョブでブランチ名・コミット・ベースを確認し、順次統合してmainへ通常pushする。別の削除ジョブは、mainに含まれ、作成後に変更されていないブランチのみを削除する。両ジョブはnpmインストールや対象コードを実行しない。対象差分と個々の修正は共通ワークフローで検証済みだが、複数ブランチの統合後の再テストは行わない。
* 競合、ブランチ変更、mainの更新は停止する。push前の確認とpushの間には競合時間窓があり、通常の非fast-forward更新は拒否されるが、mainが古いコミットに巻き戻された場合の完全な排他保証はない。削除前のブランチ確認と削除の間にも競合時間窓がある。削除失敗時はジョブが失敗し、mainに反映済みの変更は取り消さない。残ったブランチは確認して手動で削除する。
* `GITHUB_TOKEN`によるpushは通常のpushイベントのワークフローを起動しない。PRのレビューや必須CIも経由しないため、ブランチ保護のある企業環境にこの試行処理を転用しない。実際のGitHub上での自動統合は未検証。

標準GitHub-hosted runnerを使用する。実行前にリポジトリの権限・利用可能な無料枠・成果物保存の制限を確認し、有償になる設定は使用しない。企業環境への適用はポリシー・料金・外部通信の確認が必要。

## ワークフローの補足

* **`steps.repair.outputs.changed`**: `repair`ステップが`GITHUB_OUTPUT`に`changed=true`または`changed=false`を書き込む。ステップ終了後、同じジョブの後続ステップから文字列として参照できる。`true`の場合に差分を保存し、ジョブの出力にも設定して後続の`publish`ジョブから参照する。[出力パラメーターの設定](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#setting-an-output-parameter)
* **`RUNNER_TEMP`**: GitHub Actionsが提供するrunner上の一時ディレクトリのパス。`${{ runner.temp }}`でも参照できる。修正ジョブと反映ジョブは別のrunnerで動作するため、差分はartifactとしてアップロード・ダウンロードして受け渡す。[デフォルト環境変数](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables)
* **Gitのユーザー名とメールアドレス**: `github-actions[bot]`と`41898282+github-actions[bot]@users.noreply.github.com`は、GitHub.com向けの[checkoutの公式例](https://github.com/actions/checkout/tree/v7.0.1#push-a-commit-using-the-built-in-token)に記載されたコミット作成者情報であり、pushの認証情報ではない。公式例はGitHub Enterprise Serverでは使用できないとしている。

## ローカル開発

Node.js 24.12.0以降とnpm、Gitが必要。TypeScriptの実行はNode.jsの型除去機能を使い、型チェックはTypeScript 7で別途行う。Jestやts-jestは使用しない。

```shell
npm ci --prefix tools --ignore-scripts --no-audit --no-fund
npm run typecheck --prefix tools
npm test --prefix tools
```

型チェック・テスト用の依存関係は`tools/package-lock.json`に固定し、Dependabotの監視対象に含める。Actionは最新の安定版をコミットSHAで固定し、更新時は公式の変更点とrunner要件を確認する。
模擬npmはローカルテストとテスト実行で共通化しており、バージョン計算に`semver`を使用する。
公開後の待機期間については、ローカルホストの一時レジストリと実際のnpmでも検証する。公開後8日の修正、1日の修正、修正版のないパッケージを混在させ、部分更新と、再実行時の変更なし終了を確認する。パッケージと監査データはテスト内で生成し、外部レジストリには送信しない。

### コードの責務

* `tools/src/cli/`: ワークフローから呼び出す入口。引数・環境変数の受付、結果・エラーの出力を担う。
* `tools/src/git/git-repository.ts`: Git操作、対象パスと変更ファイルの検査。
* `tools/src/repair-flow.ts`: 準備・検知・修正・検証・保存の順序と停止条件。実際の処理は呼び出し側から渡す。
* `tools/src/npm/npm-project.ts`: npmプロジェクトの対象・依存関係・バージョンの検証。
* `tools/src/npm/npm-commands.ts`: npmコマンド実行、監査結果とテスト結果の検証。
* `tools/src/npm/npm-audit-policy.ts`: 更新前後の監査結果の比較。既存の残存を許容し、新たな脆弱性・影響箇所や深刻度の上昇を拒否する。
* `tools/src/npm/npm-inspect.ts`・`npm-audit-issues.ts`・`npm-outdated.ts`: 監査・outdatedの分析と候補作成。
* `tools/src/npm/npm-policy.ts`: 許可する依存バージョンの形式と更新範囲。
* `tools/src/npm/npm-repair.ts`: npmにおける修正フローの組み立て。
* `tools/src/npm/npm-apply.ts`: npmの候補差分の検証と適用。書き込みジョブでは修正処理を読み込まない。
* `tools/src/github/issue/issue-candidates.ts`・`issue-publisher.ts`: Issue候補の検査と重複確認・作成。
* `tools/src/github/issue/issue-close.ts`: 監査結果とIssueを照合し、解消済みIssueをクローズする。
* `tools/src/github/audit-branches.ts`: 試行環境の修正ブランチを統合・削除する。
* `tools/test/`: テストと、ローカルおよびワークフローのテスト実行で共用する模擬npm。

共通フローは変更あり・変更なし・未解決を区別し、例外発生時は後続処理を実行しない。npmの修正・監査の失敗は例外として停止する。

### ワークフローからのCLI

各コマンドはリポジトリのルートから`node tools/src/cli/<コマンド>`で実行する。エラー時は標準エラーに理由を出力し、終了コードを非ゼロにする。

| コマンド | 引数（順序どおり） | 主な環境変数 | 結果 |
|---|---|---|---|
| `npm-inspect.ts` | プロジェクト、Issue候補ファイル、更新候補ファイル | `GITHUB_OUTPUT`、`AUTO_MINOR`、`AUTO_PATCH`、npm設定 | 候補ファイル、`issues`出力、件数ログ |
| `audit-fix.ts` | `prepare`または`apply`、プロジェクト、差分ファイル、更新候補ファイル（prepare時） | `GITHUB_OUTPUT`、`AUTO_MINOR`、`AUTO_PATCH`、npm設定 | prepareは差分と`changed`出力、applyは差分を適用 |
| `validate-audit-input.ts` | プロジェクト | なし | Git管理対象とlockfileを検証 |
| `validate-audit-report.ts` | プロジェクト、監査結果ファイル、npm auditの終了コード | なし | 監査結果と脆弱性識別子を検証 |
| `publish-issues.ts` | Issue候補ファイル、プロジェクト | `GITHUB_API_URL`、`GITHUB_REPOSITORY`、`GITHUB_TOKEN` | Issueの重複確認・作成 |
| `close-issues.ts` | 監査結果ファイル、プロジェクト、監査時のコミット、既定ブランチ | `GITHUB_API_URL`、`GITHUB_REPOSITORY`、`GITHUB_TOKEN` | 解消済みIssueをクローズ |
| `audit-branches.ts` | `merge`または`delete`、ブランチ成果物ディレクトリ | `GITHUB_SHA`（merge時） | 試行環境のブランチを統合または削除 |

`GITHUB_OUTPUT`指定時の出力はGitHub Actionsのstep output用ファイルに追記する。npm設定にはワークフローで指定する公開後待機期間などが含まれる。模擬npmの準備はテスト用入口として`tools/test/mock-npm-setup.ts`を使用する。

現在実装している対象はnpmのみ。pnpm、Maven、pip、GitHub Actionsは未対応であり、対象ごとのファイルや検証方法を確認した上で追加する。共通フローがすべての対象に適合するとは限らない。

## 参考

* [Node.jsのTypeScriptサポート](https://nodejs.org/api/typescript.html)
* [GitHub Actionsのセキュリティ](https://docs.github.com/en/actions/reference/security/secure-use)
* [GitHub Actionsの料金](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
* [npmの公開後待機設定](https://docs.npmjs.com/cli/v11/using-npm/config#min-release-age)
* [成果物IDによるダウンロード](https://github.com/actions/download-artifact/tree/v8#download-artifacts-by-id)
