# Contributing

Thanks for helping improve mongoose-mpath! Bug reports, fixes and documentation improvements are all welcome.

## Before you start

- **Bugs**: open an issue with a minimal reproduction, unless the fix is trivial.
- **New features**: open an issue first to discuss it. The plugin aims to stay small, so not every feature will be accepted, and it is better to find out before writing the code.
- **Security issues**: do not open a public issue, see [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js >= 22.12, [pnpm](https://pnpm.io) (the version in `packageManager` of `package.json`) and a MongoDB server.

```shell
pnpm install
docker run -d -p 27017:27017 mongo:8   # or any supported MongoDB on localhost:27017
pnpm test
```

The tests use the `mongoose-path-tree` database on `localhost:27017` and delete its content.

| Command           | What it does                                     |
| ----------------- | ------------------------------------------------ |
| `pnpm test`       | Runs the tests and the type tests, with coverage |
| `pnpm test:watch` | Runs the tests in watch mode                     |
| `pnpm lint`       | Checks formatting and lint rules with Biome      |
| `pnpm format`     | Fixes formatting and safe lint issues            |
| `pnpm typecheck`  | Type-checks the source and the tests             |
| `pnpm build`      | Compiles `src/` to `dist/`                       |

## Project layout

- `src/mpath.ts`: the plugin and its public types.
- `test/mpath.test.ts`: behaviour tests against a real MongoDB, written against the public types as a TypeScript user would.
- `test/types.test-d.ts`: type tests, checked with `vitest --typecheck`.

## Pull requests

1. Branch from `master`.
2. Add a test that fails without your change. For a change to the public types, add a type test too.
3. Add an entry to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for any user-visible change.
4. Update [README.md](README.md) if the API or its behaviour changes.
5. Make sure `pnpm lint` and `pnpm test` pass: CI runs them on every supported Node.js and Mongoose version.
   To try another Mongoose version locally: `pnpm add -D mongoose@6 && pnpm test`, then restore `package.json` and `pnpm-lock.yaml`.

Keep pull requests focused on one change: they are easier to review and to release.

## Supported versions

The project follows [Semantic Versioning](https://semver.org). Only the latest major is maintained, on `master`.

Supported versions follow the projects themselves:

- **Node.js**: the versions still supported by Node.js.
- **Mongoose**: the majors still released by the Mongoose team.
- **MongoDB**: from 4.2 (the plugin uses update pipelines), within the range supported by the Mongoose driver.

Dropping a Node.js or Mongoose version is a breaking change, released in a new major. Bugs that only reproduce on versions that are no longer supported upstream (e.g. an end-of-life MongoDB) are not prioritized.

## Releasing (maintainers)

From `master`:

```shell
pnpm version <patch|minor|major>   # bumps package.json, commits and tags
pnpm publish                       # builds dist/ and publishes with the "latest" tag
git push --follow-tags
gh release create v<version> --notes "<entry from CHANGELOG.md>"
```

Deprecate the previous majors once a new major is out, so that users see the upgrade path:

```shell
npm deprecate mongoose-mpath@"<4" "Unmaintained. Upgrade to 4.x: https://github.com/maku85/mongoose-mpath#upgrading-to-4x"
```
