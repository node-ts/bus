---
'@node-ts/bus-postgres': patch
---

`@types/pg` is now a dependency, since the package's own types use it, so a strict build no longer needs it installed separately. (#376)
