// Прогон полной игры 3 команды × 2 игрока через сокеты
process.env.PORT = 3999;
const { server, haversineKm, pointsFor } = require('../server');
const { io } = require('socket.io-client');
const assert = require('assert');

const mk = () => io('http://localhost:3999', { forceNew: true });
const once = (s, ev) => new Promise((r) => s.once(ev, r));
const until = (s, pred) => new Promise((r) => { const f = (st) => { if (pred(st)) { s.off('state', f); r(st); } }; s.on('state', f); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  assert(Math.abs(haversineKm({ lat: 55.75, lng: 37.62 }, { lat: 59.94, lng: 30.31 }) - 634) < 5);
  assert.equal(pointsFor(0), 5000);

  const ps = Array.from({ length: 6 }, mk);
  const host = ps[0];
  host.emit('create', { name: 'Аня' });
  const { code } = await once(host, 'joined');
  for (let i = 1; i < 6; i++) { ps[i].emit('join', { code, name: 'P' + i }); await once(ps[i], 'joined'); }
  host.emit('settings', { teamCount: 3, rounds: 2, hideTime: 60, seekTime: 60, allowMove: false });
  await sleep(100);
  // команды: 0,0,1,1,2,2
  for (let i = 0; i < 6; i++) ps[i].emit('setTeam', { team: Math.floor(i / 2) });
  await sleep(100);
  const spots = [{ lat: 48.8584, lng: 2.2945 }, { lat: 40.6892, lng: -74.0445 }, { lat: -33.8568, lng: 151.2153 }];

  for (let round = 1; round <= 2; round++) {
    const hiding = until(ps[1], (s) => s.phase === 'hide' && s.round === round);
    host.emit(round === 1 ? 'start' : 'next');
    await hiding;
    for (let t = 0; t < 3; t++) ps[t * 2].emit('hide:set', { imageId: '10' + t, ...spots[t], center: [0.3, 0.5], zoom: 0 });
    await sleep(100);
    // Секретность: игрок 2 видит только своё укрытие
    const seen = await new Promise((r) => { ps[2].once('state', r); ps[2].emit('ready', { value: false }); });
    assert.equal(seen.myHide.imageId, '101');
    assert(!JSON.stringify(seen).includes('"100"'));

    const seeking = until(ps[5], (s) => s.phase === 'seek');
    for (let t = 0; t < 3; t++) ps[t * 2 + 1].emit('ready', { value: true });
    const st = await seeking;
    assert.deepEqual(st.targets.map((x) => x.team), [0, 1]);
    assert(!('lat' in st.targets[0]), 'координаты не утекают');

    // Каждая команда угадывает: точно для первой цели, мимо на 600 км для второй
    for (let t = 0; t < 3; t++) {
      const others = [0, 1, 2].filter((x) => x !== t);
      ps[t * 2].emit('guess:set', { target: others[0], ...spots[others[0]] });
      ps[t * 2 + 1].emit('guess:set', { target: others[1], lat: spots[others[1]].lat + 5.4, lng: spots[others[1]].lng });
    }
    await sleep(100);
    const done = until(host, (s) => s.phase === (round === 2 ? 'final' : 'reveal'));
    for (let t = 0; t < 3; t++) ps[t * 2].emit('ready', { value: true });
    const res = await done;
    console.log(`Раунд ${round}:`, res.result.roundScore, 'итого', res.scores);
    assert.equal(Object.keys(res.result.hides).length, 3);
  }
  // Переподключение по playerId
  const saved = ps[3];
  const id = (await new Promise((r) => { saved.once('state', r); saved.emit('ready', {}); })).me;
  saved.disconnect();
  const back = mk(); back.emit('join', { code, playerId: id });
  const st = await once(back, 'state');
  assert.equal(st.me, id); assert.equal(st.phase, 'final');
  console.log('OK: все проверки пройдены');
  [...ps, back].forEach((s) => s.close()); server.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
