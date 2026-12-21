import { bindTaskTaps } from './task-touch.js';
import { dashboard, greeting, initialNavigation, matchesTitle, syncNavigation } from './today.js';

const $ = id => document.getElementById(id);
const fullDate = new Intl.DateTimeFormat('ru', { dateStyle: 'full' });
const monthName = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric' });
const shortDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short' });
const localDate = value => new Date(value + 'T12:00:00');
const dayKey = (date = new Date()) => [
  String(date.getFullYear()).padStart(4, '0'),
  String(date.getMonth() + 1).padStart(2, '0'),
  String(date.getDate()).padStart(2, '0')
].join('-');
function shift(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}
const monday = date => shift(date, -(date.getDay() + 6) % 7);
let selected = dayKey();
const mobile = matchMedia('(max-width: 767px)');
let { view, mode } = initialNavigation();
let snapshot = { sections: [], tasks: [] };
let currentTask;
let taskSession;
const desktopPanel = matchMedia('(min-width: 768px) and (hover: hover) and (pointer: fine) and (display-mode: browser)');
let requestVersion = 0;
let ready = false;
let calendarDrag;
let calendarSaving = false;
const taskCompletionDelay = 700;
const pendingPriority = new Set();
const pendingDone = new Map();
const taskDialog = $('task-dialog');
const taskForm = $('task-form');
bindTaskTaps(taskForm);
const sectionDialog = $('section-dialog');
const sectionForm = $('section-form');
const sectionColors = new Map(Array.from(sectionForm.elements.color.options, option => [option.value, option.text]));
const sectionsDialog = $('sections-dialog');
const deleteSectionDialog = $('delete-section-dialog');
const deleteSectionForm = $('delete-section-form');
const editSections = $('edit-sections');
let editingSections = false;
const plannerMenu = $('planner-menu');
const quickTaskForm = $('quick-task');
const quickTitle = quickTaskForm.elements.title;
const quickOptions = $('quick-task-options');
const quickDate = $('quick-date');
const quickSection = $('quick-section');
const quickRepeat = $('quick-repeat');
const repeatSelect = quickTaskForm.elements.repeat;
repeatSelect.replaceChildren(...Array.from(taskForm.elements.repeat.options, option => option.cloneNode(true)));
const quickStatus = $('quick-task-status');
let quickStatusTimer;
const disclosures = [plannerMenu, quickDate, quickSection, quickRepeat];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.onclick = action;
  return node;
}

// Serialize cookie updates across tabs so late responses cannot shorten the browser's expiry.
function withSessionLock(action) {
  return navigator.locks ? navigator.locks.request('planner-session', action) : action();
}

async function api(path, method = 'GET', data, visit = false) {
  const headers = {};
  if (data) headers['Content-Type'] = 'application/json';
  if (visit) headers['X-Planner-Visit'] = '1';
  const response = await fetch('/api/' + path, {
    method, cache: 'no-store', headers,
    ...(data && { body: JSON.stringify(data) })
  });
  if (response.status === 401) {
    location.replace('/');
    throw new Error('Войдите в ежедневник.');
  }
  if (response.status === 204) return;
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error('Сервер вернул неожиданный ответ.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Запрос не выполнен.');
  return result;
}

async function refresh(visit = false) {
  if (!visit && (calendarDrag || calendarSaving)) return;
  const version = ++requestVersion;
  try {
    const result = visit
      ? await withSessionLock(() => api('state', 'GET', undefined, !document.hidden))
      : await api('state');
    if (version !== requestVersion || calendarDrag || calendarSaving) return;
    snapshot = result;
    ready = true;
    $('status').textContent = '';
    render();
  } catch (error) {
    if (version === requestVersion) $('status').textContent = 'Не удалось обновить данные. ' + error.message;
  }
}

function sectionOf(id) {
  return snapshot.sections.find(section => section.id === id);
}

function options(select, first) {
  const previous = select.value;
  select.replaceChildren(new Option(first, ''), ...snapshot.sections.map(s => new Option(s.name, s.id)));
  if (sectionOf(previous)) select.value = previous;
}

function hasPriority(task) {
  return task.kind === 'task' && task.priority === true;
}

function priorityStar() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('priority-star');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', 'M12 2 15 8.5 22 9.5 17 14.5 18.2 22 12 18.5 5.8 22 7 14.5 2 9.5 9 8.5Z');
  svg.append(path);
  return svg;
}

async function togglePriority(task, control) {
  control.blur();
  if (pendingPriority.has(task.id) || pendingDone.has(task.id) || calendarSaving) return;
  const priority = !hasPriority(task);
  pendingPriority.add(task.id);
  control.setAttribute('aria-busy', 'true');
  $('status').textContent = '';
  try {
    const saved = await api('tasks/' + task.id + '/priority', 'PUT', { revision: task.revision, priority });
    requestVersion++;
    snapshot.tasks = snapshot.tasks.map(item => item.id === task.id && item.revision === task.revision
      ? { ...item, priority, revision: saved.revision } : item);
    // Never advance a draft past an unrelated edit from another session.
    if (currentTask?.id === task.id && currentTask.revision === task.revision) {
      currentTask = { ...currentTask, priority, revision: saved.revision };
    }
  } catch (error) {
    pendingPriority.delete(task.id);
    await refresh();
    $('status').textContent = 'Не удалось изменить приоритет. ' + error.message;
    return;
  }
  pendingPriority.delete(task.id);
  renderTaskView();
}

