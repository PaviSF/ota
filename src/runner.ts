import type { ChildProcess, SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import spawn from "cross-spawn";
import type { ChannelSettings, OtaConfig } from "./store";

export const PLATFORMS = ["android", "ios"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** A single (channel, version, platform) the user can include or leave out of a push. */
export interface Target extends ChannelSettings {
  channel: string;
  version: string;
  platform: Platform;
}

export interface Job extends ChannelSettings {
  channel: string;
  version: string;
  platforms: Platform[];
}

export type JobStatus = "pending" | "running" | "done" | "failed";

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface RunOptions {
  cwd: string;
  /** Stream publish output to the terminal instead of piping it to onOutput. */
  inherit?: boolean;
  onOutput?: (line: string) => void;
  onStatus?: (index: number, status: JobStatus) => void;
  spawnFn?: SpawnFn;
}

/** Every (channel, assigned version, platform), in the order the channels were given. */
export function buildTargets(
  cfg: OtaConfig,
  channels: string[],
  platforms: readonly Platform[] = PLATFORMS,
): Target[] {
  return channels.flatMap((channel) =>
    (cfg.channels[channel] ?? []).flatMap((version) =>
      platforms.map((platform) => ({ ...cfg.settings?.[channel], channel, version, platform })),
    ),
  );
}

export const targetKey = (t: Target) => `${t.channel}\0${t.version}\0${t.platform}`;

/** Merges targets into one job per (channel, version), keeping first-seen order. */
export function groupTargets(targets: Target[]): Job[] {
  const jobs = new Map<string, Job>();
  for (const { platform, ...target } of targets) {
    const { channel, version } = target;
    const key = `${channel}\0${version}`;
    const job = jobs.get(key) ?? { ...target, platforms: [] };
    if (!job.platforms.includes(platform)) job.platforms.push(platform);
    jobs.set(key, job);
  }
  for (const job of jobs.values()) job.platforms = PLATFORMS.filter((p) => job.platforms.includes(p));
  return [...jobs.values()];
}

/** One job per (channel, assigned version) covering the given platforms. */
export const buildJobs = (cfg: OtaConfig, channels: string[], platforms: readonly Platform[] = PLATFORMS) =>
  groupTargets(buildTargets(cfg, channels, platforms));

export function jobLabel(job: Job): string {
  const how = [job.tool === "eoas" && "eoas", job.environment && `env ${job.environment}`, job.envFile && `file ${job.envFile}`]
    .filter(Boolean)
    .join(", ");
  return `${job.channel} · ${job.version} · ${job.platforms.join("+")}${how && ` [${how}]`}`;
}

// Pinned so the CLI doesn't drift away from the xprem server's version.
const EOAS = "eoas@3.2.6";

/** With every platform selected, the platform flag is omitted so one call covers all of them. */
export function easArgs(job: Job, message: string): string[] {
  if (job.platforms.length === 0) throw new Error("No platform selected");
  const args = ["update", "--channel", job.channel];
  if (job.platforms.length < PLATFORMS.length) args.push("-p", job.platforms[0]);
  args.push("-m", message, "--non-interactive");
  if (job.environment) args.push("--environment", job.environment);
  return args;
}

export interface Command {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The process that publishes one job. */
export function jobCommand(job: Job, message: string, windows = process.platform === "win32"): Command {
  const env: Record<string, string> = { APP_VERSION: job.version };
  if (job.tool !== "eoas") return { command: "eas", args: easArgs(job, message), env };

  if (job.platforms.length === 0) throw new Error("No platform selected");
  // xprem calls it a branch; ota uses the channel name for it.
  const args = ["-y", EOAS, "publish", "--branch", job.channel];
  if (job.platforms.length < PLATFORMS.length) args.push("--platform", job.platforms[0]);
  // Publish uncommitted changes too, as `eas update` does.
  args.push("--nonInteractive", "--disableRepositoryCheck", "-m");
  if (!job.environment) return { command: "npx", args: [...args, message], env };

  // env:exec runs a shell string, so the message goes through a variable instead of being spliced
  // in. cmd.exe expands before parsing, so a double quote could still break out there.
  env.OTA_MESSAGE = windows ? message.replace(/"/g, "'") : message;
  const ref = windows ? '"%OTA_MESSAGE%"' : '"$OTA_MESSAGE"';
  return {
    command: "eas",
    args: ["env:exec", job.environment, ["npx", ...args, ref].join(" "), "--non-interactive"],
    env,
  };
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function lineReader(emit: (line: string) => void) {
  let buffer = "";
  const out = (raw: string) => {
    const line = raw.replace(ANSI_RE, "").trimEnd();
    if (line) emit(line);
  };
  return {
    push(chunk: Buffer | string) {
      const parts = (buffer + chunk.toString()).split(/\r\n|\r|\n/);
      buffer = parts.pop() ?? "";
      parts.forEach(out);
    },
    flush() {
      out(buffer);
      buffer = "";
    },
  };
}

const ENV_LINE =
  /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)'|([^#\r\n]*))/gm;

/** The variables in an env file, or undefined if there is no such file. No ${} expansion. */
export function readEnvFile(root: string, file: string): Record<string, string> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.resolve(root, file), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  return Object.fromEntries(
    [...text.matchAll(ENV_LINE)].map((m) => [m[1], m[2] ?? m[3] ?? m[4].trim()]),
  );
}

/** The xprem token: .env first, then the shell. */
export function eoasToken(root: string, name = "EOO_TOKEN"): string | undefined {
  return readEnvFile(root, ".env")?.[name] || process.env[name] || undefined;
}

let current: ChildProcess | undefined;

/** Kills the publish process that is currently running, if any. */
export function killCurrent(): void {
  current?.kill();
}

/** Resolves with the exit code; a process that fails to start counts as code 1. */
export function runJob(job: Job, message: string, opts: RunOptions): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      current = undefined;
      stdout.flush();
      stderr.flush();
      resolve(code);
    };
    const emit = (line: string) => opts.onOutput?.(line);
    const stdout = lineReader(emit);
    const stderr = lineReader(emit);

    const { command, args, env } = jobCommand(job, message);
    const abort = (why: string) => {
      if (opts.inherit) console.error(why);
      else emit(why);
      settle(1);
    };
    const fileEnv = job.envFile ? readEnvFile(opts.cwd, job.envFile) : {};
    if (!fileEnv) return abort(`${job.envFile} not found`);
    if (job.tool === "eoas") {
      const token = fileEnv[job.tokenEnv ?? "EOO_TOKEN"] || eoasToken(opts.cwd, job.tokenEnv);
      if (token) env.EOO_TOKEN = token;
      else if (job.tokenEnv) return abort(`${job.tokenEnv} is not set in .env or the shell`);
    }
    const child = (opts.spawnFn ?? spawn)(command, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...fileEnv, ...env },
      stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    current = child;
    child.stdout?.on("data", (chunk) => stdout.push(chunk));
    child.stderr?.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (err) => {
      emit(`Failed to start ${command}: ${err.message}`);
      settle(1);
    });
    child.on("close", (code) => settle(code ?? 1));
  });
}

/** Runs jobs one after another and stops at the first failure. Returns true if all succeeded. */
export async function runJobs(jobs: Job[], message: string, opts: RunOptions): Promise<boolean> {
  for (const [i, job] of jobs.entries()) {
    opts.onStatus?.(i, "running");
    const code = await runJob(job, message, opts);
    if (code !== 0) {
      opts.onStatus?.(i, "failed");
      return false;
    }
    opts.onStatus?.(i, "done");
  }
  return true;
}
