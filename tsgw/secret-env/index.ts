// Shared by subprocess environment filters and the browser-safe MCP config reader.
export const WEB_PASSWORD_VARIABLE = "PI_WEB_PASSWORD";

const PRIVATE_WEB_ENV_NAMES: readonly string[] = [
  WEB_PASSWORD_VARIABLE,
  "PI_WEB_SESSION_SECRET",
  "PI_WEB_OIDC_CLIENT_SECRET",
  "PI_WEB_HEALTH_SOCKET",
];

/** Match an environment name after applying the caller's casing rules. */
export function isPrivateWebEnvName(name: string): boolean {
  return PRIVATE_WEB_ENV_NAMES.includes(name);
}

/** Config commands can name a variable without using shell interpolation. */
export function findPrivateWebEnvMention(text: string): string | undefined {
  const comparable = text.toUpperCase();
  return PRIVATE_WEB_ENV_NAMES.find((name) => comparable.includes(name));
}

export function withoutPrivateWebEnv(base: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.keys(env)) {
    if (isPrivateWebEnvName(platform === "win32" ? name.toUpperCase() : name)) delete env[name];
  }
  return env;
}
