# my-service

A service on [@node-ts/bus](https://node-ts.github.io/bus), a service bus for Node.js. `README.md` says how to run it and what each file does.

**Before you write a message, handler, workflow or test, read `node_modules/@node-ts/bus-core/AGENTS.md`.** It's there after `npm install`, shows how to write each, and lists the mistakes to avoid. [llms.txt](https://node-ts.github.io/bus/llms.txt) lists the pages of the docs, and each has a markdown version at its address with `.md` added.

- Copy the style of the messages, handler, workflow and tests that are here.
- Add each message that the service sends to `withSentMessages()` in `{{busFile}}`.
- After you add a message, handler or workflow, run `npm run provision`. The service creates nothing itself, and stops with `ResourcesNotProvisioned` when something is missing.
- `npm test` runs the tests, without Docker, and `npm run build` compiles the service. Run both after every change.
- Settings come from the environment. `.env` is committed and only for this machine, so secrets go in `.env.local`.
