'use strict';
// «Сроки» tab: sendings to committees and their answers — «ушло → вернулось».
// Relies on helpers from app.js (el, $, fmtDate, canMark) and releases.js (api, modal, orgChips).

const terms = { data: null, project: '', query: '', mode: readStore('graddok.termsMode') || 'gantt' };

const STATE_CLASS = { approved: 'positive', refused: 'negative', waiting: 'waiting', withdrawn: 'neutral', unanswered: 'neutral' };

// short status words for the narrow matrix cells; the full one is in the tooltip
const SHORT_STATE = { unanswered: 'без ответа', withdrawn: 'отозвано' };

function shortDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}-${m}` + (y !== String(new Date().getFullYear()) ? '-' + y : '');
}

function daysText(n) { return n == null ? '' : `${n} ${plural(n, 'день', 'дня', 'дней')}`; }

window.showTerms = async function showTerms() {
  $('terms-new').hidden = !canMark();
  const box = $('terms');
  if (!terms.data) {
    box.textContent = '';
    box.appendChild(el('div', { class: 'empty-state', text: 'Загрузка…' }));
  }
  try {
    terms.data = withRequests(await api('/api/sendings'));
  } catch (err) {
    box.textContent = '';
    box.appendChild(el('div', { class: 'empty-state', text: 'Ошибка: ' + err.message }));
    return;
  }
  fillProjects();
  renderTerms();
};

// «Заявление №…» without a release is a request (01.12): it went out, nobody's answer is awaited.
// Shown like an event — on the plan in its committee's row (or «События») and in the journal; not edited here.
function withRequests(d) {
  d.event_kinds = { ...(d.event_kinds || {}), request: 'запрос' };
  d.events = (d.events || []).filter((e) => e.kind !== 'request').concat((d.requests || []).map((r) => ({
    id: 'req' + r.doc_id, kind: 'request', virtual: true, event_date: r.date, org_code: r.org_code || null,
    project_type: r.project_type, project_name: r.project_name,
    text: 'Заявление № ' + (r.number || '?'), doc: { id: r.doc_id, file_name: r.file_name } })));
  return d;
}

function projectLabel(p) { return [p.project_type, p.project_name].filter(Boolean).join(' · '); }

function fillProjects() {
  const sel = $('terms-project');
  const have = new Set(terms.data.sendings.map((s) => s.project_name));
  sel.textContent = '';
  sel.appendChild(el('option', { value: '', text: 'Все проекты' }));
  for (const p of terms.data.projects.filter((x) => have.has(x.project_name))) {
    sel.appendChild(el('option', { value: p.project_name, text: projectLabel(p) }));
  }
  sel.value = terms.project;
}

function cellFor(s) {
  const cls = 'term ' + (STATE_CLASS[s.state] || '') + (s.overdue ? ' overdue' : '');
  const lines = [
    el('div', { class: 'term-dates' }, [
      shortDate(s.sent_at), el('span', { class: 'arrow-r', text: ' → ' }),
      s.state === 'waiting' ? el('span', { class: 'sub', text: 'ждём' })
        : s.state === 'unanswered' ? el('span', { class: 'sub', text: 'нет ответа' }) : shortDate(s.answered_at),
    ]),
    el('div', { class: 'term-meta' }, [
      el('span', { class: 'badge ' + (STATE_CLASS[s.state] || 'neutral'), text: SHORT_STATE[s.state] || s.state_label }),
      el('span', { class: 'term-days', text: daysText(s.days) }),
    ]),
  ];
  if (s.state === 'waiting' && s.due) {
    lines.push(el('div', { class: 'sub term-due', text: (s.overdue ? 'просрочено, план ' : 'план ') + shortDate(s.due) }));
  }
  const title = [
    s.state_label,
    `Отправлено ${fmtDate(s.sent_at)}` + (s.application_no ? ` · заявление № ${s.application_no}` : ''),
    s.answer ? `Ответ: ${s.answer.file_name} (${fmtDate(s.answer.date)})${s.answer_auto ? ' — найден автоматически' : ''}` : 'Ответа нет',
    s.due ? `Ответ по плану: ${fmtDate(s.due)}` : '',
    s.note ? 'Примечание: ' + s.note : '',
  ].filter(Boolean).join('\n');
  const sheet = s.answer && (terms.data.remarks || {})[String(s.answer.id)];
  if (sheet) lines.push(remarksLink(sheet));
  const node = el(canMark() ? 'button' : 'div', { class: cls, type: canMark() ? 'button' : null, title }, lines);
  if (canMark()) node.addEventListener('click', () => editSending(s));
  return node;
}

// «ответы 3 из 16»: the sheet of answers to the remarks of this answer letter
function remarksLink(sheet) {
  // a span, not a link: the matrix cell around it is a button for the admin
  const a = el('span', { class: 'term-remarks' + (sheet.total && sheet.done === sheet.total ? ' all' : ''), role: 'link', tabindex: '0',
    text: `ответы ${sheet.done}/${sheet.todo || 0} из ${sheet.total}`, title: 'Лист ответов: учтено / к выполнению из всего' });
  const open = (e) => { e.stopPropagation(); e.preventDefault(); window.open('/remarks?id=' + sheet.sheet_id, '_blank', 'noopener'); };
  a.addEventListener('click', open);
  a.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(e); });
  return a;
}

function renderTerms() {
  const box = $('terms');
  box.textContent = '';
  const q = terms.query.trim().toLowerCase();
  const archived = new Set(terms.data.archived || []);
  const folderOf = (s) => (s.project_type ? s.project_type + ' - ' : '') + s.project_name;
  const list = terms.data.sendings.filter((s) => !archived.has(folderOf(s)) && (!terms.project || s.project_name === terms.project)
    && (!q || (s.project_name + ' ' + (s.project_type || '')).toLowerCase().includes(q)));
  const evShown = (terms.data.events || []).filter((e) => !archived.has(folderOf(e)) && (!terms.project || e.project_name === terms.project)
    && (!q || (e.project_name + ' ' + (e.project_type || '')).toLowerCase().includes(q)));
  $('terms-event').hidden = !terms.data.can_events;
  if (terms.mode === 'journal') { renderJournal(box, list, evShown); return; }
  if (!list.length && !evShown.length) {
    box.appendChild(el('div', { class: 'empty-state' }, [
      el('strong', { text: terms.data.sendings.length ? 'Ничего не найдено' : 'Отправок пока нет' }),
      canMark() ? 'Они появляются при регистрации выпуска; прошлые можно добавить кнопкой «Добавить отправку».' : '',
    ]));
    return;
  }
  // committees in the order of committees.yaml, the final body last
  const order = new Map(terms.data.committees.map((c, i) => [c.code, (c.final ? 1000 : 0) + i]));
  const blocks = new Map();
  for (const s of list) {
    const key = s.project_name + '|' + (s.stage || '');
    if (!blocks.has(key)) blocks.set(key, { name: projectLabel(s), stage: s.stage, items: [], ptype: s.project_type || '', pname: s.project_name });
    blocks.get(key).items.push(s);
  }
  // a project with events and no sendings still gets its block
  for (const e of evShown) {
    if (![...blocks.values()].some((b) => b.pname === e.project_name && b.ptype === (e.project_type || ''))) {
      blocks.set(e.project_name + '|', { name: projectLabel(e), stage: null, items: [], ptype: e.project_type || '', pname: e.project_name });
    }
  }
  const orderOf = new Map((terms.data.orders || []).map((o) => [(o.project_type || '') + '|' + o.project_name, o]));
  // the axis covers only the projects shown: one chosen project gets the whole width
  const shownOrders = [...new Set([...blocks.values()].map((b) => b.ptype + '|' + b.pname))].map((k) => orderOf.get(k)).filter(Boolean);
  const range = timeRange(list, shownOrders, evShown);
  if (terms.mode === 'gantt') box.appendChild(ganttLegend());
  for (const b of [...blocks.values()].sort((a, c) => a.name.localeCompare(c.name, 'ru') || String(a.stage).localeCompare(String(c.stage)))) {
    // the Customer gets the release as a fact, without an answer: not counted as «ждём»
    const answered = b.items.filter((s) => s.org_code !== CUSTOMER);
    const count = (st) => answered.filter((s) => s.state === st && isLast(s, answered)).length;
    const lastOnes = answered.filter((s) => isLast(s, answered));
    const overdue = lastOnes.filter((s) => s.overdue).length;
    const summary = [
      `${lastOnes.length} ${plural(lastOnes.length, 'комитет', 'комитета', 'комитетов')}`,
      count('approved') ? `согласовано ${count('approved')}` : '',
      count('refused') ? `отказ ${count('refused')}` : '',
      count('waiting') ? `ждём ${count('waiting')}` + (overdue ? ` (просрочено ${overdue})` : '') : '',
    ].filter(Boolean).join(' · ');

    const rounds = Math.max(1, ...b.items.map((s) => s.round));
    const bEvents = evShown.filter((e) => e.project_name === b.pname && (e.project_type || '') === b.ptype);
    const byOrg = new Map();
    for (const s of b.items) {
      if (!byOrg.has(s.org_code)) byOrg.set(s.org_code, []);
      byOrg.get(s.org_code)[s.round - 1] = s;
    }
    const codes = [...byOrg.keys()].sort((a, c) => (order.get(a) ?? 500) - (order.get(c) ?? 500));
    const ord = orderOf.get(b.ptype + '|' + b.pname);
    if (terms.mode === 'gantt') {
      box.appendChild(el('section', { class: 'term-block' }, [
        el('div', { class: 'term-title' }, [
          el('b', { text: b.name + (b.stage ? ' · этап ' + b.stage : '') }), el('span', { class: 'sub', text: summary }),
          orderLabel(ord),
        ]),
        ganttFor(b.items, codes, range, ord && ord.valid_until, bEvents),
      ]));
      continue;
    }
    const head = el('tr', {}, [el('th', { class: 'plain', text: 'Комитет' }),
      ...Array.from({ length: rounds }, (_, i) => el('th', { class: 'plain', text: rounds > 1 ? `Круг ${i + 1}` : 'Отправка → ответ' }))]);
    const tbody = el('tbody');
    for (const code of codes) {
      const cells = byOrg.get(code);
      tbody.appendChild(el('tr', {}, [
        el('td', { class: 'org-col' }, [el('b', { text: code })]),
        ...Array.from({ length: rounds }, (_, i) => el('td', {}, cells[i] ? [cellFor(cells[i])] : [])),
      ]));
    }
    box.appendChild(el('section', { class: 'term-block' }, [
      el('div', { class: 'term-title' }, [
        el('b', { text: b.name + (b.stage ? ' · этап ' + b.stage : '') }), el('span', { class: 'sub', text: summary }),
        orderLabel(ord),
      ]),
      el('div', { class: 'term-scroll' }, [el('table', { class: 'term-table' }, [el('thead', {}, [head]), tbody])]),
    ]));
  }
}

// ------------------------------------------------------------ plan-graph

const DAY = 86400000;
const ms = (iso) => Date.parse(iso.slice(0, 10) + 'T00:00:00Z');

// One time axis for all blocks, so bars of different projects can be compared by eye.
function timeRange(list, orders = [], events = []) {
  const today = terms.data.today;
  let lo = Infinity, hi = ms(today);
  for (const s of list) {
    lo = Math.min(lo, ms(s.sent_at));
    for (const d of [s.answered_at, s.due]) if (d) hi = Math.max(hi, ms(d));
  }
  for (const e of events) { lo = Math.min(lo, ms(e.event_date)); hi = Math.max(hi, ms(e.event_date)); }
  if (lo === Infinity) lo = ms(today) - 60 * DAY;
  // the red line of an order is shown if it ends within two years from today (further — only the label)
  for (const o of orders) {
    // + 45 days so that the hatched «after» area is clearly visible
    if (o.valid_until && ms(o.valid_until) <= ms(today) + 730 * DAY) hi = Math.max(hi, ms(o.valid_until) + 45 * DAY);
  }
  // whole months, a little air on both sides
  const a = new Date(lo); const start = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1);
  const b = new Date(hi + 7 * DAY); const end = Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + 1, 1);
  return { start, end, span: end - start, today: ms(today) };
}

const G_MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function ganttAxis(range) {
  const axis = el('div', { class: 'g-axis' });
  const d = new Date(range.start);
  while (d.getTime() < range.end) {
    const left = ((d.getTime() - range.start) / range.span) * 100;
    const m = d.getUTCMonth();
    axis.appendChild(el('span', { class: 'g-month' + (m === 0 ? ' year' : ''), style: `left:${left}%`,
      text: G_MONTHS[m] + (m === 0 || d.getTime() === range.start ? ' ' + d.getUTCFullYear() : '') }));
    d.setUTCMonth(m + 1);
  }
  return axis;
}

function pct(t, range) { return ((t - range.start) / range.span) * 100; }

// «Распоряжение № … до …» next to the block title: opens the order; the admin sets the date here.
// Red when it ends within 60 days or has ended.
function orderLabel(o) {
  if (!o) return canMark() ? el('span', { class: 'order-label unset', text: 'распоряжение в 01_КГА не найдено' }) : null;
  const left = o.valid_until ? Math.round((ms(o.valid_until) - ms(terms.data.today)) / DAY) : null;
  const cls = 'order-label' + (left == null ? ' unset' : left < 0 ? ' expired' : left <= ORDER_WARN_DAYS ? ' soon' : '');
  const box = el('span', { class: cls });
  box.append(el('a', { class: 'order-file', href: named('/file/' + o.doc_id, o.file_name), target: '_blank', rel: 'noopener',
    title: `Распоряжение № ${o.number} — открыть`, 'aria-label': 'Открыть распоряжение ' + o.number },
    [el('span', { class: 'mdi mdi-file-document-outline' })]));
  const date = o.valid_until
    ? ' до ' + fmtDate(o.valid_until) + (left < 0 ? ' · истекло' : left <= ORDER_WARN_DAYS ? ` · осталось ${daysText(left)}` : '')
    : '';
  if (!canMark()) { if (date) box.append(date); return box; }
  const btn = el('button', { type: 'button', class: 'linkish', text: o.valid_until ? date.trim() : 'указать срок действия',
    title: 'До какого числа действует распоряжение' });
  btn.addEventListener('click', () => {
    const field = dateField(o.valid_until || '');
    const ok = el('button', { type: 'button', class: 'df-ok', text: 'OK' });
    const cancel = el('button', { type: 'button', class: 'df-cancel', title: 'Отмена', 'aria-label': 'Отмена' },
      [el('span', { class: 'mdi mdi-close' })]);
    const editor = el('span', { class: 'order-edit' }, [field, ok, cancel]);
    btn.replaceWith(editor);
    field.focus();
    const save = async () => {
      if (!field.valid()) { field.classList.add('invalid'); field.focus(); return; }
      try {
        const r = await api('/api/admin/documents/' + o.doc_id, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ valid_until: field.value || null }) });
        o.valid_until = r.valid_until;
      } catch (err) { alert('Не сохранилось: ' + err.message); return; }
      renderTerms();
    };
    ok.addEventListener('click', save);
    cancel.addEventListener('click', () => renderTerms());
    field.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') renderTerms();
    });
  });
  box.append(' ', btn);
  return box;
}

// the number of days at the end of a bar; when an answer came, it opens the answer document
function daysMark(s) {
  const text = s.days != null ? String(s.days) : '';
  if (!s.answer || ['waiting', 'unanswered'].includes(s.state)) return el('span', { class: 'g-days', text });
  const link = el('span', { class: 'g-days link', role: 'link', tabindex: '0', text,
    title: `Открыть ответ: ${s.answer.file_name}` + (s.answer.decision_label ? ` — ${s.answer.decision_label}` : '') + `, ${fmtDate(s.answer.date)}` });
  const open = (e) => { e.stopPropagation(); e.preventDefault(); window.open(named('/file/' + s.answer.id, s.answer.file_name), '_blank', 'noopener'); };
  link.addEventListener('click', open);
  link.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(e); });
  return link;
}

function ganttFor(items, codes, range, orderUntil = null, events = []) {
  const orderAt = orderUntil && ms(orderUntil) < range.end ? ms(orderUntil) : null;
  const wrap = el('div', { class: 'gantt' });
  const grid = el('div', { class: 'g-grid' }, [el('div', { class: 'g-label' }), ganttAxis(range)]);
  wrap.appendChild(grid);
  // events of a committee go to its row; the others — to the row «События» on top (30.11)
  const free = events.filter((e) => !e.org_code || !codes.includes(e.org_code));
  const rows = (free.length ? [EVENTS_ROW] : []).concat(codes);
  for (const code of rows) {
    const track = el('div', { class: 'g-track' });
    // month lines and today
    const d = new Date(range.start);
    while (d.getTime() < range.end) {
      track.appendChild(el('span', { class: 'g-line', style: `left:${pct(d.getTime(), range)}%` }));
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
    track.appendChild(el('span', { class: 'g-today', style: `left:${pct(range.today, range)}%`, title: 'Сегодня' }));
    if (orderAt != null) {
      // hatched: the time after the order has ended
      track.appendChild(el('span', { class: 'g-order-after', style: `left:${pct(orderAt, range)}%`,
        title: 'После окончания распоряжения (' + fmtDate(orderUntil) + ')' }));
      track.appendChild(el('span', { class: 'g-order', style: `left:${pct(orderAt, range)}%`,
        title: 'Распоряжение действует до ' + fmtDate(orderUntil) }));
    }
    const rounds = items.filter((x) => x.org_code === code).sort((a, b) => a.round - b.round);
    for (const [i, s] of rounds.entries()) {
      const from = ms(s.sent_at);
      if (code === CUSTOMER) {
        // handed to the Customer: a fact on a date, no term and no answer — a square, not a bar (26.11)
        const fact = el('button', { type: 'button', class: 'g-fact', style: `left:${pct(from, range)}%`,
          title: [`Передано Заказчику ${fmtDate(s.sent_at)}`, s.release_id ? 'Открыть выпуск' : '', s.note || ''].filter(Boolean).join('\n'),
          'aria-label': 'Передано Заказчику ' + fmtDate(s.sent_at) });
        fact.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (s.release_id) { await openRelease(s.release_id); state.showView('releases'); } else if (canMark()) editSending(s);
        });
        track.appendChild(fact);
        continue;
      }
      // an unanswered round ends where the next round starts (it was sent again)
      const next = rounds[i + 1];
      const to = !['waiting', 'unanswered'].includes(s.state) && s.answered_at ? ms(s.answered_at)
        : next ? Math.min(ms(next.sent_at), range.today) : range.today;
      const left = pct(from, range), width = Math.max(pct(to, range) - left, 0.6);
      const title = [`${code} · круг ${s.round}: ${s.state_label}`, `Отправлено ${fmtDate(s.sent_at)}`,
        s.state === 'waiting' ? `Ждём ${daysText(s.days)}` : s.state === 'unanswered' ? `Без ответа ${daysText(s.days)}, затем повторная отправка`
          : `Ответ ${fmtDate(s.answered_at)} · ${daysText(s.days)}`,
        s.due ? `Ответ по плану ${fmtDate(s.due)}` : ''].filter(Boolean).join('\n');
      // waiting for an answer planned after the order ends
      const late = orderUntil && s.state === 'waiting' && s.due && s.due.slice(0, 10) > orderUntil;
      const bar = el(canMark() ? 'button' : 'span', {
        class: 'g-bar ' + (STATE_CLASS[s.state] || '') + (s.overdue ? ' overdue' : '') + (late ? ' past-order' : ''),
        type: canMark() ? 'button' : null,
        style: `left:${left}%;width:${width}%`, title: title + (late ? '\nОтвет по плану позже окончания распоряжения' : ''),
      }, [daysMark(s)]);
      if (canMark()) bar.addEventListener('click', () => editSending(s));
      track.appendChild(bar);
      if (s.release_id) {
        const sq = el('button', { type: 'button', class: 'g-rel', style: `left:${left}%`,
          title: 'Открыть выпуск' + (s.release_label ? ': ' + s.release_label : ''), 'aria-label': 'Открыть выпуск' });
        sq.addEventListener('click', async (e) => {
          e.stopPropagation();
          await openRelease(s.release_id);
          state.showView('releases');
        });
        track.appendChild(sq);
      }
      if (s.due && s.state === 'waiting') {
        track.appendChild(el('span', { class: 'g-due' + (s.overdue ? ' overdue' : ''), style: `left:${pct(ms(s.due), range)}%`,
          title: `${code}: ответ по плану ${fmtDate(s.due)}` }));
      }
    }
    for (const e of (code === EVENTS_ROW ? free : events.filter((x) => x.org_code === code))) {
      const kind = (terms.data.event_kinds || {})[e.kind] || 'событие';
      // handed to the customer: a square, set apart from the other events (01.12); it opens its release
      const cust = e.kind === 'customer';
      const dot = el('button', { type: 'button', class: cust ? 'g-fact' : 'g-event ev-' + e.kind, style: `left:${pct(ms(e.event_date), range)}%`,
        title: `${fmtDate(e.event_date)} · ${kind}${e.org_code ? ' · ' + e.org_code : ''}\n${e.text}` + (cust && e.release_id ? '\nОткрыть выпуск' : ''),
        'aria-label': e.text });
      dot.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (cust && e.release_id) { await openRelease(e.release_id); state.showView('releases'); return; }
        if (e.virtual) { if (e.doc) window.open(fileHref(e.doc), '_blank', 'noopener'); return; }
        if (terms.data.can_events) editEvent(e);
      });
      track.appendChild(dot);
    }
    wrap.appendChild(el('div', { class: 'g-grid' }, [el('div', { class: 'g-label' + (code === EVENTS_ROW ? ' ev-label' : '') },
      [el('b', { text: code === EVENTS_ROW ? 'События' : code })]), track]));
  }
  return el('div', { class: 'term-scroll' }, [wrap]);
}

const EVENTS_ROW = '__events__';

// ------------------------------------------------------------- events (30.11)

function editEvent(e = null) {
  const m = modal(e ? 'Событие' : 'Новое событие');
  const projects = terms.data.projects || [];
  const proj = el('select', { disabled: !!e }, projects.map((p) => el('option', { value: JSON.stringify([p.project_type || null, p.project_name]),
    text: [p.project_type, p.project_name].filter(Boolean).join(' · ') })));
  if (e) proj.value = JSON.stringify([e.project_type || null, e.project_name]);
  else if (terms.project) { const p = projects.find((x) => x.project_name === terms.project); if (p) proj.value = JSON.stringify([p.project_type || null, p.project_name]); }
  const when = dateField(e ? e.event_date : new Date().toISOString().slice(0, 10));
  const kind = el('select', {}, Object.entries(terms.data.event_kinds || {}).map(([k, v]) => el('option', { value: k, text: v })));
  kind.value = e ? e.kind : 'meeting';
  const org = el('select', {}, [el('option', { value: '', text: '— проект в целом —' }),
    ...terms.data.committees.map((c) => el('option', { value: c.code, text: c.code }))]);
  org.value = e && e.org_code ? e.org_code : '';
  const text = el('input', { type: 'text', value: e ? e.text : '', placeholder: 'Например: совещание в КРТИ по трамваю', maxlength: '500' });
  const err = el('span', { class: 'sub' });
  m.body.append(el('div', { class: 'form-grid' }, [
    field('Проект', proj), field('Дата', when), field('Что', kind), field('Комитет', org, 'на плане — в строке комитета'),
    el('div', { class: 'field wide' }, [field('Описание', text)]),
  ]));
  const save = el('button', { class: 'primary', type: 'button' }, [el('span', { class: 'mdi mdi-content-save-outline' }), 'Сохранить']);
  const del = e ? el('button', { class: 'danger', type: 'button' }, [el('span', { class: 'mdi mdi-delete-outline' }), 'Удалить']) : null;
  m.body.append(el('div', { class: 'modal-foot' }, [del, err, el('span', { class: 'spacer' }), save]));
  save.addEventListener('click', async () => {
    try {
      const [ptype, pname] = JSON.parse(proj.value || '[null,""]');
      const body = { project_type: ptype, project_name: pname, event_date: when.value, kind: kind.value, org_code: org.value || null, text: text.value };
      await api(e ? '/api/events/' + e.id : '/api/events', { method: e ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (x) { err.textContent = 'Ошибка: ' + x.message; return; }
    m.back.remove();
    window.showTerms();
  });
  if (del) del.addEventListener('click', async () => {
    if (!confirm('Удалить событие?')) return;
    try { await api('/api/events/' + e.id, { method: 'DELETE' }); } catch (x) { err.textContent = 'Ошибка: ' + x.message; return; }
    m.back.remove();
    window.showTerms();
  });
  text.focus();
}

// The journal: one list per project, newest first — events, what was sent, what came (30.11)
function renderJournal(box, list, events) {
  const keyOf = (x) => (x.project_type || '') + '|' + x.project_name;
  const projects = new Map();
  const add = (k, label, entry) => {
    if (!projects.has(k)) projects.set(k, { label, entries: [] });
    projects.get(k).entries.push(entry);
  };
  for (const e of events) {
    add(keyOf(e), projectLabel(e), { date: e.event_date, kind: 'event', e });
  }
  // what was sent: one line per release (or per day of a hand-made sending)
  const sent = new Map();
  for (const s of list) {
    const k = keyOf(s) + '#' + (s.release_id || s.sent_at.slice(0, 10)) + '#' + (s.stage || '');
    if (!sent.has(k)) sent.set(k, { s, orgs: [], apps: new Set() });
    sent.get(k).orgs.push(s.org_code);
    if (s.application_no) sent.get(k).apps.add(s.application_no);
  }
  for (const { s, orgs, apps } of sent.values()) {
    add(keyOf(s), projectLabel(s), { date: s.sent_at.slice(0, 10), kind: 'sent', s, orgs, apps: [...apps] });
  }
  // what came: the letters of these projects from «Письма»
  const q = terms.query.trim().toLowerCase();
  const archived = new Set(terms.data.archived || []);
  for (const d of (typeof state !== 'undefined' && state.docs) || []) {
    const k = (d.project_type || '') + '|' + d.project_name;
    if (!d.project_name || archived.has((d.project_type ? d.project_type + ' - ' : '') + d.project_name)) continue;
    if (d.decision_id === 'application') continue;
    if (terms.project && d.project_name !== terms.project) continue;
    if (q && !(d.project_name + ' ' + (d.project_type || '')).toLowerCase().includes(q)) continue;
    add(k, [d.project_type, d.project_name].filter(Boolean).join(' · '),
      { date: (d.doc_date || d.mtime || '').slice(0, 10), kind: 'letter', d });
  }
  if (!projects.size) {
    box.appendChild(el('div', { class: 'empty-state' }, [el('strong', { text: 'Записей нет' }),
      terms.data.can_events ? 'Добавьте событие кнопкой «Событие».' : '']));
    return;
  }
  const kinds = terms.data.event_kinds || {};
  for (const [, p] of [...projects.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label, 'ru'))) {
    const rows = p.entries.sort((a, b) => b.date.localeCompare(a.date));
    const tbody = el('tbody');
    for (const r of rows) {
      let icon, what, extra = null;
      if (r.kind === 'event') {
        icon = r.e.kind === 'customer' ? 'mdi-square' : r.e.kind === 'request' ? 'mdi-send-circle-outline' : 'mdi-rhombus';
        what = r.e.kind === 'request'
          ? [el('b', { text: 'Ушло: запрос' + (r.e.org_code ? ' · ' + r.e.org_code : '') + ' ' }),
            el('a', { href: fileHref(r.e.doc), target: '_blank', rel: 'noopener', text: r.e.text })]
          : [el('b', { text: (kinds[r.e.kind] || 'событие') + (r.e.org_code ? ' · ' + r.e.org_code : '') }), ' ' + r.e.text];
        // the remarks whose note refers to this event: «по замечаниям: КТ п. 1, 3» (30.11)
        const bySheet = new Map();
        for (const x of r.e.remarks || []) {
          if (!bySheet.has(x.sheet_id)) bySheet.set(x.sheet_id, { org: x.org_code, pos: [] });
          bySheet.get(x.sheet_id).pos.push(x.pos);
        }
        if (bySheet.size) {
          what.push(el('span', { class: 'sub' }, [' · по замечаниям: ', ...[...bySheet].flatMap(([sid, v], i) => [i ? '; ' : '',
            el('a', { href: '/remarks?id=' + sid, target: '_blank', rel: 'noopener',
              text: `${v.org || 'лист'} п. ${v.pos.sort((a, b) => a - b).join(', ')}` })])]));
        }
        if (r.e.kind === 'customer' && r.e.release_id) {
          extra = el('button', { type: 'button', class: 'icon-btn', title: 'Открыть выпуск', 'aria-label': 'Открыть выпуск' }, [el('span', { class: 'mdi mdi-package-variant-closed' })]);
          extra.addEventListener('click', async () => { await openRelease(r.e.release_id); state.showView('releases'); });
        } else if (terms.data.can_events && !r.e.virtual) {
          extra = el('button', { type: 'button', class: 'icon-btn', title: 'Изменить событие', 'aria-label': 'Изменить событие' }, [el('span', { class: 'mdi mdi-pencil-outline' })]);
          extra.addEventListener('click', () => editEvent(r.e));
        }
      } else if (r.kind === 'sent') {
        icon = 'mdi-send-outline';
        what = [el('b', { text: 'Отправлено' + (r.s.stage ? ` (этап ${r.s.stage})` : '') + ': ' }), r.orgs.join(', '),
          r.apps && r.apps.length ? el('span', { class: 'sub', text: ' · заявление № ' + r.apps.join(', ') }) : null];
        if (r.s.release_id) {
          extra = el('button', { type: 'button', class: 'icon-btn', title: 'Открыть выпуск', 'aria-label': 'Открыть выпуск' }, [el('span', { class: 'mdi mdi-package-variant-closed' })]);
          extra.addEventListener('click', async () => { await openRelease(r.s.release_id); state.showView('releases'); });
        }
      } else {
        icon = 'mdi-email-outline';
        what = [el('b', { text: 'Пришло: ' + (r.d.org_code || '—') + ' · ' + (r.d.decision_label || '') + ' ' }),
          el('a', { href: named('/file/' + r.d.id, r.d.file_name), target: '_blank', rel: 'noopener', text: r.d.file_name })];
      }
      tbody.appendChild(el('tr', { class: 'jr-' + r.kind }, [
        el('td', { class: 'nowrap jr-date', text: fmtDate(r.date) }),
        el('td', { class: 'jr-icon' }, [el('span', { class: 'mdi ' + icon })]),
        el('td', {}, what),
        el('td', { class: 'act' }, extra ? [extra] : []),
      ]));
    }
    box.appendChild(el('section', { class: 'term-block' }, [
      el('div', { class: 'term-title' }, [el('b', { text: p.label }), el('span', { class: 'sub', text: `${rows.length} ${plural(rows.length, 'запись', 'записи', 'записей')}` })]),
      el('table', { class: 'rel-table journal' }, [tbody])]));
  }
}

const CUSTOMER = 'Заказчик';

function ganttLegend() {
  return el('div', { class: 'g-legend' }, [
    el('span', {}, [el('i', { class: 'g-sw positive' }), 'согласовано']),
    el('span', {}, [el('i', { class: 'g-sw negative' }), 'отказ']),
    el('span', {}, [el('i', { class: 'g-sw waiting' }), 'ждём']),
    el('span', {}, [el('i', { class: 'g-sw overdue' }), 'просрочено']),
    el('span', {}, [el('i', { class: 'g-sw neutral' }), 'нет ответа, отправлено повторно']),
    el('span', {}, [el('i', { class: 'g-due-sw' }), 'ответ по плану']),
    el('span', {}, [el('i', { class: 'g-today-sw' }), 'сегодня']),
    el('span', {}, [el('i', { class: 'g-fact-sw' }), 'передано Заказчику']),
    el('span', {}, [el('i', { class: 'g-event-sw' }), 'событие']),
    el('span', {}, [el('i', { class: 'g-rel-sw' }), 'выпуск']),
    el('span', { class: 'sub', text: 'подчёркнутое число — открыть ответ' }),
    el('span', {}, [el('i', { class: 'g-order-sw' }), el('i', { class: 'g-order-after-sw' }), 'после конца распоряжения']),
    el('span', { class: 'sub', text: 'число на полосе — дней' }),
  ]);
}

// the latest round of a committee decides the block summary
function isLast(s, items) {
  return !items.some((o) => o.org_code === s.org_code && o.round > s.round);
}

// ------------------------------------------------------------ editing

function field(label, input, hint) {
  return el('label', { class: 'field' }, [el('span', { class: 'k', text: label }), input,
    hint ? el('span', { class: 'sub', text: hint }) : null]);
}

function dateInput(v) { return dateField((v || '').slice(0, 10)); }

async function editSending(s) {
  const m = modal(`${s.org_code} · ${s.project_name}${s.stage ? ' · этап ' + s.stage : ''} · круг ${s.round}`);
  const status = el('select', {}, [el('option', { value: '', text: 'автоматически (' + (s.answer ? s.answer.decision_label || 'по ответу' : 'ждём') + ')' }),
    ...Object.entries(terms.data.statuses).map(([k, v]) => el('option', { value: k, text: v }))]);
  status.value = s.status || '';
  const sent = dateInput(s.sent_at);
  const due = dateInput(s.due);
  const answered = dateInput(s.answer_date);
  const appNo = el('input', { type: 'text', value: s.application_no || '' });
  const note = el('input', { type: 'text', value: s.note || '' });
  const answer = el('select', {}, [el('option', { value: 'auto', text: 'Найти автоматически' }),
    el('option', { value: 'none', text: 'Нет ответа (отвязать)' })]);
  answer.value = s.answer_mode === 'none' ? 'none' : 'auto';
  const sheetOf = s.answer && (terms.data.remarks || {})[String(s.answer.id)];
  if (sheetOf) m.body.append(el('p', { class: 'hint' }, ['Ответы на замечания: ', remarksLink(sheetOf)]));
  m.body.append(el('p', { class: 'hint', text: s.answer
    ? `Ответ: ${s.answer.file_name} от ${fmtDate(s.answer.date)}` + (s.answer_auto ? ' — найден автоматически.' : ' — привязан вручную.')
    : 'Ответ не найден.' }));
  m.body.append(el('div', { class: 'form-grid' }, [
    field('Статус', status), field('Ответ', answer),
    field('Дата отправки', sent), field('Ответ по плану', due, `по умолчанию +${terms.data.default_days} дней`),
    field('Дата ответа', answered, 'пусто — дата документа'), field('№ заявления', appNo),
    el('div', { class: 'field wide' }, [field('Примечание', note)]),
  ]));
  // candidates: documents of this committee for the project
  api(`/api/admin/sendings/${s.id}/candidates`).then((c) => {
    for (const d of c.candidates) {
      answer.appendChild(el('option', { value: 'doc:' + d.id,
        text: `${fmtDate(d.date)} · ${d.file_name}` + (d.stage ? ` · этап ${d.stage}` : '') }));
    }
    if (s.answer_mode === 'manual' && s.answer_doc_id) answer.value = 'doc:' + s.answer_doc_id;
  }).catch(() => {});
  const save = el('button', { class: 'primary', type: 'button' }, [el('span', { class: 'mdi mdi-content-save-outline' }), 'Сохранить']);
  const del = el('button', { class: 'danger', type: 'button' }, [el('span', { class: 'mdi mdi-delete-outline' }), 'Удалить отправку']);
  const err = el('span', { class: 'sub' });
  m.body.append(el('div', { class: 'modal-foot' }, [del, err, el('span', { class: 'spacer' }), save]));
  save.addEventListener('click', async () => {
    const a = answer.value;
    try {
      await api('/api/admin/sendings/' + s.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: status.value || null, sent_at: sent.value, due: due.value || null, answer_date: answered.value || null,
          application_no: appNo.value.trim() || null, note: note.value.trim() || null,
          answer_mode: a === 'auto' ? null : a === 'none' ? 'none' : 'manual',
          answer_doc_id: a.startsWith('doc:') ? Number(a.slice(4)) : null,
        }),
      });
    } catch (e) { err.textContent = 'Ошибка: ' + e.message; return; }
    m.back.remove();
    afterChange();
  });
  del.addEventListener('click', async () => {
    if (!confirm(`Удалить отправку в ${s.org_code} от ${fmtDate(s.sent_at)}?`)) return;
    await api('/api/admin/sendings/' + s.id, { method: 'DELETE' });
    m.back.remove();
    afterChange();
  });
}

function addSending(preset = {}) {
  const m = modal('Добавить отправку');
  const proj = el('select', {}, terms.data.projects.map((p) =>
    el('option', { value: JSON.stringify([p.project_type, p.project_name]), text: projectLabel(p) })));
  if (preset.project_name) proj.value = JSON.stringify([preset.project_type || null, preset.project_name]);
  else if (terms.project) {
    const p = terms.data.projects.find((x) => x.project_name === terms.project);
    if (p) proj.value = JSON.stringify([p.project_type, p.project_name]);
  }
  const stage = el('input', { type: 'text', value: preset.stage || '', placeholder: 'нет', style: 'width:80px' });
  const sent = dateInput(new Date().toISOString());
  const due = dateInput('');
  const appNo = el('input', { type: 'text' });
  const note = el('input', { type: 'text', placeholder: 'например: бумагой, письмом' });
  const chosen = new Set();
  const orgs = el('div', { class: 'org-pick' });
  for (const c of [...terms.data.committees].sort((a, b) => b.active - a.active)) {
    const box = el('input', { type: 'checkbox' });
    box.addEventListener('change', () => { if (box.checked) chosen.add(c.code); else chosen.delete(c.code); });
    orgs.appendChild(el('label', { class: 'org-opt' + (c.active ? '' : ' off'), title: c.name }, [box, c.code]));
  }
  m.body.append(el('p', { class: 'hint', text: 'Для отправок без выпуска (бумагой, письмом, через портал без среза). На каждый отмеченный комитет — своя отправка; ответ найдётся автоматически.' }));
  m.body.append(el('div', { class: 'form-grid' }, [
    field('Проект', proj), field('Этап', stage),
    field('Дата отправки', sent), field('Ответ по плану', due, 'пусто — по сроку организации (у Заказчика — без срока)'),
    field('№ заявления', appNo), field('Примечание', note),
    el('div', { class: 'field wide' }, [el('span', { class: 'k', text: 'Кому' }), orgs]),
  ]));
  const save = el('button', { class: 'primary', type: 'button' }, [el('span', { class: 'mdi mdi-plus' }), 'Добавить']);
  const err = el('span', { class: 'sub' });
  m.body.append(el('div', { class: 'modal-foot' }, [err, el('span', { class: 'spacer' }), save]));
  save.addEventListener('click', async () => {
    const [ptype, pname] = JSON.parse(proj.value || '[null,""]');
    try {
      await api('/api/admin/sendings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_type: ptype, project_name: pname, stage: stage.value.trim() || null,
          sent_at: sent.value, due: due.value || null, application_no: appNo.value.trim() || null,
          note: note.value.trim() || null, org_codes: [...chosen] }),
      });
    } catch (e) { err.textContent = 'Ошибка: ' + e.message; return; }
    m.back.remove();
    afterChange();
  });
}

function afterChange() {
  if (state.view === 'terms') window.showTerms();
  else if (rel.current) openRelease(rel.current.release.id);
}

// sendings of one release — a block in its card
window.releaseSendings = async function releaseSendings(r, box) {
  let data;
  try { data = await api(`/api/releases/${r.id}/sendings`); } catch (e) { return; }
  if (!terms.data) { try { terms.data = withRequests(await api('/api/sendings')); } catch (e) { return; } }
  if (!data.sendings.length) return;
  const wrap = el('div', { class: 'rel-sendings' }, [el('span', { class: 'k', text: 'Отправки' }),
    ...data.sendings.map(pillFor)]);
  box.appendChild(wrap);
};

// one-line sending: «КГА  ждём · 5 дн. · план 03.12»
function pillFor(s) {
  const tail = s.state === 'waiting'
    ? `${s.days} дн. · ${s.overdue ? 'просрочено, ' : ''}план ${shortDate(s.due)}`
    : s.state === 'unanswered' ? `${s.days} дн. до повторной` : `${shortDate(s.answered_at)} · ${s.days} дн.`;
  const node = el(canMark() ? 'button' : 'span', {
    class: 'pill ' + (STATE_CLASS[s.state] || '') + (s.overdue ? ' overdue' : ''), type: canMark() ? 'button' : null,
    title: `Отправлено ${fmtDate(s.sent_at)}` + (s.answer ? `\nОтвет: ${s.answer.file_name}` : ''),
  }, [el('b', { text: s.org_code }), el('span', { class: 'pill-state', text: SHORT_STATE[s.state] || s.state_label }), el('span', { class: 'sub', text: tail })]);
  if (canMark()) node.addEventListener('click', () => editSending(s));
  return node;
}

$('terms-new').addEventListener('click', () => addSending());
$('terms-event').addEventListener('click', () => editEvent());
for (const b of document.querySelectorAll('#terms-mode button')) {
  b.setAttribute('aria-pressed', b.dataset.mode === terms.mode ? 'true' : 'false');
  b.addEventListener('click', () => {
    terms.mode = b.dataset.mode;
    writeStore('graddok.termsMode', terms.mode);
    for (const o of document.querySelectorAll('#terms-mode button')) o.setAttribute('aria-pressed', o === b ? 'true' : 'false');
    renderTerms();
  });
}
$('terms-project').addEventListener('change', (e) => { terms.project = e.target.value; renderTerms(); });
$('terms-search').addEventListener('input', (e) => { terms.query = e.target.value; renderTerms(); });
