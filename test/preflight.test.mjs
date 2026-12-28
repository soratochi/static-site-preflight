import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, "dist", "cli.js");

function fixture(run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "static-site-preflight-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function invoke(dir, args = []) {
  return spawnSync(process.execPath, [cli, dir, ...args], {
    encoding: "utf8",
    cwd: root,
  });
}

function write(dir, relative, contents = "x") {
  const file = path.join(dir, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

test("1. empty directory has no violations and reports zero files", () => {
  fixture((dir) => {
    const result = invoke(dir, ["--json"]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.totalFiles, 0);
    assert.equal(report.violations.length, 0);
  });
});

test("2. a file exactly at the configured size limit is allowed", () => {
  fixture((dir) => {
    write(dir, "exact.bin", "1234");
    const result = invoke(dir, ["--max-file-size", "4", "--json"]);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).violations.length, 0);
  });
});

test("3. a file one byte over the size limit is listed as a violation", () => {
  fixture((dir) => {
    write(dir, "too-large.bin", "12345");
    const result = invoke(dir, ["--max-file-size", "4", "--json"]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.ok(report.violations.some((violation) => violation.path === "too-large.bin"));
  });
});

test("4. exactly the configured file-count limit is allowed", () => {
  fixture((dir) => {
    write(dir, "a.txt");
    write(dir, "b.txt");
    const result = invoke(dir, ["--max-files", "2", "--json"]);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).totalFiles, 2);
  });
});

test("5. one file over the configured file-count limit is a violation", () => {
  fixture((dir) => {
    write(dir, "a.txt");
    write(dir, "b.txt");
    const result = invoke(dir, ["--max-files", "1", "--json"]);
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stdout).violations.some((v) => v.type === "max-files"));
  });
});

test("6. reaching 80 percent of the file-count limit warns without failing", () => {
  fixture((dir) => {
    for (let i = 0; i < 4; i += 1) write(dir, `${i}.txt`);
    const result = invoke(dir, ["--max-files", "5", "--json"]);
    assert.equal(result.status, 0);
    assert.ok(JSON.parse(result.stdout).warnings.some((warning) => warning.includes("80%")));
  });
});

test("7. .git contents are excluded by default", () => {
  fixture((dir) => {
    write(dir, ".git/config");
    write(dir, "index.html");
    const result = invoke(dir, ["--json"]);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).totalFiles, 1);
  });
});

test('8. --exclude "*.pmtiles" excludes matching files', () => {
  fixture((dir) => {
    write(dir, "tiles/map.pmtiles");
    write(dir, "tiles/readme.txt");
    const result = invoke(dir, ["--exclude", "*.pmtiles", "--json"]);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).totalFiles, 1);
    const recursive = invoke(dir, ["--exclude", "**/*.pmtiles", "--json"]);
    assert.equal(recursive.status, 0);
    assert.equal(JSON.parse(recursive.stdout).totalFiles, 1);
  });
});

test("9. symbolic links are counted but not followed and produce a warning", (t) => {
  fixture((dir) => {
    write(dir, "real/data.txt", "payload");
    try {
      symlinkSync(path.join(dir, "real"), path.join(dir, "linked-dir"), "dir");
    } catch (error) {
      // Windows without Developer Mode or admin rights cannot create symlinks.
      if (error.code === "EPERM") {
        t.skip("symlink creation not permitted on this system");
        return;
      }
      throw error;
    }
    const result = invoke(dir, ["--json"]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.totalFiles, 2);
    assert.ok(report.warnings.some((warning) => warning.includes("symbolic link")));
  });
});

