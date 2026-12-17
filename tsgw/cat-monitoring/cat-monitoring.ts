export function logAgentError(
  error: unknown,
  context: Record<string, string | number | boolean | undefined>,
): void {
  if (error instanceof Error && error.name === "AbortError") return;
  console.error("[pi-web]", context, error);
}
