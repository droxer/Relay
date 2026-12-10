import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { AGENT_NAMES, agentCredentialEnvNames } from "relay-core";

// Deliberately omit arbitrary shell variables and Node's code-loading settings.
const SETTING_KEYS = new Set([
  "HOME", "PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "OPENAI_BASE_URL",
  "RELAY_DAEMON_MAX_GUESTS", "RELAY_DAEMON_MAX_CONCURRENT_BOOTS",
  "RELAY_DAEMON_MAX_CONCURRENT_RUNS", "RELAY_DAEMON_RUNTIME_LIMITS",
]);
const CREDENTIAL_KEYS = new Set(AGENT_NAMES.flatMap(agent => [...agentCredentialEnvNames(agent)]));
const ALLOWED_KEYS = new Set([...SETTING_KEYS, ...CREDENTIAL_KEYS]);

// Older service profiles and private environment files may still name Kimi.
// Ignore only its retired settings; a key still used by Pi remains allowed.
const RETIRED_ENV_KEYS = new Set([
  "KIMI_CODE_HOME", "KIMI_API_KEY", "KIMI_BASE_URL", "KIMI_MODEL",
  "MOONSHOT_API_KEY", "MOONSHOT_BASE_URL", "MOONSHOT_MODEL",
  "KIMI_MODEL_NAME", "KIMI_MODEL_API_KEY", "KIMI_MODEL_BASE_URL",
  "KIMI_MODEL_PROVIDER_TYPE", "KIMI_MODEL_MAX_CONTEXT_SIZE", "KIMI_MODEL_CAPABILITIES",
  "KIMI_MODEL_DISPLAY_NAME", "KIMI_MODEL_MAX_OUTPUT_SIZE", "KIMI_MODEL_REASONING_KEY",
  "KIMI_MODEL_THINKING_EFFORT", "KIMI_MODEL_ADAPTIVE_THINKING",
]);

export interface RuntimeProfile {
  version: 1;
  environment: Record<string, string>;
  environmentFile?: string;
}

function validateEnvironment(value: unknown, allowed = ALLOWED_KEYS): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime environment must be a JSON object.");
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) {
      if (RETIRED_ENV_KEYS.has(key)) continue;
      throw new Error(`Unsupported runtime environment variable: ${key}`);
    }
    if (typeof item !== "string" || item.includes("\0")) throw new Error(`Invalid runtime environment variable: ${key}`);
    env[key] = item;
  }
  return env;
}

function readPrivateJson(path: string): unknown {
  if (!isAbsolute(path)) throw new Error("Runtime configuration paths must be absolute.");
  const stat = lstatSync(path);
  // Windows has no POSIX mode bits to check; files under the user profile are private by ACL.
  const broad = process.platform !== "win32" && (stat.mode & 0o077) !== 0;
  if (!stat.isFile() || broad || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Runtime configuration must be an owned private file (chmod 600).");
  }
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("Invalid runtime configuration JSON."); }
}

export function captureRuntimeProfile(env: NodeJS.ProcessEnv, environmentFile?: string): RuntimeProfile {
  const referenced = environmentFile ? validateEnvironment(readPrivateJson(environmentFile)) : {};
  // Never silently discard keys that made the interactive runtime usable.
  const missing = [...CREDENTIAL_KEYS].filter(key => !SETTING_KEYS.has(key) && env[key] && referenced[key] === undefined);
  if (missing.length) {
    throw new Error(`Background runtime settings require --runtime-env-file (private JSON): ${missing.join(", ")}. ` +
      "If your Agent CLIs use saved logins, unset these variables for the installer and retry.");
  }
  const environment = Object.fromEntries([...SETTING_KEYS].flatMap(key => env[key] === undefined ? [] : [[key, env[key]!]]));
  return { version: 1, environment, ...(environmentFile ? { environmentFile } : {}) };
}

export function writeRuntimeProfile(stateDir: string, profile: RuntimeProfile): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "runtime-profile.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return path;
}

/**
 * A saved profile with the installing shell's PATH in front, so re-running the
 * installer (`relay update`) finds agent CLIs installed since setup while
 * keeping directories only the original shell had.
 */
export function withCurrentPath(profile: RuntimeProfile, currentPath: string | undefined, separator: string): RuntimeProfile {
  if (!currentPath) return profile;
  const entries = [...currentPath.split(separator), ...(profile.environment.PATH ?? "").split(separator)].filter(Boolean);
  return { ...profile, environment: { ...profile.environment, PATH: [...new Set(entries)].join(separator) } };
}

export function loadRuntimeProfile(path: string): Record<string, string> {
  return runtimeProfileEnvironment(readPrivateJson(path));
}

/** Retain captured settings and the live credentials reference when upgrading an installed service. */
export function readRuntimeProfile(path: string): RuntimeProfile {
  const value = readPrivateJson(path);
  runtimeProfileEnvironment(value);
  return value as RuntimeProfile;
}

export function runtimeProfileEnvironment(value: unknown): Record<string, string> {
  const raw = value as Partial<RuntimeProfile> | null;
  if (!raw || raw.version !== 1 || Object.keys(raw).some(key => !["version", "environment", "environmentFile"].includes(key))) throw new Error("Unsupported runtime profile.");
  const env = validateEnvironment(raw.environment, SETTING_KEYS);
  if (raw.environmentFile !== undefined) {
    if (typeof raw.environmentFile !== "string") throw new Error("Invalid runtime environment file reference.");
    Object.assign(env, validateEnvironment(readPrivateJson(raw.environmentFile)));
  }
  return env;
}
