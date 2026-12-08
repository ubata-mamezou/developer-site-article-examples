import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { assertTestsRan, parseAuditResult } from "../src/npm/npm-commands.ts";
import { setupMockNpm } from "./mock-npm-setup.ts";
import { runRepair, type RepairSteps } from "../src/repair-flow.ts";
import { issueMarker, readCandidates, writeCandidates, type IssueCandidate } from "../src/github/issue/issue-candidates.ts";
import { publishIssues } from "../src/github/issue/issue-publisher.ts";
import { findAuditIssues } from "../src/npm/npm-audit-issues.ts";
import { planOutdated } from "../src/npm/npm-outdated.ts";
import { assertManifestChanges } from "../src/npm/npm-project.ts";
import { assertNoNewVulnerabilities, auditFindings } from "../src/npm/npm-audit-policy.ts";
import { assertAuditableLock, closeResolved } from "../src/github/issue/issue-close.ts";

const script = fileURLToPath(new URL("../src/cli/audit-fix.ts", import.meta.url));

test("監査結果とIssueの脆弱性IDを照合し解消分のみクローズする", async () => {
  const commit = "a".repeat(40);
  const issue = (number: number, project: string, identifier: string) => {
    const candidate: IssueCandidate = { kind: "vulnerability", project, package: "cross-spawn", identifier, summary: "" };
    return { number, title: "[vulnerability] cross-spawn", user: { login: "github-actions[bot]" },
      body: `${issueMarker(candidate)}\n\n対象: \`${project}\`\n\nパッケージ: \`cross-spawn\`\n\n識別子: \`${identifier}\`` };
  };
  const issues = [issue(1, "project", "GHSA-AAAA-BBBB-CCCC"), issue(2, "project", "GHSA-DDDD-EEEE-FFFF"),
    issue(3, "other", "GHSA-AAAA-BBBB-CCCC"), issue(4, "project", "CVE-2026-12345")];
  const report = { auditReportVersion: 2, metadata: { vulnerabilities: { total: 1 } }, vulnerabilities: {
    "cross-spawn": { nodes: ["node_modules/cross-spawn"], via: [
      { source: 123, title: "vulnerability", url: "https://github.com/advisories/GHSA-dddd-eeee-ffff" },
    ] },
  } };
  const patches: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === "PATCH") { patches.push(url); return Response.json({}); }
    if (url.includes("/git/ref/")) return Response.json({ object: { sha: commit } });
    return Response.json(issues);
  };
  await closeResolved(report, "project", commit, "main", "https://api.github.com", "owner/repo", "token", fakeFetch);
  assert.deepEqual(patches, ["https://api.github.com/repos/owner/repo/issues/1"]);
  const staleFetch: typeof fetch = async (input, init) => {
    if (init?.method === "PATCH") throw new Error("PATCHは禁止");
    if (String(input).includes("/git/ref/")) return Response.json({ object: { sha: "b".repeat(40) } });
    return Response.json(issues);
  };
  await assert.rejects(() => closeResolved(report, "project", commit, "main",
    "https://api.github.com", "owner/repo", "token", staleFetch), /既定ブランチが更新/);
  await assert.rejects(() => closeResolved({ ...report, vulnerabilities: {} }, "project", commit, "main",
    "https://api.github.com", "owner/repo", "token", fakeFetch), /脆弱性一覧が不正/);
});

test("Issueの全ページを取得してから解消済みをクローズし、監査やAPIの異常では停止する", async () => {
  const commit = "a".repeat(40);
  const candidate: IssueCandidate = {
    kind: "vulnerability", project: "project", package: "cross-spawn", identifier: "GHSA-AAAA-BBBB-CCCC", summary: "",
  };
  const issue = { number: 101, title: "[vulnerability] cross-spawn", user: { login: "github-actions[bot]" },
    body: `${issueMarker(candidate)}\n対象: \`project\`\nパッケージ: \`cross-spawn\`\n識別子: \`${candidate.identifier}\`` };
  const report = { auditReportVersion: 2, metadata: { vulnerabilities: { total: 0 } }, vulnerabilities: {} };
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "PATCH") return Response.json({});
    if (url.includes("/git/ref/")) return Response.json({ object: { sha: commit } });
    if (new URL(url).searchParams.get("page") === "1") return Response.json(Array.from({ length: 100 }, () => ({})));
    return Response.json([issue]);
  };
  await closeResolved(report, "project", commit, "main", "https://api.github.com", "owner/repo", "token", fetcher);
  assert.ok(requests.findIndex((entry) => entry.includes("page=2")) < requests.findIndex((entry) => entry.startsWith("PATCH")));
  const failing: typeof fetch = async () => new Response(null, { status: 500 });
  await assert.rejects(() => closeResolved(report, "project", commit, "main",
    "https://api.github.com", "owner/repo", "token", failing), /HTTP 500/);
  await assert.rejects(() => closeResolved({ ...report, error: {} }, "project", commit, "main",
    "https://api.github.com", "owner/repo", "token", fetcher), /脆弱性一覧が不正/);
  assert.throws(() => assertAuditableLock({ lockfileVersion: 3, packages: { "": {}, "node_modules/foo": {} } }),
    /監査できない依存関係/);
});

