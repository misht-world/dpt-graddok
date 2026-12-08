'use strict';
// Sheet of answers to the remarks of one letter: items, answers, notes, statuses, pictures; Word export.
// Saved automatically 1.5 s after a change; another person's newer save is not overwritten (409).

const sid = Number(new URLSearchParams(location.search).get('id'));
const S = { editing: false, mayEdit: false, picked: new Set(), sheet: null, doc: null, items: [], statuses: {}, canEdit: false, canDelete: false, version: null,
            dirty: false, timer: null, saving: false, lastRemark: null };
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c) n.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return n;
}
const p2 = (n) => String(n).padStart(2, '0');
function fmtDate(iso) { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; }
function parseDate(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return d.getUTCDate() === +m[1] && d.getUTCMonth() === +m[2] - 1 ? `${m[3]}-${p2(m[2])}-${p2(m[1])}` : null;
}

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  if (res.status === 401) { location.href = '/login'; throw new Error('нет входа'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.detail || 'Ошибка ' + res.status); e.status = res.status; throw e; }
  return data;
}

// ------------------------------------------------------------------ saving

function status(text, cls = '') {
  const s = $('rm-save');
  if (s) { s.textContent = text; s.className = 'sub rm-save ' + cls; }
}

function changed() {
  if (!S.canEdit) return;
  S.dirty = true;
  status('Есть несохранённые правки…');
  clearTimeout(S.timer);
  S.timer = setTimeout(save, 1500);
  renderCounts();
}

async function save() {
  if (S.saving) { clearTimeout(S.timer); S.timer = setTimeout(save, 1000); return; }   // a save is running: try after it
  if (!S.dirty) return;
  S.saving = true;
  S.dirty = false;
  status('Сохраняю…');
  const date = parseDate($('rm-date') ? $('rm-date').value : '');
  try {
    const r = await api('/api/remarks/' + sid, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: S.version, letter_no: $('rm-no') ? $('rm-no').value : S.sheet.letter_no,
        letter_date: date || S.sheet.letter_date, items: S.items, board: S.board, title: S.sheet.title || '',
        ...(S.doc.own ? { project_key: S.sheet.project_key || '', org_code: S.sheet.org_code || '' } : {}) }) });
    S.version = r.version;
    status('Сохранено ' + new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }), 'ok');
  } catch (err) {
    S.dirty = true;
    if (err.status === 409) {
      const b = $('rm-banner');
      b.hidden = false;
      b.textContent = err.message;
      status('Не сохранено', 'bad');
      S.canEdit = false;          // stop: do not overwrite someone else's work
      return;
    }
    status('Не сохранено: ' + err.message + ' — повторю', 'bad');
    clearTimeout(S.timer);
    S.timer = setTimeout(save, 5000);
  } finally {
    S.saving = false;
  }
}

window.addEventListener('beforeunload', (e) => { if (S.dirty) { save(); e.preventDefault(); e.returnValue = ''; } });

// -------------------------------------------------------------- pictures

async function uploadImage(file) {
  const fd = new FormData();
  fd.append('file', file, file.name || 'picture.png');
  return api('/api/remarks-images', { method: 'POST', body: fd });
}

async function addImages(item, key, files, rerender) {
  for (const f of files) {
    if (!/^image\//.test(f.type)) continue;
    status('Загружаю картинку…');
    try { item[key].push(await uploadImage(f)); } catch (err) { alert('Картинка не добавлена: ' + err.message); }
  }
  rerender();
  changed();
}

// a picture's width — a share of the cell: ¼, ⅓, ½ or all of it; small ones stand side by side (30.11)
const SIZES = [[0.25, '¼'], [0.33, '⅓'], [0.5, '½'], [1, 'вся']];
const sizeOf = (img) => (SIZES.find(([w]) => Math.abs(w - (Number(img.w) || 1)) < 0.02) || SIZES[3])[0];
const widthCss = (w) => (w >= 1 ? '100%' : `calc(${(w * 100).toFixed(1)}% - 6px)`);

// A picture full size on the page (04.12): a click on it while reading, «увеличить» while editing.
// A click on the picture toggles its real size; a click beside it, Esc or × closes.
function openViewer(sha) {
  document.querySelectorAll('.rm-viewer').forEach((v) => v.remove());
  const img = el('img', { src: '/remarks-image/' + sha, alt: 'картинка' });
  const close = el('button', { type: 'button', class: 'rm-viewer-x', title: 'Закрыть (Esc)', 'aria-label': 'Закрыть' }, [el('span', { class: 'mdi mdi-close' })]);
  const tab = el('a', { class: 'rm-viewer-tab', href: '/remarks-image/' + sha, target: '_blank', rel: 'noopener', title: 'Открыть в новой вкладке' },
    [el('span', { class: 'mdi mdi-open-in-new' })]);
  const v = el('div', { class: 'rm-viewer', role: 'dialog', 'aria-label': 'Картинка' }, [el('div', { class: 'rm-viewer-pic' }, [img]), close, tab]);
  const done = () => { v.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') done(); };
  v.addEventListener('click', (e) => { if (e.target === v || e.target.classList.contains('rm-viewer-pic')) done(); });
  close.addEventListener('click', done);
  img.addEventListener('click', (e) => { e.stopPropagation(); v.classList.toggle('full'); });
  document.addEventListener('keydown', onKey);
  document.body.append(v);
}

function sizeMenu(anchor, current, onPick, onRemove, sha) {
  document.querySelectorAll('.rm-size-menu').forEach((m) => m.remove());
  const menu = el('div', { class: 'rm-size-menu', role: 'menu' }, [
    sha ? (() => {
      const z = el('button', { type: 'button', title: 'Увеличить', 'aria-label': 'Увеличить' }, [el('span', { class: 'mdi mdi-magnify-plus-outline' })]);
      z.addEventListener('click', (e) => { e.stopPropagation(); menu.remove(); openViewer(sha); });
      return z;
    })() : null,
    ...SIZES.map(([w, label]) => {
      const b = el('button', { type: 'button', class: Math.abs(w - current) < 0.02 ? 'on' : '', text: label, title: w >= 1 ? 'Во всю ширину' : `${label} ширины` });
      b.addEventListener('click', (e) => { e.stopPropagation(); menu.remove(); onPick(w); });
      return b;
    }),
    (() => {
      const x = el('button', { type: 'button', title: 'Убрать картинку', 'aria-label': 'Убрать картинку' }, [el('span', { class: 'mdi mdi-delete-outline' })]);
      x.addEventListener('click', (e) => { e.stopPropagation(); menu.remove(); onRemove(); });
      return x;
    })(),
  ]);
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + window.scrollX + 'px';
  menu.style.top = r.top + window.scrollY - menu.offsetHeight - 4 + 'px';
  setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
}

function imagesBox(item, key) {
  const box = el('div', { class: 'rm-images' });
  const draw = () => {
    box.textContent = '';
    for (const [i, img] of item[key].entries()) {
      const pic = el('img', { src: '/remarks-image/' + img.sha, alt: '' });
      const wrap = el('span', { class: 'rm-img', style: `width:${widthCss(sizeOf(img))}` }, [pic]);
      if (S.canEdit) {
        // editing: a click on the picture gives its sizes and «убрать»
        wrap.title = 'Размер картинки';
        wrap.addEventListener('click', (e) => {
          e.stopPropagation();
          sizeMenu(wrap, sizeOf(img), (w) => { img.w = w; draw(); changed(); }, () => { item[key].splice(i, 1); draw(); changed(); }, img.sha);
        });
      } else {
        wrap.addEventListener('click', () => openViewer(img.sha));
        wrap.title = 'Открыть картинку';
      }
      box.append(wrap);
    }
  };
  draw();
  box.redraw = draw;
  return box;
}

// ------------------------------------------------------------------ items

function grow(t) { t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; }

function field(item, key, imgKey, placeholder) {
  const t = el('textarea', { rows: '2', placeholder: S.canEdit ? placeholder : '', readonly: !S.canEdit });
  t.value = item[key] || '';
  t.addEventListener('input', () => { item[key] = t.value; grow(t); changed(); });
  requestAnimationFrame(() => grow(t));
  if (!imgKey) return el('div', { class: 'rm-field' }, [t]);
  const pics = imagesBox(item, imgKey);
  if (S.canEdit) {
    // Ctrl+V of a screenshot, or dropping a picture file, adds it to this cell
    t.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData ? e.clipboardData.files : [])].filter((f) => /^image\//.test(f.type));
      if (files.length) { e.preventDefault(); addImages(item, imgKey, files, pics.redraw); }
    });
    t.addEventListener('dragover', (e) => e.preventDefault());
    t.addEventListener('drop', (e) => {
      const files = [...e.dataTransfer.files].filter((f) => /^image\//.test(f.type));
      if (files.length) { e.preventDefault(); addImages(item, imgKey, files, pics.redraw); }
    });
    const pick = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif', multiple: true, hidden: true });
    pick.addEventListener('change', () => { addImages(item, imgKey, [...pick.files], pics.redraw); pick.value = ''; });
    const btn = el('button', { type: 'button', class: 'linkish rm-addpic', title: 'Или вставьте картинку в поле (Ctrl+V) / перетащите файл' },
      [el('span', { class: 'mdi mdi-image-plus-outline' }), ' картинка']);
    btn.addEventListener('click', () => pick.click());
    return el('div', { class: 'rm-field' }, [t, pics, btn, pick]);
  }
  return el('div', { class: 'rm-field' }, [t, pics]);
}