function entry(task, { taskList = false, compact = false } = {}) {
  const section = sectionOf(task.sectionId);
  const isListTask = taskList && task.kind === 'task';
  const saving = pendingDone.has(task.id);
  const done = pendingDone.get(task.id) ?? task.done;
  const progress = isListTask && task.steps.length
    ? task.steps.filter(step => step.done).length + ' из ' + task.steps.length
    : '';
  const panelCandidate = isListTask && !compact && view === 'all';
  const item = button('', () => {
    openTask(task, {}, panelCandidate && desktopPanel.matches ? item : null);
  }, 'entry' + (done ? ' done' : ''));
  if (panelCandidate) {
    item.dataset.taskId = task.id;
    if (taskSession?.panel && currentTask.id === task.id) item.setAttribute('aria-current', 'true');
  }
  item.disabled = saving;
  const title = element('strong', task.title, 'entry-title');
  let star;
  if (isListTask) {
    star = button('', () => togglePriority(task, star), 'priority-toggle');
    star.setAttribute('aria-label', 'Приоритет задачи «' + task.title + '»');
    star.setAttribute('aria-pressed', String(hasPriority(task)));
    star.disabled = saving || pendingPriority.has(task.id);
    star.append(priorityStar());
  }
  let main = item;
  if (compact) {
    const event = task.kind === 'event';
    if (event) item.append(element('i', '', 'dot ' + (section?.color || '')));
    const time = event && task.endTime ? task.time + ' – ' + task.endTime : task.time;
    const meta = [progress, time || (event ? 'Весь день' : '')].filter(Boolean).join(' · ');
    const content = element('span', '', 'entry-content');
    content.append(title);
    if (meta) content.append(element('small', meta));
    item.append(content);
    if (section) item.append(element('span', section.name, 'tag ' + section.color));
  } else {
    const dateInfo = [
      task.planned && shortDate.format(localDate(task.planned)),
      task.time && (task.endTime ? task.time + '–' + task.endTime : task.time),
      task.deadline && 'до ' + shortDate.format(localDate(task.deadline)),
      task.kind === 'event' ? 'Событие' : 'Задача',
      section?.name
    ].filter(Boolean).join(' · ');
    const hint = element('small', dateInfo);
    if (task.repeat) {
      const icon = quickRepeat.querySelector('svg').cloneNode(true);
      icon.classList.add('entry-repeat');
      icon.removeAttribute('aria-hidden');
      icon.setAttribute('role', 'img');
      icon.setAttribute('aria-label', 'Повторяемая запись');
      hint.append(' ·\u00a0', icon);
    }
    if (progress) hint.append(' · ', progress);
    const dot = element('i', '', 'dot ' + (section?.color || ''));
    const text = element('span');
    if (star) {
      main = element('div', '', 'task-details');
      const heading = element('span', '', 'task-heading-line');
      item.append(title);
      item.setAttribute('aria-description', hint.textContent);
      heading.append(item, star);
      text.append(heading, hint);
    } else {
      text.append(title, hint);
    }
    main.append(dot, text);
  }
  if (!taskList) {
    if (!saving) makeCalendarDraggable(item, task);
    return item;
  }
  const row = element('div', '', 'entry-row');
  const label = element('label', '', 'entry-complete');
  const checkbox = element('input');
  checkbox.type = 'checkbox';
  checkbox.disabled = saving;
  checkbox.checked = done;
  const action = done ? 'Вернуть в работу' : task.kind === 'event' ? 'Завершить событие' : 'Завершить задачу';
  checkbox.setAttribute('aria-label', action + ': ' + task.title);
  checkbox.onchange = () => setTaskDone(task, checkbox.checked);
  label.append(checkbox);
  row.append(label, main);
  if (compact && star) row.append(star);
  return row;
}

function renderTaskView() {
  if (view === 'today') renderToday();
  else if (view !== 'calendar') renderList();
  else if (!calendarDrag && !calendarSaving) renderCalendar();
}

async function setTaskDone(task, done) {
  if (pendingDone.has(task.id) || done === task.done) return;
  $('status').textContent = '';
  pendingDone.set(task.id, done);
  renderTaskView();
  try {
    const [saved] = await Promise.all([
      api('tasks/' + task.id, 'PUT', { ...task, done, ...(done && { completedOn: dayKey() }) }),
      new Promise(resolve => setTimeout(resolve, taskCompletionDelay))
    ]);
    requestVersion++;
    snapshot.tasks = snapshot.tasks.map(item => item.id === task.id && item.revision === task.revision
      ? { ...item, done, revision: saved.revision }
      : item);
    if (task.repeat && done) await refresh();
  } catch (error) {
    await refresh();
    $('status').textContent = 'Не удалось изменить статус записи. ' + error.message;
  } finally {
    pendingDone.delete(task.id);
    renderTaskView();
  }
}

function chronological(a, b) {
  return (a.planned || '9999-99-99').localeCompare(b.planned || '9999-99-99') ||
    Number(hasPriority(b)) - Number(hasPriority(a)) ||
    a.time.localeCompare(b.time) || a.title.localeCompare(b.title, 'ru');
}

function matchesStatus(task, status) {
  // Keep the row in its original filter while the change is being saved.
  const done = pendingDone.has(task.id) ? !pendingDone.get(task.id) : task.done;
  return !status || done === (status === 'done');
}

const collapsedGroups = new Set();

function dateGroup(planned, today, tomorrow) {
  if (!planned) return 'Без даты';
  if (planned < today) return 'Раньше';
  if (planned === today) return 'Сегодня';
  if (planned === tomorrow) return 'Завтра';
  return 'Будущие';
}

function renderList() {
  for (const select of document.querySelectorAll('.task-filters select')) {
    const caption = select.previousElementSibling;
    caption.textContent = select.selectedOptions[0]?.textContent ?? '';
    select.title = caption.textContent;
  }
  const search = view === 'all' ? $('search').value : '';
  $('toggle-search').toggleAttribute('data-selected', Boolean(search.trim()));
  const sectionId = $('filter-section').value;
  const status = $('filter-status').value;
  const tasks = snapshot.tasks.filter(task =>
    (!sectionId || task.sectionId === sectionId) &&
    matchesStatus(task, status) &&
    matchesTitle(task, search)
  ).sort(chronological);
  const list = $('list-items');
  const now = new Date();
  const today = dayKey(now);
  const tomorrow = dayKey(shift(now, 1));
  const groups = new Map();
  // Chronological sorting already puts the groups in order, with undated entries last.
  for (const task of tasks) {
    const name = dateGroup(task.planned, today, tomorrow);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(task);
  }
  const sections = [];
  for (const [name, records] of groups) {
    const group = element('details', '', 'task-group');
    group.open = !collapsedGroups.has(name);
    group.ontoggle = () => {
      if (!group.isConnected) return;
      if (group.open) collapsedGroups.delete(name);
      else collapsedGroups.add(name);
    };
    const heading = element('summary', name);
    heading.append(element('span', String(records.length), 'group-count'));
    group.append(heading);
    for (const task of records) {
      const row = entry(task, { taskList: true });
      if (name === 'Раньше' && !task.done && (view === 'all' || task.kind === 'task')) row.classList.add('overdue');
      group.append(row);
    }
    sections.push(group);
  }
  list.replaceChildren(...(sections.length ? sections : [element('p', 'Здесь пока нет записей.', 'empty')]));
}


