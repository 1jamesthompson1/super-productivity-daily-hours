# Super Productivity Daily Hours

Obsidian desktop plugin that reads the newest Super Productivity backup and writes total hours worked into daily-note frontmatter as `metric_hours-worked`. Existing weekly/monthly Dataview blocks pick it up automatically.

## Install

1. Download `main.js`, `manifest.json`, and `versions.json` from the [latest release](https://github.com/1jamesthompson1/super-productivity-daily-hours/releases/latest).
2. Put them in `<vault>/.obsidian/plugins/super-productivity-daily-hours/`.
3. Enable **Super Productivity Daily Hours** in Settings → Community plugins.
4. Set the daily notes folder and Moment path format in the plugin settings. The settings tab shows the exact path it will use.

Desktop only. It reads Super Productivity’s local automatic backups and writes no project or task data to the vault. Parent-task time already includes subtasks, so each top-level task is counted once rather than double-counting parent and child time.

## Build

```bash
node build.js
```
