import { assertChanges } from "../git/git-repository.ts";
import { writeCandidates } from "../github/issue/issue-candidates.ts";
import { findAuditIssues } from "./npm-audit-issues.ts";
import { createNpmCommands } from "./npm-commands.ts";
import { planOutdated, writeUpdates } from "./npm-outdated.ts";
import { policyFromEnvironment } from "./npm-policy.ts";
import { readTrackedJson, validateProject } from "./npm-project.ts";

export function inspect(project: string, issueFile: string, updatesFile: string): number {
  const { manifest, lock } = validateProject(project);
  const npm = createNpmCommands(project);
  npm.install();
  assertChanges([]);
  const audit = npm.auditReport();
  const cache = new Map<string, string[]>();
  const versions = (name: string): string[] => {
    const cached = cache.get(name);
    if (cached) return cached;
    const result = npm.versions(name);
    cache.set(name, result);
    return result;
  };
  const candidates = audit.total === 0 ? [] : findAuditIssues(project, audit.report, readTrackedJson(lock), versions);
  const outdated = planOutdated(project, readTrackedJson(manifest), npm.outdated(), versions, policyFromEnvironment());
  candidates.push(...outdated.issues);
  writeCandidates(issueFile, candidates);
  writeUpdates(updatesFile, outdated.updates);
  return candidates.length;
}
