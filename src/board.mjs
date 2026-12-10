import { basename, dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { CONFIG_NAME, resolveRoot } from "./root.mjs";
import { readConfig, validate } from "./config.mjs";
import { detect, configFrom, failure } from "./detect.mjs";
import { scan } from "./scan.mjs";
import { pkg } from "./cli.mjs";

function readBoardSource({ root, configPath, inline = undefined }) {
  const warnings = [];
  const source = inline
    ? { raw: inline, config: validate(inline, warnings), readable: true, session: false }
    : readConfig(configPath, warnings);
  return { root, configPath, warnings, ...source };
}

export async function resolveBoard(options) {
  return completeBoard(options, readBoardSource(resolveRoot(options)));
}

/** Config wins key by key. Everything absent comes from detection. */
async function completeBoard(options, { root, configPath, config, warnings, session }) {
  if (session) throw new Error(`${configPath}: expected a standalone board config`);
  // A named parser makes the preset irrelevant, so it satisfies the format requirement alone.
  const reads = config.format || config.parser;
  const complete = config.tickets && reads && config.lanes;
  const report = complete ? null : await detect(root, options);
  if (report && !report.format && !reads) {
    return { root, configPath, config: null, warnings, report };
  }

  const merged = { ...(report ? configFrom(report) : {}), ...config };
  if (!merged.title) merged.title = basename(root);
  if (!merged.facets) merged.facets = [];

  return { root, configPath, config: merged, warnings, report };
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
    if (typeof entry.root !== "string" || !entry.root.trim()) {
      throw new Error(`${configPath}: boards[${index}].root must be a non-empty string`);
    }
    if (Object.hasOwn(entry, "config") && (!entry.config || typeof entry.config !== "object" || Array.isArray(entry.config))) {
      throw new Error(`${configPath}: boards[${index}].config must be an object`);
    }
  }
  const sessionPath = await realpath(configPath);
  /** @type {SessionBoard[]} */
  const boards = [];
  for (const entry of entries) {
    const root = resolve(dirname(configPath), entry.root);
    let actual;
    try {
      const candidate = await realpath(root);
      const gitRoot = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (await realpath(gitRoot) !== candidate) throw new Error("path is not a checkout root");
      actual = candidate;
      boards.push({ root, actual });
    } catch (error) {
      const reason = error.code === "ENOENT" ? "checkout not found" : error.message;
      boards.push({ root, reason, actual });
    }
  }
  for (const [index, item] of boards.entries()) {
    if (!item.actual) continue;
    item.excludedRoots = boards.filter((other) => {
      if (!other.actual || other === item) return false;
      const path = relative(item.actual, other.actual);
      return path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    }).map((other) => join(item.root, relative(item.actual, other.actual)));
    try {
      const inline = entries[index].config;
      const standalonePath = join(item.root, CONFIG_NAME);
      const localConfigPath = !inline && existsSync(standalonePath) && await realpath(standalonePath) !== sessionPath
        ? standalonePath : null;
      const source = readBoardSource({ root: item.root, configPath: inline ? configPath : localConfigPath, inline });
      const options = { excludedRoots: item.excludedRoots, tickets: inline ? source.config.tickets : undefined };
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
  if (source.session) {
    if (!live) throw new Error(`${source.configPath}: live session config requires --serve without --scan or --out`);
    const boards = await sessionBoards(source);
    if (!boards.some((item) => item.config)) {
      throw new Error(`no available checkout boards\n${boards.map((item) => `  ${item.root}: ${item.reason}`).join("\n")}`);
    }
    for (const item of boards) {
      const message = item.payload && notice(item.payload);
      if (message) process.stderr.write(`${item.root}:\n${message}`);
    }
    const { serveBoards } = await import("./serve.mjs");
    return serveBoards(boards, options);
  }
  const { root, configPath, config, warnings, report } = await completeBoard(options, source);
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

  process.stderr.write(notice(payload));

  if (options.serve) {
    const { serve } = await import("./serve.mjs");
    return serve({ root, config, options: { ...options, report }, payload, warnings });
  }

  const { bakeToFile } = await import("./bake.mjs");
  return bakeToFile({ payload, options, report, root, configPath });
}