function clearCalendarDrag() {
  calendarDrag = undefined;
  for (const node of document.querySelectorAll('.dragging, .drop-target')) {
    node.classList.remove('dragging', 'drop-target');
  }
}

function makeCalendarDraggable(node, task) {
  node.draggable = !calendarSaving;
  node.addEventListener('dragstart', event => {
    if (calendarSaving) {
      event.preventDefault();
      return;
    }
    calendarDrag = task;
    requestVersion++;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', task.id);
    node.classList.add('dragging');
  });
  node.addEventListener('dragend', clearCalendarDrag);
}

async function moveCalendarRecord(task, planned) {
  if (calendarSaving || task.planned === planned) return;
  calendarSaving = true;
  requestVersion++;
  $('status').textContent = 'Сохранение новой даты…';
  let failure;
  try {
    await api('tasks/' + task.id, 'PUT', { ...task, planned });
  } catch (error) {
    failure = error;
  } finally {
    calendarSaving = false;
  }
  await refresh();
  if (failure) {
    $('status').textContent = 'Не удалось подтвердить перенос. ' + failure.message;
  }
}

function makeCalendarDropTarget(cell, planned) {
  cell.addEventListener('dragover', event => {
    if (!calendarDrag || calendarSaving) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    cell.classList.add('drop-target');
  });
  cell.addEventListener('dragleave', event => {
    if (!cell.contains(event.relatedTarget)) cell.classList.remove('drop-target');
  });
  cell.addEventListener('drop', event => {
    if (!calendarDrag || calendarSaving) return;
    event.preventDefault();
    const task = calendarDrag;
    clearCalendarDrag();
    moveCalendarRecord(task, planned);
  });
}

function renderCalendar() {
  const date = localDate(selected);
  const start = mode === 'month' ? monday(new Date(date.getFullYear(), date.getMonth(), 1, 12)) : monday(date);
  const days = mode === 'month' ? 42 : 7;
  const status = $('filter-status').value;
  const byDate = new Map();
  for (const task of [...snapshot.tasks].sort(chronological)) {
    if (!task.planned || !matchesStatus(task, status)) continue;
    if (!byDate.has(task.planned)) byDate.set(task.planned, []);
    byDate.get(task.planned).push(task);
  }
  $('period').textContent = mode === 'month' ? monthName.format(date) : mode === 'week'
    ? shortDate.format(start) + ' — ' + shortDate.format(shift(start, 6)) : fullDate.format(date);
  $('agenda-title').textContent = mode === 'day' ? 'Записи на день' : fullDate.format(date);
  const grid = $('grid');
  grid.hidden = mode === 'day';
  grid.className = 'calendar-grid';
  grid.dataset.mode = mode;
  grid.replaceChildren();
  if (mode !== 'day') {
    for (const day of ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']) grid.append(element('div', day, 'weekday'));
    for (let index = 0; index < days; index++) {
      const cellDate = shift(start, index);
      const key = dayKey(cellDate);
      const records = byDate.get(key) || [];
      const cell = element('div', '', 'day');
      makeCalendarDropTarget(cell, key);
      cell.classList.toggle('outside', mode === 'month' && cellDate.getMonth() !== date.getMonth());
      cell.classList.toggle('selected', selected === key);
      const pick = button(String(cellDate.getDate()), () => {
        selected = key;
        renderCalendar();
        $('grid').querySelector('[data-date="' + key + '"]')?.focus();
      }, 'day-number');
      pick.dataset.date = key;
      pick.setAttribute('aria-label', fullDate.format(cellDate) + (records.length ? ', записей: ' + records.length : ''));
      pick.setAttribute('aria-pressed', String(selected === key));
      if (dayKey() === key) pick.setAttribute('aria-current', 'date');
      cell.append(pick);
      for (const task of records.slice(0, 2)) {
        const label = (task.time ? task.time + ' ' : '') + task.title;
        const section = sectionOf(task.sectionId);
        const saving = pendingDone.has(task.id);
        const done = pendingDone.get(task.id) ?? task.done;
        const chip = button(
          label,
          () => openTask(task),
          'chip ' + (section?.color || '') + (done ? ' done' : '')
        );
        chip.title = label;
        chip.disabled = saving;
        if (!saving) makeCalendarDraggable(chip, task);
        cell.append(chip);
      }
      if (records.length > 2) cell.append(element('small', 'Ещё ' + (records.length - 2), 'more'));
      if (records.length) cell.append(element('span', String(records.length), 'day-count'));
      grid.append(cell);
    }
  }
  const dayRecords = byDate.get(selected) || [];
  $('agenda-list').replaceChildren(...(dayRecords.length
    ? dayRecords.map(task => entry(task))
    : [element('p', 'На этот день ничего не запланировано.', 'empty')]));
  for (const control of $('modes').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control.dataset.mode === mode));
  }
}

function renderMini(markers, date, today) {
  const week = mobile.matches;
  const first = new Date(date.getFullYear(), date.getMonth(), 1, 12);
  const start = monday(week ? date : first);
  const dates = $('dates');
  dates.replaceChildren();
  $('mini-title').textContent = week
    ? (today === selected ? 'Сегодня' : shortDate.format(date)) : monthName.format(date);
  const days = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  if (!week) for (const day of days) dates.append(element('span', day));
  for (let i = 0; i < (week ? 7 : 42); i++) {
    const current = shift(start, i);
    if (i >= 35 && i % 7 === 0 && current.getMonth() !== date.getMonth()) break;
    const key = dayKey(current);
    const pick = button('', () => {
      selected = key;
      renderToday();
      dates.querySelector('[data-date="' + key + '"]')?.focus({ preventScroll: true });
    });
    pick.dataset.date = key;
    pick.setAttribute('aria-label', fullDate.format(current) + (markers.has(key) ? ', есть записи' : ''));
    pick.setAttribute('aria-pressed', String(selected === key));
    if (today === key) pick.setAttribute('aria-current', 'date');
    if (week) pick.append(element('small', days[i]));
    else if (current.getMonth() !== date.getMonth()) pick.className = 'outside';
    pick.append(String(current.getDate()));
    const dots = element('span', '', 'markers');
    for (const id of [...(markers.get(key) || [])].slice(0, 3)) {
      dots.append(element('i', '', 'dot ' + (sectionOf(id)?.color || '')));
    }
    pick.append(dots);
    dates.append(pick);
  }
}

