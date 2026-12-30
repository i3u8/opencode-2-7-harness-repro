import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const BINS = {
  "v2.6.7": path.join(ROOT, "tools/v2.6.7/opencode"),
  "v2.7.0": path.join(ROOT, "tools/v2.7.0/opencode"),
};

const targetServer = http.createServer((req, res) => {
  if (req.url === "/hello") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, from: "local-target" }));
    return;
  }
  if (req.url === "/slow") {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("slow-done");
      }
    }, 3000);
    req.on("close", () => clearTimeout(t));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

let nextToolCall = null;
let mainTurns = [];

const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try { body = JSON.parse(rawBody); } catch {}
    const msgs = body.messages || [];
    const lastText = JSON.stringify(msgs[msgs.length - 1] || "");
    const isTitleReq = lastText.includes("Reply with only the title") || !(body.tools && body.tools.length > 0);

    const writeStream = (delta, finish) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const id = "chatcmpl-mock-" + Date.now();
      res.write("data: " + JSON.stringify({
        id, object: "chat.completion.chunk", created: 1700000000, model: body.model || "mock-model",
        choices: [{ index: 0, delta, finish_reason: null }],
      }) + "\n\n");
      res.write("data: " + JSON.stringify({
        id, object: "chat.completion.chunk", created: 1700000000, model: body.model || "mock-model",
        choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    };

    if (isTitleReq) return writeStream({ role: "assistant", content: "Test Session" }, "stop");

    mainTurns.push({
      tools: (body.tools || []).map((t) => t.function?.name || t.name),
      messages: msgs,
    });

    if (mainTurns.length === 1 && nextToolCall) {
      return writeStream({
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: "call_mock_1",
          type: "function",
          function: { name: nextToolCall.name, arguments: JSON.stringify(nextToolCall.args) },
        }],
      }, "tool_calls");
    }
    return writeStream({ role: "assistant", content: "MOCK_DONE" }, "stop");
  });
});

await new Promise((r) => targetServer.listen(0, "127.0.0.1", r));
await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
const targetPort = targetServer.address().port;
const mockPort = mockServer.address().port;

async function runCase({ ver, caseName, agent = "build", rootConfig = {}, toolCall = null }) {
  mainTurns = [];
  nextToolCall = toolCall;
  const base = path.join(ROOT, "tmp-perm", `${ver}-${caseName}`);
  fs.rmSync(base, { recursive: true, force: true });
  for (const sub of ["home", "config/opencode", "data", "state", "cache", "work"]) {
    fs.mkdirSync(path.join(base, sub), { recursive: true });
  }
  const cfg = {
    providers: {
      mock: {
        name: "Mock OpenAI",
        package: "@ai-sdk/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "dummy-default-key" },
        models: { "mock-model": { name: "Mock Model", capabilities: { tools: true } } },
      },
    },
    model: "mock/mock-model",
    ...rootConfig,
  };
  fs.writeFileSync(path.join(base, "config/opencode/opencode.json"), JSON.stringify(cfg, null, 2));
  const env = {
    ...process.env,
    HOME: path.join(base, "home"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  const args = ["run", "--standalone", "--format", "json", "-m", "mock/mock-model", "--agent", agent, "--auto", "run test"];
  const proc = await new Promise((resolve) => {
    const child = spawn(BINS[ver], args, { cwd: path.join(base, "work"), env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => { child.kill("SIGKILL"); resolve({ status: -1, stdout, stderr: stderr + "\nTIMEOUT" }); }, 20000);
    child.on("close", (code) => { clearTimeout(t); resolve({ status: code, stdout, stderr }); });
  });
  let toolResult = null;
  if (mainTurns[1]) {
    const tm = mainTurns[1].messages.find((m) => m.role === "tool");
    if (tm) toolResult = typeof tm.content === "string" ? tm.content : JSON.stringify(tm.content);
  }
  return {
    exitCode: proc.status,
    tools: mainTurns[0]?.tools || [],
    toolResult: toolResult ? toolResult.slice(0, 800) : null,
  };
}

const results = {};

// A. Custom agent with execute: deny (v2.6.7 vs v2.7.0)
results.noExecAgent = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  results.noExecAgent[ver] = (await runCase({
    ver, caseName: "noexec", agent: "noexec",
    rootConfig: {
      agents: {
        noexec: {
          mode: "primary",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "execute", resource: "*", effect: "deny" },
          ],
        },
      },
    },
  })).tools;
}