// ------------------------------------------------------- note: text + pictures

// The note is written like a small document: text, a picture where the cursor is, text again.
// Kept as [{t:'text', v}, {t:'img', sha, type}] — the same order goes to Word.
function blocksFromDom(root) {
  const out = [];
  let text = '';
  const flush = () => { if (text) { out.push({ t: 'text', v: text }); text = ''; } };
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { text += n.nodeValue; continue; }
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'IMG' && n.dataset.sha) {
        flush();
        out.push({ t: 'img', sha: n.dataset.sha, type: n.dataset.type || null, w: Number(n.dataset.w) || 1 });
        continue;
      }
      if (n.tagName === 'BR') { text += '\n'; continue; }
      const block = /^(DIV|P)$/.test(n.tagName);
      if (block && (text || out.length) && !text.endsWith('\n')) text += '\n';
      walk(n);
    }
  };
  walk(root);
  flush();
  return out;
}

function inlinePicture(b) {
  const w = sizeOf(b);
  return el('img', { src: '/remarks-image/' + b.sha, 'data-sha': b.sha, 'data-type': b.type || '', 'data-w': String(w),
    alt: 'картинка', class: 'rm-inline' + (w < 1 ? ' small' : ''), style: `width:${widthCss(w)}`, contenteditable: 'false' });
}

function renderBlocks(box, blocks) {
  box.textContent = '';
  for (const b of blocks || []) {
    if (b.t === 'img') {
      box.append(inlinePicture(b));
    } else {
      box.append(document.createTextNode(b.v));
    }
  }
}

function insertAtCursor(box, node) {
  const sel = window.getSelection();
  if (sel && sel.rangeCount && box.contains(sel.getRangeAt(0).startContainer)) {
    const r = sel.getRangeAt(0);
    r.deleteContents();
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } else {
    box.append(node);
  }
}

// ------------------------------------------------- note: a feed of dated entries (30.11)
// Each entry: a date, who wrote it, text and pictures; it may refer to a project event (one meeting —
// many remarks: the event is one, the entries point to it). Word shows the whole feed with dates.

const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
const newEntry = (extra = {}) => ({ id: 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), d: todayIso(),
  by: S.user || '', blocks: [], ...extra });
const entryText = (e) => (e.blocks || []).filter((b) => b.t === 'text').map((b) => b.v).join(' ').trim();
const SHOWN_ENTRIES = 1;
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
}

function eventOf(id) { return (S.events || []).find((e) => e.id === id) || null; }
function eventLabel(ev) { return `${(S.eventKinds || {})[ev.kind] || 'событие'} ${fmtDate(ev.event_date)}`; }

// the events of this sheet's project, newest first
function projectEvents() {
  if (!S.doc.project_name) return [];
  return (S.events || []).filter((e) => e.project_name === S.doc.project_name
    && (e.project_type || '') === (S.doc.project_type || ''));
}

async function createEvent(date, text) {
  const r = await api('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project_type: S.doc.project_type, project_name: S.doc.project_name, event_date: date,
      kind: 'meeting', org_code: S.doc.org_code || null, text }) });
  const ev = { id: r.id, project_type: S.doc.project_type, project_name: S.doc.project_name, event_date: date,
    kind: 'meeting', org_code: S.doc.org_code || null, text };
  S.events = [ev, ...(S.events || [])];
  return ev;
}

