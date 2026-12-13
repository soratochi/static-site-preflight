#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

type Platform = "generic" | "pages" | "workers";

const presets = {
  "cloudflare-free": { platform: "generic", maxFiles: 20_000 },
  "cloudflare-paid": { platform: "generic", maxFiles: 100_000 },
  "pages-free": { platform: "pages", maxFiles: 20_000 },
  "pages-paid": { platform: "pages", maxFiles: 100_000 },
  "workers-free": { platform: "workers", maxFiles: 20_000 },
  "workers-paid": { platform: "workers", maxFiles: 100_000 },
} as const satisfies Record<string, { platform: Platform; maxFiles: number }>;

type Preset = keyof typeof presets;

const paidNotes: Partial<Record<Preset, string>> = {
  "pages-paid": "The 100,000-file limit requires PAGES_WRANGLER_MAJOR_VERSION=4 in your Pages project settings.",
  "workers-paid": "The 100,000-file limit requires a Workers Paid plan and Wrangler 4.34.0 or later.",
};

// Mirrors the IGNORE_LIST used by `wrangler pages deploy` (minimatch, matched against the relative path).
const pagesRootIgnores = new Set(["_worker.js", "_redirects", "_headers", "_routes.json", "functions", ".wrangler"]);
const pagesAnyDepthIgnores = new Set([".DS_Store", "node_modules", ".git"]);

// Wrangler always skips these root files for Workers static assets before applying .assetsignore.
const workersBuiltInIgnores = ["/.assetsignore", "/_redirects", "/_headers"];

interface IgnoreRule {
  expression: RegExp;
  negate: boolean;
  directoryOnly: boolean;
}

type PlatformFilter = (relativePath: string, isDirectory: boolean) => boolean;

interface Options {
  target: string;
  preset: Preset;
  maxFileSize?: number;
  maxFiles?: number;
  excludes: string[];
  catalog?: string;
  json: boolean;
  top: number;
}

interface ScannedFile {
  path: string;
  size: number;
  mtime: string;
  symbolicLink: boolean;
}

interface Violation {
  type: "max-file-size" | "max-files" | "worker-js-asset";
  path?: string;
  size?: number;
  limit?: number;
  actual?: number;
}

const MiB = 1024 * 1024;
const exitUsage = 2;

function usage(message: string): never {
  process.stderr.write(`${message}\nUsage: static-site-preflight <dir> [options]\nRun "static-site-preflight --help" for details.\n`);
  process.exit(exitUsage);
}

const helpText = `Usage: static-site-preflight <dir> [options]

Check a static build directory against hosting limits (per-file size and
file count) before deploying.

Options:
  --preset <name>          Limits and upload rules to apply (default: cloudflare-free)
                             pages-free, pages-paid       Cloudflare Pages
                             workers-free, workers-paid   Cloudflare Workers static assets
                             cloudflare-free, cloudflare-paid   generic (v0.1 behavior)
  --max-file-size <bytes|25MiB>  Override the per-file size limit
  --max-files <n>          Override the file count limit
  --exclude <glob>         Exclude matching files (repeatable; supports * and **)
  --catalog <path>         Write a JSON list of all scanned files
  --json                   Print only the JSON result to stdout
  --top <n>                Number of largest files to show (default: 10)
  -h, --help               Show this help
  -v, --version            Show the version

Exit codes:
  0  no limit violations
  1  one or more limit violations
  2  invalid arguments or target error

Docs: https://github.com/soratochi/static-site-preflight#readme
`;

function readVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return manifest.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function parseInteger(value: string, option: string, allowZero = false): number {
  if (!/^\d+$/.test(value)) usage(`${option} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || (allowZero ? parsed < 0 : parsed < 1)) {
    usage(`${option} is outside the supported range.`);
  }
  return parsed;
}

function parseFileSize(value: string): number {
  if (value === "25MiB") return 25 * MiB;
  return parseInteger(value, "--max-file-size", true);
}

function parseArgs(args: string[]): Options {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(helpText);
    process.exit(0);
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${readVersion()}\n`);
    process.exit(0);
  }
  const positional: string[] = [];
  const excludes: string[] = [];
  let preset: Preset = "cloudflare-free";
  let maxFileSize: number | undefined;
  let maxFiles: number | undefined;
  let catalog: string | undefined;
  let json = false;
  let top = 10;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = (name: string): string => {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) usage(`${name} requires a value.`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--preset": {
        const selected = value(arg);
        if (!Object.hasOwn(presets, selected)) {
          usage(`Unsupported preset: ${selected}. Use one of: ${Object.keys(presets).join(", ")}`);
        }
        preset = selected as Preset;
        break;
      }
      case "--max-file-size":
        maxFileSize = parseFileSize(value(arg));
        break;
      case "--max-files":
        maxFiles = parseInteger(value(arg), arg);
        break;
      case "--exclude":
        excludes.push(value(arg));
        break;
      case "--catalog":
        catalog = value(arg);
        break;
      case "--top":
        top = parseInteger(value(arg), arg, true);
        break;
      case "--json":
        json = true;
        break;
      default:
        if (arg.startsWith("--")) usage(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }

  if (positional.length !== 1) usage("Provide exactly one target directory.");
  return { target: positional[0]!, preset, maxFileSize, maxFiles, excludes, catalog, json, top };
}

