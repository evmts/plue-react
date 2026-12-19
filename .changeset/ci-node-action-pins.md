---
"smithers-ci": patch
---

Generated workflows now pin the default Node and pnpm setup actions to the commits behind their v4 tags. The repository's own workflow references still take precedence. Run `smithers-ci apply` to refresh an older generated workflow.
