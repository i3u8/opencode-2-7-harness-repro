import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const BINS = {
  "v2.6.7": path.join(ROOT, "tools/v2.6.7/opencode"),
  "v2.7.0": path.join(ROOT, "tools/v2.7.0/opencode"),
};

function makeEnv(name) {
  const base = path.join(ROOT, "tmp-env", name);
  fs.rmSync(base, { recursive: true, force: true });
  for (const sub of ["home", "config", "data", "state", "cache"]) {
    fs.mkdirSync(path.join(base, sub), { recursive: true });
  }
  return {
    ...process.env,
    HOME: path.join(base, "home"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
  };
}

const results = { agents: {}, apiNewline: {}, gitProjectIds: {} };

// 1. Compare opencode debug agents
for (const [ver, bin] of Object.entries(BINS)) {
  const env = makeEnv(`agents-${ver}`);
  const out = execFileSync(bin, ["debug", "agents", "--standalone"], { env, encoding: "utf8", timeout: 30000 });
  results.agents[ver] = out;
}

// 2. Compare opencode api GET /api/info non-TTY stdout trailing newline
for (const [ver, bin] of Object.entries(BINS)) {
  const env = makeEnv(`api-${ver}`);
  const buf = execFileSync(bin, ["api", "--standalone", "GET", "/api/info"], { env, timeout: 30000 });
  const str = buf.toString("utf8");
  results.apiNewline[ver] = {
    bytes: buf.length,
    endsWithNewline: buf.length > 0 && buf[buf.length - 1] === 0x0a,
    lastByteHex: buf.length > 0 ? "0x" + buf[buf.length - 1].toString(16).padStart(2, "0") : null,
    sample: str.slice(0, 120),
  };
}

// 3. Compare Git project ID normalization across mixed-case HTTPS & userless SCP remotes
const gitBase = path.join(ROOT, "tmp-git");
fs.rmSync(gitBase, { recursive: true, force: true });
fs.mkdirSync(gitBase, { recursive: true });

const repos = [
  { name: "https-mixed", remote: "https://github.com/ExampleOrg/DemoRepo.git" },
  { name: "https-lower", remote: "https://github.com/exampleorg/demorepo.git" },
  { name: "scp-userless", remote: "github.com:ExampleOrg/DemoRepo.git" },
  { name: "scp-git", remote: "git@github.com:exampleorg/demorepo.git" },
];

// Create one base repo with deterministic root commit and clone it for all 4
const seedDir = path.join(gitBase, "seed");
fs.mkdirSync(seedDir, { recursive: true });
execFileSync("git", ["init", "-b", "main"], { cwd: seedDir });
fs.writeFileSync(path.join(seedDir, "README.md"), "# demo\n");
execFileSync("git", ["add", "."], { cwd: seedDir });
execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], {
  cwd: seedDir,
  env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" },
});

for (const r of repos) {
  const dir = path.join(gitBase, r.name);
  fs.cpSync(seedDir, dir, { recursive: true });
  execFileSync("git", ["remote", "add", "origin", r.remote], { cwd: dir });
}

for (const [ver, bin] of Object.entries(BINS)) {
  results.gitProjectIds[ver] = {};
  for (const r of repos) {
    const env = makeEnv(`git-${ver}-${r.name}`);
    const dir = path.join(gitBase, r.name);
    const out = execFileSync(bin, ["api", "--standalone", "GET", "/api/location"], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    const parsed = JSON.parse(out);
    results.gitProjectIds[ver][r.name] = { remote: r.remote, id: parsed.project?.id ?? parsed.id, parsed };
  }
}

fs.writeFileSync(path.join(ROOT, "results/01-basic.json"), JSON.stringify(results, null, 2));
console.log("=== API NEWLINE ===");
console.log(JSON.stringify(results.apiNewline, null, 2));
console.log("=== GIT PROJECT IDS ===");
console.log(JSON.stringify(results.gitProjectIds, null, 2));
console.log("=== AGENTS v2.6.7 (length) ===", results.agents["v2.6.7"].length);
console.log("=== AGENTS v2.7.0 (length) ===", results.agents["v2.7.0"].length);
