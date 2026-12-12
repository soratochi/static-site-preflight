# 公開手順

## 初回公開

- [x] GitHub Organization **soratochi** 配下に `static-site-preflight` リポジトリを作成する。
- [x] 公開するコミットの author と committer に、個人アカウント名や個人メールアドレスが含まれていないことを確認する。
- [x] npm の staged publishing を使い、初回バージョン `0.1.0` を手動で公開する。Trusted Publisher はnpmパッケージ作成後にしか登録できないため、初回はGitHub Actionsから公開しない。
- [x] npmのパッケージ設定で Trusted Publisher を登録する。
    - Organization: `soratochi`
    - Repository: `static-site-preflight`
    - Workflow filename: `publish.yml`
    - npm publish を許可する。

## 以降の公開

以下はリリースごとの手順（チェックボックスは毎回の確認用）。

- [ ] `package.json` のバージョンを次のリリース番号に更新する。
- [ ] `v<package.jsonのversion>` 形式のタグをpushする。`publish.yml` がテスト・ビルド・タグとバージョンの一致を確認してからOIDCで公開する。
- [ ] npm上で公開結果と provenance が生成されていることを確認する。Trusted Publishingではprovenanceが自動生成されるため、ワークフローでは `--provenance` を指定しない。
- [ ] 公開後、`npx static-site-preflight` を実行して動作を確認する。