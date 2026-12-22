{
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem('geopr:' + k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem('geopr:' + k, JSON.stringify(v)); } catch {} },
  };

  const socket = io();
  let S = null;            // состояние от сервера
  let clockOffset = 0;
  const TOKEN = window.MLY_TOKEN || '';
  let map, rmap, viewer, coverage;
  let ok = false;          // панорамы доступны
  let curImg = null;       // id показанной панорамы
  let marks = [];          // маркеры на игровой карте
  let rmarks = [];
  let stageKey = '';       // phase+round, чтобы понимать смену этапа
  let targetIdx = 0;

  // ---------- Карта (Leaflet + OSM) и панорамы (Mapillary) ----------
  const osm = () => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  });
  map = L.map('map', { worldCopyJump: true }).setView([30, 10], 1);
  osm().addTo(map);
  rmap = L.map('rmap', { worldCopyJump: true }).setView([30, 10], 2);
  osm().addTo(rmap);
  map.on('click', (e) => onMapClick(e.latlng.wrap()));

  if (TOKEN && window.mapillary) {
    try {
      viewer = new mapillary.Viewer({ accessToken: TOKEN, container: 'pano', component: { cover: false } });
      ok = true;
    } catch (e) {
      console.error(e);
    }
    if (L.vectorGrid) {
      const line = { color: '#1c7cff', weight: 2, opacity: 0.8 };
      const dot = { radius: 2, fill: true, fillColor: '#1c7cff', fillOpacity: 0.8, weight: 0 };
      coverage = L.vectorGrid.protobuf(`https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}?access_token=${encodeURIComponent(TOKEN)}`, {
        maxNativeZoom: 14, interactive: false, rendererFactory: L.canvas.tile,
        vectorTileLayerStyles: { overview: dot, sequence: line, image: dot },
      });
    }
  }

  const pin = (ll, color, r = 8) => L.circleMarker(ll, { radius: r, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 });
  const flag = (ll, color) => L.marker(ll, {
    zIndexOffset: 1000,
    icon: L.divIcon({
      className: 'flag', iconSize: [24, 36], iconAnchor: [3, 35],
      html: `<svg width="24" height="36" viewBox="0 0 24 36"><path d="M3 35V2l19 7-19 7" fill="${color}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>`,
    }),
  });
  const clearMarks = (arr) => { arr.forEach((m) => m.remove()); arr.length = 0; };
  const panoMsg = (text) => { const m = $('pano-msg'); m.hidden = !text; m.textContent = text || ''; };
  const setComponents = (names, on) => names.forEach((n) => { try { on ? viewer.activateComponent(n) : viewer.deactivateComponent(n); } catch {} });

  // ---------- Вход ----------
  $('name').value = store.get('name') || '';
  const urlRoom = new URLSearchParams(location.search).get('room');
  if (urlRoom) $('code').value = urlRoom.toUpperCase();

  const getName = () => {
    const n = $('name').value.trim();
    if (!n) { toast('Введи имя'); $('name').focus(); return null; }
    store.set('name', n);
    return n;
  };
  $('btn-create').onclick = () => { const name = getName(); if (name) socket.emit('create', { name }); };
  $('btn-join').onclick = () => {
    const name = getName(); const code = $('code').value.trim().toUpperCase();
    if (!name) return;
    if (code.length !== 4) return toast('Код из 4 букв');
    const saved = store.get('session');
    socket.emit('join', { code, name, playerId: saved?.code === code ? saved.playerId : null });
  };
  $('code').addEventListener('keydown', (e) => e.key === 'Enter' && $('btn-join').click());

  socket.on('connect', () => {
    const saved = store.get('session');
    if (saved && (!urlRoom || urlRoom.toUpperCase() === saved.code)) socket.emit('join', { code: saved.code, playerId: saved.playerId, name: store.get('name') });
  });
  socket.on('joined', ({ code, playerId }) => {
    store.set('session', { code, playerId });
    history.replaceState(null, '', '?room=' + code);
  });
  socket.on('fail', (msg) => {
    if (msg === 'Комната не найдена') store.set('session', null);
    toast(msg);
  });
  socket.on('state', (st) => { S = st; clockOffset = st.serverNow - Date.now(); render(); });

  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 2600);
  }

  // ---------- Хелперы ----------
  const me = () => S.players.find((p) => p.id === S.me);
  const myTeam = () => { const t = me()?.team; return S.activeTeams.includes(t) || S.phase === 'lobby' ? t : null; };
  const team = (t) => S.teams[t] || { name: '?', color: '#888' };
  const tag = (t) => `<span class="tag" style="--c:${team(t).color}"></span>${esc(team(t).name)}`;
  const km = (d) => d == null ? '—' : d < 1 ? Math.round(d * 1000) + ' м' : d < 100 ? d.toFixed(1) + ' км' : Math.round(d).toLocaleString('ru') + ' км';
  const PHASES = { lobby: 'Лобби', hide: 'Прячемся', seek: 'Ищем', reveal: 'Итоги раунда', final: 'Конец игры' };

  function tick() {
    const el = $('timer');
    if (!S?.deadline) { el.textContent = ''; return; }
    const left = Math.max(0, Math.round((S.deadline - (Date.now() + clockOffset)) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    el.classList.toggle('low', left <= 15);
  }
  setInterval(tick, 250);

  $('btn-copy').onclick = async () => {
    const link = location.origin + '/?room=' + S.code;
    try { await navigator.clipboard.writeText(link); toast('Ссылка скопирована'); }
    catch { toast(link); }
  };

  function show(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.id === id));
  }

  // ---------- Рендер ----------
  function render() {
    if (!S) return show('s-home');
    tick();
    $('phase').textContent = PHASES[S.phase] + (S.round && S.phase !== 'lobby' ? ` · раунд ${S.round} из ${S.settings.rounds}` : '');
    const key = S.phase + S.round;
    const fresh = key !== stageKey;
    stageKey = key;
    if (S.phase === 'lobby') { show('s-lobby'); renderLobby(); }
    else if (S.phase === 'hide' || S.phase === 'seek') { show('s-play'); map.invalidateSize(); viewer?.resize(); renderPlay(fresh); }
    else { show('s-result'); rmap.invalidateSize(); renderResult(fresh); }
  }

  function renderLobby() {
    $('room-code').textContent = S.code;
    $('no-key').hidden = ok;
    const mine = me()?.team;
    $('teams').innerHTML = S.teams.map((t, i) => {
      const ps = S.players.filter((p) => p.team === i);
      return `<div class="team" style="--c:${t.color}">
        <h3>${esc(t.name)}</h3>
        <ul>${ps.map((p) => `<li class="${p.connected ? '' : 'off'} ${p.id === S.me ? 'me' : ''}">${esc(p.name)}${p.id === S.me ? ' (ты)' : ''}</li>`).join('') || '<li class="muted">пусто</li>'}</ul>
        ${mine === i ? '' : `<button class="small" data-team="${i}">Перейти сюда</button>`}
      </div>`;
    }).join('');
    $('teams').querySelectorAll('[data-team]').forEach((b) => (b.onclick = () => socket.emit('setTeam', { team: +b.dataset.team })));

    const st = S.settings;
    if (S.isHost) {
      const opt = (vals, cur, fmt = (v) => v) => vals.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${fmt(v)}</option>`).join('');
      const t = (v) => (v < 60 ? v + ' с' : v / 60 + ' мин');
      $('host-settings').innerHTML = `
        <label>Команд <select id="st-teams">${opt([2, 3, 4, 5, 6, 7, 8], st.teamCount)}</select></label>
        <label>Раундов <select id="st-rounds">${opt([1, 2, 3, 4, 5, 6, 8, 10], st.rounds)}</select></label>
        <label>Время на прятки <select id="st-hide">${opt([60, 120, 180, 300, 600], st.hideTime, t)}</select></label>
        <label>Время на поиски <select id="st-seek">${opt([60, 120, 180, 300, 600], st.seekTime, t)}</select></label>
        <label class="check"><input type="checkbox" id="st-move" ${st.allowMove ? 'checked' : ''}> Ищущим можно ходить по панораме</label>
        <button id="btn-start" class="big">Начать игру</button>`;
      const send = () => socket.emit('settings', {
        teamCount: +$('st-teams').value, rounds: +$('st-rounds').value,
        hideTime: +$('st-hide').value, seekTime: +$('st-seek').value, allowMove: $('st-move').checked,
      });
      ['st-teams', 'st-rounds', 'st-hide', 'st-seek', 'st-move'].forEach((id) => ($(id).onchange = send));
      $('btn-start').onclick = () => socket.emit('start');
    } else {
      $('host-settings').innerHTML = `<div class="muted">Команд: <b>${st.teamCount}</b> · раундов: <b>${st.rounds}</b> · прятки: <b>${st.hideTime} с</b> · поиски: <b>${st.seekTime} с</b> · ходить: <b>${st.allowMove ? 'да' : 'нет'}</b><br>Ждём, пока ведущий начнёт игру.</div>`;
    }
  }

  function readyLine() {
    return S.activeTeams.map((t) => `${tag(t)} ${S.ready[t] ? '✔' : '…'}`).join(' &nbsp; ');
  }

  function renderPlay(fresh) {
    const t = myTeam();
    const btnA = $('btn-action'), btnR = $('btn-ready');
    if (!ok) panoMsg('На сервере нет токена Mapillary — панорамы недоступны.');
    const skip = S.isHost ? ' <button id="btn-skip" class="small ghost">Завершить этап</button>' : '';

    if (t == null) {
      $('tabs').innerHTML = '';
      $('play-info').innerHTML = `Ты зритель в этом раунде. ${readyLine()}${skip}`;
      btnA.hidden = btnR.hidden = true;
      bindSkip();
      return;
    }
    btnA.hidden = btnR.hidden = false;
    const ready = !!S.ready[t];

    if (S.phase === 'hide') {
      $('tabs').innerHTML = '';
      const h = S.myHide;
      if (fresh) {
        curImg = null;
        map.setView([30, 10], 1);
        coverage?.addTo(map);
        if (ok) { setComponents(['direction', 'sequence', 'keyboard', 'attribution'], true); panoMsg('Кликни по карте рядом с синими линиями, чтобы открыть панораму.'); }
      }
      clearMarks(marks);
      if (h) {
        marks.push(flag([h.lat, h.lng], team(t).color).addTo(map).on('click', () => loadSpot(h.imageId, h.center, h.zoom)));
        if (ok && !curImg) loadSpot(h.imageId, h.center, h.zoom);
      }
      $('play-info').innerHTML = `Вы — <b style="color:${team(t).color}">${esc(team(t).name)}</b>. Кликните на карту (синие линии — где есть снимки), погуляйте стрелками по панораме, выберите укромное место, поверните камеру и нажмите «Спрятаться здесь». Другие увидят ровно этот вид.<br>
        ${h ? `Укрытие выбрал(а) <b>${esc(h.by)}</b>.` : '<b>Место ещё не выбрано.</b>'}<br>${readyLine()}${skip}`;
      btnA.textContent = 'Спрятаться здесь';
      btnA.disabled = ready || !ok;
      btnA.onclick = hideHere;
      btnR.textContent = ready ? 'Отменить готовность' : 'Мы спрятались';
      btnR.disabled = !h;
      btnR.onclick = () => socket.emit('ready', { value: !ready });
    } else {
      const targets = S.targets || [];
      if (fresh) targetIdx = 0;
      targetIdx = Math.min(targetIdx, Math.max(0, targets.length - 1));
      const g = S.myGuesses || {};
      $('tabs').innerHTML = targets.map((x, i) => `<button style="--c:${team(x.team).color}" class="${i === targetIdx ? 'on' : ''}" data-i="${i}">${esc(team(x.team).name)}${g[x.team] ? '<span class="dot"></span>' : ''}</button>`).join('');
      $('tabs').querySelectorAll('button').forEach((b) => (b.onclick = () => { targetIdx = +b.dataset.i; showTarget(); renderPlay(false); }));
      const cur = targets[targetIdx];
      if (fresh) {
        coverage?.remove();
        map.setView([30, 10], 1);
        if (ok) {
          // Подпись автора снимка ведёт на Mapillary с координатами — прячем до итогов
          setComponents(['attribution'], false);
          setComponents(['direction', 'sequence', 'keyboard'], S.settings.allowMove);
        }
        curImg = null;
        showTarget();
      }
      clearMarks(marks);
      if (cur && g[cur.team]) marks.push(pin([g[cur.team].lat, g[cur.team].lng], team(t).color, 10).addTo(map));
      const done = targets.filter((x) => g[x.team]).length;
      $('play-info').innerHTML = cur
        ? `Где прячутся <b style="color:${team(cur.team).color}">${esc(team(cur.team).name)}</b>? Кликни на карту, чтобы поставить метку команды${g[cur.team] ? ` (последней ставил(а) <b>${esc(g[cur.team].by)}</b>)` : ''}.<br>Отмечено ${done} из ${targets.length}. ${readyLine()}${skip}`
        : `Некого искать в этом раунде. ${readyLine()}${skip}`;
      btnA.textContent = 'К началу панорамы';
      btnA.disabled = !cur || !ok;
      btnA.onclick = () => { curImg = null; showTarget(); };
      btnR.textContent = ready ? 'Отменить готовность' : 'Мы всё отметили';
      btnR.disabled = false;
      btnR.onclick = () => socket.emit('ready', { value: !ready });
    }
    bindSkip();
  }

  function bindSkip() {
    const b = $('btn-skip');
    if (b) b.onclick = () => socket.emit('skip');
  }

  function loadSpot(imageId, center, zoom) {
    if (!ok) return;
    curImg = imageId;
    panoMsg('');
    viewer.moveTo(imageId)
      .then(() => {
        if (center) viewer.setCenter(center);
        if (zoom != null) viewer.setZoom(zoom);
      })
      .catch((e) => { console.error(e); if (curImg === imageId) panoMsg('Не удалось загрузить снимок'); });
  }

  function showTarget() {
    const cur = (S.targets || [])[targetIdx];
    if (cur && cur.imageId !== curImg) loadSpot(cur.imageId, cur.center, cur.zoom);
  }

  // Ищем ближайший снимок Mapillary, предпочитая панорамы 360°
  async function findImage(lat, lng) {
    for (const d of [0.003, 0.012, 0.045]) {
      const bbox = [lng - d, lat - d, lng + d, lat + d].map((x) => x.toFixed(6)).join(',');
      const url = `https://graph.mapillary.com/images?access_token=${encodeURIComponent(TOKEN)}&fields=id,computed_geometry,geometry,is_pano&bbox=${bbox}&limit=200`;
      const res = await fetch(url);
      if (!res.ok) throw new Error('Mapillary ' + res.status);
      const list = (await res.json()).data || [];
      if (!list.length) continue;
      const dist = (im) => {
        const [x, y] = (im.computed_geometry || im.geometry).coordinates;
        return (x - lng) ** 2 + (y - lat) ** 2;
      };
      const panos = list.filter((im) => im.is_pano);
      const pick = (arr) => arr.reduce((a, b) => (dist(a) <= dist(b) ? a : b));
      return panos.length ? { id: pick(panos).id, pano: true } : { id: pick(list).id, pano: false };
    }
    return null;
  }

  async function onMapClick(ll) {
    if (!S || myTeam() == null || S.ready[myTeam()]) return;
    if (S.phase === 'hide') {
      if (!ok) return;
      try {
        const found = await findImage(ll.lat, ll.lng);
        if (!found) return toast('Рядом нет снимков — кликни ближе к синей линии');
        if (!found.pano) toast('Здесь нет 360°, только обычное фото');
        loadSpot(found.id);
      } catch (e) {
        console.error(e);
        toast('Не удалось связаться с Mapillary');
      }
    } else if (S.phase === 'seek') {
      const cur = (S.targets || [])[targetIdx];
      if (cur) socket.emit('guess:set', { target: cur.team, lat: ll.lat, lng: ll.lng });
    }
  }

  async function hideHere() {
    if (!ok || !curImg) return toast('Сначала выбери место на карте');
    try {
      const [img, center, zoom] = await Promise.all([viewer.getImage(), viewer.getCenter(), viewer.getZoom()]);
      const ll = img.lngLat;
      socket.emit('hide:set', { imageId: img.id, lat: ll.lat, lng: ll.lng, center, zoom });
      curImg = img.id;
      toast('Укрытие сохранено');
    } catch (e) {
      console.error(e);
      toast('Снимок ещё загружается, попробуй ещё раз');
    }
  }

  // ---------- Результаты ----------
  function renderResult(fresh) {
    const R = S.result;
    const final = S.phase === 'final';
    $('r-title').textContent = final ? 'Игра окончена!' : `Раунд ${R.round}`;

    const byTarget = {};
    for (const row of R.rows) (byTarget[row.target] ||= []).push(row);
    $('r-table').innerHTML = Object.entries(byTarget).map(([tg, rows]) => {
      const h = R.hides[tg];
      const bonus = rows.find((r) => r.hideBonus != null)?.hideBonus ?? 0;
      return `<h3>${tag(+tg)} прятались здесь <a href="https://www.mapillary.com/app/?pKey=${encodeURIComponent(h.imageId)}&focus=photo" target="_blank" rel="noopener" class="muted">(открыть)</a></h3>
        <table><tr><th>Искали</th><th class="n">Промах</th><th class="n">Очки</th></tr>
        ${rows.filter((r) => r.seeker != null).map((r) => `<tr><td>${tag(r.seeker)}</td><td class="n">${r.guess ? km(r.km) : 'нет метки'}</td><td class="n">${r.pts}</td></tr>`).join('')}
        <tr><td>Бонус за прятки</td><td></td><td class="n">+${bonus}</td></tr></table>`;
    }).join('') || '<p class="muted">В этом раунде никто не спрятался.</p>';

    const ranking = [...S.activeTeams].sort((a, b) => (S.scores[b] || 0) - (S.scores[a] || 0));
    const max = Math.max(1, ...ranking.map((t) => S.scores[t] || 0));
    $('r-scores').innerHTML = (final ? `<p class="winner">Победили ${esc(team(ranking[0]).name)}!</p>` : '') +
      `<div class="bars">${ranking.map((t) => `<div style="--c:${team(t).color}"><span style="width:7.5em">${esc(team(t).name)}</span><span class="b" style="width:${((S.scores[t] || 0) / max) * 50}%"></span><span class="v">${S.scores[t] || 0}</span><span class="muted">+${R.roundScore[t] || 0}</span></div>`).join('')}</div>`;

    $('r-host').innerHTML = S.isHost
      ? (final ? '<button id="btn-next" class="big">Новая игра</button>' : '<button id="btn-next" class="big">Следующий раунд</button> <button id="btn-lobby" class="big ghost">В лобби</button>')
      : '<span class="muted">Ждём ведущего…</span>';
    if ($('btn-next')) $('btn-next').onclick = () => socket.emit('next');
    if ($('btn-lobby')) $('btn-lobby').onclick = () => socket.emit('lobby');

    if (fresh) {
      clearMarks(rmarks);
      const pts = [];
      for (const r of R.rows) {
        if (!r.guess) continue;
        const h = R.hides[r.target];
        const g = [r.guess.lat, r.guess.lng];
        rmarks.push(L.polyline([g, [h.lat, h.lng]], { color: team(r.seeker).color, weight: 2, dashArray: '6 6' }).addTo(rmap));
        rmarks.push(pin(g, team(r.seeker).color, 7).bindTooltip(`${esc(team(r.seeker).name)}: ${km(r.km)}`).addTo(rmap));
        pts.push(g);
      }
      for (const [tg, h] of Object.entries(R.hides)) {
        rmarks.push(flag([h.lat, h.lng], team(+tg).color).bindTooltip(esc(team(+tg).name)).addTo(rmap));
        pts.push([h.lat, h.lng]);
      }
      if (pts.length) rmap.fitBounds(L.latLngBounds(pts), { padding: [50, 50], maxZoom: 14 });
    }
  }

  render();
}
