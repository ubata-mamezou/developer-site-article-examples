import { runAuditBranches } from "../github/audit-branches.ts";

try {
  const [mode, input] = process.argv.slice(2);
  runAuditBranches(mode, input, process.env.GITHUB_SHA ?? "");
} catch (error) {
  console.error(`エラー: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
