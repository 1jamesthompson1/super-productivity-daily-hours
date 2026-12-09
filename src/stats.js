'use strict';

/**
 * Pure helpers for the Super Productivity Daily Hours plugin.
 * Kept free of Obsidian imports so they can be tested with plain Node.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

function backupCandidates() {
  const home = os.homedir();
  return [
    path.join(home, 'snap/superproductivity/common/.config/superProductivity/backups'),
    path.join(home, '.config/superProductivity/backups'),
    path.join(home, '.var/app/com.super_productivity.SuperProductivity/config/superProductivity/backups'),
    path.join(home, 'Library/Application Support/superproductivity/backups'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'superProductivity/backups') : null,
  ].filter(Boolean);
}

function looksLikeBackup(data) {
  return Boolean(
    data
    && typeof data === 'object'
    && data.task && typeof data.task === 'object' && data.task.entities && typeof data.task.entities === 'object'
    && data.project && typeof data.project === 'object' && data.project.entities && typeof data.project.entities === 'object',
  );
}

function unwrapBackup(data) {
  if (data && typeof data === 'object' && looksLikeBackup(data.data)) {
    return data.data;
  }
  return data;
}

function findLatestBackup(backupDir) {
  const dirs = backupDir ? [backupDir] : backupCandidates();
  const errors = [];

  for (const dir of dirs) {
    let entries;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      entries = fs.readdirSync(dir);
    } catch (error) {
      errors.push(String(error));
      continue;
    }

    const files = entries
      .filter((name) => name.toLowerCase().endsWith('.json'))
      .map((name) => {
        const filePath = path.join(dir, name);
        try {
          return { filePath, modified: fs.statSync(filePath).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.modified - a.modified)
      .slice(0, 8);

    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(file.filePath, 'utf8'));
        const data = unwrapBackup(raw);
        if (!looksLikeBackup(data)) continue;
        return {
          filePath: file.filePath,
          dir,
          data,
          modified: new Date(file.modified),
        };
      } catch (error) {
        errors.push(`${file.filePath}: ${error.message}`);
      }
    }
  }

  const detail = errors.length ? ` Last error: ${errors[errors.length - 1]}` : '';
  throw new Error(`No Super Productivity backup found. Set the backup folder in the plugin settings.${detail}`);
}

/**
 * List the projects stored in a Super Productivity backup. Used by the
 * settings tab to populate the project picker. Archived and hidden projects
 * are included because they can still own tracked time.
 */
function listProjects(data) {
  const entities = data && data.project && data.project.entities;
  if (!entities || typeof entities !== 'object') return [];

  return Object.entries(entities)
    .filter(([, project]) => project && typeof project === 'object')
    .map(([id, project]) => ({
      id,
      title: String(project.title || project.name || id),
      isArchived: Boolean(project.isArchived),
      isHiddenFromMenu: Boolean(project.isHiddenFromMenu),
    }))
    .sort((a, b) => (
      Number(a.isArchived) - Number(b.isArchived)
      || a.title.localeCompare(b.title)
    ));
}

function normalizeProjectFilter(filter) {
  const includeProjectIds = new Set(
    filter && Array.isArray(filter.includeProjectIds)
      ? filter.includeProjectIds.filter((id) => typeof id === 'string' && id)
      : [],
  );
  const excludeProjectIds = new Set(
    filter && Array.isArray(filter.excludeProjectIds)
      ? filter.excludeProjectIds.filter((id) => typeof id === 'string' && id)
      : [],
  );
  return { includeProjectIds, excludeProjectIds };
}

function projectFilterPredicate(filter) {
  const { includeProjectIds, excludeProjectIds } = normalizeProjectFilter(filter);
  if (includeProjectIds.size === 0 && excludeProjectIds.size === 0) return () => true;

  return (task) => {
    const projectId = task && typeof task.projectId === 'string' ? task.projectId : null;
    // Included projects take priority. If none are selected, exclude the
    // selected projects from the full set.
    if (includeProjectIds.size > 0) {
      return Boolean(projectId && includeProjectIds.has(projectId));
    }
    return !(projectId && excludeProjectIds.has(projectId));
  };
}

