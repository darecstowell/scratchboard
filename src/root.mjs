import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const CONFIG_NAME = "scratchboard.json";

export function pathWithin(root, path) {
  const inside = relative(root, path);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function ascend(from, name) {
  let dir = resolve(from);
  const stop = parse(dir).root;
  for (;;) {
    if (existsSync(join(dir, name))) return dir;
    if (dir === stop) return null;
    dir = dirname(dir);
  }
}

/**
 * `--config` names the config and its directory becomes the root. Otherwise a config in the
 * starting directory wins, then the nearest ancestor holding `.git`, then the starting
 * directory. `startDir` is where a new config is saved.
 */
export function resolveRoot(options = {}, cwd = process.cwd()) {
  const startDir = resolve(cwd);
  if (options.config) {
    const configPath = isAbsolute(options.config)
      ? options.config
      : resolve(cwd, options.config);
    if (!isFile(configPath)) {
      throw new Error(`no config at ${options.config}`);
    }
    return { root: dirname(configPath), configPath, source: "flag", startDir };
  }

  if (existsSync(join(startDir, CONFIG_NAME))) {
    return { root: startDir, configPath: join(startDir, CONFIG_NAME), source: "config", startDir };
  }

  const fromGit = ascend(cwd, ".git");
  if (fromGit) return { root: fromGit, configPath: null, source: "git", startDir };

  return { root: startDir, configPath: null, source: "cwd", startDir };
}

/** The canonical new config: one board, rooted relative to the file that holds it. */
export function newBoardsFile(startDir, root, config) {
  const rel = relative(startDir, root).split(sep).join("/");
  return { boards: [{ ...(rel ? { root: rel } : {}), config }] };
}
