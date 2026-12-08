import { readFileSync } from "node:fs";
import { auditIdentities } from "../github/issue/issue-close.ts";
import { parseAuditReport } from "../npm/npm-commands.ts";

try {
  const [project, file, status] = process.argv.slice(2);
  if (!project || !file || status === undefined) throw new Error("監査対象、結果ファイル、終了コードを指定してください。");
  const stdout = readFileSync(file, "utf8");
  const { report } = parseAuditReport(project, { stdout, status: Number(status) });
  auditIdentities(report);
} catch (error) {
  console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
