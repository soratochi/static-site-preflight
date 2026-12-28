#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

type Platform = "generic" | "pages" | "workers" | "netlify" | "vercel" | "github-pages";

interface PresetConfig {
  platform: Platform;
  maxFileSize?: number;
  maxFiles?: number;
  maxTotalSize?: number;
  maxFilesPerDir?: number;
}

const MiB = 1024 * 1024;
const MB = 1000 * 1000;
const GB = 1000 * 1000 * 1000;

const presets = {
  "cloudflare-free": { platform: "generic", maxFileSize: 25 * MiB, maxFiles: 20_000 },
  "cloudflare-paid": { platform: "generic", maxFileSize: 25 * MiB, maxFiles: 100_000 },
  "pages-free": { platform: "pages", maxFileSize: 25 * MiB, maxFiles: 20_000 },
  "pages-paid": { platform: "pages", maxFileSize: 25 * MiB, maxFiles: 100_000 },
  "workers-free": { platform: "workers", maxFileSize: 25 * MiB, maxFiles: 20_000 },
  "workers-paid": { platform: "workers", maxFileSize: 25 * MiB, maxFiles: 100_000 },
  "netlify": { platform: "netlify", maxFilesPerDir: 54_000 },
  "vercel-hobby": { platform: "vercel", maxFiles: 15_000, maxTotalSize: 100 * MB },
  "vercel-pro": { platform: "vercel", maxFiles: 15_000, maxTotalSize: 1 * GB },
  "github-pages": { platform: "github-pages", maxFileSize: 100 * MB, maxTotalSize: 1 * GB },
} as const satisfies Record<string, PresetConfig>;

type Preset = keyof typeof presets;

const presetNotes: Partial<Record<Preset, string>> = {
  "pages-paid": "The 100,000-file limit requires PAGES_WRANGLER_MAJOR_VERSION=4 in your Pages project settings.",
  "workers-paid": "The 100,000-file limit requires a Workers Paid plan and Wrangler 4.34.0 or later.",
  "vercel-hobby": "The 15,000-file and 100 MB limits apply to CLI source uploads (can be bypassed for file count with --archive=tgz).",
  "vercel-pro": "The 15,000-file and 1 GB limits apply to CLI source uploads (can be bypassed for file count with --archive=tgz).",
  "github-pages": "The 100 MB per-file limit applies when pushing via Git (GitHub warns above 50 MB). Published sites are limited to 1 GB.",
};

// Mirrors the IGNORE_LIST used by `wrangler pages deploy` (minimatch, matched against the relative path).
const pagesRootIgnores = new Set(["_worker.js", "_redirects", "_headers", "_routes.json", "functions", ".wrangler"]);
const pagesAnyDepthIgnores = new Set([".DS_Store", "node_modules", ".git"]);

// Wrangler always skips these root files for Workers static assets before applying .assetsignore.
const workersBuiltInIgnores = new Set([".assetsignore", "_redirects", "_headers"]);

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
  maxTotalSize?: number;
  maxFilesPerDir?: number;
  excludes: string[];
  catalog?: string;
  compare?: string;
  maxGrowth?: GrowthLimit;
  json: boolean;
  top: number;
}

interface ScannedFile {
  path: string;
  size: number;
  mtime: string;
  symbolicLink: boolean;
}

interface ConfigIssue {
  line?: number;
  message: string;
}

interface Violation {
  type: "max-file-size" | "max-files" | "max-total-size" | "max-files-per-dir" | "worker-js-asset" | "max-growth" | "headers-invalid" | "redirects-invalid";
  path?: string;
  size?: number;
  limit?: number;
  actual?: number;
  unit?: "bytes" | "percent";
  line?: number;
  message?: string;
}

interface GrowthLimit {
  value: number;
  unit: "bytes" | "percent";
}

interface CatalogEntry {
  path: string;
  size: number;
}

interface PreviousCatalog {
  generatedAt: string | null;
  files: CatalogEntry[];
}

