'use strict';
// «Замечания» tab: sheets of answers to committee remarks; ticks → summary table / chronology.
// Relies on app.js (el, $, fmtDate) and releases.js (api).

const rmList = { picked: new Set() };

const projectKey = (d) => [d.project_type, d.project_name].filter(Boolean).join(' · ') || '— без проекта';
const lettersWord = (n) => `${n} ${n === 1 ? 'письмо' : n < 5 ? 'письма' : 'писем'}`;

window.showRemarks = async function showRemarks() {
  const box = $('remarks');
  box.textContent = '';
  let data;
  try { data = await api('/api/remarks'); } catch (err) {
    box.appendChild(el('div', { class: 'empty-state', text: 'Ошибка: ' + err.message }));
    return;
  }
  if (!data.sheets.length) {
    box.appendChild(el('div', { class: 'empty-state' }, [el('strong', { text: 'Листов пока нет' }),
      data.can_edit ? 'В «Письмах» нажмите на метку «Замечания» или «Отказ» у письма.' : '']));
    return;
  }
  const known = new Set(data.sheets.map((s) => s.sheet_id));
  for (const id of [...rmList.picked]) if (!known.has(id)) rmList.picked.delete(id);

  const byId = new Map(data.sheets.map((s) => [s.sheet_id, s]));
  const go = el('button', { type: 'button', class: 'primary' }, [el('span', { class: 'mdi mdi-table-merge-cells' }), 'Сводная таблица']);
  const words = el('button', { type: 'button' }, [el('span', { class: 'mdi mdi-file-word-outline' }), el('span', { text: 'Скачать Word' })]);
  const withNotes = el('button', { type: 'button', class: 'linkish', text: 'с примечаниями' });
  const withLast = el('button', { type: 'button', class: 'linkish', text: 'с последними примечаниями',
    title: 'В «Примечании» только последняя запись каждого замечания' });
  const dups = el('button', { type: 'button' }, [el('span', { class: 'mdi mdi-content-duplicate' }), 'Найти дубли']);
  const note = el('span', { class: 'sub' });
  // deleting whole sheets: the admin only, the ticked ones, with a confirmation (01.12)
  const del = el('button', { type: 'button', class: 'danger' }, [el('span', { class: 'mdi mdi-delete-outline' }), el('span', { text: 'Удалить разбор' })]);
  const bar = el('div', { class: 'rm-listbar' }, [go, words, withNotes, withLast, data.can_edit ? dups : null, data.can_delete ? del : null, note]);
  const ids = () => [...rmList.picked].join(',');
  // the ticked sheets of one project: only then the duplicates make sense
  const oneProject = () => new Set([...rmList.picked].map((id) => projectKey(byId.get(id).doc))).size === 1;
  const refresh = () => {
    const n = rmList.picked.size;
    go.disabled = n < 2;
    words.disabled = withNotes.disabled = withLast.disabled = n < 1;
    words.lastChild.textContent = n ? `Скачать Word (${n})` : 'Скачать Word';
    dups.disabled = n < 2 || !oneProject();
    del.disabled = n < 1;
    del.lastChild.textContent = n ? `Удалить разбор (${n})` : 'Удалить разбор';
    dups.title = n >= 2 && !oneProject() ? 'Дубли ищутся в листах одного проекта' : 'Похожие пункты (от 90 %): пустые ответы, примечания и статус «в работе» — из заполненных';
    note.textContent = n < 1 ? 'Отметьте листы: два и больше — сводная таблица (один комитет в разное время — хронология); Word — каждый лист отдельным файлом.'
      : `Отмечено: ${n}`;
  };
  go.addEventListener('click', () => window.open('/remarks-summary?ids=' + ids(), '_blank', 'noopener'));
  // several sheets: without the notes by default (27.11), with them — the link next to it
  words.addEventListener('click', () => { location.href = '/remarks-words?notes=0&ids=' + ids(); });
  withNotes.addEventListener('click', () => { location.href = '/remarks-words?notes=1&ids=' + ids(); });
  withLast.addEventListener('click', () => { location.href = '/remarks-words?notes=2&ids=' + ids(); });
  del.addEventListener('click', async () => {
    const list = [...rmList.picked].map((id) => byId.get(id)).filter(Boolean);
    if (!list.length) return;
    const names = list.map((s) => '• ' + s.doc.file_name).join('\n');
    if (!confirm(`Удалить разбор замечаний целиком (${list.length})?\n${names}\n\n`
      + 'Ответы, примечания, дела и картинки этих листов будут удалены безвозвратно. Сами письма в каталоге останутся — их можно разобрать заново.')) return;
    del.disabled = true;
    const failed = [];
    for (const s of list) {
      try { await api('/api/remarks/' + s.sheet_id, { method: 'DELETE' }); rmList.picked.delete(s.sheet_id); }
      catch (err) { failed.push(s.doc.file_name + ': ' + err.message); }
    }
    if (failed.length) alert('Не удалены:\n' + failed.join('\n'));
    window.showRemarks();
  });
  dups.addEventListener('click', async () => {
    if (!confirm('Найти похожие пункты в отмеченных листах и заполнить пустые ответы и примечания из заполненных?\nСтатус «в работе» получает статус дубля. Заполненное не меняется.')) return;
    dups.disabled = true;
    try {
      const r = await api('/api/remarks/fill-duplicates', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...rmList.picked] }) });
      alert(r.filled ? `Заполнено полей: ${r.filled} (листов: ${r.sheets}). Проверьте их в листах.` : 'Нечего заполнять: дублей с пустыми полями нет.');
      window.showRemarks();
    } catch (err) { alert(err.message); dups.disabled = false; }
  });

  // projects, inside each — committees; inside a committee — newest letters first
  const tree = new Map();
  for (const s of data.sheets) {
    const pk = projectKey(s.doc), ok = s.doc.org_code || '— не определён';
    if (!tree.has(pk)) tree.set(pk, new Map());
    if (!tree.get(pk).has(ok)) tree.get(pk).set(ok, []);
    tree.get(pk).get(ok).push(s);
  }
  // «учтено / к выполнению из всего»: 0/2 из 3
  const sum = (list, k) => list.reduce((a, x) => a + (x[k] || 0), 0);
  const ratio = (done, todo, total) => `${done}/${todo} из ${total}`;
  const count = (list) => `${lettersWord(list.length)} · ответы ${ratio(sum(list, 'done'), sum(list, 'todo'), sum(list, 'total'))}`;
  const tbody = el('tbody');
  for (const pk of [...tree.keys()].sort((a, b) => a.localeCompare(b, 'ru'))) {
    const orgs = tree.get(pk);
    tbody.appendChild(el('tr', { class: 'rm-group' }, [el('td', { colspan: '6' }, [
      el('b', { text: pk }), el('span', { class: 'sub', text: '  ' + count([...orgs.values()].flat()) })])]));
    for (const ok of [...orgs.keys()].sort((a, b) => a.localeCompare(b, 'ru'))) {
    const list = orgs.get(ok);
    tbody.appendChild(el('tr', { class: 'rm-subgroup' }, [el('td', { colspan: '6' }, [
      el('b', { text: ok }), el('span', { class: 'sub', text: '  ' + count(list) })])]));
    for (const s of list) {
      const d = s.doc;
      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      const pctTodo = s.total ? Math.round(((s.todo || 0) / s.total) * 100) : 0;
      const tick = el('input', { type: 'checkbox', 'aria-label': 'Отметить лист' });
      tick.checked = rmList.picked.has(s.sheet_id);
      tick.addEventListener('change', () => { if (tick.checked) rmList.picked.add(s.sheet_id); else rmList.picked.delete(s.sheet_id); refresh(); });
      // the name and the whole row open the sheet of answers; the original letter — its own button (27.11)
      const file = el('a', { href: '/remarks?id=' + s.sheet_id, class: 'fname', text: d.file_name, title: 'Открыть лист ответов' });
      const tr = el('tr', { class: 'rm-row-link', title: 'Открыть лист ответов' }, [
        el('td', { class: 'pick' }, [tick]),
        el('td', { class: 'act' }, [el('div', { class: 'actions' }, [
          el('a', { class: 'btn icon-btn', href: '/remarks?id=' + s.sheet_id, title: 'Открыть лист ответов', 'aria-label': 'Открыть лист ответов' },
            [el('span', { class: 'mdi mdi-folder-open-outline' })]),
          el('a', { class: 'btn icon-btn', href: named('/file/' + d.id, d.file_name), target: '_blank', rel: 'noopener',
            title: 'Открыть письмо (PDF)', 'aria-label': 'Открыть письмо' }, [el('span', { class: 'mdi mdi-file-pdf-box' })])])]),
        el('td', {}, [file, s.text_ok ? null : el('div', { class: 'sub', text: 'скан — пункты вносятся вручную' })]),
        el('td', { class: 'nowrap', text: d.stage ? 'этап ' + d.stage : '' }),
        el('td', { class: 'nowrap', text: (s.letter_date ? fmtDate(s.letter_date) : '—') + (s.letter_no ? ' · № ' + s.letter_no : '') }),
        el('td', { class: 'nowrap', title: 'учтено / к выполнению из всего' }, [
          el('span', { class: 'rm-progress' }, [el('i', { style: `width:${pct}%` }), el('b', { style: `width:${pctTodo}%` })]),
          ratio(s.done, s.todo || 0, s.total)]),
      ]);
      tr.addEventListener('click', (e) => {
        if (e.target.closest('a, input, button')) return;
        location.href = '/remarks?id=' + s.sheet_id;
      });
      tbody.appendChild(tr);
    }
    }
  }
  box.append(bar, el('table', { class: 'rel-table rm-table' }, [
    el('thead', {}, [el('tr', {}, ['', '', 'Письмо', 'Этап', 'Дата', 'Ответы'].map((t) => el('th', { class: 'plain', text: t })))]),
    tbody]));
  refresh();
};
