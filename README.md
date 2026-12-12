# static-site-preflight

English | [日本語](./README.ja.md)

A zero-dependency CLI that checks your static build output against hosting limits (per-file size and file count) **before** you deploy, and shows what is taking up space. Requires Node.js 20 or later.

Catch the 25 MiB file that would fail your Cloudflare deploy in CI, not at the last step.

## Quick start

```sh
npx static-site-preflight ./dist
```

## Example output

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

When a limit is exceeded, the CLI prints an error and exits with code `1`:

```text
Error: data/tiles.pmtiles is 31457280 bytes (limit 26214400).
```

<details>
<summary>JSON output (<code>--json</code>)</summary>

`--json` writes a single JSON object to stdout (shown pretty-printed here):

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

## Usage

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

| Option | Description |
| --- | --- |
| `--preset <name>` | `cloudflare-free` (default) or `cloudflare-paid`. |
| `--max-file-size <bytes\|25MiB>` | Override the per-file size limit. |
| `--max-files <n>` | Override the file count limit. |
| `--exclude <glob>` | Exclude matching files. Repeatable. Supports `*` and `**`. Patterns without `/` match the file name at any depth. |
| `--catalog <path>` | Write a JSON list of every scanned file (path, size, mtime). If the path is inside the target directory, the catalog itself is excluded from the scan. |
| `--json` | Print only the JSON result object to stdout. |
| `--top <n>` | Number of largest files to show (default `10`). |

### Presets

| Preset | Max file size | Max files |
| --- | --- | --- |
| `cloudflare-free` | 25 MiB (26,214,400 bytes) | 20,000 |
| `cloudflare-paid` | 25 MiB (26,214,400 bytes) | 100,000 |

The paid file count limit assumes the corresponding Cloudflare setting is enabled on your project; this CLI does not verify that.

### Behavior

- Hidden files are scanned. Only the top-level `.git` directory is skipped.
- Symbolic links are not followed; each link counts as one file and produces a warning.
- Reaching 80% or more of a limit produces a warning only (it does not fail the run).

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No limit violations |
| `1` | One or more limit violations |
| `2` | Invalid arguments or target error |

## GitHub Actions

Run the check between your build and deploy steps. A violation exits with code `1` and stops the job before anything is deployed.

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

      # Optional: keep the file list so you can compare builds later
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: preflight-catalog
          path: preflight/catalog.json

      # - name: Deploy
      #   run: npx wrangler deploy
```

Pinning a version (`@0.1.1`) keeps CI results reproducible.

## Limit sources

- [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits)
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits)

Limits and sources last verified: **2026-12-12**.

## Development

```sh
npm install
npm test
npm run build
```

## License

MIT. See [LICENSE](./LICENSE).
