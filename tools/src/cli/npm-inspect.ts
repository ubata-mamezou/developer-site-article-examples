import { appendFileSync } from "node:fs";
import { inspect } from "../npm/npm-inspect.ts";

try {
  const [project, issueFile, updatesFile] = process.argv.slice(2);
  if (!project || !issueFile || !updatesFile) throw new Error("プロジェクトと候補ファイルを指定してください。");
  const count = inspect(project, issueFile, updatesFile);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `issues=${count > 0}\n`);
  console.log(`Issue候補: ${count}件`);
} catch (error) {
  console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
