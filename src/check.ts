// `animark validate` and `animark lint`: exit 0 when the gate passes, 1 when it does not.
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Issue, RunnerClient } from "./client";
import { BUNDLED_CATALOG, pinNotice } from "./catalog";
import { MIN_MCP_CAPABILITIES, type Catalog } from "./compat";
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
  /** `lint --style`: also run the visual-spec style rules */
  style?: boolean;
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

  // asked of the backend, never assumed: one that does not know `style` would answer "no findings"
  let style = false;
  if (command.style) {
    style = await client.supportsStyle();
    // an old backend would drop the field and report no findings: that must not look like a pass
    if (!style) {
      throw new CliError(
        `--style needs a backend with MCP ${MIN_MCP_CAPABILITIES} or newer, and this one (${client.backend.mcpUrl}) does not run style rules.\n` +
          `Update the runner: pull a newer image and restart it (\`animark daemon stop\`, then \`animark daemon start --image <newer image>\`), or use \`--backend cloud\` (sends the diagram to www.animark.org).\n` +
          "Without --style, lint works as before.",
      );
    }
  }

  // pin facts: the backend's when it has them, else the bundled list; fetched at most once, and only if a file uses @pin
  let catalog: Promise<Catalog> | undefined;
  const catalogOf = () => (catalog ??= client.diagramCatalog().then((c) => c ?? BUNDLED_CATALOG, () => BUNDLED_CATALOG));

  const reports: FileReport[] = [];
  for (const file of files) {
    const dsl = await readFile(file.path, "utf8");
    // advisory only: on stderr, never counted by --fail-on, so `--json` output stays a single document
    const notice = /^\s*@pin\s/m.test(dsl) ? pinNotice(dsl, await catalogOf()) : undefined;
    if (notice) log.err(`${path.relative(command.cwd, file.path)}: notice: ${notice}`);
    const { valid, issues: found } = await client.validateDetailed(dsl, command.kind === "lint" && style);
    let issues = found;
    // linting a diagram that does not parse would report it as clean; a style finding of severity error does not stop it
    if (command.kind === "lint" && valid) issues = [...issues, ...(await client.lint(dsl))];
    reports.push({ file: path.relative(command.cwd, file.path), issues });
  }

  const count = (severity: Issue["severity"]) => reports.reduce((n, r) => n + r.issues.filter((i) => i.severity === severity).length, 0);
  const code = exitCodeFor(reports, command.failOn);
  if (command.format === "json") {
    log.out(
      JSON.stringify(
        { passed: code === 0, errors: count("error"), warnings: count("warning"), infos: count("info"), files: reports },
        null,
        2,
      ),
    );
  } else {
    for (const report of reports) {
      for (const issue of report.issues) {
        const position = [report.file, issue.line, issue.line === undefined ? undefined : issue.column].filter((p) => p !== undefined).join(":");
        log.out(`${position}: ${issue.severity}${issue.code ? ` [${issue.code}]` : ""} ${issue.message}${issue.fix ? ` (fix: ${issue.fix})` : ""}`);
      }
    }
    log.out(`${reports.length} file(s): ${count("error")} error(s), ${count("warning")} warning(s)${count("info") > 0 ? `, ${count("info")} info` : ""}`);
  }
  return code;
}
