# NZey Bedrock Agent

A headless teammate bot for Minecraft Bedrock Realms. It joins with its own Microsoft account and works from game state instead of screen input, so it can run on a spare laptop while you play somewhere else.

Still in development. Expect rough edges, especially around building and long trips over rough terrain.

## What it does

- Gathers wood by type, including oak and birch, and replants saplings where it can
- Hunts common passive mobs and brings the meat back
- Deposits items into chests, with separate handling for food and a full-inventory deposit mode
- Crafts replacement tools when the current set is missing or nearly broken
- Eats, retreats, sleeps for a spawn point, and stops on command
- Keeps protected areas untouched, useful for bee nests or builds you do not want disturbed
- Builds from measured voxel blueprints, checks placed blocks against the plan, and tracks temporary scaffold so it can be removed again
- Runs one task at a time. A new command replaces the old task instead of stacking on top of it
- Stays quiet in game chat and reports through its local bridge or optional relay

## Requirements

- Windows for the included batch scripts
- Node.js 24 or newer
- Git
- A separate Microsoft account for the bot, already invited to the Realm
- A Realm running a supported Bedrock version. The bundled compatibility files currently target 1.26.70

## Setup

Clone the repo, then run:

```bat
scripts\windows\install.bat
```

The installer fetches the runtime into `vendor`, applies the compatibility files, installs dependencies, and asks for the Realm name, bot account email, and owner gamertag. Sign in with the Microsoft device code when prompted. Tokens stay in the local `auth` folder.

After setup:

```bat
scripts\windows\start.bat
```

`config.example.json` shows the available settings. Your real `config.json` is created during setup and is not tracked by Git.

## Commands

Commands can be sent by the owner in game chat with the `hutao` prefix, for example:

```text
hutao status
hutao gather wood oak 128
hutao hunt 10
hutao deposit
hutao stop
```

Useful commands include `goto`, `follow`, `come`, `eat`, `sleep`, `craft`, `plant`, `scan`, `protect`, `view`, and `audit`. Run `hutao help` for the full list.

## Layout

```text
agent/                  bot, skills, task queue, blueprint and audit code
compat/bedrock-1.26.70/ version compatibility files applied at install time
relay/                  optional outbound command relay server
scripts/windows/        install, setup, start and demo scripts
tests/                  unit tests
```

## Relay

The relay is optional. It lets a controller send commands to the bot over an outbound WebSocket connection, so the machine running the bot does not need an open inbound port. Keep relay tokens in local config only. Do not commit `config.json`, `relay-config.json`, or the `auth` folder.

## Tests

```bat
npm test
npm run check
```

Some tests need the installed workspace dependencies, so run them after the installer has finished.

## Notes

Use this only in worlds where bots are allowed. Death drops the bot inventory like any other player, so deposit often on long gathering trips.
