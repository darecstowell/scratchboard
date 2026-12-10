// @ts-nocheck the options bag is a plain object with no annotation to describe it
import { createServer } from "node:http";
import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { globRoot, walk } from "./walk.mjs";
import { scan } from "./scan.mjs";
import { pkg } from "./cli.mjs";
import { bake, summary } from "./bake.mjs";
import { openInBrowser } from "./open.mjs";

export const HOST = "127.0.0.1";
export const PORT_TRIES = 40;
export const DEBOUNCE_MS = 100;
export const POLL_MS = 1000;

const MOVE_ON = new Set(["EADDRINUSE", "EACCES"]);

/** Resolves with the port actually bound, which is the only port anything may print. */
export function listen(server, port, host = HOST, tries = PORT_TRIES) {
  const last = port + tries - 1;
  return new Promise((bound, failed) => {
    let current = port;
    const attempt = () => {
      const onError = (error) => {
        if (!MOVE_ON.has(error.code)) return failed(error);
        if (current >= last) {
          return failed(new Error(`no free port between ${port} and ${last}`));
        }
        current += 1;
        attempt();
      };
      server.once("error", onError);
      server.listen(current, host, () => {
        server.removeListener("error", onError);
        bound(server.address().port);
      });
    };
    attempt();
  });
}

export function watchMode(platform = process.platform, version = process.versions.node) {
  if (platform !== "linux") return "native";
  return Number(version.split(".")[0]) >= 20 ? "native" : "poll";
}

function nativeWatcher(dirs, fire) {
  const handles = [];
  for (const dir of dirs) {
    try {
      const handle = watch(dir, { recursive: true }, () => fire());
      handle.on("error", () => {});
      handles.push(handle);
    } catch {
      /* a directory that is not there yet cannot be watched, and nothing changes in it */
    }
  }
  return {
    close() {
      for (const handle of handles) handle.close();
    },
  };
}

function excludedPath(path, excludedRoots) {
  return excludedRoots.some((root) => {
    const fromRoot = relative(root, path);
    return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
  });
}

async function mark(dirs, excludedRoots = []) {
  const marks = [];
  for (const dir of dirs) {
    for (const path of await walk(dir, { skip: (entry) => excludedPath(join(dir, entry), excludedRoots) })) {
      try {
        const info = await stat(join(dir, path));
        marks.push(`${dir}/${path}:${info.mtimeMs}:${info.size}`);
      } catch {
        /* it went away between the walk and the stat, which the next pass reports */
      }
    }
  }
  return marks.join("\n");
}

