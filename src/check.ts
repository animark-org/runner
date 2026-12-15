// `animark validate` and `animark lint`: exit 0 when the gate passes, 1 when it does not.
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Issue, RunnerClient } from "./client";
import { pinNotice } from "./catalog";
import { CliError } from "./errors";
import { expandInputs } from "./files";
import type { Log } from "./render";

export const FAIL_ON = ["error", "warning", "none"] as const;
export type FailOn = (typeof FAIL_ON)[number];
export const REPORT_FORMATS = ["text", "json"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export interface CheckCommand {
  kind: "validate" | "lint";
  inputs: string[];
  cwd: string;
  failOn: FailOn;
  format: ReportFormat;
}

export interface FileReport {
  file: string;
  issues: Issue[];
}

export function exitCodeFor(reports: FileReport[], failOn: FailOn): 0 | 1 {
  if (failOn === "none") return 0;
  const failing = failOn === "warning" ? ["error", "warning"] : ["error"];
  return reports.some((r) => r.issues.some((i) => failing.includes(i.severity))) ? 1 : 0;
}

export async function checkCommand(client: RunnerClient, command: CheckCommand, log: Log): Promise<number> {
  const { files } = await expandInputs(command.inputs, command.cwd);
  if (files.length === 0) throw new CliError("No .animark / .amk files matched");

  const reports: FileReport[] = [];
  for (const file of files) {
    const dsl = await readFile(file.path, "utf8");
    // advisory only: on stderr, never counted by --fail-on, so `--json` output stays a single document
    const notice = pinNotice(dsl);
    if (notice) log.err(`${path.relative(command.cwd, file.path)}: notice: ${notice}`);
    let issues = await client.validate(dsl);
    // linting a diagram that does not parse would report it as clean
    if (command.kind === "lint" && !issues.some((i) => i.severity === "error")) issues = [...issues, ...(await client.lint(dsl))];
    reports.push({ file: path.relative(command.cwd, file.path), issues });
  }

  const count = (severity: Issue["severity"]) => reports.reduce((n, r) => n + r.issues.filter((i) => i.severity === severity).length, 0);
  const code = exitCodeFor(reports, command.failOn);
  if (command.format === "json") {
    log.out(JSON.stringify({ passed: code === 0, errors: count("error"), warnings: count("warning"), files: reports }, null, 2));
  } else {
    for (const report of reports) {
      for (const issue of report.issues) {
        const position = [report.file, issue.line, issue.line === undefined ? undefined : issue.column].filter((p) => p !== undefined).join(":");
        log.out(`${position}: ${issue.severity}${issue.code ? ` [${issue.code}]` : ""} ${issue.message}`);
      }
    }
    log.out(`${reports.length} file(s): ${count("error")} error(s), ${count("warning")} warning(s)`);
  }
  return code;
}
