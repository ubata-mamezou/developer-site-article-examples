import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { issueMarker, type IssueCandidate } from "./issue-candidates.ts";
import { isObject, type JsonObject } from "./json.ts";

type Finding = { package: string; identifiers: Set<string> };

export function assertAuditableLock(lock: JsonObject): void {
  if ((lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !isObject(lock.packages)
    || !isObject(lock.packages[""])) throw new Error("監査可能なlockfileではありません。");
  for (const [location, value] of Object.entries(lock.packages)) {
    if (!location) continue;
    if (!isObject(value) || value.link === true || typeof value.version !== "string" || !value.version) {
      throw new Error(`${location}: 監査できない依存関係があるため停止します。`);
    }
  }
}

export function auditIdentities(report: JsonObject): Finding[] {
  const metadata = report.metadata;
  const counts = isObject(metadata) ? metadata.vulnerabilities : undefined;
  const vulnerabilities = report.vulnerabilities;
  if (report.error || report.auditReportVersion !== 2 || !isObject(counts) || !Number.isSafeInteger(counts.total)
    || !isObject(vulnerabilities) || Object.keys(vulnerabilities).length !== counts.total) {
    throw new Error("npm監査の脆弱性一覧が不正です。");
  }
  const findings: Finding[] = [];
  for (const [name, value] of Object.entries(vulnerabilities)) {
    if (!isObject(value) || !Array.isArray(value.via) || value.via.length === 0
      || !Array.isArray(value.nodes) || value.nodes.length === 0
      || value.nodes.some((node) => typeof node !== "string" || !node)) {
      throw new Error(`${name}: npm監査の脆弱性情報が不正です。`);
    }
    for (const via of value.via) {
      if (typeof via === "string" && via.length) {
        findings.push({ package: name, identifiers: new Set() });
        continue;
      }
      if (!isObject(via) || typeof via.source !== "number" || !Number.isSafeInteger(via.source)
        || via.source <= 0 || typeof via.url !== "string" || typeof via.title !== "string") {
        throw new Error(`${name}: npm監査のadvisory情報が不正です。`);
      }
      const identifiers = new Set([`NPM-${via.source}`]);
      for (const identifier of `${via.url} ${via.title}`.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,}/gi) ?? []) {
        identifiers.add(identifier.toUpperCase());
      }
      findings.push({ package: name, identifiers });
    }
  }
  return findings;
}

function candidateFromIssue(item: unknown, project: string): { number: number; candidate: IssueCandidate } | undefined {
  if (!isObject(item) || item.pull_request || !isObject(item.user) || item.user.login !== "github-actions[bot]"
    || typeof item.body !== "string" || typeof item.title !== "string" || !item.title.startsWith("[vulnerability] ")) return;
  const projectMatch = /^対象: `([^`\r\n]+)`$/m.exec(item.body);
  const packageMatch = /^パッケージ: `([^`\r\n]+)`$/m.exec(item.body);
  const identifierMatch = /^識別子: `([^`\r\n]+)`$/m.exec(item.body);
  if (!projectMatch || projectMatch[1] !== project || !packageMatch || !identifierMatch) return;
  const candidate: IssueCandidate = {
    kind: "vulnerability", project, package: packageMatch[1], identifier: identifierMatch[1], summary: "",
  };
  if (!item.body.includes(issueMarker(candidate))) return;
  if (typeof item.number !== "number" || !Number.isSafeInteger(item.number) || item.number <= 0) {
    throw new Error("Issue番号が不正です。");
  }
  return { number: item.number, candidate };
}

export async function closeResolved(
  report: JsonObject, project: string, commit: string, defaultBranch: string,
  apiUrl: string, repository: string, token: string, fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!/^[a-f0-9]{40}$/.test(commit) || !defaultBranch || !/^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(apiUrl)
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !token) {
    throw new Error("GitHub APIの接続情報または監査対象が不正です。");
  }
  const findings = auditIdentities(report);
  const endpoint = `${apiUrl.replace(/\/$/, "")}/repos/${repository}`;
  async function request(url: string, init?: RequestInit): Promise<unknown> {
    const response = await fetcher(url, {
      ...init,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
    });
    if (!response.ok) throw new Error(`GitHub APIが失敗しました: HTTP ${response.status}`);
    return response.json();
  }
  const targets: { number: number; candidate: IssueCandidate }[] = [];
  for (let page = 1; page <= 20; page++) {
    const list = await request(`${endpoint}/issues?state=open&per_page=100&page=${page}`);
    if (!Array.isArray(list)) throw new Error("GitHub Issue一覧の形式が不正です。");
    for (const issue of list) {
      const target = candidateFromIssue(issue, project);
      if (target) targets.push(target);
    }
    if (list.length < 100) break;
    if (page === 20) throw new Error("Issue一覧が取得上限を超えました。");
  }
  for (const target of targets) {
    const id = target.candidate.identifier.toUpperCase();
    if (!/^(?:GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}|CVE-\d{4}-\d{4,}|NPM-[1-9]\d*)$/.test(id)) {
      console.warn(`識別子を判定できないため維持: #${target.number}`);
      continue;
    }
    const prefix = id.startsWith("GHSA-") ? "GHSA-" : id.startsWith("CVE-") ? "CVE-" : "NPM-";
    const related = findings.filter((finding) => finding.package === target.candidate.package);
    if (related.some((finding) => finding.identifiers.has(id)
      || ![...finding.identifiers].some((identifier) => identifier.startsWith(prefix)))) {
      console.log(`未解消または識別不能のため維持: #${target.number}`);
      continue;
    }
    const ref = await request(`${endpoint}/git/ref/heads/${defaultBranch.split("/").map(encodeURIComponent).join("/")}`);
    if (!isObject(ref) || !isObject(ref.object) || ref.object.sha !== commit) {
      throw new Error("監査後に既定ブランチが更新されたため中止します。");
    }
    await request(`${endpoint}/issues/${target.number}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
    console.log(`解消済みIssueをクローズ: #${target.number} (${commit})`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const [file, project, commit, branch] = process.argv.slice(2);
    if (!file || !project || !commit || !branch) throw new Error("監査結果と対象を指定してください。");
    const report: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(report)) throw new Error("npm監査のJSONが不正です。");
    await closeResolved(report, project, commit, branch, process.env.GITHUB_API_URL ?? "",
      process.env.GITHUB_REPOSITORY ?? "", process.env.GITHUB_TOKEN ?? "");
  } catch (error) {
    console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
