---
"@navwebmcp/bug-reporter": patch
"@navwebmcp/bug-reporter-server": patch
---

Accept Zod 4 as well as Zod 3 (`zod` peer range `^3.23.0 || ^4.0.0`). The schemas now
give `z.record` its key schema, which both versions support.