function pollWatcher(dirs, fire, interval, excludedRoots) {
  let previous = null;
  let stopped = false;
  let busy = false;

  const pass = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const now = await mark(dirs, excludedRoots);
      if (previous !== null && now !== previous) fire();
      previous = now;
    } finally {
      busy = false;
    }
  };

  const ready = pass();
  const timer = setInterval(pass, interval);
  return {
    ready,
    poll: pass,
    close() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** One interface over both paths, so a test can force the poller. */
export function createWatcher({ dirs, onChange, mode = watchMode(), interval = POLL_MS, excludedRoots = [] }) {
  if (mode === "poll") return pollWatcher(dirs, onChange, interval, excludedRoots);
  if (!excludedRoots.length) return nativeWatcher(dirs, onChange);
  let previous;
  let stopped = false;
  let pending = mark(dirs, excludedRoots).then((value) => { previous = value; });
  const watcher = nativeWatcher(dirs, () => {
    pending = pending.then(async () => {
      const now = await mark(dirs, excludedRoots);
      if (!stopped && now !== previous) onChange();
      previous = now;
    });
  });
  return { ready: pending, close() { stopped = true; watcher.close(); } };
}

/** A loopback bind still answers a page that resolved its own name to 127.0.0.1, so name the host. */
export function hostAllowed(header, port) {
  if (typeof header !== "string") return false;
  return header === `${HOST}:${port}` || header === `localhost:${port}`;
}

function sse(request, response, clients) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.write("retry: 1000\n\n");
  clients.add(response);
  request.on("close", () => clients.delete(response));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

async function serveBoards(boards, options) {
  let bound = 0;
  const states = boards.map((board) => ({ ...board, current: board.payload, clients: new Set(), timer: null, pending: Promise.resolve() }));
  const firstAvailable = states.findIndex((state) => state.config);
  const server = createServer((request, response) => {
    if (!hostAllowed(request.headers.host, bound)) {
      response.writeHead(403); response.end("host not allowed\n"); return;
    }
    const path = (request.url || "/").split("?")[0];
    const match = /^\/boards\/(\d+)(\/events)?$/.exec(path);
    const index = path === "/" || path === "/index.html" ? firstAvailable : match ? Number(match[1]) : -1;
    const state = states[index];
    if (!state || !state.config) { response.writeHead(404); response.end("not found\n"); return; }
    if (match && match[2]) return sse(request, response, state.clients);
    const links = states.map((item, i) => item.config
      ? `<a href="/boards/${i}"${i === index ? ' aria-current="page"' : ""} style="max-width: 100%; overflow-wrap: anywhere">${escapeHtml(item.config.title)} <small>${escapeHtml(item.root)}</small></a>`
      : `<span style="max-width: 100%; overflow-wrap: anywhere">${escapeHtml(item.root)} <small>${escapeHtml(item.reason)}</small></span>`).join(" ");
    bake({ payload: state.current, live: true }).then((html) => {
      html = html.replace('new EventSource("/events")', `new EventSource("/boards/${index}/events")`);
      html = html.replace('<div class="frame">', () => `<div class="frame"><nav aria-label="Repository boards" tabindex="0" style="flex: none; max-height: 30vh; overflow-y: auto; padding: 0.75rem; display: flex; gap: 1rem; flex-wrap: wrap">${links}</nav>`);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(html);
    }, (error) => { response.writeHead(500); response.end(`${error.message}\n`); });
  });
  bound = await listen(server, typeof options.port === "number" ? options.port : 8787);
  const url = `http://${HOST}:${bound}/`;
  for (const state of states) {
    if (!state.config) continue;
    const base = globRoot(state.config.tickets);
    state.watcher = createWatcher({ dirs: [base ? join(state.root, base) : state.root], mode: options.watchMode, excludedRoots: state.excludedRoots, onChange() {
      clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        state.pending = state.pending.then(async () => {
          try {
            state.current = await scan({ root: state.root, config: state.config, warnings: state.warnings, excludedRoots: state.excludedRoots, version: pkg.version });
            for (const client of state.clients) client.write(`data: ${JSON.stringify(state.current)}\n\n`);
          } catch (error) { process.stderr.write(`  scan failed: ${error.message}\n`); }
        });
      }, DEBOUNCE_MS);
    } });
    if (state.watcher.ready) await state.watcher.ready;
  }
  if (options.quiet !== true) (options.print || ((text) => process.stdout.write(text)))(`  serving ${url}\n`);
  if (options.open !== false) (options.opener || openInBrowser)(url);
  return { url, port: bound, server, async close() {
    for (const state of states) { clearTimeout(state.timer); state.watcher?.close(); }
    await Promise.all(states.map((state) => state.pending));
    for (const state of states) for (const client of state.clients) client.end();
    await new Promise((closed) => { server.close(closed); });
  } };
}

export async function serve({ root, config, options = {}, payload, warnings = [], boards = null }) {
  if (boards) return serveBoards(boards, options);
  let current = payload;
  let bound = 0;
  const clients = new Set();

  const server = createServer((request, response) => {
    if (!hostAllowed(request.headers.host, bound)) {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("host not allowed\n");
      return;
    }
    const path = (request.url || "/").split("?")[0];
    if (path === "/events") return sse(request, response, clients);
    if (path === "/" || path === "/index.html") {
      bake({ payload: current, live: true }).then(
        (html) => {
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          response.end(html);
        },
        (error) => {
          response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          response.end(`${error.message}\n`);
        }
      );
      return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found\n");
  });

  const port = await listen(server, typeof options.port === "number" ? options.port : 8787);
  bound = port;
  const url = `http://${HOST}:${port}/`;

  const base = globRoot(config.tickets);
  const dirs = [base ? join(root, base) : root];

  let timer = null;
  let pending = null;

  const rescan = async () => {
    try {
      current = await scan({ root, config, warnings, version: pkg.version });
      const frame = `data: ${JSON.stringify(current)}\n\n`;
      for (const client of clients) client.write(frame);
    } catch (error) {
      process.stderr.write(`  scan failed: ${error.message}\n`);
    }
  };

  const onChange = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = rescan();
    }, DEBOUNCE_MS);
  };

  const watcher = createWatcher({ dirs, onChange, mode: options.watchMode });
  /* the poller reports against a baseline, so an edit before it lands would be swallowed */
  if (watcher.ready) await watcher.ready;

  const say = options.print || ((text) => process.stdout.write(text));
  if (options.quiet !== true) {
    say(`${summary(current, options.report)}  serving ${url}\n  watching ${base || "."} · ctrl-c to stop\n`);
  }
  if (options.open !== false) (options.opener || openInBrowser)(url);

  return {
    url,
    port,
    server,
    watcher,
    clients,
    settled: () => pending,
    async close() {
      clearTimeout(timer);
      watcher.close();
      await pending;
      for (const client of clients) client.end();
      clients.clear();
      await new Promise((closed) => {
        server.close(closed);
      });
    },
  };
}
