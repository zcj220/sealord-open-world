// Sealord contest cut: quest layer added 2026-12-26 for the make.fun
// "Make the best open world game" entry. It sits on top of the sailing
// simulation in game.js and adds what the brief asks screenshots to show:
// a named task, a route to the target landmark, and a reward.
// The underlying world, ship speeds, fog rules and save format are untouched.
'use strict';
(() => {
  const LEGS = [
    { port: 'PORT_003', cargo: 'sealed tea chests', reward: 120 },
    { port: 'PORT_004', cargo: 'a brass ship\u2019s bell', reward: 180 },
    { port: 'PORT_005', cargo: 'copper fittings', reward: 240 },
    { port: 'PORT_001', cargo: 'letters for Weiwan', reward: 300 },
  ];
  let leg = 0, gold = 0, done = false;

  const panel = document.createElement('div');
  panel.id = 'questPanel';
  panel.innerHTML =
    '<div class="qTitle">⚓ QUEST</div>' +
    '<div id="qText">Loading the chart…</div>' +
    '<div id="qMeta"></div>' +
    '<div id="qGold">🪙 0 gold</div>';
  document.body.appendChild(panel);

  const banner = document.createElement('div');
  banner.id = 'questBanner';
  banner.innerHTML =
    '<h1>SEALORD</h1><p>An open-world sailing game. One ship, thirteen ports, ' +
    'a whole ocean under fog. Take cargo quests, follow the dashed route, ' +
    'mind the wind — explored sea stays charted forever.</p>' +
    '<p class="qHow">Click <b>航行 (Sail)</b> to take the helm · drag the compass to steer · ' +
    'M = map / real view · scroll to zoom</p>';
  document.body.appendChild(banner);
  setTimeout(() => banner.classList.add('qHide'), 14000);
  banner.addEventListener('click', () => banner.classList.add('qHide'));

  const overlay = document.createElement('canvas');
  overlay.id = 'questOverlay';
  document.body.appendChild(overlay);
  const octx = overlay.getContext('2d');

  function shipPos() {
    try {
      const s = S.worldTruth.ships.SHIP_001;
      return { x: s.x, y: s.y };
    } catch { return null; }
  }
  function target() {
    const p = data.ports[LEGS[leg].port];
    return { ...p, ...LEGS[leg] };
  }
  function screenOf(wx, wy) {
    // Same transform the chart uses: centre (cx, cy), scale px per world unit.
    return [w / 2 + delta(wx, cx) * scale, h / 2 + (wy - cy) * scale];
  }

  function refresh() {
    const t = target(), s = shipPos();
    if (done) {
      document.getElementById('qText').textContent =
        'All cargo delivered. The ocean is yours — keep exploring, captain.';
      document.getElementById('qMeta').textContent = '';
    } else {
      document.getElementById('qText').innerHTML =
        'Deliver <b>' + t.cargo + '</b> to <b>' + t.name + '</b>';
      if (s) {
        const dx = delta(t.x, s.x), dy = t.y - s.y;
        const dist = Math.round(Math.hypot(dx, dy));
        const bearing = Math.round((Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360);
        document.getElementById('qMeta').textContent =
          '➤ ' + dist + ' leagues · bearing ' + bearing + '° · reward ' + t.reward + ' gold';
        if (dist < 70 && typeof playing !== 'undefined' && playing) {
          gold += t.reward;
          leg++;
          if (leg >= LEGS.length) done = true;
          panel.classList.add('qFlash');
          setTimeout(() => panel.classList.remove('qFlash'), 1200);
        }
      }
    }
    document.getElementById('qGold').textContent = '🪙 ' + gold + ' gold';
  }

  function drawRoute() {
    const r = overlay.getBoundingClientRect();
    if (overlay.width !== innerWidth || overlay.height !== innerHeight) {
      overlay.width = innerWidth; overlay.height = innerHeight;
    }
    octx.clearRect(0, 0, overlay.width, overlay.height);
    const s = shipPos();
    if (!s || done || typeof scale === 'undefined' || !scale) return;
    if (typeof globe !== 'undefined' && globe) return; // route line uses chart transform only
    const t = target();
    const [sx, sy] = screenOf(s.x, s.y);
    const [tx, ty] = screenOf(t.x, t.y);
    const head = document.querySelector('header');
    const top = head ? head.getBoundingClientRect().bottom : 0;
    octx.save();
    octx.translate(0, top);
    octx.strokeStyle = 'rgba(255,214,120,.95)';
    octx.lineWidth = 3;
    octx.setLineDash([12, 9]);
    octx.beginPath(); octx.moveTo(sx, sy); octx.lineTo(tx, ty); octx.stroke();
    octx.setLineDash([]);
    const pulse = 16 + 5 * Math.sin(Date.now() / 280);
    octx.strokeStyle = '#ffd678'; octx.lineWidth = 3;
    octx.beginPath(); octx.arc(tx, ty, pulse, 0, Math.PI * 2); octx.stroke();
    octx.fillStyle = '#ffd678';
    octx.font = 'bold 17px sans-serif'; octx.textAlign = 'center';
    octx.fillText('⚓ ' + t.name, tx, ty - pulse - 8);
    octx.restore();
  }

  setInterval(() => { refresh(); drawRoute(); }, 120);
  refresh();
})();
