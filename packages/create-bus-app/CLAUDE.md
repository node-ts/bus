# create-bus-app

`npm create @node-ts/bus-app`: creates a service from `template/`. Read the root `CLAUDE.md` first.

- **Keep what it creates small.** It's read by someone new to the bus, so every file, line and dependency has to earn its place. What only some services need belongs in the docs.
- **The template:** `app/` is copied whole, with `my-service` replaced by the app's name. `transports/<name>/transport.ts`, `persistences/<name>/persistence.ts` and `services/compose.<service>.yaml` are the options' own files, and `src/options.ts` has the rest of what's known about each. `src/create-app.ts` writes `package.json`, `.env` and `compose.yaml` from them.
- **Adding an option:** its files, its entry in `src/options.ts`, its package in `devDependencies`, its folder in the `rootDirs` of `template/tsconfig.json`, and the choices in the README and `docs/getting-started/create-app.md`.
- **Versions** in an app's `package.json` are this package's `devDependencies`, which `pnpm pack` turns from `workspace:^` into real ranges. So a new **major** of any `@node-ts/bus-*` package needs a `major` changeset for this one too. `pnpm check:packages` fails without it.
- The template isn't in the pnpm workspace. The build type checks it, with every option's files next to `app/src` through `rootDirs`.
- It has no runtime dependencies, so `npm create` starts fast. It asks questions only in a terminal, and names what's missing without one.
- **Tests:** `src/cli.integration.ts` covers the command line. `tools/check-created-apps.mjs` creates every combination from packed packages through a registry of its own, compiles and tests each, and runs those it's given with Docker. The `created-apps` and `created-apps-2` jobs in CI run every transport and persistence at least once between them, since a wrong setting name in `src/options.ts` only shows when an app starts. Locally, `node tools/check-created-apps.mjs --only-run --port-offset 30000 rabbitmq-postgres` runs one next to containers on the usual ports.
- `localstack/localstack` stays on 3, since later versions need an account.