function globRegex(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function isExcluded(relativePath: string, patterns: string[]): boolean {
  const basename = path.posix.basename(relativePath);
  return patterns.some((pattern) => {
    const expression = globRegex(pattern);
    return pattern.includes("/")
      ? expression.test(relativePath)
      : expression.test(basename);
  });
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function ignoreGlobSource(pattern: string): string {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\" && index + 1 < pattern.length) {
      index += 1;
      source += pattern[index]!.replace(/[|\\{}()[\]^$+?.*]/g, "\\$&");
    } else if (char === "*") {
      if (pattern[index + 1] === "*") {
        const atSegmentStart = index === 0 || pattern[index - 1] === "/";
        const next = pattern[index + 2];
        if (atSegmentStart && next === "/") {
          source += "(?:.*/)?";
          index += 2;
          continue;
        }
        if (atSegmentStart && next === undefined) {
          source += ".*";
          index += 1;
          continue;
        }
        index += 1;
      }
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      const end = pattern.indexOf("]", index + 2);
      if (end === -1) {
        source += "\\[";
      } else {
        let body = pattern.slice(index + 1, end);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        source += `[${body.replace(/\\/g, "\\\\")}]`;
        index = end;
      }
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return source;
}

/** Compiles .gitignore-style lines (the syntax Wrangler uses for .assetsignore). */
function parseIgnoreRules(lines: string[]): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of lines) {
    let line = rawLine.replace(/(^|[^\\])\s+$/, "$1");
    if (line === "" || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    let directoryOnly = false;
    if (line.endsWith("/")) {
      directoryOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const body = ignoreGlobSource(line);
    rules.push({
      expression: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`),
      negate,
      directoryOnly,
    });
  }
  return rules;
}

function ignoredByRules(rules: IgnoreRule[], relativePath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    if (rule.negate ? ignored : !ignored) {
      if (rule.expression.test(relativePath)) ignored = !rule.negate;
    }
  }
  return ignored;
}

function pagesIgnored(relativePath: string): boolean {
  if (pagesRootIgnores.has(relativePath)) return true;
  const segments = relativePath.split("/");
  const name = segments.pop()!;
  // minimatch's `**` does not cross dot-directories by default.
  return pagesAnyDepthIgnores.has(name) && segments.every((segment) => !segment.startsWith("."));
}

function readAssetsIgnore(target: string): string[] | undefined {
  let contents: Buffer;
  try {
    contents = readFileSync(path.join(target, ".assetsignore"));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
  } catch {
    usage(".assetsignore must be UTF-8 encoded.");
  }
  if (text.includes("\0")) usage(".assetsignore must not contain null characters.");
  return text.split(/\r?\n/);
}

function scan(
  directory: string,
  excluded: string[],
  platformFilter: PlatformFilter,
  platformIgnored: string[],
  catalogAbsolute?: string,
): ScannedFile[] {
  const files: ScannedFile[] = [];
  const walk = (current: string, relativeDirectory: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolutePath = path.join(current, entry.name);
      const info = lstatSync(absolutePath);
      if (platformFilter(relativePath, info.isDirectory())) {
        platformIgnored.push(info.isDirectory() ? `${relativePath}/` : relativePath);
        continue;
      }
      if (isExcluded(relativePath, excluded)) continue;
      if (catalogAbsolute && path.resolve(absolutePath) === catalogAbsolute) continue;

      if (info.isSymbolicLink()) {
        files.push({
          path: relativePath,
          size: info.size,
          mtime: info.mtime.toISOString(),
          symbolicLink: true,
        });
      } else if (info.isDirectory()) {
        walk(absolutePath, relativePath);
      } else if (info.isFile()) {
        files.push({
          path: relativePath,
          size: info.size,
          mtime: info.mtime.toISOString(),
          symbolicLink: false,
        });
      }
    }
  };
  walk(directory, "");
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const target = path.resolve(options.target);
  let targetInfo;
  try {
    targetInfo = lstatSync(target);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      usage(`Target directory does not exist: ${options.target}`);
    }
    usage(`Could not access target directory ${options.target}: ${detail}`);
  }
  if (!targetInfo.isDirectory()) usage(`Target is not a directory: ${options.target}`);

  const { platform } = presets[options.preset];
  const maxFileSize = options.maxFileSize ?? 25 * MiB;
  const maxFiles = options.maxFiles ?? presets[options.preset].maxFiles;
  const catalogAbsolute = options.catalog ? path.resolve(options.catalog) : undefined;
  const catalogInsideTarget = catalogAbsolute !== undefined && isWithin(target, catalogAbsolute);

  const messages: string[] = [];
  let assetsIgnore: string[] | undefined;
  try {
    assetsIgnore = readAssetsIgnore(target);
  } catch (error) {
    usage(`Could not read .assetsignore: ${error instanceof Error ? error.message : String(error)}`);
  }
  let platformFilter: PlatformFilter;
  if (platform === "pages") {
    platformFilter = (relativePath) => pagesIgnored(relativePath);
  } else if (platform === "workers") {
    const rules = parseIgnoreRules([...workersBuiltInIgnores, ...(assetsIgnore ?? [])]);
    platformFilter = (relativePath, isDirectory) => ignoredByRules(rules, relativePath, isDirectory);
    if (assetsIgnore) {
      messages.push(`Applied .assetsignore (${parseIgnoreRules(assetsIgnore).length} patterns).`);
    }
  } else {
    platformFilter = (relativePath) => relativePath === ".git";
    if (assetsIgnore) {
      messages.push("Found .assetsignore but did not apply it; use --preset workers-free or workers-paid to apply it.");
    }
  }
  const paidNote = paidNotes[options.preset];
  if (paidNote && options.maxFiles === undefined) messages.push(paidNote);

  const platformIgnored: string[] = [];
  let files: ScannedFile[];
  try {
    files = scan(target, options.excludes, platformFilter, platformIgnored, catalogInsideTarget ? catalogAbsolute : undefined);
  } catch (error) {
    usage(`Could not scan target: ${error instanceof Error ? error.message : String(error)}`);
  }
  platformIgnored.sort();

  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  const largestFiles = [...files]
    .sort((left, right) => right.size - left.size || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .slice(0, options.top);
  const extensionTotals = new Map<string, { count: number; size: number }>();
  for (const file of files) {
    const extension = path.posix.extname(file.path).toLowerCase() || "(no extension)";
    const value = extensionTotals.get(extension) ?? { count: 0, size: 0 };
    value.count += 1;
    value.size += file.size;
    extensionTotals.set(extension, value);
  }
  const extensions = [...extensionTotals.entries()]
    .map(([extension, value]) => ({ extension, ...value }))
    .sort((left, right) => right.size - left.size || (left.extension < right.extension ? -1 : left.extension > right.extension ? 1 : 0));

  const violations: Violation[] = files
    .filter((file) => file.size > maxFileSize)
    .map((file) => ({
      type: "max-file-size",
      path: file.path,
      size: file.size,
      limit: maxFileSize,
      actual: file.size,
    }));
  if (files.length > maxFiles) {
    violations.push({
      type: "max-files",
      limit: maxFiles,
      actual: files.length,
    });
  }
  if (platform === "workers" && assetsIgnore === undefined) {
    // Wrangler refuses to upload anything starting with `_worker.js` when no .assetsignore exists.
    for (const file of files.filter((entry) => entry.path.startsWith("_worker.js"))) {
      violations.push({ type: "worker-js-asset", path: file.path });
    }
  }

  const warnings: string[] = [];
  if (files.length <= maxFiles && files.length >= maxFiles * 0.8) {
    warnings.push(`File count is at least 80% of the limit (${files.length}/${maxFiles}).`);
  }
  const largestFile = files.reduce<ScannedFile | undefined>(
    (largest, file) => largest === undefined || file.size > largest.size ? file : largest,
    undefined,
  );
  if (largestFile && largestFile.size <= maxFileSize && largestFile.size >= maxFileSize * 0.8) {
    warnings.push(`Largest file is at least 80% of the limit (${largestFile.path}: ${largestFile.size}/${maxFileSize} bytes).`);
  }
  for (const file of files.filter((entry) => entry.symbolicLink)) {
    warnings.push(`symbolic link counted without following: ${file.path}`);
  }

  if (catalogInsideTarget) {
    messages.push(`Excluded catalog output from scan: ${path.relative(target, catalogAbsolute!).split(path.sep).join("/") || path.basename(catalogAbsolute!)}`);
  }
  if (platform !== "generic" && platformIgnored.length > 0) {
    const label = platform === "pages" ? "Pages" : "Workers";
    const shown = platformIgnored.slice(0, 5).join(", ");
    const more = platformIgnored.length > 5 ? `, and ${platformIgnored.length - 5} more` : "";
    messages.push(`Not uploaded by ${label} rules: ${shown}${more}`);
  }
  const report = {
    preset: options.preset,
    platform,
    limits: { maxFileSize, maxFiles },
    totalFiles: files.length,
    totalBytes,
    largestFiles: largestFiles.map(({ path: filePath, size }) => ({ path: filePath, size })),
    extensions,
    violations,
    warnings,
    messages,
    ignored: platform === "generic" ? [] : platformIgnored,
  };

  if (options.catalog) {
    const catalog = {
      generatedAt: new Date().toISOString(),
      totalFiles: files.length,
      totalBytes,
      files: files.map(({ path: filePath, size, mtime }) => ({ path: filePath, size, mtime })),
    };
    try {
      mkdirSync(path.dirname(catalogAbsolute!), { recursive: true });
      writeFileSync(catalogAbsolute!, `${JSON.stringify(catalog, null, 2)}\n`);
    } catch (error) {
      usage(`Could not write catalog: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    printHuman(report, messages, warnings, violations, largestFiles, extensions);
  }
  process.exitCode = violations.length > 0 ? 1 : 0;
}

function printHuman(
  report: {
    totalFiles: number;
    totalBytes: number;
    limits: { maxFiles: number; maxFileSize: number };
  },
  messages: string[],
  warnings: string[],
  violations: Violation[],
  largestFiles: ScannedFile[],
  extensions: { extension: string; count: number; size: number }[],
): void {
  process.stdout.write(`Files: ${report.totalFiles} / ${report.limits.maxFiles}\n`);
  process.stdout.write(`Total size: ${report.totalBytes} bytes\n`);
  process.stdout.write("Largest files:\n");
  if (largestFiles.length === 0) process.stdout.write("  (none)\n");
  for (const file of largestFiles) process.stdout.write(`  ${file.path} - ${file.size} bytes\n`);
  process.stdout.write("Extensions:\n");
  if (extensions.length === 0) process.stdout.write("  (none)\n");
  for (const item of extensions) {
    const fileLabel = item.count === 1 ? "file" : "files";
    process.stdout.write(`  ${item.extension}: ${item.count} ${fileLabel}, ${item.size} bytes\n`);
  }
  for (const message of messages) process.stdout.write(`Note: ${message}\n`);
  for (const warning of warnings) process.stdout.write(`Warning: ${warning}\n`);
  for (const violation of violations) {
    if (violation.type === "max-file-size") {
      process.stdout.write(`Error: ${violation.path} is ${violation.size} bytes (limit ${violation.limit}).\n`);
    } else if (violation.type === "worker-js-asset") {
      process.stdout.write(
        `Error: ${violation.path} would be uploaded as a public asset. Wrangler refuses this unless an .assetsignore file exists; add "_worker.js" to .assetsignore or remove it.\n`,
      );
    } else {
      process.stdout.write(`Error: file count ${violation.actual} exceeds limit ${violation.limit}.\n`);
    }
  }
  if (violations.length === 0) process.stdout.write("Preflight passed.\n");
}

main();