function confirmMove(tasks) {
  const dialog = $('move-dialog');
  dialog.returnValue = '';
  dialog.onclose = async () => {
    if (dialog.returnValue !== 'yes') return;
    const button = $('move-today');
    button.disabled = true;
    const planned = dayKey();
    try {
      const results = await Promise.allSettled(tasks.map(task =>
        api('tasks/' + task.id, 'PUT', { ...task, planned })
      ));
      const moved = results.filter(result => result.status === 'fulfilled').length;
      selected = planned;
      await refresh();
      if (moved < tasks.length) {
        const status = $('status');
        status.textContent = `Перенесено задач: ${moved} из ${tasks.length}. ` + status.textContent;
      }
    } finally {
      button.disabled = false;
    }
  };
  dialog.showModal();
}

function renderToday() {
  const now = new Date();
  const today = dayKey(now);
  const date = localDate(selected);
  const current = selected === today;
  const label = shortDate.format(date);
  const time = now.toTimeString().slice(0, 5);
  const data = dashboard(snapshot.tasks, selected, today, time);
  $('heading').textContent = greeting(now.getHours()) + ' 👋';
  $('today-label').textContent = fullDate.format(now);
  renderMini(data.markers, date, today);
  $('day-title').textContent = current ? 'Задачи на сегодня' : 'Задачи · ' + label;
  $('event-title').textContent = current ? 'Ближайшие события' : 'События · ' + label;
  $('score').textContent = data.total ? data.done + ' из ' + data.total : '';
  $('progress-date').textContent = current ? 'Сегодня' : label;
  const summary = $('summary');
  summary.replaceChildren();
  if (data.total) {
    const ring = element('div', data.percent + '%', 'ring');
    ring.style.setProperty('--value', data.percent + '%');
    const caption = element('div', 'Выполнено задач');
    caption.prepend(element('strong', $('score').textContent));
    summary.append(ring, caption);
  } else summary.append(element('p', 'Нет задач на этот день', 'empty'));

  $('late').hidden = !data.overdue.length;
  $('late-score').textContent = '0 из ' + data.overdue.length;
  $('move-today').onclick = () => confirmMove(data.overdue);
  for (const [id, items, empty] of [
    ['overdue', data.overdue],
    ['daily', data.tasks, 'На этот день задач нет'],
    ['timeline', data.events, current ? 'Сегодня больше нет событий' : 'Нет событий']
  ]) {
    const rows = items.sort(chronological).map(task => entry(task, { taskList: true, compact: true }));
    $(id).replaceChildren(...(rows.length || !empty ? rows : [element('p', empty, 'empty')]));
  }
}

function render() {
  $('today-label').textContent = fullDate.format(new Date());
  $('heading').textContent = view === 'calendar' ? 'Календарь' : 'Задачи';
  $('calendar').hidden = view !== 'calendar';
  const home = view === 'today';
  document.body.classList.toggle('home', home);
  $('dashboard').hidden = !home;
  $('task-tools').hidden = view !== 'all';
  $('list').hidden = home || view === 'calendar';
  $('new-task').disabled = !ready;
  $('add-day').disabled = !ready;
  quickTaskForm.hidden = !ready;
  renderSections();
  syncNavigation(document.querySelectorAll('.main-nav [data-view]'), view);
  options($('filter-section'), 'Все разделы');
  renderQuickSectionChoices();
  updateQuickSection();
  renderTaskView();
}

function show(next) {
  closeDisclosure(plannerMenu, plannerMenu.contains(document.activeElement));
  view = next;
  if (view === 'today') selected = dayKey();
  window.scrollTo(0, 0);
  $('search').value = '';
  setSearchExpanded(false);
  $('filter-status').value = 'open';
  $('filter-section').value = '';
  render();
}

function move(direction) {
  const period = view === 'today' ? (mobile.matches ? 'week' : 'month') : mode;
  const date = localDate(selected);
  if (period === 'month') {
    const first = new Date(date.getFullYear(), date.getMonth() + direction, 1, 12);
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0, 12);
    first.setDate(Math.min(date.getDate(), last.getDate()));
    selected = dayKey(first);
  } else selected = dayKey(shift(date, direction * (period === 'week' ? 7 : 1)));
  renderTaskView();
}

function addStep(step = {}) {
  if ($('steps').children.length >= 50) return;
  const row = element('div', '', 'step');
  const done = element('input');
  done.type = 'checkbox';
  done.checked = step.done || false;
  done.setAttribute('aria-label', 'Подзадача завершена');
  const title = element('input');
  title.required = true;
  title.maxLength = 160;
  title.placeholder = 'Подзадача';
  title.value = step.title || '';
  title.setAttribute('aria-label', 'Название подзадачи');
  title.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat && taskForm.reportValidity()) saveTask(false);
  });
  // Keep historical subtask dates in saved data and exports.
  row.dataset.planned = step.planned || '';
  const remove = button('×', () => row.remove());
  remove.setAttribute('aria-label', 'Удалить подзадачу');
  const toggle = element('label', '', 'step-toggle');
  toggle.append(done);
  row.append(toggle, title, remove);
  $('steps').append(row);
  return title;
}

const startTime = taskForm.elements.time;
const endTime = taskForm.elements.endTime;
const quarterHours = Array.from({ length: 96 }, (_, index) =>
  String(Math.floor(index / 4)).padStart(2, '0') + ':' + String(index % 4 * 15).padStart(2, '0'));

function fillTimes(select, value, after = '') {
  // Keep previously saved times even if they fall between quarter hours.
  const choices = value && !quarterHours.includes(value) ? [...quarterHours, value].sort() : quarterHours;
  select.replaceChildren(new Option('—', ''), ...choices.filter(time => time > after)
    .map(time => new Option(time, time)));
  select.value = value || '';
}

function updateEndTimes(value) {
  endTime.disabled = !startTime.value;
  fillTimes(endTime, value > startTime.value && startTime.value ? value : '', startTime.value);
}

startTime.onchange = () => updateEndTimes(endTime.value);
function suggestEndTime() {
  if (!startTime.value || endTime.value) return;
  const [hours, minutes] = startTime.value.split(':').map(Number);
  const index = Math.ceil((hours * 60 + minutes + 30) / 15);
  if (index < quarterHours.length) endTime.value = quarterHours[index];
}
endTime.onpointerdown = suggestEndTime;
endTime.onkeydown = event => {
  if ([' ', 'Enter', 'F4', 'ArrowDown', 'ArrowUp'].includes(event.key)) suggestEndTime();
};

