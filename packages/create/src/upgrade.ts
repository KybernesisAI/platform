import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { upsertEnv } from "./envfile.js";
import { BUZZ_EXTENSION_MOUNT } from "./buzz.js";
import { reconcileHostArtifact } from "./host-artifacts.js";
import { assessPeerTree, staleRangeWarning } from "./peer-tree.js";
import { dockerPruneCronArtifact } from "./docker-prune-cron.js";
import { newestOnLine, versionCompare, type Candidate } from "./on-line-version.js";
import { findMatchingAgentServiceUnit, repairManageRestart } from "./systemd.js";
import { repairTerminalSandboxCleanupHooks } from "./sandbox-cleanup.js";
import { repairExeClaudeRoute } from "./exe-claude-route.js";
import { planStudioCore, repairStudioCore } from "./studio-core.js";
import { repairRoutineTools } from "./routine-tools.js";
import { repairOptInTools, repairRemovedDefaultTools as repairRemovedDefaultTools_ } from "./removed-default-tools.js";

import { EVE_VERSION, REGISTRY_URL, bold, capture, dim, green, parseEnv, red, run, yellow } from "./util.js";
import {
  backUpWorkflowStore,
  clearStaleEveCaches,
  migrateManifest,
  migrateSources,
  restoreWorkflowStore,
  workflowStoreBackup,
  type ManifestMigration,
} from "./line-hop.js";
import { inspectEveAgent, type AgentInputLimit } from "./agent-limits.js";
import { remoteProjectPath, sshTarget } from "./deploy.js";
import { classifyModelReach } from "./model-reach.js";
import { checkSelfVersion, versionLt } from "./self-version.js";
import { LEGACY_GITHUB_TOOLS_MOUNT, githubToolsMountTs, notifyMountTs, reasoningSandboxLibTs, reasoningSandboxReexportTs } from "./templates.js";
import {
  confirmEveUpgrade,
  inspectBuzzSessions,
  inspectDurableRuns,
  reconcileEvalScript,
} from "./upgrade-sessions.js";

export function agentInputLimitUpgradeMessage(limit: AgentInputLimit): string {
  switch (limit.kind) {
    case "explicit-numeric":
      return `Eve max input tokens/session: ${limit.value.toLocaleString("en-US")} (explicit; unchanged)`;
    case "explicit-uncapped":
      return "Eve max input tokens/session: uncapped (explicit; unchanged)";
    case "inherited":
      return `Eve max input tokens/session: ${limit.value.toLocaleString("en-US")} inherited — set limits.maxInputTokensPerSession explicitly in agent/agent.ts; upgrade will not rewrite authored source`;
    case "unresolved":
      return `Eve max input tokens/session: unresolved (${limit.reason}); authored source was not changed`;
  }
}

function reportAgentInputLimit(cwd: string): void {
  const envPath = join(cwd, ".env.local");
  const env = {
    ...(existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {}),
    ...(process.env as Record<string, string>),
  };
  const inspection = inspectEveAgent(cwd, env);
  const limit: AgentInputLimit = inspection?.limit ?? {
    kind: "unresolved",
    reason: "eve info --json failed",
  };
  const marker = limit.kind === "inherited" || limit.kind === "unresolved" ? yellow("!") : green("✓");
  console.log(`  ${marker} ${agentInputLimitUpgradeMessage(limit)}`);
}

/**
 * Raise the local queue's delivery timeouts on an agent that already exists.
 *
 * @remarks
 * Written as a repair rather than a warning because of what the bug looks like
 * from outside: the agent answers the same question twice, in two different
 * wordings, and no error appears in any log. Nobody reports that as a transport
 * problem, so a warning would be read past — and the correct value is not a
 * judgement call, it is "longer than a turn".
 *
 * Only for self-hosted agents. Hosted ones use real queue infrastructure and
 * never touch this transport, so the variables would be noise in their
 * environment.
 */
function repairLocalQueueTimeouts(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/exe"]) return;
  const path = join(cwd, ".env.local");
  if (!existsSync(path)) return;

  const text = readFileSync(path, "utf8");
  const missing = ["WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS", "WORKFLOW_LOCAL_BODY_TIMEOUT_MS"].filter(
    (name) => !new RegExp(`^${name}=`, "m").test(text),
  );
  if (missing.length === 0) return;

  upsertEnv(cwd, Object.fromEntries(missing.map((name) => [name, "900000"])));
  console.log(
    `  ${green("+")} raised the local queue delivery timeout in .env.local ${dim("(was 30s)")}\n` +
      `    ${dim("A delivery holds one connection open for the whole turn. Below this, any turn")}\n` +
      `    ${dim("slower than 30s was redelivered and its steps re-run — the agent answered twice.")}\n` +
      `    ${dim("Takes effect on the next server restart.")}\n`,
  );
}

/** Route Claude ids through the gateway's Messages API wherever an agent builds an exe model (see exe-claude-route.ts). */
function repairExeClaudeRoutes(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/exe"]) return;
  const changed = repairExeClaudeRoute(cwd);
  if (changed.length === 0) return;
  if (!deps["@ai-sdk/anthropic"]) {
    const added = commandResult("npm", ["install", "@ai-sdk/anthropic"], cwd);
    if (added.status !== 0) {
      console.log(red(`  ✗ could not install @ai-sdk/anthropic for the Claude route:\n${added.stderr.trim()}`));
      process.exitCode = 1;
      return;
    }
  }
  console.log(
    `  ${green("+")} passed createAnthropic to exeModel in ${changed.join(", ")}\n` +
      `    ${dim("Claude on the exe gateway is served on its Messages API; with only createOpenAI")}\n` +
      `    ${dim("a Claude id has no route, and exe 0.17+ refuses it when the agent loads.")}\n`,
  );
}

/**
 * Finish a Buzz install that a version bump alone leaves half-done.
 *
 * @remarks
 * A capability that arrives in a package but needs four manual steps to switch
 * on has not really shipped. That is what happened here: `kyb upgrade` moved an
 * agent to a version whose whole point was acting in a workspace, and the agent
 * went on being unable to, because the extension was not mounted, the process
 * had none of the environment the bridge had, and the CLI was not on the host.
 * Everything looked upgraded and nothing was different.
 *
 * The person who hit it was an engineer with a terminal, and it still took a
 * hand-written prompt to sort out. A client would not have got there at all —
 * they would have concluded the feature did not work.
 *
 * So each of those is repaired here, from what the host can already tell us:
 * the bridge's own service file holds the relay and the identity, and the rest
 * is a file and a binary.
 */