function fixture() {
  const temp = mkdtempSync(path.join(tmpdir(), "audit-fix-test-"));
  const repo = path.join(temp, "repo");
  mkdirSync(path.join(repo, "project"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(path.join(repo, "project", "package.json"), '{"name":"example","version":"1.0.0","scripts":{"build":"build","test":"test"}}\n');
  writeFileSync(path.join(repo, "project", "package-lock.json"), '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}\n');
  writeFileSync(path.join(repo, "other.txt"), "old\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  return { temp, repo, git, cleanup: () => rmSync(temp, { recursive: true, force: true }) };
}

test("監査検証CLIはlockfileと監査結果の異常を拒否する", () => {
  const f = fixture();
  try {
    const inputCli = fileURLToPath(new URL("../src/cli/validate-audit-input.ts", import.meta.url));
    const reportCli = fileURLToPath(new URL("../src/cli/validate-audit-report.ts", import.meta.url));
    const reportFile = path.join(f.temp, "audit-report.json");
    const run = (cli: string, ...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: f.repo, encoding: "utf8" });
    const valid = { auditReportVersion: 2, metadata: { vulnerabilities: { total: 0 } }, vulnerabilities: {} };

    assert.equal(run(inputCli, "project").status, 0);
    writeFileSync(reportFile, JSON.stringify(valid));
    assert.equal(run(reportCli, "project", reportFile, "0").status, 0);
    writeFileSync(reportFile, JSON.stringify({
      auditReportVersion: 2, metadata: { vulnerabilities: { total: 1 } },
      vulnerabilities: { example: { nodes: ["node_modules/example"], via: [
        { source: 123, title: "test", url: "https://github.com/advisories/GHSA-abcd-efgh-ijkl" },
      ] } },
    }));
    assert.equal(run(reportCli, "project", reportFile, "1").status, 0);
    writeFileSync(reportFile, JSON.stringify(valid));
    const inconsistent = run(reportCli, "project", reportFile, "1");
    assert.notEqual(inconsistent.status, 0);
    assert.match(inconsistent.stderr, /不整合/);
    writeFileSync(reportFile, JSON.stringify({ ...valid, vulnerabilities: { broken: {} } }));
    const malformed = run(reportCli, "project", reportFile, "0");
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /脆弱性一覧が不正/);
    writeFileSync(path.join(f.repo, "project", "package-lock.json"), '{"lockfileVersion":3,"packages":{"":{},"node_modules/foo":{}}}');
    const badLock = run(inputCli, "project");
    assert.notEqual(badLock.status, 0);
    assert.match(badLock.stderr, /監査できない依存関係/);
  } finally {
    f.cleanup();
  }
});

test("IssueクローズCLIは不正な監査結果や接続情報を拒否する", () => {
  const f = fixture();
  try {
    const cli = fileURLToPath(new URL("../src/cli/close-issues.ts", import.meta.url));
    const reportFile = path.join(f.temp, "audit-report.json");
    const run = () => spawnSync(process.execPath, [cli, reportFile, "project", "a".repeat(40), "main"], {
      cwd: f.repo, encoding: "utf8",
      env: { ...process.env, GITHUB_API_URL: "", GITHUB_REPOSITORY: "", GITHUB_TOKEN: "" },
    });
    writeFileSync(reportFile, "[]");
    const malformed = run();
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /npm監査のJSONが不正/);
    writeFileSync(reportFile, "{}");
    const missingCredentials = run();
    assert.notEqual(missingCredentials.status, 0);
    assert.match(missingCredentials.stderr, /GitHub APIの接続情報/);
  } finally {
    f.cleanup();
  }
});

type Fixture = ReturnType<typeof fixture>;

function candidate(f: Fixture, file: string, content: string): string {
  const target = path.join(f.repo, file);
  const original = readFileSync(target);
  writeFileSync(target, content);
  const patch = f.git("diff", "--", file);
  writeFileSync(target, original);
  const patchFile = path.join(f.temp, "candidate.patch");
  writeFileSync(patchFile, patch);
  return patchFile;
}

function apply(f: Fixture, project: string, patchFile: string) {
  return spawnSync(process.execPath, [script, "apply", project, patchFile], {
    cwd: f.repo,
    encoding: "utf8",
  });
}

function prepareWithFakeNpm(
  f: Fixture, failAfterFix: boolean, project = "project", auditClean = false, updatesFile?: string, unresolved = false,
  environment: NodeJS.ProcessEnv = {},
) {
  const bin = path.join(f.temp, "bin");
  setupMockNpm(bin);
  const patch = path.join(f.temp, "generated.patch");
  const args = [script, "prepare", project, patch];
  if (updatesFile) args.push(updatesFile);
  const result = spawnSync(process.execPath, args, {
    cwd: f.repo,
    encoding: "utf8",
    env: {
      ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      FAIL_AFTER_FIX: failAfterFix ? "1" : "0", AUDIT_CLEAN: auditClean ? "1" : "0",
      MOCK_FIX_UNRESOLVED: unresolved ? "1" : "0",
      ...environment,
    },
  });
  return { result, patch };
}

test("Issue候補を検証し、既存Issueと同一実行内の重複を作らない", async () => {
  const f = fixture();
  try {
    const candidate: IssueCandidate = {
      kind: "vulnerability", project: "project", package: "example",
      identifier: "GHSA-abcd-efgh-ijkl", summary: "修正版は未確認",
    };
    const file = path.join(f.temp, "issues.json");
    writeCandidates(file, [candidate, candidate]);
    const requests: string[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      requests.push(init?.method ?? "GET");
      if (init?.method === "POST") return Response.json({ number: 1 }, { status: 201 });
      return Response.json([]);
    };
    await publishIssues(readCandidates(file), "https://api.github.com", "owner/repo", "token", fakeFetch);
    assert.deepEqual(requests, ["GET", "POST"]);
    const existingFetch: typeof fetch = async (_url, init) => {
      assert.notEqual(init?.method, "POST");
      return Response.json([{ body: issueMarker(candidate) }]);
    };
    await publishIssues([{ ...candidate, summary: "修正版は公開済みですが、待機期間内です。" }],
      "https://api.github.com", "owner/repo", "token", existingFetch);
  } finally {
    f.cleanup();
  }
});