function selectedEntry() {
  return $('list-items').querySelector('[aria-current]');
}

function closeTask(restoreFocus = false) {
  const selected = selectedEntry();
  selected?.removeAttribute('aria-current');
  taskSession = null;
  taskDialog.close();
  taskDialog.classList.remove('task-panel');
  if (restoreFocus && selected) {
    const rect = selected.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < innerHeight) selected.focus({ preventScroll: true });
  }
}

function canLeavePanel() {
  return taskSession.initial === taskSnapshot() || confirm('Отбросить несохранённые изменения?');
}

function dismissPanel(event) {
  if (!taskSession?.panel || taskDialog.contains(event.target)) return;
  if (event.target.closest('[data-task-id], .priority-toggle')) return;
  if (event.type === 'click' && event.detail && event.target.matches('select')) return;
  if (canLeavePanel()) closeTask();
  else {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

document.addEventListener('click', dismissPanel, true);
// Native selects open on mouse down, before the click or change event.
document.addEventListener('mousedown', event => {
  if (event.button === 0 && event.target.matches('select')) dismissPanel(event);
}, true);
desktopPanel.addEventListener('change', () => {
  if (!taskSession?.panel || desktopPanel.matches) return;
  selectedEntry()?.removeAttribute('aria-current');
  taskSession.panel = false;
  taskDialog.close();
  taskDialog.classList.remove('task-panel');
  taskDialog.showModal();
});

// Temporary, opt-in trace. Keep only event names and counters in this dialog.
const diagnostics = $('tap-diagnostics');
const report = $('tap-report');
let trace;
diagnostics.checked = false;
diagnostics.onchange = () => {
  stopTrace();
  if (diagnostics.checked && taskDialog.open) startTrace();
};

function stopTrace() {
  trace?.stop();
  trace = null;
  report.hidden = true;
  report.textContent = '';
}

function startTrace() {
  if (!diagnostics.checked) return;
  stopTrace();
  const title = taskForm.elements.title;
  const buttons = new Map([
    [$('add-step'), 'Добавить'],
    [taskDialog.querySelector('[data-close]'), 'Закрыть']
  ]);
  const attempts = new Map();
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  const selected = () => title.selectionEnd - title.selectionStart;
  let lastSelection = 0;
  let lastTarget = '—';
  let errors = 0;
  let timer;

  function render() {
    const active = document.activeElement;
    const focus = active === title ? 'название' : buttons.get(active) ||
      (active.matches('.step input') ? 'подзадача' : 'другое');
    const height = Math.round(window.visualViewport?.height ?? innerHeight);
    // iOS does not expose keyboard visibility directly.
    const keyboard = innerHeight - height > 120 ? 'вероятно открыта' : 'не обнаружена';
    const lines = [
      'Фокус — ' + focus + ' · экран ' + height + ' px',
      'Клавиатура — ' + keyboard,
      'Выделено ' + (active === title ? selected() : 0) + ' · последнее ' + lastSelection,
      'Касание — ' + lastTarget + ' · ошибок JS ' + errors
    ];
    for (const [button, name] of buttons) {
      const attempt = attempts.get(button);
      const status = button.disabled ? 'заблокирована' : 'доступна';
      lines.push(name + ' ×' + (attempt?.count ?? 0) + ' · ' + status +
        ' · обработчик ' + (attempt?.handled ? '✓' : '—'));
      lines.push(attempt?.events.join(' ') || 'Нет событий');
    }
    report.textContent = lines.join('\n');
  }

  // Avoid changing the DOM between touchstart and the browser's synthetic click.
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(render, 350);
  }

  function record(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    const type = event.type === 'click' && !event.isTrusted ? 'click(JS)' : event.type;
    const start = type === 'pointerdown' || type === 'touchstart';
    if (start) {
      if (event.target.closest('.step-toggle')) lastTarget = 'флажок';
      else if (button === $('delete-task')) lastTarget = 'удалить';
      else if (button?.type === 'submit') lastTarget = 'сохранить';
      else lastTarget = buttons.get(button) || (event.target === title ? 'название' : 'другое');
    }
    if (buttons.has(button)) {
      let attempt = attempts.get(button);
      // A touch normally emits both pointerdown and touchstart.
      if (!attempt || (start && (attempt.events.includes(type) || attempt.ended)) ||
          (type === 'click' && (event.detail === 0 || attempt.events.includes('click')))) {
        attempt = { count: (attempt?.count ?? 0) + 1, events: [] };
        attempts.set(button, attempt);
      }
      if (!attempt.events.includes(type)) attempt.events.push(type);
      attempt.ended = !start;
    }
    schedule();
  }

  for (const type of ['pointerdown', 'touchstart', 'pointerup', 'touchend',
    'pointercancel', 'touchcancel', 'click']) {
    document.addEventListener(type, record, options);
  }
  function selectionChanged() {
    if (selected()) lastSelection = selected();
    schedule();
  }
  title.addEventListener('select', selectionChanged, options);
  title.addEventListener('blur', selectionChanged, options);
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === title) selectionChanged();
  }, options);
  taskDialog.addEventListener('focusin', schedule, options);
  window.visualViewport?.addEventListener('resize', schedule, options);
  window.addEventListener('error', event => {
    if (event instanceof ErrorEvent) {
      errors++;
      schedule();
    }
  }, options);
  trace = {
    handled(button) {
      const attempt = attempts.get(button);
      if (attempt) attempt.handled = true;
      schedule();
    },
    stop() {
      controller.abort();
      clearTimeout(timer);
    }
  };
  render();
  report.hidden = false;
}
taskDialog.addEventListener('close', () => {
  if (!taskDialog.open) stopTrace();
});

