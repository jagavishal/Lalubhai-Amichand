// ── Box specification, typed by hand (Packing Box PR + Diamond PO) ─────────
// Normally a box line's Description / Size / Customer code / Barcode /
// Packing per box / L×W×H come from the box catalog (ITEM_CODE(PACKING_BOX))
// through the template's VLOOKUPs. "✎ Manual" on a line swaps those preview
// cells for inputs, so a box that isn't in the catalog yet, or whose catalog
// row is wrong, can still go out with the right spec (Khurshid Alam, 9 Dec
// 2026: "BOX KE PR AND PO ME BOX SPECIFICATION KA MANUAL ENTRY KE LIYE
// OPTION DIJIYE"). The server writes these values straight into the template
// instead of the lookups (see _setBoxSpecHeaders in server.js).
//
// A row keeps its catalog values on row._bsCat, so switching Manual off puts
// the catalog preview back, and switching it on starts from them.
window.BoxSpec = (() => {
  const FIELDS = ['description', 'size', 'customerCodeRef', 'barcode', 'packing', 'boxL', 'boxW', 'boxH'];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inStyle = 'width:100%;box-sizing:border-box;padding:5px 7px;border:1.5px solid #fcd34d;border-radius:6px;font-size:12px;background:#fffbeb;';
  const input = (f, v, ph, w) => '<input type="text" class="bs-in" data-spec="' + f + '" value="' + esc(v) + '" placeholder="' + esc(ph) + '" title="' + esc(ph) + '" style="' + inStyle + (w ? 'width:' + w + ';' : '') + '" />';

  const boxText = (s) => [s.boxL, s.boxW, s.boxH].map((v) => String(v ?? '').trim()).filter(Boolean).join(' × ');

  // A catalog row (from /api/pr-creation/items or /api/po-creation/items) → spec.
  function fromCatalog(m) {
    if (!m) return null;
    const s = m.spec || m;
    const out = {};
    FIELDS.forEach((f) => { out[f] = String(s[f] ?? '').trim(); });
    return out;
  }

  function toggleHtml() {
    return '<button type="button" class="bs-toggle" title="Description, size, box size haath se bharo (catalog ke bajaye)" '
      + 'style="margin-top:4px;background:none;border:none;padding:0;color:#b45309;font-size:11px;font-weight:700;cursor:pointer;">✎ Manual spec</button>';
  }

  // cells: { desc, size, box } — box is optional (the PO table has no
  // Box Size column; its L/W/H inputs go under the description instead).
  function paint(row, cells, on, spec) {
    const s = spec || {};
    row.dataset.bsManual = on ? '1' : '';
    const btn = row.querySelector('.bs-toggle');
    if (btn) btn.textContent = on ? '✓ Manual · catalog pe wapas' : '✎ Manual spec';
    if (!on) {
      const c = row._bsCat || {};
      if (cells.desc) cells.desc.textContent = c.description || '—';
      if (cells.size) cells.size.textContent = c.size || '—';
      if (cells.box) cells.box.textContent = boxText(c) || '—';
      return;
    }
    const lwh = '<div style="display:flex;gap:4px;">' + input('boxL', s.boxL, 'L', '33%') + input('boxW', s.boxW, 'W', '33%') + input('boxH', s.boxH, 'H', '33%') + '</div>';
    if (cells.desc) {
      cells.desc.innerHTML = input('description', s.description, 'Description *')
        + '<div style="display:flex;gap:4px;margin-top:4px;">'
          + input('customerCodeRef', s.customerCodeRef, 'Customer code') + input('barcode', s.barcode, 'Barcode') + input('packing', s.packing, 'Pcs/box', '70px')
        + '</div>'
        + (cells.box ? '' : '<div style="margin-top:4px;font-size:10.5px;color:#94a3b8;">Box size L × W × H</div>' + lwh);
    }
    if (cells.size) cells.size.innerHTML = input('size', s.size, 'Size *');
    if (cells.box) cells.box.innerHTML = lwh;
  }

  function read(row) {
    const out = {};
    FIELDS.forEach((f) => { out[f] = (row.querySelector('.bs-in[data-spec="' + f + '"]')?.value || '').trim(); });
    return out;
  }

  // Wires the row's toggle. getCells() returns { desc, size, box }.
  function bind(row, getCells) {
    row.querySelector('.bs-toggle')?.addEventListener('click', () => {
      const on = row.dataset.bsManual !== '1';
      paint(row, getCells(), on, on ? (row._bsCat || {}) : null);
      if (on) row.querySelector('.bs-in[data-spec="description"]')?.focus();
    });
  }

  // A catalog pick on the row: remember it; a manual row gets its inputs
  // refilled from it, a normal row its preview.
  function setCatalog(row, getCells, m) {
    row._bsCat = fromCatalog(m) || {};
    if (row.dataset.bsManual === '1') paint(row, getCells(), true, row._bsCat);
  }

  // For the submit: the manual spec, or {} for a catalog line. Returns
  // { error } when a manual line is missing Description or Size.
  function collect(row) {
    if (row.dataset.bsManual !== '1') return {};
    const s = read(row);
    if (!s.description || !s.size) return { error: 'Manual spec line needs Description and Size' };
    return { manual: true, ...s };
  }

  return { FIELDS, toggleHtml, paint, read, bind, setCatalog, collect, fromCatalog, boxText };
})();
