/* Вкладки трейсов и сам отчёт: шапка, выводы, статистика, хроника, ответ.
   Две группировки: по traceId (разбор одного запроса) и по sessionId (переписка). */

/* the answer the client got: text parts as text, widgets (cards, charts, buttons) as
   labelled folds that open to their JSON */
function answerBodyHtml(parts, ans){
  if(!parts || !parts.length) return '<div class="quote full answer">' + esc(ans) + '</div>';
  return '<div class="quote full answer">' + parts.map(p => {
    if(p.kind === 'text') return '<div class="abody">' + esc(p.text) + '</div>';
    const label = p.kind === 'asset' ? 'карточка' : p.kind === 'chart' ? 'график' : 'кнопки';
    return '<details class="synth ' + p.kind + '"><summary>' +
      '<span class="slab">' + label + '</span>' +
      '<span class="stxt">' + esc(p.text) + '</span></summary>' +
      '<pre class="json">' + esc(pretty(JSON.stringify(p.node))) + '</pre></details>';
  }).join('') + '</div>';
}

/* ====================== grouping by sessionId ======================
   One dialog = one sessionId of the channel. Every client message of every trace
   (a trace can carry several) goes into its dialog, with the answer that trace gave to
   it. A message resent under the same messageId (retries) stays one message, listing
   every traceId that handled it. */
function buildSessions(){
  if(STATE._sessFor === STATE.traces) return STATE._sess;
  const map = new Map();
  STATE.traces.forEach((t, ti) => {
    let qs = (t.userQs && t.userQs.length) ? t.userQs : (t.userQ ? [t.userQ] : []);
    const ctx = t.meta.ctx || {};
    // the new comod-adapter logs that a message came, not what it said: the message still
    // belongs in its dialog, with the answer it got
    if(!qs.length && t.meta.inbound)
      qs = [{text: '', noText: true, ts: t.meta.inbound.ts, messageId: t.meta.inbound.messageId, cus: ctx.cus,
             channel: ctx.sourceChannel}];
    const answers = t.events.filter(e => e.kind === 'answer');
    qs.forEach((q, qi) => {
      if(!q || (!q.noText && (!q.text || !String(q.text).trim()))) return;
      // the channel's dialog (AIAD_CHAT: externalSessionId) groups the bot's per-message sessions
      const id = t.meta.channelSession || q.session || (t.userQ && t.userQ.session) || t.meta.sessionGuess || '';
      const key = id || '__none__';
      let s = map.get(key);
      if(!s){ s = {key: key, id: id, items: [], traces: [], ctx: {}}; map.set(key, s); }
      Object.keys(ctx).forEach(k => { if(s.ctx[k] == null) s.ctx[k] = ctx[k]; });
      if(!s.cus) s.cus = q.cus || ctx.cus || '';
      if(!s.channel) s.channel = [ctx.sourceChannel || q.channel, ctx.channelApp].filter(Boolean)
                                   .filter((v, i, a) => a.indexOf(v) === i).join(' · ');
      const seg = t.segments && t.segments[qi];
      const next = qs[qi + 1];
      const ans = answers.filter(e => e.ts >= q.ts && (!next || e.ts < next.ts)).pop();
      const item = {ts: q.ts != null ? q.ts : (t.meta.from ? +t.meta.from : 0), ti: ti, qi: qi, multi: qs.length > 1,
                    text: String(q.text || '').trim(), noText: !!q.noText, messageId: q.messageId || '',
                    cus: String(q.cus || ctx.cus || '').trim(),
                    answer: seg ? seg.finalAnswer : t.finalAnswer, parts: seg ? seg.answerParts : t.answerParts,
                    delivered: seg ? seg.delivered : t.delivered, ansTs: ans ? ans.ts : null};
      const dup = item.messageId && s.items.find(x => x.messageId === item.messageId && x.text === item.text);
      if(dup){
        dup.also = dup.also || [];
        // the copy that got an answer out is the one to show; the other goes to "also"
        if(!dup.answer && item.answer){
          dup.also.push({ti: dup.ti, qi: dup.qi, multi: dup.multi});
          ['ti','qi','multi','answer','parts','delivered','ansTs'].forEach(k => { dup[k] = item[k]; });
        } else dup.also.push(item);
      } else s.items.push(item);
      if(s.traces.indexOf(ti) < 0) s.traces.push(ti);
    });
  });
  const out = Array.from(map.values());
  out.forEach(s => {
    s.items.sort((a, b) => a.ts - b.ts);
    s.from = s.items.length ? s.items[0].ts : 0;
    s.to = s.items.reduce((m, x) => Math.max(m, x.ansTs || x.ts), s.from);
    s.messages = s.items.length;
    s.fio = [s.ctx.lastName, s.ctx.firstName, s.ctx.middleName].filter(Boolean).join(' ').trim() || String(s.ctx.nickname || '').trim();
  });
  out.sort((a, b) => (a.key === '__none__') - (b.key === '__none__') || a.from - b.from);
  out.forEach(s => s.items.forEach(it => { it.skey = s.key; it.sid = s.id; if(!it.cus) it.cus = s.cus; }));
  STATE._sessFor = STATE.traces; STATE._sess = out;
  STATE._cusFor = null;
  return out;
}

/* ====================== grouping by CUS ======================
   Every dialog of one client, one after another: the same chat, with a divider wherever
   the conversation moves to another session. */
function buildCustomers(){
  const sessions = buildSessions();
  if(STATE._cusFor === sessions) return STATE._cus;
  const map = new Map();
  sessions.forEach(s => s.items.forEach(it => {
    const key = it.cus || '__none__';
    let c = map.get(key);
    if(!c){ c = {key: key, cus: it.cus || '', items: [], sessions: [], traces: [], channels: [], fio: ''}; map.set(key, c); }
    c.items.push(it);
    if(c.sessions.indexOf(s) < 0){
      c.sessions.push(s);
      if(!c.fio && s.fio) c.fio = s.fio;
      s.channel && s.channel.split(' · ').forEach(ch => { if(c.channels.indexOf(ch) < 0) c.channels.push(ch); });
    }
    [it].concat(it.also || []).forEach(x => { if(c.traces.indexOf(x.ti) < 0) c.traces.push(x.ti); });
  }));
  const out = Array.from(map.values());
  out.forEach(c => {
    c.items.sort((a, b) => a.ts - b.ts);
    c.from = c.items.length ? c.items[0].ts : 0;
    c.to = c.items.reduce((m, x) => Math.max(m, x.ansTs || x.ts), c.from);
  });
  out.sort((a, b) => (a.key === '__none__') - (b.key === '__none__') || a.from - b.from);
  STATE._cusFor = sessions; STATE._cus = out;
  return out;
}

function renderSession(){
  const host = $('#report');
  const sessions = buildSessions();
  const s = sessions.find(x => x.key === STATE.session) || sessions[0];
  if(!s){ host.innerHTML = '<div class="empty">Сообщений клиента в загруженных логах не найдено.</div>'; return; }
  STATE.session = s.key;
  renderChat(host, 'Диалог — сообщения клиента и ответы агента', [
    ['sessionId', s.id || 'не найден'],
    ['ФИО', s.fio || '—'],
    ['cus', s.cus || '—'],
    ['канал', s.channel || '—'],
    ['сообщений', String(s.messages)],
    ['traceId', String(s.traces.length)],
    ['начало', chatDate(s.from)],
    ['последний ответ', chatDate(s.to)]
  ], s.items, false);
}
function renderCustomer(){
  const host = $('#report');
  const list = buildCustomers();
  const c = list.find(x => x.key === STATE.cus) || list[0];
  if(!c){ host.innerHTML = '<div class="empty">Сообщений клиента в загруженных логах не найдено.</div>'; return; }
  STATE.cus = c.key;
  renderChat(host, 'Клиент — все его диалоги подряд', [
    ['cus', c.cus || 'не найден'],
    ['ФИО', c.fio || '—'],
    ['каналы', c.channels.join(', ') || '—'],
    ['сессий', String(c.sessions.length)],
    ['сообщений', String(c.items.length)],
    ['traceId', String(c.traces.length)],
    ['начало', chatDate(c.from)],
    ['последний ответ', chatDate(c.to)]
  ], c.items, true);
}
const chatDate = ms => ms ? new Date(ms).toLocaleString('ru-RU') : '—';

/* the conversation: client on the right, agent on the left; above every bubble its traceId
   (opens the analysis) and sessionId (opens the dialog). With `breaks`, a line marks every
   move to another session. */