function openTask(task, defaults = {}, panelEntry = null) {
  if (taskSession?.panel) {
    if (currentTask.id === task?.id || !canLeavePanel()) return;
    selectedEntry()?.removeAttribute('aria-current');
  }
  taskSession = { panel: Boolean(panelEntry) };
  delete taskForm.dataset.busy;
  for (const button of taskForm.querySelectorAll('button')) button.disabled = false;
  currentTask = task;
  taskForm.reset();
  options(taskForm.elements.sectionId, 'Без раздела');
  const values = task || defaults;
  const isEvent = values.kind === 'event';
  taskForm.elements.kind.value = isEvent ? 'event' : 'task';
  taskForm.elements.planned.required = isEvent;
  $('subtasks-group').hidden = isEvent;
  $('event-time').hidden = !isEvent;
  $('date-fields').classList.toggle('triple', !isEvent);
  $(isEvent ? 'event-time' : 'date-fields').append(taskForm.elements.repeat.closest('label'));
  for (const key of ['title', 'repeat', 'sectionId', 'planned']) {
    if (values[key]) taskForm.elements[key].value = values[key];
  }
  fillTimes(startTime, values.time);
  updateEndTimes(values.endTime);
  $('steps').replaceChildren();
  if (!isEvent) task?.steps.forEach(addStep);
  $('task-heading').textContent = isEvent ? 'Встреча или событие' : 'Задача';
  $('delete-task').hidden = !task;
  taskForm.querySelector('.error').textContent = '';
  startTrace();
  if (!panelEntry) {
    taskDialog.showModal();
    return;
  }
  taskSession.initial = taskSnapshot();
  panelEntry.setAttribute('aria-current', 'true');
  taskDialog.classList.add('task-panel');
  if (!taskDialog.open) taskDialog.show();
  taskDialog.scrollTop = 0;
}

function renderSections() {
  const empty = snapshot.sections.length === 0;
  if (empty) editingSections = false;
  editSections.hidden = empty;
  editSections.textContent = editingSections ? 'Готово' : 'Редактировать';
  $('new-section').hidden = editingSections;
  $('sections-empty').hidden = !empty;
  const focused = document.activeElement;
  const restoreFocus = $('sections').contains(focused);
  $('sections').replaceChildren(...snapshot.sections.map(section => {
    const row = element('li');
    const dot = element('i', '', 'dot ' + section.color);
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', sectionColors.get(section.color) || 'Цвет раздела');
    row.append(dot, element('span', section.name));
    if (editingSections) {
      const actions = $('section-actions').content.cloneNode(true);
      const edit = actions.querySelector('.edit-section');
      const remove = actions.querySelector('.delete-section');
      edit.setAttribute('aria-label', 'Изменить раздел «' + section.name + '»');
      remove.setAttribute('aria-label', 'Удалить раздел «' + section.name + '»');
      edit.onclick = () => openSection(section);
      remove.onclick = () => {
        deleteSectionForm.dataset.id = section.id;
        $('delete-section-heading').textContent = 'Удалить раздел «' + section.name + '»?';
        deleteSectionForm.querySelector('.error').textContent = '';
        deleteSectionDialog.showModal();
      };
      row.append(actions);
    }
    return row;
  }));
  if (restoreFocus) (empty ? $('new-section') : editSections).focus();
}

function openSection(section) {
  sectionForm.reset();
  sectionForm.dataset.id = section?.id || '';
  $('section-heading').textContent = section ? 'Изменить раздел' : 'Новый раздел';
  if (section) {
    sectionForm.elements.name.value = section.name;
    sectionForm.elements.color.value = section.color;
  }
  sectionForm.querySelector('.error').textContent = '';
  sectionDialog.showModal();
}

function closeDisclosure(details, restoreFocus = false) {
  if (!details.open) return;
  details.open = false;
  if (restoreFocus) details.querySelector('summary').focus();
}

function closeQuickOptions() {
  closeDisclosure(quickDate);
  closeDisclosure(quickSection);
  closeDisclosure(quickRepeat);
  quickOptions.hidden = true;
}

function indicateQuickChoice(details, label, value) {
  const control = details.querySelector('summary');
  control.toggleAttribute('data-selected', Boolean(value));
  control.title = value ? label + ': ' + value : label;
  control.setAttribute('aria-label', control.title);
}

function renderQuickSectionChoices() {
  const section = quickTaskForm.elements.sectionId;
  const choices = [{ id: '', name: 'Без раздела' }, ...snapshot.sections];
  $('quick-section-list').replaceChildren(...choices.map(({ id, name, color }) => {
    const choice = button(name, () => {
      section.value = id;
      section.setAttribute('data-chosen', '');
      updateQuickSection();
      closeDisclosure(quickSection);
      quickTitle.focus();
    });
    if (color) choice.prepend(element('i', '', 'dot ' + color));
    choice.dataset.sectionId = id;
    return choice;
  }));
}

function updateQuickSection() {
  const section = quickTaskForm.elements.sectionId;
  if (!section.hasAttribute('data-chosen')) {
    section.value = $('filter-section').value;
  }
  if (section.value && !sectionOf(section.value)) section.value = '';
  for (const choice of $('quick-section-list').children) {
    choice.setAttribute('aria-pressed', String(choice.dataset.sectionId === section.value));
  }
  indicateQuickChoice(quickSection, 'Раздел новой задачи', sectionOf(section.value)?.name);
}

function updateQuickDate() {
  const value = quickTaskForm.elements.planned.value;
  $('quick-date-caption').textContent = value ? shortDate.format(localDate(value)) : '';
  indicateQuickChoice(quickDate, 'Дата новой задачи', value && fullDate.format(localDate(value)));
}

function openQuickOptions() {
  quickOptions.hidden = false;
}

function updateQuickRepeat() {
  indicateQuickChoice(quickRepeat, 'Повтор новой задачи', repeatSelect.value && repeatSelect.selectedOptions[0].text);
}
repeatSelect.onchange = () => {
  updateQuickRepeat();
  closeDisclosure(quickRepeat);
  quickTitle.focus();
};

quickTitle.addEventListener('focus', openQuickOptions);
quickTitle.addEventListener('click', openQuickOptions);
const quickPlanned = quickTaskForm.elements.planned;
const quickPickDate = $('quick-pick-date');
const quickCalendar = $('quick-calendar');

function chooseQuickDate(date) {
  quickPlanned.value = date ? dayKey(date) : '';
  updateQuickDate();
  closeDisclosure(quickDate);
  quickTitle.focus();
}

function renderQuickMonth(date) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const first = new Date(year, month, 1, 12);
  const days = $('quick-days');
  $('quick-month-name').textContent = monthName.format(first);
  $('quick-prev').onclick = () => renderQuickMonth(new Date(year, month - 1, 1, 12));
  $('quick-next').onclick = () => renderQuickMonth(new Date(year, month + 1, 1, 12));
  days.replaceChildren();
  for (const label of ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']) days.append(element('span', label));
  const today = dayKey();
  for (let day = first; day.getMonth() === month; day = shift(day, 1)) {
    const key = dayKey(day);
    const pick = button(String(day.getDate()), () => chooseQuickDate(day));
    if (day === first) pick.style.gridColumnStart = day.getDay() || 7;
    pick.setAttribute('aria-label', fullDate.format(day));
    pick.setAttribute('aria-pressed', String(key === quickPlanned.value));
    if (key === today) pick.setAttribute('aria-current', 'date');
    days.append(pick);
  }
}

