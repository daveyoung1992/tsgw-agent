import { findPrivateWebEnvMention, isPrivateWebEnvName } from "../tsgw/secret-env/index";
import type { McpConfigFieldRef } from "./api-types";
import { isRecord } from "./is-record";

// The browser preview and server routes share the SDK's resolved fields and
// the rules for refusing references to private Web environment variables.
export { WEB_PASSWORD_VARIABLE } from "../tsgw/secret-env/index";

export interface McpResolvedConfigValue extends McpConfigFieldRef {
  value: string;
}

/** The SDK's value parsers `findWebPasswordField()` needs; the browser passes its port of them. */
export interface McpConfigValueParsers {
  isCommandConfigValue(value: string): boolean;
  getConfigValueEnvVarNames(value: string): string[];
}

function stringEntries(value: unknown): [string, string][] {
  return isRecord(value)
    ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
    : [];
}

/**
 * The values pi resolves in this process before it connects: `${NAME}`,
 * `$NAME`, `!command`. The SDK's transport resolves a stdio entry's `env`, and
 * an HTTP entry's headers and `oauth.clientSecret`, telling them apart by
 * whether `url` is present. Anything else is used as written. Accepts an
 * entry the SDK has not validated: values that are not strings are skipped.
 */
export function resolvedConfigValues(config: unknown): McpResolvedConfigValue[] {
  if (!isRecord(config)) return [];
  if (!("url" in config)) {
    return stringEntries(config.env).map(([name, value]) => ({ kind: "env", name, value }));
  }
  const values: McpResolvedConfigValue[] = stringEntries(config.headers).map(([name, value]) => ({
    kind: "header",
    name,
    value,
  }));
  const clientSecret = isRecord(config.oauth) ? config.oauth.clientSecret : undefined;
  if (typeof clientSecret === "string") values.push({ kind: "oauth-client-secret", value: clientSecret });
  return values;
}

/** Values resolve in the host. Match names case-insensitively, including bare mentions in commands. */
export function findPrivateWebEnvReference(
  config: unknown,
  parsers: McpConfigValueParsers,
): { field: McpConfigFieldRef; variable: string } | undefined {
  for (const { value, ...field } of resolvedConfigValues(config)) {
    const variable = parsers.isCommandConfigValue(value)
      ? findPrivateWebEnvMention(value)
      : parsers.getConfigValueEnvVarNames(value).map((name) => name.toUpperCase()).find(isPrivateWebEnvName);
    if (variable) return { field, variable };
  }
  return undefined;
}

/** Existing MCP callers use this field with the `web-password` refusal code. */
export function findWebPasswordField(config: unknown, parsers: McpConfigValueParsers): McpConfigFieldRef | undefined {
  return findPrivateWebEnvReference(config, parsers)?.field;
}
