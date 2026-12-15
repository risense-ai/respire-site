import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const assetsDir = resolve(import.meta.dirname, "../assets");

test("releases/latest.json matches installer-manifest v1 schema and HTTPS policy", async () => {
  const raw = await readFile(join(assetsDir, "releases/latest.json"), "utf8");
  const doc = JSON.parse(raw);
  assert.equal(doc.schemaVersion, 1);
  assert.ok(Array.isArray(doc.mirrors) && doc.mirrors.length >= 1);
  for (const m of doc.mirrors) {
    assert.ok(m.id && typeof m.id === "string");
    assert.ok(m.prefix.startsWith("https://"));
  }
  const required = [
    "darwin-amd64",
    "darwin-arm64",
    "linux-amd64",
    "linux-arm64",
    "windows-amd64",
    "windows-arm64",
  ];
  for (const key of required) {
    const t = doc.targets[key];
    assert.ok(t, `missing target ${key}`);
    assert.ok(t.url.startsWith("https://"));
    assert.match(t.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(t.size) && t.size > 0);
  }
});

test("install.sh passes POSIX syntax check when sh is available", async () => {
  const scriptPath = join(assetsDir, "install.sh");
  const content = await readFile(scriptPath, "utf8");
  assert.ok(content.includes("Range") || content.includes("-r \"0-${probe_end}\""));
  assert.ok(content.includes("sha256"));
  const probe = spawnSync("sh", ["-n", scriptPath], { encoding: "utf8" });
  if (!probe.error) {
    assert.equal(probe.status, 0, probe.stderr);
  }
});

test("install.ps1 races mirrors, rejects HTML/502/truncated, verifies SHA256, and preserves ~/.rsrs", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows PowerShell runtime test only runs on win32");
    return;
  }

  const payload = Buffer.concat([Buffer.from("MZ-respire-ps1-"), Buffer.alloc(70000, 0x42)]);
  const hexSum = createHash("sha256").update(payload).digest("hex");
  let currentSha = hexSum;
  let baseUrl = "";
  let stallFullHits = 0;
  let redirectedDownloadHits = 0;

  const server = createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/latest.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        schemaVersion: 1,
        channel: "dev",
        version: "2.0.0-test",
        mirrors: [
          { id: "bad-502", prefix: `${baseUrl}/bad-502/` },
          { id: "html", prefix: `${baseUrl}/html/` },
          { id: "short", prefix: `${baseUrl}/short/` },
          { id: "stall-full", prefix: `${baseUrl}/stall-full/` },
          { id: "slow-healthy", prefix: `${baseUrl}/slow-healthy/` },
        ],
        targets: {
          "windows-amd64": { url: `${baseUrl}/origin/respire.exe`, sha256: currentSha, size: payload.length, kind: "exe" },
          "windows-arm64": { url: `${baseUrl}/origin/respire.exe`, sha256: currentSha, size: payload.length, kind: "exe" },
        },
      }));
      return;
    }
    if (url.startsWith("/bad-502/")) {
      res.writeHead(502);
      res.end("bad gateway");
      return;
    }
    if (url.startsWith("/html/")) {
      res.writeHead(206, { "Content-Type": "text/html" });
      res.end("<html>rate limit</html>");
      return;
    }
    if (url.startsWith("/short/")) {
      res.writeHead(206, { "Content-Type": "application/octet-stream" });
      res.end(payload.subarray(0, 1024));
      return;
    }
    if (url.startsWith("/stall-full/")) {
      if (req.headers.range === "bytes=0-65535") {
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes 0-65535/${payload.length}`,
        });
        res.end(payload.subarray(0, 65536));
        return;
      }
      stallFullHits += 1;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(payload.subarray(0, 1024));
      return; // Stalls mid-stream to exercise idle timeout + failover
    }
    if (url.startsWith("/slow-healthy/")) {
      res.writeHead(302, { Location: `${baseUrl}/redirected-healthy` });
      res.end();
      return;
    }
    if (url === "/redirected-healthy") {
      if (req.headers.range === "bytes=0-65535") {
        setTimeout(() => {
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Range": `bytes 0-65535/${payload.length}`,
          });
          res.end(payload.subarray(0, 65536));
        }, 50);
        return;
      }
      redirectedDownloadHits += 1;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
      return;
    }
    if (url.startsWith("/origin/")) {
      res.writeHead(503);
      res.end("origin unavailable");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const workDir = await mkdtemp(join(tmpdir(), "respire-ps1-test-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const installDir = join(workDir, "install");
  const rsrsDir = join(workDir, ".rsrs");
  const keepFile = join(rsrsDir, "keep.txt");
  await import("node:fs/promises").then(fs => fs.mkdir(rsrsDir, { recursive: true }));
  await writeFile(keepFile, "user-data", "utf8");

  const psScript = join(assetsDir, "install.ps1");
  const shell = process.env.ComSpec ? "pwsh" : "powershell";
  const runPs = () => new Promise((resolveRun, rejectRun) => {
    const child = spawn(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript], {
      env: {
        ...process.env,
        USERPROFILE: workDir,
        RSRS_MANIFEST_URL: `${baseUrl}/latest.json`,
        RSRS_INSTALL_DIR: installDir,
        RSRS_ALLOW_INSECURE_LOCAL: "1",
        RSRS_IDLE_TIMEOUT_MS: "200",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", rejectRun);
    child.on("close", status => resolveRun({ status, stdout, stderr }));
  });

  const okRes = await runPs();
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  assert.ok(stallFullHits >= 1, "Expected fast stall-full mirror to be tried first");
  assert.ok(redirectedDownloadHits >= 1, "Expected failover to 302-redirected slow-healthy mirror");
  const installed = await readFile(join(installDir, "Respire.exe"));
  assert.equal(installed.equals(payload), true);
  assert.equal(await readFile(keepFile, "utf8"), "user-data");

  // Tampered SHA256 must fail closed and preserve existing Respire.exe
  currentSha = "0".repeat(64);
  const badRes = await runPs();
  assert.notEqual(badRes.status, 0);
  assert.equal((await readFile(join(installDir, "Respire.exe"))).equals(payload), true);
});