// «◆ событие»: link the entry to an event of the project, or make a new meeting from it
function eventMenu(anchor, entry, redraw) {
  document.querySelectorAll('.rm-size-menu').forEach((m) => m.remove());
  const menu = el('div', { class: 'rm-size-menu rm-ev-menu', role: 'menu' });
  const add = (label, fn, cls = '') => {
    const b = el('button', { type: 'button', class: cls, text: label });
    b.addEventListener('click', async (e) => { e.stopPropagation(); menu.remove(); try { await fn(); } catch (err) { alert(err.message); } });
    menu.append(b);
  };
  if (S.canEvents) add('+ новое совещание на ' + fmtDate(entry.d || todayIso()), async () => {
    const ev = await createEvent(entry.d || todayIso(), (entryText(entry) || 'Совещание').slice(0, 200));
    entry.ev = ev.id;
    entry.d = ev.event_date;
    redraw(); changed();
  });
  for (const ev of projectEvents().slice(0, 12)) {
    add(`${eventLabel(ev)}: ${ev.text.slice(0, 50)}`, () => {
      entry.ev = ev.id;
      entry.d = ev.event_date;
      if (!entryText(entry) && !(entry.blocks || []).length) entry.blocks = [{ t: 'text', v: ev.text }];
      redraw(); changed();
    }, entry.ev === ev.id ? 'on' : '');
  }
  if (entry.ev) add('убрать связь с событием', () => { delete entry.ev; redraw(); changed(); });
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + window.scrollX + 'px';
  menu.style.top = r.bottom + window.scrollY + 4 + 'px';
  setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
}

function noteFeed(item) {
  const wrap = el('div', { class: 'rm-feed' });
  let open = false;
  const draw = () => {
    wrap.textContent = '';
    const list = item.note_entries;
    // only the latest entry is shown; the earlier ones open on a click, in reading and in editing (01.12)
    const earlier = Math.max(0, list.length - SHOWN_ENTRIES);
    const hidden = open ? 0 : earlier;
    if (earlier) {
      const more = el('button', { type: 'button', class: 'linkish rm-feed-more',
        text: open ? 'свернуть' : `ещё ${earlier} ${plural(earlier, 'запись', 'записи', 'записей')} раньше` });
      more.addEventListener('click', () => { open = !open; draw(); });
      wrap.append(more);
    }
    list.slice(hidden).forEach((entry) => {
      const ev = entry.ev ? eventOf(entry.ev) : null;
      const head = el('div', { class: 'rm-entry-head' });
      if (S.canEdit) {
        const d = el('input', { type: 'text', class: 'rm-entry-date', value: fmtDate(entry.d), placeholder: 'ДД-ММ-ГГГГ',
          inputmode: 'numeric', maxlength: '10', 'aria-label': 'Дата записи' });
        d.addEventListener('change', () => {
          const iso = parseDate(d.value);
          if (d.value.trim() && !iso) { d.classList.add('bad'); return; }
          d.classList.remove('bad');
          entry.d = iso || '';
          changed();
        });
        head.append(d);
      } else if (entry.d) {
        head.append(el('span', { class: 'rm-entry-date', text: fmtDate(entry.d) }));
      }
      if (entry.by) head.append(el('span', { class: 'rm-entry-by', text: entry.by }));
      if (entry.ev) {
        head.append(el('span', { class: 'rm-entry-ev' + (ev ? '' : ' gone'), title: ev ? `Событие проекта ${fmtDate(ev.event_date)}: ${ev.text}` : 'Событие удалено из проекта' },
          [el('span', { class: 'ev-dia' }), ev ? ((S.eventKinds || {})[ev.kind] || 'событие') + (ev.event_date !== entry.d ? ' ' + fmtDate(ev.event_date) : '') : 'событие удалено']));
      }
      if (S.canEdit) {
        const link = el('button', { type: 'button', class: 'linkish', title: 'Связать с событием проекта (ромбик на план-графике)' },
          [el('span', { class: 'mdi mdi-rhombus-outline' })]);
        link.addEventListener('click', (e) => { e.stopPropagation(); eventMenu(link, entry, draw); });
        const del = el('button', { type: 'button', class: 'linkish', title: 'Удалить запись' }, [el('span', { class: 'mdi mdi-close' })]);
        del.addEventListener('click', () => {
          if ((entry.blocks || []).length && !confirm('Удалить эту запись примечания?')) return;
          item.note_entries = item.note_entries.filter((x) => x !== entry);
          draw(); changed();
        });
        head.append(el('span', { class: 'spacer' }), link, del);
      }
      wrap.append(el('div', { class: 'rm-entry' }, [head, richBox(entry)]));
    });
    if (S.canEdit) {
      const add = el('button', { type: 'button', class: 'linkish rm-addpic' }, [el('span', { class: 'mdi mdi-plus' }), ' запись']);
      add.addEventListener('click', () => {
        item.note_entries.push(newEntry());
        draw();
        const boxes = wrap.querySelectorAll('.rm-rich');
        if (boxes.length) boxes[boxes.length - 1].focus();
      });
      wrap.append(add);
    } else if (!list.length) {
      wrap.append(el('div', { class: 'rm-rich empty' }));
    }
  };
  draw();
  return el('div', { class: 'rm-field' }, [wrap]);
}

function richBox(entry, placeholder = 'Что произошло — текст и картинки (Ctrl+V)') {
  const box = el('div', { class: 'rm-rich', contenteditable: S.canEdit ? 'true' : 'false', role: 'textbox', 'aria-multiline': 'true',
    'data-placeholder': S.canEdit ? placeholder : '' });
  renderBlocks(box, entry.blocks);
  const sync = () => {
    entry.blocks = blocksFromDom(box);
    box.classList.toggle('empty', !entry.blocks.length);
    changed();
  };
  box.classList.toggle('empty', !(entry.blocks || []).length);
  if (!S.canEdit) {
    box.addEventListener('click', (e) => { const pic = e.target.closest('img.rm-inline'); if (pic) openViewer(pic.dataset.sha); });
    return box;
  }

  const addFiles = async (files) => {
    for (const f of files) {
      if (!/^image\//.test(f.type)) continue;
      status('Загружаю картинку…');
      try {
        const img = await uploadImage(f);
        const node = inlinePicture({ ...img, w: 1 });
        insertAtCursor(box, node);
      } catch (err) { alert('Картинка не добавлена: ' + err.message); }
    }
    sync();
  };
  box.addEventListener('input', sync);
  box.addEventListener('click', (e) => {
    const pic = e.target.closest('img.rm-inline');
    if (!pic) return;
    e.stopPropagation();
    sizeMenu(pic, Number(pic.dataset.w) || 1, (w) => {
      pic.dataset.w = String(w);
      pic.style.width = widthCss(w);
      pic.classList.toggle('small', w < 1);
      sync();
    }, () => { pic.remove(); sync(); }, pic.dataset.sha);
  });
  box.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])].filter((f) => /^image\//.test(f.type));
    e.preventDefault();
    if (files.length) { addFiles(files); return; }
    // only plain text: formatting from Word or a browser would not go to the table anyway
    const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    if (text) { if (!document.execCommand('insertText', false, text)) insertAtCursor(box, document.createTextNode(text)); sync(); }
  });
  box.addEventListener('dragover', (e) => e.preventDefault());
  box.addEventListener('drop', (e) => {
    const files = [...e.dataTransfer.files].filter((f) => /^image\//.test(f.type));
    if (files.length) { e.preventDefault(); box.focus(); addFiles(files); }
  });
  box.addEventListener('keydown', (e) => {
    // Enter: a plain line break (not a new <div>) so that the text stays simple
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!document.execCommand('insertLineBreak')) insertAtCursor(box, el('br'));
      sync();
    }
  });
  const pick = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif', multiple: true, hidden: true });
  pick.addEventListener('change', () => { box.focus(); addFiles([...pick.files]); pick.value = ''; });
  const btn = el('button', { type: 'button', class: 'linkish rm-addpic', title: 'Картинка встанет туда, где курсор. Удалить — Backspace/Delete' },
    [el('span', { class: 'mdi mdi-image-plus-outline' }), ' картинка в текст']);
  btn.addEventListener('mousedown', (e) => e.preventDefault());   // keep the cursor where it was
  btn.addEventListener('click', () => pick.click());
  return el('div', {}, [box, btn, pick]);
}