const exitUsage = 2;
const maxConfigLineLength = 2000;
const maxRedirectLineLength = 1000;
const maxHeaderRules = 100;
const maxStaticRedirectRules = 2000;
const maxDynamicRedirectRules = 100;
const permittedRedirectStatuses = new Set([200, 301, 302, 303, 307, 308]);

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
                             cloudflare-free, cloudflare-paid   Cloudflare generic (v0.1 behavior)
                             netlify                      Netlify (54,000 files/directory)
                             vercel-hobby, vercel-pro     Vercel CLI uploads
                             github-pages                 GitHub Pages
  --max-file-size <size>   Override per-file size limit (bytes or e.g. 25MiB, 100MB)
  --max-files <n>          Override total file count limit
  --max-total-size <size>  Override total size limit (bytes or e.g. 100MB, 1GB)
  --max-files-per-dir <n>  Override per-directory file count limit
  --exclude <glob>         Exclude matching files (repeatable; supports * and **)
  --catalog <path>         Write a JSON list of all scanned files
  --compare <path>         Compare with a catalog from a previous build
  --max-growth <bytes|N%>  Fail if total size grew by more than this (needs --compare)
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

const byteUnits: Record<string, number> = {
  KiB: 1024,
  MiB,
  GiB: 1024 * 1024 * 1024,
  KB: 1000,
  MB,
  GB,
};

function parseByteSize(value: string, option: string): number {
  const match = /^(\d+)(KiB|MiB|GiB|KB|MB|GB)$/.exec(value);
  if (match) {
    const amount = Number(match[1]);
    const multiplier = byteUnits[match[2]!]!;
    const bytes = amount * multiplier;
    if (!Number.isSafeInteger(bytes)) usage(`${option} is outside the supported range.`);
    return bytes;
  }
  return parseInteger(value, option, true);
}