test("試行用の統合は複数ブランチをmainに反映して削除し、変更されたブランチを拒否する", () => {
  const f = fixture();
  try {
    mkdirSync(path.join(f.repo, "second"));
    for (const file of ["package.json", "package-lock.json"]) {
      copyFileSync(path.join(f.repo, "project", file), path.join(f.repo, "second", file));
    }
    f.git("add", "second");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "second project");
    const base = f.git("rev-parse", "HEAD").trim();
    const remote = path.join(f.temp, "remote.git");
    execFileSync("git", ["init", "--bare", "-q", remote]);
    f.git("remote", "add", "origin", remote);
    f.git("push", "-q", "origin", "HEAD:refs/heads/main");
    const records = path.join(f.temp, "records");
    mkdirSync(records);
    const commits = new Map<string, string>();
    for (const project of ["project", "second"]) {
      const branch = `updates/${project}-123-1`;
      f.git("switch", "--detach", base);
      f.git("switch", "-c", branch);
      for (const file of ["package.json", "package-lock.json"]) {
        const target = path.join(f.repo, project, file);
        writeFileSync(target, readFileSync(target, "utf8").replaceAll("1.0.0", "1.0.1"));
      }
      f.git("add", project);
      f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "update");
      const commit = f.git("rev-parse", "HEAD").trim();
      commits.set(project, commit);
      f.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      const dir = path.join(records, project);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "audit-branch.json"), JSON.stringify({ project, branch, commit }));
    }
    f.git("switch", "--detach", base);
    const script = fileURLToPath(new URL("../src/cli/audit-branches.ts", import.meta.url));
    const env = { ...process.env, GITHUB_SHA: base, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
    const firstRecord = path.join(records, "project", "audit-branch.json");
    const originalRecord = readFileSync(firstRecord, "utf8");
    writeFileSync(firstRecord, JSON.stringify({
      project: "project", branch: "updates/project-123-1", commit: "0".repeat(40),
    }));
    const changed = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /ブランチが作成後に変更/);
    assert.equal(f.git("ls-remote", "--heads", "origin", "refs/heads/main").split(/\s+/)[0], base);
    writeFileSync(firstRecord, originalRecord);
    const premature = spawnSync(process.execPath, [script, "delete", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(premature.status, 0);
    assert.notEqual(f.git("ls-remote", "--heads", "origin", "refs/heads/updates/project-123-1").trim(), "");
    const merged = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(readFileSync(path.join(f.repo, "project", "package.json"), "utf8"), /1\.0\.1/);
    assert.match(readFileSync(path.join(f.repo, "second", "package.json"), "utf8"), /1\.0\.1/);
    const main = f.git("ls-remote", "--heads", "origin", "refs/heads/main").split(/\s+/)[0];
    assert.equal(main, f.git("rev-parse", "HEAD").trim());
    for (const project of ["project", "second"]) {
      const branch = `updates/${project}-123-1`;
      assert.notEqual(f.git("ls-remote", "--heads", "origin", `refs/heads/${branch}`).trim(), "");
      f.git("merge-base", "--is-ancestor", commits.get(project)!, main);
    }
    const deleteRepo = path.join(f.temp, "delete-repo");
    execFileSync("git", ["clone", "-q", "--branch", "main", remote, deleteRepo]);
    execFileSync("git", ["switch", "--detach", base], { cwd: deleteRepo });
    writeFileSync(firstRecord, JSON.stringify({
      project: "project", branch: "updates/project-123-1", commit: "0".repeat(40),
    }));
    const changedBeforeDelete = spawnSync(process.execPath, [script, "delete", records], { cwd: deleteRepo, encoding: "utf8", env });
    assert.notEqual(changedBeforeDelete.status, 0);
    assert.match(changedBeforeDelete.stderr, /ブランチが変更されたため削除しません/);
    writeFileSync(firstRecord, originalRecord);
    const deleted = spawnSync(process.execPath, [script, "delete", records], { cwd: deleteRepo, encoding: "utf8", env });
    assert.equal(deleted.status, 0, deleted.stderr);
    for (const project of ["project", "second"]) {
      assert.equal(f.git("ls-remote", "--heads", "origin",
        `refs/heads/updates/${project}-123-1`).trim(), "");
    }
    const branch = "updates/project-123-1";
    f.git("push", "-q", "origin", `${commits.get("project")}:refs/heads/${branch}`);
    f.git("switch", "--detach", base);
    const outdated = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(outdated.status, 0);
    assert.match(outdated.stderr, /mainが更新/);
    assert.notEqual(f.git("ls-remote", "--heads", "origin", `refs/heads/${branch}`).trim(), "");
  } finally {
    f.cleanup();
  }
});

test("試行用統合では成果物なしは変更なし、誤ったブランチ名は停止する", () => {
  const f = fixture();
  try {
    const records = path.join(f.temp, "records");
    mkdirSync(records);
    const script = fileURLToPath(new URL("../src/cli/audit-branches.ts", import.meta.url));
    const env = { ...process.env, GITHUB_SHA: f.git("rev-parse", "HEAD").trim(),
      GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
    const empty = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /統合するブランチはありません/);
    writeFileSync(path.join(records, "audit-branch.json"),
      JSON.stringify({ project: "project", branch: "main", commit: env.GITHUB_SHA }));
    const invalid = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /ブランチ情報が不正/);
    writeFileSync(path.join(records, "audit-branch.json"),
      JSON.stringify({ project: "project", branch: "bad name", commit: env.GITHUB_SHA }));
    const invalidRef = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(invalidRef.status, 0);
  } finally {
    f.cleanup();
  }
});

test("ブランチ削除が失敗した場合はmainに反映済みであることを保持して失敗する", () => {
  const f = fixture();
  try {
    const base = f.git("rev-parse", "HEAD").trim();
    const remote = path.join(f.temp, "remote.git");
    execFileSync("git", ["init", "--bare", "-q", remote]);
    execFileSync("git", ["--git-dir", remote, "config", "receive.denyDeletes", "true"]);
    f.git("remote", "add", "origin", remote);
    f.git("push", "-q", "origin", "HEAD:refs/heads/main");
    const branch = "automation-fix/audit-fix_project-123-1";
    f.git("switch", "-c", branch);
    for (const file of ["package.json", "package-lock.json"]) {
      const target = path.join(f.repo, "project", file);
      writeFileSync(target, readFileSync(target, "utf8").replaceAll("1.0.0", "1.0.1"));
    }
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "update");
    const commit = f.git("rev-parse", "HEAD").trim();
    f.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    f.git("switch", "--detach", base);
    const records = path.join(f.temp, "records");
    mkdirSync(records);
    writeFileSync(path.join(records, "audit-branch.json"), JSON.stringify({ project: "project", branch, commit }));
    const script = fileURLToPath(new URL("../src/cli/audit-branches.ts", import.meta.url));
    const env = { ...process.env, GITHUB_SHA: base, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
    const merged = spawnSync(process.execPath, [script, "merge", records], { cwd: f.repo, encoding: "utf8", env });
    assert.equal(merged.status, 0, merged.stderr);
    const result = spawnSync(process.execPath, [script, "delete", records], { cwd: f.repo, encoding: "utf8", env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /main反映後にブランチの削除が失敗/);
    const main = f.git("ls-remote", "--heads", "origin", "refs/heads/main").split(/\s+/)[0];
    f.git("merge-base", "--is-ancestor", commit, main);
    assert.equal(f.git("ls-remote", "--heads", "origin", `refs/heads/${branch}`).split(/\s+/)[0], commit);
  } finally {
    f.cleanup();
  }
});

test("並列プロジェクト間でIssue候補が取り違えられた場合はGitHub APIを呼ぶ前に停止する", () => {
  const f = fixture();
  try {
    const candidate: IssueCandidate = {
      kind: "vulnerability", project: "mcp-server_http", package: "cross-spawn",
      identifier: "GHSA-GHV9-86VM-4V8M", summary: "修正版の確認が必要です。",
    };
    const file = path.join(f.temp, "issues.json");
    writeCandidates(file, [candidate]);
    assert.deepEqual(readCandidates(file, "mcp-server_http"), [candidate]);
    assert.throws(() => readCandidates(file, "mcp-agent-bridge"), /対象外のプロジェクト/);
    const publisher = fileURLToPath(new URL("../src/cli/publish-issues.ts", import.meta.url));
    const result = spawnSync(process.execPath, [publisher, file, "mcp-agent-bridge"], {
      cwd: f.repo, encoding: "utf8",
      env: { ...process.env, GITHUB_API_URL: "", GITHUB_REPOSITORY: "", GITHUB_TOKEN: "" },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /対象外のプロジェクト/);
    assert.doesNotMatch(result.stderr, /接続情報/);
    const missingProject = spawnSync(process.execPath, [publisher, file], { cwd: f.repo, encoding: "utf8" });
    assert.notEqual(missingProject.status, 0);
    assert.match(missingProject.stderr, /対象プロジェクトを指定/);
  } finally {
    f.cleanup();
  }
});

test("outdatedのpeer依存を更新・検証し、禁止設定では差分適用を拒否する", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    const originalManifest = '{"name":"example","version":"1.0.0","scripts":{"build":"build","test":"test"},"peerDependencies":{"library":"^1.2.3"}}\n';
    const originalLock = '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0","peerDependencies":{"library":"^1.2.3"}},"node_modules/library":{"version":"1.2.3"}}}\n';
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "dependencies");
    const updates = path.join(f.temp, "updates.json");
    writeFileSync(updates, JSON.stringify([{ package: "library", current: "1.2.3", target: "1.3.0" }]));
    const { result, patch } = prepareWithFakeNpm(f, false, "project", true, updates);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).peerDependencies.library, "^1.3.0");
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).packages["node_modules/library"].version, "1.3.0");
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    const rejected = spawnSync(process.execPath, [script, "apply", "project", patch], {
      cwd: f.repo, encoding: "utf8", env: { ...process.env, AUTO_MINOR: "false", AUTO_PATCH: "true" },
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /許可されていない変更/);
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    const accepted = spawnSync(process.execPath, [script, "apply", "project", patch], {
      cwd: f.repo, encoding: "utf8", env: { ...process.env, AUTO_MINOR: "true", AUTO_PATCH: "true" },
    });
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally {
    f.cleanup();
  }
});