function iconBtn(icon, title, onClick, disabled = false) {
  const b = el('button', { type: 'button', class: 'icon-btn', title, 'aria-label': title, disabled }, [el('span', { class: 'mdi ' + icon })]);
  b.addEventListener('click', onClick);
  return b;
}

// ------------------------------------------------ column widths (27.11)

// «Замечание», «Ответ», «Примечание» share the width; the edges between them are dragged.
// Kept as proportions in the browser, so the table still fits a narrower window.
const COLS_KEY = 'graddok.rmCols';
function loadCols() {
  // Замечание, Ответ, Примечание, Статус и дела (the last one resizable since 01.12; before it was 150 px)
  try {
    const v = JSON.parse(localStorage.getItem(COLS_KEY));
    if (Array.isArray(v) && (v.length === 3 || v.length === 4) && v.every((x) => x > 0.05)) return v.length === 3 ? [...v, 0.45] : v;
  } catch (e) { /* none */ }
  return [1.3, 1.1, 0.8, 0.45];
}
function applyCols(cols) {
  document.documentElement.style.setProperty('--rm-cols', cols.map((x) => `minmax(0, ${x.toFixed(3)}fr)`).join(' '));
}
applyCols(loadCols());

function addColumnHandles(head) {
  const cells = [...head.children];          // №, Замечание, Ответ, Примечание, Статус
  [[1, 2], [2, 3], [3, 4]].forEach(([a, b]) => {
    const handle = el('span', { class: 'rm-col-handle', title: 'Потяните, чтобы изменить ширину', role: 'separator' });
    cells[a].append(handle);
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const cols = loadCols();
      const wa = cells[a].getBoundingClientRect().width, wb = cells[b].getBoundingClientRect().width;
      const sum = cols[a - 1] + cols[b - 1], x0 = e.clientX;
      const move = (ev) => {
        const da = Math.max(80, Math.min(wa + wb - 80, wa + ev.clientX - x0));
        cols[a - 1] = (sum * da) / (wa + wb);
        cols[b - 1] = sum - cols[a - 1];
        applyCols(cols);
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        try { localStorage.setItem(COLS_KEY, JSON.stringify(cols)); } catch (err) { /* private mode */ }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  });
}

function blank() { return { remark: '', answer: '', note: '', status: 'work', answer_images: [], note_images: [], note_blocks: [], note_entries: [], todos: [], repeat: null }; }

// «повторное»: the same remark came in an earlier letter of this committee
function repeatMark(item) {
  const rp = item.repeat;
  if (!rp) return null;
  const when = [rp.letter_no ? '№ ' + rp.letter_no : '', rp.letter_date ? 'от ' + fmtDate(rp.letter_date) : ''].filter(Boolean).join(' ');
  return el('a', { class: 'rm-repeat', href: '/remarks?id=' + rp.sheet_id, target: '_blank', rel: 'noopener',
    title: `Было в письме ${when} (совпадение ${Math.round((rp.similarity || 0) * 100)}%):\n${rp.remark}`
      + (rp.answer ? `\n\nПрошлый ответ:\n${rp.answer}` : '\n\nПрошлого ответа нет') },
    [el('span', { class: 'mdi mdi-repeat' }), ` повторное — было в письме ${when}`]);
}

function renderItems() {
  document.body.classList.toggle('rm-reading', !S.canEdit);   // reading: fields look like plain text
  const box = $('rm-items');
  box.textContent = '';
  if (!S.items.length) {
    box.append(el('div', { class: 'empty-state' }, [el('strong', { text: 'Пунктов нет' }),
      S.sheet.text_ok ? 'Добавьте пункты кнопкой «Добавить пункт».' : 'В письме нет текстового слоя (скан). Добавьте пункты и вставьте текст вручную.']));
    return;
  }
  const head = el('div', { class: 'rm-row rm-headrow' }, ['№', 'Замечание', 'Ответ', 'Примечание', 'Статус'].map((x) => el('div', { text: x })));
  addColumnHandles(head);
  box.append(head);
  S.items.forEach((item, i) => {
    const remark = field(item, 'remark', null, 'Текст замечания');
    const rmark = repeatMark(item);
    if (rmark) remark.append(rmark);
    remark.querySelector('textarea').addEventListener('focus', (e) => { S.lastRemark = { i, t: e.target }; });
    const st = el('select', { disabled: !S.canEdit, 'aria-label': 'Статус' },
      Object.entries(S.statuses).map(([k, v]) => el('option', { value: k, text: v, selected: item.status === k })));
    st.addEventListener('change', () => {
      // «учтено» only when every thing to do is done (04.12)
      const open = openTodos(item);
      if (st.value === 'done' && open.length) {
        alert(`Нельзя отметить «учтено»: не выполнено дел — ${open.length}:\n` + open.map((t) => '• ' + t.t).join('\n'));
        st.value = item.status;
        return;
      }
      setStatus(item, row, st, st.value);
      changed();
    });
    const acts = S.canEdit ? el('div', { class: 'rm-acts' }, [
      iconBtn('mdi-arrow-up', 'Выше', () => move(i, -1), i === 0),
      iconBtn('mdi-arrow-down', 'Ниже', () => move(i, 1), i === S.items.length - 1),
      iconBtn('mdi-format-page-split', 'Разделить замечание там, где стоит курсор', () => split(i)),
      iconBtn('mdi-plus', 'Вставить пустой пункт ниже', () => { S.items.splice(i + 1, 0, blank()); renderItems(); changed(); }),
      iconBtn('mdi-delete-outline', 'Удалить пункт', () => { if (confirm(`Удалить пункт ${i + 1}?`)) { S.items.splice(i, 1); renderItems(); changed(); } }),
    ]) : null;
    const row = el('div', { class: 'rm-row' }, [
      el('div', { class: 'rm-no' }, [
        S.canEdit ? (() => {
          const tick = el('input', { type: 'checkbox', title: 'Отметить пункт (объединить / удалить отмеченные)', 'aria-label': `Отметить пункт ${i + 1}` });
          tick.checked = S.picked.has(item);
          tick.addEventListener('change', () => { if (tick.checked) S.picked.add(item); else S.picked.delete(item); renderPicked(); });
          return tick;
        })() : null,
        el('span', { text: String(i + 1) })]),
      remark, field(item, 'answer', 'answer_images', 'Ответ'), noteFeed(item),
      el('div', { class: 'rm-st' }, [st, checklist(item, () => row, st), acts]),
    ]);
    row.dataset.status = item.status;
    box.append(row);
  });
}

const openTodos = (item) => (item.todos || []).filter((t) => !t.ok && (t.t || '').trim());

function setStatus(item, row, st, value) {
  item.status = value;
  st.value = value;
  row.dataset.status = value;
  // «учтено» with no answer yet: the answer says so (30.11)
  if (value === 'done' && !(item.answer || '').trim() && !item.answer_images.length) {
    item.answer = 'Замечание учтено';
    const t = row.querySelectorAll('.rm-field textarea')[1];
    if (t) { t.value = item.answer; grow(t); }
  }
}

// a tick is saved at once, also while reading: what is done is marked from a phone without «Редактировать»
function todoSaved() {
  if (S.canEdit) { changed(); return; }
  if (!S.mayEdit) return;
  S.dirty = true;
  clearTimeout(S.timer);
  S.timer = setTimeout(save, 800);
  renderCounts();
}

// the item's checklist (01.12): what is to be done for the remark; all ticked → offer «учтено»
function checklist(item, rowOf, st) {
  item.todos = item.todos || [];
  const box = el('div', { class: 'rm-todos' });
  const add = () => {
    item.todos.push({ t: '', ok: false });
    draw();
    const inputs = box.querySelectorAll('input[type=text]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  };
  const draw = () => {
    box.textContent = '';
    const n = item.todos.length, k = item.todos.filter((t) => t.ok).length;
    if (n) box.append(el('div', { class: 'rm-todo-count' + (k === n ? ' all' : ''), text: `дела: ${k} из ${n}` }));
    item.todos.forEach((t) => {
      const cb = el('input', { type: 'checkbox', disabled: !S.mayEdit, 'aria-label': 'Сделано' });
      cb.checked = t.ok;
      cb.addEventListener('change', () => {
        t.ok = cb.checked;
        draw();
        if (rowOf && cb.checked && item.todos.every((x) => x.ok) && item.status !== 'done'
            && confirm('Все дела по этому пункту сделаны. Поставить статус «учтено»?')) {
          setStatus(item, rowOf(), st, 'done');
        }
        todoSaved();
      });
      if (S.canEdit) {
        const text = el('input', { type: 'text', value: t.t, placeholder: 'что сделать', 'aria-label': 'Дело' });
        text.addEventListener('input', () => { t.t = text.value; changed(); });
        text.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
        const x = el('button', { type: 'button', class: 'linkish', title: 'Убрать дело', 'aria-label': 'Убрать дело' }, [el('span', { class: 'mdi mdi-close' })]);
        x.addEventListener('click', () => { item.todos = item.todos.filter((y) => y !== t); draw(); changed(); });
        box.append(el('div', { class: 'rm-todo' + (t.ok ? ' ok' : '') }, [cb, text, x]));
      } else {
        box.append(el('label', { class: 'rm-todo' + (t.ok ? ' ok' : '') }, [cb, el('span', { text: t.t })]));
      }
    });
    if (S.canEdit) {
      const b = el('button', { type: 'button', class: 'linkish rm-addpic' }, [el('span', { class: 'mdi mdi-plus' }), ' дело']);
      b.addEventListener('click', add);
      box.append(b);
    }
  };
  draw();
  return box;
}

function move(i, d) { const [x] = S.items.splice(i, 1); S.items.splice(i + d, 0, x); renderItems(); changed(); }

// ticks: merge the picked items into the first of them (in their order), or delete them
function renderPicked() {
  const n = S.picked.size;
  const m = $('rm-merge'), d = $('rm-delsel');
  if (m) { m.disabled = n < 2; m.lastChild.textContent = n >= 2 ? `Объединить отмеченные (${n})` : 'Объединить отмеченные'; }
  if (d) { d.disabled = n < 1; d.lastChild.textContent = n ? `Удалить отмеченные (${n})` : 'Удалить отмеченные'; }
  const w = $('rm-entrysel');
  if (w) { w.disabled = n < 1; w.lastChild.textContent = n ? `Запись в отмеченные (${n})` : 'Запись в отмеченные'; }
  const t = $('rm-tosheet');
  if (t) { t.disabled = n < 1; t.lastChild.textContent = n ? `В новый лист (${n})` : 'В новый лист'; }
}

function mergePicked() {
  const picked = S.items.filter((x) => S.picked.has(x));
  if (picked.length < 2) return;
  const nums = picked.map((x) => S.items.indexOf(x) + 1).join(', ');
  if (!confirm(`Объединить пункты ${nums} в один?`)) return;
  const [first, ...rest] = picked;
  for (const k of ['remark', 'answer', 'note']) first[k] = picked.map((x) => x[k]).filter((x) => x && x.trim()).join('\n');
  first.note_entries = picked.flatMap((x) => x.note_entries || []);
  first.todos = picked.flatMap((x) => x.todos || []);
  first.answer_images = picked.flatMap((x) => x.answer_images);
  first.note_images = picked.flatMap((x) => x.note_images);
  first.repeat = first.repeat || (rest.find((x) => x.repeat) || {}).repeat || null;
  S.items = S.items.filter((x) => !rest.includes(x));
  S.picked.clear();
  renderItems();
  renderPicked();
  changed();
}

// one entry into every ticked item; with «совещание» they all point to one project event (30.11)
function entryToPicked() {
  const picked = S.items.filter((x) => S.picked.has(x));
  if (!picked.length) return;
  const nums = picked.map((x) => S.items.indexOf(x) + 1).join(', ');
  const date = el('input', { type: 'text', value: fmtDate(todayIso()), placeholder: 'ДД-ММ-ГГГГ', inputmode: 'numeric', maxlength: '10' });
  const text = el('textarea', { rows: '3', placeholder: 'Что произошло: например, «Совещание в КТ: договорились…»' });
  const evSel = el('select', {}, [
    el('option', { value: '', text: 'не связывать' }),
    S.canEvents ? el('option', { value: 'new', text: '+ новое совещание (ромбик на план-графике)' }) : null,
    ...projectEvents().slice(0, 20).map((e) => el('option', { value: String(e.id), text: `${eventLabel(e)}: ${e.text.slice(0, 60)}` })),
  ]);
  evSel.addEventListener('change', () => {
    const ev = eventOf(Number(evSel.value));
    if (ev) { date.value = fmtDate(ev.event_date); if (!text.value.trim()) text.value = ev.text; }
  });
  const ok = el('button', { type: 'button', class: 'primary', text: 'Добавить' });
  const cancel = el('button', { type: 'button', text: 'Отмена' });
  const dlg = el('dialog', { class: 'rm-dialog' }, [
    el('h3', { text: `Запись в пункты ${nums}` }),
    el('label', {}, ['Дата', date]), el('label', {}, ['Событие проекта', evSel]), el('label', {}, ['Текст', text]),
    el('div', { class: 'rm-dialog-btns' }, [cancel, ok])]);
  document.body.append(dlg);
  cancel.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  ok.addEventListener('click', async () => {
    const iso = parseDate(date.value);
    if (!iso) { alert('Дата: ДД-ММ-ГГГГ'); return; }
    if (!text.value.trim()) { alert('Напишите текст записи'); return; }
    let ev = null;
    try {
      if (evSel.value === 'new') ev = await createEvent(iso, text.value.trim().slice(0, 200));
      else if (evSel.value) ev = eventOf(Number(evSel.value));
    } catch (err) { alert(err.message); return; }
    for (const it of picked) {
      it.note_entries = it.note_entries || [];
      it.note_entries.push(newEntry({ d: iso, blocks: [{ t: 'text', v: text.value.trim() }], ...(ev ? { ev: ev.id } : {}) }));
    }
    dlg.close();
    renderItems();
    changed();
  });
  dlg.showModal();
  text.focus();
}

function deletePicked() {
  const picked = S.items.filter((x) => S.picked.has(x));
  if (!picked.length) return;
  if (!confirm(`Удалить пункты ${picked.map((x) => S.items.indexOf(x) + 1).join(', ')}?`)) return;
  S.items = S.items.filter((x) => !S.picked.has(x));
  S.picked.clear();
  renderItems();
  renderPicked();
  changed();
}

function split(i) {
  const cur = S.lastRemark;
  if (!cur || cur.i !== i) { alert('Поставьте курсор в тексте замечания туда, где его нужно разделить, и нажмите снова.'); return; }
  const pos = cur.t.selectionStart;
  const text = S.items[i].remark;
  if (pos <= 0 || pos >= text.length) { alert('Курсор в начале или в конце текста — делить нечего.'); return; }
  S.items.splice(i + 1, 0, { ...blank(), remark: text.slice(pos).trim() });
  S.items[i].remark = text.slice(0, pos).trim();
  S.lastRemark = null;
  renderItems();
  changed();
}

// ------------------------------------------------------------- head & tools

function renderCounts() {
  const bc = $('rm-board-count');
  if (bc && S.board) bc.textContent = boardCount();
  const c = $('rm-counts');
  if (!c) return;
  const n = (k) => S.items.filter((x) => x.status === k).length;
  const rep = S.items.filter((x) => x.repeat).length;
  c.textContent = `Пунктов ${S.items.length}: в работе ${n('work')}, к выполнению ${n('todo')}, учтено ${n('done')}, не согласны ${n('disagree')}`
    + (rep ? `; повторных ${rep}` : '')
    + (() => {
      const all = S.items.flatMap((x) => (x.todos || []).filter((t) => (t.t || '').trim()));
      return all.length ? `; дел сделано ${all.filter((t) => t.ok).length} из ${all.length}` : '';
    })();
}

// which sending this letter answers (from «Сроки») and whether the answer has gone back
function roundLine() {
  const s = S.sending;
  if (S.doc.own) return '';                    // an uploaded letter is not in «Сроки»
  if (!s || !s.round) return el('p', { class: 'sub', text: 'В «Сроках» нет отправки, на которую это письмо — ответ.' });
  const parts = [`Ответ на отправку ${fmtDate(s.sent_at)} (круг ${s.round})`];
  parts.push(s.next_sent_at ? `ответ на замечания отправлен ${fmtDate(s.next_sent_at)} (круг ${s.round + 1})`
    : 'повторной отправки пока нет — после ответа зарегистрируйте выпуск, появится круг ' + (s.round + 1));
  return el('p', { class: 'rm-round' + (s.next_sent_at ? ' sent' : '') }, [el('span', { class: 'mdi mdi-timer-sand' }), ' ' + parts.join(' · ')]);
}

// The board (02.12): above the remarks — what is to be done on the project because of them:
// text and pictures like a note, and a checklist. Ticks are saved while reading too.
function boardCount() {
  const b = S.board, n = b.todos.length, k = b.todos.filter((t) => t.ok).length;
  return n ? ` · дел ${k} из ${n}` : (!b.blocks.length ? ' · что сделать по проекту из-за замечаний' : '');
}

function renderBoard() {
  const box = $('rm-board');
  const b = S.board;
  const empty = !b.blocks.length && !b.todos.length;
  if (!S.canEdit && empty) { box.replaceChildren(); return; }
  const open = S.boardOpen !== false;
  const head = el('button', { type: 'button', class: 'rm-board-head', 'aria-expanded': String(open) }, [
    el('span', { class: 'mdi ' + (open ? 'mdi-chevron-down' : 'mdi-chevron-right') }),
    el('b', { text: 'Доска' }),
    el('span', { class: 'sub', id: 'rm-board-count', text: boardCount() })]);
  head.addEventListener('click', () => { S.boardOpen = !open; renderBoard(); });
  const parts = [head];
  if (open) {
    parts.push(el('div', { class: 'rm-board-body' }, [
      el('div', { class: 'rm-board-text' }, [richBox(b, 'Что сделать по проекту из-за замечаний — текст и картинки (Ctrl+V)')]),
      el('div', { class: 'rm-board-todos' }, [checklist(b, null, null)]),
    ]));
  }
  box.replaceChildren(el('section', { class: 'rm-board' + (open ? ' open' : '') }, parts));
}

// Another sheet of the same letter (08.12): the letter cut anew, or the ticked items with what is written in them
async function newSheet(fromPicked) {
  const picked = S.items.filter((x) => S.picked.has(x));
  if (fromPicked && !picked.length) return;
  const title = prompt(fromPicked ? `Название нового листа — в него перейдут отмеченные пункты (${picked.length}) с ответами, примечаниями и делами:`
    : 'Название нового листа из этого письма (письмо будет разобрано заново, этот лист не меняется):', '');
  if (title === null) return;
  if (!title.trim()) { alert('Нужно название — по нему листы одного письма различаются'); return; }
  try {
    if (S.dirty) { clearTimeout(S.timer); await save(); }
    const r = fromPicked
      ? await api(`/api/remarks/${sid}/split`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), positions: picked.map((x) => S.items.indexOf(x) + 1) }) })
      : await api(`/api/remarks/${sid}/sibling`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim() }) });
    location.href = '/remarks?id=' + r.id;
  } catch (err) { alert(err.message); }
}

