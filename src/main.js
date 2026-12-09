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
  includeProjectIds: [],
  excludeProjectIds: [],
};

function normalizeProjectIds(value) {
  return Array.isArray(value)
    ? value.filter((id) => typeof id === 'string' && id)
    : [];
}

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
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);

    const hadNewLists = Boolean(
      loaded
      && (Array.isArray(loaded.includeProjectIds) || Array.isArray(loaded.excludeProjectIds)),
    );
    if (!hadNewLists && loaded && Array.isArray(loaded.projectIds)) {
      if (loaded.projectFilterMode === 'include') {
        this.settings.includeProjectIds = normalizeProjectIds(loaded.projectIds);
      } else if (loaded.projectFilterMode === 'exclude') {
        this.settings.excludeProjectIds = normalizeProjectIds(loaded.projectIds);
      }
    }

    this.settings.includeProjectIds = normalizeProjectIds(this.settings.includeProjectIds);
    this.settings.excludeProjectIds = normalizeProjectIds(this.settings.excludeProjectIds);
    delete this.settings.projectFilterMode;
    delete this.settings.projectIds;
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
    const includeProjectIds = this.settings.includeProjectIds;
    const excludeProjectIds = this.settings.excludeProjectIds;
    const { byDay, taskCount } = stats.extractDailyTotals(found.data, {
      includeProjectIds,
      excludeProjectIds,
    });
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
    if (includeProjectIds.length > 0) {
      const count = includeProjectIds.length;
      parts.splice(1, 0, `including ${count} project${count === 1 ? '' : 's'}`);
    } else if (excludeProjectIds.length > 0) {
      const count = excludeProjectIds.length;
      parts.splice(1, 0, `excluding ${count} project${count === 1 ? '' : 's'}`);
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
      .setDesc('Tick projects under Include to count only those. If Include is empty, ticked Exclude projects are left out. If both lists are empty, all projects count.');

    const projectListsEl = containerEl.createDiv();
    this.renderProjectLists(projectListsEl);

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
      text: 'Include projects take priority: if any are ticked, only those count. If Include is empty, Exclude projects are removed from the total. If both lists are empty, every project counts. Subtasks stay with their parent project, so the whole task subtree is included or excluded together.',
    });
    containerEl.createEl('p', {
      text: 'Task titles and projects are not exported. Project names are only read to build this picker, and only the selected project IDs are saved locally. The plugin never writes to Super Productivity and never contacts SuperSync. It only runs while Obsidian is open.',
    });
  }

  renderProjectLists(containerEl) {
    containerEl.empty();

    let found = null;
    let loadError = null;
    try {
      found = stats.findLatestBackup(this.plugin.settings.backupDir.trim());
    } catch (error) {
      loadError = error.message || String(error);
    }

    const projects = found ? stats.listProjects(found.data) : [];
    const included = new Set(this.plugin.settings.includeProjectIds);
    const excluded = new Set(this.plugin.settings.excludeProjectIds);

    const save = async () => {
      this.plugin.settings.includeProjectIds = [...included];
      this.plugin.settings.excludeProjectIds = [...excluded];
      await this.plugin.saveSettings();
      this.plugin.scheduleSync();
      updateSummary();
    };

    new Setting(containerEl)
      .setName('Projects')
      .setDesc(found
        ? `Loaded ${projects.length} project${projects.length === 1 ? '' : 's'} from the newest Super Productivity backup.`
        : `Could not read the newest backup: ${loadError}`)
      .addButton((button) => button
        .setButtonText('Refresh')
        .onClick(() => {
          try {
            const refreshed = stats.findLatestBackup(this.plugin.settings.backupDir.trim());
            const count = stats.listProjects(refreshed.data).length;
            this.renderProjectLists(containerEl);
            new Notice(`Loaded ${count} project${count === 1 ? '' : 's'} from Super Productivity.`);
          } catch (error) {
            this.renderProjectLists(containerEl);
            new Notice(error.message || String(error));
          }
        }));

    const summaryEl = containerEl.createEl('p', { cls: 'setting-item-description' });
    const updateSummary = () => {
      let text;
      if (included.size > 0) {
        text = `Counting only ${included.size} included project${included.size === 1 ? '' : 's'}.`;
        if (excluded.size > 0) {
          text += ' The Exclude list is ignored while Include has projects.';
        }
      } else if (excluded.size > 0) {
        text = `Counting all projects except ${excluded.size} excluded project${excluded.size === 1 ? '' : 's'}.`;
      } else {
        text = 'Counting all projects.';
      }
      summaryEl.setText(text);
    };

    const grid = containerEl.createDiv();
    grid.style.display = 'grid';
    grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(240px, 1fr))';
    grid.style.gap = 'var(--size-4-4)';

    const buildList = (title, description, selected) => {
      const section = grid.createDiv();

      new Setting(section)
        .setName(title)
        .setDesc(description)
        .addButton((button) => button
          .setButtonText('Select all')
          .setDisabled(projects.length === 0)
          .onClick(async () => {
            for (const project of projects) selected.add(project.id);
            await save();
            this.renderProjectLists(containerEl);
          }))
        .addButton((button) => button
          .setButtonText('Clear')
          .setDisabled(selected.size === 0)
          .onClick(async () => {
            selected.clear();
            await save();
            this.renderProjectLists(containerEl);
          }));

      const listEl = section.createDiv();
      listEl.style.maxHeight = '240px';
      listEl.style.overflowY = 'auto';
      listEl.style.border = '1px solid var(--background-modifier-border)';
      listEl.style.borderRadius = 'var(--radius-s)';
      listEl.style.padding = 'var(--size-4-2) var(--size-4-3)';

      if (projects.length === 0) {
        listEl.createEl('p', {
          cls: 'setting-item-description',
          text: found ? 'No projects were found in the newest backup.' : 'Fix the backup folder above to load projects.',
        });
        return;
      }

      for (const project of projects) {
        const row = listEl.createEl('label');
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.gap = 'var(--size-4-2)';
        row.style.padding = 'var(--size-2-2) 0';
        row.style.cursor = 'pointer';

        const checkbox = row.createEl('input', { type: 'checkbox' });
        checkbox.checked = selected.has(project.id);
        checkbox.addEventListener('change', async () => {
          if (checkbox.checked) selected.add(project.id);
          else selected.delete(project.id);
          await save();
        });

        row.createEl('span', { text: project.title });

        const badges = [];
        if (project.isArchived) badges.push('archived');
        if (project.isHiddenFromMenu) badges.push('hidden from menu');
        if (badges.length > 0) {
          const meta = row.createEl('span', {
            cls: 'setting-item-description',
            text: badges.join(' · '),
          });
          meta.style.marginInlineStart = 'auto';
        }
      }
    };

    buildList('Include projects', 'If any projects are ticked here, only these count.', included);
    buildList('Exclude projects', 'Used only when Include is empty. These projects are left out.', excluded);

    if (found) {
      const known = new Set(projects.map((project) => project.id));
      const unknown = [...included, ...excluded].filter((id) => !known.has(id));
      if (unknown.length > 0) {
        containerEl.createEl('p', {
          cls: 'setting-item-description',
          text: `Selected IDs not found in the newest backup: ${unknown.join(', ')}`,
        });
      }
    }

    updateSummary();
  }
}