function repairBuzzSetup(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/buzz"]) return;

  const done: string[] = [];

  // 1. The extension mount. Without it the tools do not exist, and nothing says so.
  const mount = join(cwd, "agent/extensions/buzz.ts");
  if (!existsSync(mount)) {
    mkdirSync(join(cwd, "agent/extensions"), { recursive: true });
    writeFileSync(mount, BUZZ_EXTENSION_MOUNT);
    done.push("mounted the Buzz extension (agent/extensions/buzz.ts)");
  }

  /**
   * 2. The environment. The bridge runs with the relay and the key; the AGENT
   * process runs with neither, because nothing ever needed it to until the
   * tools existed. Read from the service file rather than asked for, because
   * the answer is already on the host and a person retyping it will eventually
   * mistype it.
   */
  const envPath = join(cwd, ".env.local");
  const env = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  // An agent set up by `kyb add buzz` has no relay until its owner connects a
  // community from the Channels page; that is waiting, not broken.
  const awaitingOwner = /^BUZZ_KEYFILE=/m.test(env) && capture("sh", ["-c", "grep -l 'kyb add buzz' /etc/systemd/system/*buzz-bridge.service 2>/dev/null"]);
  if (!/^BUZZ_RELAY=/m.test(env) && !awaitingOwner) {
    const unit = capture("sh", [
      "-c",
      "grep -ohE 'BUZZ_(RELAY|KEYFILE)=[^ \"]+' /etc/systemd/system/*buzz-bridge.service 2>/dev/null | head -2",
    ]);
    const values: Record<string, string> = {};
    for (const line of (unit ?? "").split("\n")) {
      const [name, ...rest] = line.trim().split("=");
      if (name && rest.length) values[name] = rest.join("=").replace(/^"|"$/g, "");
    }
    if (values.BUZZ_RELAY) {
      upsertEnv(cwd, {
        BUZZ_RELAY: values.BUZZ_RELAY,
        ...(values.BUZZ_KEYFILE ? { BUZZ_KEYFILE: values.BUZZ_KEYFILE } : {}),
      });
      done.push("gave the agent process the relay and identity its bridge already had");
    } else {
      console.log(
        `  ${yellow("!")} Buzz tools need BUZZ_RELAY and BUZZ_KEYFILE in .env.local — the same ` +
          `values the bridge service uses. Could not read them from this host.`,
      );
    }
  }

  // 3. The CLI itself. Built once, in a container, because no binary is published.
  if (!existsSync(join(cwd, ".buzz/bin/buzz"))) {
    const hasDocker = capture("sh", ["-c", "command -v docker >/dev/null && echo yes"])?.trim() === "yes";
    if (hasDocker) {
      console.log(dim("  building the Buzz CLI for this host (first time only, a few minutes) …"));
      const ok = run("npx", ["kybernesis-buzz", "install-cli"], { cwd, allowFail: true, quiet: true });
      done.push(ok ? "installed the Buzz CLI (.buzz/bin/buzz)" : "could NOT install the Buzz CLI — run: npx kybernesis-buzz install-cli");
    } else {
      console.log(
        `  ${yellow("!")} No docker here, so the Buzz CLI cannot be built. Without it the agent ` +
          `can read the workspace but not act in it. Install docker, or set BUZZ_CLI_URL to a ` +
          `binary built for this platform, then: npx kybernesis-buzz install-cli`,
      );
    }
  }

  if (done.length > 0) {
    console.log(`  ${green("+")} Buzz: ${done.join("; ")}`);
    console.log(`    ${dim("Takes effect after the next build and restart.")}\n`);
  }
}

/**
 * A Studio agent that cannot ring the person's phone.
 *
 * `@kybernesis/notify` arrived after most agents were made, and an upgrade
 * only ever moved packages an agent already had — so every existing agent
 * would have stayed silent on the phone, and the first sign would have been
 * a person waiting for a notification that never came. The agents that need
 * it are the ones a desktop can manage: anything with `@kybernesis/manage`.
 *
 * The pure part — is it needed, is the mount there — is separate from the
 * npm call so it can be tested without a network.
 */
export function needsNotify(deps: Record<string, string>): boolean {
  return Boolean(deps["@kybernesis/manage"]) && !deps["@kybernesis/notify"];
}

/** Write the notify mount if it is missing. Never touches a file that exists. */
export function repairNotifyMount(cwd: string): "mounted" | "present" {
  const mount = join(cwd, "agent/extensions/notify.ts");
  if (existsSync(mount)) return "present";
  mkdirSync(join(cwd, "agent/extensions"), { recursive: true });
  writeFileSync(mount, notifyMountTs());
  return "mounted";
}

function repairNotifySetup(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/manage"]) return;
  const done: string[] = [];
  if (needsNotify(deps)) {
    const ok = run("npm", ["install", "@kybernesis/notify@latest", "--no-audit", "--no-fund"], { cwd, allowFail: true, quiet: true });
    if (!ok) {
      console.log(
        `  ${yellow("!")} could not install @kybernesis/notify, so this agent cannot reach the person's phone.\n` +
          `    Run: npm install @kybernesis/notify@latest && npx kyb upgrade`,
      );
      return;
    }
    deps["@kybernesis/notify"] = "latest";
    done.push("installed @kybernesis/notify");
  }
  if (repairNotifyMount(cwd) === "mounted") done.push("mounted it (agent/extensions/notify.ts)");
  if (done.length > 0) {
    console.log(`  ${green("+")} Notify: ${done.join("; ")} ${dim("— the person's phone hears when this agent needs them")}`);
    console.log(`    ${dim("Takes effect after the next build and restart.")}\n`);
  }
}

/**
 * A reasoning-only specialist that still boots a Docker container.
 *
 * Every eve agent has exactly one sandbox, and a declared subagent that
 * authors none gets the framework default — on a self-hosted host, a Docker
 * container from an 840MB image. A specialist whose `bash`, `read_file`, and
 * `write_file` tools are all disabled reasons and remembers and never touches
 * a filesystem, yet each still booted its own container per call. On a small
 * host those boots contend and blow eve's ~120s command-hook wait, which reads
 * as "the specialist is unavailable" and, under a scheduled fan-out, thrashes
 * the host. Disabling the file tools never stopped the sandbox: it is a slot
 * eve always fills, not a consequence of the tools.
 *
 * The signal is deliberately narrow and static: a subagent that disables all
 * three file tools has declared it does no filesystem work, so `just-bash` —
 * eve's containerless virtual filesystem — is safe and correct for it. A
 * subagent that leaves those tools enabled is left alone; whether it needs a
 * real sandbox is a judgment only a person can make.
 */
