import { readCandidates } from "../github/issue/issue-candidates.ts";
import { publishIssues } from "../github/issue/issue-publisher.ts";

try {
  const [file, project] = process.argv.slice(2);
  if (!file || !project) throw new Error("Issue候補ファイルと対象プロジェクトを指定してください。");
  await publishIssues(readCandidates(file, project), process.env.GITHUB_API_URL ?? "", process.env.GITHUB_REPOSITORY ?? "",
    process.env.GITHUB_TOKEN ?? "");
} catch (error) {
  console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
