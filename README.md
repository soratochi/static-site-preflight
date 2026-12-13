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
  "platform": "generic",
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
  "messages": [],
  "ignored": []
}
```

</details>

## Usage

```sh
npx static-site-preflight <dir> [options]
```

```sh
npx static-site-preflight ./dist
npx static-site-preflight ./dist --preset pages-free
npx static-site-preflight ./dist --preset workers-paid
npx static-site-preflight ./dist --max-file-size 1048576 --max-files 500
npx static-site-preflight ./dist --exclude "*.pmtiles" --exclude "**/draft/**"
npx static-site-preflight ./dist --catalog ./report/catalog.json
npx static-site-preflight ./dist --json --top 5
```

| Option | Description |
| --- | --- |
| `--preset <name>` | `pages-free`, `pages-paid`, `workers-free`, `workers-paid`, `cloudflare-free` (default), `cloudflare-paid`, `netlify`, `vercel-hobby`, `vercel-pro`, or `github-pages`. See [Presets](#presets). |
| `--max-file-size <size>` | Override the per-file size limit (bytes or e.g. `25MiB`, `100MB`). |
| `--max-files <n>` | Override the total file count limit. |
| `--max-total-size <size>` | Override the total site size limit (bytes or e.g. `100MB`, `1GB`). |
| `--max-files-per-dir <n>` | Override the per-directory file count limit. |
| `--exclude <glob>` | Exclude matching files. Repeatable. Supports `*` and `**`. Patterns without `/` match the file name at any depth. |
| `--catalog <path>` | Write a JSON list of every scanned file (path, size, mtime). If the path is inside the target directory, the catalog itself is excluded from the scan. |
| `--compare <path>` | Compare with a catalog written by `--catalog` in a previous build. See [Comparing with the previous build](#comparing-with-the-previous-build). |
| `--max-growth <bytes\|N%>` | Fail (exit `1`) if the total size grew by more than this since the previous build. Requires `--compare`. |
| `--json` | Print only the JSON result object to stdout. |
| `--top <n>` | Number of largest files to show (default `10`). |
| `-h`, `--help` | Show help and exit. |
| `-v`, `--version` | Show the version and exit. |

### Presets

| Preset | Max file size | Max files | Max total size / per-dir | Files that are not counted |
| --- | --- | --- | --- | --- |
| `pages-free` | 25 MiB | 20,000 | — | Same as `wrangler pages deploy`: root `_worker.js`, `_redirects`, `_headers`, `_routes.json`, `functions/`, `.wrangler/`, plus `.DS_Store`, `node_modules/`, `.git/` at any depth |
| `pages-paid` | 25 MiB | 100,000 | — | Same as `pages-free` |
| `workers-free` | 25 MiB | 20,000 | — | Same as Wrangler for Workers static assets: root `.assetsignore`, `_redirects`, `_headers`, plus everything matched by `.assetsignore` |
| `workers-paid` | 25 MiB | 100,000 | — | Same as `workers-free` |
| `cloudflare-free` (default) | 25 MiB | 20,000 | — | Root `.git/` only (v0.1 behavior) |
| `cloudflare-paid` | 25 MiB | 100,000 | — | Root `.git/` only (v0.1 behavior) |
| `netlify` | — | — | 54,000 files / dir | Root `.git/` only |
| `vercel-hobby` | — | 15,000 | 100 MB total | Root `.git/` only |
| `vercel-pro` | — | 15,000 | 1 GB total | Root `.git/` only |
| `github-pages` | 100 MB | — | 1 GB total | Root `.git/` only |

- `pages-paid` requires `PAGES_WRANGLER_MAJOR_VERSION=4` in your Pages project settings. `workers-paid` requires a Workers Paid plan and Wrangler 4.34.0 or later.
- `vercel-hobby` and `vercel-pro` limits reflect Vercel CLI source uploads (the 15,000-file limit can be bypassed with `--archive=tgz`).
- `github-pages` includes the 100 MB Git push file limit (GitHub warns above 50 MB) and the 1 GB published site limit.
- With a `workers-*` preset, files skipped by `--exclude` are skipped in addition to the Wrangler rules.

### `.assetsignore`

With a `workers-*` preset, the `.assetsignore` file at the root of the target directory is read with the same `.gitignore` syntax that Wrangler uses (`*`, `**`, `?`, `[...]`, `!` negation, trailing `/` for directories, leading `/` to anchor to the root). Files it ignores are not counted, and they are listed under `ignored` in the JSON output.

Workers-specific checks:

- If `.assetsignore` does not exist and the directory contains `_worker.js` (or anything whose path starts with `_worker.js`), Wrangler refuses to deploy so server code is not published by accident. This is reported as an error.
- Unlike Pages, Wrangler does **not** skip `.git/` or `node_modules/` for Workers, so these are counted unless `.assetsignore` excludes them.

With any other preset, an existing `.assetsignore` is not applied, and the CLI prints a note suggesting a `workers-*` preset.

### Comparing with the previous build

Save a catalog with `--catalog`, then pass it to `--compare` on the next build to see what changed:

```text
$ npx static-site-preflight ./dist --compare ./previous.json --max-growth 10% --top 3
...
Compared with previous build (2026-12-12T21:40:14.214Z):
  Files: 1284 -> 1290 (+6)
  Total size: 48213577 -> 52107881 bytes (+3894304, +8.08%)
  Added: 6 files, +3145728 bytes
    data/tiles-2027.pmtiles - 2097152 bytes
    assets/hero-2.webp - 524288 bytes
    assets/hero-3.webp - 524288 bytes
  Removed: 0 files, 0 bytes
  Changed: 2 files, +748576 bytes
    assets/app-4f2a91.js - 1048576 -> 1597152 bytes (+548576)
    data/index.json - 524288 -> 724288 bytes (+200000)
