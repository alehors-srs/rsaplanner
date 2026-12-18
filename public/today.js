export function greeting(hour) {
  if (hour < 5 || hour >= 23) return 'Доброй ночи, RSA!';
  if (hour < 12) return 'Доброе утро, RSA!';
  return hour < 18 ? 'Добрый день, RSA!' : 'Добрый вечер, RSA!';
}

export function matchesTitle(item, query) {
  return item.title.toLocaleLowerCase('ru').includes(query.trim().toLocaleLowerCase('ru'));
}

export function dashboard(records, selected, today, time, query = '') {
  const tasks = [], events = [], overdue = [];
  const markers = new Map();
  let done = 0, total = 0;
  // Each persisted occurrence has its own id. Never expand repeats or count nested steps.
  for (const item of new Map(records.map(record => [record.id, record])).values()) {
    if (!item.planned) continue;
    const onDay = item.planned === selected;
    if (item.kind === 'task' && onDay) {
      total++;
      if (item.done) done++;
    }
    if (!matchesTitle(item, query)) continue;
    if (!item.done) {
      if (!markers.has(item.planned)) markers.set(item.planned, new Set());
      markers.get(item.planned).add(item.sectionId);
    }
    if (item.kind === 'task') {
      if (onDay) tasks.push(item);
      else if (!item.done && item.planned < today) overdue.push(item);
    } else if (item.kind === 'event' && onDay) {
      const end = item.endTime || item.time;
      if (selected !== today || !end || end >= time) events.push(item);
    }
  }
  return { tasks, events, overdue, markers, done, total, percent: total ? Math.round(done * 100 / total) : null };
}
