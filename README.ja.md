# static-site-preflight

[English](./README.md) | 日本語

静的ホスティングへ配置する**前に**、ビルド成果物がファイルサイズ・ファイル数の上限に収まっているかを確認し、何が容量を占めているかを表示するCLIです。Node.js 20以上が必要です。ランタイム依存はありません。

Cloudflareのデプロイで弾かれる25 MiB超のファイルを、最後の工程ではなくCIの段階で検出できます。

## クイックスタート

```sh
npx static-site-preflight ./dist
```

## 実行例

```text
$ npx static-site-preflight ./dist --top 5
Files: 1284 / 20000
Total size: 48213577 bytes
Largest files:
  data/tiles.pmtiles - 22548578 bytes
  assets/hero.webp - 1843200 bytes
  assets/app-4f2a91.js - 1048576 bytes
  assets/map-bg.webp - 921600 bytes
  data/index.json - 524288 bytes
Extensions:
  .pmtiles: 1 file, 22548578 bytes
  .webp: 212 files, 15873024 bytes
  .js: 96 files, 5242880 bytes
  .html: 640 files, 2621440 bytes
  .json: 300 files, 1468416 bytes
  .css: 35 files, 459239 bytes
Warning: Largest file is at least 80% of the limit (data/tiles.pmtiles: 22548578/26214400 bytes).
Preflight passed.
```

上限を超えるとエラーを表示し、終了コード `1` で終了します。

```text
Error: data/tiles.pmtiles is 31457280 bytes (limit 26214400).
```

<details>
<summary>JSON出力（<code>--json</code>）</summary>

`--json` は単一のJSONオブジェクトを標準出力に出します（ここでは整形して表示）。

```json
{
  "preset": "cloudflare-free",
  "limits": { "maxFileSize": 26214400, "maxFiles": 20000 },
  "totalFiles": 1284,
  "totalBytes": 48213577,
  "largestFiles": [
    { "path": "data/tiles.pmtiles", "size": 22548578 },
    { "path": "assets/hero.webp", "size": 1843200 },
    { "path": "assets/app-4f2a91.js", "size": 1048576 }
  ],
  "extensions": [
    { "extension": ".pmtiles", "count": 1, "size": 22548578 },
    { "extension": ".webp", "count": 212, "size": 15873024 },
    { "extension": ".js", "count": 96, "size": 5242880 },
    { "extension": ".html", "count": 640, "size": 2621440 },
    { "extension": ".json", "count": 300, "size": 1468416 },
    { "extension": ".css", "count": 35, "size": 459239 }
  ],
  "violations": [],
  "warnings": [
    "Largest file is at least 80% of the limit (data/tiles.pmtiles: 22548578/26214400 bytes)."
  ],
  "messages": []
}
```

</details>

## 使い方

```sh
npx static-site-preflight <dir> [options]
```

```sh
npx static-site-preflight ./dist
npx static-site-preflight ./dist --preset cloudflare-paid
npx static-site-preflight ./dist --max-file-size 1048576 --max-files 500
npx static-site-preflight ./dist --exclude "*.pmtiles" --exclude "**/draft/**"
npx static-site-preflight ./dist --catalog ./report/catalog.json
npx static-site-preflight ./dist --json --top 5
```

| オプション | 説明 |
| --- | --- |
| `--preset <name>` | `cloudflare-free`（既定）または `cloudflare-paid`。 |
| `--max-file-size <bytes\|25MiB>` | 1ファイルあたりの上限を上書きします。 |
| `--max-files <n>` | ファイル数の上限を上書きします。 |
| `--exclude <glob>` | 一致するファイルを除外します。複数指定可。`*` と `**` に対応。`/` を含まないパターンは階層を問わずファイル名に一致します。 |
| `--catalog <path>` | 走査した全ファイル（パス・サイズ・更新日時）のJSON一覧を出力します。対象ディレクトリ内に出力する場合は自身を集計から除外します。 |
| `--json` | JSON結果オブジェクトだけを標準出力に出します。 |
| `--top <n>` | 表示する最大ファイルの件数（既定 `10`）。 |

### プリセット

| プリセット | 1ファイル上限 | ファイル数上限 |
| --- | --- | --- |
| `cloudflare-free` | 25 MiB（26,214,400 bytes） | 20,000 |
| `cloudflare-paid` | 25 MiB（26,214,400 bytes） | 100,000 |

有料のファイル数上限はCloudflare側の設定が前提ですが、このCLIはその設定有無を検証しません。

### 動作

- 隠しファイルも走査します。除外するのはルート直下の `.git` のみです。
- シンボリックリンクは追跡せず、1ファイルとして数えて警告します。
- 上限の80%以上の利用は警告のみで、失敗扱いにはしません。

### 終了コード

| コード | 意味 |
| --- | --- |
| `0` | 上限違反なし |
| `1` | 上限違反あり |
| `2` | 引数または対象のエラー |

## GitHub Actions

ビルドとデプロイの間にチェックを挟みます。上限違反があると終了コード `1` でジョブが止まり、デプロイは実行されません。

```yaml
name: Deploy

on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run build

      - name: Preflight check
        run: npx --yes static-site-preflight@0.1.1 ./dist --catalog ./preflight/catalog.json

      # 任意: 後でビルド間比較できるようにファイル一覧を保存
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: preflight-catalog
          path: preflight/catalog.json

      # - name: Deploy
      #   run: npx wrangler deploy
```

バージョンを固定（`@0.1.1`）するとCIの結果が再現しやすくなります。

## 上限値の出典

- [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits)
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits)

上限値と出典を確認した日: **2026-12-12**。

## 開発

```sh
npm install
npm test
npm run build
```

## ライセンス

MIT License。詳細は [LICENSE](./LICENSE) を参照してください。