Preflight passed.
```

- Files are matched by path. A file counts as changed when its size differs; `mtime` is ignored because every build rewrites it.
- The per-section lists show the top `--top` entries (largest first, or largest change first). The JSON output has the same data under `comparison`, with full counts and byte totals.
- `--max-growth` takes bytes (`500000`) or a percentage (`10%`). A percentage cannot be computed when the previous build was empty; in that case the CLI warns instead of failing.
- `--compare` and `--catalog` can point to the same file. The previous catalog is read before the new one is written.
- Compare builds checked with the same preset and `--exclude` options; otherwise files skipped by one run show up as added or removed.

### `_headers` and `_redirects`

With a `pages-*` or `workers-*` preset, `_headers` and `_redirects` at the root of the target directory are validated against Wrangler's rules and fail with exit code `1` if any line is invalid or exceeds platform limits:

- `_headers`: up to 100 rules, max 2,000 characters per line, valid URL/path patterns, at most one `*` wildcard per rule (cannot combine `*` with `:splat`), and at least one `Name: value` or `! Header` line per rule.
- `_redirects`: up to 2,000 static rules and 100 dynamic rules, max 2,000 characters per line, 2 or 3 tokens (`from to [status]`), allowed status codes (`200`, `301`, `302`, `303`, `307`, `308`), no duplicate `from` paths, no relative `/* -> .../index(.html)` loops, and relative targets only for `200` proxy redirects.
- Under `cloudflare-free` / `cloudflare-paid`, existing `_headers` or `_redirects` files are not validated, and a note suggests using a `pages-*` or `workers-*` preset.

### Behavior

- Hidden files are scanned. Which files are skipped depends on the preset (see above).
- Symbolic links are not followed; each link counts as one file and produces a warning.
- Reaching 80% or more of a limit produces a warning only (it does not fail the run).

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No limit violations |
| `1` | One or more limit violations |
| `2` | Invalid arguments or target error |

## GitHub Actions

Run the check between your build and deploy steps. A violation exits with code `1` and stops the job before anything is deployed. This example also keeps the previous catalog in the Actions cache so each build is compared with the last successful one.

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

      - name: Restore previous catalog
        uses: actions/cache/restore@v4
        with:
          path: preflight/catalog.json
          key: preflight-${{ github.ref_name }}-${{ github.sha }}
          restore-keys: preflight-${{ github.ref_name }}-

      - name: Preflight check
        run: |
          COMPARE=""
          if [ -f preflight/catalog.json ]; then
            COMPARE="--compare preflight/catalog.json --max-growth 10%"
          fi
          npx --yes static-site-preflight@0.5.0 ./dist --preset pages-free \
            --catalog preflight/catalog.json $COMPARE

      - name: Save catalog for the next build
        uses: actions/cache/save@v4
        with:
          path: preflight/catalog.json
          key: preflight-${{ github.ref_name }}-${{ github.sha }}

      # - name: Deploy
      #   run: npx wrangler deploy
```

Pinning a version (`@0.5.0`) keeps CI results reproducible. Pick the preset that matches how you deploy (`pages-*` or `workers-*`). Because the save step only runs when the check passes, a failed build does not replace the baseline.

## Limit sources

- [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits)
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits)
- [Increased static asset limits for Workers (changelog, 2025-09-02)](https://developers.cloudflare.com/changelog/post/2025-09-02-increased-static-asset-limits/)
- [Workers static assets: ignoring assets](https://developers.cloudflare.com/workers/static-assets/binding/#ignoring-assets)
- [Netlify deploy overview (54,000 files per directory)](https://docs.netlify.com/site-deploys/overview/)
- [Vercel limits (static file uploads and file count)](https://vercel.com/docs/limits)
- [GitHub Pages limits (1 GB published site, 100 MB file size)](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)

Limits and sources last verified: **2026-12-13**. The ignore rules and `_headers` / `_redirects` validation follow the behavior of Wrangler 4.173.1.

## Development

```sh
npm install
npm test
npm run build
```

## License

MIT. See [LICENSE](./LICENSE).
