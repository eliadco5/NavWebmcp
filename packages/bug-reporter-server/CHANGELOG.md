# @navwebmcp/bug-reporter-server

## 0.1.1

### Patch Changes

- Accept Zod 4 as well as Zod 3 (`zod` peer range `^3.23.0 || ^4.0.0`). The schemas now
  give `z.record` its key schema, which both versions support.
- Updated dependencies: @navwebmcp/bug-reporter@0.1.1

## 0.1.0

### Minor Changes

- First release as a package, extracted from NavWebMcp: Web-standard handlers, swappable
  report and attachment stores, upload tokens, and the Jira sink. Zod 3 only.