quickPickDate.onclick = () => {
  renderQuickMonth(quickPlanned.value ? localDate(quickPlanned.value) : new Date());
  $('quick-clear-date').hidden = !quickPlanned.value;
  quickPickDate.hidden = true;
  quickCalendar.hidden = false;
  const focusDay = quickPlanned.value ? '[aria-pressed=true]' : '[aria-current=date]';
  quickCalendar.querySelector(focusDay).focus();
};
$('quick-clear-date').onclick = () => chooseQuickDate(null);
quickDate.addEventListener('toggle', () => {
  if (!quickDate.open) {
    quickCalendar.hidden = true;
    quickPickDate.hidden = false;
  }
});

for (const control of quickDate.querySelectorAll('[data-quick-date]')) {
  control.onclick = () => {
    const today = new Date();
    const dates = {
      today,
      tomorrow: shift(today, 1),
      'next-monday': shift(monday(today), 7)
    };
    chooseQuickDate(dates[control.dataset.quickDate]);
  };
}

quickTaskForm.onsubmit = async event => {
  event.preventDefault();
  if (quickTaskForm.hasAttribute('aria-busy')) return;
  clearTimeout(quickStatusTimer);
  const { title, planned, sectionId } = quickTaskForm.elements;
  const name = title.value.trim();
  if (!name) {
    quickStatus.textContent = 'Введите название задачи.';
    title.focus();
    return;
  }

  const data = {
    title: name, kind: 'task', repeat: repeatSelect.value, planned: planned.value, sectionId: sectionId.value || null,
    time: '', endTime: '', done: false, steps: []
  };
  quickTaskForm.setAttribute('aria-busy', 'true');
  title.readOnly = true;
  quickOptions.inert = true;
  closeDisclosure(quickDate);
  closeDisclosure(quickSection);
  closeDisclosure(quickRepeat);
  quickStatus.textContent = '';
  try {
    await api('tasks', 'POST', data);
    title.blur();
    closeQuickOptions();
    quickTaskForm.reset();
    sectionId.removeAttribute('data-chosen');
    updateQuickDate();
    updateQuickSection();
    updateQuickRepeat();
    await refresh();
    quickStatus.textContent = 'Задача создана.';
    quickStatusTimer = setTimeout(() => { quickStatus.textContent = ''; }, 3000);
  } catch (error) {
    quickStatus.textContent = 'Не удалось создать задачу. ' + error.message;
  } finally {
    quickTaskForm.removeAttribute('aria-busy');
    title.readOnly = false;
    quickOptions.inert = false;
  }
};

async function submit(form, action) {
  if (form.dataset.busy) return;
  const session = form === taskForm ? taskSession : null;
  const active = () => !session || taskSession === session;
  form.dataset.busy = 'true';
  const controls = [...form.querySelectorAll('button')].filter(control => !control.disabled);
  controls.forEach(control => { control.disabled = true; });
  const dialog = form.closest('dialog');
  const error = form.querySelector('.error');
  error.textContent = '';
  try {
    const result = await action();
    if (active() && !result?.keepOpen) {
      if (session) closeTask();
      else dialog.close();
    }
    await refresh();
  } catch (failure) {
    if (active()) error.textContent = failure.message;
    await refresh();
  } finally {
    if (active()) {
      delete form.dataset.busy;
      controls.forEach(control => { control.disabled = false; });
    }
  }
}

function taskData() {
  const data = Object.fromEntries(new FormData(taskForm));
  data.sectionId ||= null;
  data.done = currentTask?.done ?? false;
  data.repeat ||= '';
  data.endTime ||= '';
  data.steps = data.kind === 'event' ? (currentTask?.steps ?? []) : [...$('steps').children].map(row => {
    const [done, title] = row.querySelectorAll('input');
    return { done: done.checked, title: title.value, planned: row.dataset.planned };
  });
  return data;
}

function taskSnapshot() {
  return JSON.stringify(taskData());
}

function saveTask(closeOnSuccess) {
  const session = taskSession;
  const data = taskData();
  const submitted = JSON.stringify(data);
  const task = currentTask;
  if (task) {
    data.revision = task.revision;
    data.notes = task.notes;
    data.deadline = task.deadline;
  }
  submit(taskForm, async () => {
    const saved = task ? await api('tasks/' + task.id, 'PUT', data) : await api('tasks', 'POST', data);
    if (taskSession !== session) return;
    if (!closeOnSuccess || session.panel) {
      session.initial = submitted;
      currentTask = { notes: '', deadline: '', ...data, id: saved.id, revision: saved.revision };
      $('delete-task').hidden = false;
      return { keepOpen: true };
    }
  });
}

taskForm.onsubmit = event => {
  event.preventDefault();
  saveTask(true);
};
$('delete-task').onclick = () => {
  if (confirm('Удалить запись вместе с подзадачами?')) {
    submit(taskForm, () => api('tasks/' + currentTask.id, 'DELETE', { revision: currentTask.revision }));
  }
};
sectionForm.onsubmit = event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(sectionForm));
  const id = sectionForm.dataset.id;
  submit(sectionForm, () => id ? api('sections/' + id, 'PUT', data) : api('sections', 'POST', data));
};
deleteSectionForm.onsubmit = event => {
  event.preventDefault();
  submit(deleteSectionForm, () => api('sections/' + deleteSectionForm.dataset.id, 'DELETE', {}));
};

