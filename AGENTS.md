# Pi Agent Router releases

This branch contains the public distribution of `@youngwawapro/pi-agent-router`. Keep user settings, provider endpoints, model lists, MCP aliases, local paths, credentials and environment-specific operations outside the package. Review the packed files against the allowlist and keep all required notices.

Publish a new version only through the repository's `pi-router-npm.yml` workflow on `pi-router`. Use the official npm registry, the `next` tag and GitHub OIDC. An ordinary push runs checks. The release commit must be explicitly authorized. Confirm the registry version and integrity before rollout. Retry only the read-only verification job if the registry response is delayed.

Use the managed npm updater for scheduled and manual upgrades of managed installations. Respect its lock, hold, idle checks and rollback. Never deploy a checkout, local tarball or a second plugin registration to such an installation. Keep the user configuration and any existing sessions intact.
