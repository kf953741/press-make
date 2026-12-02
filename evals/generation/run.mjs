// Opt-in live evaluation. Run after pnpm build. Each invocation preserves one complete project.
// node evals/generation/run.mjs --case evidence-desk --out /absolute/new-run-directory
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { CodexCodingSession } from "@pressmake/agent";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { StudioHost } from "@pressmake/studio-host";

const { values } = parseArgs({ options: {
  case: { type: "string" }, out: { type: "string" }, model: { type: "string" },
  effort: { type: "string" }, direction: { type: "string" }, "timeout-minutes": { type: "string", default: "12" },
  "cases-file": { type: "string" }, "expect-source-head": { type: "string" },
} });
const cases = JSON.parse(await readFile(values["cases-file"] ?? new URL("./cases.json", import.meta.url), "utf8"));
const matches = Array.isArray(cases) ? cases.filter(entry => entry?.id === values.case) : [];
const item = matches.length === 1 ? matches[0] : undefined;
const minutes = Number(values["timeout-minutes"]);
if (!values.out || !item || ![item.id, item.prompt, item.watchFor].every(value => typeof value === "string" && value.trim()) ||
    !Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
  throw new Error("Pass --case <unique id from cases.json>, --out <new directory>, and optionally --timeout-minutes 1..60.");
}
const git = (...args) => execFileSync("git", args, {cwd: new URL("../../", import.meta.url), encoding: "utf8"}).trim();
const sourceHead = git("rev-parse", "HEAD");
const sourceDirty = Boolean(git("status", "--porcelain"));
if (values["expect-source-head"]) {
  const expected = git("rev-parse", "--verify", "--end-of-options", values["expect-source-head"] + "^{commit}");
  if (expected !== sourceHead || sourceDirty) throw new Error("The benchmark requires a clean checkout of the expected source commit. Build each comparison side in its own worktree.");
}
const direction = values.direction ? (await readFile(values.direction, "utf8")).trim() : "";
const root = path.resolve(values.out);
await mkdir(path.dirname(root), { recursive: true });
await mkdir(root);
const staging = path.join(root, "staging");
await mkdir(staging);
const runner = new PlaywrightPlaytestRunner();
const token = "generation-eval";
const host = new StudioHost({
  playtest: runner,
  externalStagingBaseDir: staging,
  codingSessionFactory: async options => new CodexCodingSession({
    modelId: values.model ?? "gpt-6.2-sol", reasoningEffort: values.effort ?? "xhigh",
    engineId: options.project.engineId, projectDir: options.workspaceDir,
    initialSnapshot: options.initialSnapshot, sandboxBaseDir: staging,
    webSearchMode: "disabled", imageGenerationEnabled: false,
    hostToolCallbacks: { playtestCandidate: options.playtestCandidate },
  }),
});
const started = Date.now();
const report = {
  case: item, model: values.model ?? "gpt-6.2-sol", effort: values.effort ?? "xhigh",
  externalMedia: false, maxRepairRounds: 2, timeoutMinutes: minutes,
  sourceHead, sourceDirty,
  directionHash: direction ? createHash("sha256").update(direction).digest("hex") : null,
  toolCalls: {},
  status: "running", milestones: [], humanVerdict: null,
};
host.subscribe(({ event }) => {
  if (event.type === "tool_started") {
    report.toolCalls[event.toolName] = (report.toolCalls[event.toolName] ?? 0) + 1;
    console.log("tool", event.toolName, Math.round((Date.now() - started) / 1000));
  }
  if (["turn_started", "validation_finished", "build_finished", "playtest_finished",
    "ai_repair_started", "turn_failed", "turn_committed"].includes(event.type)) {
    report.milestones.push({ event: event.type, elapsedMs: Date.now() - started });
    console.log("stage", event.type, Math.round((Date.now() - started) / 1000));
  }
});
let timer;
let expired = false;
try {
  let state = await host.createProject({
    targetDir: path.join(root, "game"), name: item.id,
    initialPrompt: item.prompt, autoBootstrapV1: false,
  });
  report.start = { engine: state.project.engineId, skeleton: state.project.skeletonId,
    lookPreset: state.project.lookPreset ?? null, worldTheme: state.project.worldTheme ?? null,
    sceneAuditPolicy: state.project.sceneAuditPolicy ?? null };
  if (state.project.skeletonId !== "blank") {
    await host.ensureV1Bootstrapped({ projectId: state.project.projectId });
    state = await host.getProjectState();
  }
  timer = setTimeout(() => {
    expired = true;
    void host.cancelActiveTurn({ turnToken: token }).catch(() => {});
  }, Math.max(1, minutes * 60_000 - (Date.now() - started)));
  const result = await host.submitAgentTurn({
    projectId: state.project.projectId, projectSessionId: state.projectSessionId,
    expectedRevision: state.pointers.previewRev ?? 0, expectedCasVersion: state.pointers.casVersion,
    prompt: direction ? item.prompt + "\n\n制作指导\n" + direction : item.prompt, turnToken: token, maxAiRepairRounds: 2,
  });
  report.status = result.committed ? "playable" : expired ? "timeout" : "failed";
  report.usage = result.usage;
  report.error = result.errorMessage;
  report.repairs = result.repairAttempts ?? 0;
  report.artifact = result.revision?.artifactDigestHex ?? result.evidence?.artifactDigestHex;
  report.evidence = result.evidence;
} catch (error) {
  report.status = expired ? "timeout" : "failed";
  report.error = String(error);
} finally {
  clearTimeout(timer);
  await host.closeProject();
  report.elapsedMs = Date.now() - started;
  await writeFile(path.join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
}
console.log(JSON.stringify({ case: item.id, status: report.status, elapsedMs: report.elapsedMs, report: path.join(root, "report.json") }));
if (report.status !== "playable") process.exitCode = 1;