function renderChat(host, eyebrow, cells, items, breaks){
  const sessions = buildSessions();
  const traceLink = it => {
    const t = STATE.traces[it.ti];
    return '<button type="button" class="mlink mtrace" data-ti="' + it.ti + '"' + (it.multi ? ' data-seg="' + it.qi + '"' : '') +
      ' title="Открыть разбор этого traceId">' + esc(t.traceId) + '</button>';
  };
  const ids = it =>
    '<div class="mids">' +
      '<span class="mid"><span class="mlab">traceId</span>' + traceLink(it) + '</span>' +
      '<span class="mid"><span class="mlab">sessionId</span>' +
        (it.sid ? '<button type="button" class="mlink msess" data-s="' + esc(it.skey) + '" title="Открыть этот диалог">' + esc(it.sid) + '</button>'
                : '<span class="mnoid">не найден</span>') + '</span>' +
    '</div>';
  let prev = null;
  const msgs = items.map(it => {
    let sep = '';
    if(breaks && it.skey !== prev){
      const s = sessions.find(x => x.key === it.skey) || {};
      sep = '<div class="msep' + (prev == null ? ' first' : '') + '"><span>' +
        (prev == null ? 'сессия ' : 'новая сессия ') +
        (it.sid ? '<button type="button" class="mlink msess" data-s="' + esc(it.skey) + '">' + esc(it.sid) + '</button>' : 'без sessionId') +
        (s.channel ? ' · ' + esc(s.channel) : '') + ' · ' + esc(fmtStamp(new Date(it.ts))) + '</span></div>';
      prev = it.skey;
    }
    const others = (it.also || []).map(a => traceLink(a)).join('');
    const client =
      '<div class="msg client">' + ids(it) +
        '<div class="mhead"><span class="mwho"' + (it.cus ? ' title="CUS клиента"' : '') + '>' + esc(it.cus || 'Клиент') + '</span>' +
        '<span class="mtime">' + esc(fmtStamp(new Date(it.ts))) + '</span></div>' +
        (it.noText ? '<div class="mtext mnotext">текст сообщения в логах не записан — comod-adapter записывает только, что сообщение пришло</div>'
                   : '<div class="mtext">' + esc(it.text) + '</div>') +
        (others ? '<div class="malso">повторно отправлено — ещё ' + it.also.length + ' traceId: ' + others + '</div>' : '') +
      '</div>';
    const agent = it.answer
      ? '<div class="msg agent">' + ids(it) +
          '<div class="mhead"><span class="mwho">Агент</span>' +
          (it.ansTs ? '<span class="mtime">' + esc(fmtStamp(new Date(it.ansTs))) + '</span>' : '') +
          (it.ansTs ? '<span class="mdelay">через ' + esc(fmtMs(it.ansTs - it.ts)) + '</span>' : '') +
          (it.delivered ? '' : '<span class="mflag" title="в логах нет подтверждения, что ответ ушёл клиенту">доставка не подтверждена</span>') +
        '</div>' + answerBodyHtml(it.parts, it.answer) + '</div>'
      : '<div class="msg agent none">' + ids(it) + '<div class="mhead"><span class="mwho">Агент</span></div>' +
          '<div class="mnone">ответ в логах не найден — откройте traceId, чтобы увидеть, где оборвалось</div></div>';
    return sep + client + agent;
  }).join('');
  host.innerHTML =
    '<div class="dossier"><div class="eyebrow">' + esc(eyebrow) + '</div>' +
      '<div class="idbar">' + cells.map(p => '<div class="idcell"><dt>' + esc(p[0]) + '</dt><dd>' + esc(p[1]) + '</dd></div>').join('') + '</div></div>' +
    '<div class="section"><div class="section-head"><h2>Переписка</h2>' +
      '<span class="hint">по времени; traceId открывает разбор запроса, sessionId — диалог' + (breaks ? '; линия — переход в другую сессию' : '') + '</span></div>' +
      '<div class="chat">' + msgs + '</div></div>';
  host.querySelectorAll('.mtrace').forEach(b => b.onclick = () => openTrace(+b.dataset.ti, b.dataset.seg));
  host.querySelectorAll('.msess').forEach(b => b.onclick = () => {
    STATE.group = 'session'; STATE.session = b.dataset.s;
    renderTabs(); renderReport();
    const d = document.querySelector('#report .dossier');
    if(d) d.scrollIntoView({behavior: 'smooth', block: 'start'});
  });
}

/* A list row opens its item on click, Enter or Space — but its words (traceId, question,
   CUS, name) stay selectable: a click that ends a text selection inside the row does
   nothing, and a click on the row already open does not rebuild the list, so a
   double-click selects a word there. */
function rowPick(row, open){
  row.onclick = () => {
    const sel = window.getSelection && window.getSelection();
    if(sel && !sel.isCollapsed && String(sel).trim() && row.contains(sel.anchorNode)) return;
    open();
  };
  row.onkeydown = e => { if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); open(); } };
}

/* the «LLM» buttons of every list row */
function wireLlm(){
  document.querySelectorAll('#tabs .tabdl.llm').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const sc = b.dataset.scope;
    exportForLlm(sc, sc === 'trace' ? +b.dataset.key : b.dataset.key, b);
  });
}

/* from the dialog to the analysis of one trace (and its question, if it has several) */
function openTrace(ti, seg){
  STATE.group = 'trace';
  STATE.active = ti;
  renderTabs(); renderReport();
  if(seg != null){
    const tab = document.querySelector('#segtabs .tab[data-seg="' + seg + '"]');
    if(tab) tab.click();
  }
  const d = document.querySelector('#report .dossier');
  if(d) d.scrollIntoView({behavior: 'smooth', block: 'start'});
}

