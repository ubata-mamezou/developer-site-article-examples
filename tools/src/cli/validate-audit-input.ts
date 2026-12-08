import { readFileSync } from "node:fs";
import { trackedProjectFiles } from "../git/git-repository.ts";
import { assertAuditableLock } from "../github/issue/issue-close.ts";

try {
  const [project] = process.argv.slice(2);
  if (!project) throw new Error("監査対象プロジェクトを指定してください。");
  const [, lock] = trackedProjectFiles(project, ["package.json", "package-lock.json"]);
  assertAuditableLock(JSON.parse(readFileSync(lock, "utf8")));
} catch (error) {
  console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
