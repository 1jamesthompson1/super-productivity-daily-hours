'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, TFile, normalizePath, moment } = require('obsidian');
const stats = require('./stats.js');

const PLUGIN_NAME = 'Super Productivity Daily Hours';

const DEFAULT_SETTINGS = {
  backupDir: '',
  dailyNotesFolder: 'Daily notes',
  dailyNoteFormat: 'YYYY/MM/YYYY-MM-DD',
  frontmatterField: 'metric_hours-worked',
  intervalMinutes: 15,
  writeZeroDays: false,
  projectFilterMode: 'all',
  projectIds: [],
};

module.exports = class SuperProductivityDailyHoursPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.syncing = false;
    this.pendingSync = false;
    this._dailySyncTimer = null;
    this._intervalId = null;

    this.statusBar = this.addStatusBarItem();
    this.statusBar.classList.add('mod-clickable');
    this.statusBar.textContent = 'Hours: waiting';
    this.statusBar.style.cursor = 'pointer';
    this.statusBar.addEventListener('click', () => this.sync(true));

    this.addSettingTab(new SPDailyHoursSettingTab(this.app, this));
    this.addCommand({
      id: 'sync-hours-now',
      name: 'Sync hours worked now',
      callback: () => this.sync(true),
    });
    this.addCommand({
      id: 'show-today-daily-note-path',
      name: "Show today's daily note path",
      callback: () => this.showTodayPath(),
    });
    this.addRibbonIcon('clock', 'Sync hours worked from Super Productivity', () => this.sync(true));

    this.app.workspace.onLayoutReady(() => {
      this.sync(false);
      this.startTimer();
    });

    this.registerEvent(this.app.vault.on('create', (file) => {
      if (this.isDailyNotePath(file.path)) this.scheduleSync();
    }));

    this.register(() => {
      if (this._dailySyncTimer) window.clearTimeout(this._dailySyncTimer);
      if (this._intervalId) window.clearInterval(this._intervalId);
    });
  }

  startTimer() {
    if (this._intervalId) window.clearInterval(this._intervalId);
    const minutes = Math.max(1, Number(this.settings.intervalMinutes) || 15);
    this._intervalId = window.setInterval(() => this.sync(false), minutes * 60_000);
    this.registerInterval(this._intervalId);
  }

  scheduleSync() {
    if (this._dailySyncTimer) window.clearTimeout(this._dailySyncTimer);
    this._dailySyncTimer = window.setTimeout(() => this.sync(false), 2500);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!Array.isArray(this.settings.projectIds)) {
      this.settings.projectIds = [];
    } else {
      this.settings.projectIds = this.settings.projectIds.filter((id) => typeof id === 'string' && id);
    }
    if (!['all', 'include', 'exclude'].includes(this.settings.projectFilterMode)) {
      this.settings.projectFilterMode = 'all';
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isDailyNotePath(filePath) {
    const folder = normalizePath(this.settings.dailyNotesFolder.trim()).replace(/\/+$/, '');
    if (!folder) return false;
    return filePath === folder || filePath.startsWith(`${folder}/`);
  }

  async sync(manual) {
    if (this.syncing) {
      this.pendingSync = true;
      return;
    }

    this.syncing = true;
    try {
      const result = await this.performSync();
      const now = new Date();
      this.statusBar.textContent = `Hours: ${stats.pad2(now.getHours())}:${stats.pad2(now.getMinutes())}`;
      if (manual) new Notice(result.message);
    } catch (error) {
      console.error(`[${PLUGIN_NAME}]`, error);
      this.statusBar.textContent = 'Hours: error';
      if (manual) new Notice(`${PLUGIN_NAME}: ${error.message || error}`);
    } finally {
      this.syncing = false;
      if (this.pendingSync) {
        this.pendingSync = false;
        this.sync(false);
      }
    }
  }

  async performSync() {
    if (!this.settings.dailyNotesFolder.trim()) {
      throw new Error('Set the daily notes folder in the plugin settings.');
    }

    const found = stats.findLatestBackup(this.settings.backupDir.trim());
    const mode = this.settings.projectFilterMode;
    const projectIds = this.settings.projectIds;
    if (mode === 'include' && projectIds.length === 0) {
      throw new Error('Choose at least one project to include, or set the project filter to “All projects”.');
    }

    const { byDay, taskCount } = stats.extractDailyTotals(found.data, { mode, projectIds });
    const field = this.settings.frontmatterField.trim() || 'metric_hours-worked';
    const dailyNotes = this.buildDailyNoteIndex();

    const touched = new Set();
    let updated = 0;
    let unchanged = 0;
    let missing = 0;

    for (const [day, ms] of Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b))) {
      if (!(ms > 0)) continue;
      const file = this.fileForDay(day) || dailyNotes.get(day);
      if (!file) {
        missing += 1;
        continue;
      }

      const value = stats.formatHoursDecimal(ms);
      const changed = await this.updateDailyNote(file, field, value);
      if (changed) updated += 1;
      else unchanged += 1;
      touched.add(day);
    }

    if (this.settings.writeZeroDays) {
      for (const [day, file] of dailyNotes) {
        if (touched.has(day)) continue;
        const changed = await this.updateDailyNote(file, field, '0');
        if (changed) updated += 1;
        else unchanged += 1;
      }
    } else {
      // If a value was previously written for a day whose tracked time has
      // since disappeared, reset it rather than leaving a stale number.
      for (const [day, file] of dailyNotes) {
        if (touched.has(day)) continue;
        const existing = this.getFrontmatter(file)[field];
        if (existing === undefined || existing === null || existing === '') continue;
        const changed = await this.updateDailyNote(file, field, '0');
        if (changed) updated += 1;
        else unchanged += 1;
      }
    }

    const parts = [
      `${taskCount} task${taskCount === 1 ? '' : 's'} with time`,
      `${updated} daily note${updated === 1 ? '' : 's'} updated`,
      `${unchanged} unchanged`,
    ];
    if (mode !== 'all') {
      const count = projectIds.length;
      parts.splice(1, 0, `${mode === 'include' ? 'including' : 'excluding'} ${count} project${count === 1 ? '' : 's'}`);
    }
    if (missing > 0) {
      parts.push(`${missing} tracked day${missing === 1 ? '' : 's'} without a daily note`);
    }

    return {
      message: `${PLUGIN_NAME}: ${parts.join(' · ')}`,
      byDay,
      taskCount,
      updated,
      unchanged,
      missing,
      source: found.filePath,
    };
  }

  buildDailyNoteIndex() {
    const index = new Map();
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!this.isDailyNotePath(file.path)) continue;
      const frontmatter = this.getFrontmatter(file);
      const day = this.normalizeDate(frontmatter.date) || this.dateFromPath(file.path);
      if (day && !index.has(day)) index.set(day, file);
    }
    return index;
  }

  getFrontmatter(file) {
    const cache = this.app.metadataCache.getFileCache(file);
    return cache && cache.frontmatter ? cache.frontmatter : {};
  }

  normalizeDate(value) {
    if (!value) return null;

    if (typeof value === 'string') {
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
      return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
    }

    if (value instanceof Date) {
      return `${value.getUTCFullYear()}-${stats.pad2(value.getUTCMonth() + 1)}-${stats.pad2(value.getUTCDate())}`;
    }

    if (typeof value === 'object' && typeof value.toISODate === 'function') {
      return value.toISODate();
    }

    return null;
  }

  dateFromPath(filePath) {
    const match = /(\d{4})-(\d{2})-(\d{2})/.exec(filePath);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
  }

  expectedPathForDay(day) {
    const folder = normalizePath(this.settings.dailyNotesFolder.trim()).replace(/\/+$/, '');
    if (!folder) return null;

    let format = this.settings.dailyNoteFormat.trim() || 'YYYY/MM/YYYY-MM-DD';
    // Treat a trailing .md as a literal extension, not Moment's m/d tokens.
    format = format.replace(/(?:\[\.\]|\.)(md)$/i, (_, extension) => `[.][${extension}]`);

    const value = moment(day, 'YYYY-MM-DD', true);
    if (!value.isValid()) return null;

    let relative;
    try {
      relative = value.format(format);
    } catch {
      return null;
    }

    if (!relative.toLowerCase().endsWith('.md')) relative += '.md';
    relative = relative.replace(/^\/+/, '');
    return normalizePath(`${folder}/${relative}`);
  }

  fileForDay(day) {
    const filePath = this.expectedPathForDay(day);
    if (!filePath) return null;
    const file = this.app.vault.getAbstractFileByPath(filePath);
    return file instanceof TFile ? file : null;
  }

  showTodayPath() {
    const day = moment().format('YYYY-MM-DD');
    const expected = this.expectedPathForDay(day);
    const file = this.fileForDay(day);

    if (file) {
      new Notice(`Today's daily note: ${file.path}`);
    } else if (expected) {
      new Notice(`Expected daily note: ${expected} (not found)`);
    } else {
      new Notice('Set the daily notes folder and format first.');
    }
  }

  async updateDailyNote(file, field, value) {
    let changed = false;
    await this.app.vault.process(file, (data) => {
      const next = stats.upsertFrontmatterValue(data, field, value);
      if (next !== data) {
        changed = true;
        return next;
      }
      return data;
    });
    return changed;
  }
};

class SPDailyHoursSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    let pathPreview = null;
    const updatePathPreview = () => {
      if (!pathPreview) return;
      const day = moment().format('YYYY-MM-DD');
      const expected = this.plugin.expectedPathForDay(day);
      if (!expected) {
        pathPreview.textContent = 'Today’s path: set a daily notes folder and format first.';
        return;
      }
      const exists = this.app.vault.getAbstractFileByPath(expected);
      pathPreview.textContent = `Today’s path: ${expected}${exists ? '  ✓' : '  (not found yet)'}`;
    };

    containerEl.createEl('h2', { text: PLUGIN_NAME });
    containerEl.createEl('p', {
      text: 'Reads the newest Super Productivity backup on this computer and writes total hours worked into the frontmatter of existing daily notes. It does not create notes, export task titles, or write a dashboard.',
    });

    new Setting(containerEl)
      .setName('Backup folder')
      .setDesc('Leave blank to auto-detect the Snap, Flatpak, or normal config location.')
      .addText((text) => text
        .setPlaceholder('Auto-detect')
        .setValue(this.plugin.settings.backupDir)
        .onChange(async (value) => {
          this.plugin.settings.backupDir = value.trim();
          await this.plugin.saveSettings();
        }))
      .addButton((button) => button
        .setButtonText('Detect')
        .onClick(async () => {
          try {
            const found = stats.findLatestBackup('');
            this.plugin.settings.backupDir = found.dir;
            await this.plugin.saveSettings();
            this.display();
            new Notice(`Found backups in ${found.dir}`);
          } catch (error) {
            new Notice(error.message || String(error));
          }
        }));

    new Setting(containerEl)
      .setName('Daily notes folder')
      .setDesc('Only notes under this folder are updated. Missing daily notes are skipped, never created.')
      .addText((text) => text
        .setPlaceholder('Daily notes')
        .setValue(this.plugin.settings.dailyNotesFolder)
        .onChange(async (value) => {
          this.plugin.settings.dailyNotesFolder = value.trim();
          await this.plugin.saveSettings();
          updatePathPreview();
        }));

    new Setting(containerEl)
      .setName('Daily note path format')
      .setDesc('Full Moment.js format, the same tokens Periodic Notes and Templater use. Examples: YYYY/MM/YYYY-MM-DD, [Daily] YYYY-MM-DD, YYYY/MM/DD dddd.')
      .addText((text) => text
        .setPlaceholder('YYYY/MM/YYYY-MM-DD')
        .setValue(this.plugin.settings.dailyNoteFormat)
        .onChange(async (value) => {
          this.plugin.settings.dailyNoteFormat = value.trim();
          await this.plugin.saveSettings();
          updatePathPreview();
        }));

    pathPreview = containerEl.createEl('p', { cls: 'setting-item-description' });
    pathPreview.style.fontFamily = 'var(--font-monospace)';
    pathPreview.style.wordBreak = 'break-all';
    updatePathPreview();

    new Setting(containerEl)
      .setName('Frontmatter field')
      .setDesc('Numeric field to write. Keep the metric_ prefix so the weekly/monthly reviews pick it up automatically.')
      .addText((text) => text
        .setPlaceholder('metric_hours-worked')
        .setValue(this.plugin.settings.frontmatterField)
        .onChange(async (value) => {
          this.plugin.settings.frontmatterField = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Project filter')
      .setDesc('Count all projects, only the selected projects below, or all projects except the selected ones.')
      .addDropdown((dropdown) => dropdown
        .addOption('all', 'All projects')
        .addOption('include', 'Only selected projects')
        .addOption('exclude', 'All except selected projects')
        .setValue(this.plugin.settings.projectFilterMode)
        .onChange(async (value) => {
          this.plugin.settings.projectFilterMode = value;
          await this.plugin.saveSettings();
          if (value !== 'include' || this.plugin.settings.projectIds.length > 0) {
            this.plugin.scheduleSync();
          }
        }));

    const projectListEl = containerEl.createDiv();
    this.renderProjectList(projectListEl);

    new Setting(containerEl)
      .setName('Sync interval')
      .setDesc('Minutes between automatic syncs while Obsidian is open.')
      .addSlider((slider) => slider
        .setLimits(5, 120, 5)
        .setValue(Number(this.plugin.settings.intervalMinutes) || 15)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.intervalMinutes = value;
          await this.plugin.saveSettings();
          this.plugin.startTimer();
        }));

    new Setting(containerEl)
      .setName('Write 0 for days with no tracked time')
      .setDesc('Off by default: blank days stay blank. Turn on if you want every existing daily note to have an explicit 0.')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.writeZeroDays)
        .onChange(async (value) => {
          this.plugin.settings.writeZeroDays = value;
          await this.plugin.saveSettings();
          this.plugin.sync(false);
        }));

    new Setting(containerEl)
      .setName('Sync now')
      .setDesc('Read the latest backup and update the daily-note frontmatter.')
      .addButton((button) => button
        .setButtonText('Sync now')
        .setCta()
        .onClick(() => this.plugin.sync(true)));

    containerEl.createEl('h3', { text: 'How it works' });
    containerEl.createEl('p', {
      text: 'For each day with tracked time, the plugin adds or replaces one frontmatter field on the matching daily note. The value is decimal hours, e.g. 6.83. Your existing weekly and monthly Dataview blocks already aggregate every numeric metric_* field, so no template changes are needed.',
    });
    containerEl.createEl('p', {
      text: 'Project filters match the Super Productivity project assigned to each task. Subtasks stay with their parent project, so the whole task subtree is included or excluded together.',
    });
    containerEl.createEl('p', {
      text: 'Task titles and projects are not exported. Project names are only read to build this picker, and only the selected project IDs are saved locally. The plugin never writes to Super Productivity and never contacts SuperSync. It only runs while Obsidian is open.',
    });
  }

  renderProjectList(containerEl) {
    containerEl.empty();

    let found = null;
    let loadError = null;
    try {
      found = stats.findLatestBackup(this.plugin.settings.backupDir.trim());
    } catch (error) {
      loadError = error.message || String(error);
    }

    const projects = found ? stats.listProjects(found.data) : [];
    const selected = new Set(this.plugin.settings.projectIds);

    const saveSelection = async () => {
      this.plugin.settings.projectIds = [...selected];
      await this.plugin.saveSettings();
      if (this.plugin.settings.projectFilterMode !== 'include' || selected.size > 0) {
        this.plugin.scheduleSync();
      }
    };

    new Setting(containerEl)
      .setName('Projects')
      .setDesc(found
        ? `Loaded ${projects.length} project${projects.length === 1 ? '' : 's'} from the newest Super Productivity backup. Tick the projects used by the filter above.`
        : `Could not read the newest backup: ${loadError}`)
      .addButton((button) => button
        .setButtonText('Refresh')
        .onClick(() => {
          try {
            const refreshed = stats.findLatestBackup(this.plugin.settings.backupDir.trim());
            this.renderProjectList(containerEl);
            new Notice(`Loaded ${stats.listProjects(refreshed.data).length} projects from Super Productivity.`);
          } catch (error) {
            this.renderProjectList(containerEl);
            new Notice(error.message || String(error));
          }
        }))
      .addButton((button) => button
        .setButtonText('Select all')
        .setDisabled(projects.length === 0)
        .onClick(async () => {
          for (const project of projects) selected.add(project.id);
          await saveSelection();
          this.renderProjectList(containerEl);
        }))
      .addButton((button) => button
        .setButtonText('Clear')
        .setDisabled(selected.size === 0)
        .onClick(async () => {
          selected.clear();
          await saveSelection();
          this.renderProjectList(containerEl);
        }));

    if (found && projects.length === 0) {
      containerEl.createEl('p', {
        cls: 'setting-item-description',
        text: 'No projects were found in the newest backup.',
      });
    }

    for (const project of projects) {
      const badges = [];
      if (project.isArchived) badges.push('archived');
      if (project.isHiddenFromMenu) badges.push('hidden from menu');
      const suffix = badges.length ? ` (${badges.join(', ')})` : '';

      new Setting(containerEl)
        .setName(`${project.title}${suffix}`)
        .addCheckbox((checkbox) => checkbox
          .setValue(selected.has(project.id))
          .onChange(async (value) => {
            if (value) selected.add(project.id);
            else selected.delete(project.id);
            await saveSelection();
          }));
    }

    if (found) {
      const known = new Set(projects.map((project) => project.id));
      const unknown = [...selected].filter((id) => !known.has(id));
      if (unknown.length > 0) {
        containerEl.createEl('p', {
          cls: 'setting-item-description',
          text: `Selected IDs not found in the newest backup: ${unknown.join(', ')}`,
        });
      }
    }
  }
}