function parseGrowth(value: string): GrowthLimit {
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(value);
  if (percent) return { value: Number(percent[1]), unit: "percent" };
  return { value: parseInteger(value, "--max-growth", true), unit: "bytes" };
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
  let maxTotalSize: number | undefined;
  let maxFilesPerDir: number | undefined;
  let catalog: string | undefined;
  let compare: string | undefined;
  let maxGrowth: GrowthLimit | undefined;
  let json = false;
  let top = 10;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const eqIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const optionName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);
    const value = (name: string): string => {
      if (inlineValue !== undefined) {
        if (inlineValue === "") usage(`${name} requires a value.`);
        return inlineValue;
      }
      const next = args[index + 1];
      if (next === undefined || next === "" || next.startsWith("--")) usage(`${name} requires a value.`);
      index += 1;
      return next;
    };
    switch (optionName) {
      case "--preset": {
        const selected = value(optionName);
        if (!Object.hasOwn(presets, selected)) {
          usage(`Unsupported preset: ${selected}. Use one of: ${Object.keys(presets).join(", ")}`);
        }
        preset = selected as Preset;
        break;
      }
      case "--max-file-size":
        maxFileSize = parseByteSize(value(optionName), optionName);
        break;
      case "--max-files":
        maxFiles = parseInteger(value(optionName), optionName);
        break;
      case "--max-total-size":
        maxTotalSize = parseByteSize(value(optionName), optionName);
        break;
      case "--max-files-per-dir":
        maxFilesPerDir = parseInteger(value(optionName), optionName);
        break;
      case "--exclude":
        excludes.push(value(optionName));
        break;
      case "--catalog":
        catalog = value(optionName);
        break;
      case "--compare":
        compare = value(optionName);
        break;
      case "--max-growth":
        maxGrowth = parseGrowth(value(optionName));
        break;
      case "--top":
        top = parseInteger(value(optionName), optionName, true);
        break;
      case "--json":
        if (inlineValue !== undefined) usage(`${optionName} does not accept a value.`);
        json = true;
        break;
      case "--help":
      case "--version":
        if (inlineValue !== undefined) usage(`${optionName} does not accept a value.`);
        break;
      default:
        if (arg.startsWith("-") && arg.length > 1) usage(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }

  if (positional.length !== 1) usage("Provide exactly one target directory.");
  if (maxGrowth && compare === undefined) usage("--max-growth requires --compare.");
  return { target: positional[0]!, preset, maxFileSize, maxFiles, maxTotalSize, maxFilesPerDir, excludes, catalog, compare, maxGrowth, json, top };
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

function readOptionalConfigFile(target: string, filename: string): string | undefined {
  const filePath = path.join(target, filename);
  let info;
  try {
    info = lstatSync(filePath);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  const contents = readFileSync(filePath);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
  } catch {
    usage(`${filename} must be UTF-8 encoded.`);
  }
  if (text.includes("\0")) usage(`${filename} must not contain null characters.`);
  return text;
}

function validateConfigUrl(
  token: string,
  onlyRelative: boolean,
  disallowPorts: boolean,
  includeSearch: boolean,
  includeHash: boolean,
): [string, undefined] | [undefined, string] {
  const hostMatch = /^https:\/\/+(?<host>[^/]+)\/?(?<path>.*)/.exec(token);
  if (hostMatch?.groups?.host) {
    if (onlyRelative) return [undefined, `Only relative URLs are allowed: ${token}`];
    if (disallowPorts && /:\d+$/.test(hostMatch.groups.host)) {
      return [undefined, `Specifying ports is not supported: ${token}`];
    }
    try {
      const rawPath = hostMatch.groups.path ?? "";
      const url = new URL(`//${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`, "relative://");
      const pathname = `${url.pathname}${includeSearch ? url.search : ""}${includeHash ? url.hash : ""}`;
      return [`https://${hostMatch.groups.host}${pathname}`, undefined];
    } catch {
      return [undefined, `Error parsing URL: ${token}`];
    }
  }
  const candidate = !token.startsWith("/") && onlyRelative ? `/${token}` : token;
  if (candidate.startsWith("/")) {
    try {
      const url = new URL(`//${candidate}`, "relative://");
      return [`${url.pathname}${includeSearch ? url.search : ""}${includeHash ? url.hash : ""}`, undefined];
    } catch {
      return [undefined, `Error parsing URL segment: ${token}`];
    }
  }
  return [
    undefined,
    onlyRelative
      ? "URLs should begin with a forward-slash."
      : 'URLs should either be relative (begin with "/") or use HTTPS (begin with "https://").',
  ];
}

function validateHeadersFile(input: string): { rules: number; invalid: ConfigIssue[] } {
  const lines = input.split(/\r?\n/);
  const invalid: ConfigIssue[] = [];
  let rules = 0;
  let current: { path: string; lineNumber: number; hasHeaders: boolean } | undefined;
  let skipUntilNextPath = false;

  const finalizeCurrent = (): void => {
    if (!current) return;
    if (current.hasHeaders) rules += 1;
    else invalid.push({ line: current.lineNumber, message: `No headers specified for ${current.path}.` });
    current = undefined;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (rawLine.length > maxConfigLineLength) {
      invalid.push({ line: index + 1, message: `Line exceeds maximum length of ${maxConfigLineLength} characters.` });
      continue;
    }
    if (/^([^\s]+:\/\/|^\/)/.test(line)) {
      skipUntilNextPath = false;
      finalizeCurrent();
      if (rules >= maxHeaderRules) {
        invalid.push({ line: index + 1, message: `Maximum number of header rules supported is ${maxHeaderRules}.` });
        break;
      }
      const [validatedPath, pathError] = validateConfigUrl(line, false, true, false, false);
      if (pathError !== undefined) {
        invalid.push({ line: index + 1, message: pathError });
        skipUntilNextPath = true;
        continue;
      }
      const wildcardCount = (validatedPath.match(/\*/g) ?? []).length;
      if (wildcardCount > 1) {
        invalid.push({ line: index + 1, message: `Only one wildcard is allowed per rule (${validatedPath}).` });
        skipUntilNextPath = true;
        continue;
      }
      if (wildcardCount > 0 && /:splat(?!\w)/.test(validatedPath)) {
        invalid.push({ line: index + 1, message: `Cannot combine a wildcard * with a :splat placeholder (${validatedPath}).` });
        skipUntilNextPath = true;
        continue;
      }
      current = { path: validatedPath, lineNumber: index + 1, hasHeaders: false };
      continue;
    }
    if (skipUntilNextPath) continue;
    if (!line.includes(":")) {
      if (!current) {
        invalid.push({ line: index + 1, message: 'Expected a path beginning with "/" or "https://".' });
      } else if (line.startsWith("! ")) {
        current.hasHeaders = true;
      } else {
        invalid.push({ line: index + 1, message: "Expected a colon-separated header pair (e.g. Name: value)." });
      }
      continue;
    }
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim();
    if (name.length === 0) {
      invalid.push({ line: index + 1, message: "Expected a non-empty header name." });
      continue;
    }
    if (!current) {
      invalid.push({ line: index + 1, message: "Path should come before header." });
      continue;
    }
    current.hasHeaders = true;
  }
  finalizeCurrent();
  return { rules, invalid };
}

function validateRedirectsFile(input: string): { staticRules: number; dynamicRules: number; invalid: ConfigIssue[] } {
  const lines = input.split(/\r?\n/);
  const invalid: ConfigIssue[] = [];
  const seenPaths = new Set<string>();
  let staticRules = 0;
  let dynamicRules = 0;
  let canCreateStaticRule = true;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (rawLine.length > maxRedirectLineLength) {
      invalid.push({ line: index + 1, message: `Line exceeds maximum length of ${maxRedirectLineLength} characters.` });
      continue;
    }
    const tokens = line.replace(/\s+#.*$/, "").split(/\s+/);
    if (tokens.length < 2 || tokens.length > 3) {
      invalid.push({ line: index + 1, message: `Expected 2 or 3 whitespace-separated tokens, got ${tokens.length}.` });
      continue;
    }
    const [rawFrom, rawTo, rawStatus = "302"] = tokens as [string, string, string?];
    const [from, fromError] = validateConfigUrl(rawFrom, true, true, false, false);
    if (fromError !== undefined) {
      invalid.push({ line: index + 1, message: fromError });
      continue;
    }
    if (canCreateStaticRule && !/\*/.test(from) && !/:[A-Za-z]\w*/.test(from)) {
      staticRules += 1;
      if (staticRules > maxStaticRedirectRules) {
        invalid.push({ line: index + 1, message: `Maximum number of static redirect rules supported is ${maxStaticRedirectRules}.` });
        continue;
      }
    } else {
      dynamicRules += 1;
      canCreateStaticRule = false;
      if (dynamicRules > maxDynamicRedirectRules) {
        invalid.push({ line: index + 1, message: `Maximum number of dynamic redirect rules supported is ${maxDynamicRedirectRules}.` });
        break;
      }
    }
    const [to, toError] = validateConfigUrl(rawTo, false, false, true, true);
    if (toError !== undefined) {
      invalid.push({ line: index + 1, message: toError });
      continue;
    }
    if (!/^\d+$/.test(rawStatus) || !permittedRedirectStatuses.has(Number(rawStatus))) {
      invalid.push({ line: index + 1, message: `Valid status codes are 200, 301, 302, 303, 307, or 308 (got ${rawStatus}).` });
      continue;
    }
    const status = Number(rawStatus);
    const isRelativeTo = !/^https:\/\//.test(to);
    if (isRelativeTo && ((from.endsWith("/*") && /\/index(\.html)?$/.test(to)) || (from.endsWith("/") && /\/index(\.html)?$/.test(to)))) {
      invalid.push({ line: index + 1, message: `Infinite loop detected in redirect rule (${from} -> ${to}).` });
      continue;
    }
    if (seenPaths.has(from)) {
      invalid.push({ line: index + 1, message: `Duplicate redirect rule for path ${from}.` });
      continue;
    }
    if (status === 200 && !isRelativeTo) {
      invalid.push({ line: index + 1, message: `Proxy (200) redirects can only point to relative paths (got ${to}).` });
      continue;
    }
    seenPaths.add(from);
  }
  return { staticRules, dynamicRules, invalid };
}

function readPreviousCatalog(file: string): PreviousCatalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    usage(`Could not read comparison catalog ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const record = parsed as { generatedAt?: unknown; files?: unknown };
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(record.files)) {
    usage(`Comparison catalog ${file} is not a catalog file (missing "files" array).`);
  }
  const files: CatalogEntry[] = [];
  for (const entry of record.files as unknown[]) {
    const item = entry as { path?: unknown; size?: unknown };
    if (
      typeof entry !== "object" || entry === null ||
      typeof item.path !== "string" ||
      typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0
    ) {
      usage(`Comparison catalog ${file} has an invalid file entry.`);
    }
    files.push({ path: item.path, size: item.size });
  }
  return { generatedAt: typeof record.generatedAt === "string" ? record.generatedAt : null, files };
}

function byPath(left: { path: string }, right: { path: string }): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function compareBuilds(previous: PreviousCatalog, current: ScannedFile[], top: number) {
  const before = new Map(previous.files.map((file) => [file.path, file.size]));
  const after = new Map(current.map((file) => [file.path, file.size]));
  const added: CatalogEntry[] = [];
  const removed: CatalogEntry[] = [];
  const changed: { path: string; previousSize: number; size: number; delta: number }[] = [];
  for (const [filePath, size] of after) {
    const previousSize = before.get(filePath);
    if (previousSize === undefined) added.push({ path: filePath, size });
    else if (previousSize !== size) changed.push({ path: filePath, previousSize, size, delta: size - previousSize });
  }
  for (const [filePath, size] of before) {
    if (!after.has(filePath)) removed.push({ path: filePath, size });
  }
  added.sort((left, right) => right.size - left.size || byPath(left, right));
  removed.sort((left, right) => right.size - left.size || byPath(left, right));
  changed.sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta) || byPath(left, right));

  const previousBytes = previous.files.reduce((total, file) => total + file.size, 0);
  const currentBytes = current.reduce((total, file) => total + file.size, 0);
  const totalBytesDelta = currentBytes - previousBytes;
  return {
    previous: { generatedAt: previous.generatedAt, totalFiles: previous.files.length, totalBytes: previousBytes },
    totalFilesDelta: current.length - previous.files.length,
    totalBytesDelta,
    totalBytesChangePercent: previousBytes === 0 ? null : Math.round((totalBytesDelta / previousBytes) * 10_000) / 100,
    added: { count: added.length, bytes: added.reduce((t, f) => t + f.size, 0), files: added.slice(0, top) },
    removed: { count: removed.length, bytes: removed.reduce((t, f) => t + f.size, 0), files: removed.slice(0, top) },
    changed: { count: changed.length, bytesDelta: changed.reduce((t, f) => t + f.delta, 0), files: changed.slice(0, top) },
  };
}

type Comparison = ReturnType<typeof compareBuilds>;

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

interface DirFileCount {
  dir: string;
  files: number;
}

function scan(
  directory: string,
  excluded: string[],
  platformFilter: PlatformFilter,
  platformIgnored: string[],
  skipAbsolute: string[],
): { files: ScannedFile[]; dirCounts: DirFileCount[] } {
  const files: ScannedFile[] = [];
  const dirCounts: DirFileCount[] = [];
  const walk = (current: string, relativeDirectory: string): void => {
    let directFiles = 0;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolutePath = path.join(current, entry.name);
      const info = lstatSync(absolutePath);
      if (platformFilter(relativePath, info.isDirectory())) {
        platformIgnored.push(info.isDirectory() ? `${relativePath}/` : relativePath);
        continue;
      }
      if (isExcluded(relativePath, excluded)) continue;
      if (skipAbsolute.length > 0 && skipAbsolute.includes(path.resolve(absolutePath))) continue;

      if (info.isSymbolicLink()) {
        directFiles += 1;
        files.push({
          path: relativePath,
          size: info.size,
          mtime: info.mtime.toISOString(),
          symbolicLink: true,
        });
      } else if (info.isDirectory()) {
        walk(absolutePath, relativePath);
      } else if (info.isFile()) {
        directFiles += 1;
        files.push({
          path: relativePath,
          size: info.size,
          mtime: info.mtime.toISOString(),
          symbolicLink: false,
        });
      }
    }
    dirCounts.push({ dir: relativeDirectory || ".", files: directFiles });
  };
  walk(directory, "");
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  dirCounts.sort((left, right) => left.dir < right.dir ? -1 : left.dir > right.dir ? 1 : 0);
  return { files, dirCounts };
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

  const presetConfig: PresetConfig = presets[options.preset];
  const { platform } = presetConfig;
  const maxFileSize = options.maxFileSize ?? presetConfig.maxFileSize ?? null;
  const maxFiles = options.maxFiles ?? presetConfig.maxFiles ?? null;
  const maxTotalSize = options.maxTotalSize ?? presetConfig.maxTotalSize ?? null;
  const maxFilesPerDir = options.maxFilesPerDir ?? presetConfig.maxFilesPerDir ?? null;
  const catalogAbsolute = options.catalog ? path.resolve(options.catalog) : undefined;
  const catalogInsideTarget = catalogAbsolute !== undefined && isWithin(target, catalogAbsolute);
  const compareAbsolute = options.compare ? path.resolve(options.compare) : undefined;
  const compareInsideTarget = compareAbsolute !== undefined && isWithin(target, compareAbsolute);
  // Read the previous catalog before anything is written, so --catalog and --compare may share a path.
  const previousCatalog = compareAbsolute ? readPreviousCatalog(compareAbsolute) : undefined;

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
    const rules = assetsIgnore ? parseIgnoreRules(assetsIgnore) : [];
    platformFilter = (relativePath, isDirectory) =>
      workersBuiltInIgnores.has(relativePath) || ignoredByRules(rules, relativePath, isDirectory);
    if (assetsIgnore) {
      messages.push(`Applied .assetsignore (${rules.length} patterns).`);
    }
  } else {
    platformFilter = (relativePath) => relativePath === ".git";
    if (assetsIgnore && platform === "generic") {
      messages.push("Found .assetsignore but did not apply it; use --preset workers-free or workers-paid to apply it.");
    }
  }
  const presetNote = presetNotes[options.preset];
  if (presetNote) messages.push(presetNote);

  const platformIgnored: string[] = [];
  let files: ScannedFile[];
  let dirCounts: DirFileCount[];
  const skipAbsolute = [
    ...(catalogInsideTarget ? [catalogAbsolute!] : []),
    ...(compareInsideTarget ? [compareAbsolute!] : []),
  ];
  try {
    ({ files, dirCounts } = scan(target, options.excludes, platformFilter, platformIgnored, skipAbsolute));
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

  const violations: Violation[] = maxFileSize === null
    ? []
    : files
      .filter((file) => file.size > maxFileSize)
      .map((file) => ({
        type: "max-file-size",
        path: file.path,
        size: file.size,
        limit: maxFileSize,
        actual: file.size,
      }));
  if (maxFiles !== null && files.length > maxFiles) {
    violations.push({
      type: "max-files",
      limit: maxFiles,
      actual: files.length,
    });
  }
  if (maxTotalSize !== null && totalBytes > maxTotalSize) {
    violations.push({
      type: "max-total-size",
      limit: maxTotalSize,
      actual: totalBytes,
    });
  }
  if (maxFilesPerDir !== null) {
    for (const entry of dirCounts.filter((item) => item.files > maxFilesPerDir)) {
      violations.push({
        type: "max-files-per-dir",
        path: entry.dir,
        limit: maxFilesPerDir,
        actual: entry.files,
      });
    }
  }
  if (platform === "workers" && assetsIgnore === undefined) {
    // Wrangler refuses to upload anything starting with `_worker.js` when no .assetsignore exists.
    for (const file of files.filter((entry) => entry.path.startsWith("_worker.js"))) {
      violations.push({ type: "worker-js-asset", path: file.path });
    }
  }

  let headersContent: string | undefined;
  let redirectsContent: string | undefined;
  try {
    headersContent = readOptionalConfigFile(target, "_headers");
    redirectsContent = readOptionalConfigFile(target, "_redirects");
  } catch (error) {
    usage(`Could not read config file: ${error instanceof Error ? error.message : String(error)}`);
  }

  let configReport: {
    headers?: { rules: number; invalid: ConfigIssue[] };
    redirects?: { staticRules: number; dynamicRules: number; invalid: ConfigIssue[] };
  } | undefined;
  if (platform === "pages" || platform === "workers") {
    if (headersContent !== undefined) {
      const headersResult = validateHeadersFile(headersContent);
      configReport = { ...configReport, headers: headersResult };
      for (const issue of headersResult.invalid) {
        violations.push({ type: "headers-invalid", path: "_headers", line: issue.line, message: issue.message });
      }
      if (headersResult.invalid.length === 0) {
        messages.push(`Validated _headers (${headersResult.rules} ${headersResult.rules === 1 ? "rule" : "rules"}).`);
      }
    }
    if (redirectsContent !== undefined) {
      const redirectsResult = validateRedirectsFile(redirectsContent);
      configReport = { ...configReport, redirects: redirectsResult };
      for (const issue of redirectsResult.invalid) {
        violations.push({ type: "redirects-invalid", path: "_redirects", line: issue.line, message: issue.message });
      }
      if (redirectsResult.invalid.length === 0) {
        messages.push(`Validated _redirects (${redirectsResult.staticRules} static, ${redirectsResult.dynamicRules} dynamic).`);
      }
    }
  } else if (platform === "generic") {
    const foundConfig = [headersContent !== undefined ? "_headers" : undefined, redirectsContent !== undefined ? "_redirects" : undefined].filter(
      (name): name is string => name !== undefined,
    );
    if (foundConfig.length > 0) {
      messages.push(`Found ${foundConfig.join(" and ")} but did not validate them; use a pages-* or workers-* preset to validate them.`);
    }
  }

  const warnings: string[] = [];
  if (maxFiles !== null && files.length <= maxFiles && files.length >= maxFiles * 0.8) {
    warnings.push(`File count is at least 80% of the limit (${files.length}/${maxFiles}).`);
  }
  const largestFile = files.reduce<ScannedFile | undefined>(
    (largest, file) => largest === undefined || file.size > largest.size ? file : largest,
    undefined,
  );
  if (maxFileSize !== null && largestFile && largestFile.size <= maxFileSize && largestFile.size >= maxFileSize * 0.8) {
    warnings.push(`Largest file is at least 80% of the limit (${largestFile.path}: ${largestFile.size}/${maxFileSize} bytes).`);
  }
  if (maxTotalSize !== null && totalBytes <= maxTotalSize && totalBytes >= maxTotalSize * 0.8) {
    warnings.push(`Total size is at least 80% of the limit (${totalBytes}/${maxTotalSize} bytes).`);
  }
  if (maxFilesPerDir !== null) {
    const busiestDir = dirCounts.reduce<DirFileCount | undefined>(
      (busiest, entry) => busiest === undefined || entry.files > busiest.files ? entry : busiest,
      undefined,
    );
    if (busiestDir && busiestDir.files <= maxFilesPerDir && busiestDir.files >= maxFilesPerDir * 0.8) {
      warnings.push(`Directory "${busiestDir.dir}" is at least 80% of the per-directory file limit (${busiestDir.files}/${maxFilesPerDir}).`);
    }
  }
  for (const file of files.filter((entry) => entry.symbolicLink)) {
    warnings.push(`symbolic link counted without following: ${file.path}`);
  }

  const comparison = previousCatalog ? compareBuilds(previousCatalog, files, options.top) : undefined;
  if (comparison && options.maxGrowth) {
    const { value, unit } = options.maxGrowth;
    if (unit === "bytes") {
      if (comparison.totalBytesDelta > value) {
        violations.push({ type: "max-growth", unit, limit: value, actual: comparison.totalBytesDelta });
      }
    } else if (comparison.totalBytesChangePercent === null) {
      if (comparison.totalBytesDelta > 0) {
        warnings.push("Cannot check --max-growth as a percentage because the previous build was empty.");
      }
    } else {
      const exactPercent = (comparison.totalBytesDelta / comparison.previous.totalBytes) * 100;
      if (exactPercent > value) {
        violations.push({ type: "max-growth", unit, limit: value, actual: exactPercent });
      }
    }
  }

  if (compareInsideTarget && compareAbsolute !== catalogAbsolute) {
    messages.push(`Excluded comparison catalog from scan: ${path.relative(target, compareAbsolute!).split(path.sep).join("/")}`);
  }
  if (catalogInsideTarget) {
    messages.push(`Excluded catalog output from scan: ${path.relative(target, catalogAbsolute!).split(path.sep).join("/") || path.basename(catalogAbsolute!)}`);
  }
  if ((platform === "pages" || platform === "workers") && platformIgnored.length > 0) {
    const label = platform === "pages" ? "Pages" : "Workers";
    const shown = platformIgnored.slice(0, 5).join(", ");
    const more = platformIgnored.length > 5 ? `, and ${platformIgnored.length - 5} more` : "";
    messages.push(`Not uploaded by ${label} rules: ${shown}${more}`);
  }
  const limits = {
    maxFileSize,
    maxFiles,
    ...(maxTotalSize !== null ? { maxTotalSize } : {}),
    ...(maxFilesPerDir !== null ? { maxFilesPerDir } : {}),
  };
  const report = {
    preset: options.preset,
    platform,
    limits,
    totalFiles: files.length,
    totalBytes,
    largestFiles: largestFiles.map(({ path: filePath, size }) => ({ path: filePath, size })),
    extensions,
    violations,
    warnings,
    messages,
    ignored: platform === "pages" || platform === "workers" ? platformIgnored : [],
    ...(configReport ? { config: configReport } : {}),
    ...(comparison ? { comparison } : {}),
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
    printHuman(report, messages, warnings, violations, largestFiles, extensions, comparison);
  }
  process.exitCode = violations.length > 0 ? 1 : 0;
}

function printHuman(
  report: {
    totalFiles: number;
    totalBytes: number;
    limits: { maxFiles: number | null; maxFileSize: number | null; maxTotalSize?: number; maxFilesPerDir?: number };
  },
  messages: string[],
  warnings: string[],
  violations: Violation[],
  largestFiles: ScannedFile[],
  extensions: { extension: string; count: number; size: number }[],
  comparison?: Comparison,
): void {
  process.stdout.write(
    report.limits.maxFiles === null
      ? `Files: ${report.totalFiles}\n`
      : `Files: ${report.totalFiles} / ${report.limits.maxFiles}\n`,
  );
  process.stdout.write(
    report.limits.maxTotalSize !== undefined
      ? `Total size: ${report.totalBytes} / ${report.limits.maxTotalSize} bytes\n`
      : `Total size: ${report.totalBytes} bytes\n`,
  );
  process.stdout.write("Largest files:\n");
  if (largestFiles.length === 0) process.stdout.write("  (none)\n");
  for (const file of largestFiles) process.stdout.write(`  ${file.path} - ${file.size} bytes\n`);
  process.stdout.write("Extensions:\n");
  if (extensions.length === 0) process.stdout.write("  (none)\n");
  for (const item of extensions) {
    const fileLabel = item.count === 1 ? "file" : "files";
    process.stdout.write(`  ${item.extension}: ${item.count} ${fileLabel}, ${item.size} bytes\n`);
  }
  if (comparison) {
    const { previous } = comparison;
    const percent = comparison.totalBytesChangePercent === null ? "" : `, ${signed(comparison.totalBytesChangePercent)}%`;
    const count = (n: number): string => `${n} ${n === 1 ? "file" : "files"}`;
    process.stdout.write(`Compared with previous build${previous.generatedAt ? ` (${previous.generatedAt})` : ""}:\n`);
    process.stdout.write(`  Files: ${previous.totalFiles} -> ${report.totalFiles} (${signed(comparison.totalFilesDelta)})\n`);
    process.stdout.write(`  Total size: ${previous.totalBytes} -> ${report.totalBytes} bytes (${signed(comparison.totalBytesDelta)}${percent})\n`);
    process.stdout.write(`  Added: ${count(comparison.added.count)}, ${signed(comparison.added.bytes)} bytes\n`);
    for (const file of comparison.added.files) process.stdout.write(`    ${file.path} - ${file.size} bytes\n`);
    process.stdout.write(`  Removed: ${count(comparison.removed.count)}, ${signed(-comparison.removed.bytes)} bytes\n`);
    for (const file of comparison.removed.files) process.stdout.write(`    ${file.path} - ${file.size} bytes\n`);
    process.stdout.write(`  Changed: ${count(comparison.changed.count)}, ${signed(comparison.changed.bytesDelta)} bytes\n`);
    for (const file of comparison.changed.files) {
      process.stdout.write(`    ${file.path} - ${file.previousSize} -> ${file.size} bytes (${signed(file.delta)})\n`);
    }
  }
  for (const message of messages) process.stdout.write(`Note: ${message}\n`);
  for (const warning of warnings) process.stdout.write(`Warning: ${warning}\n`);
  for (const violation of violations) {
    if (violation.type === "max-file-size") {
      process.stdout.write(`Error: ${violation.path} is ${violation.size} bytes (limit ${violation.limit}).\n`);
    } else if (violation.type === "max-total-size") {
      process.stdout.write(`Error: total size ${violation.actual} bytes exceeds limit ${violation.limit} bytes.\n`);
    } else if (violation.type === "max-files-per-dir") {
      process.stdout.write(`Error: directory "${violation.path}" has ${violation.actual} files (limit ${violation.limit}).\n`);
    } else if (violation.type === "worker-js-asset") {
      process.stdout.write(
        `Error: ${violation.path} would be uploaded as a public asset. Wrangler refuses this unless an .assetsignore file exists; add "_worker.js" to .assetsignore or remove it.\n`,
      );
    } else if (violation.type === "max-growth") {
      const actual = violation.unit === "percent" ? `${violation.actual}%` : `${violation.actual} bytes`;
      const limit = violation.unit === "percent" ? `${violation.limit}%` : `${violation.limit} bytes`;
      process.stdout.write(`Error: total size grew by ${actual} since the previous build (limit ${limit}).\n`);
    } else if (violation.type === "headers-invalid" || violation.type === "redirects-invalid") {
      const location = violation.line !== undefined ? `${violation.path} line ${violation.line}` : violation.path;
      process.stdout.write(`Error: ${location}: ${violation.message}\n`);
    } else {
      process.stdout.write(`Error: file count ${violation.actual} exceeds limit ${violation.limit}.\n`);
    }
  }
  if (violations.length === 0) process.stdout.write("Preflight passed.\n");
}

main();