function renderTabs(){
  renderBudget();
  const tabs = $('#tabs');
  if(!STATE.traces.length){ tabs.classList.add('hidden'); tabs.innerHTML = ''; return; }
  tabs.classList.remove('hidden');
  const traceIds = uniqueTraceIds(STATE.traces);
  const sessions = buildSessions();
  const customers = buildCustomers();
  const group = STATE.group === 'session' || STATE.group === 'cus' ? STATE.group : 'trace';
  const bySession = group !== 'trace';
  const none = sessions.length ? '' : ' disabled title="ни в одном трейсе не найдено сообщение клиента"';
  const head = '<div class="tabs-head">' +
    '<div class="groupby" role="tablist" aria-label="Группировка">' +
      '<button type="button" role="tab" data-g="trace" aria-selected="' + (group === 'trace') + '">по traceId<span class="count">' + STATE.traces.length + '</span></button>' +
      '<button type="button" role="tab" data-g="session" aria-selected="' + (group === 'session') + '"' + none +
        '>по sessionId<span class="count">' + sessions.length + '</span></button>' +
      '<button type="button" role="tab" data-g="cus" aria-selected="' + (group === 'cus') + '"' + none +
        '>по CUS<span class="count">' + customers.length + '</span></button>' +
    '</div>' +
    (bySession ? '' :
    '<button class="traceids-dl" id="traceidsdl" type="button"' + (traceIds.length ? '' : ' disabled') +
    ' title="Выгрузить уникальные traceId (' + traceIds.length + ')"' +
    ' aria-label="Выгрузить уникальные traceId">' + DL_ICON +
    '<span>Выгрузить уникальные traceId</span><span class="count">' + traceIds.length + '</span></button>') + '</div>';
  const wireHead = () => tabs.querySelectorAll('.groupby button').forEach(b => b.onclick = () => {
    if(b.disabled || group === b.dataset.g) return;
    // keep what is on screen: the dialog / the client of the trace (or dialog) being viewed
    const fromTrace = group === 'trace';
    const cur = fromTrace ? null : group === 'session'
      ? (sessions.find(x => x.key === STATE.session) || {}).items
      : (customers.find(x => x.key === STATE.cus) || {}).items;
    const pick = list => list.find(x => fromTrace ? x.items.some(it => it.ti === STATE.active)
                                                  : (cur || []).some(it => x.items.indexOf(it) >= 0)) || list[0];
    STATE.group = b.dataset.g;
    if(STATE.group === 'session'){ const s = pick(sessions); STATE.session = s ? s.key : null; }
    if(STATE.group === 'cus'){ const c = pick(customers); STATE.cus = c ? c.key : null; }
    renderTabs(); renderReport();
  });
  if(group === 'cus'){
    tabs.innerHTML = head + customers.map(c =>
      '<div class="tabrow' + (c.key === STATE.cus ? ' on' : '') + '">' +
      '<div class="tab ctab" role="tab" tabindex="0" data-c="' + esc(c.key) + '" aria-selected="' + (c.key === STATE.cus) + '">' +
        '<span class="ttime">' + esc(fmtStamp(new Date(c.from))) + '</span>' +
        '<span class="tmid">' +
          '<span class="tid">' + esc(c.cus || 'CUS не найден') + '</span>' +
          (c.fio ? '<span class="tfio">- ' + esc(c.fio) + '</span>' : '') +
          (c.channels.length ? '<span class="tcus">- ' + esc(c.channels.join(', ')) + '</span>' : '') +
        '</span>' +
        '<span class="tnum">' + c.sessions.length + ' сесс. · ' + c.items.length + ' сообщ. · ' + c.traces.length + ' traceId</span>' +
      '</div>' + '<button class="tabdl llm" data-scope="cus" data-key="' + esc(c.key) + '" title="Скачать выжимку для анализа в LLM (Markdown): запрос, путь по сервисам, ходы модели, вызовы инструментов, ответ" aria-label="Выжимка для LLM">' + DL_ICON + '<span class="tabdl-l">LLM</span></button>' + '</div>').join('');
    wireHead();
    tabs.querySelectorAll('.ctab').forEach(b => rowPick(b, () => {
      if(STATE.cus === b.dataset.c) return;
      STATE.cus = b.dataset.c; renderTabs(); renderReport();
    }));
    wireLlm();
    return;
  }
  if(bySession){
    tabs.innerHTML = head + sessions.map(s =>
      '<div class="tabrow' + (s.key === STATE.session ? ' on' : '') + '">' +
      '<div class="tab stab" role="tab" tabindex="0" data-s="' + esc(s.key) + '" aria-selected="' + (s.key === STATE.session) + '">' +
        '<span class="ttime">' + esc(fmtStamp(new Date(s.from))) + '</span>' +
        '<span class="tmid">' +
          '<span class="tid">' + esc(s.id || 'sessionId не найден') + '</span>' +
          (s.channel ? '<span class="tcus">- ' + esc(s.channel) + '</span>' : '') +
          (s.cus ? '<span class="tcus">- ' + esc(s.cus) + '</span>' : '') +
          (s.fio ? '<span class="tfio">- ' + esc(s.fio) + '</span>' : '') +
        '</span>' +
        '<span class="tnum">' + s.messages + ' сообщ. · ' + s.traces.length + ' traceId</span>' +
      '</div>' + '<button class="tabdl llm" data-scope="session" data-key="' + esc(s.key) + '" title="Скачать выжимку для анализа в LLM (Markdown): запрос, путь по сервисам, ходы модели, вызовы инструментов, ответ" aria-label="Выжимка для LLM">' + DL_ICON + '<span class="tabdl-l">LLM</span></button>' + '</div>').join('');
    wireHead();
    tabs.querySelectorAll('.stab').forEach(b => rowPick(b, () => {
      if(STATE.session === b.dataset.s) return;
      STATE.session = b.dataset.s; renderTabs(); renderReport();
    }));
    wireLlm();
    return;
  }
  tabs.innerHTML = head +
    STATE.traces.map((t, i) => {
    const l = tabLabel(t);
      const full = [l.id, l.repeat ? 'повтор ' + l.repeat : '', l.q, l.cus, l.fio]
      .filter(Boolean).join(' - ');
    // the row is a pair of siblings, not nested buttons: the tab selects the trace,
    // the trailing one downloads it
    return '<div class="tabrow' + (i === STATE.active ? ' on' : '') + '">' +
    '<div class="tab" role="tab" tabindex="0" data-i="' + i + '" title="' + esc(full) + '" aria-selected="' + (i === STATE.active) + '">' +
    '<span class="ttime">' + esc(fmtStamp(t.meta.from)) + '</span>' +
    '<span class="tmid">' +
      '<span class="tid">' + esc(l.id) + '</span>' +
      (l.repeat ? '<span class="trep" title="одно и то же обращение, отправленное повторно">' +
                  '↻ ' + esc(l.repeat) + '</span>' : '') +
     (t.qualityRun ? '<span class="tq">- Прогон оценки качества</span>' :
        l.q ? '<span class="tq">- ' + esc(l.q) + '</span>' :
       t.meta.inbound ? '<span class="tq tnotext">- текст сообщения не записан</span>' : '') +
      (l.cus ? '<span class="tcus">- ' + esc(l.cus) + '</span>' : '') +
      (l.fio ? '<span class="tfio">- ' + esc(l.fio) + '</span>' : '') +
    '</span>' +
    '<span class="tnum">' +
    ((t.linked || []).length ? '<span class="tlinked" title="' + esc('Собран из traceId:\n' + [t.traceId].concat(t.linked.map(l => l.traceId + ' — ' + l.what)).join('\n')) + '">+' +
      t.linked.length + ' traceId</span>' : '') +
    t.stats.records + ' зап.</span></div>' +
    '<button class="tabdl" data-i="' + i + '" data-what="html" title="Сохранить HTML-отчёт только по этому traceId' +
      ((t.linked || []).length ? ' (вместе со связанными)' : '') + '" aria-label="Сохранить HTML-отчёт по этому traceId">' +
      DL_ICON + '<span class="tabdl-l">HTML</span></button>' +
    '<button class="tabdl llm" data-scope="trace" data-key="' + esc(String(i)) + '" title="Скачать выжимку для анализа в LLM (Markdown): запрос, путь по сервисам, ходы модели, вызовы инструментов, ответ" aria-label="Выжимка для LLM">' + DL_ICON + '<span class="tabdl-l">LLM</span></button>' +
    '<button class="tabdl" data-i="' + i + '" data-what="json" title=""Выгрузить логи этого traceId в JSON (' +
      t.stats.records + ')" aria-label="Выгрузить логи этого traceId в JSON">' + DL_ICON + '<span class="tabdl-l">JSON</span></button>' +
    '</div>';
  }).join('');
  wireHead();
  tabs.querySelectorAll('.tab').forEach(b => rowPick(b, () => {
    if(STATE.active === +b.dataset.i) return;
    STATE.active = +b.dataset.i; renderTabs(); renderReport();
  }));
  tabs.querySelectorAll('.tabdl:not(.llm)').forEach(b => b.onclick = e => {
    e.stopPropagation();
    if(b.dataset.what === 'html') saveReport(+b.dataset.i, b);
    else exportTrace(+b.dataset.i);
  });
  wireLlm();
  const traceIdsDl = tabs.querySelector('#traceidsdl');
  if(traceIdsDl) traceIdsDl.onclick = exportUniqueTraceIds;
}

/* start of a trace, for the chronologically ordered tab strip. Dumps routinely span
   several days, so the date is part of it. */
