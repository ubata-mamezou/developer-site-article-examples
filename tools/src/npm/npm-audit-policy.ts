import * as semver from "semver";
import { isObject, type JsonObject } from "../json.ts";

const severities = ["info", "low", "moderate", "high", "critical"];
export type AuditFindings = Map<string, number>;

function severity(value: unknown): number {
  const rank = typeof value === "string" ? severities.indexOf(value) : -1;
  if (rank < 0) throw new Error("npm監査の深刻度が不正です。");
  return rank;
}

export function auditFindings(report: JsonObject): AuditFindings {
  const metadata = report.metadata;
  const counts = isObject(metadata) ? metadata.vulnerabilities : undefined;
  const total = isObject(counts) ? counts.total : undefined;
  const vulnerabilities = report.vulnerabilities;
  if (!isObject(vulnerabilities) || Object.keys(vulnerabilities).length !== total) {
    throw new Error("npm監査の脆弱性一覧が不正です。");
  }
  const findings: AuditFindings = new Map();
  for (const [name, item] of Object.entries(vulnerabilities)) {
    if (!isObject(item) || !Array.isArray(item.via) || item.via.length === 0
      || !Array.isArray(item.nodes) || item.nodes.length === 0) {
      throw new Error("npm監査の脆弱性情報が不正です。");
    }
    const rank = severity(item.severity);
    for (const via of item.via) {
      let identifier: string;
      let risk = rank;
      if (typeof via === "string" && via.length > 0) {
        identifier = JSON.stringify(["dependency", via]);
      } else if (isObject(via) && typeof via.source === "number" && Number.isSafeInteger(via.source)
        && via.source > 0 && typeof via.range === "string" && semver.validRange(via.range)) {
        identifier = JSON.stringify(["advisory", via.source, via.range]);
        risk = Math.max(rank, severity(via.severity));
      } else {
        throw new Error("npm監査のadvisory情報が不正です。");
      }
      for (const node of item.nodes) {
        if (typeof node !== "string" || !node) throw new Error("npm監査の影響箇所が不正です。");
        const key = JSON.stringify([name, node, identifier]);
        findings.set(key, Math.max(findings.get(key) ?? 0, risk));
      }
    }
  }
  return findings;
}

export function assertNoNewVulnerabilities(before: AuditFindings, report: JsonObject): void {
  for (const [key, risk] of auditFindings(report)) {
    const previous = before.get(key);
    if (previous === undefined || risk > previous) {
      throw new Error(`更新により脆弱性の追加または深刻度の上昇を検出しました: ${key}`);
    }
  }
}