test("監査修正が未解決でもoutdated更新と合わせて再監査を通過すれば候補を作る", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    writeFileSync(manifest, '{"name":"example","version":"1.0.0","scripts":{"build":"build","test":"test"},"dependencies":{"library":"1.2.3"}}\n');
    writeFileSync(lock, '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0","dependencies":{"library":"1.2.3"}},"node_modules/library":{"version":"1.2.3"}}}\n');
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "dependencies");
    const updates = path.join(f.temp, "updates.json");
    writeFileSync(updates, JSON.stringify([{ package: "library", current: "1.2.3", target: "1.3.0" }]));
    const { result, patch } = prepareWithFakeNpm(f, false, "project", false, updates, true);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).dependencies.library, "1.3.0");
    assert.match(readFileSync(patch, "utf8"), /project\/package-lock\.json/);
  } finally {
    f.cleanup();
  }
});

function auditWith(...sources: number[]) {
  return {
    metadata: { vulnerabilities: { total: sources.length ? 1 : 0 } },
    vulnerabilities: sources.length ? {
      example: {
        severity: "high", nodes: ["node_modules/example"],
        via: sources.map((source) => ({ source, severity: "high", range: "<2.0.0" })),
      },
    } : {},
  };
}

test("残存件数ではなくadvisory・影響箇所・深刻度で監査の悪化を判定する", () => {
  const baseline = auditFindings(auditWith(1, 2));
  assert.doesNotThrow(() => assertNoNewVulnerabilities(baseline, auditWith(2)));
  assert.doesNotThrow(() => assertNoNewVulnerabilities(baseline, auditWith()));
  assert.throws(() => assertNoNewVulnerabilities(baseline, auditWith(3)), /脆弱性の追加/);
  const worse = auditWith(1);
  worse.vulnerabilities.example!.severity = "critical";
  assert.throws(() => assertNoNewVulnerabilities(baseline, worse), /深刻度の上昇/);
  const moved = auditWith(1);
  moved.vulnerabilities.example!.nodes.push("node_modules/parent/node_modules/example");
  assert.throws(() => assertNoNewVulnerabilities(baseline, moved), /脆弱性の追加/);
  assert.throws(() => auditFindings({ metadata: { vulnerabilities: { total: 1 } } }), /一覧が不正/);
});

