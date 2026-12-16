---
"@smthrs/build-cli": patch
"@smthrs/migrate": patch
---

Keep the native TypeScript parser working when a Bun workspace overrides TypeScript to 5.x. Smithers now installs its compiler under a separate name so projects can keep their existing compiler version.