/**
 * Sum tracked milliseconds per local calendar day, across active and archived
 * tasks, optionally filtered by project. Included projects take priority; when
 * none are selected, excluded projects are removed instead.
 *
 * Super Productivity rolls subtask time up into the parent task, so adding
 * parent and child time would double-count it. For each top-level task we take
 * the larger of its own roll-up and the summed time of its children. This also
 * handles old data where a parent roll-up is missing or smaller than its
 * children. Subtasks inherit their parent's project in Super Productivity, so
 * filtering the top-level task selects the whole subtree.
 */
function extractDailyTotals(data, filter) {
  const matchesProject = projectFilterPredicate(filter);
  const taskScopes = [];
  if (data.task && data.task.entities) taskScopes.push(data.task.entities);
  for (const archiveKey of ['archiveYoung', 'archiveOld']) {
    const archive = data[archiveKey];
    if (archive && archive.task && archive.task.entities) {
      taskScopes.push(archive.task.entities);
    }
  }

  const allTasks = new Map();
  for (const entities of taskScopes) {
    for (const [id, task] of Object.entries(entities)) {
      if (task && typeof task === 'object') allTasks.set(id, task);
    }
  }

  const days = new Set();
  let taskCount = 0;
  for (const task of allTasks.values()) {
    const spent = task.timeSpentOnDay;
    if (!spent || typeof spent !== 'object' || Object.keys(spent).length === 0) continue;
    if (!matchesProject(task)) continue;
    taskCount += 1;
    for (const day of Object.keys(spent)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(day);
    }
  }

  const topLevel = [];
  for (const [id, task] of allTasks) {
    if (!matchesProject(task)) continue;
    if (!task.parentId || !allTasks.has(task.parentId)) {
      topLevel.push([id, task]);
    }
  }

  const memo = new Map();
  const effectiveMs = (taskId, task, day, stack) => {
    const key = `${taskId}\u0000${day}`;
    if (memo.has(key)) return memo.get(key);

    const own = Number((task.timeSpentOnDay || {})[day] || 0);
    let childTotal = 0;
    const childIds = Array.isArray(task.subTaskIds) ? task.subTaskIds : [];
    for (const childId of childIds) {
      const child = allTasks.get(childId);
      if (!child || stack.has(childId)) continue;
      stack.add(childId);
      childTotal += effectiveMs(childId, child, day, stack);
      stack.delete(childId);
    }

    const value = Math.max(Number.isFinite(own) ? own : 0, childTotal);
    memo.set(key, value);
    return value;
  };

  const byDay = Object.create(null);
  for (const day of [...days].sort()) {
    let total = 0;
    for (const [taskId, task] of topLevel) {
      total += effectiveMs(taskId, task, day, new Set([taskId]));
    }
    if (total > 0) byDay[day] = Math.round(total);
  }

  return { byDay, taskCount };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** Decimal hours, max two decimal places, no trailing zeroes. */
function formatHoursDecimal(milliseconds) {
  const hours = Number(milliseconds) / 3_600_000;
  const rounded = Math.round(hours * 100) / 100;
  return rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Insert or replace one frontmatter key without re-serialising the rest of the
 * YAML. New metric fields are grouped after the existing metric_ lines.
 */
function upsertFrontmatterValue(content, key, value) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!frontmatter) {
    return `---\n${key}: ${value}\n---\n\n${content}`;
  }

  const body = frontmatter[1];
  const lines = body.split(/\r?\n/);
  const keyPattern = new RegExp(`^${escapeRegExp(key)}\\s*:`);

  const existingIndex = lines.findIndex((line) => keyPattern.test(line));
  if (existingIndex >= 0) {
    lines[existingIndex] = `${key}: ${value}`;
  } else {
    let insertAt = lines.length;

    // Keep metric fields together.
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (/^metric_[^:]*\s*:/.test(lines[index])) {
        insertAt = index + 1;
        break;
      }
    }

    // Otherwise insert before tags.
    if (insertAt === lines.length) {
      const tagsIndex = lines.findIndex((line) => /^tags\s*:/.test(line));
      if (tagsIndex >= 0) insertAt = tagsIndex;
    }

    lines.splice(insertAt, 0, `${key}: ${value}`);
  }

  const rest = content.slice(frontmatter[0].length);
  return `---\n${lines.join('\n')}\n---\n${rest}`;
}

module.exports = {
  backupCandidates,
  findLatestBackup,
  listProjects,
  extractDailyTotals,
  formatHoursDecimal,
  upsertFrontmatterValue,
  pad2,
};
