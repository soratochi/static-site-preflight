#!/usr/bin/env node
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

type Preset = "cloudflare-free" | "cloudflare-paid";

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
  type: "max-file-size" | "max-files";
  path?: string;
  size?: number;
  limit: number;
  actual: number;
}

const MiB = 1024 * 1024;
const exitUsage = 2;

function usage(message: string): never {
  process.stderr.write(`${message}\nUsage: static-site-preflight <dir> [options]\n`);
  process.exit(exitUsage);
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
        if (selected !== "cloudflare-free" && selected !== "cloudflare-paid") {
          usage(`Unsupported preset: ${selected}`);
        }
        preset = selected;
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

function scan(directory: string, excluded: string[], catalogAbsolute?: string): ScannedFile[] {
  const files: ScannedFile[] = [];
  const walk = (current: string, relativeDirectory: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (relativePath === ".git" || relativePath.startsWith(".git/")) continue;
      if (isExcluded(relativePath, excluded)) continue;
      const absolutePath = path.join(current, entry.name);
      if (catalogAbsolute && path.resolve(absolutePath) === catalogAbsolute) continue;

      const info = lstatSync(absolutePath);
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

  const maxFileSize = options.maxFileSize ?? 25 * MiB;
  const maxFiles = options.maxFiles ?? (options.preset === "cloudflare-paid" ? 100_000 : 20_000);
  const catalogAbsolute = options.catalog ? path.resolve(options.catalog) : undefined;
  const catalogInsideTarget = catalogAbsolute !== undefined && isWithin(target, catalogAbsolute);

  let files: ScannedFile[];
  try {
    files = scan(target, options.excludes, catalogInsideTarget ? catalogAbsolute : undefined);
  } catch (error) {
    usage(`Could not scan target: ${error instanceof Error ? error.message : String(error)}`);
  }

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

  const messages = catalogInsideTarget
    ? [`Excluded catalog output from scan: ${path.relative(target, catalogAbsolute!).split(path.sep).join("/") || path.basename(catalogAbsolute!)}`]
    : [];
  const report = {
    preset: options.preset,
    limits: { maxFileSize, maxFiles },
    totalFiles: files.length,
    totalBytes,
    largestFiles: largestFiles.map(({ path: filePath, size }) => ({ path: filePath, size })),
    extensions,
    violations,
    warnings,
    messages,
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
    } else {
      process.stdout.write(`Error: file count ${violation.actual} exceeds limit ${violation.limit}.\n`);
    }
  }
  if (violations.length === 0) process.stdout.write("Preflight passed.\n");
}

main();