function disablesAllFileTools(dir: string): boolean {
  const tools = join(dir, "tools");
  if (!existsSync(tools)) return false;
  return ["bash", "read_file", "write_file"].every((name) => {
    const file = join(tools, `${name}.ts`);
    if (!existsSync(file)) return false;
    try {
      return /disableTool\s*\(/.test(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

function hasAuthoredSandbox(dir: string): boolean {
  return existsSync(join(dir, "sandbox.ts")) || existsSync(join(dir, "sandbox"));
}

/** Reasoning-only subagents (disable all file tools) that have no sandbox of their own. */
export function reasoningSubagentsNeedingSandbox(cwd: string): string[] {
  const root = join(cwd, "agent/subagents");
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!existsSync(join(dir, "agent.ts"))) continue;
    if (hasAuthoredSandbox(dir)) continue;
    if (disablesAllFileTools(dir)) found.push(entry);
  }
  return found.sort();
}

/** Write the shared lib source and each specialist's re-export. Never touches a file that exists. */
export function writeReasoningSandboxes(cwd: string, subagents: string[]): string[] {
  const wrote: string[] = [];
  const lib = join(cwd, "agent/lib/reasoning-sandbox.ts");
  if (!existsSync(lib)) {
    mkdirSync(join(cwd, "agent/lib"), { recursive: true });
    writeFileSync(lib, reasoningSandboxLibTs());
    wrote.push("agent/lib/reasoning-sandbox.ts");
  }
  for (const name of subagents) {
    const file = join(cwd, "agent/subagents", name, "sandbox.ts");
    if (existsSync(file)) continue;
    writeFileSync(file, reasoningSandboxReexportTs());
    wrote.push(`agent/subagents/${name}/sandbox.ts`);
  }
  return wrote;
}

function repairReasoningSandboxes(cwd: string, deps: Record<string, string>): void {
  const needing = reasoningSubagentsNeedingSandbox(cwd);
  if (needing.length === 0) return;
  const done: string[] = [];
  if (!deps["just-bash"]) {
    const ok = run("npm", ["install", "just-bash@^3.1.0", "--no-audit", "--no-fund"], { cwd, allowFail: true, quiet: true });
    if (!ok) {
      console.log(
        `  ${yellow("!")} ${needing.length} reasoning specialist(s) still boot a Docker container per call, but just-bash could not be installed.\n` +
          `    Run: npm install just-bash@^3.1.0 && npx kyb upgrade`,
      );
      return;
    }
    deps["just-bash"] = "^3.1.0";
    done.push("installed just-bash");
  }
  const wrote = writeReasoningSandboxes(cwd, needing);
  if (wrote.length > 0) done.push(`gave ${needing.join(", ")} an instant sandbox (${wrote.length} file${wrote.length === 1 ? "" : "s"})`);
  if (done.length > 0) {
    console.log(`  ${green("+")} Sandboxes: ${done.join("; ")} ${dim("— reasoning specialists no longer boot a Docker container")}`);
    console.log(`    ${dim("Takes effect after the next build and restart.")}\n`);
  }
}

/** Quote one argument for the manual shell commands printed after a failed repair. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * eve 0.39 removed glob and grep from the default tool set; see
 * removed-default-tools.ts. Runs before typecheck because a stale disable
 * file is a compile error from 0.39 on, and an upgrade must never leave an
 * agent that cannot build.
 */
function repairRemovedDefaultTools(cwd: string): void {
  const { removed, optedIn } = repairRemovedDefaultTools_(cwd);
  for (const file of removed) {
    console.log(`  ${green("-")} removed ${file} ${dim("(disabled a tool eve no longer provides by default; a compile error from eve 0.39)")}`);
  }
  for (const file of optedIn) {
    console.log(`  ${green("+")} wrote ${file} ${dim("(keeps the tool this scope had on eve 0.38)")}`);
  }
  const optIn = repairOptInTools(cwd, EVE_VERSION);
  for (const file of optIn.removed) {
    console.log(`  ${green("-")} removed ${file} ${dim("(disabled a tool eve no longer provides by default; a compile error from eve 0.65)")}`);
  }
  for (const file of optIn.optedIn) {
    console.log(`  ${green("+")} wrote ${file} ${dim("(ask_question is opt-in from eve 0.65; this scope keeps it)")}`);
  }
  if (removed.length || optedIn.length || optIn.removed.length || optIn.optedIn.length) console.log();
}

function repairSandboxCleanupHooks(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/exe"]) return;
  const added = repairTerminalSandboxCleanupHooks(cwd);
  if (added.length === 0) return;
  console.log(
    `  ${green("+")} installed terminal sandbox cleanup for ${added.length} agent scope(s) ` +
      `${dim("(completed and failed sessions only)")}\n`,
  );
}

export type GithubToolsMountRepair =
  | { kind: "missing" | "current" | "updated" | "customized" }
  | { kind: "error"; message: string };

/** Upgrade only the exact registry scaffold; authored GitHub policy is not ours. */
export function repairGithubToolsMount(cwd: string): GithubToolsMountRepair {
  const path = join(cwd, "agent/extensions/github.ts");
  if (!existsSync(path)) return { kind: "missing" };

  let current: string;
  try {
    current = readFileSync(path, "utf8");
  } catch (error) {
    return { kind: "error", message: `could not read agent/extensions/github.ts: ${(error as Error).message}` };
  }

  const desired = githubToolsMountTs();
  if (current === desired) return { kind: "current" };
  if (current !== LEGACY_GITHUB_TOOLS_MOUNT) return { kind: "customized" };

  const temp = `${path}.kyb-${process.pid}`;
  try {
    writeFileSync(temp, desired);
    renameSync(temp, path);
    return { kind: "updated" };
  } catch (error) {
    rmSync(temp, { force: true });
    return { kind: "error", message: `could not update agent/extensions/github.ts: ${(error as Error).message}` };
  }
}

function reportGithubToolsMountRepair(cwd: string): void {
  const result = repairGithubToolsMount(cwd);
  if (result.kind === "updated") {
    console.log(
      `  ${green("+")} updated agent/extensions/github.ts ` +
        `${dim("(GitHub tools stay off until GITHUB_TOKEN is set)")}`,
    );
  } else if (result.kind === "customized") {
    console.log(
      `  ${yellow("!")} agent/extensions/github.ts is customized, so it was left unchanged.\n` +
        `    To adopt the quiet no-token behavior, compare it with a new \`kyb init --engineer\` scaffold.`,
    );
  } else if (result.kind === "error") {
    console.log(`  ${yellow("!")} ${result.message}; leaving the file unchanged.`);
  }
}

/**
 * Keep package-owned host files synchronized with the package that installed them.
 *
 * Existing artifacts are compared even when the capability they support is
 * temporarily unavailable. Missing cron installation remains Docker-gated, and
 * a missing systemd unit remains an explicit operator choice.
 */
function repairHostArtifacts(cwd: string, deps: Record<string, string>): void {
  if (!deps["@kybernesis/exe"]) return;

  const scripts = join(cwd, "node_modules/@kybernesis/exe/scripts");
  const pruneSource = join(scripts, "docker-prune.sh");
  const pruneTarget = process.env.KYB_DOCKER_PRUNE_TARGET ?? "/etc/cron.daily/kyb-docker-prune";
  const hasDocker =
    capture("sh", ["-c", "command -v docker >/dev/null && echo yes"])?.trim() === "yes";

  // The host start script is package-owned too. It carried a 45-second
  // verdict clock that called a cold sandbox template build a failure, and no
  // sweep for the orphaned template container that a killed start leaves
  // behind (KYB-531). An agent still running the copy `kyb init` made keeps
  // both faults until something refreshes it; this does, on every upgrade.
  const serverSource = join(scripts, "eve-server.sh");
  const serverTarget = join(cwd, "scripts/eve-server.sh");
  if (existsSync(serverSource) && existsSync(serverTarget)) {
    reconcileHostArtifact({
      targetPath: serverTarget,
      desiredContent: readFileSync(serverSource),
      expectedMode: 0o755,
      installIfMissing: false,
      owner: "@kybernesis/exe/scripts/eve-server.sh",
      update: () => {
        try {
          copyFileSync(serverSource, serverTarget);
          chmodSync(serverTarget, 0o755);
          return true;
        } catch {
          return false;
        }
      },
      manualCommand: `cp ${shellQuote(serverSource)} scripts/eve-server.sh && chmod +x scripts/eve-server.sh`,
    });
  }

  if (existsSync(pruneSource)) {
    let installedPrune: string | null = null;
    try {
      if (existsSync(pruneTarget)) installedPrune = readFileSync(pruneTarget, "utf8");
    } catch {
      // reconcileHostArtifact reports the unreadable target and refuses to replace it.
    }
    const pruneArtifact = dockerPruneCronArtifact(
      readFileSync(pruneSource, "utf8"),
      cwd,
      installedPrune,
      pruneTarget,
    );
    const pruneResult = reconcileHostArtifact({
      targetPath: pruneTarget,
      desiredContent: pruneArtifact.content,
      expectedMode: 0o755,
      installIfMissing: hasDocker,
      owner: "@kybernesis/exe/scripts/docker-prune.sh with registered app directories",
      update: () => {
        const stageDir = mkdtempSync(join(tmpdir(), "kyb-docker-prune-"));
        const staged = join(stageDir, "docker-prune.sh");
        try {
          writeFileSync(staged, pruneArtifact.content, { mode: 0o755 });
          return run("sudo", ["-n", "install", "-m", "0755", staged, pruneTarget], {
            cwd,
            allowFail: true,
            quiet: true,
          });
        } finally {
          rmSync(stageDir, { recursive: true, force: true });
        }
      },
      manualCommand: pruneArtifact.manualCommand,
    });

    if ((pruneResult === "current" || pruneResult === "updated") && existsSync("/etc/cron.weekly/docker-prune")) {
      const removed = run("sudo", ["-n", "rm", "-f", "/etc/cron.weekly/docker-prune"], {
        cwd,
        allowFail: true,
        quiet: true,
      });
      if (!removed) {
        console.log(
          `  ${yellow("!")} the daily docker reclaim is current, but the legacy weekly job remains. Run:\n` +
            `    ${dim("sudo rm -f /etc/cron.weekly/docker-prune")}`,
        );
      }
    }
  }

  const serviceScript = join(scripts, "install-service.sh");
  if (!existsSync(serviceScript)) return;
  const unitTarget = capture("bash", [serviceScript, "--unit-path"], cwd)?.trim();
  const unitContent = capture("bash", [serviceScript, "--print-unit"], cwd);
  const marker = capture("bash", [serviceScript, "--managed-marker"], cwd)?.trim();
  if (!unitTarget || unitContent === null || !marker) return;

  /**
   * Only a unit this package wrote is this package's to rewrite.
   *
   * Every host from before the installer existed has a hand-written unit —
   * some with Environment= lines the renderer knows nothing about. Reconciling
   * those would report "drifted (content)" and replace them, and a warning
   * that scrolls past in the middle of an upgrade is not consent. The marker
   * is the first line of every generated unit; a unit without it is reported
   * and left exactly as it is.
   */
  if (existsSync(unitTarget)) {
    let installed: string;
    try {
      installed = readFileSync(unitTarget, "utf8");
    } catch (error) {
      console.log(
        `  ${yellow("!")} could not read ${unitTarget} to check whether it is package-managed ` +
          `(${(error as Error).message}); leaving it alone.`,
      );
      return;
    }
    if (!installed.includes(marker)) {
      console.log(
        `  ${yellow("!")} ${unitTarget} was not written by @kybernesis/exe, so it was left as is.\n` +
          `    To adopt the package-managed unit (the current file is kept at ${unitTarget}.bak):\n` +
          `    ${dim(`bash ${shellQuote(serviceScript)} --refresh-unit`)}\n` +
          `    Host-specific settings belong in a drop-in: ${dim(`sudo systemctl edit <name>-agent`)}`,
      );
      return;
    }
  }

  reconcileHostArtifact({
    targetPath: unitTarget,
    desiredContent: Buffer.from(unitContent),
    expectedMode: 0o644,
    installIfMissing: false,
    owner: "@kybernesis/exe/scripts/install-service.sh",
    update: () =>
      run("env", ["KYB_NONINTERACTIVE=1", "bash", serviceScript, "--refresh-unit"], {
        cwd,
        allowFail: true,
        quiet: true,
      }),
    manualCommand: `bash ${shellQuote(serviceScript)} --refresh-unit`,
  });
}

export interface UpgradeOptions {
  allowStale?: boolean;
  /**
   * Plan only: print what an upgrade would change as one `KYB_UPGRADE_PLAN <json>`
   * line and touch nothing (no install, no repair, no renewal of kyb itself).
   * The owner's Update card reads it through @kybernesis/manage.
   */
  check?: boolean;
  host?: true | string;
  skipEval?: boolean;
  yes?: boolean;
}

function repairEvalCommand(cwd: string): void {
  const packagePath = join(cwd, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as { scripts?: Record<string, string> };
  const result = reconcileEvalScript(pkg.scripts?.eval);
  if (result.kind === "updated") {
    pkg.scripts = { ...pkg.scripts, eval: result.script };
    writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
    console.log(`  ${green("+")} updated scripts.eval to run through kyb-eval`);
    return;
  }
  if (result.kind === "current") return;
  const current = result.kind === "custom" ? result.script : "(missing)";
  console.log(
    `  ${yellow("!")} scripts.eval is not a recognized direct eve eval command, so it was left unchanged.\n` +
      `    Manual remediation: make this command invoke kyb-eval instead of eve eval, preserving its setup and arguments.\n` +
      `    Current scripts.eval: ${dim(JSON.stringify(current))}`,
  );
}

const EVAL_GATE_UNAVAILABLE_EXIT = 2;
const DEFAULT_EXE_MODELS_URL = "https://llm.int.exe.xyz/models.json";

type EvalGatePreflight =
  | { kind: "ready" }
  | { kind: "unavailable"; reasons: string[] };

function evalGateEnvironment(cwd: string): Record<string, string> {
  const envPath = join(cwd, ".env.local");
  return {
    ...(existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {}),
    ...(process.env as Record<string, string>),
  };
}

async function routeAnswers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(6000) });
    return true;
  } catch {
    return false;
  }
}

async function claudeSubscriptionProxyReady(cwd: string): Promise<boolean> {
  const module = join(cwd, "node_modules/@kybernesis/exe/dist/claude.js");
  if (!existsSync(module)) return false;
  try {
    const loaded = (await import(pathToFileURL(module).href)) as {
      claudeProxyReady?: () => Promise<{ ok: boolean }>;
    };
    if (typeof loaded.claudeProxyReady !== "function") return false;
    return (await loaded.claudeProxyReady()).ok;
  } catch {
    return false;
  }
}

/** Resolve an exe-backed judge from the provider the authored config actually calls. */
function exeJudgeUrl(cwd: string, env: Record<string, string>): string | null | undefined {
  const paths = [join(cwd, "evals/evals.config.ts"), join(cwd, "evals.config.ts")];
  const path = paths.find((candidate) => existsSync(candidate));
  if (!path) return null;
  const source = readFileSync(path, "utf8");
  const judgeProvider = /judge\s*:\s*\{[\s\S]*?model\s*:\s*([A-Za-z_$][\w$]*)\s*(?:\.(?:decisionModel|evaluationModel)\s*)?\(/.exec(source)?.[1];
  if (!judgeProvider) return null;
  const escaped = judgeProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The provider may be made inline (`model: createAnthropic({ … }).decisionModel(…)`)
  // as well as bound to a name first; both carry the base URL in the same object.
  const inline = /judge\s*:\s*\{[\s\S]*?model\s*:\s*create[A-Za-z]+\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(source)?.[1];
  const providerBody = inline ?? new RegExp(`(?:const|let)\\s+${escaped}\\s*=\\s*create[A-Za-z]+\\s*\\(\\s*\\{([\\s\\S]*?)\\}\\s*\\)`).exec(source)?.[1];
  if (!providerBody) return /EXE_LLM_URL|llm\.int\.exe\.xyz/.test(source) ? undefined : null;
  if (/EXE_LLM_URL/.test(providerBody)) return env.EXE_LLM_URL || DEFAULT_EXE_MODELS_URL;
  const baseUrl = /baseURL\s*:\s*["']([^"']+)["']/.exec(providerBody)?.[1];
  if (baseUrl?.includes("llm.int.exe.xyz")) return baseUrl;
  return null;
}

export async function preflightEvalGate(cwd: string): Promise<EvalGatePreflight> {
  const env = evalGateEnvironment(cwd);
  const agentPath = join(cwd, "agent/agent.ts");
  const authoredSource = existsSync(agentPath) ? readFileSync(agentPath, "utf8") : null;
  const inspection = inspectEveAgent(cwd, env);
  const reach = classifyModelReach(authoredSource, inspection?.modelRouting ?? {
    kind: "unresolved",
    reason: "eve info failed before compiled model routing could be inspected",
  }, env);
  const reasons: string[] = [];

  switch (reach.kind) {
    case "claude-sub":
      if (!(await claudeSubscriptionProxyReady(cwd))) reasons.push("the agent model proxy is unreachable");
      break;
    case "exe":
      if (!(await routeAnswers(env.EXE_LLM_URL || DEFAULT_EXE_MODELS_URL))) reasons.push("the agent model route is unreachable");
      break;
    case "unresolved":
      reasons.push(`the agent model route could not be resolved (${reach.reason})`);
      break;
    case "grok-sub":
    case "gateway":
    case "direct-provider":
      break;
  }

  const judgeUrl = exeJudgeUrl(cwd, env);
  if (judgeUrl === undefined) reasons.push("the eve judge route could not be resolved");
  else if (judgeUrl && !(await routeAnswers(judgeUrl))) reasons.push("the eve judge is unreachable");

  return reasons.length === 0 ? { kind: "ready" } : { kind: "unavailable", reasons };
}

function hostEvalCommand(cwd: string, target?: string): string {
  const host = target ?? "<host>";
  return `ssh ${host} ${shellQuote(`cd ${remoteProjectPath(cwd)} && npm run eval`)}`;
}

function reportEvalGateUnavailable(cwd: string, target: string | null, reasons: string[]): void {
  console.log(`\n${yellow("The eval gate for this agent can only run on its host (the model proxy and the eve judge are only reachable there).")}`);
  for (const reason of reasons) console.log(`  ${dim(reason)}`);
  console.log(`Run it there: ${bold(hostEvalCommand(cwd, target ?? undefined))}\n`);
  process.exitCode = EVAL_GATE_UNAVAILABLE_EXIT;
}

type EvalGateOutcome = "green" | "failed" | "unavailable";

async function runUpgradeEvalGate(cwd: string, host: true | string | undefined): Promise<EvalGateOutcome> {
  if (host !== undefined) {
    const target = sshTarget(cwd, typeof host === "string" && host.length > 0 ? host : undefined);
    if (!target) {
      reportEvalGateUnavailable(cwd, null, ["no ssh target is configured"]);
      return "unavailable";
    }
    console.log(bold(`\nRunning the eval gate on ${target} (${remoteProjectPath(cwd)}) — deploy only on green …\n`));
    const result = spawnSync("ssh", [target, `cd ${remoteProjectPath(cwd)} && npm run eval`], {
      cwd,
      env: process.env,
      stdio: "inherit",
    });
    if (result.status === 0) {
      console.log(`\n${green("✓ Upgrade green.")} Deploy with: ${bold("npx eve deploy")}\n`);
      return "green";
    }
    console.log(`\n${red("✗ Evals failed after upgrade.")} Do NOT deploy — inspect .eve/evals/ artifacts on the host.\n`);
    process.exitCode = 1;
    return "failed";
  }

  const preflight = await preflightEvalGate(cwd);
  if (preflight.kind === "unavailable") {
    // The preflight is there to stop a laptop run that cannot reach the
    // host-only routes. On the agent's own machine (a systemd agent unit runs
    // this very checkout) there is nowhere better to send it, and a preflight
    // that cannot confirm a route is not evidence the evals cannot run: the
    // owner's Update button rolled back an answering agent this way. Run the
    // evals and let them decide; a route that is really down fails them.
    if (!onAgentHost(cwd)) {
      reportEvalGateUnavailable(cwd, sshTarget(cwd), preflight.reasons);
      return "unavailable";
    }
    console.log(`\n${yellow("Could not confirm every route the evals use; running them anyway on the agent's own machine.")}`);
    for (const reason of preflight.reasons) console.log(`  ${dim(reason)}`);
  }

  console.log(bold("\nRunning the eval gate (npm run eval) — deploy only on green …\n"));
  const ok = run("npm", ["run", "eval"], { cwd, allowFail: true });
  if (ok) {
    console.log(`\n${green("✓ Upgrade green.")} Deploy with: ${bold("npx eve deploy")}\n`);
    return "green";
  }
  console.log(`\n${red("✗ Evals failed after upgrade.")} Do NOT deploy — inspect .eve/evals/ artifacts.\n`);
  process.exitCode = 1;
  return "failed";
}

function upgradeEnvironment(cwd: string): Record<string, string | undefined> {
  const envPath = join(cwd, ".env.local");
  const env: Record<string, string | undefined> = {
    ...(existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {}),
    ...process.env,
  };
  if (!env.BUZZ_SESSIONS_FILE && !env.BUZZ_KEYFILE) {
    const unit = capture("sh", [
      "-c",
      "grep -ohE 'BUZZ_(SESSIONS_FILE|KEYFILE)=[^ \" ]+' /etc/systemd/system/*buzz-bridge.service 2>/dev/null | head -1",
    ]);
    const [name, ...value] = (unit ?? "").trim().split("=");
    if (name && value.length > 0) env[name] = value.join("=").replace(/^\"|\"$/g, "");
  }
  return env;
}

async function approveEveChange(cwd: string, yes: boolean, hasBuzz: boolean): Promise<boolean> {
  const durable = inspectDurableRuns(cwd);
  console.log(bold(`\nThis will reset ${durable.runningRunIds.length} open conversations`));
  if (durable.issues.length > 0) {
    console.log(
      `  ${yellow("!")} Durable-store inspection was incomplete; the count includes only readable records ` +
        `whose status is exactly "running".`,
    );
    for (const issue of durable.issues) console.log(`    ${dim(issue)}`);
  }

  if (hasBuzz) {
    const buzz = inspectBuzzSessions(cwd, upgradeEnvironment(cwd), durable.runningRunIds);
    if (buzz.matches.length > 0) {
      console.log("  Buzz-bound open conversations:");
      for (const match of buzz.matches) {
        console.log(`    ${match.runId} ${dim(`(${match.community} | ${match.channel})`)}`);
      }
    } else if (buzz.issue) {
      console.log(`  ${yellow("!")} Buzz session metadata unavailable: ${buzz.issue}`);
    } else {
      console.log(`  ${dim("No open durable conversations were matched to Buzz session metadata.")}`);
    }
  }

  const approved = await confirmEveUpgrade({ yes });
  if (!approved) {
    console.log(
      `\n${red("Eve upgrade cancelled before installation.")} ` +
        `${dim("Pass --yes for deliberate noninteractive use.")}\n`,
    );
  }
  return approved;
}

type DependencySection = "dependencies" | "devDependencies";

interface UpgradeTarget {
  name: string;
  section: DependencySection;
  currentRange: string;
  installedVersion: string;
  targetVersion: string;
  installedEvePeer?: string;
  targetEvePeer?: string;
}

interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

function commandResult(command: string, args: string[], cwd: string, print = true): CommandResult {
  console.log(dim(`  $ ${command} ${args.join(" ")}`));
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: process.env });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (print) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  return { status: result.status ?? 1, stdout, stderr };
}

function fail(message: string): void {
  console.error(red(message));
  process.exitCode = 1;
}

/**
 * The eve line a version belongs to. Before 1.0 every minor was its own line
 * (0.68, 0.81); from 1.0 a line is the major, because a 1.x extension loads on
 * every later 1.x eve. So 1.0.0-rc.10 and 1.21.0 are both line 1.0.
 */
function majorMinor(version: string): [number, number] | null {
  const match = /^(\d+)\.(\d+)(?:\.|$|-)/.exec(version);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return major >= 1 ? [major, 0] : [major, minor];
}

function installedPackageValue(cwd: string, name: string, expression: string): string | null {
  const packageName = JSON.stringify(`${name}/package.json`);
  return capture("node", ["-p", `require(${packageName})${expression}`], cwd)?.trim() || null;
}

function targetEvePeer(name: string, version: string): string | undefined {
  return capture("npm", ["view", `${name}@${version}`, "peerDependencies.eve"])?.trim() || undefined;
}

/**
 * The newest published build of a @kybernesis package that supports a given eve.
 *
 * NOT `npm view <name> version`. These packages ship one build per eve line and
 * the versions are not ordered by line — voice 0.1.2 is the eve 0.49 build and
 * was published after 0.1.1, the 0.51 build — so npm's `latest` is routinely the
 * wrong package. Installing it puts the agent on a build compiled against an eve
 * API it is not running, which fails at neither install nor build, only later
 * and only on one path. That is how an 0.51 build of @kybernesis/manage ran on
 * two eve 0.49 agents for days, and how @kybernesis/notify took one down.
 *
 * Returns undefined when nothing published supports this eve — a real answer,
 * and one the caller must report rather than paper over.
 */
function newestBuildForEve(name: string, eve: string): string | undefined {
  const raw = capture("npm", ["view", name, "versions", "--json"]);
  if (!raw) return undefined;
  let versions: string[];
  try {
    const parsed = JSON.parse(raw) as unknown;
    versions = Array.isArray(parsed) ? (parsed as string[]) : [String(parsed)];
  } catch {
    return undefined;
  }
  // Newest first, so the usual case stops after one lookup.
  const ordered = [...versions].reverse();
  const candidates: Candidate[] = [];
  for (const version of ordered) {
    const peer = targetEvePeer(name, version);
    // A package whose newest build declares no eve peer at all (this CLI,
    // @kybernesis/create) is not built per eve line: its newest is the answer.
    // Without this, every agent that keeps kyb in its own package.json could
    // never plan an upgrade (`kyb upgrade --check` reported it unresolved).
    if (!peer && candidates.length === 0) return version;
    candidates.push({ version, ...(peer ? { peer } : {}) });
    const hit = newestOnLine(candidates, eve);
    if (hit) return hit;
  }
  return undefined;
}

function dependencyEntries(pkg: Record<string, unknown>): Array<{ name: string; section: DependencySection; range: string }> {
  const entries: Array<{ name: string; section: DependencySection; range: string }> = [];
  for (const section of ["dependencies", "devDependencies"] as const) {
    const values = pkg[section] as Record<string, string> | undefined;
    for (const [name, range] of Object.entries(values ?? {})) {
      if (name === "eve" || name.startsWith("@kybernesis/")) entries.push({ name, section, range });
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name) || a.section.localeCompare(b.section));
}

function rewriteManifest(cwd: string, pkg: Record<string, unknown>, targets: UpgradeTarget[]): void {
  for (const target of targets) {
    const section = pkg[target.section] as Record<string, string>;
    // eve is pinned exactly: the pin IS the certification. A caret let a
    // clean install resolve eve@0.49.1 against a certified 0.49.0 (blind
    // latest, the one thing kyb upgrade exists to prevent).
    section[target.name] = target.name === "eve" ? target.targetVersion : `^${target.targetVersion}`;
  }
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
}

function recoveryGuidance(targets: UpgradeTarget[], bridgeUnit?: string): void {
  console.log(
    `\n${yellow("The dependency tree was not verified. Complete the clean install before using it:")}\n` +
      `  1. Ensure every root @kybernesis/* range in package.json is the resolved ^version, and eve is pinned exactly to ${EVE_VERSION}.\n` +
      `  2. ${dim("rm -rf node_modules")}\n` +
      `  3. ${dim("rm -f package-lock.json")}\n` +
      `  4. ${dim("npm install")}\n` +
      `  5. ${dim("npm ls eve")}`,
  );
  const peerChanges = targets.filter(
    (target) =>
      target.name.startsWith("@kybernesis/") &&
      target.installedEvePeer !== target.targetEvePeer &&
      (target.installedEvePeer !== undefined || target.targetEvePeer !== undefined),
  );
  if (peerChanges.length > 0) {
    console.log("\n  Published Eve peer metadata changed for these root packages:");
    for (const target of peerChanges) {
      console.log(
        `    ${target.name}: ${target.installedVersion} peers on ${target.installedEvePeer ?? "(none)"}; ` +
          `${target.targetVersion} peers on ${target.targetEvePeer ?? "(none)"}`,
      );
    }
    console.log(dim("  These are metadata facts, not an attribution of npm's reported conflict."));
  }
  if (bridgeUnit) {
    console.log(`\n  The Buzz bridge remains stopped until the tree is verified. Then run:\n    ${dim(`sudo -n systemctl start ${bridgeUnit}`)}`);
  }
}

/** True when a systemd agent unit on this machine runs this checkout. */
function onAgentHost(cwd: string): boolean {
  return findMatchingAgentServiceUnit(cwd, process.env.KYB_SYSTEMD_DIR || undefined) !== null;
}

function buzzBridgeUnit(cwd: string): string | null {
  const systemdDir = process.env.KYB_SYSTEMD_DIR;
  const match = findMatchingAgentServiceUnit(cwd, systemdDir || undefined);
  return match ? `${match.values.name}-buzz-bridge.service` : null;
}

function stopActiveBridge(cwd: string, unit: string | null): string | null | false {
  if (!unit) return null;
  const active = commandResult("systemctl", ["is-active", "--quiet", unit], cwd, false);
  if (active.status !== 0) return null;
  const stopped = commandResult("sudo", ["-n", "systemctl", "stop", unit], cwd);
  if (stopped.status === 0) return unit;
  fail(`Could not stop the active Buzz bridge. Run exactly:\n  sudo -n systemctl stop ${unit}`);
  return false;
}

function startStoppedBridge(cwd: string, unit: string): boolean {
  const started = commandResult("sudo", ["-n", "systemctl", "start", unit], cwd);
  if (started.status === 0) return true;
  fail(
    `Could not restart the Buzz bridge. Run exactly:\n` +
      `  sudo -n systemctl start ${unit}\n` +
      `  systemctl status ${unit}`,
  );
  return false;
}

/**
 * A third-party extension whose declared peer range trails the certified
 * eve (the Vercel-owned @github-tools/eve-extension does) makes npm's
 * default resolver ERESOLVE before it will write a tree at all. That is not
 * a reason to abort the upgrade: retry the same install with
 * --legacy-peer-deps so the tree is written, then let assessPeerTree judge
 * WHO actually objects. A @kybernesis or root conflict still stops
 * everything; only a stale third-party edge is tolerated (same principle as
 * the KYB-548 peer-tree gate). KYB-561.
 */
function npmInstall(cwd: string, args: string[]): CommandResult {
  let result = commandResult("npm", args, cwd);
  if (result.status !== 0 && /ERESOLVE/i.test(`${result.stdout}\n${result.stderr}`)) {
    console.log(yellow("\n  ! npm reported a peer conflict. Retrying with --legacy-peer-deps so the installed peer tree can be assessed."));
    result = commandResult("npm", [...args, "--legacy-peer-deps"], cwd);
  }
  return result;
}

function manifestMoved(migration: ManifestMigration): boolean {
  return migration.moves.length > 0 || migration.registry !== null;
}

function reportManifestMigration(migration: ManifestMigration): void {
  for (const move of migration.moves) {
    console.log(
      move.to === null
        ? `  ${green("-")} ${move.name} removed ${dim(`(${move.why})`)}`
        : `  ${yellow("↑")} ${move.name}: ${move.from} → ${move.to} ${dim(`(${move.why})`)}`,
    );
  }
  if (migration.registry) console.log(`  ${green("+")} @kybernesis registry → ${migration.registry.to} ${dim("(the items built for this eve line)")}`);
}

function reportSourceMigration(cwd: string): void {
  const result = migrateSources(cwd);
  for (const file of result.updated) console.log(`  ${green("+")} updated ${file} ${dim(`(for eve ${EVE_VERSION})`)}`);
  for (const file of result.removed) console.log(`  ${green("-")} removed ${file} ${dim("(mounted an extension that does not run on this eve)")}`);
  for (const { file, action } of result.manual) console.log(`  ${yellow("!")} ${file}: ${action}`);
  if (result.updated.length || result.removed.length || result.manual.length) console.log();
}

/** The one line `kyb upgrade --check` prints for a program to read; everything else it prints is for people. */
export const UPGRADE_PLAN_PREFIX = "KYB_UPGRADE_PLAN ";

function printPlan(plan: Record<string, unknown>): void {
  console.log(`${UPGRADE_PLAN_PREFIX}${JSON.stringify(plan)}`);
}

export async function upgrade(options: UpgradeOptions = {}): Promise<void> {
  console.log(bold("\nkyb upgrade — checking @kybernesis/* and eve against npm\n"));
  const cwd = process.cwd();
  const packagePath = join(cwd, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>;
  const deps = {
    ...((pkg.dependencies as Record<string, string> | undefined) ?? {}),
    ...((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
  };

  const selfVersion = checkSelfVersion();
  if (selfVersion.kind === "stale" && !options.allowStale && !options.check) {
    /**
     * A stale kyb that is the PROJECT's own dependency renews itself.
     *
     * On every self-hosted agent, kyb is in package.json and `npx kyb` runs
     * that copy; a global install — the printed fix until now — changes
     * nothing there, and the person who followed it was back at the same
     * message. So when the project owns kyb, install the latest into the
     * project and run the upgrade again from that copy. The re-run is marked
     * so that a registry that has not caught up cannot make this loop.
     */
    if (deps["@kybernesis/create"] && process.env.KYB_UPGRADE_RENEWED !== "1") {
      console.log(`  ${yellow("↑")} kyb ${selfVersion.installed} → ${selfVersion.latest} ${dim("(this project's own copy; renewing it first)")}`);
      const renewed = run("npm", ["install", `@kybernesis/create@${selfVersion.latest}`, "--no-audit", "--no-fund"], { cwd, allowFail: true, quiet: true });
      const cli = join(cwd, "node_modules/@kybernesis/create/dist/cli.js");
      if (renewed && existsSync(cli)) {
        const again = spawnSync(process.execPath, [cli, "upgrade", ...process.argv.slice(3)], {
          cwd, stdio: "inherit", env: { ...process.env, KYB_UPGRADE_RENEWED: "1" },
        });
        process.exitCode = again.status ?? 1;
        return;
      }
    }
    console.log(`  ${yellow("!")} ${selfVersion.message}`);
    console.log(`    ${dim(deps["@kybernesis/create"] ? `npm install @kybernesis/create@latest && npx kyb upgrade` : selfVersion.fix)}\n`);
    process.exitCode = 1;
    return;
  }
  if (selfVersion.kind === "stale") {
    console.log(`  ${yellow("!")} ${selfVersion.message}`);
    console.log(`    ${dim(selfVersion.fix)} ${dim("(continuing: --allow-stale)")}\n`);
  }

  reportAgentInputLimit(cwd);

  // An agent already on a newer eve line than this kyb was certified on must
  // be upgraded by that line's kyb: from here every @kybernesis package would
  // be "upgraded" to a build for the older eve.
  const eveNow = installedPackageValue(cwd, "eve", ".version");
  const nowLine = eveNow ? majorMinor(eveNow) : null;
  const ownLine = majorMinor(EVE_VERSION);
  // Within one line, a kyb certified for an older eve must not carry the agent back to it.
  const sameLineNewer = Boolean(eveNow && nowLine && ownLine && nowLine[0] === ownLine[0] && nowLine[1] === ownLine[1] && versionCompare(eveNow, EVE_VERSION) > 0);
  if (nowLine && ownLine && (sameLineNewer || nowLine[0] > ownLine[0] || (nowLine[0] === ownLine[0] && nowLine[1] > ownLine[1]))) {
    if (options.check) printPlan({ ok: false, unresolved: ["eve"], changes: [], resetsConversations: false });
    fail(
      `This agent runs eve ${eveNow}, newer than this kyb is certified for (${EVE_VERSION}). ` +
        `Run the kyb for its line:\n  npx --yes --package=@kybernesis/create@eve-${nowLine[0]}.${nowLine[1]} kyb upgrade\n` +
        `Nothing was changed.`,
    );
    return;
  }
  const selfInstalled = "installed" in selfVersion ? selfVersion.installed : undefined;

  const entries = dependencyEntries(pkg);
  const installedVersions = new Map<string, string>();
  const targetVersions = new Map<string, string>();
  const installedPeers = new Map<string, string | undefined>();
  const targetPeers = new Map<string, string | undefined>();
  const unresolved = new Set<string>();

  for (const name of [...new Set(entries.map((entry) => entry.name))]) {
    const installed = installedPackageValue(cwd, name, ".version");
    if (!installed) {
      console.log(`  ${yellow("!")} ${name}: could not resolve installed version`);
      unresolved.add(name);
      continue;
    }
    installedVersions.set(name, installed);

    // eve goes to the certified pin. Everything else goes to the newest build
    // that supports the eve this host will be running — NOT npm's `latest`,
    // which for a per-eve-line package is routinely a build for a different
    // line and installs without complaint.
    // kyb itself declares no eve peer, so the newest published kyb can belong
    // to another eve line. The project carries the kyb doing this upgrade (a
    // stale one renewed itself above), never a newer one.
    const target =
      name === "eve"
        ? EVE_VERSION
        : name === "@kybernesis/create"
          ? selfInstalled && versionLt(installed, selfInstalled) ? selfInstalled : installed
          : name.startsWith("@kybernesis/")
            ? newestBuildForEve(name, EVE_VERSION)
            : capture("npm", ["view", name, "version"])?.trim();
    if (!target) {
      console.log(
        `  ${yellow("!")} ${name}: ` +
          (name.startsWith("@kybernesis/")
            ? `no published build declares support for eve ${EVE_VERSION} — leaving it alone`
            : "could not resolve target version"),
      );
      unresolved.add(name);
      continue;
    }
    targetVersions.set(name, target);

    if (name.startsWith("@kybernesis/")) {
      installedPeers.set(name, installedPackageValue(cwd, name, ".peerDependencies?.eve || ''") ?? undefined);
      targetPeers.set(name, targetEvePeer(name, target));
    }

    if (installed === target) {
      console.log(
        `  ${green("✓")} ${name}@${installed} ${dim(name === "eve" ? "(certified)" : name.startsWith("@kybernesis/") ? `(newest for eve ${EVE_VERSION})` : "(latest)")}`,
      );
    } else if (name === "eve" && versionLt(EVE_VERSION, installed)) {
      console.log(`  ${yellow("!")} eve@${installed} is AHEAD of the certified ${EVE_VERSION} ${dim("— unsupported territory")}`);
    } else {
      console.log(
        `  ${yellow("↑")} ${name}: ${installed} → ${target}` +
          (name === "eve" ? ` ${dim("(Kybernesis-certified)")}` : ""),
      );
    }
  }

  const eveInstalled = installedVersions.get("eve");
  const eveLatest = capture("npm", ["view", "eve", "version"])?.trim();
  if (eveLatest && versionLt(EVE_VERSION, eveLatest)) {
    console.log(dim(`    note: eve@${eveLatest} exists upstream; ${EVE_VERSION} is the newest Kybernesis-certified version.`));
  }

  if (unresolved.size > 0) {
    if (options.check) printPlan({ ok: false, unresolved: [...unresolved].sort(), changes: [], resetsConversations: false });
    fail(
      `\nUpgrade planning failed for ${[...unresolved].sort().join(", ")}. ` +
        `No manifest, dependency tree, or service state was changed.`,
    );
    return;
  }

  const targets: UpgradeTarget[] = entries.map((entry) => ({
    name: entry.name,
    section: entry.section,
    currentRange: entry.range,
    installedVersion: installedVersions.get(entry.name)!,
    targetVersion: targetVersions.get(entry.name)!,
    installedEvePeer: installedPeers.get(entry.name),
    targetEvePeer: targetPeers.get(entry.name),
  }));

  const eveTarget = targetVersions.get("eve");
  const installedMajorMinor = eveInstalled ? majorMinor(eveInstalled) : null;
  const targetMajorMinor = eveTarget ? majorMinor(eveTarget) : null;
  if ((eveInstalled && !installedMajorMinor) || (eveTarget && !targetMajorMinor)) {
    fail(`Cannot safely compare Eve versions ${JSON.stringify(eveInstalled)} and ${JSON.stringify(eveTarget)}.`);
    return;
  }
  const eveChanged = Boolean(eveInstalled && eveTarget && versionLt(eveInstalled, eveTarget));
  const cleanInstall = Boolean(
    eveChanged &&
      installedMajorMinor &&
      targetMajorMinor &&
      (installedMajorMinor[0] !== targetMajorMinor[0] || installedMajorMinor[1] !== targetMajorMinor[1]),
  );

  // eve already at the pin but saved as a range (an agent scaffolded before
  // the pin was exact, or installed by hand): pin it in place. The version
  // does not move, so this is not a change to plan or approve.
  const loosePin = Boolean(eveTarget && eveInstalled === eveTarget && targets.some((target) => target.name === "eve" && target.currentRange !== eveTarget));

  const changed = [...new Set(targets
    .filter((target) => target.installedVersion !== target.targetVersion && !(target.name === "eve" && versionLt(target.targetVersion, target.installedVersion)))
    .map((target) => `${target.name}@${target.targetVersion}`))];

  // Third-party pins, dropped extensions and the registry namespace for this
  // eve line. pkg now carries them; it is written below with the rest.
  const manifest = migrateManifest(pkg, REGISTRY_URL);

  if (options.check) {
    printPlan({
      ok: true,
      eve: { installed: eveInstalled ?? null, certified: EVE_VERSION },
      changes: [
        ...new Map(targets
          .filter((target) => changed.includes(`${target.name}@${target.targetVersion}`))
          .map((target) => [target.name, { name: target.name, from: target.installedVersion, to: target.targetVersion }])).values(),
        ...manifest.moves.map((move) => ({ name: move.name, from: move.from, to: move.to ?? "removed" })),
        // Packages every agent now ships with that this one predates: an
        // upgrade adds them, so the Update button has to show them.
        ...planStudioCore(deps, (name) => newestBuildForEve(name, EVE_VERSION)),
      ],
      resetsConversations: eveChanged,
    });
    return;
  }

  if (eveChanged && !(await approveEveChange(cwd, options.yes === true, Boolean(deps["@kybernesis/buzz"])))) {
    process.exitCode = 1;
    return;
  }

  repairLocalQueueTimeouts(cwd, deps);

  if (changed.length === 0) {
    if (manifestMoved(manifest)) {
      reportManifestMigration(manifest);
      writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
      const reinstalled = npmInstall(cwd, ["install"]);
      if (reinstalled.status !== 0) {
        fail("\nnpm install failed after the dependency moves above; package.json carries them, the tree may not.");
        return;
      }
    }
    if (loosePin) {
      const pinned = commandResult("npm", ["install", "--save-exact", `eve@${eveTarget}`], cwd);
      if (pinned.status !== 0) {
        console.log(red(`\nCould not pin eve exactly to ${eveTarget}:\n${pinned.stderr.trim()}`));
        process.exitCode = 1;
        return;
      }
      console.log(`  ${green("✓")} eve pinned exactly to ${eveTarget} ${dim("(was a range)")}`);
    }
    console.log(`\n${green("Everything is at latest certified versions.")}\n`);
    repairBuzzSetup(cwd, deps);
    repairRemovedDefaultTools(cwd);
    repairSandboxCleanupHooks(cwd, deps);
    reportGithubToolsMountRepair(cwd);
    repairHostArtifacts(cwd, deps);
    repairEvalCommand(cwd);
    repairNotifySetup(cwd, deps);
    const added: unknown[] = [...repairStudioCore(cwd, deps), ...repairRoutineTools(cwd, deps)];
    repairReasoningSandboxes(cwd, deps);
    repairManageRestart(cwd, deps);
    repairExeClaudeRoutes(cwd, deps);
    reportSourceMigration(cwd);
    if (added.length === 0) return;
    // New tools and a schedule on a live agent: the same gate as any upgrade.
    run("npm", ["run", "typecheck"], { cwd });
    if (options.skipEval) {
      console.log(yellow("\nEval gate SKIPPED (--skip-eval). Run `npm run eval` before deploying.\n"));
      return;
    }
    await runUpgradeEvalGate(cwd, options.host);
    return;
  }

  console.log(bold(`\nInstalling: ${changed.join(", ")}\n`));
  reportManifestMigration(manifest);

  let stoppedBridge: string | null = null;
  if (cleanInstall && deps["@kybernesis/buzz"]) {
    const stopped = stopActiveBridge(cwd, buzzBridgeUnit(cwd));
    if (stopped === false) return;
    stoppedBridge = stopped;
  }

  // A new eve line: keep the conversations aside before anything on it boots
  // (its first boot deletes an older line's store, and the eval gate's dev
  // server shares the store with production), and drop the old line's caches.
  const storeLine = cleanInstall && installedMajorMinor ? installedMajorMinor.join(".") : null;
  if (storeLine) {
    const kept = backUpWorkflowStore(cwd, storeLine);
    if (kept !== "none") {
      console.log(`  ${green("+")} conversations from eve ${storeLine} kept at ${workflowStoreBackup(storeLine)}${kept === "kept" ? ` ${dim("(from an earlier attempt)")}` : ""}`);
    }
    for (const dir of clearStaleEveCaches(cwd)) console.log(`  ${green("-")} cleared ${dir} ${dim(`(built for eve ${storeLine})`)}`);
  }

  if (cleanInstall) {
    rewriteManifest(cwd, pkg, targets);
    try {
      rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
      rmSync(join(cwd, "package-lock.json"), { force: true });
    } catch (error) {
      fail(`Could not remove npm resolver state: ${(error as Error).message}`);
      recoveryGuidance(targets, stoppedBridge ?? undefined);
      return;
    }
  }

  // Outside a clean install, eve goes in with --save-exact for the same
  // reason rewriteManifest pins it: npm would save a caret by default.
  const eveChange = changed.find((spec) => spec.startsWith("eve@")) ?? (loosePin ? `eve@${eveTarget}` : undefined);
  const others = changed.filter((spec) => spec !== eveChange);

  if (!cleanInstall && manifestMoved(manifest)) writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

  const installArgs = cleanInstall ? ["install"] : ["install", ...others];
  let installed: CommandResult =
    cleanInstall || others.length > 0 || manifestMoved(manifest) ? npmInstall(cwd, installArgs) : { status: 0, stdout: "", stderr: "" };
  if (installed.status === 0 && !cleanInstall && eveChange) {
    installed = npmInstall(cwd, ["install", "--save-exact", eveChange]);
  }
  if (installed.status !== 0) {
    const output = `${installed.stdout}\n${installed.stderr}`;
    if (/ERESOLVE/i.test(output)) {
      console.log(red("\nnpm reported ERESOLVE while installing the planned dependency set."));
    } else {
      console.log(red("\nnpm install failed before the dependency tree could be verified."));
    }
    recoveryGuidance(targets, stoppedBridge ?? undefined);
    process.exitCode = 1;
    return;
  }

  const validation = commandResult("npm", ["ls", "eve"], cwd);
  if (validation.status !== 0) {
    /**
     * Judge WHO objects, not merely that something did.
     *
     * A third-party extension whose declared range trails the framework is not
     * a broken install, and letting it veto the upgrade left kyber without the
     * host artifacts it was being upgraded for (KYB-548). A Kybernesis package
     * disagreeing with the framework it is pinned against still stops
     * everything, and so does an objection we cannot attribute.
     */
    const verdict = assessPeerTree(commandResult("npm", ["ls", "eve", "--json"], cwd, false).stdout);
    if (verdict.fatal || verdict.ok) {
      fail("npm ls eve failed. The installed peer tree is not valid.");
      recoveryGuidance(targets, stoppedBridge ?? undefined);
      return;
    }
    console.log(yellow(`  ! ${staleRangeWarning(verdict.offenders, "eve")}`));
  }

  if (stoppedBridge && !startStoppedBridge(cwd, stoppedBridge)) return;

  repairBuzzSetup(cwd, deps);
  repairRemovedDefaultTools(cwd);
  repairSandboxCleanupHooks(cwd, deps);
  reportGithubToolsMountRepair(cwd);
  repairHostArtifacts(cwd, deps);
  repairEvalCommand(cwd);
  repairNotifySetup(cwd, deps);
  repairStudioCore(cwd, deps);
  repairRoutineTools(cwd, deps);
  repairReasoningSandboxes(cwd, deps);
  repairManageRestart(cwd, deps);
  repairExeClaudeRoutes(cwd, deps);
  reportSourceMigration(cwd);

  run("npm", ["run", "typecheck"], { cwd });
  if (eveChanged) {
    const infoOk = run("npx", ["eve", "info"], { cwd, allowFail: true, quiet: true });
    console.log(infoOk ? green("  ✓ eve discovery clean after framework upgrade") : red("  ✗ eve info failed after framework upgrade — inspect before going further"));
  }

  if (options.skipEval) {
    console.log(yellow("\nEval gate SKIPPED (--skip-eval). Run `npm run eval` before deploying.\n"));
    return;
  }

  const outcome = await runUpgradeEvalGate(cwd, options.host);
  // Going back means the old line, and the old line needs its conversations.
  if (outcome === "failed" && storeLine && restoreWorkflowStore(cwd, storeLine)) {
    console.log(`  ${green("+")} conversations from eve ${storeLine} put back from ${workflowStoreBackup(storeLine)} ${dim("(for when the agent goes back to it)")}\n`);
  }
}
