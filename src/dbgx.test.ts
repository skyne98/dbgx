import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DapClient } from "./dap/client.ts";
import { socketForWorkspace } from "./daemon/rpc.ts";
import { installedCount, whichAdapter } from "./registry/index.ts";

const bin = resolve(import.meta.dir, "../bin/dbgx.js");

describe("adapter discovery", () => {
  it("does not report missing script/JAR/placeholder/module adapters as installed", () => {
    expect(whichAdapter({
      command: "node",
      args: ["/nonexistent/js-debug/src/dapDebugServer.js", "0", "127.0.0.1"],
      transport: "tcp",
    })).toBeNull();
    expect(whichAdapter({
      command: "node",
      args: ["{phpDebugPath}"],
    })).toBeNull();
    expect(whichAdapter({
      command: "java",
      args: ["-jar", "{kotlinAdapterJar}"],
    })).toBeNull();
    expect(whichAdapter({
      command: "perl",
      args: ["-MDefinitely::Missing::DbgxTestModule", "-e", "1"],
    })).toBeNull();
  });

  it("counts distinct adapters rather than collapsing shared commands", () => {
    const count = installedCount();
    expect(count.total).toBeGreaterThanOrEqual(22);
    expect(count.installed).toBeLessThanOrEqual(count.total);
  });
});

describe("TCP adapter fast-fail", () => {
  it("rejects promptly with exit code and stderr when adapter exits before listening", async () => {
    const client = new DapClient({
      command: process.execPath,
      args: ["-e", "console.error('boom-missing'); process.exit(7);"],
      workspaceRoot: process.cwd(),
      transport: "tcp",
    });
    const t0 = performance.now();
    await expect(client.start()).rejects.toThrow("code 7");
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe("CLI status without daemon", () => {
  it("reports state none without spawning a daemon or creating a socket", () => {
    const ws = mkdtempSync(join(tmpdir(), "dbgx-status-test-"));
    try {
      const sock = socketForWorkspace(ws);
      const res = Bun.spawnSync([process.execPath, bin, "--workspace", ws, "status", "--json"], {
        cwd: resolve(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.toString())).toEqual({
        state: "none",
        breakpointCount: 0,
        outputBytes: 0,
        caps: {},
      });
      expect(res.stderr.toString()).toBe("");
      expect(existsSync(sock)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