test("一部の脆弱性が残っても取り込める修正の差分を保存する", () => {
  const f = fixture();
  try {
    const { result, patch } = prepareWithFakeNpm(f, false, "project", false, undefined, true, {
      MOCK_AUDIT_BEFORE: JSON.stringify(auditWith(1, 2)),
      MOCK_AUDIT_AFTER: JSON.stringify(auditWith(2)),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /脆弱性が1件残っています/);
    assert.match(readFileSync(patch, "utf8"), /project\/package-lock\.json/);
    assert.equal(JSON.parse(readFileSync(path.join(f.repo, "project", "package.json"), "utf8")).version, "1.0.1");
  } finally {
    f.cleanup();
  }
});

test("待機中などで修正差分がなければ変更なしで終了し脆弱性未検出とは表示しない", () => {
  const f = fixture();
  try {
    const outputs = path.join(f.temp, "outputs");
    const { result, patch } = prepareWithFakeNpm(f, false, "project", false, undefined, true, {
      MOCK_FIX_NO_CHANGE: "1", GITHUB_OUTPUT: outputs,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /取り込み可能な変更はありません/);
    assert.doesNotMatch(result.stdout, /脆弱性は検出されませんでした/);
    assert.match(result.stderr, /脆弱性が1件残っています/);
    assert.equal(readFileSync(outputs, "utf8"), "changed=false\n");
    assert.equal(f.git("status", "--porcelain"), "");
    assert.throws(() => readFileSync(patch), { code: "ENOENT" });
  } finally {
    f.cleanup();
  }
});

test("更新後に別の脆弱性が出た場合は件数が同じでも差分を保存しない", () => {
  const f = fixture();
  try {
    const { result, patch } = prepareWithFakeNpm(f, false, "project", false, undefined, true, {
      MOCK_AUDIT_AFTER: JSON.stringify(auditWith(2)),
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /脆弱性の追加/);
    assert.throws(() => readFileSync(patch), { code: "ENOENT" });
  } finally {
    f.cleanup();
  }
});

test("実npmは待機日数を守り、修正可能・待機中・修正版なしが混在しても処理できる", { timeout: 300_000 }, async () => {
  const f = fixture();
  const server = createServer();
  const tarballs = new Map<string, Buffer>();
  const packuments = new Map<string, object>();
  const unknownRequests: string[] = [];
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const registry = `http://127.0.0.1:${address.port}`;
    const config = path.join(f.temp, "empty.npmrc");
    writeFileSync(config, "");
    const environment = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/^npm_config_/i.test(name) && name !== "NODE_TEST_CONTEXT")),
      NPM_CONFIG_REGISTRY: registry, NPM_CONFIG_CACHE: path.join(f.temp, "cache"),
      NPM_CONFIG_USERCONFIG: config, NPM_CONFIG_GLOBALCONFIG: path.join(f.temp, "global.npmrc"),
      NPM_CONFIG_MIN_RELEASE_AGE: "7", NPM_CONFIG_MIN_RELEASE_AGE_EXCLUDE: "",
      NPM_CONFIG_FORCE: "false", NPM_CONFIG_BEFORE: "", NPM_CONFIG_AUDIT_LEVEL: "info",
      NPM_CONFIG_UPDATE_NOTIFIER: "false", NPM_CONFIG_FETCH_RETRIES: "0",
      GITHUB_OUTPUT: path.join(f.temp, "outputs"),
    };
    const run = (command: string, args: string[], cwd: string) => new Promise<{
      status: number | null; stdout: string; stderr: string;
    }>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd, env: environment, shell: process.platform === "win32" && command === "npm.cmd",
        timeout: 120_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
    server.on("request", (request, response) => {
      const url = request.url ?? "";
      if (request.method === "POST" && url === "/-/npm/v1/security/advisories/bulk") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = Buffer.concat(chunks);
          const requested = JSON.parse((request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString());
          const report = Object.fromEntries(["eligible", "waiting", "unfixed"].flatMap((name, index) =>
            requested[name]?.includes("1.0.0") ? [[name, [{
              id: index + 1, title: `test ${name}`, url: `https://example.invalid/advisory/${index + 1}`,
              severity: "high", vulnerable_versions: "<1.0.1",
            }]]] : []));
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify(report));
        });
        return;
      }
      const tarball = tarballs.get(url);
      if (tarball) {
        response.end(tarball);
        return;
      }
      const packument = packuments.get(url);
      response.setHeader("Content-Type", "application/json");
      if (packument) {
        response.end(JSON.stringify(packument));
        return;
      }
      unknownRequests.push(`${request.method} ${url}`);
      response.statusCode = 404;
      response.end('{"error":"Not found"}');
    });
    const packages: Record<string, object> = {};
    for (const [name, releases] of Object.entries({
      eligible: [["1.0.0", 30], ["1.0.1", 8], ["1.0.2", 1]],
      waiting: [["1.0.0", 30], ["1.0.1", 1]],
      unfixed: [["1.0.0", 30]],
    } satisfies Record<string, [string, number][]>)) {
      const source = path.join(f.temp, name);
      mkdirSync(source);
      const versions: Record<string, object> = {};
      const time: Record<string, string> = {};
      for (const [version, days] of releases) {
        writeFileSync(path.join(source, "package.json"), JSON.stringify({ name, version }));
        const packed = await run(process.platform === "win32" ? "npm.cmd" : "npm",
          ["pack", "--ignore-scripts", "--offline", "--json"], source);
        assert.equal(packed.status, 0, packed.stderr);
        const tarball = readFileSync(path.join(source, `${name}-${version}.tgz`));
        const url = `/${name}/-/${name}-${version}.tgz`;
        tarballs.set(url, tarball);
        const dist = { tarball: `${registry}${url}`, integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}` };
        versions[version] = { name, version, dist };
        time[version] = new Date(Date.now() - days * 86_400_000).toISOString();
        if (version === "1.0.0") packages[`node_modules/${name}`] = { version, resolved: dist.tarball, integrity: dist.integrity };
      }
      packuments.set(`/${name}`, { name, versions, time, "dist-tags": { latest: releases.at(-1)![0] } });
    }
    const project = path.join(f.repo, "project");
    const dependencies = { eligible: "^1.0.0", waiting: "^1.0.0", unfixed: "^1.0.0" };
    const manifest = { name: "example", version: "1.0.0", scripts: { build: "node --version", test: "node --test check.cjs" }, dependencies };
    writeFileSync(path.join(project, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(path.join(project, "package-lock.json"), JSON.stringify({
      name: "example", version: "1.0.0", lockfileVersion: 3,
      packages: { "": manifest, ...packages },
    }, null, 2) + "\n");
    writeFileSync(path.join(project, "check.cjs"), "require('node:test')('example', () => {});\n");
    writeFileSync(path.join(project, ".gitignore"), "node_modules/\n");
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "registry fixture");
    const patch = path.join(f.temp, "real.patch");
    const prepared = await run(process.execPath, [script, "prepare", "project", patch], f.repo);
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
    const lockFile = path.join(project, "package-lock.json");
    const updated = JSON.parse(readFileSync(lockFile, "utf8"));
    assert.equal(updated.packages["node_modules/eligible"].version, "1.0.1");
    assert.equal(updated.packages["node_modules/waiting"].version, "1.0.0");
    assert.equal(updated.packages["node_modules/unfixed"].version, "1.0.0");
    assert.equal(updated.version, "1.0.1");
    assert.ok(readFileSync(patch).length > 0);
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "accepted fixes");
    const unchangedPatch = path.join(f.temp, "unchanged.patch");
    const unchanged = await run(process.execPath, [script, "prepare", "project", unchangedPatch], f.repo);
    assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
    assert.match(unchanged.stdout, /取り込み可能な変更はありません/);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.throws(() => readFileSync(unchangedPatch), { code: "ENOENT" });
    assert.deepEqual(unknownRequests, []);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    f.cleanup();
  }
});

test("Issue候補が不正またはGitHub APIが失敗した場合は停止する", async () => {
  const f = fixture();
  try {
    const file = path.join(f.temp, "issues.json");
    writeFileSync(file, '[{"kind":"vulnerability","project":"../private","package":"x","identifier":"1","summary":"x"}]');
    assert.throws(() => readCandidates(file), /形式が不正/);
    const failure: typeof fetch = async () => new Response(null, { status: 403 });
    await assert.rejects(
      () => publishIssues([], "https://api.github.com", "owner/repo", "token", failure),
      /HTTP 403/,
    );
  } finally {
    f.cleanup();
  }
});

test("安全なパッチ版がないadvisoryだけをIssue候補にする", () => {
  const report = {
    vulnerabilities: {
      example: {
        via: [{ source: 123, title: "CVE-2026-1234", range: "<1.2.5" }],
        nodes: ["node_modules/example"],
      },
    },
  };
  const lock = { packages: { "node_modules/example": { version: "1.2.3" } } };
  const missing = findAuditIssues("project", report, lock, () => ["1.2.4", "1.3.0"]);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].identifier, "CVE-2026-1234");
  assert.match(missing[0].summary, /1\.2\.3/);
  assert.match(missing[0].summary, /修正版候補 1\.3\.0 が公開されています/);
  const noFix = findAuditIssues("project", report, lock, () => ["1.2.3", "1.2.4"]);
  assert.match(noFix[0].summary, /修正版は一覧に見つかりません/);
  assert.deepEqual(findAuditIssues("project", report, lock, () => ["1.2.5", "2.0.0"]), []);
});

test("待機期間内の修正版はマイナー・パッチのどちらでも公開済みと表示する", () => {
  for (const version of ["7.1.0", "7.0.7"]) {
    const report = {
      vulnerabilities: {
        "cross-spawn": {
          via: [{ source: 1250823, url: "https://github.com/advisories/GHSA-ghv9-86vm-4v8m", range: `>=7.0.0 <${version}` }],
          nodes: ["node_modules/cross-spawn"],
          fixBlockedByReleaseAge: { version, before: "2026-11-24T00:00:00Z" },
        },
      },
    };
    const lock = { packages: { "node_modules/cross-spawn": { version: "7.0.6" } } };
    const candidates = findAuditIssues("mcp-agent-bridge", report, lock, () => {
      throw new Error("npmが待機中の修正候補を示している場合、バージョン一覧の取得は不要");
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].identifier, "GHSA-GHV9-86VM-4V8M");
    assert.equal(candidates[0].summary,
      `修正候補 ${version} は公開されていますが、公開後の待機期間内のため取り込みを保留しています。`);
    report.vulnerabilities["cross-spawn"].fixBlockedByReleaseAge.before = "invalid";
    assert.throws(() => findAuditIssues("mcp-agent-bridge", report, lock, () => []), /公開後待機情報が不正/);
  }
});

test("既存Issueが次のページにあっても翌日の同一脆弱性を重複作成しない", async () => {
  const candidate: IssueCandidate = {
    kind: "vulnerability", project: "mcp-agent-bridge", package: "cross-spawn",
    identifier: "GHSA-GHV9-86VM-4V8M", summary: "公開後の待機期間内です。",
  };
  const urls: string[] = [];
  const existingFetch: typeof fetch = async (url, init) => {
    assert.notEqual(init?.method, "POST");
    urls.push(String(url));
    return Response.json(urls.length === 1
      ? Array.from({ length: 100 }, () => ({ body: null }))
      : [{ body: issueMarker(candidate) }]);
  };
  await publishIssues([candidate], "https://api.github.com", "owner/repo", "token", existingFetch);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].includes("state=open"));
  assert.ok(urls[1].endsWith("page=2"));
});

test("インストール済みバージョンを特定できない場合は未確認のIssue候補にする", () => {
  const report = {
    vulnerabilities: {
      example: {
        via: [{ source: 123, url: "https://github.com/advisories/GHSA-abcd-efgh-ijkl", range: "<2.0.0" }],
        nodes: ["node_modules/example"],
      },
    },
  };
  const result = findAuditIssues("project", report, { packages: {} }, () => {
    throw new Error("バージョン一覧の取得は不要");
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].identifier, "GHSA-ABCD-EFGH-IJKL");
  assert.match(result[0].summary, /未確認/);
});

test("最新がメジャー更新でも許可された同一メジャー内の更新を選ぶ", () => {
  const manifest = { dependencies: { example: "^1.2.3" } };
  const outdated = { example: { current: "1.2.3", latest: "2.0.0" } };
  const versions = () => ["1.2.4", "1.3.2", "2.0.0"];
  const both = planOutdated("project", manifest, outdated, versions, { minor: true, patch: true });
  assert.deepEqual(both.updates, [{ package: "example", current: "1.2.3", target: "1.3.2" }]);
  assert.equal(both.issues[0].identifier, "major-2");
  const patchOnly = planOutdated("project", manifest, outdated, versions, { minor: false, patch: true });
  assert.deepEqual(patchOnly.updates, [{ package: "example", current: "1.2.3", target: "1.2.4" }]);
  assert.ok(patchOnly.issues.some((item) => item.identifier === "minor-1.3"));
});

test("wantedがlatestタグより新しい場合も範囲内の更新を選ぶ", () => {
  const manifest = { dependencies: { example: "^1.2.3" } };
  const outdated = { example: { current: "1.2.3", wanted: "1.2.5", latest: "1.2.4" } };
  const result = planOutdated("project", manifest, outdated, () => ["1.2.4", "1.2.5"], { minor: true, patch: true });
  assert.deepEqual(result.updates, [{ package: "example", current: "1.2.3", target: "1.2.5" }]);
});

test("更新禁止のバージョンとサポート外の依存指定はIssue候補にする", () => {
  const outdated = { example: { current: "1.2.3", latest: "1.3.0" } };
  const versions = () => ["1.2.4", "1.3.0"];
  const disabled = planOutdated("project", { peerDependencies: { example: "~1.2.3" } },
    outdated, versions, { minor: false, patch: false });
  assert.deepEqual(disabled.updates, []);
  assert.deepEqual(disabled.issues.map((item) => item.identifier), ["minor-1.3", "patch-1.2"]);
  const peer = planOutdated("project", { peerDependencies: { example: "~1.2.3" } },
    outdated, versions, { minor: true, patch: true });
  assert.equal(peer.updates[0].target, "1.3.0");
  const unsupported = planOutdated("project", { dependencies: { example: ">=1 <3" } },
    outdated, versions, { minor: true, patch: true });
  assert.deepEqual(unsupported.updates, []);
  assert.equal(unsupported.issues[0].identifier, "unsupported-spec");
});

test("差分検証では許可範囲の更新だけを受け入れ、メジャー更新とパッチ禁止を拒否する", () => {
  const before = { version: "1.0.0", peerDependencies: { example: "^1.2.3" } };
  const originalLock = { packages: { "node_modules/example": { version: "1.2.3" } } };
  const after = (dependency: string) => ({ version: "1.0.1", peerDependencies: { example: dependency } });
  assert.doesNotThrow(() => assertManifestChanges(before, after("^1.3.0"), "1.0.1", originalLock, { minor: true, patch: false }));
  assert.throws(() => assertManifestChanges(before, after("^2.0.0"), "1.0.1", originalLock, { minor: true, patch: true }));
  assert.throws(() => assertManifestChanges(before, after("^1.2.4"), "1.0.1", originalLock, { minor: true, patch: false }));
  assert.throws(() => assertManifestChanges(before, after("~1.3.0"), "1.0.1", originalLock, { minor: true, patch: true }));
});

test("模擬レジストリの検査結果からIssueと更新候補を作る", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    writeFileSync(manifest, '{"name":"example","version":"1.0.0","scripts":{"build":"build","test":"test"},"dependencies":{"library":"1.2.3"}}\n');
    writeFileSync(lock, '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0","dependencies":{"library":"1.2.3"}},"node_modules/library":{"version":"1.2.3"}}}\n');
    f.git("add", "project");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "dependencies");
    const bin = path.join(f.temp, "bin");
    setupMockNpm(bin);
    const issues = path.join(f.temp, "issues.json");
    const updates = path.join(f.temp, "updates.json");
    const scanner = fileURLToPath(new URL("../src/cli/npm-inspect.ts", import.meta.url));
    const result = spawnSync(process.execPath, [scanner, "project", issues, updates], {
      cwd: f.repo, encoding: "utf8",
      env: {
        ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AUDIT_CLEAN: "1",
        AUTO_MINOR: "false", AUTO_PATCH: "true",
        GITHUB_OUTPUT: path.join(f.temp, "outputs"),
        MOCK_OUTDATED_REPORT: JSON.stringify({ library: { current: "1.2.3", latest: "2.0.0" } }),
        MOCK_VERSIONS: JSON.stringify({ library: ["1.2.4", "1.3.0", "2.0.0"] }),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(updates, "utf8")), [{ package: "library", current: "1.2.3", target: "1.2.4" }]);
    assert.deepEqual(readCandidates(issues).map((item) => item.identifier), ["major-2", "minor-1.3"]);
    assert.equal(readFileSync(path.join(f.temp, "outputs"), "utf8"), "issues=true\n");
  } finally {
    f.cleanup();
  }
});

test("修正フローは検知・修正・検証後に候補を保存する", () => {
  const calls: string[] = [];
  const steps: RepairSteps<string> = {
    prepare: () => { calls.push("prepare"); return "candidate"; },
    detect: (context) => { calls.push(`detect:${context}`); return { status: "needs-repair" }; },
    repair: (context) => { calls.push(`repair:${context}`); return "changed"; },
    verify: (context) => { calls.push(`verify:${context}`); },
    save: (context) => { calls.push(`save:${context}`); },
  };
  assert.deepEqual(runRepair(steps), { status: "changed" });
  assert.deepEqual(calls, ["prepare", "detect:candidate", "repair:candidate", "verify:candidate", "save:candidate"]);
});

test("変更不要または未解決の場合は修正や保存を行わない", () => {
  const calls: string[] = [];
  const steps: RepairSteps<void> = {
    prepare: () => { calls.push("prepare"); },
    detect: () => ({ status: "clean" }),
    repair: () => { calls.push("repair"); return "changed"; },
    verify: () => { calls.push("verify"); },
    save: () => { calls.push("save"); },
  };
  assert.deepEqual(runRepair(steps), { status: "unchanged" });
  assert.deepEqual(calls, ["prepare"]);
  steps.detect = () => ({ status: "unresolved", reason: "確認が必要です" });
  assert.deepEqual(runRepair(steps), { status: "unresolved", reason: "確認が必要です" });
  assert.deepEqual(calls, ["prepare", "prepare"]);
  steps.detect = () => ({ status: "needs-repair" });
  steps.repair = () => { calls.push("repair"); return "unchanged"; };
  assert.deepEqual(runRepair(steps), { status: "unchanged" });
  assert.deepEqual(calls, ["prepare", "prepare", "prepare", "repair"]);
});

test("修正や検証の失敗時は候補を保存しない", () => {
  const calls: string[] = [];
  const steps: RepairSteps<void> = {
    prepare: () => {},
    detect: () => ({ status: "needs-repair" }),
    repair: () => { calls.push("repair"); return "changed"; },
    verify: () => { calls.push("verify"); throw new Error("検証失敗"); },
    save: () => { calls.push("save"); },
  };
  assert.throws(() => runRepair(steps), /検証失敗/);
  assert.deepEqual(calls, ["repair", "verify"]);
  calls.length = 0;
  steps.repair = () => { calls.push("repair"); throw new Error("修正失敗"); };
  assert.throws(() => runRepair(steps), /修正失敗/);
  assert.deepEqual(calls, ["repair"]);
});

test("npm監査の異常なJSONや終了コードを拒否する", () => {
  const report = (total: number) => JSON.stringify({ metadata: { vulnerabilities: { total } } });
  assert.equal(parseAuditResult("project", { stdout: report(0), status: 0 }), 0);
  assert.equal(parseAuditResult("project", { stdout: report(2), status: 1 }), 2);
  for (const result of [
    { stdout: "invalid", status: 1 },
    { stdout: "{}", status: 0 },
    { stdout: report(-1), status: 1 },
    { stdout: report(0), status: 1 },
    { stdout: report(1), status: 0 },
    { stdout: report(1), status: 2 },
  ]) {
    assert.throws(() => parseAuditResult("project", result));
  }
});

test("正常なパッチバージョンとlockfile差分を適用する", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    const originalManifest = readFileSync(manifest, "utf8");
    const originalLock = readFileSync(lock, "utf8");
    const { result: prepared, patch } = prepareWithFakeNpm(f, false);
    assert.equal(prepared.status, 0, prepared.stderr);
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    const sourceDir = path.resolve(path.dirname(script), "..");
    for (const file of ["cli/audit-fix.ts", "git/git-repository.ts", "json.ts", "npm/npm-policy.ts", "npm/npm-project.ts", "npm/npm-apply.ts"]) {
      const destination = path.join(f.temp, file);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(path.join(sourceDir, file), destination);
    }
    const isolatedScript = path.join(f.temp, "cli", "audit-fix.ts");
    const result = spawnSync(process.execPath, [isolatedScript, "apply", "project", patch], {
      cwd: f.repo,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, "1.0.1");
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).packages[""].version, "1.0.1");
  } finally {
    f.cleanup();
  }
});

test("未承認の依存関係変更を拒否する", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    const originalManifest = readFileSync(manifest);
    const originalLock = readFileSync(lock);
    writeFileSync(manifest, '{"name":"example","version":"1.0.1","scripts":{"build":"build","test":"test"},"dependencies":{"unexpected":"1.0.0"}}\n');
    writeFileSync(lock, '{"version":"1.0.1","lockfileVersion":3,"packages":{"":{"version":"1.0.1"}}}\n');
    const patch = path.join(f.temp, "candidate.patch");
    writeFileSync(patch, f.git("diff", "--", "project/package.json", "project/package-lock.json"));
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    const result = apply(f, "project", patch);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /許可されていない変更.*dependencies/);
  } finally {
    f.cleanup();
  }
});

test("両ファイルの差分に含まれる不正なlockfileを拒否する", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const lock = path.join(f.repo, "project", "package-lock.json");
    const originalManifest = readFileSync(manifest);
    const originalLock = readFileSync(lock);
    writeFileSync(manifest, '{"name":"example","version":"1.0.1","scripts":{"build":"build","test":"test"}}\n');
    writeFileSync(lock, "invalid json\n");
    const patch = path.join(f.temp, "candidate.patch");
    writeFileSync(patch, f.git("diff", "--", "project/package.json", "project/package-lock.json"));
    writeFileSync(manifest, originalManifest);
    writeFileSync(lock, originalLock);
    const result = apply(f, "project", patch);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /エラー:/);
  } finally {
    f.cleanup();
  }
});

test("対象外のファイル変更を拒否する", () => {
  const f = fixture();
  try {
    const patch = candidate(f, "other.txt", "modified\n");
    const result = apply(f, "project", patch);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /許可対象外の差分/);
    assert.equal(readFileSync(path.join(f.repo, "other.txt"), "utf8"), "old\n");
  } finally {
    f.cleanup();
  }
});

test("不正なlockfileとリポジトリ外パスを拒否する", () => {
  const f = fixture();
  try {
    const patch = candidate(f, "project/package-lock.json", "invalid json\n");
    assert.notEqual(apply(f, "project", patch).status, 0);
    assert.notEqual(apply(f, "../project", patch).status, 0);
  } finally {
    f.cleanup();
  }
});

test("テスト全件スキップまたは結果不明を未検証として拒否する", () => {
  assert.doesNotThrow(() => assertTestsRan("ℹ pass 2\n", "project"));
  assert.doesNotThrow(() => assertTestsRan("# pass 1\n", "project"));
  assert.throws(() => assertTestsRan("ℹ pass 0\nℹ skipped 3\n", "project"), /未検証/);
  assert.throws(() => assertTestsRan("success\n", "project"), /未検証/);
});

test("修正後に検証を通過したlockfileの差分を作成する", () => {
  const f = fixture();
  try {
    const { result, patch } = prepareWithFakeNpm(f, false);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(patch, "utf8"), /project\/package-lock\.json/);
    assert.match(readFileSync(patch, "utf8"), /project\/package\.json/);
    assert.match(result.stdout, /修正候補を作成/);
  } finally {
    f.cleanup();
  }
});

test("変更が不要ならバージョンを上げず差分も作らない", () => {
  const f = fixture();
  try {
    const manifest = path.join(f.repo, "project", "package.json");
    const original = readFileSync(manifest, "utf8");
    const { result, patch } = prepareWithFakeNpm(f, false, "project", true);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(manifest, "utf8"), original);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.throws(() => readFileSync(patch), { code: "ENOENT" });
  } finally {
    f.cleanup();
  }
});

test("manifestとlockfileのバージョンが不一致なら停止する", () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.repo, "project", "package-lock.json"), '{"version":"1.0.2","lockfileVersion":3,"packages":{"":{"version":"1.0.2"}}}\n');
    f.git("add", "project/package-lock.json");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "inconsistent");
    const { result } = prepareWithFakeNpm(f, false);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /バージョンが一致しません/);
  } finally {
    f.cleanup();
  }
});

test("修正後のテスト失敗時は差分を作成しない", () => {
  const f = fixture();
  try {
    const { result, patch } = prepareWithFakeNpm(f, true);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /npm test が失敗/);
    assert.throws(() => readFileSync(patch), { code: "ENOENT" });
  } finally {
    f.cleanup();
  }
});

test("実行用フィクスチャの模擬差分を作成して適用する", () => {
  const f = fixture();
  try {
    const project = "tools/fixtures/audit-fix";
    const target = path.join(f.repo, project);
    const source = fileURLToPath(new URL("../fixtures/audit-fix/", import.meta.url));
    mkdirSync(target, { recursive: true });
    for (const file of ["package.json", "package-lock.json"]) {
      writeFileSync(path.join(target, file), readFileSync(path.join(source, file)));
    }
    f.git("add", project);
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
    const lock = path.join(target, "package-lock.json");
    const manifest = path.join(target, "package.json");
    const original = readFileSync(lock, "utf8");
    const originalManifest = readFileSync(manifest, "utf8");
    const { result, patch } = prepareWithFakeNpm(f, false, project);
    assert.equal(result.status, 0, result.stderr);
    const updated = readFileSync(lock, "utf8");
    assert.notEqual(updated, original);
    assert.equal(JSON.parse(updated).version, "1.0.1");
    writeFileSync(lock, original);
    writeFileSync(manifest, originalManifest);
    const applied = apply(f, project, patch);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(readFileSync(lock, "utf8"), updated);
  } finally {
    f.cleanup();
  }
});

test("別名のローカル依存で参照されるプロジェクトを拒否する", () => {
  const f = fixture();
  try {
    mkdirSync(path.join(f.repo, "consumer"));
    writeFileSync(path.join(f.repo, "consumer", "package.json"),
      '{"name":"consumer","dependencies":{"alias":"file:../project"}}\n');
    f.git("add", "consumer/package.json");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "consumer");
    const { result } = prepareWithFakeNpm(f, false);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ローカル参照/);
  } finally {
    f.cleanup();
  }
});

test("workspacesを定義するプロジェクト自身を拒否する", () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.repo, "project", "package.json"),
      '{"name":"example","version":"1.0.0","workspaces":["packages/*"],"scripts":{"build":"build","test":"test"}}\n');
    f.git("add", "project/package.json");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "workspaces");
    const scanner = fileURLToPath(new URL("../src/cli/npm-inspect.ts", import.meta.url));
    const bin = path.join(f.temp, "bin");
    setupMockNpm(bin);
    const inspected = spawnSync(process.execPath, [
      scanner, "project", path.join(f.temp, "issues.json"), path.join(f.temp, "updates.json"),
    ], { cwd: f.repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.notEqual(inspected.status, 0);
    assert.match(inspected.stderr, /workspacesの統合検証は未対応/);
    const { result } = prepareWithFakeNpm(f, false);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /workspacesの統合検証は未対応/);
  } finally {
    f.cleanup();
  }
});
