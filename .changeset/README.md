# Changesets

The packages under `packages/` are versioned with [Changesets](https://github.com/changesets/changesets).
After changing a package, run `npm run changeset`, pick the packages and the bump, and commit the
file it writes here. `npm run version-packages` applies them: it bumps versions and writes each
package's `CHANGELOG.md`. Nothing is published from this repo yet (decided 2026-11-30); the app
uses the packages through the npm workspace.

The NavWebMcp protocol version (`lib/protocol.ts`, the root `CHANGELOG.md`) is separate and is not
managed by Changesets.