// B. webfetch: deny still blocks Code Mode fetch() (v2.6.7 vs v2.7.0)
results.webfetchDeny = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  results.webfetchDeny[ver] = (await runCase({
    ver, caseName: "wf-deny", agent: "build",
    rootConfig: {
      permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
    },
    toolCall: {
      name: "execute",
      args: { code: `const r = await fetch("http://127.0.0.1:${targetPort}/hello"); return r.status;` },
    },
  })).toolResult;
}

// C. AbortSignal.timeout(80) in Code Mode fetch() (v2.6.7 vs v2.7.0)
results.abortSignal = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  results.abortSignal[ver] = (await runCase({
    ver, caseName: "abort", agent: "build",
    toolCall: {
      name: "execute",
      args: {
        code: `const t0 = Date.now(); try { await fetch("http://127.0.0.1:${targetPort}/slow", { signal: AbortSignal.timeout(80) }); return "unexpected"; } catch (e) { return { name: e?.name, message: String(e?.message || e), elapsedMs: Date.now() - t0 }; }`,
      },
    },
  })).toolResult;
}

// D. opencode_api route-scoped deny (POST /api/session denied, GET /api/info allowed)
results.opencodeApiRouteDeny = (await runCase({
  ver: "v2.7.0", caseName: "api-route-deny", agent: "build",
  rootConfig: {
    permissions: [
      { action: "opencode_api", resource: "POST /api/session", effect: "deny" },
    ],
  },
  toolCall: {
    name: "execute",
    args: {
      code: `const r1 = await fetch("opencode:///api/info"); let r2; try { await fetch("opencode:///api/session", { method: "POST", body: JSON.stringify({ title: "blocked" }) }); r2 = "unexpected"; } catch (e) { r2 = String(e?.message || e); } return { getInfoStatus: r1.status, postSessionResult: r2 };`,
    },
  },
})).toolResult;

// E. opencode:// cross-directory request triggers external_directory deny
results.opencodeApiExternalDir = (await runCase({
  ver: "v2.7.0", caseName: "api-extdir", agent: "build",
  rootConfig: {
    permissions: [
      { action: "external_directory", resource: "*", effect: "deny" },
    ],
  },
  toolCall: {
    name: "execute",
    args: {
      code: `const r = await fetch("opencode:///api/session", { headers: { "x-opencode-directory": "/tmp" } }); return r.status;`,
    },
  },
})).toolResult;

// F. opencode_api rule vs legacy shell rule ("opencode api*")
results.legacyShellRuleDoesNotBlockOpencodeApi = (await runCase({
  ver: "v2.7.0", caseName: "legacy-shell-deny", agent: "build",
  rootConfig: {
    permissions: [
      { action: "shell", resource: "opencode api*", effect: "deny" },
    ],
  },
  toolCall: {
    name: "execute",
    args: {
      code: `const apiRes = await fetch("opencode:///api/info"); let shErr; try { await tools.shell({ command: "opencode api GET /api/info" }); shErr = "unexpected"; } catch (e) { shErr = String(e?.message || e); } return { fetchOpencodeStatus: apiRes.status, shellOpencodeApi: shErr };`,
    },
  },
})).toolResult;

fs.writeFileSync(path.join(ROOT, "results/03-permissions.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));

targetServer.close();
mockServer.close();
