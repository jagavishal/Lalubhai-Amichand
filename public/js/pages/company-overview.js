window.Pages = window.Pages || {};

// ── CEO Dashboard (route: company-overview) ─────────────────────────────────
// Admin-only. Rebuilt 20 Nov 2026 on Saloni's brief ("mujhe financials dekhna
// hai — decision making mein help kare"): sales (retail daily report, export
// orders, trading), each division's Sales / GP / NP from the Tally Trial
// Balance uploads, the export shipment tracker, stock, then who is on leave,
// meetings and the MIS chart. Tasks and urgent payments are off it. Data:
// GET /api/company-overview + /api/mis + /api/shipment-target(/reactions).
window.Pages['company-overview'] = (() => {
  const esc = Utils.esc;

  /* ── formatting ──────────────────────────────────────────────────────── */
  const inr = (n) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  const inrShort = (n) => {
    n = Number(n) || 0;
    if (n >= 1e7) return '₹' + (n / 1e7).toFixed(n >= 1e8 ? 0 : 1).replace(/\.0$/, '') + ' Cr';
    if (n >= 1e5) return '₹' + (n / 1e5).toFixed(n >= 1e6 ? 0 : 1).replace(/\.0$/, '') + ' L';
    if (n >= 1e3) return '₹' + (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return '₹' + Math.round(n);
  };
  const money = (n, cur) => (cur && cur !== 'INR'
    ? (cur === 'USD' ? '$' : cur + ' ') + (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 0 })
    : inr(n));
  const moneyShort = (n, cur) => {
    if (!cur || cur === 'INR') return inrShort(n);
    n = Number(n) || 0;
    const sym = cur === 'USD' ? '$' : cur + ' ';
    if (n >= 1e6) return sym + (n / 1e6).toFixed(n >= 1e7 ? 0 : 2).replace(/\.?0+$/, '') + 'M';
    if (n >= 1e3) return sym + (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return sym + Math.round(n);
  };
  const byCur = (o) => { const e = Object.entries(o || {}).filter(([, v]) => v); return e.length ? e.map(([c, v]) => moneyShort(v, c)).join(' + ') : '—'; };
  const dayMon = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso + 'T00:00:00');
    return isNaN(d) ? iso : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  };
  const monName = (ym) => new Date(ym + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'short' });
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map(s => s[0] || '').join('').toUpperCase();
  // Clean axis: a 1/2/5×10^k step (never below 1 — counts are whole), and a
  // max that is a whole number of steps, so ticks read 0 / 2 / 4 / 6 / 8.
  const niceScale = (v, target = 4) => {
    if (v <= 0) return { max: target, step: 1 };
    const raw = v / target;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    const step = Math.max(1, (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p);
    return { max: Math.ceil(v / step) * step, step };
  };
  const tipAttr = (lines) => ' data-tip="' + esc(lines.join('\n')) + '"';

  /* ── state ───────────────────────────────────────────────────────────── */
  let _data = null;
  let _error = '';
  let _mis = null;          // { rows, error }
  let _misPeriod = 'month'; // 'week' | 'month'
  let _showAllTeam = false;
  let _ship = null;         // /api/shipment-target
  let _alu = null;   // /api/company-overview/aluminium — { latest, history, sheetUrl } or { error }
  let _shipRx = [];         // reactions

  function _isoOffset(iso, days) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function _misRange(today) {
    if (_misPeriod === 'week') {
      const dow = new Date(today + 'T00:00:00Z').getUTCDay();
      return { start: _isoOffset(today, -((dow + 6) % 7)), end: today };
    }
    return { start: today.slice(0, 8) + '01', end: today };
  }

  async function _load() {
    _error = '';
    try { _data = await Utils.apiFetch('/api/company-overview'); }
    catch (e) { _error = e.message || 'Failed to load'; }
    _render();
    if (_data) { _loadMis(); _loadShip(); _loadAlu(); }
  }
  // Aluminium price tracker — its own call so a slow/unreachable sheet never
  // holds up the rest of the dashboard.
  async function _loadAlu() {
    try { _alu = await Utils.apiFetch('/api/company-overview/aluminium'); }
    catch (e) { _alu = { error: e.message || 'Could not read the price sheet' }; }
    _render();
  }
  async function _loadMis() {
    _mis = null; _render();
    const { start, end } = _misRange(_data.today);
    try {
      const res = await Utils.apiFetch('/api/mis?start=' + start + '&end=' + end + '&type=' + encodeURIComponent('Delegation MIS'));
      _mis = { rows: (res && res.rows) || [] };
    } catch (e) { _mis = { rows: [], error: e.message || 'Failed to load MIS' }; }
    _render();
  }
  async function _loadShip() {
    try {
      const [t, r] = await Promise.all([Utils.apiFetch('/api/shipment-target'), Utils.apiFetch('/api/shipment-target/reactions').catch(() => null)]);
      _ship = t; _shipRx = (r && r.reactions) || [];
    } catch { _ship = null; }
    _render();
  }

  /* ── icons ───────────────────────────────────────────────────────────── */
  const ICON = {
    tasks: '<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/>',
    meet: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M8 2v4M16 2v4M3 10h18"/>',
    pay: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
    leave: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m17 8 5 5M22 8l-5 5"/>',
    shop: '<path d="M3 9l1.5-5h15L21 9"/><path d="M4 9v11h16V9"/><path d="M3 9h18"/><path d="M9 20v-6h6v6"/>',
    ship: '<path d="M2 20c1.5 1 3 1 4.5 0s3-1 4.5 0 3 1 4.5 0 3-1 4.5 0"/><path d="M4 16l-1-5h18l-1 5"/><path d="M12 11V4M8 7h8"/>',
    trade: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>',
    stock: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    money: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>',
    cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    leave: '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>',
    team: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    ingot: '<path d="M3 17l3-8h12l3 8z"/><path d="M6 9l2-4h8l2 4"/>',
  };
  // Header icon + tone per card title (23 Nov 2026 look).
  const CARD_IC = { 'Financials': ['money', 'blue'], 'Meetings': ['cal', 'purple'], 'On leave today': ['leave', 'green'],
    'Team performance (MIS)': ['team', 'amber'], 'Stock': ['stock', 'teal'], 'Aluminium price': ['ingot', 'indigo'] };
  const icon = (k) => '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + ICON[k] + '</svg>';

  /* ── building blocks ─────────────────────────────────────────────────── */
  // Aluminium ingot price per source (Hindalco / NALCO list price, MCX
  // futures close), ₹/kg, from the ChatGPT-updated tracker sheet. A fall is
  // shown green — the company buys aluminium, so cheaper is good news.
  const ALU_COL = { hindalco: 'var(--ceo-s1)', nalco: 'var(--ceo-s2)', mcx: 'var(--ceo-s3)' };
  function _aluSpark(points, colour) {
    if (points.length < 2) return '<div class="ceo-alu-nospark">trend after the next price</div>';
    const W = 160, H = 38, p = 3;
    const vals = points.map((x) => x.price);
    const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
    const xy = points.map((x, i) => [p + (W - 2 * p) * i / (points.length - 1), H - p - (H - 2 * p) * (x.price - lo) / span]);
    const last = xy[xy.length - 1];
    return `<svg viewBox="0 0 ${W} ${H}" class="ceo-alu-spark" role="img" aria-label="Price trend">
      <polyline points="${xy.map((q) => q.map((n) => n.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${colour}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${colour}"/>
      ${points.map((x, i) => `<rect x="${(xy[i][0] - 6).toFixed(1)}" y="0" width="12" height="${H}" fill="transparent" class="ceo-hit"${tipAttr([dayMon(x.date), '₹' + x.price.toFixed(2) + '/kg'])}/>`).join('')}
    </svg>`;
  }
  function _aluCard() {
    const right = _alu && _alu.sheetUrl ? `<a class="ceo-link" href="${esc(_alu.sheetUrl)}" target="_blank" rel="noopener">Tracker sheet →</a>` : '';
    let body;
    if (!_alu) body = empty('Loading prices…');
    else if (_alu.error) body = empty('Price sheet not reachable: ' + _alu.error);
    else if (!_alu.latest.length) body = empty('No prices in the tracker yet.');
    else {
      body = `<div class="ceo-alu">${_alu.latest.map((x) => {
        const key = String(x.source).toLowerCase().replace(/[^a-z]/g, '');
        const colour = ALU_COL[key] || 'var(--ceo-accent)';
        const ch = x.change;
        const chip = ch == null || ch === 0 ? '<span class="ceo-alu-ch">no change</span>'
          : `<span class="ceo-alu-ch ${ch < 0 ? 'down' : 'up'}">${ch < 0 ? '▼' : '▲'} ₹${Math.abs(ch).toFixed(2)}</span>`;
        const pts = (_alu.history || []).filter((h) => String(h.source).toLowerCase().replace(/[^a-z]/g, '') === key).slice(-30);
        return `<div class="ceo-alu-t" style="--alu:${colour};">
          <div class="ceo-alu-h"><b>${esc(x.source)}</b><small>${esc(x.grade)}</small></div>
          <div class="ceo-alu-v">₹${x.price.toFixed(2)}<small>/kg</small></div>
          <div class="ceo-alu-m">${chip}<span>${esc(x.date ? dayMon(x.date) : '')}</span></div>
          ${_aluSpark(pts, colour)}
          <div class="ceo-alu-s">${x.url ? `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.status || 'Source')}</a>` : esc(x.status)}</div>
        </div>`;
      }).join('')}</div>
      <p class="ceo-foot">Hindalco / NALCO basic list prices and the MCX futures close — benchmarks, not delivered quotes. Change is against the previous circular / close.</p>`;
    }
    return card('Aluminium price', 'Ingot, ₹ per kg · updated daily', right, body, 'ceo-alu-card');
  }

  const card = (title, sub, right, body, extraCls) => `<section class="ceo-card ${extraCls || ''}">
      <header class="ceo-card-h"><div class="ceo-card-t">${CARD_IC[title] ? `<span class="ceo-h-ic t-${CARD_IC[title][1]}">${icon(CARD_IC[title][0])}</span>` : ''}<div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div></div>${right || ''}</header>${body}</section>`;
  const link = (href, text) => `<a class="ceo-link" href="${href}">${text} →</a>`;
  const empty = (t) => `<div class="ceo-empty">${esc(t)}</div>`;
  const legend = (items) => `<div class="ceo-legend">${items.map(([c, l]) => `<span><i style="background:${c}"></i>${esc(l)}</span>`).join('')}</div>`;

  function _tile(key, label, value, sub, tone, href) {
    return `<a class="ceo-tile t-${tone}" href="${href}">
      <div class="ceo-tile-ic">${icon(key)}</div>
      <div class="ceo-tile-body"><div class="ceo-tile-l">${esc(label)}</div><div class="ceo-tile-v">${value}</div><div class="ceo-tile-s">${sub}</div></div>
    </a>`;
  }

  // Donut: segments [{label, value, color}], 2px surface gap between them.
  function _donut(segs, centerValue, centerLabel) {
    const total = segs.reduce((s, x) => s + x.value, 0);
    const r = 56, C = 2 * Math.PI * r, gap = total && segs.filter(s => s.value).length > 1 ? 3 : 0;
    let off = 0;
    const arcs = total ? segs.filter(s => s.value).map(s => {
      const len = s.value / total * C;
      const arc = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${s.color}" stroke-width="16"
        stroke-dasharray="${Math.max(0, len - gap)} ${C}" stroke-dashoffset="${-off}" transform="rotate(-90 70 70)"
        ${tipAttr([s.label + ': ' + s.value, Math.round(s.value / total * 100) + '% of ' + total])} class="ceo-hit"/>`;
      off += len;
      return arc;
    }).join('') : `<circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--ceo-grid)" stroke-width="16"/>`;
    return `<svg viewBox="0 0 140 140" class="ceo-donut" role="img" aria-label="${esc(centerLabel)}">
      ${arcs}
      <text x="70" y="68" text-anchor="middle" class="ceo-donut-v">${centerValue}</text>
      <text x="70" y="86" text-anchor="middle" class="ceo-donut-l">${esc(centerLabel)}</text></svg>`;
  }

  // Column chart. series: [{name, color, values}], one axis only.
  function _columns({ labels, series, fmt, tipLabels, height = 200 }) {
    // Drawn in a 440-unit-wide box: these charts sit in ~400-450px cards, so
    // one SVG unit ≈ one CSS px and the 12px axis text stays 12px on screen.
    const W = 440, H = height, pl = 46, pr = 4, pt = 12, pb = 26;
    const { max, step } = niceScale(Math.max(0, ...series.flatMap(s => s.values)));
    const iw = W - pl - pr, ih = H - pt - pb, n = labels.length;
    const band = iw / n;
    const bw = Math.min(22, (band * 0.72 - (series.length - 1) * 2) / series.length);
    const groupW = bw * series.length + (series.length - 1) * 2;
    const y = (v) => pt + ih - (v / max) * ih;
    const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
    const grid = ticks.map(t => `<line x1="${pl}" x2="${W - pr}" y1="${y(t)}" y2="${y(t)}" class="${t ? 'ceo-gridl' : 'ceo-base'}"/>
      <text x="${pl - 6}" y="${y(t) + 3.5}" text-anchor="end" class="ceo-axis">${fmt(t)}</text>`).join('');
    const bars = labels.map((lab, i) => {
      const x0 = pl + band * i + (band - groupW) / 2;
      const cols = series.map((s, j) => {
        const v = s.values[i] || 0, x = x0 + j * (bw + 2), top = y(v), h = pt + ih - top;
        const rr = Math.min(4, h, bw / 2);
        const d = h <= 0 ? '' : `M${x},${pt + ih} V${top + rr} Q${x},${top} ${x + rr},${top} H${x + bw - rr} Q${x + bw},${top} ${x + bw},${top + rr} V${pt + ih} Z`;
        return d ? `<path d="${d}" fill="${s.color}"/>` : '';
      }).join('');
      const tip = tipAttr([tipLabels ? tipLabels[i] : lab, ...series.map(s => s.name + ': ' + (s.tipFmt || fmt)(s.values[i] || 0))]);
      return `<g>${cols}<rect x="${pl + band * i}" y="${pt}" width="${band}" height="${ih}" fill="transparent" class="ceo-hit"${tip}/>
        <text x="${pl + band * i + band / 2}" y="${H - 8}" text-anchor="middle" class="ceo-axis">${esc(lab)}</text></g>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="ceo-chart" role="img">${grid}${bars}</svg>`;
  }

  /* ── sections ────────────────────────────────────────────────────────── */
  function _meetings(m, today) {
    const byDay = {};
    for (const x of m.upcoming) (byDay[x.date] = byDay[x.date] || []).push(x);
    const days = Object.keys(byDay).sort();
    const myName = (window.currentUser?.name || '').trim().toLowerCase();
    // Location is free text ("Zoom: https://...", "Board room", a bare link,
    // trailing punctuation from a pasted sentence) — pull a link out of it
    // wherever it sits instead of requiring the whole field to be one.
    const findUrl = (s) => {
      const str = String(s || '');
      let m = str.match(/https?:\/\/[^\s,;'"]+/i);
      if (m) return m[0].replace(/[.,;:)\]]+$/, '');
      m = str.match(/\bwww\.[^\s,;'"]+/i);
      return m ? 'https://' + m[0].replace(/[.,;:)\]]+$/, '') : null;
    };
    const body = days.length ? `<div class="ceo-timeline">${days.map(d => `
        <div class="ceo-tday"><div class="ceo-tday-h">${d === today ? 'Today' : esc(new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }))}</div>
        ${byDay[d].map(x => {
          const attendees = String(x.attendees || '').split(',').map(s => s.trim());
          const amInvited = attendees.some(a => a.toLowerCase() === myName);
          const joinUrl = findUrl(x.location);
          const actions = (joinUrl || amInvited) ? `<div class="ceo-tev-actions">
              ${joinUrl ? `<a href="${esc(joinUrl)}" target="_blank" rel="noopener" class="ceo-mini-btn ceo-mini-btn-primary">Join</a>` : ''}
              ${amInvited ? `<button type="button" class="ceo-mini-btn" data-decline-meeting="${esc(x.id)}">Can't attend</button>` : ''}
            </div>` : '';
          return `<div class="ceo-tev">
            <div class="ceo-tev-t">${esc(x.startTime || '—')}${x.endTime ? '<small>' + esc(x.endTime) + '</small>' : ''}</div>
            <div class="ceo-tev-b"><b>${esc(x.title)}</b><small>${esc([x.organizer ? 'by ' + x.organizer : '', !joinUrl ? x.location : ''].filter(Boolean).join(' · ') || '—')}</small>${actions}</div>
          </div>`;
        }).join('')}</div>`).join('')}</div>`
      : empty('No meetings scheduled in the next 7 days.');
    const right = `<div class="ceo-mtg-right" style="display:flex;align-items:center;gap:10px;">
        <button type="button" id="ceo-add-meeting" class="ceo-mini-btn ceo-mini-btn-primary">+ Add Meeting</button>
        ${link('#scheduler', 'Scheduler')}
      </div>`;
    return card('Meetings', m.today + ' today · ' + m.next7Days + ' in the next 7 days', right, body);
  }

  /* ── Add Meeting modal — same fields/behavior as the Scheduler page's own
     "Schedule a Meeting" modal (checkbox attendees, POST /api/meetings), so a
     CEO doesn't have to leave the dashboard to put something on the calendar. */
  let _meetingUsers = null;

  function _addMinutes(hhmm, mins) {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
    const total = (h * 60 + m + mins + 1440) % 1440;
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }

  // Start Time choices: every 15 minutes, "HH:MM" values shown as 10:30 AM.
  // Pre-picks `sel`, else the next half hour from now.
  function _timeOptions(sel) {
    if (!sel) {
      const d = new Date();
      const m = Math.ceil((d.getHours() * 60 + d.getMinutes() + 1) / 30) * 30 % 1440;
      sel = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    }
    const out = [];
    for (let m = 0; m < 1440; m += 15) {
      const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0');
      const v = String(h).padStart(2, '0') + ':' + mm;
      out.push(`<option value="${v}"${v === sel ? ' selected' : ''}>${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}</option>`);
    }
    return out.join('');
  }

  // Outside guests: emails separated by commas, semicolons or spaces.
  // Returns { emails } or { bad } naming the first one that isn't an email.
  function _guestEmails(text) {
    const parts = String(text || '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    const bad = parts.find(p => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p));
    return bad ? { bad } : { emails: [...new Set(parts.map(p => p.toLowerCase()))] };
  }

  // Same chip-box + type-to-filter combobox as Scheduler's own Add Meeting
  // modal ("Attendees mai type krne ka option bhi aana chahiye") — selection
  // lives as .ceo-chip elements in the DOM, read straight off at submit time.
  function _bindAttendeesCombobox(users) {
    const box = document.getElementById('ceo-mtg-attendees-box');
    const input = document.getElementById('ceo-mtg-attendees-input');
    const dd = document.getElementById('ceo-mtg-attendees-dd');
    const picked = () => new Set([...box.querySelectorAll('.ceo-chip')].map(c => c.dataset.name.toLowerCase()));

    const addChip = (name) => {
      if (picked().has(name.toLowerCase())) return;
      const chip = document.createElement('span');
      chip.className = 'ceo-chip';
      chip.dataset.name = name;
      chip.style.cssText = 'display:inline-flex;align-items:center;gap:5px;background:var(--ceo-tone-bg);color:var(--ceo-accent);font-size:12px;font-weight:600;padding:3px 6px 3px 10px;border-radius:999px;';
      chip.innerHTML = `${esc(name)}<button type="button" style="border:none;background:transparent;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;">×</button>`;
      chip.querySelector('button').addEventListener('click', () => chip.remove());
      box.insertBefore(chip, input);
    };

    const showMatches = () => {
      const q = input.value.trim().toLowerCase();
      const already = picked();
      const matches = users.filter(u => !already.has(u.name.toLowerCase())
        && (!q || u.name.toLowerCase().includes(q) || (u.department || '').toLowerCase().includes(q)));
      if (!matches.length) { dd.style.display = 'none'; return; }
      dd.innerHTML = matches.map(u => `<div class="ceo-attendee-opt" style="padding:7px 12px;font-size:13px;cursor:pointer;" data-name="${esc(u.name)}">
          <b>${esc(u.name)}</b>${u.department ? ` <span style="color:var(--ceo-muted);">— ${esc(u.department)}</span>` : ''}
        </div>`).join('');
      const r = box.getBoundingClientRect();
      dd.style.top = (r.bottom + 3) + 'px'; dd.style.left = r.left + 'px'; dd.style.width = r.width + 'px';
      dd.style.display = 'block';
    };

    input.addEventListener('input', showMatches);
    input.addEventListener('focus', showMatches);
    box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.ceo-attendee-opt');
      if (!opt) return;
      addChip(opt.dataset.name);
      input.value = '';
      input.focus();
      showMatches();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !input.value) box.querySelector('.ceo-chip:last-of-type')?.remove();
    });
    document.addEventListener('click', (e) => { if (!box.contains(e.target) && e.target !== dd) dd.style.display = 'none'; });
  }

  async function _openAddMeetingModal() {
    document.getElementById('ceo-meeting-modal-overlay')?.remove();
    if (!_meetingUsers) { try { _meetingUsers = await Utils.apiFetch('/api/users?lite=1') || []; } catch { _meetingUsers = []; } }
    const inputStyle = 'width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid var(--ceo-border);border-radius:8px;font-size:13px;color:var(--ceo-ink);background:var(--ceo-surface);outline:none;';
    const labelStyle = 'display:block;font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ceo-ink2);margin-bottom:5px;';
    const DURATIONS = [['15', '15 min'], ['30', '30 min'], ['45', '45 min'], ['60', '1 hour'], ['90', '1.5 hours'], ['120', '2 hours'], ['', 'Custom']];
    const bodyHTML = `<div class="ceo" style="max-width:none;padding:0;"><div style="display:flex;flex-direction:column;gap:14px;">
        <div class="ceo-mtg-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div style="grid-column:1/-1;"><label style="${labelStyle}">Title <span style="color:var(--ceo-crit);">*</span></label>
            <input id="ceo-mtg-title" style="${inputStyle}" placeholder="e.g. Vendor review call" /></div>
          <div><label style="${labelStyle}">Date <span style="color:var(--ceo-crit);">*</span></label>
            <input id="ceo-mtg-date" type="date" value="${_data.today}" style="${inputStyle}" /></div>
          <div><label style="${labelStyle}">Duration</label>
            <select id="ceo-mtg-duration" style="${inputStyle}background:var(--ceo-surface);">${DURATIONS.map(([v, l]) => `<option value="${v}"${v === '30' ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
          <div><label style="${labelStyle}">Start Time <span style="color:var(--ceo-crit);">*</span></label>
            <select id="ceo-mtg-start" style="${inputStyle}background:var(--ceo-surface);">${_timeOptions('')}</select></div>
          <div><label style="${labelStyle}">End Time</label>
            <input id="ceo-mtg-end" type="time" disabled style="${inputStyle}background:var(--ceo-hover);color:var(--ceo-muted);cursor:not-allowed;" /></div>
        </div>
        <div><label style="${labelStyle}">Attendees (Team)</label>
          <div id="ceo-mtg-attendees-box" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-height:40px;box-sizing:border-box;padding:5px 8px;border:1.5px solid var(--ceo-border);border-radius:8px;background:var(--ceo-surface);cursor:text;">
            <input id="ceo-mtg-attendees-input" type="text" autocomplete="off" placeholder="Select attendees…" style="flex:1;min-width:120px;border:none;outline:none;font-size:13px;background:transparent;color:var(--ceo-ink);" /></div>
          <div id="ceo-mtg-attendees-dd" style="display:none;position:fixed;z-index:9999;background:var(--ceo-surface);border:1px solid var(--ceo-border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:200px;overflow-y:auto;"></div></div>
        <div>
          <label style="${labelStyle}">Outside guests (email)</label>
          <input id="ceo-mtg-guests" type="text" autocomplete="off" placeholder="e.g. client@company.com, ca@firm.in" style="${inputStyle}" />
          <div style="font-size:11px;color:var(--ceo-muted);margin-top:4px;">Not on the ERP? Add their email — they get the same invite.</div>
        </div>
        <div><label style="${labelStyle}">Agenda</label>
          <textarea id="ceo-mtg-notes" rows="3" placeholder="Optional — what's the meeting about?" style="${inputStyle}resize:none;font-family:inherit;"></textarea></div>
        <div><label style="${labelStyle}">Meet Link</label>
          <div style="font-size:10.5px;color:var(--ceo-muted);text-transform:uppercase;letter-spacing:.04em;margin:-2px 0 5px;">Leave blank for auto Google Meet, if configured</div>
          <input id="ceo-mtg-location" style="${inputStyle}" placeholder="https://meet.google.com/..." /></div>
      </div></div>`;
    const footerHTML = `<button type="button" id="ceo-mtg-cancel" class="btn-secondary">Close</button>
      <button type="button" id="ceo-mtg-save" class="btn-primary">Save</button>`;
    document.body.insertAdjacentHTML('beforeend', window.UI.modal({
      id: 'ceo-meeting-modal-overlay', title: 'Schedule a Meeting',
      subtitle: 'Only you and whoever you invite will see this on their Scheduler',
      width: 480, closeButtonId: 'ceo-mtg-close', hiddenByDefault: false, bodyHTML, footerHTML,
    }));
    const overlay = document.getElementById('ceo-meeting-modal-overlay');
    const close = () => overlay.remove();
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.getElementById('ceo-mtg-close').addEventListener('click', close);
    document.getElementById('ceo-mtg-cancel').addEventListener('click', close);
    document.getElementById('ceo-mtg-title').focus();
    _bindAttendeesCombobox(_meetingUsers);
    const recomputeEnd = () => {
      const mins = parseInt(document.getElementById('ceo-mtg-duration').value, 10);
      const start = document.getElementById('ceo-mtg-start').value;
      document.getElementById('ceo-mtg-end').value = (start && Number.isFinite(mins)) ? _addMinutes(start, mins) : '';
    };
    document.getElementById('ceo-mtg-duration').addEventListener('change', recomputeEnd);
    document.getElementById('ceo-mtg-start').addEventListener('change', recomputeEnd);
    recomputeEnd();
    document.getElementById('ceo-mtg-save').addEventListener('click', async () => {
      const title = document.getElementById('ceo-mtg-title').value.trim();
      const date = document.getElementById('ceo-mtg-date').value;
      const startTime = document.getElementById('ceo-mtg-start').value;
      if (!title || !date) { Utils.showToast('Title and date are required', 'error'); return; }
      const guests = _guestEmails(document.getElementById('ceo-mtg-guests').value);
      if (guests.bad) { Utils.showToast(`"${guests.bad}" is not an email address`, 'error'); return; }
      const attendees = [...document.querySelectorAll('#ceo-mtg-attendees-box .ceo-chip')].map(c => c.dataset.name).concat(guests.emails);
      const btn = document.getElementById('ceo-mtg-save');
      btn.disabled = true; btn.textContent = 'Scheduling…';
      try {
        await Utils.apiFetch('/api/meetings', {
          method: 'POST',
          body: JSON.stringify({
            title, date,
            startTime,
            endTime: document.getElementById('ceo-mtg-end').value,
            attendees,
            location: document.getElementById('ceo-mtg-location').value.trim(),
            notes: document.getElementById('ceo-mtg-notes').value.trim(),
          }),
        });
        close();
        Utils.showToast('Meeting scheduled', 'success');
        await _load();
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Save';
        Utils.showToast(e.message || 'Failed to schedule meeting', 'error');
      }
    });
  }

  function _leave(l) {
    const item = (x, when) => `<div class="ceo-lrow"><span class="ceo-av">${esc(initials(x.name))}</span>
      <div><b>${esc(x.name)}</b><small>${esc(when)}</small></div><span class="ceo-chip">${esc(x.type)}${x.halfDay ? ' · ½' : ''}</span></div>`;
    const today = l.onLeaveToday.length ? l.onLeaveToday.map(x => item(x, x.to && x.to !== x.from ? 'till ' + dayMon(x.to) : 'today')).join('') : empty('Nobody is on leave today.');
    const up = l.upcoming.length ? `<div class="ceo-subh">Coming up this week</div>` + l.upcoming.map(x => item(x, dayMon(x.from) + (x.to !== x.from ? ' – ' + dayMon(x.to) : ''))).join('') : '';
    return card('On leave today', l.onLeaveToday.length + ' out today', link('#hr-leave', 'Leave'), today + up);
  }

  function _misChart() {
    const toggle = `<div class="ceo-seg">${[['week', 'This week'], ['month', 'This month']].map(([k, l]) =>
      `<button data-mis-period="${k}" class="${_misPeriod === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    let body;
    if (!_mis) body = empty('Loading MIS…');
    else if (_mis.error) body = empty('Could not load MIS: ' + _mis.error);
    else if (!_mis.rows.length) body = empty('No tasks were due in this period.');
    else {
      const rows = _mis.rows.slice().sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      body = legend([['var(--ceo-good)', 'Completed'], ['var(--ceo-warn)', 'Pending'], ['var(--ceo-crit)', 'Delayed']])
        + `<div class="ceo-mis">${rows.map(r => {
          const total = r.total || 0, delayed = r.delayed || 0;
          const pending = Math.max(0, (r.pending || 0) - delayed);
          const seg = (v, c) => v ? `<div style="flex:${v};background:${c}"></div>` : '';
          const score = r.score ?? 0;
          const band = score >= 80 ? 'good' : score >= 50 ? 'warn' : 'crit';
          return `<div class="ceo-misrow"${tipAttr([r.name, r.completed + ' completed · ' + pending + ' pending · ' + delayed + ' delayed', 'of ' + total + ' tasks · score ' + score + '%'])}>
            <div class="ceo-misname">${esc(r.name)}</div>
            <div class="ceo-stack">${seg(r.completed, 'var(--ceo-good)')}${seg(pending, 'var(--ceo-warn)')}${seg(delayed, 'var(--ceo-crit)')}</div>
            <div class="ceo-misscore"><span class="ceo-dot ceo-dot-${band}"></span>${score}%</div>
          </div>`;
        }).join('')}</div><p class="ceo-foot">Score = completed% − ½ × delayed%. ${link('#mis', 'Full MIS report')}</p>`;
    }
    return card('Team performance (MIS)', 'Delegation tasks due in the period', toggle, body);
  }

  /* Sales: the retail daily report (per shop), export orders (PI value of
     every order not cancelled) and trading (its Tally Trial Balance). */
  function _sales(f) {
    const r = f.retail || [];
    const sum = (k) => r.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    const shops = r.map((x) => `${esc(x.branch)} ${inrShort(x.mtd)}`).join(' · ') || 'No shop entries yet';
    const last = r.map((x) => x.lastDay).filter(Boolean).sort().pop();
    const ex = f.export;
    const trading = (f.divisions || []).find((d) => /trad/i.test(d.division) && !d.missing);
    const tiles = [
      _tile('shop', 'Retail sales · this month', inrShort(sum('mtd')), shops, 'blue', '#retail-sales'),
      _tile('shop', 'Retail sales · this year', inrShort(sum('fy')), last ? 'Daily Report, last entry ' + dayMon(last) : 'Daily Report (as per Tally)', 'indigo', '#retail-sales'),
      _tile('ship', 'Export orders · this month', ex ? byCur(ex.month) : '—', ex ? `${ex.count.month} order${ex.count.month === 1 ? '' : 's'} (PI value)` : esc(f.errors?.export || 'Order sheet not reachable'), 'teal', '#order-sheet'),
      _tile('ship', 'Export orders · this year', ex ? byCur(ex.fy) : '—', ex ? `${ex.count.fy} orders · not yet packed ${byCur(ex.open)}` : '', 'green', '#order-sheet'),
      _tile('trade', 'Trading sales', trading ? inrShort(trading.sales) : '—', trading ? 'Tally TB ' + dayMon(trading.from) + ' – ' + dayMon(trading.to) : 'No Trading Trial Balance uploaded', 'amber', '#mis-finance'),
    ];
    return `<div class="ceo-sech">Sales</div><div class="ceo-tiles">${tiles.join('')}</div>`;
  }

  // Each division's latest Tally Trial Balance (MIS Financials).
  function _financials(f) {
    const d = (f.divisions || []);
    const have = d.filter((x) => !x.missing);
    const sign = (v) => (v == null ? '—' : `<span style="color:${v < 0 ? 'var(--ceo-crit)' : 'var(--ceo-ink)'}">${v < 0 ? '(' + inrShort(-v) + ')' : inrShort(v)}</span>`);
    const tot = (k) => have.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    const body = have.length ? `<div class="ceo-tablewrap"><table class="ceo-table m-cards">
      <thead><tr><th>Division</th><th>Period</th><th class="r">Sales</th><th class="r">Gross Profit</th><th class="r">Net Profit</th></tr></thead>
      <tbody>${d.map((x) => x.missing ? `<tr><td class="m-card-title"><b>${esc(x.division)}</b></td><td colspan="4" class="ceo-dim">No Trial Balance uploaded yet</td></tr>`
        : `<tr><td class="m-card-title"><b>${esc(x.division)}</b></td><td><small style="display:inline;">${esc(dayMon(x.from))} – ${esc(dayMon(x.to))}</small>${x.closingStock == null ? ' <span class="ceo-badge ceo-badge-warn" title="Gross Profit needs the closing stock">no closing stock</span>' : ''}</td>
          <td class="r num">${sign(x.sales)}</td><td class="r num">${sign(x.gp)}</td><td class="r num"><b>${sign(x.np)}</b></td></tr>`).join('')}
        ${have.length > 1 ? `<tr><td><b>Total</b></td><td></td><td class="r num"><b>${sign(tot('sales'))}</b></td><td class="r num"><b>${sign(tot('gp'))}</b></td><td class="r num"><b>${sign(tot('np'))}</b></td></tr>` : ''}
      </tbody></table></div>
      <p class="ceo-foot">From each division's latest Tally Trial Balance — periods can differ. ${link('#mis-finance', 'MIS Financials')}</p>`
      : empty(f.errors?.mis ? 'Could not read the Trial Balances: ' + f.errors.mis : 'No Trial Balance uploaded yet — Jayesh uploads them on MIS Financials.');
    return card('Financials', 'Sales, Gross Profit and Net Profit per division', link('#mis-finance', 'MIS Financials'), body, 'ceo-span2');
  }

  // Export tracker: the shipment target banner, with reactions for the team.
  function _shipCard() {
    const t = _ship;
    let body;
    if (!t) body = empty('Loading…');
    else if (!t.target) body = empty('No shipment target set.') + (t.canEdit ? '<p class="ceo-foot">Set it on the Dashboard.</p>' : '');
    else {
      const pct = Math.min(100, Math.round((t.done / t.target) * 100));
      const daysLeft = Math.ceil((new Date(t.by + 'T23:59:59') - new Date()) / 86400000);
      const hit = t.left === 0;
      const col = hit ? 'var(--ceo-good)' : daysLeft < 0 ? 'var(--ceo-crit)' : 'var(--ceo-accent)';
      body = `<div class="ceo-ship-art" aria-hidden="true"><svg width="150" height="92" viewBox="0 0 150 92" fill="none"><path d="M0 74 Q18 68 36 74 T72 74 T108 74 T150 74 V92 H0Z" fill="#bfdbfe"/><rect x="24" y="44" width="13" height="11" rx="1" fill="#f97316"/><rect x="38" y="44" width="13" height="11" rx="1" fill="#0ea5e9"/><rect x="52" y="44" width="13" height="11" rx="1" fill="#22c55e"/><rect x="66" y="44" width="13" height="11" rx="1" fill="#eab308"/><rect x="80" y="44" width="13" height="11" rx="1" fill="#ef4444"/><rect x="31" y="32" width="13" height="11" rx="1" fill="#14b8a6"/><rect x="45" y="32" width="13" height="11" rx="1" fill="#f59e0b"/><rect x="59" y="32" width="13" height="11" rx="1" fill="#3b82f6"/><rect x="73" y="32" width="13" height="11" rx="1" fill="#f43f5e"/><rect x="99" y="26" width="24" height="29" rx="2" fill="#f8fafc" stroke="#cbd5e1"/><rect x="103" y="31" width="4" height="4" fill="#1e40af"/><rect x="109" y="31" width="4" height="4" fill="#1e40af"/><rect x="115" y="31" width="4" height="4" fill="#1e40af"/><rect x="103" y="39" width="4" height="4" fill="#1e40af"/><rect x="109" y="39" width="4" height="4" fill="#1e40af"/><rect x="115" y="39" width="4" height="4" fill="#1e40af"/><rect x="111" y="15" width="7" height="11" fill="#334155"/><rect x="111" y="15" width="7" height="3" fill="#ef4444"/><path d="M12 55 H138 L126 75 H25 Z" fill="#1e3a8a"/><path d="M12 55 H138 L135 60 H15 Z" fill="#dc2626"/><path d="M0 80 Q18 74 36 80 T72 80 T108 80 T150 80 V92 H0Z" fill="#93c5fd" opacity=".75"/></svg></div>
        <div class="ceo-ship-body">
          <div style="font-size:2.3rem;font-weight:800;color:${col};line-height:1.1;">${t.done}<span style="font-size:1.35rem;color:var(--ceo-muted);font-weight:700;"> / ${t.target}</span>
            <span style="font-size:13px;font-weight:600;color:var(--ceo-ink2);margin-left:4px;">shipped</span></div>
          <div style="height:9px;border-radius:99px;background:rgba(148,163,184,.25);overflow:hidden;margin:10px 0 8px;"><div style="height:100%;width:${pct}%;background:${col};border-radius:99px;"></div></div>
          <div style="font-size:13px;color:var(--ceo-ink2);">${hit ? 'Target done 🎉' : `<b style="color:var(--ceo-ink);">${t.left}</b> to go`} · ${daysLeft >= 0 ? `${daysLeft} day${daysLeft === 1 ? '' : 's'} left` : 'date passed'}</div>
          ${t.shipments?.length ? `<div style="font-size:11.5px;color:var(--ceo-muted);margin-top:6px;">Done: ${t.shipments.map((x) => esc(x.invoiceNo)).join(', ')}</div>` : ''}
        </div>
        ${_reactions()}`;
    }
    return `<section class="ceo-card ceo-ship"><header class="ceo-card-h"><div class="ceo-card-t"><span class="ceo-h-ic t-blue">${icon('target')}</span><div><h2>${esc(t?.title || 'Export shipment target')}</h2><p>${t?.target ? `${t.target} shipments by ${esc(dayMon(t.by))}` : 'Export Documentation shipments'}</p></div></div>${link('#export-documentation', 'Export Docs')}</header>${body}</section>`;
  }
  function _reactions() {
    if (!_shipRx.length) return '';
    return `<div class="ceo-rx" title="Cheer the export team">${_shipRx.map((r) => `<button type="button" class="ceo-rx-b${r.mine ? ' on' : ''}" data-rx="${esc(r.emoji)}"${r.names.length ? tipAttr([r.emoji + ' ' + r.count, ...r.names.slice(0, 12)]) : ''}>${r.emoji}${r.count ? `<b>${r.count}</b>` : ''}</button>`).join('')}
</div>`;
  }

  // Stock: the closing stock value typed on each division's Trial Balance
  // upload (₹), then each IMS book's items and quantity on hand (IMS keeps
  // no rates, so those are counts).
  function _stockCard(st, divisions) {
    const val = (re) => (divisions || []).filter((d) => !d.missing && re.test(d.division) && d.closingStock != null);
    const valRow = (d) => `<a class="ceo-lrow" href="#mis-finance" style="text-decoration:none;color:inherit;">
        <span class="ceo-av">${icon(/retail/i.test(d.division) ? 'shop' : 'stock')}</span>
        <div><b>${esc(d.division)}</b><small>Closing stock as on ${esc(dayMon(d.to))} (Tally TB)</small></div>
        <span class="ceo-chip">${inrShort(d.closingStock)}</span></a>`;
    const exportVal = val(/export/i), tradingVal = val(/trad/i), retailVal = val(/retail/i);
    const ORDER = ['Stores', 'ALU', 'Accessories', 'Trading'];
    const NAME = { Stores: 'IMS Stores', ALU: 'IMS Aluminium & SS', Accessories: 'IMS Accessories', Trading: 'IMS Trading' };
    const HREF = { Stores: '#ims-stores', ALU: '#ims-alu', Accessories: '#ims-accessories', Trading: '#ims-trading' };
    const books = (st.ims || []).slice().sort((a, b) => (ORDER.indexOf(a.category) + 99) % 99 - (ORDER.indexOf(b.category) + 99) % 99);
    const qty = (b) => Object.entries(b.byUom).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([u, v]) => `${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })} ${esc(u)}`).join(' · ');
    const row = (b) => `<a class="ceo-lrow" href="${HREF[b.category] || '#ims-stores'}" style="text-decoration:none;color:inherit;">
        <span class="ceo-av">${icon('stock')}</span>
        <div><b>${esc(NAME[b.category] || b.category)}</b><small>${qty(b) || '—'}</small></div>
        <span class="ceo-chip">${b.items} item${b.items === 1 ? '' : 's'}${b.low ? ` · <span style="color:var(--ceo-crit);">${b.low} low</span>` : ''}</span></a>`;
    const exportBooks = books.filter((b) => b.category !== 'Trading');
    const trading = books.filter((b) => b.category === 'Trading');
    const body = `<div class="ceo-subh" style="margin-top:0;">Export</div>${exportVal.map(valRow).join('')}${exportBooks.map(row).join('')}
        <div class="ceo-subh">Trading</div>${tradingVal.map(valRow).join('')}${trading.map(row).join('')}
        <div class="ceo-subh">Retail</div>${retailVal.length ? retailVal.map(valRow).join('')
          : `<div class="ceo-lrow"><span class="ceo-av">${icon('shop')}</span><div><b>Satellite · Bopal</b><small>Type the closing stock on the shops' Trial Balance upload</small></div></div>`}`;
    return card('Stock', 'Closing stock value (Tally) and quantity on hand (IMS)', '', body);
  }

  /* ── render ──────────────────────────────────────────────────────────── */
  const STYLE = `<style>
    .ceo { --ceo-surface:#ffffff; --ceo-page:transparent; --ceo-ink:#0b0b0b; --ceo-ink2:#52514e; --ceo-muted:#898781;
      --ceo-grid:#e9e8e3; --ceo-base:#c3c2b7; --ceo-border:rgba(11,11,11,.09); --ceo-hover:#f6f6f3;
      --ceo-s1:#2a78d6; --ceo-s2:#eb6834; --ceo-good:#0ca30c; --ceo-warn:#fab219; --ceo-crit:#d03b3b; --ceo-accent:#2a78d6;
      --ceo-s3:#119c8d; --ceo-tone-bg:#eef4fc; font-family:inherit; color:var(--ceo-ink); max-width:none; margin:0; padding:4px 0 40px; }
    :root[data-theme="dark"] .ceo { --ceo-surface:#1a1a19; --ceo-ink:#ffffff; --ceo-ink2:#c3c2b7; --ceo-muted:#898781;
      --ceo-grid:#2c2c2a; --ceo-base:#383835; --ceo-border:rgba(255,255,255,.10); --ceo-hover:#232322;
      --ceo-s1:#3987e5; --ceo-s2:#d95926; --ceo-s3:#2bbfae; --ceo-accent:#3987e5; --ceo-tone-bg:#1f2a38; }
    .ceo-top { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:18px; }
    .ceo-top h1 { font-size:22px; font-weight:700; letter-spacing:-.02em; margin:0; color:var(--ceo-ink); }
    .ceo-top p { font-size:13px; color:var(--ceo-ink2); margin:4px 0 0; }
    .ceo-btn { display:inline-flex; align-items:center; gap:6px; padding:8px 14px; border-radius:9px; border:1px solid var(--ceo-border);
      background:var(--ceo-surface); color:var(--ceo-ink); font-size:13px; font-weight:600; cursor:pointer; }
    .ceo-btn:hover { background:var(--ceo-hover); }
    .ceo-tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; margin-bottom:16px; }
    .ceo-tile { display:flex; gap:12px; align-items:flex-start; padding:16px; border-radius:14px; background:var(--ceo-surface);
      border:1px solid var(--ceo-border); text-decoration:none; color:inherit; transition:transform .12s, box-shadow .12s; }
    .ceo-tile:hover { transform:translateY(-1px); box-shadow:0 6px 18px rgba(0,0,0,.06); }
    .ceo-tile-ic { width:38px; height:38px; border-radius:10px; display:grid; place-items:center; flex-shrink:0; background:var(--ceo-tone-bg); color:var(--ceo-accent); }
    .ceo-tone-crit { color:var(--ceo-crit); } .ceo-tone-warn { color:#b77b00; } .ceo-tone-good { color:var(--ceo-good); }
    .ceo-tile-l { font-size:12px; font-weight:600; color:var(--ceo-ink2); }
    .ceo-tile-v { font-size:28px; font-weight:700; letter-spacing:-.02em; line-height:1.15; margin-top:2px; color:var(--ceo-ink); }
    .ceo-tile-s { font-size:12px; color:var(--ceo-muted); margin-top:2px; }
    .ceo-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px; align-items:stretch; }
    .ceo-col { display:flex; flex-direction:column; gap:16px; min-width:0; } .ceo-col > .ceo-card:last-child { flex:1; }
    .ceo-span2 { grid-column:span 2; }
    @media (max-width:1100px) { .ceo-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
    @media (max-width:720px) { .ceo-grid { grid-template-columns:minmax(0,1fr); } .ceo-span2 { grid-column:auto; } }
    .ceo-card { background:var(--ceo-surface); border:1px solid var(--ceo-border); border-radius:14px; padding:18px; min-width:0; }
    .ceo-card-h { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:14px; }
    .ceo-card-h h2 { font-size:15px; font-weight:700; margin:0; color:var(--ceo-ink); }
    .ceo-card-h p { font-size:12px; color:var(--ceo-muted); margin:3px 0 0; }
    .ceo-link { font-size:12.5px; font-weight:600; color:var(--ceo-accent); text-decoration:none; white-space:nowrap; }
    .ceo-link-warn { color:#b77b00; }
    .ceo-empty { font-size:13px; color:var(--ceo-muted); padding:18px 0; text-align:center; }
    .ceo-legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; color:var(--ceo-ink2); margin-bottom:8px; }
    .ceo-legend i { display:inline-block; width:10px; height:10px; border-radius:3px; margin-right:6px; vertical-align:-1px; }
    .ceo-chart { width:100%; height:auto; display:block; overflow:visible; }
    .ceo-gridl { stroke:var(--ceo-grid); stroke-width:1; } .ceo-base { stroke:var(--ceo-base); stroke-width:1; }
    .ceo-axis { font-size:12px; fill:var(--ceo-muted); font-variant-numeric:tabular-nums; }
    .ceo-hit { cursor:default; } rect.ceo-hit:hover { fill:var(--ceo-ink); fill-opacity:.04; }
    .ceo-donut-wrap { display:flex; align-items:center; gap:18px; flex-wrap:wrap; }
    .ceo-donut { width:150px; height:150px; flex-shrink:0; }
    .ceo-donut circle.ceo-hit:hover { stroke-width:19; }
    .ceo-donut-v { font-size:24px; font-weight:700; fill:var(--ceo-ink); }
    .ceo-donut-l { font-size:11px; fill:var(--ceo-muted); }
    .ceo-srows { flex:1; min-width:170px; display:flex; flex-direction:column; gap:9px; }
    .ceo-srow { display:grid; grid-template-columns:12px 1fr auto 40px; gap:8px; align-items:center; font-size:13px; color:var(--ceo-ink2); }
    .ceo-srow i { width:10px; height:10px; border-radius:3px; }
    .ceo-srow b { color:var(--ceo-ink); font-variant-numeric:tabular-nums; } .ceo-srow em { font-style:normal; color:var(--ceo-muted); text-align:right; font-size:12px; }
    .ceo-srow-total { border-top:1px solid var(--ceo-grid); padding-top:9px; grid-template-columns:1fr auto 40px; }
    .ceo-srow-total span { grid-column:1; } .ceo-srow-total b { grid-column:2; }
    .ceo-tablewrap { overflow-x:auto; }
    .ceo-table { width:100%; border-collapse:collapse; font-size:13px; }
    .ceo-table th { font-size:11px; font-weight:600; color:var(--ceo-muted); text-align:left; padding:0 10px 8px; border-bottom:1px solid var(--ceo-grid); white-space:nowrap; }
    .ceo-table td { padding:10px; border-bottom:1px solid var(--ceo-grid); color:var(--ceo-ink); vertical-align:middle; }
    .ceo-table tr:last-child td { border-bottom:none; }
    .ceo-table tbody tr:hover td { background:var(--ceo-hover); }
    .ceo-table .r { text-align:right; } .ceo-table .num { font-variant-numeric:tabular-nums; }
    .ceo-table small, .ceo-person small, .ceo-lrow small, .ceo-tev small { display:block; font-size:11.5px; color:var(--ceo-muted); font-weight:400; }
    .ceo-dim { color:var(--ceo-muted); }
    .ceo-person { display:flex; align-items:center; gap:10px; }
    .ceo-av { width:30px; height:30px; border-radius:50%; display:grid; place-items:center; flex-shrink:0; font-size:11px; font-weight:700;
      background:var(--ceo-tone-bg); color:var(--ceo-accent); }
    .ceo-meter { display:inline-block; width:90px; height:8px; border-radius:4px; background:var(--ceo-grid); overflow:hidden; vertical-align:middle; }
    .ceo-meter div { height:100%; background:var(--ceo-good); border-radius:0 4px 4px 0; }
    .ceo-meter-l { display:inline !important; margin-left:8px; font-variant-numeric:tabular-nums; }
    .ceo-badge { display:inline-block; padding:2px 9px; border-radius:999px; font-size:11.5px; font-weight:600; }
    .ceo-badge-crit { background:rgba(208,59,59,.12); color:#b42f2f; } .ceo-badge-good { background:rgba(12,163,12,.12); color:#0a7a0a; }
    .ceo-badge-warn { background:rgba(250,178,25,.18); color:#8a5d00; }
    :root[data-theme="dark"] .ceo-badge-crit { color:#f08a8a; } :root[data-theme="dark"] .ceo-badge-good { color:#5fd35f; } :root[data-theme="dark"] .ceo-badge-warn { color:#f7c75a; }
    .ceo-more { margin-top:10px; border:none; background:transparent; color:var(--ceo-accent); font-size:12.5px; font-weight:600; cursor:pointer; padding:0; }
    .ceo-timeline { display:flex; flex-direction:column; gap:12px; }
    .ceo-tday-h { font-size:11.5px; font-weight:700; color:var(--ceo-ink2); text-transform:uppercase; letter-spacing:.05em; margin-bottom:6px; }
    .ceo-tev { display:flex; gap:12px; padding:8px 10px; border-radius:10px; border-left:3px solid var(--ceo-s1); background:var(--ceo-hover); margin-bottom:6px; }
    .ceo-tev-t { width:52px; flex-shrink:0; font-size:12.5px; font-weight:700; color:var(--ceo-ink); font-variant-numeric:tabular-nums; }
    .ceo-tev-b { min-width:0; font-size:13px; } .ceo-tev-b b { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .ceo-tev-actions { display:flex; gap:6px; margin-top:6px; }
    .ceo-mini-btn { display:inline-flex; align-items:center; border:1px solid var(--ceo-border); background:var(--ceo-surface); color:var(--ceo-ink2);
      font-size:11.5px; font-weight:600; padding:3px 10px; border-radius:7px; cursor:pointer; text-decoration:none; }
    .ceo-mini-btn:hover { background:var(--ceo-hover); }
    .ceo-mini-btn-primary { background:var(--ceo-accent); border-color:var(--ceo-accent); color:#fff; }
    .ceo-mini-btn-primary:hover { filter:brightness(1.08); background:var(--ceo-accent); }
    .ceo-mini-btn[disabled] { opacity:.6; cursor:default; }
    .ceo-lrow { display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid var(--ceo-grid); font-size:13px; }
    .ceo-lrow:last-child { border-bottom:none; } .ceo-lrow > div { flex:1; min-width:0; }
    .ceo-chip { font-size:11.5px; font-weight:600; padding:2px 9px; border-radius:999px; background:var(--ceo-tone-bg); color:var(--ceo-accent); white-space:nowrap; }
    .ceo-subh { font-size:11.5px; font-weight:700; color:var(--ceo-ink2); text-transform:uppercase; letter-spacing:.05em; margin:14px 0 6px; }
    .ceo-seg { display:inline-flex; border:1px solid var(--ceo-border); border-radius:9px; overflow:hidden; }
    .ceo-seg button { border:none; background:transparent; padding:5px 11px; font-size:12px; font-weight:600; color:var(--ceo-ink2); cursor:pointer; }
    .ceo-seg button.on { background:var(--ceo-accent); color:#fff; }
    .ceo-mis { display:flex; flex-direction:column; gap:10px; margin-top:4px; }
    .ceo-misrow { display:grid; grid-template-columns:minmax(90px,150px) 1fr 58px; gap:10px; align-items:center; }
    .ceo-misname { font-size:12.5px; font-weight:600; color:var(--ceo-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .ceo-stack { display:flex; gap:2px; height:14px; border-radius:0 4px 4px 0; overflow:hidden; }
    .ceo-misrow:hover .ceo-stack { filter:brightness(1.06); }
    .ceo-misscore { font-size:12.5px; font-weight:700; text-align:right; font-variant-numeric:tabular-nums; color:var(--ceo-ink); }
    .ceo-dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; vertical-align:0; }
    .ceo-dot-good { background:var(--ceo-good); } .ceo-dot-warn { background:var(--ceo-warn); } .ceo-dot-crit { background:var(--ceo-crit); }
    .ceo-foot { font-size:11.5px; color:var(--ceo-muted); margin:12px 0 0; display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap; }
    .ceo-minis { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin-bottom:14px; }
    .ceo-mini { background:var(--ceo-hover); border-radius:10px; padding:10px 12px; }
    .ceo-mini-v { font-size:20px; font-weight:700; color:var(--ceo-ink); }
    .ceo-mini-l { font-size:11.5px; color:var(--ceo-ink2); } .ceo-mini-a { font-size:12.5px; font-weight:600; color:var(--ceo-ink); margin-top:2px; font-variant-numeric:tabular-nums; }
    .ceo-tip { position:fixed; z-index:9999; pointer-events:none; background:#0b0b0b; color:#fff; font-size:12px; line-height:1.45;
      padding:7px 10px; border-radius:8px; white-space:pre; box-shadow:0 6px 18px rgba(0,0,0,.18); display:none; }
    .ceo-tip b { font-weight:700; }
    .ceo-updated { font-size:11.5px; color:var(--ceo-muted); text-align:right; margin-top:14px; }
    .ceo-sech { font-size:11.5px; font-weight:700; text-transform:uppercase; letter-spacing:.07em; color:var(--ceo-ink2); margin:4px 0 8px; }
    .ceo-tile-v { font-size:24px; }
    .ceo-rx { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:12px; }
    .ceo-rx-b { display:inline-flex; align-items:center; gap:5px; border:1px solid var(--ceo-border); background:var(--ceo-surface); border-radius:999px; padding:4px 10px; font-size:15px; cursor:pointer; }
    .ceo-rx-b b { font-size:12px; color:var(--ceo-ink2); }
    .ceo-rx-b.on { background:var(--ceo-tone-bg); border-color:var(--ceo-accent); }
    .ceo-rx-b:hover { background:var(--ceo-hover); }
    .ceo-rx-l { font-size:11.5px; color:var(--ceo-muted); }
    /* -- 23 Nov 2026 look: soft panel, tinted tiles, icon headers, hero shipment card -- */
    .ceo { background:linear-gradient(180deg,#eaf0ff 0%,#f3f6fd 30%,#f6f8fc 100%); border-radius:22px; padding:20px 22px 24px; }
    :root[data-theme="dark"] .ceo { background:linear-gradient(180deg,rgba(99,102,241,.10) 0%,rgba(99,102,241,.03) 40%,transparent 100%); }
    .ceo-top h1 { font-size:24px; font-weight:800; }
    .ceo-card { border-radius:16px; border:1px solid rgba(148,163,184,.2); box-shadow:0 6px 20px rgba(15,23,42,.05); }
    .ceo-card-t { display:flex; align-items:flex-start; gap:10px; min-width:0; }
    .ceo-h-ic { width:34px; height:34px; border-radius:10px; display:grid; place-items:center; flex-shrink:0; }
    .ceo-h-ic svg { width:17px; height:17px; }
    .t-blue   { --tc:37,99,235;   --tk:#1d4ed8; } .t-indigo { --tc:79,70,229;  --tk:#4338ca; }
    .t-teal   { --tc:13,148,136;  --tk:#0f766e; } .t-green  { --tc:16,185,129; --tk:#047857; }
    .t-amber  { --tc:245,158,11;  --tk:#b45309; } .t-purple { --tc:124,58,237; --tk:#6d28d9; }
    .ceo-h-ic { background:rgba(var(--tc),.14); color:var(--tk); }
    :root[data-theme="dark"] .ceo-h-ic, :root[data-theme="dark"] .ceo-tile-ic { color:rgb(var(--tc)); }
    .ceo-tile { background:linear-gradient(135deg,rgba(var(--tc),.13),rgba(var(--tc),.04)),var(--ceo-surface); border:1px solid rgba(var(--tc),.2);
      border-radius:16px; box-shadow:0 6px 18px rgba(15,23,42,.05); }
    .ceo-tile-ic { width:40px; height:40px; border-radius:12px; background:rgba(var(--tc),.16); color:var(--tk); }
    .ceo-tile-l { color:var(--tk); font-weight:700; font-size:11.5px; text-transform:uppercase; letter-spacing:.05em; }
    :root[data-theme="dark"] .ceo-tile-l { color:rgb(var(--tc)); }
    .ceo-tile-v { font-size:26px; font-weight:800; }
    .ceo-ship { background:linear-gradient(115deg,rgba(37,99,235,.12),rgba(14,165,233,.05) 55%,rgba(14,165,233,.10)),var(--ceo-surface);
      border-left:4px solid var(--ceo-accent); position:relative; overflow:hidden; }
    .ceo-ship-art { position:absolute; right:10px; bottom:0; line-height:0; pointer-events:none; }
    .ceo-ship-body { position:relative; padding-right:8px; }
    .ceo-ship .ceo-rx { position:relative; }
    .ceo-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; align-items:stretch; }
    @media (max-width:1100px) { .ceo-grid-cols > .ceo-col:first-child { grid-column:1 / -1; } }
    @media (max-width:720px) { .ceo-pair { grid-template-columns:minmax(0,1fr); } .ceo-grid-cols > .ceo-col:first-child { grid-column:auto; } }
    .ceo-alu { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:12px; }
    .ceo-alu-t { border:1px solid var(--ceo-border); border-top:3px solid var(--alu); border-radius:12px; padding:12px 14px; display:flex; flex-direction:column; gap:4px; min-width:0; }
    .ceo-alu-h { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; } .ceo-alu-h b { font-size:13.5px; color:var(--ceo-ink); }
    .ceo-alu-h small { font-size:11.5px; color:var(--ceo-muted); }
    .ceo-alu-v { font-size:26px; font-weight:700; letter-spacing:-.02em; color:var(--ceo-ink); line-height:1.15; }
    .ceo-alu-v small { font-size:13px; font-weight:600; color:var(--ceo-muted); margin-left:2px; }
    .ceo-alu-m { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--ceo-muted); }
    .ceo-alu-ch { font-weight:700; padding:1px 7px; border-radius:99px; background:var(--ceo-grid); color:var(--ceo-ink2); }
    .ceo-alu-ch.down { color:var(--ceo-good); } .ceo-alu-ch.up { color:var(--ceo-crit); }
    .ceo-alu-spark { width:100%; height:auto; max-height:52px; margin-top:4px; display:block; }
    .ceo-alu-nospark { height:38px; margin-top:4px; display:flex; align-items:center; font-size:11px; color:var(--ceo-muted); }
    .ceo-alu-s { font-size:11px; color:var(--ceo-muted); } .ceo-alu-s a { color:var(--ceo-muted); }
    /* Phone (<768px): KPI tiles in a 2-up grid, tighter cards, team table as cards */
    @media (max-width:767px) {
      .ceo { padding:12px 10px 16px; border-radius:16px; }
      .ceo-ship-art { opacity:.35; }
      .ceo-top { align-items:center; margin-bottom:14px; flex-wrap:nowrap; }
      .ceo-top > div { min-width:0; }
      .ceo-top h1 { font-size:19px; }
      .ceo-top p { font-size:12px; }
      .ceo-top .ceo-btn { flex-shrink:0; min-height:38px; }
      .ceo-tiles { grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin-bottom:12px; }
      .ceo-tile { flex-direction:column; gap:8px; padding:12px; border-radius:12px; }
      .ceo-tile:last-child:nth-child(odd) { grid-column:1 / -1; flex-direction:row; align-items:center; }
      .ceo-tile-ic { width:32px; height:32px; border-radius:9px; }
      .ceo-tile-v { font-size:24px; }
      .ceo-tile-s { font-size:11.5px; }
      .ceo-grid { gap:12px; }
      .ceo-col { gap:12px; }
      .ceo-card { padding:14px; border-radius:12px; }
      .ceo-card-h { flex-wrap:wrap; margin-bottom:12px; }
      .ceo-card-h > div:first-child { flex:1 1 150px; min-width:0; }
      .ceo-mtg-right { gap:12px !important; }
      #ceo-add-meeting { white-space:nowrap; padding:7px 12px; font-size:12px; }
      .ceo-donut-wrap { justify-content:center; }
      .ceo-srows { flex-basis:100%; }
      .ceo-seg button { padding:8px 12px; }
      .ceo-misrow { grid-template-columns:minmax(70px,104px) 1fr auto; gap:8px; }
      .ceo-misscore { white-space:nowrap; }
      .ceo-minis { gap:6px; }
      .ceo-mini { padding:9px 10px; }
      .ceo-mini-v { font-size:18px; }
      .ceo-mini-l { font-size:11px; line-height:1.3; }
      .ceo-tev-b b { white-space:normal; }
      .ceo-team-tbl tr { padding:10px 0 !important; border-bottom:1px solid var(--ceo-grid) !important; }
      .ceo-team-tbl tr:last-child { border-bottom:none !important; }
      .ceo-team-tbl tbody tr:hover td { background:none; }
      .ceo-team-tbl td[data-label]::before { color:var(--ceo-muted) !important; }
      .ceo-mtg-grid { grid-template-columns:minmax(0,1fr) !important; }
    }
  </style>`;

  function _render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const hour = new Date().getHours();
    const hello = (hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening') + (window.currentUser?.name ? ', ' + window.currentUser.name.split(' ')[0] : '');

    let body;
    if (_error) {
      body = `<div class="ceo-card" style="color:var(--ceo-crit);">Could not load: ${esc(_error)} <button id="co-retry" class="ceo-btn" style="margin-left:8px;">Retry</button></div>`;
    } else if (!_data) {
      body = `<div class="ceo-empty" style="padding:80px 0;">Loading dashboard…</div>`;
    } else {
      const d = _data;
      body = `${_sales(d.finance)}
        <div style="margin-bottom:16px;">${_aluCard()}</div>
        <div class="ceo-grid" style="margin-bottom:16px;">
          ${_financials(d.finance)}
          ${_shipCard()}
        </div>
        <div class="ceo-grid ceo-grid-cols">
          <div class="ceo-col">${_stockCard(d.stock, d.finance.divisions)}</div>
          <div class="ceo-col ceo-span2"><div class="ceo-pair">${_leave(d.leave)}${_meetings(d.meetings, d.today)}</div>${_misChart()}</div>
        </div>
        <div class="ceo-updated">Updated ${new Date(d.generatedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</div>`;
    }

    el.innerHTML = STYLE + `<div class="ceo">
      <div class="ceo-top"><div><h1>${esc(hello)}</h1><p>CEO Dashboard · ${esc(new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}</p></div>
        <button id="co-refresh" class="ceo-btn"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/></svg>Refresh</button></div>
      ${body}<div class="ceo-tip" id="ceo-tip"></div></div>`;

    const root = el.querySelector('.ceo');
    document.getElementById('co-refresh')?.addEventListener('click', _load);
    root.querySelectorAll('[data-rx]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await Utils.apiFetch('/api/shipment-target/react', { method: 'POST', body: JSON.stringify({ emoji: b.dataset.rx }) }); _shipRx = r.reactions || []; _render(); }
      catch (e) { b.disabled = false; Utils.showToast(e.message || 'Could not react', 'error'); }
    }));
    document.getElementById('ceo-add-meeting')?.addEventListener('click', _openAddMeetingModal);
    document.getElementById('co-retry')?.addEventListener('click', _load);
    root.querySelectorAll('[data-mis-period]').forEach(b => b.addEventListener('click', () => {
      if (_misPeriod === b.dataset.misPeriod) return;
      _misPeriod = b.dataset.misPeriod;
      _loadMis();
    }));
    root.querySelectorAll('[data-decline-meeting]').forEach(b => b.addEventListener('click', async () => {
      const id = b.dataset.declineMeeting;
      if (!(await Utils.showConfirm('You\'ll be taken off the attendee list for this meeting.', { title: 'Decline meeting', confirmText: 'Decline', danger: true }))) return;
      b.disabled = true; b.textContent = '…';
      try {
        await Utils.apiFetch('/api/meetings/decline?id=' + encodeURIComponent(id), { method: 'PATCH' });
        await _load();
      } catch (e) {
        Utils.showToast(e.message || 'Failed to decline', 'error');
        b.disabled = false; b.textContent = "Can't attend";
      }
    }));

    // One tooltip for every mark carrying data-tip; first line bold.
    const tip = document.getElementById('ceo-tip');
    root.addEventListener('mousemove', (e) => {
      const t = e.target.closest && e.target.closest('[data-tip]');
      if (!t) { tip.style.display = 'none'; return; }
      const lines = t.getAttribute('data-tip').split('\n');
      tip.innerHTML = '<b>' + esc(lines[0]) + '</b>' + (lines.length > 1 ? '\n' + lines.slice(1).map(esc).join('\n') : '');
      tip.style.display = 'block';
      const w = tip.offsetWidth, h = tip.offsetHeight;
      let x = e.clientX + 14, y = e.clientY + 14;
      if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
      if (y + h > window.innerHeight - 8) y = e.clientY - h - 14;
      tip.style.left = x + 'px'; tip.style.top = y + 'px';
    });
    root.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  }

  function render() {
    _render();
    _load();
  }

  return { render };
})();
