// Loads + exposes the curated debug-adapter registry.
// Schema mirrors Helix's languages.toml, adapted for debug adapters;
// parsed with the mature `smol-toml`.

import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { parse } from "smol-toml";

const HERE = dirname(fileURLToPath(import.meta.url));

export interface AdapterDef {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  install?: string;
  /** Transport: "stdio" (default) speaks DAP over the child's stdin/stdout;
   *  "tcp" spawns the adapter, parses a listening line from its stdout,
   *  then connects a TCP socket (e.g. vscode-js-debug, dlv).
   *  "tcp-allocate" is for adapters that take a --port argument and don't
   *  report the bound port: dbgx allocates a free port, substitutes it into
   *  args via `{port}`, and connects (e.g. probe-rs, perl-debug). */
  transport?: "stdio" | "tcp" | "tcp-allocate" | "tcp-attach";
  /** For tcp-attach adapters: default port to connect to when the caller
   *  doesn't pass --port (e.g. godot-dap's default DAP port 6006). */
  defaultPort?: number;
  /** Adapter-specific launch defaults (e.g. dlv `mode`) merged into the
   *  launch args by the session layer. A loose record on purpose. */
  config?: Record<string, unknown>;
  /** Set breakpoints BEFORE `launch` (not after `initialized`). Needed for
   *  adapters that start the debuggee on `launch` (not `configurationDone`),
   *  e.g. ElixirLS — the program runs to completion before `initialized`
   *  arrives if breakpoints aren't set first. */
  breakpointsBeforeLaunch?: boolean;
}

export interface LanguageDef {
  name: string;
  "file-types"?: (string | { glob: string })[];
  roots?: string[];
  "debug-adapters"?: string[];
}

export interface Registry {
  "debug-adapter": Record<string, AdapterDef>;
  language: LanguageDef[];
}

let _registry: Registry | null = null;

export function registryPath(): string {
  return join(HERE, "debuggers.toml");
}

export function loadRegistry(): Registry {
  if (_registry) return _registry;
  const text = readFileSync(registryPath(), "utf-8");
  const parsed = parse(text) as unknown as Registry;
  _registry = {
    "debug-adapter": parsed["debug-adapter"] ?? {},
    language: parsed.language ?? [],
  };
  return _registry;
}

/** Allow tests/fixtures to inject a registry without touching disk. */
export function setRegistry(r: Registry): void {
  _registry = r;
}

export function adapters(): Record<string, AdapterDef> {
  return loadRegistry()["debug-adapter"];
}

export function languages(): LanguageDef[] {
  return loadRegistry().language;
}

export function getAdapter(id: string): AdapterDef | undefined {
  return adapters()[id];
}

export function getLanguage(name: string): LanguageDef | undefined {
  const langs = languages();
  const direct = langs.find((l) => l.name === name);
  if (direct) return direct;
  // Common aliases: users naturally type `launch node ...` / `attach node`, but
  // the registry names these `javascript`/`typescript`. Map the runtime
  // nicknames so attach (which has no program to fall back on) resolves.
  const alias: Record<string, string> = {
    node: "javascript", js: "javascript", nodejs: "javascript",
    ts: "typescript",
  };
  const target = alias[name];
  return target ? langs.find((l) => l.name === target) : undefined;
}

/** Resolve a language's full adapter definitions (in priority order). */
export function languageAdapters(lang: LanguageDef): AdapterDef[] {
  const ids = lang["debug-adapters"] ?? [];
  return ids
    .map((id) => getAdapter(id))
    .filter((a): a is AdapterDef => Boolean(a));
}

let _nixStoreEntries: string[] | null = null;
const _runtimeProbeCache = new Map<string, boolean>();

