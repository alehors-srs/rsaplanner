export function customRepeat(value) {
  const match = typeof value === 'string' && /^custom:([1-9]\d?):(day|week|month|year)$/.exec(value);
  return match ? { count: Number(match[1]), unit: match[2] } : null;
}

function nextOccurrence(task, base, anchorDay) {
  const next = new Date(base + 'T00:00:00Z');
  const { count, unit } = customRepeat(task.repeat) || {
    count: task.repeat === 'biweekly' ? 2 : 1,
    unit: { weekly: 'week', biweekly: 'week', monthly: 'month', yearly: 'year' }[task.repeat] || 'day'
  };
  if (unit === 'month' || unit === 'year') {
    const months = unit === 'year' ? count * 12 : count;
    next.setUTCMonth(next.getUTCMonth() + months + 1, 0);
    next.setUTCDate(Math.min(anchorDay, next.getUTCDate()));
  } else {
    const days = unit === 'week' ? count * 7 : count;
    next.setUTCDate(next.getUTCDate() + days);
    while (task.repeat === 'weekdays' && [0, 6].includes(next.getUTCDay())) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
  }
  const offset = next.getTime() - Date.parse(base + 'T00:00:00Z');
  const shiftDate = value => {
    if (!value) return '';
    const result = new Date(Date.parse(value + 'T00:00:00Z') + offset).toISOString();
    if (result.startsWith('+')) {
      throw Object.assign(new Error('Дата следующего повтора выходит за допустимый диапазон.'), { status: 400 });
    }
    return result.slice(0, 10);
  };
  const { priority, ...series } = task;
  return {
    ...series, planned: shiftDate(base), deadline: shiftDate(task.deadline), done: false,
    steps: task.steps.map(step => ({ ...step, planned: shiftDate(step.planned), done: false })),
    repeatAnchor: anchorDay
  };
}

export function createStore(db) {
  return {
    async createSession(hash, now, expiresAt) {
      await db.run('DELETE FROM sessions WHERE expires_at <= ?', now);
      await db.run('INSERT INTO sessions (token_hash, signed_in_at, expires_at) VALUES (?, ?, ?)', hash, now, expiresAt);
    },
    async hasSession(hash, now) {
      const rows = await db.all('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?', hash, now);
      return rows.length > 0;
    },
    async renewSession(hash, now, idleLimit, absoluteLimit) {
      const [session] = await db.all(`
        UPDATE sessions
        SET expires_at = MAX(expires_at, MIN(?, signed_in_at + ?))
        WHERE token_hash = ? AND expires_at > ?
        RETURNING expires_at
      `, now + idleLimit, absoluteLimit, hash, now);
      return session?.expires_at;
    },
    revokeSession(hash) {
      return db.run('DELETE FROM sessions WHERE token_hash = ?', hash);
    },
    async snapshot() {
      const rows = await db.all(`
        SELECT 'section' AS kind, id, name, color, NULL AS section_id, NULL AS revision, NULL AS data FROM sections
        UNION ALL
        SELECT 'task', id, NULL, NULL, section_id, revision, data FROM tasks
        ORDER BY name, id
      `);
      return {
        sections: rows.filter(row => row.kind === 'section').map(({ id, name, color }) => ({ id, name, color })),
        tasks: rows.filter(row => row.kind === 'task').map(({ id, section_id, revision, data }) => ({
          ...JSON.parse(data), id, sectionId: section_id, revision
        }))
      };
    },
    async saveSection(id, { name, color }) {
      if (id) return db.run('UPDATE sections SET name = ?, color = ? WHERE id = ?', name, color, id);
      return db.run('INSERT INTO sections VALUES (?, ?, ?)', crypto.randomUUID(), name, color);
    },
    async deleteSection(id) {
      const [, deleted] = await db.batch([
        ['UPDATE tasks SET section_id = NULL, revision = revision + 1 WHERE section_id = ?', id],
        ['DELETE FROM sections WHERE id = ?', id]
      ]);
      return deleted;
    },
    async setPriority(id, revision, priority) {
      const changes = await db.run(`UPDATE tasks
        SET data = json_set(data, '$.priority', json(?)), revision = revision + 1
        WHERE id = ? AND revision = ? AND json_extract(data, '$.kind') = 'task'`,
        JSON.stringify(priority), id, revision);
      return changes ? { id, revision: revision + 1 } : null;
    },
    async saveTask(id, revision, sectionId, task, completedOn) {
      if (!id) {
        const newId = crypto.randomUUID();
        await db.run('INSERT INTO tasks VALUES (?, ?, 1, ?)', newId, sectionId, JSON.stringify(task));
        return { id: newId, revision: 1 };
      }
      const [row] = await db.all('SELECT data FROM tasks WHERE id = ? AND revision = ?', id, revision);
      if (!row) return 0;
      const previous = JSON.parse(row.data);
      if (task.kind === 'task' && previous.kind === 'task' && previous.priority === true) task.priority = true;
      if (previous.repeat === task.repeat && previous.planned === task.planned && previous.repeatAnchor) {
        task.repeatAnchor = previous.repeatAnchor;
      }
      if (previous.successorId) task.successorId = previous.successorId;
      const update = 'UPDATE tasks SET section_id = ?, data = ?, revision = revision + 1 WHERE id = ? AND revision = ?';
      if (!task.repeat || !task.done || previous.done || task.successorId) {
        const changes = await db.run(update, sectionId, JSON.stringify(task), id, revision);
        return changes ? { id, revision: revision + 1 } : null;
      }
      const base = task.planned || completedOn || new Date().toISOString().slice(0, 10);
      const successor = nextOccurrence(task, base, task.repeatAnchor || Number(base.slice(-2)));
      task.successorId = crypto.randomUUID();
      // The revision guard also covers a competing edit between the read and the transaction.
      const insert = `INSERT INTO tasks (id, section_id, revision, data)
        SELECT ?, ?, 1, ? FROM tasks WHERE id = ? AND revision = ?`;
      const changes = await db.batch([
        [insert, task.successorId, sectionId, JSON.stringify(successor), id, revision],
        [update, sectionId, JSON.stringify(task), id, revision]
      ]);
      return changes[1] ? { id, revision: revision + 1 } : null;
    },
    deleteTask(id, revision) {
      return db.run('DELETE FROM tasks WHERE id = ? AND revision = ?', id, revision);
    }
  };
}

export function sqliteAdapter(db) {
  return {
    batch(commands) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const changes = commands.map(([sql, ...values]) => db.prepare(sql).run(...values).changes);
        db.exec('COMMIT');
        return changes;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    all: (sql, ...values) => db.prepare(sql).all(...values),
    run: (sql, ...values) => db.prepare(sql).run(...values).changes
  };
}
