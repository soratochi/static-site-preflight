# static-site-preflight

静的ホスティングへ配置する前に、ファイルサイズ・ファイル数の上限と成果物の内訳を確認するCLIです。Node.js 20以上が必要です。ランタイム依存はありません。

## 使い方

```sh
npx static-site-preflight ./dist
npx static-site-preflight ./dist --preset cloudflare-paid
npx static-site-preflight ./dist --max-file-size 1048576 --max-files 500
npx static-site-preflight ./dist --exclude "*.pmtiles" --exclude "**/draft/**"
npx static-site-preflight ./dist --catalog ./report/catalog.json
npx static-site-preflight ./dist --json --top 5
```

`--preset` は `cloudflare-free`（既定）または `cloudflare-paid` です。既定上限は1ファイル25 MiB（26,214,400 bytes）、ファイル数はFree 20,000、有料100,000です。有料のファイル数上限はCloudflare側の環境変数設定が前提ですが、このCLIはその設定有無を検証しません。上限はそれぞれ `--max-file-size <bytes|25MiB>` と `--max-files <n>` で上書きできます。`--exclude <glob>` は複数指定でき、対応するワイルドカードは `*` と `**` です。`--catalog <path>` は成果物一覧JSONを出力し、対象ディレクトリ内に作る場合は自身を集計から除外します。

隠しファイルも走査しますが、ルート直下の `.git` は除外します。シンボリックリンクは追跡せず、1ファイルとして数えて警告します。80%以上の利用は警告のみです。終了コードは `0` = 上限違反なし、`1` = 上限違反あり、`2` = 引数または対象のエラーです。`--json` はJSON結果オブジェクトだけを標準出力に出します。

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

MIT License。詳細は [LICENSE](./LICENSE) を参照してください。
