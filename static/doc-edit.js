'use strict';
// «Исправить» a letter in the catalog (01.12): date, committee, kind, project, stage.
// The correction lives in ГРАДДОК and survives «Актуализировать»; the file on the PC stays as it is.
// Relies on app.js (el, state, render, dateField, fmtDate), releases.js (modal) and terms.js (field).

function manualOf(d) {
  try { return d.manual ? JSON.parse(d.manual) : null; } catch (e) { return null; }
}

window.docEditButton = function docEditButton(d) {
  const b = el('button', { type: 'button', class: 'btn icon-btn', title: 'Исправить: дата, комитет, вид, проект, этап' },
    [el('span', { class: 'mdi mdi-pencil-outline' }), el('span', { class: 'lbl', text: 'Исправить' })]);
  b.addEventListener('click', (e) => { e.stopPropagation(); editDocument(d); });
  return b;
};

function editDocument(d) {
  const man = manualOf(d);
  const orig = man ? man.orig : null;
  const m = modal('Исправить: ' + d.file_name);

  const date = dateField(d.doc_date || (d.mtime || '').slice(0, 10));
  const org = el('select', {}, [el('option', { value: '', text: '— не определён —' }),
    ...(state.committees || []).map((c) => el('option', { value: c.code, text: `${c.code} — ${c.name}` }))]);
  org.value = d.org_code || '';
  const kind = el('select', {}, (state.meta.decisions || []).map((x) => el('option', { value: x.id, text: x.label })));
  kind.value = d.decision_id || '';
  const proj = el('select', {}, (state.meta.projects || []).map((p) => el('option', { value: p.project_key,
    text: [p.project_type, p.project_name].filter(Boolean).join(' · ') })));
  proj.value = d.project_key || '';
  const stage = el('input', { type: 'text', value: d.stage || '', placeholder: 'например, 2', maxlength: '20' });

  // what the file name and the folder say — shown when something is corrected
  const was = (k, fmt = (v) => v || '—') => (orig && Object.prototype.hasOwnProperty.call(man.set, k) ? 'в файле: ' + fmt(orig[k]) : '');
  m.body.append(
    el('p', { class: 'hint', text: 'Правка хранится в ГРАДДОКе и не сбрасывается при «Актуализировать». Файл на ПК не меняется.' }),
    el('div', { class: 'form-grid' }, [
      field('Дата письма', date, was('doc_date', (v) => (v ? fmtDate(v) : 'дата файла'))),
      field('От кого', org, was('org_code')),
      field('Вид', kind, was('decision_label')),
      field('Проект', proj, was('project_name')),
      field('Этап', stage, was('stage')),
    ]));
  const err = el('span', { class: 'sub' });
  const save = el('button', { class: 'primary', type: 'button' }, [el('span', { class: 'mdi mdi-content-save-outline' }), 'Сохранить']);
  const cancel = el('button', { type: 'button', text: 'Отмена' });
  const reset = man ? el('button', { type: 'button', title: 'Вернуть то, что следует из имени файла и папки' },
    [el('span', { class: 'mdi mdi-restore' }), 'Как в файле']) : null;
  m.body.append(el('div', { class: 'modal-foot' }, [reset, err, el('span', { class: 'spacer' }), cancel, save]));
  cancel.addEventListener('click', () => m.back.remove());

  const send = async (payload) => {
    err.textContent = 'Сохраняю…';
    const res = await fetch(`/api/documents/${d.id}/edit`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'не удалось сохранить');
    Object.assign(d, data);
    m.back.remove();
    render();
  };
  if (reset) reset.addEventListener('click', async () => {
    try { await send({ reset: true }); } catch (e) { err.textContent = e.message; }
  });
  save.addEventListener('click', async () => {
    try {
      const payload = {};
      const iso = date.value;
      if (iso !== (d.doc_date || (d.mtime || '').slice(0, 10))) payload.doc_date = iso;
      if (org.value !== (d.org_code || '')) payload.org_code = org.value;
      if (kind.value !== (d.decision_id || '')) payload.decision_id = kind.value;
      if (proj.value !== (d.project_key || '')) payload.project_key = proj.value;
      if (stage.value.trim() !== (d.stage || '')) payload.stage = stage.value.trim();
      if (!Object.keys(payload).length) { m.back.remove(); return; }
      await send(payload);
    } catch (e) { err.textContent = e.message; }
  });
}
