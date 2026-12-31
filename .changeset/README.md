# Internal versioning

Run `pnpm changeset` for package changes. Select affected packages and describe the consumer-visible change. Include the SDK when a re-export changes its API. Use patch for compatible fixes, minor for additions and major for breaking contracts. Tooling-only edits do not need a changeset.

Review pending entries with `pnpm exec changeset status` against main. A release maintainer runs `pnpm version-packages`, refreshes the lockfile with `pnpm install`, reviews version and changelog edits and runs `pnpm check`. Packages remain private. No publication or tag creation is configured.
