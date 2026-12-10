import { basename, dirname, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { pathWithin, resolveRoot } from "./root.mjs";
import { readConfig, validate } from "./config.mjs";
import { detect, configFrom, failure } from "./detect.mjs";
import { scan } from "./scan.mjs";
import { pkg } from "./cli.mjs";

function readBoardSource({ root, configPath, startDir = undefined, inline = undefined }) {
  const warnings = [];
  const source = inline
    ? { raw: inline, config: validate(inline, warnings), readable: true, session: false }
    : readConfig(configPath, warnings);
  return { root, configPath, startDir, warnings, ...source };
}

export async function resolveBoard(options) {
  return completeBoard(options, readBoardSource(resolveRoot(options)));
}

/** Config wins key by key. Everything absent comes from detection. */
async function completeBoard(options, { root, configPath, startDir, config, warnings, session }) {
  if (session) throw new Error(`${configPath}: expected a standalone board config`);
  // A named parser makes the preset irrelevant, so it satisfies the format requirement alone.
  const reads = config.format || config.parser;
  const complete = config.tickets && reads && config.lanes;
  const report = complete ? null : await detect(root, options);
  if (report && !report.format && !reads) {
    return { root, configPath, startDir, config: null, warnings, report };
  }

  const merged = { ...(report ? configFrom(report) : {}), ...config };
  if (!merged.title) merged.title = basename(root);
  if (!merged.facets) merged.facets = [];

  return { root, configPath, startDir, config: merged, warnings, report };
}

/** A warning nobody reads is a ticket quietly dropped, so the terminal carries them too.
 * Only the payload may reach stdout, so every human line goes to stderr. */
export function notice(payload) {
  const warnings = (payload.warnings || []).filter((warning) => warning && warning.reason);
  const empty = payload.counts.total === 0;
  if (!warnings.length && !empty) return "";

  const lines = warnings.map(
    (warning) => `  ${warning.path ? `${warning.path}: ` : ""}${warning.reason}`
  );
  if (!empty) {
    return [`· ${lines.length} scan ${lines.length === 1 ? "note" : "notes"}`, ...lines, ""].join("\n");
  }
  return [
    "✗ No tickets on the board",
    ...lines,
    "",
    "  scratchboard init --tickets '<glob>' names the ticket files yourself.",
    "",
  ].join("\n");
}

function unknownSessionKeys(raw, known, path) {
  return Object.keys(raw).filter((key) => !known.includes(key))
    .map((key) => ({ path, reason: `unknown key "${key}", ignored` }));
}

/**
 * @typedef {{ root: string, actual?: string, reason?: string, excludedRoots?: string[],
 *   payload?: Awaited<ReturnType<typeof scan>> } & Partial<Awaited<ReturnType<typeof completeBoard>>>} SessionBoard
 */
async function sessionBoards({ configPath, raw }) {
  const entries = raw.boards;
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error(`${configPath}: boards must be a non-empty array`);
  }
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${configPath}: boards[${index}] must be an object`);
    }
    if (entry.root === undefined && entries.length === 1) continue;
    if (typeof entry.root !== "string" || !entry.root.trim()) {
      throw new Error(`${configPath}: boards[${index}].root must be a non-empty string`);
    }
    if (Object.hasOwn(entry, "config") && (!entry.config || typeof entry.config !== "object" || Array.isArray(entry.config))) {
      throw new Error(`${configPath}: boards[${index}].config must be an object`);
    }
  }
  for (const warning of unknownSessionKeys(raw, ["boards"], configPath)) {
    process.stderr.write(`  ${warning.path}: ${warning.reason}\n`);
  }
  /** @type {SessionBoard[]} */
  const boards = [];
  for (const [index, entry] of entries.entries()) {
    const root = resolve(dirname(configPath), entry.root ?? ".");
    const warnings = unknownSessionKeys(entry, ["root", "config"], `boards[${index}]`);
    try {
      const actual = await realpath(root);
      if (!(await stat(actual)).isDirectory()) throw new Error("path is not a directory");
      boards.push({ root, actual, warnings });
    } catch (error) {
      const reason = error.code === "ENOENT" ? "directory not found"
        : error.code === "ENOTDIR" ? "path is not a directory" : error.message;
      boards.push({ root, reason, warnings });
    }
  }
  for (const [index, item] of boards.entries()) {
    if (!item.actual) continue;
    item.excludedRoots = boards
      .filter((other) => other.actual && other.actual !== item.actual && pathWithin(item.actual, other.actual))
      .map((other) => other.actual);
    try {
      const inline = entries[index].config ?? {};
      const source = readBoardSource({ root: item.root, configPath, inline });
      source.warnings.unshift(...item.warnings);
      const options = { excludedRoots: item.excludedRoots, tickets: source.config.tickets };
      const resolved = await completeBoard(options, source);
      if (!resolved.config) throw new Error("could not detect a board");
      Object.assign(item, resolved);
      item.payload = await scan({ ...item, version: pkg.version });
    } catch (error) {
      item.reason = error.message;
      delete item.config;
    }
  }
  return boards;
}

export async function board(options) {
  const source = readBoardSource(resolveRoot(options));
  const live = options.serve && !options.scan && !options.out;
  if (live && !source.readable) {
    throw new Error(`${source.configPath}: ${source.warnings[0].reason}`);
  }
  let resolved;
  if (source.session) {
    if (Array.isArray(source.raw.boards) && source.raw.boards.length > 1 && !live) {
      throw new Error(
        `${source.configPath}: ${source.raw.boards.length} boards require --serve without --scan or --out; scan and export need a one-board config`
      );
    }
    const boards = await sessionBoards(source);
    if (boards.length === 1) {
      const [only] = boards;
      if (!only.config) throw new Error(`${source.configPath}: ${only.root}: ${only.reason}`);
      resolved = only;
    } else {
      for (const item of boards) {
        if (item.payload) {
          const message = notice(item.payload);
          if (message) process.stderr.write(`${item.root}:\n${message}`);
        } else {
          for (const warning of item.warnings) {
            process.stderr.write(`  ${source.configPath} ${warning.path}: ${warning.reason}\n`);
          }
        }
      }
      if (!boards.some((item) => item.config)) {
        throw new Error(`no available boards\n${boards.map((item) => `  ${item.root}: ${item.reason}`).join("\n")}`);
      }
      const { serveBoards } = await import("./serve.mjs");
      return serveBoards(boards, options);
    }
  }
  const { root, configPath, startDir, config, warnings, report } = resolved
    ? { ...resolved, configPath: source.configPath }
    : await completeBoard(options, source);
  if (!config) {
    process.stderr.write(failure(report));
    process.exitCode = 1;
    return;
  }

  const payload = await scan({ root, config, warnings, version: pkg.version });

  if (options.scan) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }

  const message = notice(payload);
  if (message) process.stderr.write(resolved ? `${root}:\n${message}` : message);

  if (options.serve) {
    const { serve } = await import("./serve.mjs");
    return serve({ root, config, options: { ...options, report }, payload, warnings });
  }

  const { bakeToFile } = await import("./bake.mjs");
  return bakeToFile({ payload, options, report, root, configPath, startDir });
}