const letterUrl = () => S.doc.own ? `/remarks/${sid}/letter/` + encodeURIComponent(S.doc.file_name || 'письмо.pdf')
  : '/file/' + S.doc.id + '/' + encodeURIComponent(S.doc.file_name || 'file');

// the sheet's title, the other sheets of the letter; an uploaded letter — its project and committee picked here (08.12)
function sheetLine() {
  const parts = [];
  const title = el('input', { type: 'text', id: 'rm-sheet-title', value: S.sheet.title || '', maxlength: '200',
    placeholder: S.siblings.length > 1 ? 'название листа' : 'название листа (по желанию)', readonly: !S.canEdit });
  title.addEventListener('input', () => { S.sheet.title = title.value; changed(); });
  parts.push(el('span', {}, [el('span', { class: 'k', text: 'Лист' }), title]));
  if (S.siblings.length > 1) {
    parts.push(el('span', { class: 'rm-siblings' }, [el('span', { class: 'k', text: 'Листы письма' }),
      ...S.siblings.map((x, i) => x.id === S.sheet.id
        ? el('b', { text: x.title || (i === 0 && !S.doc.own ? 'основной' : 'лист ' + (i + 1)) })
        : el('a', { href: '/remarks?id=' + x.id, text: x.title || (i === 0 && !S.doc.own ? 'основной' : 'лист ' + (i + 1)) }))]));
  }
  const line = [el('div', { class: 'rm-meta' }, parts)];
  if (S.doc.own) line.push(el('p', { class: 'sub', text: 'Своё письмо: лист только в «Замечаниях» — в «Письма», «Сроки» и на план-график не попадает.' }));
  else if (!S.sheet.main) line.push(el('p', { class: 'sub', text: 'Дополнительный лист: в «Письмах» и «Сроках» показан основной лист этого письма.' }));
  if (S.doc.own && !S.sheet.project_key) {
    line.push(el('div', { class: 'rm-warn', text: `Лист без проекта — «Рабочие замечания»: будет удалён `
      + (S.sheet.expires_at ? fmtDate(S.sheet.expires_at) : `через ${S.workDays} дней`)
      + '. Чтобы сохранить его, укажите проект (кнопка «Редактировать»).' }));
  }
  return line;
}

