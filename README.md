# ota

Interactive terminal app for pushing EAS OTA updates. It remembers your versions and channels, lets you assign several versions to each channel, and pushes them all in one go. Works on macOS, Linux and Windows.

## Install

```bash
npm i -g https://github.com/PaviSF/ota/archive/refs/heads/main.tar.gz
```

Run the same command again to update (add `--prefer-online` if it doesn't pick up the latest).

> Don't use `npm i -g github:PaviSF/ota`. For global installs from git, npm leaves a symlink to a temporary clone that it then deletes. `ota` then fails with `Cannot find module ...\dist\cli.js`. The tarball URL installs a real copy.

Requires Node 18+ and the [EAS CLI](https://docs.expo.dev/eas-update/getting-started/) (`eas`) on your PATH.

## Usage

Run it anywhere inside an Expo project:

```bash
ota          # home screen
ota push     # jump straight to the push screen
```

On first run it walks you through setup: add versions → create channels → pick the versions for each channel. After that the home screen lets you:

- **🚀 Push update**: pick channels and a message (defaults to the last commit). The last step lists every channel · version · platform, all ticked. Untick anything you want to leave out this time (e.g. android for `1.3.3`). Then confirm, and the updates run one after another with live output. Nothing from that step is saved.
- **📦 Versions**: add or delete versions. Deleting one also removes it from every channel.
- **📡 Channels**: create, rename or delete channels, and assign their versions.
- **🔗 Assign versions to channels**: change which versions each channel gets.

Keys: ↑/↓ move · space toggle · `a` toggle all · enter confirm · esc back.

A version left ticked on both android and ios gets a **single** `eas update` call (no `-p`). One with only one platform ticked gets `-p android` or `-p ios`.

### Without the UI (scripts / CI)

```bash
ota push <channel...> [-p android|ios] [-m "message"] [-y]

ota push staging -y
ota push staging production -p ios -m "fix: crash on login" -y
```

It uses the saved assignments. Without `-p` each version goes to both platforms in one call. Without `-y` it asks for confirmation.

## Data

Everything is stored in `.ota.json` in the project root (next to `app.json` / `app.config.*`). Commit it to share the setup with your team.

```json
{
  "versions": ["1.0.0", "1.0.1"],
  "channels": {
    "staging": ["1.0.0", "1.0.1"],
    "production": ["1.0.0"]
  }
}
```

### Publishing to xprem, and environment variables

Add a `settings` entry for a channel by editing `.ota.json` (there is no screen for it):

```json
{
  "versions": ["1.0.0"],
  "channels": { "staging": ["1.0.0"], "production": ["1.0.0"] },
  "settings": { "staging": { "tool": "eoas", "environment": "preview" } }
}
```

- `tool`: `eas` (default) runs `eas update`. `eoas` publishes to a self-hosted xprem server, using the channel name as the branch.
- `environment`: an EAS environment to take variables from. With `eas` it is passed as `--environment`; with `eoas` the publish is wrapped in `eas env:exec`.

- `envFile`: a file such as `.env` or `.env.staging` to load for that channel's publish. It overrides your shell (but not `APP_VERSION`), `environment` values override it, and the push stops if it is missing. `${OTHER}` references are not expanded.

For `eoas`:

- Put an xprem API token in the project's `.env` (or your shell) as `EOO_TOKEN`. To use another variable name, set `"tokenEnv": "XPREM_TOKEN"` in the channel's settings. Don't prefix it with `EXPO_PUBLIC_`, or it can end up in the app.
- It does not load `.env` files. Use `envFile` or `environment`, or export the variables in your shell first.
- `ota` turns off its clean-repository check, so uncommitted changes are published too.
- Don't store `APP_VERSION` in the EAS environment: it would override the version being pushed.
- On Windows with `environment`, double quotes in the message become single quotes.

## Requirements for your app

Each update runs with `APP_VERSION=<version>` in the environment. Your app config must read it:

```ts
// app.config.ts
export default {
  expo: {
    version: process.env.APP_VERSION || "1.0.0",
    // ...
  },
};
```

## Development

`dist/` is committed so installing from GitHub needs no build step. After changing `src/`, run `npm run build` and commit `dist/` too (CI checks it's in sync).

```bash
npm install
npm run dev        # rebuild on change; run with node dist/cli.js
npm test
npm run typecheck
```
