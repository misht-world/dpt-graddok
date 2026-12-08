'use strict';
// «Замечания» tab: sheets of answers to committee remarks; ticks → summary table / chronology.
// Relies on app.js (el, $, fmtDate) and releases.js (api).

const rmList = { picked: new Set() };

const WORK = 'Рабочие замечания';
// an uploaded letter without a project: the «Рабочие замечания» group, first in the list, kept 30 days (08.12)
const projectKey = (s) => (s.own && !s.doc.project_name) ? WORK
  : [s.doc.project_type, s.doc.project_name].filter(Boolean).join(' · ') || '— без проекта';
const lettersWord = (n) => `${n} ${n === 1 ? 'лист' : n < 5 ? 'листа' : 'листов'}`;
const sheetName = (s) => s.title || s.doc.file_name || 'лист ' + s.sheet_id;
// the letter itself: from the catalog, or the uploaded PDF kept with the sheet
const letterHref = (s) => s.own ? '/remarks/' + s.sheet_id + '/letter/' + encodeURIComponent(s.doc.file_name || 'письмо.pdf')
  : named('/file/' + s.doc.id, s.doc.file_name);

// «Загрузить письмо» (08.12): a PDF of one's own; it lives in «Замечания» only
function uploadLetter(data) {
  const file = el('input', { type: 'file', accept: '.pdf,application/pdf' });
  const title = el('input', { type: 'text', maxlength: '200', placeholder: 'например, «КТ — только по трассе»', style: 'width:100%' });
  const project = el('select', {}, [el('option', { value: '', text: `— без проекта (${WORK}, хранятся ${data.work_days} дней)` }),
    ...data.projects.map((p) => el('option', { value: p.project_key, text: [p.project_type, p.project_name].filter(Boolean).join(' · ') }))]);
  const org = el('select', {}, [el('option', { value: '', text: '— не указан' }),
    ...data.committees.map((c) => el('option', { value: c.code, text: c.code + (c.name && c.name !== c.code ? ' — ' + c.name : '') }))]);
  const warn = el('div', { class: 'rm-warn' });
  const sync = () => {
    warn.textContent = project.value ? 'Лист будет только в «Замечаниях»: в «Письма», «Сроки» и на план-график он не попадает.'
      : `Без проекта лист попадёт в «${WORK}» и будет удалён через ${data.work_days} дней вместе с ответами. `
        + 'Чтобы сохранить его, укажите проект — сейчас или позже в самом листе.';
  };
  project.addEventListener('change', sync);
  file.addEventListener('change', () => {
    if (file.files[0] && !title.value.trim()) title.value = file.files[0].name.replace(/\.pdf$/i, '');
  });
  sync();
  const ok = el('button', { type: 'button', class: 'primary', text: 'Загрузить и разобрать' });
  const cancel = el('button', { type: 'button', text: 'Отмена' });
  const dlg = el('dialog', { class: 'rm-dialog rm-upload' }, [
    el('h3', { text: 'Загрузить письмо с замечаниями' }),
    el('label', {}, ['Файл (только PDF)', file]), el('label', {}, ['Название листа', title]),
    el('label', {}, ['Проект (по желанию)', project]), el('label', {}, ['Комитет (по желанию)', org]),
    warn, el('div', { class: 'rm-dialog-btns' }, [cancel, ok])]);
  document.body.append(dlg);
  cancel.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  ok.addEventListener('click', async () => {
    const f = file.files[0];
    if (!f) { alert('Выберите PDF'); return; }
    if (!/\.pdf$/i.test(f.name)) { alert('Только PDF'); return; }
    const fd = new FormData();
    fd.append('file', f);
    fd.append('title', title.value.trim());
    fd.append('project_key', project.value);
    fd.append('org_code', org.value);
    ok.disabled = true;
    ok.textContent = 'Разбираю…';
    try {
      const r = await api('/api/remarks/upload', { method: 'POST', body: fd });
      if (!r.text_ok) alert('В письме нет текста (скан) — пункты внесите вручную.');
      location.href = '/remarks?id=' + r.id;
    } catch (err) { alert(err.message); ok.disabled = false; ok.textContent = 'Загрузить и разобрать'; }
  });
  dlg.showModal();
}