function pickers() {
  const c = S.choices || { projects: [], committees: [] };
  const project = el('select', { disabled: !S.canEdit }, [el('option', { value: '', text: '— без проекта' }),
    ...c.projects.map((p) => el('option', { value: p.project_key, text: [p.project_type, p.project_name].filter(Boolean).join(' · ') }))]);
  project.value = S.sheet.project_key || '';
  const org = el('select', { disabled: !S.canEdit }, [el('option', { value: '', text: '—' }),
    ...c.committees.map((x) => el('option', { value: x.code, text: x.code }))]);
  org.value = S.sheet.org_code || '';
  project.addEventListener('change', async () => {
    const p = c.projects.find((x) => x.project_key === project.value);
    Object.assign(S.sheet, { project_key: project.value || null, project_name: p ? p.project_name : null });
    Object.assign(S.doc, { project_key: project.value || null, project_type: p ? p.project_type : null, project_name: p ? p.project_name : null });
    S.sheet.expires_at = null;
    changed();
    renderHead();
  });
  org.addEventListener('change', () => {
    S.sheet.org_code = org.value || null;
    S.doc.org_code = org.value || null;
    const x = c.committees.find((k) => k.code === org.value);
    S.doc.org_name = x && x.name !== x.code ? x.name : null;
    changed();
    renderHead();
  });
  return { project, org };
}