function fmtStamp(d){
  if(!d) return '—';
  const p = n => String(n).padStart(2, '0');
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function fmtRel(s){
  if(s < 10) return '+' + s.toFixed(2) + 'с';
  return '+' + s.toFixed(1) + 'с';
}
function fmtMs(ms){
  if(ms == null) return '';
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' с' : Math.round(ms) + ' мс';
}
/* wall-clock time of an event: HH:MM:SS.mmm */
function fmtAbs(ms){
  if(ms == null || !isFinite(ms)) return '';
  const d = new Date(ms), p = (n, w) => String(n).padStart(w || 2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
}
/* start/end of a step: startTs when the span is known, otherwise derived from duration */
function evSpan(e){
  if(e.startTs != null) return {start: e.startTs, end: e.ts};
  if(e.ms != null) return {start: e.ts - e.ms, end: e.ts};
  return {start: e.ts, end: null};
}
/* Lay out something that looks like JSON but does not parse — Kibana cuts long records
   mid-object, masking replaces numbers with *MASKED_X*, some payloads carry a trailing
   tail of their own. Nothing here is parsed: the text is walked character by character,
   strings are passed through untouched, and the structural characters get the line
   breaks and indentation. Whatever is left when the text ends simply ends. */
function prettyLoose(src){
  const s = String(src);
  let out = '', ind = 0, inStr = false, esc = false, cut = false;
  const nl = n => '\n' + '  '.repeat(Math.max(0, n));
  const nextNonWs = i => { while(i < s.length && /\s/.test(s[i])) i++; return i; };
  for(let i = 0; i < s.length; i++){
    const c = s[i];
    if(inStr){
      out += c;
      if(esc) esc = false;
      else if(c === '\\') esc = true;
      else if(c === '"') inStr = false;
      continue;
    }
    if(c === '"'){ inStr = true; out += c; continue; }
    if(c === '{' || c === '['){
      const j = nextNonWs(i + 1), close = c === '{' ? '}' : ']';
      if(s[j] === close){ out += c + close; i = j; continue; }   // keep {} and [] on one line
      out += c; ind++; out += nl(ind); i = j - 1; continue;
    }
    if(c === '}' || c === ']'){
      ind--; out = out.replace(/[ \n]+$/, '');
      out += nl(ind) + c; continue;
    }
    if(c === ','){ out += c; out += nl(ind); i = nextNonWs(i + 1) - 1; continue; }
    if(c === ':'){ out += ': '; i = nextNonWs(i + 1) - 1; continue; }
    if(/\s/.test(c)) continue;      // whitespace outside strings carries nothing
    out += c;
  }
  if(inStr || ind > 0) cut = true;   // ended inside a string or with brackets still open
  return {text: out, cut: cut};
}
/* JSON.stringify when it parses; otherwise, for anything that starts like JSON, the
   loose layout above; plain text is returned as it is. */
function prettyInfo(txt){
  const o = safeJson(txt);
  if(o){ try { return {text: JSON.stringify(o, null, 2), loose: false, cut: false}; } catch(e){} }
  const raw = String(txt == null ? '' : txt);
  const t = raw.trim();
  if(t.charAt(0) === '{' || t.charAt(0) === '['){
    const r = prettyLoose(t);
    return {text: r.text, loose: true, cut: r.cut};
  }
  return {text: raw, loose: false, cut: false};
}
function pretty(txt){ return prettyInfo(txt).text; }
function payloadBlock(label, txt, cls){
  if(!txt) return '';
  const r = prettyInfo(txt);
  const mark = r.loose ? '<span class="paymark" title="' +
    (r.cut ? 'JSON не закрыт — запись обрезана в выгрузке. Показан как есть, с отступами'
           : 'JSON не разбирается (маскирование или посторонний текст). Показан как есть, с отступами') +
    '">' + (r.cut ? 'обрезан' : 'не разбирается') + '</span>' : '';
  return '<details class="pay' + (cls ? ' ' + cls : '') + '"><summary>' + esc(label) + mark + '</summary>' +
         '<pre class="json' + (r.loose ? ' loose' : '') + '">' + esc(r.text) + '</pre></details>';
}

function renderReport(){
  const host = $('#report');
  if(!STATE.traces.length){ host.innerHTML = ''; return; }
  if(STATE.group === 'session') return renderSession();
  if(STATE.group === 'cus') return renderCustomer();
  const tr = STATE.traces[STATE.active];
  const m = tr.meta, ctx = m.ctx || {};

  // the client profile carries the name in pieces, and not every dump has all three
  const fio = [ctx.lastName, ctx.firstName, ctx.middleName].filter(Boolean).join(' ').trim()
              || (ctx.nickname || '').trim();
  const systemCell = ['system_id', (m.systemIds || []).slice(0, 3).join(' · ') || '—'];
  const clientCells = [
    ['messageId', m.messageId || '—'],
    ['ФИО', fio || '—'],
    ['cus', (tr.userQ && tr.userQ.cus) || ctx.cus || '—'],
    ['sessionId', m.channelSession || (tr.userQ && tr.userQ.session) || m.sessionGuess || '—'],
    // AIAD_CHAT: the dialog is externalSessionId, the bot opens its own session per message
    (m.channelSession && tr.userQ && tr.userQ.session && tr.userQ.session !== m.channelSession)
      ? ['сессия флоу', tr.userQ.session] : null,
    // channel_id (UAI_CHAT, AIAD_CHAT…) and the client app it came from (AM, MT, NEW_CLICK…)
    ['канал', [ctx.sourceChannel || (tr.userQ && tr.userQ.channel), ctx.channelApp]
                .filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' · ') || '—'],
    systemCell,
    // selectedSkill / selectedChip exist only when the client started from a skill or a chip;
    // a question typed by hand carries neither
    ['скилл клиента', [ctx.selectedSkill ? 'скилл ' + ctx.selectedSkill : '', ctx.selectedChip ? 'чип ' + ctx.selectedChip : '']
                        .filter(Boolean).join(' · ') || (ctx.profileSeen ? 'не выбран' : '—')],
    ['устройство', ctx.deviceModel || (tr.userQ && tr.userQ.os) || '—'],
    ['сегмент', ctx.segment || (tr.userQ && tr.userQ.segment) || '—']
  ];
  const qa = tr.quality;
  const targetCells = (tr.qualityRun && qa?.evaluatedTraceIds || []).map(id => {
    const target = STATE.traces.findIndex(t => !t.qualityRun &&
      (t.traceId === id || (t.linked || []).some(link => link.traceId === id)));
    const status = target < 0 ? 'В выгрузке только ссылка арбитра' :
      '<button type="button" class="foldbtn" data-evaluated-trace="' + target + '">Открыть записи</button>';
    return ['Оцениваемый traceId (Langfuse)', id, status];
  });
  const idcells = [
    [tr.qualityRun ? 'traceId прогона арбитра' : 'traceId', tr.traceId],
    ...(tr.qualityRun ? [...targetCells, systemCell, ['MCP по вопросу клиента', 'По этому прогону определить нельзя']] : clientCells),
    ['начало', m.from ? m.from.toLocaleString('ru-RU') : '—'],
    ['длительность', (m.durationMs / 1000).toFixed(1) + ' с']
  ].filter(Boolean).concat((tr.linked || []).length ? [['связанные traceId', tr.linked.map(l => l.traceId + ' (' + l.what + ')').join('\n')]] : [])
  .map(([label, value, status]) => '<div class="idcell"><dt>' + esc(label) + '</dt><dd>' + esc(value) +
    (status ? '<div class="meta">' + status + '</div>' : '') + '</dd></div>').join('');

  // verdict / stats / answer are rendered from a source so they can be swapped per request
  const verdictHtml = f =>
    '<div class="verdict"><div class="verdict-head">Что произошло</div>' +
    f.map(x => '<div class="finding ' + x.level + '"><span class="dot"></span><div>' + x.text + '</div></div>').join('') +
    '</div>';
  const fmtN = n => Math.round(n).toLocaleString('ru-RU');
  const statCard = s => '<div class="stat ' + s[2] + '"' + (s[4] ? ' title="' + esc(s[4]) + '"' : '') + (s[5] ? ' ' + s[5] : '') + '>' +
    '<div class="v">' + esc(s[1]) + '</div><div class="k">' + esc(s[0]) + '</div>' +
    [].concat(s[3] || []).map(x => typeof x === 'string'
      ? '<div class="sub">' + esc(x) + '</div>'
      : '<div class="sub ' + x.cls + '">' + esc(x.text) + '</div>').join('') + '</div>';
  const tokCards = st => st.tokTurns ? [
    ['токенов всего', fmtN(st.tokens), '', 'вход ' + fmtN(st.tokIn) + ' · выход ' + fmtN(st.tokOut),
     'Сумма total_tokens по всем ходам LLM этого traceId'],
    ['токенов на ход LLM', fmtN(st.tokens / st.tokTurns), '', 'среднее по ' + st.tokTurns + ' ход.',
     'Сумма токенов, делённая на число ходов LLM с известными токенами'],
    ['самый большой ход LLM', fmtN(st.tokMax.tokens), 'jump',
     [st.tokMax.title || 'ход модели',
      fmtRel(st.tokMax.rel || 0) + ' · вход ' + fmtN(st.tokMax.tokIn) + ' · выход ' + fmtN(st.tokMax.tokOut)],
     'Самый дорогой по токенам вызов модели в этом traceId' + (st.tokMax.model ? ' (' + st.tokMax.model + ')' : '') +
       '. Нажмите, чтобы перейти к нему в хронике', 'data-jump-ts="' + st.tokMax.ts + '"']
  ] : [
    ['токенов всего', '—', '', 'в логах нет usage'],
    ['токенов на ход LLM', '—', '', ''],
    ['самый большой ход LLM', '—', '', '']
  ];
  /* bytes as the eye reads them; exact count goes to the tooltip */
  const fmtB = b => b < 1024 ? fmtN(b) + ' Б' :
    b < 1048576 ? (b / 1024).toLocaleString('ru-RU', {maximumFractionDigits: 1}) + ' КБ' :
    (b / 1048576).toLocaleString('ru-RU', {maximumFractionDigits: 2}) + ' МБ';
  const t0 = tr.records[0] ? tr.records[0].ts : 0;
  /* one labelled row of size cards: "MCP" / "LLM" on the left, cards in 4 columns */
  const sizeRow = (label, cards, empty) => '<div class="szlabel">' + esc(label) + '</div>' +
    (cards ? cards.map(statCard).join('') + '<div class="szpad"></div>'.repeat(Math.max(0, 4 - cards.length))
           : '<div class="szempty">' + esc(empty) + '</div>');
  const sizeGroup = (cap, rows, all) => '<div class="tokgroup szgroup' + (all ? ' all' : '') + '">' +
    '<div class="stats-cap">' + esc(cap) + '</div><div class="szgrid">' + rows.join('') + '</div></div>';
  const traceSizeCards = (z, what, kind) => z.n ? [
    ['всего', fmtB(z.bytes), '', 'в ' + fmtN(z.n) + ' ответ.', fmtN(z.bytes) + ' байт'],
    ['на ответ', fmtB(z.bytes / z.n), '', 'среднее по ' + fmtN(z.n) + ' ответ.', fmtN(Math.round(z.bytes / z.n)) + ' байт'],
    ['самый большой ответ', fmtB(z.max.bytes), 'jump',
     [z.max.tool || what, fmtRel((z.max.ts - t0) / 1000)],
     fmtN(z.max.bytes) + ' байт. Нажмите, чтобы перейти к нему в хронике',
     'data-jump-kind="' + kind + '" data-jump-ts="' + z.max.ts + '"']
  ] : null;
  const sizeHtml = (st, label) => {
    const z = st.sizes || {mcp: {n: 0}, llm: {n: 0}};
    return sizeGroup('Content-length ответов · ' + (label || 'этот traceId'), [
      sizeRow('MCP', traceSizeCards(z.mcp, 'ответ инструмента', 'mcp'), 'вызовов инструментов с размером ответа нет'),
      sizeRow('LLM', traceSizeCards(z.llm, 'ответ модели', 'llm'), 'размер ответов модели в этих логах не пишется')
    ]);
  };
  function allSizeOf(){
    const pick = k => {
      let bytes = 0, n = 0, traces = 0, top = null, topTrace = -1;
      STATE.traces.forEach((t, i) => {
        const z = t.stats && t.stats.sizes && t.stats.sizes[k];
        if(!z || !z.n) return;
        bytes += z.bytes; n += z.n; traces++;
        if(!top || z.max.bytes > top.bytes){ top = z.max; topTrace = i; }
      });
      if(!n) return null;
      const id = STATE.traces[topTrace].traceId;
      return [
        ['всего', fmtB(bytes), '', 'в ' + fmtN(n) + ' ответ.', fmtN(bytes) + ' байт по всем traceId'],
        ['в среднем на traceId', fmtB(bytes / traces), '', 'по суммам, ÷ ' + fmtN(traces) + ' traceId',
         'Среднее по суммам (traceId без таких ответов не учитываются)'],
        ['в среднем на ответ', fmtB(bytes / n), '', 'по ' + fmtN(n) + ' ответ.', fmtN(Math.round(bytes / n)) + ' байт'],
        ['самый большой ответ', fmtB(top.bytes), 'jump',
         [{text: id, cls: 'mono'}].concat(top.tool ? [top.tool] : []),
         fmtN(top.bytes) + ' байт, traceId ' + id + '. Нажмите, чтобы открыть этот трейс',
         'data-jump-trace="' + topTrace + '" data-jump-kind="' + k + '" data-jump-ts="' + top.ts + '"']
      ];
    };
    return sizeGroup('Content-length ответов · все traceId · ' + fmtN(STATE.traces.length), [
      sizeRow('MCP', pick('mcp'), 'вызовов инструментов с размером ответа нет'),
      sizeRow('LLM', pick('llm'), 'размер ответов модели в этих логах не пишется')
    ], true);
  }
  const tokGroup = (cap, cards) => '<div class="tokgroup"><div class="stats-cap">' + esc(cap) + '</div>' +
    '<div class="stats">' + cards.map(statCard).join('') + '</div></div>';
  const statsHtml = (st, label) => '<div class="stats">' + [
    ['зап. в трейсе', st.records, ''],
    [tr.qualityRun ? 'ходов LLM арбитра' : 'ходов LLM', st.llm, ''],
    ['саб-агентов', st.subs, ''],
    [tr.qualityRun ? 'вызовов MCP в прогоне арбитра' : 'вызовов MCP', st.mcp, !tr.qualityRun && st.mcp === 0 ? 'hl' : ''],
    ['ходов в core', st.core || 0, ''],
    ['чанков RAG', st.rag, ''],
    ['секунд', st.seconds.toFixed(1), '']
  ].map(statCard).join('') + '</div>' +
    '';
  // tokens and response sizes of one request, next to the all-traces yardstick
  const tokInner = (st, label) =>
    '<div class="tokrow">' + tokGroup('Токены · ' + (label || 'этот traceId'), tokCards(st)) + allTokHtml + '</div>' +
    '<div class="tokrow">' + sizeHtml(st, label) + allSizeHtml + '</div>';

  // the same token counters over every traceId loaded — a yardstick for this one
  function allTokOf(){
    const all = STATE.traces.map(t => t.stats || {});
    const withTok = all.filter(st => st.tokTurns > 0);
    const sum = withTok.reduce((a, st) => a + st.tokens, 0);
    const turns = withTok.reduce((a, st) => a + st.tokTurns, 0);
    const cap = 'Все traceId · ' + fmtN(all.length) +
      (withTok.length !== all.length ? ' (с токенами — ' + fmtN(withTok.length) + ')' : '');
    // the single most expensive model turn across every loaded traceId, and whose it was
    let top = null, topTrace = -1;
    STATE.traces.forEach((t, i) => {
      const mx = t.stats && t.stats.tokMax;
      if(mx && (!top || mx.tokens > top.tokens)){ top = mx; topTrace = i; }
    });
    const topId = topTrace >= 0 ? STATE.traces[topTrace].traceId : '';
    // distinct clients over every traceId: each request's cus plus the profile's one
    const cusSet = new Set(), cusTraces = new Set();
    STATE.traces.forEach((t, i) => {
      [t.userQ].concat(t.userQs || []).map(q => q && q.cus)
        .concat([t.meta && t.meta.ctx && t.meta.ctx.cus])
        .forEach(c => {
          c = String(c == null ? '' : c).trim();
          if(c && !/MASKED/.test(c)){ cusSet.add(c); cusTraces.add(i); }
        });
    });
    const cusCard = ['уникальных CUS', cusSet.size ? fmtN(cusSet.size) : '—', '',
      cusSet.size ? 'в ' + fmtN(cusTraces.size) + ' из ' + fmtN(STATE.traces.length) + ' traceId' : 'cus в логах не найден',
      'Сколько разных клиентов (cus) встречается во всех загруженных traceId'];
    const cards = withTok.length ? [
      ['токенов всего', fmtN(sum), '', 'вход ' + fmtN(withTok.reduce((a, st) => a + st.tokIn, 0)) +
        ' · выход ' + fmtN(withTok.reduce((a, st) => a + st.tokOut, 0)),
       'Сумма токенов по всем traceId'],
      ['в среднем на traceId', fmtN(sum / withTok.length), '', 'по суммам, ÷ ' + withTok.length + ' traceId',
       'Среднее по суммам: сколько токенов в среднем уходит на один traceId (traceId без ходов LLM не учитываются)'],
      ['в среднем на ход LLM', fmtN(sum / turns), '', 'по ' + turns + ' ход.',
       'Сумма токенов по всем traceId, делённая на общее число ходов LLM'],
      ['самый большой ход LLM', fmtN(top.tokens), 'jump',
       [{text: topId, cls: 'mono'}, top.title || 'ход модели',
        'вход ' + fmtN(top.tokIn) + ' · выход ' + fmtN(top.tokOut)],
       'Самый дорогой по токенам вызов модели среди всех traceId: ' + topId +
         '. Нажмите, чтобы открыть этот трейс',
       'data-jump-trace="' + topTrace + '" data-jump-ts="' + top.ts + '"'],
      cusCard
    ] : [['токенов всего', '—', '', 'в логах нет usage'], cusCard];
    return tokGroup(cap, cards).replace('class="tokgroup"', 'class="tokgroup all"');
  }
  /* The answer as the user saw it, except for the pieces that were not prose: a chip row
     and an instrument card are things we only describe. Mark those so nobody reads
     "[карточка] …" as something the assistant actually wrote, and let them open to the
     JSON node behind them. */
  const answerBody = answerBodyHtml;
  const answerHtml = (ans, parts) => ans ?
    '<div class="section"><div class="section-head"><h2>Что получил пользователь</h2>' +
    '<span class="hint">подсвеченное — не текст ответа, а виджеты; нажмите, чтобы увидеть их JSON</span></div>' +
    answerBody(parts, ans) + '</div>' : '';

  // one traceId can carry several user questions; split the chronicle by them
  const questions = (tr.userQs && tr.userQs.length) ? tr.userQs : (tr.userQ ? [tr.userQ] : []);
  const multiQ = questions.length > 1;
  const segOf = ts => {
    let idx = 0;
    for(let i = 0; i < questions.length; i++){ if(ts >= questions[i].ts) idx = i; else break; }
    return idx;
  };

  const total = Math.max(m.durationMs, 1);
  const rows = tr.events.map(e => {
    const ind = e.depth * 26;
    const bar = (() => {
      const st = (e.startTs != null ? e.startTs : e.ts) - (tr.records[0] ? tr.records[0].ts : 0);
      const dur = e.ms != null ? e.ms : 0;
      const left = Math.max(0, Math.min(100, st / total * 100));
      const w = Math.max(1.2, Math.min(100 - left, dur / total * 100));
      const k = (e.kind === 'mcp' || e.kind === 'mcpwrap') ? 'k-mcp' : e.kind === 'rag' ? 'k-rag' :
                e.kind === 'llm' ? 'k-llm' : e.kind === 'core' ? 'k-core' :
                e.kind === 'route' ? 'k-route' : 'k-sub';
      return '<div class="bar ' + k + '"><span style="left:' + left.toFixed(2) + '%;width:' + w.toFixed(2) + '%"></span></div>' +
             (e.ms != null ? '<div class="dur">' + esc(fmtMs(e.ms)) + '</div>' : '');
    })();

    let inner = '<span class="chip ' + e.chipClass + '">' + esc(e.chip) + '</span>' +
                '<span class="title">' + esc(e.title) + (e.name ? '<span class="name">' + esc(e.name) + '</span>' : '') + '</span>';
    if(e.under) inner += '<div class="meta">внутри <b>' + esc(e.under) + '</b></div>';
    if(e.meta) inner += '<div class="meta">' + esc(e.meta) + '</div>';
    if(e.usage && e.usage.total_tokens) inner += '<div class="meta">токены: ' + e.usage.prompt_tokens + ' → ' + e.usage.completion_tokens + '</div>';
    if(e.kind === 'answer' && e.parts) inner += answerBody(e.parts, e.quote);
    else if(e.quote) inner += '<div class="quote' + (e.full ? ' full' : '') + '">' + esc(e.quote) + '</div>';
    if(e.error) inner += payloadBlock('ошибка', e.error, 'err');
    if(e.calls) inner += e.calls.map(c => payloadBlock('аргументы ' + c.name, c.args)).join('');
    if(e.params) inner += payloadBlock('параметры запроса', e.params);
    if(e.result) inner += payloadBlock('ответ инструмента', e.result);
    if(e.payload) inner += payloadBlock('полезная нагрузка', e.payload);
    if(e.detail) inner += payloadBlock('что делал сервис', e.detail);

    const sp = evSpan(e);
    const hasEnd = sp.end != null && sp.end > sp.start;
    const clock = '<div class="clock" title="' + esc('начало ' + fmtAbs(sp.start) +
                    (hasEnd ? ' · конец ' + fmtAbs(sp.end) + ' · ' + fmtMs(sp.end - sp.start) : '')) + '">' +
                  esc(fmtRel(e.rel)) +
                  '<div class="abs"><span>' + esc(fmtAbs(sp.start)) + '</span>' +
                  (hasEnd ? '<span class="to">' + esc(fmtAbs(sp.end)) + '</span>' : '') +
                  '</div></div>';

    return '<div class="row' + (e.minor ? ' minor' : '') + '" data-seg="' + segOf(e.ts) + '"' +
           (e.kind === 'llm' ? ' data-llm-ts="' + e.ts + '"' : '') +
           ' data-kind="' + e.kind + '" data-ts="' + e.ts + '">' + clock +
           '<div class="body d' + e.depth + '" style="--ind:' + ind + 'px"><div class="inner">' + inner + '</div></div>' +
           '<div class="track">' + bar + '</div></div>';
  }).join('');

  const qBlock = questions.length ? questions.map((q, i) =>
      '<p class="question">' + (multiQ ? '<span class="q-num">' + (i + 1) + '</span>' : '') +
      '<span class="q-mark">«</span>' + esc(q.text.trim()) + '<span class="q-mark">»</span></p>'
    ).join('') :
    '<p class="question"><span class="q-mark">«</span>' + (m.inbound ? 'текст сообщения в логах не записан' : 'запрос не найден в выгрузке') +
    '<span class="q-mark">»</span></p>';

  const segTabs = multiQ ?
    '<div class="tabs segtabs" id="segtabs" role="tablist">' +
      '<button class="tab" data-seg="all" role="tab" aria-selected="false">Все</button>' +
      questions.map((q, i) => {
        const t = q.text.trim();
        return '<button class="tab" data-seg="' + i + '" role="tab" aria-selected="' + (i === 0) + '">' +
               '№' + (i + 1) + ' · ' + esc(t.slice(0, 36)) + (t.length > 36 ? '…' : '') + '</button>';
      }).join('') +
    '</div>' : '';

  // per-request swappable blocks (aggregate "all" + one per question); default request 0 visible
  const segs = tr.segments || [];
  const seg = (id, html) => '<div data-segblock="' + id + '"' + (String(id) === '0' ? '' : ' class="hidden"') + '>' + html + '</div>';
  const verdictBlock = multiQ
    ? seg('all', verdictHtml(tr.findings)) + segs.map(s => seg(s.index, verdictHtml(s.findings))).join('')
    : verdictHtml(tr.findings);
  const allTokHtml = allTokOf();
  const allSizeHtml = allSizeOf();
  const statsBlock = multiQ
    ? seg('all', statsHtml(tr.stats)) + segs.map(s => seg(s.index, statsHtml(s.stats, 'запрос №' + (s.index + 1)))).join('')
    : statsHtml(tr.stats);
  // a folded section, closed until asked for and kept as the reader left it on the next trace
  const foldSection = (key, title, hint, body) =>
    '<details class="section fold" data-fold="' + key + '"' + (STATE.folds && STATE.folds[key] ? ' open' : '') + '>' +
    '<summary class="section-head"><h2>' + esc(title) + '</h2>' + (hint ? '<span class="hint">' + hint + '</span>' : '') + '</summary>' +
    body + '</details>';
  const tokBlock = foldSection('tokens', 'Токены и объём ответов', esc([
      tr.stats.tokens ? 'этот traceId: ' + fmtN(tr.stats.tokens) + ' ток.' : 'токены в логах не найдены',
      tr.stats.sizes && tr.stats.sizes.mcp && tr.stats.sizes.mcp.bytes ? 'ответы MCP ' + (b => b < 1024 ? b + ' Б' : b < 1048576 ? (b / 1024).toFixed(1).replace('.', ',') + ' КБ' : (b / 1048576).toFixed(2).replace('.', ',') + ' МБ')(tr.stats.sizes.mcp.bytes) : '',
      STATE.traces.length > 1 ? 'внутри — сравнение со всеми traceId' : ''
    ].filter(Boolean).join(' · ')),
    multiQ ? seg('all', tokInner(tr.stats)) + segs.map(s => seg(s.index, tokInner(s.stats, 'запрос №' + (s.index + 1)))).join('')
           : tokInner(tr.stats));
  const answerBlock = multiQ
    ? seg('all', answerHtml(tr.finalAnswer, tr.answerParts)) +
      segs.map(s => seg(s.index, answerHtml(s.finalAnswer, s.answerParts))).join('')
    : answerHtml(tr.finalAnswer, tr.answerParts);

  // ---- sub-agents: what each one had on hand and what it actually used
  const agentCard = (a, root) => {
    const badge = root ? '<span class="badge root">оркестратор</span>' :
      a.calls ? '<span class="badge ok">вызван' + (a.calls > 1 ? ' ×' + a.calls : '') + '</span>' :
                '<span class="badge planned">назначен планом, не вызван</span>';
    const set = a.toolset || [];
    const used = set.filter(t => t.count).length;
    const mcp = set.filter(t => t.kind === 'mcp').length;
    const meta = a.known
      ? 'выдано инструментов: ' + set.length + (a.partial ? '+' : '') +
        ' · из них MCP: ' + mcp + (a.partial ? '+' : '') + ' · вызвал: ' + used +
        (a.partial ? ' · запись в логах обрезана, набор может быть неполным' : '')
      : (set.length ? 'вызвал: ' + used + ' · выданный набор в логах не виден'
                    : 'ничего не вызывал · выданный набор в логах не виден');
    const chips = set.map(t =>
      '<span class="tool' + (t.count ? ' used' : '') + (t.kind === 'sub' ? ' sub' : '') + '">' +
      esc(t.name) + (t.count > 1 ? ' ×' + t.count : '') + '</span>').join('');
    return '<div class="agent ' + (root ? 'root' : a.calls ? 'used' : 'planned') + '">' +
      '<div class="agent-top"><span class="agent-name">' + esc(a.name) + '</span>' + badge +
      (a.ms ? '<span class="agent-ms">' + esc(fmtMs(a.ms)) + '</span>' : '') + '</div>' +
      '<div class="agent-meta">' + esc(meta) + '</div>' +
      (chips ? '<div class="agent-tools">' + chips + '</div>' : '') + '</div>';
  };
  const agents = (tr.mainAgent ? [agentCard(tr.mainAgent, true)] : [])
    .concat((tr.subAgents || []).map(a => agentCard(a, false)));
  const subInv = agents.length ? (
    '<div class="section"><div class="section-head"><h2>Саб-агенты</h2>' +
    '<span class="hint">что было выдано агенту и что он вызвал: зелёным — вызванные, синим — вложенные агенты</span></div>' +
    '<div class="agents">' + agents.join('') + '</div></div>'
  ) : '';

  // ---- MCP tools: grouped by server; who was given each tool and who called it
  const agentRef = (name, n) => '<span class="by-agent">' + esc(name) + '</span>' +
    (n > 1 ? '<span class="by-n">×' + n + '</span>' : '');
  const mcpInv = (tr.mcpGroups || []).length ? (
    '<div class="section"><div class="section-head"><h2>MCP-Tools</h2>' +
    '<span class="hint">зелёным — вызванные, с указанием вызвавшего агента; ниже — кому инструмент был выдан, но не понадобился</span></div>' +
    tr.mcpGroups.map(g => {
      const called = g.tools.filter(t => t.calls);
      const held = g.tools.filter(t => !t.calls && t.offeredTo.length);
      const idle = g.tools.filter(t => !t.calls && !t.offeredTo.length);
      return '<div class="mcp-group">' +
        '<div class="mcp-srv"><span class="srv-name">' + esc(g.server) + '</span>' +
        '<span class="srv-meta">инструментов: ' + g.tools.length + ' · вызвано: ' + called.length +
        (held.length ? ' · выдано агентам без вызова: ' + held.length : '') +
        (g.apps.length ? ' · адаптер: ' + esc(g.apps.map(a => a.replace(/^alfagen-/, '')).join(', ')) : '') +
        '</span></div>' +
        (called.length ? '<div class="calls">' + called.map(t => {
          const idle2 = t.offeredTo.filter(w => !t.callers.some(c => c.name === w));
          return '<div class="callrow"><span class="tool used">' + esc(t.name) + '</span>' +
            '<span class="callmeta">' + (t.calls > 1 ? '×' + t.calls : '') +
            (t.calls > 1 && t.ms ? ' · ' : '') + (t.ms ? esc(fmtMs(t.ms)) : '') + '</span>' +
            '<span class="by">вызвал: ' + t.callers.map(c => agentRef(c.name, c.count)).join('') +
            (idle2.length ? '<span class="by-also">также выдан: ' + idle2.map(w => agentRef(w, 1)).join('') + '</span>' : '') +
            '</span></div>';
        }).join('') + '</div>' : '') +
        (held.length ? '<div class="calls held">' + held.map(t =>
          '<div class="callrow"><span class="tool' + (t.planned ? ' planned' : '') + '">' + esc(t.name) + '</span>' +
          '<span class="callmeta">не вызывался</span>' +
          '<span class="by">выдан: ' + t.offeredTo.map(w => agentRef(w, 1)).join('') + '</span></div>').join('') +
          '</div>' : '') +
        (idle.length ? '<details class="pay idle"><summary>ни одному агенту не выдавались: ' + idle.length + '</summary>' +
          '<div class="tools">' + idle.map(t =>
            '<span class="tool' + (t.planned ? ' planned' : '') + '">' + esc(t.name) +
            (t.planned ? ' — назначен планом, не вызван' : '') + '</span>').join('') +
          '</div></details>' : '') +
      '</div>';
    }).join('') + '</div>'
  ) : '';

  // ---- quality pipeline: the nightly verdict on this conversation. It runs hours after
  // the trace closes, so it gets a section of its own rather than rows in the chronicle,
  // where it would stretch the time scale past everything that actually happened.
  const qualityBlock = (() => {
    if(!qa) return '';
    // a dump can catch the pipeline at any point, so most of these are routinely absent —
    // show the ones that are known instead of a grid of dashes
    const known = [
      ['стратегия', qa.strategy],
      ['что оценивали', qa.kind],
      ['оценка', qa.score != null
          ? qa.score + (qa.rawScore != null && qa.rawScore !== qa.score ? ' (сырая ' + qa.rawScore + ')' : '')
          : (qa.rawScore != null ? 'сырая ' + qa.rawScore : null)],
      ['конфиг', qa.configVersion],
      ['batch', qa.batchId],
      ['pipeline item', qa.itemId],
      ['прогон', qa.from ? qa.from.toLocaleString('ru-RU') : null]
    ].filter(c => c[1] != null && c[1] !== '');
    const cells = known.length > 1
      ? '<div class="idbar" style="margin-top:14px">' + known.map(c =>
          '<div class="idcell"><dt>' + esc(c[0]) + '</dt><dd>' + esc(c[1]) + '</dd></div>').join('') + '</div>'
      : '';

    const verdicts = [];
    if(qa.humanReview){
      verdicts.push({level: 'note', text: 'Отправлено на ручную разметку в Label Studio' +
        (qa.humanReview.task ? ' — задача <code>#' + esc(qa.humanReview.task) + '</code>' : '') +
        (qa.humanReview.project ? ', проект <code>' + esc(qa.humanReview.project) + '</code>' : '') + '.'});
    }
    if(qa.autoAccept){
      verdicts.push({level: 'ok', text: 'Ответ принят автоматически и опубликован как few-shot пример' +
        (qa.autoAccept.store ? ' в <code>' + esc(qa.autoAccept.store) + '</code>' : '') + '.'});
    }
    if(qa.records && qa.score == null && qa.rawScore == null && !(qa.results || []).length){
      verdicts.push({level: 'note', text: qa.arbiterDone
        ? 'Арбитр отработал' + (qa.strategy ? ' по стратегии <code>' + esc(qa.strategy) + '</code>' : '') +
          ', но числовой оценки не выставил.'
        : qa.steps.length
          ? 'Трейс взят в работу, оценки в этой выгрузке ещё нет — она пишется позже, в логах арбитра.'
          : 'Коллектор выгружал этот трейс в quality-пайплайн' +
            (qa.from ? ' ' + esc(qa.from.toLocaleString('ru-RU')) : '') +
            ', но логов самой оценки в выгрузке нет.'});
    }
    if(qa.exampleId) verdicts.push({level: 'note', text: 'Идентификатор примера: <code>' + esc(qa.exampleId) + '</code>.'});

    const steps = qa.steps.length ? '<div class="qsteps">' + qa.steps.map(st =>
      '<div class="qstep"><span class="qtime">' + esc(fmtAbs(st.ts)) + '</span>' +
      '<span class="qtype">' + esc(st.type) + '</span>' +
      '<span class="qapp">' + esc(st.app.replace(/^aiagentscn-quality-/, '')) + '</span>' +
      '<span class="qtext">' + esc(st.text) + '</span></div>').join('') + '</div>' : '';

    const results = (qa.results || []).map(result => {
      const summary = [
        result.evaluatedTraceId ? 'Оцениваемый traceId ' + result.evaluatedTraceId : 'Оценка навыка',
        result.itemId ? 'задание ' + result.itemId : null,
        result.status,
        result.aggregateScore != null ? 'итоговая оценка ' + result.aggregateScore : null,
        result.successfulMetrics != null ? 'метрик рассчитано ' + result.successfulMetrics +
          (result.metricsCount != null ? ' из ' + result.metricsCount : '') : null,
        result.errorsCount != null ? 'ошибок ' + result.errorsCount : null,
        result.seconds != null ? fmtMs(+result.seconds * 1000) : null
      ].filter(Boolean);
      const metrics = result.metrics.length ? '<table class="raw"><thead><tr><th>Рубрика</th>' +
        '<th>Оценка</th><th>Исходный балл</th><th>Время</th></tr></thead><tbody>' +
        result.metrics.map(metric => '<tr><td><code>' + esc(metric.name) + '</code></td><td>' +
          esc(metric.score ?? '—') + '</td><td>' + esc(metric.rawScore ?? '—') + '</td><td>' +
          esc(metric.seconds != null ? fmtMs(+metric.seconds * 1000) : '—') + '</td></tr>').join('') +
        '</tbody></table>' : '';
      return '<div class="qsteps"><div class="qstep"><span class="qtext">' +
        summary.map(esc).join(' · ') + '</span></div>' + metrics + '</div>';
    }).join('');
    const score = (qa.results || []).length === 1 ? qa.results[0].aggregateScore ?? qa.score : qa.score;
    const scoreHint = score != null ? 'оценка ' + score + (qa.kind ? ' · ' + qa.kind : '') + ' · ' : '';
    return foldSection('quality', 'Оценка качества',
      esc(scoreHint) + (tr.qualityRun ? 'результаты прогона арбитра' :
        'результаты оценки диалога'),
      cells +
      (verdicts.length ? '<div class="verdict">' +
        verdicts.map(x => '<div class="finding ' + x.level + '"><span class="dot"></span><div>' + x.text + '</div></div>').join('') +
        '</div>' : '') +
      results + steps);
  })();

  const dialogue = qa?.dialogue;
  const dialogueBlock = dialogue ? '<div class="section" id="judge-dialogue">' +
    '<div class="section-head"><h2>Переписка из промптов арбитра</h2></div>' +
    '<div class="rawbar"><input type="search" aria-label="Найти вопрос в переписке" placeholder="Найти вопрос в переписке"></div>' +
    [['Запросы для оценки', dialogue.current], ['Предыдущая история', dialogue.history]]
      .filter(([, pairs]) => pairs.length).map(([label, pairs]) =>
        '<details class="pay qsteps" data-dialogue-group><summary>' + esc(label) + ' · ' + pairs.length + '</summary>' +
        pairs.map(pair => '<details class="pay" data-dialogue-pair><summary>' + esc(pair.question) + '</summary>' +
          answerBodyHtml(null, pair.answer) + '</details>').join('') + '</details>').join('') +
    '<p class="meta" data-no-matches hidden>Совпадений нет.</p></div>' : '';
  host.innerHTML =
    '<div class="dossier">' +
      '<div class="eyebrow">' + (tr.qualityRun ? 'Прогон оценки качества' :
        'О чём спросили' + (multiQ ? ' — запросов: ' + questions.length : '')) + '</div>' +
      (tr.qualityRun ? '' : qBlock) +
      '<div class="idbar">' + idcells + '</div>' +
      (tr.qualityRun ? '<p>События и счётчики относятся к работе арбитра. ' +
        'Для проверки CUS, запроса к MCP и ответа инструмента нужны логи обработки самого сообщения клиента.</p>' : '') +
    '</div>' +
    dialogueBlock +
    (multiQ ? segTabs : '') +
    (tr.qualityRun ? '' : '<div class="section"><div class="section-head"><h2>Вызовы MCP</h2>' +
      '<span class="hint">' + (tr.stats.mcp ? 'Подтверждено вызовов в traceId · ' + tr.stats.mcp : 'В хронике нет подтверждённых вызовов') + '</span>' +
      '<button type="button" class="foldbtn" id="show-mcp-contracts">Запросы и ответы MCP</button></div></div>') +
    (tr.findings.length ? verdictBlock : '') +
    (tr.qualityRun ? qualityBlock : '') +
    statsBlock +
    subInv +
    mcpInv +
    '<div class="section"><div class="section-head"><h2>Хроника</h2>' +
      '<span class="hint">' + (multiQ ? 'в трейсе несколько запросов — переключайте вкладки сверху' : 'отступ — глубина вызова, полоса справа — время') + '</span>' +
      '<span class="headtools">' +
        '<button type="button" class="foldbtn" id="foldopen">раскрыть все</button>' +
        '<button type="button" class="foldbtn close" id="foldshut">свернуть все</button>' +
      '</span></div>' +
      '<div class="spine" id="spine">' + (rows || '<div class="empty">Значимых событий не найдено.</div>') + '</div></div>' +
    (tr.errors.length ? '<div class="section"><div class="section-head"><h2>Сбои и предупреждения</h2>' +
      '<span class="hint">' + tr.errorTotal + ' записей, свёрнуты по одинаковым сигнатурам</span></div>' +
      '<div class="verdict" style="margin-top:14px">' + tr.errors.map(g =>
        '<div class="finding ' + (g.level === 'ERROR' ? 'warn' : 'note') + '"><span class="dot"></span><div>' +
        '<b>' + esc(g.level) + ' ×' + g.count + '</b> · <code>' + esc(String(g.logger).split('.').pop()) + '</code>' +
        '<div class="meta" style="margin-top:4px">' + esc(g.sample.replace(/\s+/g, ' ').slice(0, 260)) + '</div>' +
        '</div></div>').join('') + '</div></div>' : '') +
    contractsSection(tr) +
    (tr.qualityRun ? '' : answerBlock) +
    tokBlock +
    (tr.qualityRun ? '' : qualityBlock) +
    '<details class="section" id="rawfold"><summary class="section-head"><h2>Сырые записи</h2>' +
      '<span class="hint">' + tr.records.length + ' шт. в этом трейсе — нажмите, чтобы раскрыть</span></summary>' +
      '<div class="rawbar">' +
        '<input id="q" placeholder="поиск по тексту сообщения…">' +
        '<select id="fapp"></select><select id="flvl"></select>' +
      '</div><div id="rawtable"></div></details>';

  host.querySelectorAll('[data-evaluated-trace]').forEach(b => b.onclick = () => openTrace(+b.dataset.evaluatedTrace));
  const search = host.querySelector('#judge-dialogue input');
  if(search) search.oninput = () => {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    host.querySelectorAll('[data-dialogue-group]').forEach(group => {
      let count = 0;
      group.querySelectorAll('[data-dialogue-pair]').forEach(pair => {
        pair.hidden = !pair.querySelector('summary').textContent.toLowerCase().includes(query);
        if(!pair.hidden) count++;
      });
      group.hidden = count === 0;
      group.open = Boolean(query && count);
      matches += count;
    });
    host.querySelector('[data-no-matches]').hidden = matches > 0;
  };
  wireContracts(tr, segOf);
  wireChronicle();
  wireFolds();
  wireRaw(tr);
  wireTokJump();
  document.querySelectorAll('#report details.fold[data-fold]').forEach(d => d.addEventListener('toggle', () => {
    STATE.folds = STATE.folds || {};
    STATE.folds[d.dataset.fold] = d.open;
  }));
}

/* "самый большой ход LLM" cards: open the owning trace if needed, then scroll to that
   model turn in the chronicle and flash it */
function wireTokJump(){
  document.querySelectorAll('.stat.jump').forEach(card => card.onclick = () =>
    jumpTo(card.dataset.jumpTrace, card.dataset.jumpKind, card.dataset.jumpTs));
}
/* open trace `ti` (if given), then scroll the chronicle to the row at `ts` and flash it */
function jumpTo(ti, kind, ts){
  {
    if(ti != null && (+ti !== STATE.active || (STATE.group && STATE.group !== 'trace'))){
      STATE.active = +ti; STATE.group = 'trace'; renderTabs(); renderReport();
    }
    // token cards name the exact model turn; size cards name a moment, so take the
    // closest chronicle row of that kind
    let row = null;
    if(kind){
      const kinds = kind === 'mcp' ? ['mcp', 'mcpwrap'] : [kind];
      let best = Infinity;
      document.querySelectorAll('#spine .row[data-kind]').forEach(r => {
        if(kinds.indexOf(r.dataset.kind) < 0) return;
        const d = Math.abs(+r.dataset.ts - +ts);
        if(d < best){ best = d; row = r; }
      });
    } else row = document.querySelector('#spine .row[data-llm-ts="' + ts + '"]');
    if(!row) return;
    if(row.classList.contains('hidden')){
      const tab = document.querySelector('#segtabs .tab[data-seg="' + row.dataset.seg + '"]');
      if(tab) tab.click();
    }
    row.scrollIntoView({behavior: 'smooth', block: 'center'});
    row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
  }
}

/* "раскрыть/свернуть все" over every payload fold in the chronicle — параметры запроса,
   ответ инструмента, аргументы, полезная нагрузка. Rows hidden by the segment tabs are
   folded too, so switching tabs does not reveal a different state than the buttons set. */
function wireFolds(){
  const open = $('#foldopen'), shut = $('#foldshut');
  if(!open || !shut) return;
  const folds = Array.from(document.querySelectorAll('#spine details.pay, #spine details.synth'));
  if(!folds.length){
    [open, shut].forEach(b => { b.disabled = true; b.title = 'в этой хронике нечего раскрывать'; });
    return;
  }
  const label = ' (' + folds.length + ')';
  open.textContent += label;
  shut.textContent += label;
  const setAll = v => folds.forEach(d => { d.open = v; });
  open.onclick = () => setAll(true);
  shut.onclick = () => setAll(false);
}

/* switch the whole report (verdict, stats, chronicle, answer) between requests */
function wireChronicle(){
  const tabs = $('#segtabs');
  if(!tabs) return;
  const rows = Array.from(document.querySelectorAll('#spine .row'));
  const blocks = Array.from(document.querySelectorAll('[data-segblock]'));
  function select(seg){
    tabs.querySelectorAll('.tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.seg === seg)));
    rows.forEach(r => r.classList.toggle('hidden', seg !== 'all' && r.dataset.seg !== seg));
    blocks.forEach(b => b.classList.toggle('hidden', b.dataset.segblock !== seg));
    ctSetSeg(seg);
  }
  tabs.querySelectorAll('.tab').forEach(b => b.onclick = () => select(b.dataset.seg));
  select('0');
}
