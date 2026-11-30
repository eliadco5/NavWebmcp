// The package's own test run (`npm test` here), independent of the app's config.
// Tests choose jsdom per file (// @vitest-environment jsdom).
export default { test: { environment: "node", include: ["test/**/*.test.ts"] } };