function renderHead() {
  const d = S.doc;
  document.title = 'Замечания: ' + (S.sheet.title || d.file_name) + ' — ГРАДДОК';
  const project = [d.project_type, d.project_name].filter(Boolean).join(' · ') + (d.stage ? ', этап ' + d.stage : '');
  const no = el('input', { type: 'text', id: 'rm-no', value: S.sheet.letter_no || '', placeholder: 'номер письма', readonly: !S.canEdit });
  const date = el('input', { type: 'text', id: 'rm-date', value: fmtDate(S.sheet.letter_date), placeholder: 'ДД-ММ-ГГГГ',
    readonly: !S.canEdit, inputmode: 'numeric', maxlength: '10' });
  no.addEventListener('input', changed);
  date.addEventListener('input', () => { date.classList.toggle('bad', !!date.value && !parseDate(date.value)); if (parseDate(date.value)) changed(); });
  const pick = d.own ? pickers() : null;
  $('rm-head').replaceChildren(
    el('h2', { class: 'rm-title' }, [
      el('a', { href: letterUrl(), target: '_blank', rel: 'noopener', title: 'Открыть письмо' },
        [el('span', { class: 'mdi mdi-file-document-outline' }), ' ', d.file_name])]),
    ...sheetLine(),
    el('div', { class: 'rm-meta' }, [
      el('span', {}, [el('span', { class: 'k', text: 'Проект' }), d.own && S.canEdit ? pick.project : project || '—']),
      el('span', {}, [el('span', { class: 'k', text: 'От кого' }), d.own && S.canEdit ? pick.org : el('b', { text: d.org_code || '—' }),
        d.org_name ? ' ' + d.org_name : '']),
      el('span', {}, [el('span', { class: 'k', text: '№' }), no]),
      el('span', {}, [el('span', { class: 'k', text: 'Дата' }), date]),
    ]),
    roundLine(),
    el('p', { class: 'sub', id: 'rm-counts' }));
  renderCounts();
}