window.showRemarks = async function showRemarks() {
  const box = $('remarks');
  box.textContent = '';
  let data;
  try { data = await api('/api/remarks'); } catch (err) {
    box.appendChild(el('div', { class: 'empty-state', text: 'Ошибка: ' + err.message }));
    return;
  }
  const upload = el('button', { type: 'button' }, [el('span', { class: 'mdi mdi-file-upload-outline' }), 'Загрузить письмо']);
  upload.title = 'Свой PDF с замечаниями: разобрать на пункты и ответить. Лист будет только в «Замечаниях».';
  upload.addEventListener('click', () => uploadLetter(data));
  if (!data.sheets.length) {
    box.append(el('div', { class: 'rm-listbar' }, [upload]), el('div', { class: 'empty-state' }, [el('strong', { text: 'Листов пока нет' }),
      'В «Письмах» нажмите на метку «Замечания» или «Отказ» у письма — или загрузите своё письмо.']));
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
  const bar = el('div', { class: 'rm-listbar' }, [go, words, withNotes, withLast, dups, data.can_delete ? del : null, upload, note]);
  const ids = () => [...rmList.picked].join(',');
  // the ticked sheets of one project: only then the duplicates make sense
  const oneProject = () => new Set([...rmList.picked].map((id) => projectKey(byId.get(id)))).size === 1;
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
    const names = list.map((s) => '• ' + sheetName(s)).join('\n');
    if (!confirm(`Удалить разбор замечаний целиком (${list.length})?\n${names}\n\n`
      + 'Ответы, примечания, дела и картинки этих листов будут удалены безвозвратно. Сами письма в каталоге останутся — их можно разобрать заново.')) return;
    del.disabled = true;
    const failed = [];
    for (const s of list) {
      try { await api('/api/remarks/' + s.sheet_id, { method: 'DELETE' }); rmList.picked.delete(s.sheet_id); }
      catch (err) { failed.push(sheetName(s) + ': ' + err.message); }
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
    const pk = projectKey(s), ok = s.doc.org_code || '— не определён';
    if (!tree.has(pk)) tree.set(pk, new Map());
    if (!tree.get(pk).has(ok)) tree.get(pk).set(ok, []);
    tree.get(pk).get(ok).push(s);
  }
  // «учтено / к выполнению из всего»: 0/2 из 3
  const sum = (list, k) => list.reduce((a, x) => a + (x[k] || 0), 0);
  const ratio = (done, todo, total) => `${done}/${todo} из ${total}`;
  const count = (list) => `${lettersWord(list.length)} · ответы ${ratio(sum(list, 'done'), sum(list, 'todo'), sum(list, 'total'))}`;
  const tbody = el('tbody');
  const order = [...tree.keys()].sort((a, b) => (b === WORK) - (a === WORK) || a.localeCompare(b, 'ru'));
  for (const pk of order) {
    const orgs = tree.get(pk);
    const work = pk === WORK;
    tbody.appendChild(el('tr', { class: 'rm-group' + (work ? ' rm-work' : '') }, [el('td', { colspan: '6' }, [
      el('b', { text: pk }), el('span', { class: 'sub', text: '  ' + count([...orgs.values()].flat()) }),
      work ? el('div', { class: 'rm-warn', text: `Свои письма без проекта хранятся ${data.work_days} дней с загрузки и удаляются вместе с ответами. `
        + 'Чтобы сохранить лист, укажите в нём проект.' }) : null])]));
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
      const file = el('a', { href: '/remarks?id=' + s.sheet_id, class: 'fname', text: sheetName(s), title: 'Открыть лист ответов' });
      const subs = [];
      if (s.title && d.file_name) subs.push(d.file_name);
      if (s.own) subs.push('своё письмо — только в «Замечаниях»');
      else if (!s.main) subs.push('ещё один лист этого письма');
      if (s.expires_at) subs.push('удалится ' + fmtDate(s.expires_at));
      if (!s.text_ok) subs.push('скан — пункты вносятся вручную');
      const tr = el('tr', { class: 'rm-row-link', title: 'Открыть лист ответов' }, [
        el('td', { class: 'pick' }, [tick]),
        el('td', { class: 'act' }, [el('div', { class: 'actions' }, [
          el('a', { class: 'btn icon-btn', href: '/remarks?id=' + s.sheet_id, title: 'Открыть лист ответов', 'aria-label': 'Открыть лист ответов' },
            [el('span', { class: 'mdi mdi-folder-open-outline' })]),
          el('a', { class: 'btn icon-btn', href: letterHref(s), target: '_blank', rel: 'noopener',
            title: 'Открыть письмо (PDF)', 'aria-label': 'Открыть письмо' }, [el('span', { class: 'mdi mdi-file-pdf-box' })])])]),
        el('td', {}, [file, subs.length ? el('div', { class: 'sub', text: subs.join(' · ') }) : null]),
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
    el('thead', {}, [el('tr', {}, ['', '', 'Лист', 'Этап', 'Дата', 'Ответы'].map((t) => el('th', { class: 'plain', text: t })))]),
    tbody]));
  refresh();
};
