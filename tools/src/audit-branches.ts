import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertChanges, git } from "./git-repository.ts";
import { isObject } from "./json.ts";

type Branch = { project: string; branch: string; commit: string };
const sha = /^[a-f0-9]{40}$/;

function branches(value: unknown): Branch[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("ブランチ一覧が不正です。");
  const projects = new Set<string>();
  const names = new Set<string>();
  const result: Branch[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.project !== "string"
      || item.project.split("/").some((part) => !part || part === "." || part === ".." || !/^[\w.-]+$/.test(part))
      || typeof item.branch !== "string" || item.branch === "main" || names.has(item.branch)
      || typeof item.commit !== "string" || !sha.test(item.commit) || projects.has(item.project)
    ) {
      throw new Error("ブランチ情報が不正または重複しています。");
    }
    git("check-ref-format", `refs/heads/${item.branch}`);
    projects.add(item.project);
    names.add(item.branch);
    result.push({ project: item.project, branch: item.branch, commit: item.commit });
  }
  return result.sort((a, b) => a.project.localeCompare(b.project, "en"));
}

function fromArtifacts(directory: string): Branch[] {
  const result: unknown[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = entry.isDirectory() ? path.join(directory, entry.name, "audit-branch.json")
      : entry.isFile() && entry.name === "audit-branch.json" ? path.join(directory, entry.name) : undefined;
    if (!file) throw new Error("ブランチ成果物の構成が不正です。");
    const contents = readFileSync(file, "utf8");
    if (Buffer.byteLength(contents) > 4096) throw new Error("ブランチ成果物が大きすぎます。");
    result.push(JSON.parse(contents));
  }
  return branches(result);
}

function remoteCommit(ref: string): string {
  return git("ls-remote", "--heads", "origin", ref).trim().split(/\s+/)[0] ?? "";
}

function merge(items: Branch[], base: string): void {
  if (!sha.test(base) || git("rev-parse", "HEAD").trim() !== base) throw new Error("ベースコミットが不正です。");
  assertChanges([]);
  if (remoteCommit("refs/heads/main") !== base) throw new Error("mainが更新されたため中止します。");
  git("config", "user.name", "github-actions[bot]");
  git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  for (const item of items) {
    const ref = `refs/heads/${item.branch}`;
    git("fetch", "--no-tags", "origin", ref);
    if (git("rev-parse", "FETCH_HEAD").trim() !== item.commit) {
      throw new Error(`${item.project}: ブランチが作成後に変更されています。`);
    }
    git("-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-edit", "-m",
      `fix: ${item.branch} を統合\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`, item.commit);
  }
  if (remoteCommit("refs/heads/main") !== base) throw new Error("mainが更新されたため中止します。");
  git("push", "origin", "HEAD:refs/heads/main");
  console.log("mainへの反映が完了しました。");
}

function deleteBranches(items: Branch[]): void {
  git("fetch", "--no-tags", "origin", "refs/heads/main");
  const main = git("rev-parse", "FETCH_HEAD").trim();
  for (const item of items) {
    const ref = `refs/heads/${item.branch}`;
    if (remoteCommit(ref) !== item.commit) {
      throw new Error(`${item.project}: main反映後にブランチが変更されたため削除しません。`);
    }
    git("merge-base", "--is-ancestor", item.commit, main);
    try {
      git("push", "origin", "--delete", ref);
    } catch (error) {
      throw new Error(`${item.project}: main反映後にブランチの削除が失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
    console.log(`統合・削除: ${item.branch}`);
  }
}

function run(): void {
  const [mode, input] = process.argv.slice(2);
  if (mode !== "merge" && mode !== "delete") throw new Error("不明なモードです。");
  if (!input) throw new Error("ブランチ成果物のディレクトリが必要です。");
  const items = fromArtifacts(input);
  if (!items.length) return console.log("統合するブランチはありません。");
  if (mode === "merge") merge(items, process.env.GITHUB_SHA ?? "");
  else deleteBranches(items);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    run();
  } catch (error) {
    console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
