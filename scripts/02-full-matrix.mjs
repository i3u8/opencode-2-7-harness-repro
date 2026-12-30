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

    if (isTitleReq) {
      return writeStream({ role: "assistant", content: "Test Session" }, "stop");
    }

    mainTurns.push({
      headers: req.headers,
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

async function runCase({ ver, caseName, agent, configExtra = {}, toolCall = null, auto = true }) {
  mainTurns = [];
  nextToolCall = toolCall;
  const base = path.join(ROOT, "tmp-matrix", `${ver}-${caseName}`);
  fs.rmSync(base, { recursive: true, force: true });
  for (const sub of ["home", "config/opencode", "data", "state", "cache", "work"]) {
    fs.mkdirSync(path.join(base, sub), { recursive: true });
  }
  const cfg = {
    providers: {
      mock: {
        name: "Mock OpenAI",
        package: "@ai-sdk/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${mockPort}/v1`,
          apiKey: "dummy-default-key",
        },
        models: {
          "mock-model": { name: "Mock Model", capabilities: { tools: true } },
        },
        ...(configExtra.providerOverlay || {}),
      },
    },
    model: "mock/mock-model",
    ...(configExtra.root || {}),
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
  const args = ["run", "--standalone", "--format", "json", "-m", "mock/mock-model"];
  if (agent) args.push("--agent", agent);
  if (auto) args.push("--auto");
  args.push("run test");

  const proc = await new Promise((resolve) => {
    const child = spawn(BINS[ver], args, { cwd: path.join(base, "work"), env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => { child.kill("SIGKILL"); resolve({ status: -1, stdout, stderr: stderr + "\nTIMEOUT" }); }, 20000);
    child.on("close", (code) => { clearTimeout(t); resolve({ status: code, stdout, stderr }); });
  });

  // Extract tool result from turn 2's tool message
  let toolResult = null;
  if (mainTurns[1]) {
    const tm = mainTurns[1].messages.find((m) => m.role === "tool");
    if (tm) toolResult = typeof tm.content === "string" ? tm.content : JSON.stringify(tm.content);
  }
  return {
    exitCode: proc.status,
    turns: mainTurns.length,
    tools: mainTurns[0]?.tools || [],
    authHeader: mainTurns[0]?.headers?.authorization || null,
    contentTypeHeader: mainTurns[0]?.headers?.["content-type"] || null,
    customHeader: mainTurns[0]?.headers?.["x-custom"] || null,
    toolResult: toolResult ? toolResult.slice(0, 900) : null,
    stderr: proc.stderr ? proc.stderr.slice(0, 300) : "",
  };
}

const results = {};

// 1. Tool catalogs across build / explore / plan / custom no-exec
results.toolCatalog = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  results.toolCatalog[ver] = {
    build: (await runCase({ ver, caseName: "cat-build", agent: "build" })).tools,
    explore: (await runCase({ ver, caseName: "cat-explore", agent: "explore" })).tools,
    plan: (await runCase({ ver, caseName: "cat-plan", agent: "plan" })).tools,
    noExec: (await runCase({
      ver, caseName: "cat-noexec", agent: "noexec",
      configExtra: { root: { agents: { noexec: { mode: "primary", permissions: { "*": "allow", execute: "deny" } } } } },
    })).tools,
  };
}

// 2. Custom provider headers override (PR #76675)
results.headerOverride = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  const r = await runCase({
    ver, caseName: "hdr-override", agent: "build",
    configExtra: {
      providerOverlay: {
        headers: {
          Authorization: "Bearer custom-override-token",
          "Content-Type": "application/json; charset=utf-8",
          "X-Custom": "from-provider-config",
        },
      },
    },
  });
  results.headerOverride[ver] = { authHeader: r.authHeader, contentTypeHeader: r.contentTypeHeader, customHeader: r.customHeader };
}

// 3. Code Mode fetch() + webfetch permission + AbortSignal
results.codeModeFetch = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  const fetchAllow = await runCase({
    ver, caseName: "fetch-allow", agent: "build",
    toolCall: { name: "execute", args: { code: `const r = await fetch("http://127.0.0.1:${targetPort}/hello"); return { status: r.status, body: await r.json() };` } },
  });
  const fetchDeny = await runCase({
    ver, caseName: "fetch-deny", agent: "build",
    configExtra: { root: { permissions: { webfetch: "deny" } } },
    toolCall: { name: "execute", args: { code: `const r = await fetch("http://127.0.0.1:${targetPort}/hello"); return r.status;` } },
  });
  const fetchAbort = await runCase({
    ver, caseName: "fetch-abort", agent: "build",
    toolCall: {
      name: "execute",
      args: {
        code: `const ac = new AbortController(); setTimeout(() => ac.abort(new Error("client-abort")), 80); try { await fetch("http://127.0.0.1:${targetPort}/slow", { signal: ac.signal }); return "unexpected"; } catch (e) { return { name: e?.name, message: String(e?.message || e) }; }`,
      },
    },
  });
  results.codeModeFetch[ver] = {
    allow: fetchAllow.toolResult,
    deny: fetchDeny.toolResult,
    abort: fetchAbort.toolResult,
  };
}