test("10. catalog has the specified fields and path-sorted files", () => {
  fixture((dir) => {
    write(dir, "z.txt");
    write(dir, "a/b.txt");
    const catalogPath = path.join(os.tmpdir(), `catalog-${process.pid}-${Date.now()}.json`);
    try {
      const result = invoke(dir, ["--catalog", catalogPath]);
      assert.equal(result.status, 0, result.stderr);
      const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
      assert.deepEqual(Object.keys(catalog), ["generatedAt", "totalFiles", "totalBytes", "files"]);
      assert.deepEqual(catalog.files.map((file) => file.path), ["a/b.txt", "z.txt"]);
      assert.deepEqual(Object.keys(catalog.files[0]), ["path", "size", "mtime"]);
      assert.doesNotThrow(() => new Date(catalog.generatedAt).toISOString());
      assert.ok(Number.isFinite(Date.parse(catalog.files[0].mtime)));
    } finally {
      rmSync(catalogPath, { force: true });
    }
  });
});

test("11. an in-tree catalog output is not counted in the scan", () => {
  fixture((dir) => {
    write(dir, "index.html");
    const catalog = path.join(dir, "catalog.json");
    const result = invoke(dir, ["--catalog", catalog, "--json"]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.totalFiles, 1);
    assert.ok(report.messages.some((message) => message.includes("catalog output")));
    assert.equal(statSync(catalog).isFile(), true);
  });
});

test("12. a missing target directory exits with usage code 2", () => {
  fixture((dir) => {
    const missing = path.join(dir, "missing");
    const result = invoke(missing);
    assert.equal(result.status, 2);
  });
});

test("13. limit violations do not also produce 80 percent warnings", () => {
  fixture((dir) => {
    write(dir, "too-large.txt", "12345");
    write(dir, "other.txt", "x");
    const result = invoke(dir, ["--max-file-size", "4", "--max-files", "1", "--json"]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.ok(report.violations.some((violation) => violation.type === "max-file-size"));
    assert.ok(report.violations.some((violation) => violation.type === "max-files"));
    assert.ok(report.warnings.every((warning) => !warning.includes("80%")));
  });
});

test("14. extension summary uses singular and plural file labels", () => {
  fixture((dir) => {
    write(dir, "one.txt");
    const singular = invoke(dir);
    assert.match(singular.stdout, /\.txt: 1 file,/);
    write(dir, "two.txt");
    const plural = invoke(dir);
    assert.match(plural.stdout, /\.txt: 2 files,/);
  });
});

test("15. pages preset skips files that wrangler pages deploy does not upload", () => {
  fixture((dir) => {
    write(dir, "index.html");
    write(dir, "_headers", "/*\n  X-Frame-Options: DENY\n");
    write(dir, "_redirects", "/old /new 301\n");
    write(dir, "_routes.json");
    write(dir, "_worker.js");
    write(dir, "functions/api.js");
    write(dir, "node_modules/pkg/index.js");
    write(dir, "assets/.DS_Store");
    write(dir, ".git/config");
    write(dir, ".wrangler/state.json");
    write(dir, "docs/_headers");
    const result = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.platform, "pages");
    assert.equal(report.limits.maxFiles, 20000);
    assert.equal(report.totalFiles, 2);
    assert.ok(report.ignored.includes("functions/"));
    assert.ok(report.ignored.includes("node_modules/"));
    assert.ok(report.ignored.includes("assets/.DS_Store"));
  });
});

