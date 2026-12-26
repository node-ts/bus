---
'@node-ts/bus-mongodb': patch
---

Require `mongodb` 7.9.0 or later, which fixes GHSA-qmhq-mh7j-xr7c (critical: `mongodb+srv` lookups could redirect the driver to another domain), GHSA-77w5-j825-v4qm (high: `timeoutMS` could expose other operations' replies) and GHSA-c5cf-gf4q-92vj (moderate: OIDC tokens could be sent to hosts that aren't allowed). If you pass your own `MongoClient`, upgrade your copy of the driver to match. The driver now ignores `timeoutMS`: use `serverSelectionTimeoutMS`, `waitQueueTimeoutMS` and `socketTimeoutMS` in your connection string instead.
