import { readFileSync } from "node:fs";
import { closeResolved } from "../github/issue/issue-close.ts";
import { isObject } from "../json.ts";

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
