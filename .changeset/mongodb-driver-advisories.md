---
'@node-ts/bus-mongodb': patch
---

Require `mongodb` 7.9.1 or later, which fixes GHSA-qmhq-mh7j-xr7c (critical: `mongodb+srv` lookups could redirect the driver to another domain), GHSA-77w5-j825-v4qm (high: `timeoutMS` could expose other operations' replies) and GHSA-c5cf-gf4q-92vj (moderate: OIDC tokens could be sent to hosts that aren't allowed), plus CVE-2026-129930 (connection string credentials could appear in errors and logs) and CVE-2026-129929 (NUL characters in `PLAIN` credentials could change the identity used to authenticate). If you pass your own `MongoClient`, upgrade your copy of the driver to match. The driver ignores `timeoutMS` since 7.8.0, so operations that relied on it have no time limit: use `serverSelectionTimeoutMS`, `waitQueueTimeoutMS` and `socketTimeoutMS` in your connection string instead. To limit a single operation on the server, use `maxTimeMS`.