function listDirSafe(dir: string): string[] {
  if (dir === "/nix/store") {
    if (_nixStoreEntries) return _nixStoreEntries;
    try {
      _nixStoreEntries = readdirSync(dir);
    } catch {
      _nixStoreEntries = [];
    }
    return _nixStoreEntries;
  }
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Locate vscode-js-debug's `dapDebugServer.js` across install layouts. */
export function findJsDebugServer(): string[] {
  const home = process.env.HOME ?? "";
  const envPath = process.env.JS_DEBUG_DAP;
  const candidates = [
    envPath ?? "",
    "/opt/js-debug-dap/js-debug/src/dapDebugServer.js",
    home ? `${home}/.local/share/js-debug-dap/js-debug/src/dapDebugServer.js` : "",
  ];
  return candidates.filter((p) => p && existsSync(p));
}

/** Locate vscode-php-debug's `out/phpDebug.js` across install layouts. */
export function findPhpDebug(): string[] {
  const found: string[] = [];
  const home = process.env.HOME ?? "";
  const bases = ["/nix/store", "/usr/share/vscode/extensions", home ? `${home}/.vscode/extensions` : "", "/opt/php-debug"];
  for (const base of bases) {
    if (!base) continue;
    for (const name of listDirSafe(base)) {
      if (!/php-debug|xdebug\.php-debug/i.test(name)) continue;
      for (const sub of [`${base}/${name}/share/vscode/extensions`, `${base}/${name}`, base]) {
        for (const ext of listDirSafe(sub)) {
          const p = `${sub}/${ext}/out/phpDebug.js`;
          if (existsSync(p)) found.push(p);
        }
      }
    }
  }
  return found;
}

/** Locate the kotlin-debug-adapter JAR across install layouts. */
export function findKotlinAdapterJar(): string[] {
  const found: string[] = [];
  const home = process.env.HOME ?? "";
  const dirs = [
    "/opt/kotlin-debug-adapter",
    home ? `${home}/.local/share/kotlin-debug-adapter` : "",
    home ? `${home}/.cache/kotlin-debug-adapter` : "",
  ];
  for (const d of dirs) {
    if (!d) continue;
    for (const name of listDirSafe(d)) {
      if (/kotlin-debug-adapter.*\.jar$/i.test(name)) found.push(`${d}/${name}`);
    }
  }
  return found;
}

/** Locate PowerShell EditorServices' Start-EditorServices.ps1. */
export function findPsesStartScript(): string[] {
  const found: string[] = [];
  const home = process.env.HOME ?? "";
  for (const base of ["/nix/store", home ? `${home}/.local/share/powershell-editor-services` : ""]) {
    if (!base) continue;
    for (const name of listDirSafe(base)) {
      if (!/powershell-editor-services/i.test(name)) continue;
      const p = `${base}/${name}/lib/powershell-editor-services/PowerShellEditorServices/module/PowerShellEditorServices/Start-EditorServices.ps1`;
      if (existsSync(p)) found.push(p);
    }
  }
  return found;
}

/** Resolve path placeholders (and optional JS_DEBUG_DAP override) in spawn args.
 *  `{port}` and `{program}` are left intact for DapClient substitution. */
export function resolveAdapterArgs(def: AdapterDef): string[] | undefined {
  const args = def.args;
  if (!args) return undefined;
  const subst = (placeholder: string, candidates: string[]): string =>
    candidates.find((c) => c && existsSync(c)) ?? placeholder;
  return args.map((a) => {
    if (a === "{phpDebugPath}") return subst("{phpDebugPath}", findPhpDebug());
    if (a === "{kotlinAdapterJar}") return subst("{kotlinAdapterJar}", findKotlinAdapterJar());
    if (a === "{psesStartScript}") return subst("{psesStartScript}", findPsesStartScript());
    if (a.endsWith("/js-debug/src/dapDebugServer.js") && !existsSync(a)) {
      return findJsDebugServer()[0] ?? a;
    }
    return a;
  });
}

function probeCommand(key: string, cmd: string[]): boolean {
  const cached = _runtimeProbeCache.get(key);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    ok = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    ok = false;
  }
  _runtimeProbeCache.set(key, ok);
  return ok;
}

function adapterArtifactsReady(a: AdapterDef, resolvedCommand: string): boolean {
  const args = resolveAdapterArgs(a) ?? [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "{phpDebugPath}" || arg === "{kotlinAdapterJar}" || arg === "{psesStartScript}") {
      return false;
    }
    if ((a.command === "node" || a.command === "bun" || a.command === "deno") &&
        arg.startsWith("/") && /\.(?:js|mjs|cjs)$/.test(arg) && !existsSync(arg)) {
      return false;
    }
    if (a.command === "java" && arg === "-jar") {
      const jar = args[i + 1];
      if (!jar || jar.startsWith("{") || !existsSync(jar)) return false;
    }
    if (a.command === "perl" && arg.startsWith("-M") && arg.length > 2) {
      if (!probeCommand(`perl:${resolvedCommand}:${arg}`, [resolvedCommand, arg, "-e", "1"])) {
        return false;
      }
    }
    if (a.command === "R" && arg.includes("vscDebugger:::")) {
      if (!probeCommand(
        `R:${resolvedCommand}:vscDebugger`,
        [resolvedCommand, "--slave", "-e", "if (!requireNamespace('vscDebugger', quietly=TRUE)) quit(status=1)"],
      )) {
        return false;
      }
    }
  }
  return true;
}

/** Helix-style `which`: is the adapter's binary on PATH *and* are any
 *  required script/JAR/module artifacts actually installed?
 *  Resolves symlinks: bun's posix_spawn fails with ENOENT on relative
 *  symlinks (e.g. /usr/bin/node -> node-22), so return the real path. */
export function whichAdapter(a: AdapterDef): string | null {
  const found = Bun.which(a.command);
  if (!found) return null;
  let resolved = found;
  try {
    resolved = realpathSync(found);
  } catch {
    resolved = found;
  }
  return adapterArtifactsReady(a, resolved) ? resolved : null;
}

export interface AdapterStatus {
  id: string;
  adapter: AdapterDef;
  path: string | null; // null => not found in $PATH
}

/** Per-adapter installed/not status for a language (Helix `--health <lang>` style). */
export function languageAdapterStatus(lang: LanguageDef): AdapterStatus[] {
  const ids = lang["debug-adapters"] ?? [];
  return ids.map((id) => {
    const adapter = getAdapter(id);
    if (!adapter) return { id, adapter: { command: id }, path: null };
    return { id, adapter, path: whichAdapter(adapter) };
  });
}

/** Flat summary across the whole registry (for the table view). */
export function allLanguageStatus(): { lang: LanguageDef; adapters: AdapterStatus[] }[] {
  return languages()
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((lang) => ({ lang, adapters: languageAdapterStatus(lang) }));
}

/** Count of installed vs total adapters (for the summary line). */
export function installedCount(): { installed: number; total: number } {
  let installed = 0;
  const entries = Object.values(adapters());
  for (const a of entries) {
    if (whichAdapter(a)) installed++;
  }
  return { installed, total: entries.length };
}

/** Which languages map to a given adapter id (reverse lookup). */
export function languagesForAdapter(adapterId: string): string[] {
  return languages()
    .filter((l) => (l["debug-adapters"] ?? []).includes(adapterId))
    .map((l) => l.name);
}
