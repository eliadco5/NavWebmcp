---
"@navwebmcp/server": minor
---

Object-level authorization (security P5, protocol 3.12.0). A UI component contract may name the `operation` whose data it shows; the `ui_*` operations hide and refuse it for a caller that may not call that operation (a scoped token). `review_action` and `show_dashboard` answer an operation hidden from the caller like a name that doesn't exist (`checkReview` now takes the caller's access).
