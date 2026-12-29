---
'@node-ts/bus-mongodb': major
---

**Breaking:** upgrade the `mongodb` driver from 5 to 7 or later (MongoDB server 4.4 or later). `MongodbPersistence` no longer takes a `MongoClient` from `mongodb` 5, so upgrade your own copy of the driver to match (#279).