function renderTools() {
  // notes: 1 — the whole feed, 2 — only the latest entry (04.12), 0 — without the column
  const WORD = { 1: 'Word с примечаниями', 2: 'с последними', 0: 'Word без примечаний' };
  const word = (notes) => el('a', { class: notes === 1 ? 'btn primary' : notes === 2 ? 'btn' : 'btn', href: `/remarks/${sid}/word?notes=${notes}`,
    title: notes === 2 ? 'Word: в «Примечании» только последняя запись каждого замечания' : '' },
  [el('span', { class: 'mdi mdi-file-word-outline' }), notes === 2 ? 'Word с последними примечаниями' : WORD[notes]]);
  const tools = [];
  // the sheet opens for reading; editing is switched on by hand (no stray taps from a phone)
  if (S.mayEdit) {
    const toggle = el('button', { type: 'button', class: S.editing ? 'primary' : '' },
      [el('span', { class: 'mdi ' + (S.editing ? 'mdi-check' : 'mdi-pencil-outline') }), S.editing ? 'Готово' : 'Редактировать']);
    toggle.addEventListener('click', async () => {
      if (S.editing && S.dirty) { clearTimeout(S.timer); await save(); }
      S.editing = !S.editing;
      S.canEdit = S.editing;
      S.picked = new Set();
      renderHead();
      renderTools();
      renderBoard();
      renderItems();
    });
    tools.push(toggle);
  }
  tools.push(word(1), word(2), word(0));
  if (S.canEdit) {
    const add = el('button', { type: 'button' }, [el('span', { class: 'mdi mdi-plus' }), 'Добавить пункт']);
    add.addEventListener('click', () => { S.items.push(blank()); renderItems(); changed(); });
    const again = el('button', { type: 'button', title: 'Разрезать письмо заново: ответы будут потеряны' },
      [el('span', { class: 'mdi mdi-refresh' }), 'Разобрать заново']);
    again.addEventListener('click', async () => {
      if (!confirm('Разобрать письмо заново? Все пункты, ответы и картинки этого листа будут заменены.')) return;
      try { load(await api(`/api/remarks/${sid}/reparse`, { method: 'POST' })); } catch (err) { alert(err.message); }
    });
    const rep = el('button', { type: 'button', title: 'Сравнить пункты с прошлыми письмами этого комитета по проекту' },
      [el('span', { class: 'mdi mdi-repeat' }), 'Найти повторы']);
    rep.addEventListener('click', async () => {
      if (S.dirty) await save();
      try {
        const r = await api(`/api/remarks/${sid}/repeats`, { method: 'POST' });
        load(r);
        status(r.found ? `Повторных: ${r.found}. Пустые ответы заполнены прошлыми — проверьте.` : 'Повторов не найдено', 'ok');
      } catch (err) { alert(err.message); }
    });
    const merge = el('button', { type: 'button', id: 'rm-merge', disabled: true }, [el('span', { class: 'mdi mdi-call-merge' }), el('span', { text: 'Объединить отмеченные' })]);
    merge.addEventListener('click', mergePicked);
    const delSel = el('button', { type: 'button', id: 'rm-delsel', disabled: true }, [el('span', { class: 'mdi mdi-delete-outline' }), el('span', { text: 'Удалить отмеченные' })]);
    delSel.addEventListener('click', deletePicked);
    const entrySel = el('button', { type: 'button', id: 'rm-entrysel', disabled: true,
      title: 'Одна запись примечания сразу в отмеченные пункты: например, совещание по нескольким замечаниям' },
    [el('span', { class: 'mdi mdi-comment-plus-outline' }), el('span', { text: 'Запись в отмеченные' })]);
    entrySel.addEventListener('click', entryToPicked);
    const toSheet = el('button', { type: 'button', id: 'rm-tosheet', disabled: true,
      title: 'Копия отмеченных пунктов с ответами, примечаниями и делами — отдельным листом со своим названием' },
    [el('span', { class: 'mdi mdi-file-move-outline' }), el('span', { text: 'В новый лист' })]);
    toSheet.addEventListener('click', () => newSheet(true));
    const sib = el('button', { type: 'button', title: 'Ещё один лист этого письма, разобранного заново, — со своим названием' },
      [el('span', { class: 'mdi mdi-file-plus-outline' }), 'Новый лист из этого письма']);
    sib.addEventListener('click', () => newSheet(false));
    tools.push(add, entrySel, merge, delSel, toSheet, rep, again, sib);
  }
  if (S.canDelete && S.canEdit) {
    const del = el('button', { type: 'button', class: 'danger' }, [el('span', { class: 'mdi mdi-delete-outline' }), 'Удалить лист']);
    del.addEventListener('click', async () => {
      if (!confirm(S.doc.own ? 'Удалить лист ответов целиком вместе с загруженным письмом?' : 'Удалить лист ответов целиком? Письмо в каталоге останется.')) return;
      await api('/api/remarks/' + sid, { method: 'DELETE' });
      S.dirty = false;
      location.href = '/';
    });
    tools.push(del);
  }
  tools.push(el('span', { class: 'spacer' }), el('span', { class: 'sub rm-save', id: 'rm-save',
    text: S.canEdit ? 'Правки сохраняются сами' : (S.mayEdit ? 'Просмотр — для правки нажмите «Редактировать»' : 'Только просмотр') }));
  $('rm-tools').replaceChildren(...tools);
  $('rm-foot').replaceChildren(S.canEdit ? el('p', { class: 'sub',
    text: 'Картинку в ответ или примечание: скопируйте её и нажмите Ctrl+V в поле, перетащите файл в поле или нажмите «картинка». PNG, JPEG, GIF до 10 МБ.' }) : '');
}

function load(data) {
  S.picked = new Set();
  S.sheet = data.sheet;
  S.doc = data.doc;
  S.items = data.items.map((x) => ({ remark: x.remark, answer: x.answer, note: x.note, status: x.status,
    answer_images: x.answer_images || [], note_images: x.note_images || [], repeat: x.repeat || null,
    note_blocks: x.note_blocks || [], note_entries: x.note_entries || [], todos: x.todos || [] }));
  S.sending = data.sending || {};
  S.siblings = data.siblings || [];
  S.choices = data.choices;
  S.workDays = data.work_days || 30;
  S.statuses = data.statuses;
  S.mayEdit = data.can_edit;
  S.canEdit = S.mayEdit && !!S.editing;      // reading by default; «Редактировать» switches it on
  S.canDelete = data.can_delete;
  S.version = data.sheet.updated_at;
  S.board = data.sheet.board || { blocks: [], todos: [] };
  S.dirty = false;
  renderHead();
  renderTools();
  renderBoard();
  renderItems();
}

(async () => {
  if (!sid) { $('rm-head').textContent = 'Не указан лист.'; return; }
  try {
    const [data, meta, evs] = await Promise.all([api('/api/remarks/' + sid), api('/api/meta').catch(() => ({})),
      api('/api/events').catch(() => ({ events: [], kinds: {} }))]);
    S.user = meta.user || '';
    S.events = evs.events || [];
    S.eventKinds = evs.kinds || {};
    S.canEvents = !!evs.can_edit;          // new events: «Исполнитель» and the admin; linking to one — everybody (08.12)
    load(data);
  } catch (err) { $('rm-head').textContent = 'Не открылся лист: ' + err.message; }
})();