// 4. Code Mode fetch("opencode:///api/...") + opencode_api permission
results.opencodeApi = {};
for (const ver of ["v2.6.7", "v2.7.0"]) {
  const infoDefault = await runCase({
    ver, caseName: "ocapi-info", agent: "build",
    toolCall: { name: "execute", args: { code: `const r = await fetch("opencode:///api/info"); return { status: r.status, data: await r.json() };` } },
  });
  const planDeny = await runCase({
    ver, caseName: "ocapi-plan", agent: "plan",
    toolCall: { name: "execute", args: { code: `const r = await fetch("opencode:///api/info"); return r.status;` } },
  });
  results.opencodeApi[ver] = {
    buildInfo: infoDefault.toolResult,
    planInfo: planDeny.toolResult,
  };
}

// Detailed opencode_api guards on v2.7.0
results.opencodeApiGuardsV270 = {
  nonAllowlist: (await runCase({
    ver: "v2.7.0", caseName: "ocapi-nonallow", agent: "build",
    toolCall: { name: "execute", args: { code: `const r = await fetch("opencode:///api/fs/read?path=/etc/hostname"); return r.status;` } },
  })).toolResult,
  sessionPermsGuard: (await runCase({
    ver: "v2.7.0", caseName: "ocapi-sessperm", agent: "build",
    toolCall: { name: "execute", args: { code: `const r = await fetch("opencode:///api/session", { method: "POST", body: JSON.stringify({ title: "t", permissions: [] }) }); return r.status;` } },
  })).toolResult,
  routeScopedDeny: (await runCase({
    ver: "v2.7.0", caseName: "ocapi-routedeny", agent: "build",
    configExtra: { root: { permissions: { opencode_api: { "*": "allow", "POST /api/session": "deny" } } } },
    toolCall: { name: "execute", args: { code: `const r1 = await fetch("opencode:///api/info"); let r2; try { await fetch("opencode:///api/session", { method: "POST", body: JSON.stringify({ title: "blocked" }) }); r2 = "unexpected"; } catch (e) { r2 = String(e.message || e); } return { getInfo: r1.status, postSession: r2 };` } },
  })).toolResult,
  externalDirDeny: (await runCase({
    ver: "v2.7.0", caseName: "ocapi-extdir", agent: "build",
    configExtra: { root: { permissions: { external_directory: "deny" } } },
    toolCall: { name: "execute", args: { code: `const r = await fetch("opencode:///api/session", { headers: { "x-opencode-directory": "/tmp" } }); return r.status;` } },
  })).toolResult,
};

// 5. Graduated flags ignored + codemode_shell_timeout + persistent: true
results.graduatedFlagsV270 = {
  experimentalFalseIgnored: (await runCase({
    ver: "v2.7.0", caseName: "flags-ignored", agent: "build",
    configExtra: {
      root: {
        experimental: {
          opencode_api: false,
          codemode_shell_timeout: false,
          subagent_join: false,
          compaction_jobs: false,
        },
      },
    },
    toolCall: {
      name: "execute",
      args: {
        code: `const apiRes = await fetch("opencode:///api/info");
let timeoutErr = null;
try { await tools.shell({ command: "sleep 3", timeout: 250 }); } catch (e) { timeoutErr = String(e.message || e); }
const zeroRes = await tools.shell({ command: "echo timeout-zero-ok", timeout: 0 });
return { apiStatus: apiRes.status, timeoutErr, zeroOut: zeroRes };`,
      },
    },
  })).toolResult,
  persistentShell: (await runCase({
    ver: "v2.7.0", caseName: "persistent-shell", agent: "build",
    toolCall: {
      name: "execute",
      args: {
        code: `const r = await tools.shell({ command: "echo persistent-ok", persistent: true }); return r;`,
      },
    },
  })).toolResult,
};

fs.writeFileSync(path.join(ROOT, "results/02-matrix.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));

targetServer.close();
mockServer.close();