test("16. workers preset applies .assetsignore with gitignore semantics", () => {
  fixture((dir) => {
    write(dir, ".assetsignore", "# comment\n*.map\ndrafts/\n!keep.map\n/root-only.txt\n");
    write(dir, "index.html");
    write(dir, "app.js.map");
    write(dir, "keep.map");
    write(dir, "drafts/a.html");
    write(dir, "root-only.txt");
    write(dir, "nested/root-only.txt");
    write(dir, "_headers", "/*\n  X-Content-Type-Options: nosniff\n");
    write(dir, "_redirects", "/from /to 302\n");
    write(dir, ".git/config");
    const result = invoke(dir, ["--preset", "workers-paid", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.platform, "workers");
    assert.equal(report.limits.maxFiles, 100000);
    const catalogPaths = report.largestFiles.map((file) => file.path).sort();
    assert.deepEqual(catalogPaths, [".git/config", "index.html", "keep.map", "nested/root-only.txt"]);
    assert.ok(report.messages.some((message) => message.includes("Applied .assetsignore (4 patterns)")));
    assert.ok(report.messages.some((message) => message.includes("Wrangler 4.34.0")));
  });
});

test("17. workers preset fails on _worker.js without .assetsignore", () => {
  fixture((dir) => {
    write(dir, "index.html");
    write(dir, "_worker.js");
    const result = invoke(dir, ["--preset", "workers-free", "--json"]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.ok(report.violations.some((v) => v.type === "worker-js-asset" && v.path === "_worker.js"));
    write(dir, ".assetsignore", "_worker.js\n");
    const fixed = invoke(dir, ["--preset", "workers-free", "--json"]);
    assert.equal(fixed.status, 0);
    assert.equal(JSON.parse(fixed.stdout).totalFiles, 1);
  });
});

test("18. legacy presets keep v0.1 behavior and hint about .assetsignore", () => {
  fixture((dir) => {
    write(dir, ".assetsignore", "*.map\n");
    write(dir, "app.js.map");
    write(dir, "_headers");
    const result = invoke(dir, ["--json"]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.preset, "cloudflare-free");
    assert.equal(report.totalFiles, 3);
    assert.ok(report.messages.some((message) => message.includes("did not apply it")));
  });
});

test("19. an unknown preset exits with usage code 2", () => {
  fixture((dir) => {
    const result = invoke(dir, ["--preset", "unknown-host"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /workers-free/);
  });
});

test("20. --help and -h print full help to stdout and exit 0", () => {
  for (const flag of ["--help", "-h"]) {
    const result = spawnSync(process.execPath, [cli, flag], { encoding: "utf8", cwd: root });
    assert.equal(result.status, 0, flag);
    assert.match(result.stdout, /^Usage: static-site-preflight <dir> \[options\]/);
    assert.match(result.stdout, /--preset <name>/);
    assert.match(result.stdout, /Exit codes:/);
    assert.equal(result.stderr, "");
  }
  // --help wins even with a target and other options.
  fixture((dir) => {
    const result = invoke(dir, ["--json", "--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage:/);
  });
});

test("21. --version and -v print the package version and exit 0", () => {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  for (const flag of ["--version", "-v"]) {
    const result = spawnSync(process.execPath, [cli, flag], { encoding: "utf8", cwd: root });
    assert.equal(result.status, 0, flag);
    assert.equal(result.stdout, `${version}\n`);
  }
});

test("22. usage errors point to --help", () => {
  const result = spawnSync(process.execPath, [cli], { encoding: "utf8", cwd: root });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--help/);
});

test("23. --compare reports added, removed, and changed files against a previous catalog", () => {
  fixture((dir) => {
    const site = path.join(dir, "site");
    const previous = path.join(dir, "previous.json");
    write(site, "index.html", "1234");
    write(site, "app.js", "12345678");
    write(site, "old.css", "123");
    assert.equal(invoke(site, ["--catalog", previous]).status, 0);

    write(site, "app.js", "123456789012");
    write(site, "new.pmtiles", "123456");
    rmSync(path.join(site, "old.css"));
    const result = invoke(site, ["--compare", previous, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const { comparison } = JSON.parse(result.stdout);
    assert.deepEqual(comparison.previous.totalFiles, 3);
    assert.equal(comparison.previous.totalBytes, 15);
    assert.equal(comparison.totalFilesDelta, 0);
    assert.equal(comparison.totalBytesDelta, 7);
    assert.equal(comparison.totalBytesChangePercent, 46.67);
    assert.deepEqual(comparison.added, { count: 1, bytes: 6, files: [{ path: "new.pmtiles", size: 6 }] });
    assert.deepEqual(comparison.removed, { count: 1, bytes: 3, files: [{ path: "old.css", size: 3 }] });
    assert.deepEqual(comparison.changed, {
      count: 1,
      bytesDelta: 4,
      files: [{ path: "app.js", previousSize: 8, size: 12, delta: 4 }],
    });

    const human = invoke(site, ["--compare", previous]);
    assert.match(human.stdout, /Total size: 15 -> 22 bytes \(\+7, \+46\.67%\)/);
    assert.match(human.stdout, /app\.js - 8 -> 12 bytes \(\+4\)/);
    assert.match(human.stdout, /Removed: 1 file, -3 bytes/);
  });
});

test("24. --max-growth fails only when growth exceeds the limit", () => {
  fixture((dir) => {
    const site = path.join(dir, "site");
    const previous = path.join(dir, "previous.json");
    write(site, "a.bin", "1234567890");
    invoke(site, ["--catalog", previous]);
    write(site, "a.bin", "123456789012");

    assert.equal(invoke(site, ["--compare", previous, "--max-growth", "2"]).status, 0);
    assert.equal(invoke(site, ["--compare", previous, "--max-growth", "20%"]).status, 0);
    const bytes = invoke(site, ["--compare", previous, "--max-growth", "1", "--json"]);
    assert.equal(bytes.status, 1);
    assert.ok(JSON.parse(bytes.stdout).violations.some((v) => v.type === "max-growth" && v.unit === "bytes" && v.actual === 2));
    const percent = invoke(site, ["--compare", previous, "--max-growth", "19.9%"]);
    assert.equal(percent.status, 1);
    assert.match(percent.stdout, /grew by 20% since the previous build \(limit 19\.9%\)/);
  });
});

test("25. --compare and --catalog may point to the same file, and in-tree catalogs are not counted", () => {
  fixture((dir) => {
    write(dir, "index.html", "12");
    const catalog = path.join(dir, "catalog.json");
    assert.equal(invoke(dir, ["--catalog", catalog]).status, 0);
    write(dir, "extra.html", "123");
    const result = invoke(dir, ["--compare", catalog, "--catalog", catalog, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.totalFiles, 2);
    assert.equal(report.comparison.added.count, 1);
    assert.equal(JSON.parse(readFileSync(catalog, "utf8")).totalFiles, 2);
  });
});

test("26. invalid --compare input and --max-growth without --compare exit with code 2", () => {
  fixture((dir) => {
    write(dir, "index.html");
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, "{\"files\": [{\"path\": 1}]}");
    assert.equal(invoke(dir, ["--compare", path.join(dir, "missing.json")]).status, 2);
    assert.equal(invoke(dir, ["--compare", bad]).status, 2);
    assert.equal(invoke(dir, ["--max-growth", "10%"]).status, 2);
  });
});

test("27. valid _headers and _redirects pass under pages and workers presets", () => {
  fixture((dir) => {
    write(dir, "index.html");
    write(
      dir,
      "_headers",
      [
        "# security headers",
        "/*",
        "  X-Frame-Options: DENY",
        "  ! Server",
        "/assets/*",
        "  Cache-Control: public, max-age=31536000",
      ].join("\n"),
    );
    write(
      dir,
      "_redirects",
      [
        "# redirects",
        "/old /new 301",
        "/proxy /api/v1 200",
        "/blog/* /news/:splat 302 # inline comment",
      ].join("\n"),
    );
    for (const preset of ["pages-free", "workers-free"]) {
      const result = invoke(dir, ["--preset", preset, "--json"]);
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.config, {
        headers: { rules: 2, invalid: [] },
        redirects: { staticRules: 2, dynamicRules: 1, invalid: [] },
      });
      assert.ok(report.messages.some((m) => m.includes("Validated _headers (2 rules)")));
      assert.ok(report.messages.some((m) => m.includes("Validated _redirects (2 static, 1 dynamic)")));
    }
  });
});

test("28. invalid _headers rules and limits fail with exit code 1", () => {
  fixture((dir) => {
    write(dir, "index.html");
    write(
      dir,
      "_headers",
      [
        "X-Orphan: 1",
        "/empty",
        "/a/*/b/*",
        "/*",
        "  X-Ok: 1",
        "  bad-line-without-colon",
        `  X-Long: ${"a".repeat(2000)}`,
      ].join("\n"),
    );
    const result = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    const issues = report.violations.filter((v) => v.type === "headers-invalid");
    assert.equal(issues.length, 5);

    const tooMany = Array.from({ length: 101 }, (_, i) => `/p${i}\n  X-Test: 1`).join("\n");
    write(dir, "_headers", tooMany);
    const overLimit = invoke(dir, ["--preset", "workers-free"]);
    assert.equal(overLimit.status, 1);
    assert.match(overLimit.stdout, /Maximum number of header rules supported is 100/);
  });
});

test("29. invalid _redirects rules and limits fail with exit code 1", () => {
  fixture((dir) => {
    write(dir, "index.html");
    write(
      dir,
      "_redirects",
      [
        "/only-one-token",
        "/a /b 418",
        "/proxy https://example.com/api 200",
        "/dup /one 301",
        "/dup /two 301",
        "/blog/* /blog/index.html 301",
      ].join("\n"),
    );
    const result = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    const issues = report.violations.filter((v) => v.type === "redirects-invalid");
    assert.equal(issues.length, 5);

    const tooManyDynamic = Array.from({ length: 101 }, (_, i) => `/d${i}/* /target/:splat 302`).join("\n");
    write(dir, "_redirects", tooManyDynamic);
    const overLimit = invoke(dir, ["--preset", "workers-free"]);
    assert.equal(overLimit.status, 1);
    assert.match(overLimit.stdout, /Maximum number of dynamic redirect rules supported is 100/);
  });
});

test("30. config line length limits are enforced independently", () => {
  fixture((dir) => {
    write(dir, "_headers", `/*\n  X-Long: ${"a".repeat(1990)}`);
    const validHeader = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(validHeader.status, 0, validHeader.stderr);
    assert.deepEqual(JSON.parse(validHeader.stdout).config.headers.invalid, []);

    write(dir, "_redirects", `/${"a".repeat(991)} /to 301`);
    const validRedirect = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(validRedirect.status, 0, validRedirect.stderr);
    assert.deepEqual(JSON.parse(validRedirect.stdout).config.redirects.invalid, []);

    write(dir, "_redirects", `/${"a".repeat(992)} /to 301`);
    const longRedirect = invoke(dir, ["--preset", "pages-free", "--json"]);
    assert.equal(longRedirect.status, 1);
    const report = JSON.parse(longRedirect.stdout);
    assert.deepEqual(report.config.headers.invalid, []);
    assert.equal(report.config.redirects.invalid.length, 1);
    assert.match(report.config.redirects.invalid[0].message, /maximum length of 1000 characters/);
  });
});

test("31. generic preset does not validate _headers or _redirects and prints a hint", () => {
  fixture((dir) => {
    write(dir, "_headers", "not-a-valid-header");
    write(dir, "_redirects", "broken");
    const result = invoke(dir, ["--json"]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.config, undefined);
    assert.ok(report.messages.some((m) => m.includes("Found _headers and _redirects but did not validate them")));
  });
});

test("32. netlify, vercel, and github-pages presets expose their platform limits", () => {
  fixture((dir) => {
    write(dir, "index.html", "hello");
    const netlify = JSON.parse(invoke(dir, ["--preset", "netlify", "--json"]).stdout);
    assert.deepEqual(netlify.limits, { maxFileSize: null, maxFiles: null, maxFilesPerDir: 54000 });

    const hobby = JSON.parse(invoke(dir, ["--preset", "vercel-hobby", "--json"]).stdout);
    assert.deepEqual(hobby.limits, { maxFileSize: null, maxFiles: 15000, maxTotalSize: 100_000_000 });

    const pro = JSON.parse(invoke(dir, ["--preset", "vercel-pro", "--json"]).stdout);
    assert.deepEqual(pro.limits, { maxFileSize: null, maxFiles: 15000, maxTotalSize: 1_000_000_000 });

    const gh = JSON.parse(invoke(dir, ["--preset", "github-pages", "--json"]).stdout);
    assert.deepEqual(gh.limits, { maxFileSize: 100_000_000, maxFiles: null, maxTotalSize: 1_000_000_000 });
  });
});

test("33. --max-total-size enforces total site size and warns at 80%", () => {
  fixture((dir) => {
    write(dir, "a.bin", "1234");
    write(dir, "b.bin", "1234");
    const warn = invoke(dir, ["--preset", "github-pages", "--max-total-size", "10", "--json"]);
    assert.equal(warn.status, 0);
    assert.ok(JSON.parse(warn.stdout).warnings.some((w) => w.includes("Total size is at least 80%")));

    const fail = invoke(dir, ["--preset", "vercel-hobby", "--max-total-size", "7"]);
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /total size 8 bytes exceeds limit 7 bytes/);

    const unit = invoke(dir, ["--max-total-size", "1KB", "--json"]);
    assert.equal(JSON.parse(unit.stdout).limits.maxTotalSize, 1000);
  });
});

test("34. --max-files-per-dir enforces per-directory file count (Netlify)", () => {
  fixture((dir) => {
    write(dir, "a.txt");
    write(dir, "sub/1.txt");
    write(dir, "sub/2.txt");
    write(dir, "sub/3.txt");
    const ok = invoke(dir, ["--preset", "netlify", "--max-files-per-dir", "3", "--json"]);
    assert.equal(ok.status, 0);
    const fail = invoke(dir, ["--preset", "netlify", "--max-files-per-dir", "2"]);
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /directory "sub" has 3 files \(limit 2\)/);
  });
});

test("35. unknown short options are rejected while a lone dash remains a target", () => {
  fixture((dir) => {
    const afterTarget = invoke(dir, ["-j"]);
    assert.equal(afterTarget.status, 2);
    assert.match(afterTarget.stderr, /Unknown option: -j/);
    assert.match(afterTarget.stderr, /--help/);

    const beforeTarget = spawnSync(process.execPath, [cli, "-j", dir], { encoding: "utf8", cwd: root });
    assert.equal(beforeTarget.status, 2);
    assert.match(beforeTarget.stderr, /Unknown option: -j/);
    assert.match(beforeTarget.stderr, /--help/);

    write(dir, "-");
    const loneDash = spawnSync(process.execPath, [cli, "-"], { encoding: "utf8", cwd: dir });
    assert.equal(loneDash.status, 2);
    assert.match(loneDash.stderr, /Target is not a directory: -/);
    assert.doesNotMatch(loneDash.stderr, /Unknown option/);
  });
});

test("--option=value accepts inline values and preserves = inside values", () => {
  fixture((dir) => {
    const site = path.join(dir, "site");
    const catalog = path.join(dir, "catalog=1.json");
    write(site, "a=b.txt", "1234");
    write(site, "keep.txt", "12");
    write(site, "extra.txt", "123");

    const excluded = invoke(site, [
      "--preset=pages-free",
      "--max-file-size=4",
      "--max-files=5",
      "--max-total-size=10",
      "--max-files-per-dir=5",
      "--exclude=a=b.txt",
      `--catalog=${catalog}`,
      "--top=1",
      "--json",
    ]);
    assert.equal(excluded.status, 0, excluded.stderr);
    const report = JSON.parse(excluded.stdout);
    assert.equal(report.preset, "pages-free");
    assert.equal(report.limits.maxFileSize, 4);
    assert.equal(report.limits.maxFiles, 5);
    assert.equal(report.limits.maxTotalSize, 10);
    assert.equal(report.limits.maxFilesPerDir, 5);
    assert.equal(report.totalFiles, 2);
    assert.equal(report.largestFiles.length, 1);

    const compared = invoke(site, [
      "--exclude=a=b.txt",
      `--compare=${catalog}`,
      "--max-growth=10%",
      "--json",
    ]);
    assert.equal(compared.status, 0, compared.stderr);
    assert.equal(JSON.parse(compared.stdout).comparison.totalBytesDelta, 0);
  });
});

test("empty option values and values on flag options exit with code 2", () => {
  fixture((dir) => {
    write(dir, "index.html", "ok");
    const cases = [
      ["--preset="],
      ["--max-file-size="],
      ["--max-files="],
      ["--max-total-size="],
      ["--max-files-per-dir="],
      ["--exclude="],
      ["--catalog="],
      ["--compare="],
      ["--max-growth="],
      ["--top="],
      ["--preset", ""],
      ["--exclude", ""],
      ["--catalog", ""],
      ["--compare", ""],
      ["--json=true"],
      ["--json=false"],
      ["--json="],
      ["--help=x"],
      ["--version=x"],
      ["-p=pages-free"],
    ];
    for (const args of cases) {
      const result = invoke(dir, args);
      assert.equal(result.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${result.status}`);
    }
  });
});

test("_headers and _redirects enforce raw line length including leading and trailing spaces", () => {
  fixture((dir) => {
    // Raw length 2000 (2 leading spaces + "X-Long: " + 1990 "a") passes.
    write(dir, "_headers", `/*\n  X-Long: ${"a".repeat(1990)}`);
    const headerExact = invoke(dir, ["--preset=pages-free", "--json"]);
    assert.equal(headerExact.status, 0, headerExact.stderr);

    // Raw length 2001 (trimmed 1999) fails.
    write(dir, "_headers", `/*\n  X-Ok: 1\n  X-Long: ${"a".repeat(1991)}`);
    const headerOver = invoke(dir, ["--preset=pages-free", "--json"]);
    assert.equal(headerOver.status, 1);
    const headerOverIssues = JSON.parse(headerOver.stdout).config.headers.invalid;
    assert.equal(headerOverIssues.length, 1);
    assert.match(headerOverIssues[0].message, /maximum length of 2000 characters/);

    // Trailing spaces also count toward the 2,000-character limit.
    write(dir, "_headers", `/*\n  X-Ok: 1\nX-Long: ${"a".repeat(1990)}   `);
    const headerTrailing = invoke(dir, ["--preset=pages-free", "--json"]);
    assert.equal(headerTrailing.status, 1);
    const headerTrailingIssues = JSON.parse(headerTrailing.stdout).config.headers.invalid;
    assert.equal(headerTrailingIssues.length, 1);
    assert.match(headerTrailingIssues[0].message, /maximum length of 2000 characters/);

    write(dir, "_headers", "/*\n  X-Ok: 1");
    // Raw length 1000 (2 leading spaces + "/" + 989 "a" + " /to 301") passes.
    write(dir, "_redirects", `  /${"a".repeat(989)} /to 301`);
    const redirectExact = invoke(dir, ["--preset=pages-free", "--json"]);
    assert.equal(redirectExact.status, 0, redirectExact.stderr);

    // Raw length 1001 (trimmed 999) fails.
    write(dir, "_redirects", `  /${"a".repeat(990)} /to 301`);
    const redirectOver = invoke(dir, ["--preset=pages-free", "--json"]);
    assert.equal(redirectOver.status, 1);
    assert.equal(JSON.parse(redirectOver.stdout).config.redirects.invalid.length, 1);
  });
});

test("Workers built-in ignores cannot be re-included by .assetsignore negation", () => {
  fixture((dir) => {
    write(dir, ".assetsignore", "!.assetsignore\n!_headers\n!_redirects\n!/*\n");
    write(dir, "_headers", "/*\n  X-Frame-Options: DENY\n");
    write(dir, "_redirects", "/old /new 301\n");
    write(dir, "index.html", "hello");
    const result = invoke(dir, ["--preset=workers-free", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.totalFiles, 1);
    assert.deepEqual(report.largestFiles.map((file) => file.path), ["index.html"]);
    assert.ok(report.ignored.includes(".assetsignore"));
    assert.ok(report.ignored.includes("_headers"));
    assert.ok(report.ignored.includes("_redirects"));
  });
});

test("--max-growth compares unrounded percentages and handles empty or zero-byte previous builds", () => {
  fixture((dir) => {
    const site = path.join(dir, "site");
    const prev = path.join(dir, "prev.json");

    // 100,000 -> 110,004 is 10.004% (rounds to 10%), must fail --max-growth 10%.
    write(site, "a.bin", Buffer.alloc(100_000));
    assert.equal(invoke(site, ["--catalog", prev]).status, 0);
    write(site, "a.bin", Buffer.alloc(110_004));
    const borderline = invoke(site, ["--compare", prev, "--max-growth=10%", "--json"]);
    assert.equal(borderline.status, 1);
    const borderlineReport = JSON.parse(borderline.stdout);
    assert.equal(borderlineReport.comparison.totalBytesChangePercent, 10);
    const violation = borderlineReport.violations.find((v) => v.type === "max-growth");
    assert.ok(violation);
    assert.ok(violation.actual > 10);

    // 100,000 -> 100,001 is 0.001% (rounds to 0%), must fail --max-growth 0%.
    write(site, "a.bin", Buffer.alloc(100_001));
    const zeroLimit = invoke(site, ["--compare", prev, "--max-growth=0%", "--json"]);
    assert.equal(zeroLimit.status, 1);

    // Previous build with 0 files and 0 bytes.
    const emptyPrev = path.join(dir, "empty-prev.json");
    const emptySite = path.join(dir, "empty-site");
    mkdirSync(emptySite, { recursive: true });
    assert.equal(invoke(emptySite, ["--catalog", emptyPrev]).status, 0);

    const stillEmpty = invoke(emptySite, ["--compare", emptyPrev, "--max-growth=10%", "--json"]);
    assert.equal(stillEmpty.status, 0);
    assert.equal(JSON.parse(stillEmpty.stdout).comparison.totalBytesChangePercent, null);
    assert.equal(JSON.parse(stillEmpty.stdout).warnings.length, 0);

    const grewFromEmpty = invoke(site, ["--compare", emptyPrev, "--max-growth=10%", "--json"]);
    assert.equal(grewFromEmpty.status, 0);
    assert.equal(JSON.parse(grewFromEmpty.stdout).comparison.totalBytesChangePercent, null);
    assert.ok(JSON.parse(grewFromEmpty.stdout).warnings.some((w) => w.includes("--max-growth")));

    // Previous build with a 0-byte file only.
    const zeroByteSite = path.join(dir, "zero-byte-site");
    const zeroBytePrev = path.join(dir, "zero-byte-prev.json");
    write(zeroByteSite, ".nojekyll", "");
    assert.equal(invoke(zeroByteSite, ["--catalog", zeroBytePrev]).status, 0);
    const grewFromZeroByte = invoke(site, ["--compare", zeroBytePrev, "--max-growth=10%", "--json"]);
    assert.equal(grewFromZeroByte.status, 0);
    assert.equal(JSON.parse(grewFromZeroByte.stdout).comparison.totalBytesChangePercent, null);
    assert.ok(JSON.parse(grewFromZeroByte.stdout).warnings.some((w) => w.includes("--max-growth")));
  });
});
