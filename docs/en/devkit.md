[中文](../zh/devkit.md)

# Developer toolkit

The **@herald/dev** archive contains the command line tools, test fixtures and matching SDK declarations. Develop and build an extension in an empty workspace with Node.js 26.15.1 or later. Herald supplies the runtime implementation when loading that extension. Use [the development guide](development.md) to run a host.

## From an archive to an extension

Install the archive from the matching release, or run `node scripts/sdk.mjs pack /path/to/output` in a prepared Herald checkout to produce both packages. The initial npm install resolves the toolkit's dependencies. Once installed, the commands below work offline for the sample.

```sh
mkdir workspace && cd workspace
npm init -y
npm install --save-dev ../herald-dev-0.2.3.tgz
npx --no-install herald-dev doctor
npx --no-install herald-dev init team-portal
npx --no-install herald-dev check team-portal
npx --no-install herald-dev test team-portal
npx --no-install herald-dev build team-portal
```

Run `pnpm install` inside the generated extension for editor support. Its local `vendor/` holds **@herald/sdk**, a types-only package. Import server definitions from `@herald/sdk`, task and decision APIs from `@herald/sdk/tasks`, channel and card APIs from `@herald/sdk/messaging`, dashboard APIs from `@herald/sdk/web` and host drivers from `@herald/sdk/driver`. Keep the SDK and React external.

## Commands

- `doctor` shows local versions and whether the CLI is installed independently. `features` lists this SDK version's capabilities. Compare the result with `node scripts/sdk.mjs features` on the deployment host. Declare required capabilities through `requiresSdk` in the [manifest](extensions.md).
- `check`, `check-channel` and `check-harness` accept a component directory or a parent of sibling components. They verify manifests, compatibility, syntax and types without activating extensions. Batch checks reuse SDK declarations while keeping separate TypeScript projects. JavaScript entry points receive syntax checks. Set `HERALD_LANG=zh-CN` for Chinese diagnostics.
- `test` runs trusted `tests/**/*.test.*` files with Node's test runner in the component directory. It supplies a disposable home, profile, data path and key. These fixtures isolate test data only. Tests execute with the caller's operating system privileges. Keep host imports in the adapter and test application logic separately.
- `build` checks an extension, then emits `dist/<name>/extension.json`, `index.mjs` and optionally `web/index.mjs`. It expects one ESM chunk per entry and refuses to overwrite existing output. Remove or move that directory before rebuilding. Non-relative dependencies stay external. Install any third-party dependencies where the built component can resolve them. Use a project-specific build pipeline for code splitting or CSS assets.

## Runtime files

The builder automatically includes public guides in `library/*.md` and skill descriptions in `skills/<name>/SKILL.md`. Keep unpublished material outside those directories. Declare other runtime files individually in `extension.json`. They retain their relative paths, including those read via `import.meta.url`.

```json
{
  "assets": ["companion/helper.py", "skills/guide/references/example.md", "assets/icon.svg"]
}
```

Use regular files under `assets/`, `companion/`, `library/`, `locales/`, or `skills/`, or list `skills-manifest.json`. Supported formats include Markdown, JSON, text, Python, JS/MJS, CSS, HTML, SVG, PNG, WebP, JPEG and WOFF2. The checker rejects paths with traversal, links, hidden files, test fixtures and credential filenames. Review the contents of every shipped file. Maintain the same dependency layout for any external modules used by the built entry points.

## Testing and activation

```js
import {fixtureActor, withTestInstance} from '@herald/dev/testing';
import assert from 'node:assert/strict';

const reader = fixtureActor({spaces: ['library'], locale: 'en'});
assert.equal(reader.isOwner, false);
await withTestInstance(async env => {
  // Use the same env for consecutive launches to exercise restart recovery.
  assert.equal(env.HERALD_TEST, '1');
});
```

A fixture actor is input data. Check permissions and real request handling with the actual host in an isolated instance. Point `HERALD_EXTENSIONS` to the absolute path of `dist/<name>` for startup and dashboard builds. Test unauthenticated requests, authorized members and revoked access. Repeat in both locales after upgrading.

The host CLI accepts the same commands via `node scripts/sdk.mjs`. Rebuild the declaration and developer archives together when publishing host changes.