for (const dialog of [taskDialog, sectionDialog, deleteSectionDialog]) {
  dialog.querySelector('[data-close]').onclick = event => {
    if (dialog === taskDialog) trace?.handled(event.currentTarget);
    if (dialog !== taskDialog) dialog.close();
    else if (!taskSession?.panel || canLeavePanel()) closeTask(true);
  };
  dialog.addEventListener('cancel', event => {
    if (dialog.querySelector('form').dataset.busy) event.preventDefault();
  });
}
for (const control of document.querySelectorAll('[data-view]')) control.onclick = () => show(control.dataset.view);
for (const control of $('modes').querySelectorAll('button')) control.onclick = () => {
  mode = control.dataset.mode;
  renderCalendar();
};
function setSearchExpanded(expanded) {
  $('search').hidden = !expanded;
  $('toggle-search').setAttribute('aria-expanded', String(expanded));
  if (expanded) $('search').focus();
}
$('toggle-search').onclick = () => setSearchExpanded($('search').hidden);
$('search').oninput = renderTaskView;
$('filter-status').oninput = renderTaskView;
$('back').onclick = () => move(-1);
$('forward').onclick = () => move(1);
$('mini-title').onclick = () => show('calendar');
$('day-add').onclick = () => openTask(null, { kind: 'task', planned: selected });
$('event-add').onclick = () => openTask(null, { kind: 'event', planned: selected });
const newTask = $('new-task');
const nav = document.querySelector('.main-nav');
function positionNewTask() {
  const focused = document.activeElement === newTask;
  nav.insertBefore(newTask, nav.querySelector(mobile.matches ? '[data-view="calendar"]' : '[data-view="today"]'));
  if (focused) newTask.focus({ preventScroll: true });
}
positionNewTask();
mobile.addEventListener('change', () => {
  positionNewTask();
  if (ready && view === 'today') renderToday();
});
$('filter-section').oninput = () => {
  renderList();
  updateQuickSection();
};
const entryMenu = $('entry-menu');
let entryTrigger;
function positionEntryMenu() {
  if (!entryMenu.matches(':popover-open')) return;
  const bottomBar = mobile.matches && entryTrigger === newTask;
  const sidebar = !mobile.matches && entryTrigger === newTask;
  const rect = (bottomBar ? nav : entryTrigger).getBoundingClientRect();
  const { width, height } = entryMenu.getBoundingClientRect();
  const left = bottomBar ? (innerWidth - width) / 2 :
    sidebar ? rect.right + 8 : rect.right - width;
  const limit = mobile.matches ? nav.getBoundingClientRect().top : innerHeight;
  const above = bottomBar || (rect.bottom + height + 13 > limit && rect.top > height + 13);
  const top = sidebar ? rect.top : above ? rect.top - height - 5 : rect.bottom + 5;
  entryMenu.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
  entryMenu.style.top = Math.max(8, Math.min(top, limit - height - 5)) + 'px';
}
for (const trigger of [newTask, $('add-day')]) {
  trigger.onclick = () => {
    entryTrigger = trigger;
    entryMenu.classList.toggle('from-nav', trigger === newTask);
    closeDisclosure(plannerMenu);
    requestAnimationFrame(positionEntryMenu);
  };
}
window.addEventListener('resize', positionEntryMenu);
for (const choice of entryMenu.querySelectorAll('button')) {
  choice.onclick = () => {
    entryMenu.hidePopover();
    openTask(null, {
      kind: choice.value,
      planned: view === 'calendar' || view === 'today' ? selected : ''
    });
  };
}
$('open-sections').onclick = () => {
  closeDisclosure(plannerMenu, true);
  editingSections = false;
  renderSections();
  sectionsDialog.showModal();
};
sectionsDialog.querySelector('[data-close]').onclick = () => sectionsDialog.close();
sectionsDialog.onclose = () => plannerMenu.querySelector('summary').focus();
editSections.onclick = () => {
  editingSections = !editingSections;
  renderSections();
};
$('new-section').onclick = () => openSection();
$('add-step').onclick = event => {
  trace?.handled(event.currentTarget);
  addStep()?.focus();
};
$('prev').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('today').onclick = () => {
  selected = dayKey();
  renderCalendar();
};
$('export').onclick = async () => {
  try {
    const data = await api('export');
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = element('a');
    link.href = url;
    link.download = 'rsaplanner-' + dayKey() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) {
    $('status').textContent = error.message;
  }
};
$('logout').onclick = async event => {
  const control = event.currentTarget;
  control.disabled = true;
  try {
    await withSessionLock(() => api('logout', 'POST'));
    location.replace('/');
  } catch (error) {
    closeDisclosure(plannerMenu, true);
    $('status').textContent = error.message;
    control.disabled = false;
  }
};
document.addEventListener('focusin', event => {
  if (!quickTaskForm.contains(event.target)) closeQuickOptions();
});
document.addEventListener('pointerdown', event => {
  if (!quickTaskForm.contains(event.target)) closeQuickOptions();
  for (const details of disclosures) {
    if (!details.contains(event.target)) closeDisclosure(details);
  }
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (taskSession?.panel) {
    event.preventDefault();
    if (!event.repeat && canLeavePanel()) closeTask(true);
    return;
  }
  const details = disclosures.find(item => item.open && item.contains(event.target));
  if (details) {
    event.preventDefault();
    closeDisclosure(details, true);
  } else if (!quickOptions.hidden && quickTaskForm.contains(event.target)) {
    event.preventDefault();
    quickTitle.focus();
    closeQuickOptions();
  }
});
// Some mobile keyboards shrink only the visual viewport, leaving the layout viewport unchanged.
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const syncDialog = () => {
    const dialog = document.querySelector('dialog[open]');
    if (!dialog || viewport.scale !== 1) return;
    dialog.style.setProperty('--visible-height', viewport.height + 'px');
    // Keep the task dialog anchored while iOS pans the viewport during text selection.
    if (dialog !== taskDialog) {
      dialog.style.setProperty('--visible-top', viewport.offsetTop + 'px');
    }
  };
  viewport.addEventListener('resize', syncDialog);
  viewport.addEventListener('scroll', syncDialog);
  for (const dialog of [taskDialog, sectionDialog]) {
    dialog.addEventListener('focusin', syncDialog);
  }
}

// Keep local dates and upcoming times current without polling the API.
let lastDay = dayKey();
setInterval(() => {
  const today = dayKey();
  if (view === 'today' && selected === lastDay) selected = today;
  lastDay = today;
  if (ready && !document.hidden && view === 'today' && !document.querySelector('dialog[open]')) {
    const focus = document.activeElement;
    if (!$('dashboard').contains(focus)) renderToday();
  }
}, 60000);

function refreshActiveTab() {
  if (!document.hidden) refresh(true);
}

document.addEventListener('visibilitychange', refreshActiveTab);
window.addEventListener('focus', refreshActiveTab);
window.addEventListener('pageshow', event => { if (event.persisted) refreshActiveTab(); });
window.addEventListener('online', () => refresh());
refresh(!document.hidden);
