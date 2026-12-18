---
"smithers-ci": patch
"@smthrs/core": patch
---

Smithers CI now recognizes workspace names and exclusions with consecutive dots, while still rejecting parent directory segments. Predictive scheduling reduces repeated work when ranking related checks. Skill validation counts Unicode code points and stops scanning once a description or compatibility field exceeds its limit.
