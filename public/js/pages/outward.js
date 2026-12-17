window.Pages = window.Pages || {};

// ── Outward (IMS) ───────────────────────────────────────────────────────────
// Logs stock ISSUED out of the Store to a consuming department, against the
// shared MySQL item catalog (see /api/ims/* in server.js — same plain-MySQL
// pattern as Inward, not Google-Sheets-backed). One SUBMIT = one batch
// (shared Date/Category/Department/Remarks) of multiple item rows, mirroring
// how the store team actually issues stock (several SKUs go out together).
// Each row still becomes its own ims_transactions entry server-side
// (sequential POSTs, not one atomic batch insert) so partial success/failure
// per item stays visible and cancellable individually from Outward List.
// If a row's quantity would take that item's current stock negative the app
// warns but still allows it — store staff must never be blocked from logging
// a real issuance over a paperwork mismatch (confirmed decision).
// Cancelling an entry reverses its effect on that item's current_stock.
//
// The category is NOT chosen here any more: the IMS page mounts this module
// once per stock book and passes the book in via render({category}), so the
// Stores tab's Outward form only ever touches the Stores catalog, the Alu & SS
// tab only ALU, and so on (see ims.js). Everything below — the item-code
// typeahead, the "+ New Item" modal, and the Outward List — is scoped to that
// one category.
window.Pages['outward'] = (() => {
  /* ── state ──────────────────────────────────────────────────── */
  let _view = 'create'; // 'create' | 'list'
  // Departments live in Utils' shared cache (the app-wide master list), not in
  // this page's state — _loadMasters() only primes it from /api/ims/masters.
  let _sources = ['In/Out (Manual)', 'IN/OUT(HINDALCO)']; // overwritten from /api/ims/masters once loaded
  let _mastersLoaded = false;
  // The book this mount is locked to — set from render({category}) by ims.js.
  // 'Stores' is only the standalone-page fallback.
  let _category = 'Stores';
  let _categoryLabel = 'Stores'; // display name ("Alu & SS"); _category stays the stored value ('ALU')

  // List (in-page tab) state.
  let _rows = [];
  let _loaded = false;
  let _loadError = '';
  let _fItem = '';
  let _fFrom = '';
  let _fTo = '';
  // Server-paged list (see _imsLedgerPage in server.js): _rows holds ONE page,
  // the item search and date range run in SQL over the whole ledger, and
  // _paged carries the totals. null = an older server answered with the plain
  // array, and the list falls back to filtering it here.
  let _page = 1;
  let _paged = null;
  let _fetchedAt = 0;        // List tab reuses a fetch younger than LIST_FRESH_MS
  const LIST_FRESH_MS = 60 * 1000;
  const LIST_PAGE_SIZE = 50;

  function _today() { return Utils.todayISO(); }
  const esc = Utils.esc;
  function _num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }

  // "Issued To (Department)" is a Stores-side concept — which internal
  // department consumed the stock. Trading is Hindalco job-work moving against
  // a party, not an internal department, so the field is dropped from the form
  // AND the list for that book only (mirror image of how Source is
  // Trading-only). Every other book keeps behaving exactly as before.
  function _showDepartment() { return _category !== 'Trading'; }
  // Size (the bar/rod/section dimension) is the mirror image again: it's how
  // Trading stock is actually identified on the Hindalco paperwork, so that
  // book gets a Size column on both the entry rows and the list. The other
  // books keep size purely as a catalog field on the IMS Report tab.
  function _showSize() { return _category === 'Trading'; }
  // Column count of the list table, which gains/loses Issued To and Size
  // depending on the book (8 fixed columns: Date, Item Code, Description,
  // Quantity, UOM, Source, Remarks, Actions).
  function _colCount() { return 8 + (_showDepartment() ? 1 : 0) + (_showSize() ? 1 : 0) + (_showLots() ? 1 : 0); }
  // Trading sells out of a chosen purchase lot at a sale rate, so the form and
  // list carry the lot, the purchase rate and the profit/loss (Janhavi ji,
  // 17 Dec 2026 — replaces her hand-kept P&L sheet). See _imsTradingLots.
  function _showLots() { return _category === 'Trading'; }
  function _money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function _pnlHtml(v) {
    if (v === null || v === undefined || !isFinite(v)) return '<span style="color:#94a3b8;">—</span>';
    const c = v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#64748b';
    return '<b style="color:' + c + ';">' + (v > 0 ? 'Profit ' : v < 0 ? 'Loss ' : '') + esc(_money(Math.abs(v))) + '</b>';
  }
  function _lotLabel(l) {
    return (l.date ? ((window.Utils && Utils.formatDate ? Utils.formatDate(l.date) : '') || l.date) : 'Opening stock')
      + ' · ' + _fmtQty(l.remaining) + ' ' + (l.uom || '') + ' left'
      + ' · ' + (l.rate != null ? _money(l.rate) : 'no rate')
      + (l.vendor ? ' · ' + l.vendor : '');
  }
  async function _loadLots(row, code) {
    const sel = row.querySelector('.outw-row-lot');
    if (!sel) return;
    delete row.dataset.lots;
    sel.innerHTML = '<option value="">Loading lots…</option>';
    let lots = [];
    try { lots = code ? (await Utils.apiFetch('/api/ims/trading/lots?itemCode=' + encodeURIComponent(code)) || []) : []; } catch { lots = []; }
    if (row.querySelector('.outw-row-code').value.trim() !== code) return; // code changed meanwhile
    row.dataset.lots = String(lots.length);
    sel.innerHTML = lots.length
      ? (lots.length > 1 ? '<option value="">Select purchase lot…</option>' : '')
        + lots.map(l => '<option value="' + esc(l.id) + '" data-rate="' + (l.rate != null ? esc(l.rate) : '') + '" data-rem="' + esc(l.remaining) + '">' + esc(_lotLabel(l)) + '</option>').join('')
      : '<option value="">' + (code ? 'No stock lots' : 'Pick the item first') + '</option>';
    _onLotChange(row);
  }
  function _onLotChange(row) {
    const sel = row.querySelector('.outw-row-lot');
    const cost = row.querySelector('.outw-row-cost');
    if (!sel || !cost) return;
    const opt = sel.selectedOptions[0];
    const rate = opt && opt.value ? opt.dataset.rate : '';
    if (rate !== '' && rate !== undefined) { cost.value = rate; cost.readOnly = true; cost.style.background = '#f8fafc'; }
    else { if (cost.readOnly) cost.value = ''; cost.readOnly = false; cost.style.background = '#fff'; cost.placeholder = opt && opt.value ? 'Enter ₹' : '—'; }
    _updatePnl(row);
  }
  function _updatePnl(row) {
    const cell = row.querySelector('.outw-row-pnl');
    if (!cell) return;
    const qty = _num(row.querySelector('.outw-row-qty').value);
    const cost = row.querySelector('.outw-row-cost').value.trim();
    const sale = row.querySelector('.outw-row-rate').value.trim();
    cell.innerHTML = qty && cost !== '' && sale !== '' ? _pnlHtml((_num(sale) - _num(cost)) * qty) : _pnlHtml(null);
  }

  // Canonical UOM list, seeded from what's actually in use across the real
  // Stores/ALU catalogs (Kg/Ltr/PCS/PKT/FOOT/c.m etc.) plus a few common
  // general-purpose units — "Other…" always covers anything not listed here
  // rather than hard-blocking entry for a genuinely new unit.
  const UOM_OPTIONS = ['Kg', 'KGS', 'Ltr', 'PCS', 'PKT', 'FOOT', 'c.m', 'Nos', 'Mtr', 'Box', 'Set', 'Roll', 'Bag'];

  /* ── Helpers (styled like PO/GRN Creation, for a consistent look) ─────── */
  function _fieldWrap(label, innerHtml, extra) {
    return '<div class="outw-fw" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;' + (extra || '') + '">'
      + '<div class="outw-fl" style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:8px;">' + esc(label) + '</div>'
      + innerHtml
      + '</div>';
  }
  const _inputStyle = 'width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;color:#1e293b;outline:none;';
  function _textField(id, label, opts) {
    opts = opts || {};
    return _fieldWrap(label, '<input type="' + (opts.type || 'text') + '" id="' + id + '" value="' + esc(opts.value || '') + '" placeholder="' + esc(opts.placeholder || '') + '" style="' + _inputStyle + '" />');
  }

  // Trading is Hindalco bar stock and is always weighed, so that book's UOM is
  // fixed at KGS instead of being a choice — no other unit, no "Other…" escape
  // hatch, and nothing to pick before an entry can be logged. Every other book
  // keeps the full list above.
  const TRADING_UOM = 'KGS';
  function _uomFixed() { return _category === 'Trading'; }

  // UOM select + conditional "Other…" free-text fallback, used both in the
  // item rows and the "+ New Item" modal (cls prefixes the two element classes).
  function _uomFieldHtml(cls) {
    if (_uomFixed()) {
      // The hidden "other" input stays in the markup so the get/set/bind
      // helpers below can keep querying for it unconditionally.
      return '<select class="' + cls + '-select" style="' + _inputStyle + '"><option value="' + esc(TRADING_UOM) + '" selected>' + esc(TRADING_UOM) + '</option></select>'
        + '<input type="text" class="' + cls + '-other" style="display:none;" />';
    }
    const opts = UOM_OPTIONS.map(u => '<option value="' + esc(u) + '">' + esc(u) + '</option>').join('');
    return '<select class="' + cls + '-select" style="' + _inputStyle + '"><option value="">Select…</option>' + opts + '<option value="__other__">Other…</option></select>'
      + '<input type="text" class="' + cls + '-other" placeholder="Enter UOM" style="display:none;margin-top:6px;' + _inputStyle + '" />';
  }
  function _bindUomField(root, cls) {
    const sel = root.querySelector('.' + cls + '-select');
    const other = root.querySelector('.' + cls + '-other');
    if (!sel || !other) return;
    sel.addEventListener('change', () => {
      if (sel.value === '__other__') { other.style.display = 'block'; other.focus(); }
      else { other.style.display = 'none'; other.value = ''; }
    });
  }
  function _getUomValue(root, cls) {
    const sel = root.querySelector('.' + cls + '-select');
    const other = root.querySelector('.' + cls + '-other');
    return sel.value === '__other__' ? other.value.trim() : sel.value;
  }
  // Auto-selects a matching option when an item is picked from the typeahead
  // (case-insensitive, e.g. catalog "kg" -> option "Kg"); falls back to
  // "Other…" with the raw value pre-filled if it isn't one of the presets.
  function _setUomValue(root, cls, value) {
    const sel = root.querySelector('.' + cls + '-select');
    const other = root.querySelector('.' + cls + '-other');
    // On Trading the catalog's own unit is ignored — plenty of those rows were
    // imported with a blank or 'Kg' unit, and the book is standardising on KGS.
    if (_uomFixed()) { sel.value = TRADING_UOM; other.style.display = 'none'; other.value = ''; return; }
    const match = UOM_OPTIONS.find(u => u.toLowerCase() === String(value || '').toLowerCase());
    if (match) { sel.value = match; other.style.display = 'none'; other.value = ''; }
    else if (value) { sel.value = '__other__'; other.style.display = 'block'; other.value = value; }
    else { sel.value = ''; other.style.display = 'none'; other.value = ''; }
  }

  /* ── Masters (departments / sources) ───────────────────────────────── */
  // Fetching and filling are deliberately separate. renderPage() rebuilds the
  // form's <select>s from scratch every time — switching book, switching
  // Log/List, or coming back to Outward from another tab — so filling has to
  // happen on EVERY render, while the fetch must happen only once. Guarding
  // the whole thing behind a "already loaded" flag (as this used to) left the
  // Issued To (Department) dropdown permanently empty from the second render
  // onward.
  function _fillMasterSelects() {
    const sel = document.getElementById('outw-department');
    if (sel) {
      // Departments are the app-wide master list (same one Users, Daily Task
      // and PR/PO Creation use), and the dropdown's last row adds to it — a
      // store hand who finds their department missing mid-entry doesn't have to
      // go find an Admin. Fill keeps whatever selection is already made.
      Utils.fillDeptSelect(sel);
      Utils.bindDeptSelect(sel);
    }
    const srcSel = document.getElementById('outw-source');
    if (srcSel) {
      const keep = srcSel.value;
      srcSel.innerHTML = _sources.map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
      if (keep) srcSel.value = keep;
    }
  }

  // One in-flight fetch shared by every caller; cleared on failure so a later
  // render retries instead of being stuck with empty dropdowns forever.
  let _mastersPromise = null;
  function _loadMasters() {
    if (!_mastersPromise) {
      _mastersPromise = Utils.apiFetch('/api/ims/masters').then(data => {
        Utils.setDepartments((data && data.departments) || []);
        if (Array.isArray(data?.sources) && data.sources.length) _sources = data.sources;
        _mastersLoaded = true;
      }).catch(e => {
        _mastersPromise = null;
        Utils.showToast(e.message || 'Failed to load departments', 'error');
      });
    }
    // Fill from whatever is cached right now (instant on later renders), then
    // again once the first fetch lands.
    _fillMasterSelects();
    return _mastersPromise.then(_fillMasterSelects);
  }

  /* ── Item-code typeahead per row — scoped to the selected Category, shows
     a browsable list immediately on focus (not just once you start typing),
     and matches an existing catalog item to preview/prefill Description/UOM/
     current stock (stashed on the row for the short-stock warning at
     submit). Typing an unrecognised code is still allowed — the server
     auto-creates a catalog stub for it in whichever Category is selected. ── */
  let _itemSearchTimer = null;
  function _bindItemCodeInput(input) {
    const row = input.closest('.outw-item-row');
    const dd = row.querySelector('.outw-row-dd');
    const descInput = row.querySelector('.outw-row-desc');
    const sizeInput = row.querySelector('.outw-row-size'); // Trading only
    const runSearch = () => {
      clearTimeout(_itemSearchTimer);
      _itemSearchTimer = setTimeout(async () => {
        const query = input.value.trim();
        try {
          const url = '/api/ims/items?category=' + encodeURIComponent(_category) + (query ? '&q=' + encodeURIComponent(query) : '');
          const matches = await Utils.apiFetch(url) || [];
          if (!matches.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = '<div style="padding:5px 12px;font-size:11px;color:#94a3b8;border-bottom:1px solid #f1f5f9;">' + matches.length + ' item' + (matches.length === 1 ? '' : 's') + '</div>' + matches.map(m => '<div class="outw-item-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-code="' + esc(m.itemCode) + '" data-desc="' + esc(m.description) + '" data-size="' + esc(m.size) + '" data-uom="' + esc(m.uom) + '" data-stock="' + esc(m.currentStock) + '">'
            + '<b>' + esc(m.itemCode) + '</b> — ' + esc(m.description)
            + (_showSize() && m.size ? ' <span style="color:#64748b;">[' + esc(m.size) + ']</span>' : '')
            + ' <span style="color:#94a3b8;">(stock: ' + esc(m.currentStock) + ')</span></div>').join('');
          const rect = input.getBoundingClientRect();
          dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = Math.max(rect.width, 280) + 'px';
          dd.style.display = 'block';
        } catch {}
      }, 220);
    };
    input.addEventListener('input', () => { delete input.dataset.stock; runSearch(); });
    input.addEventListener('focus', runSearch);
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.outw-item-opt');
      if (!opt) return;
      input.value = opt.dataset.code;
      if (descInput) descInput.value = opt.dataset.desc || '';
      // Prefilled from the catalog but still editable — stock can be issued at
      // a size the catalog row hasn't caught up with yet.
      if (sizeInput) sizeInput.value = opt.dataset.size || '';
      _setUomValue(row, 'row-uom', opt.dataset.uom || '');
      input.dataset.stock = opt.dataset.stock;
      dd.style.display = 'none';
      _loadLots(row, input.value.trim());
    });
    if (_showLots()) input.addEventListener('change', () => _loadLots(row, input.value.trim()));
    window.addEventListener('scroll', (e) => { if (e.target !== dd) dd.style.display = 'none'; }, { capture: true, signal: window.Router.pageSignal() });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Item rows (multi-entry) ────────────────────────────────────────── */
  function _itemRowHtml() {
    return '<tr class="outw-item-row" style="border-bottom:1px solid #f1f5f9;">'
      + '<td class="outw-c-code" data-label="Item Code" style="padding:6px;min-width:170px;position:relative;">'
        + '<input type="text" class="outw-row-code" autocomplete="off" placeholder="Click or type an item code…" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" />'
        + '<div class="outw-row-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>'
      + '</td>'
      + '<td class="outw-c-wide" data-label="Description" style="padding:6px;min-width:170px;"><input type="text" class="outw-row-desc" placeholder="Description" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" /></td>'
      + (_showSize() ? '<td data-label="Size" style="padding:6px;min-width:120px;"><input type="text" class="outw-row-size" placeholder="Size" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" /></td>' : '')
      + '<td data-label="UOM" style="padding:6px;min-width:130px;">' + _uomFieldHtml('row-uom') + '</td>'
      + '<td data-label="Quantity" style="padding:6px;min-width:100px;"><input type="text" inputmode="decimal" class="outw-row-qty" placeholder="Qty" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;" /></td>'
      + (_showLots()
        ? '<td class="outw-c-wide" data-label="Purchase Lot" style="padding:6px;min-width:230px;"><select class="outw-row-lot" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;"><option value="">Pick the item first</option></select></td>'
          + '<td data-label="Purchase ₹ / unit" style="padding:6px;min-width:95px;"><input type="text" inputmode="decimal" class="outw-row-cost" placeholder="—" readonly style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;background:#f8fafc;" /></td>'
          + '<td data-label="Sale ₹ / unit" style="padding:6px;min-width:95px;"><input type="text" inputmode="decimal" class="outw-row-rate" placeholder="Sale ₹" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;" /></td>'
          + '<td class="outw-row-pnl" data-label="Profit / Loss" style="padding:6px 8px;min-width:110px;font-size:12.5px;white-space:nowrap;"><span style="color:#94a3b8;">—</span></td>'
        : '')
      + '<td class="outw-c-rm" style="padding:6px;text-align:center;"><button type="button" class="outw-row-remove" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;line-height:1;" title="Remove row">×</button></td>'
    + '</tr>';
  }

  function _itemsTableHtml() {
    return '<div class="outw-items-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table class="outw-items" style="width:100%;border-collapse:collapse;min-width:' + (_showLots() ? 1380 : _showSize() ? 900 : 780) + 'px;">'
        + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + ['Item Code', 'Description'].concat(_showSize() ? ['Size'] : []).concat(['UOM', 'Quantity']).concat(_showLots() ? ['Purchase Lot', 'Purchase ₹', 'Sale ₹', 'Profit / Loss'] : []).concat(['']).map(h => '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
        + '</tr></thead>'
        + '<tbody id="outw-items-tbody">' + _itemRowHtml() + '</tbody>'
      + '</table>'
    + '</div>';
  }

  function _bindItemRow(rowEl) {
    _bindItemCodeInput(rowEl.querySelector('.outw-row-code'));
    if (_showLots()) {
      rowEl.querySelector('.outw-row-lot').addEventListener('change', () => _onLotChange(rowEl));
      ['.outw-row-qty', '.outw-row-cost', '.outw-row-rate'].forEach(c => rowEl.querySelector(c).addEventListener('input', () => _updatePnl(rowEl)));
    }
    _bindUomField(rowEl, 'row-uom');
    const removeBtn = rowEl.querySelector('.outw-row-remove');
    removeBtn.addEventListener('click', () => {
      const tbody = document.getElementById('outw-items-tbody');
      if (tbody.querySelectorAll('.outw-item-row').length <= 1) { Utils.showToast('At least one item row is required', 'warning'); return; }
      rowEl.remove();
    });
  }

  function _bindAllItemRows() {
    document.querySelectorAll('#outw-items-tbody .outw-item-row').forEach(_bindItemRow);
  }

  function _collectItemRows() {
    return Array.from(document.querySelectorAll('#outw-items-tbody .outw-item-row')).map(row => {
      const codeInput = row.querySelector('.outw-row-code');
      const sizeInput = row.querySelector('.outw-row-size'); // absent off the Trading book
      const lotSel = row.querySelector('.outw-row-lot');      // Trading only
      const lotOpt = lotSel && lotSel.selectedOptions[0];
      return {
        lotId: lotSel ? lotSel.value : '',
        lotRemaining: lotOpt && lotOpt.value ? _num(lotOpt.dataset.rem) : null,
        lotCount: _num(row.dataset.lots),
        costRate: row.querySelector('.outw-row-cost') ? row.querySelector('.outw-row-cost').value.trim() : '',
        rate: row.querySelector('.outw-row-rate') ? row.querySelector('.outw-row-rate').value.trim() : '',
        itemCode: codeInput.value.trim(),
        description: row.querySelector('.outw-row-desc').value.trim(),
        size: sizeInput ? sizeInput.value.trim() : '',
        uom: _getUomValue(row, 'row-uom'),
        quantity: row.querySelector('.outw-row-qty').value.trim(),
        stock: codeInput.dataset.stock, // only set when picked from the dropdown; undefined for a freehand-typed code
      };
    }).filter(it => it.itemCode);
  }

  /* ── "+ New Item" modal — adds a brand-new catalog item to whichever
     Category is currently selected on the form, so store staff don't have to
     leave Outward to go create it on the IMS page first. ────────────────── */
  function _openNewItemModal() {
    const existing = document.getElementById('outw-newitem-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'outw-newitem-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10000;display:grid;place-items:center;padding:16px;backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);';
    overlay.innerHTML = '<div class="outw-sheet" style="background:#fff;border-radius:18px;width:100%;max-width:440px;max-height:90vh;overflow-y:auto;box-shadow:0 24px 64px rgba(0,0,0,.2);animation:pop-in 200ms cubic-bezier(.16,1,.3,1);">'
      + '<div style="padding:22px 24px 4px;">'
        + '<div style="font-size:15px;font-weight:700;color:#0f172a;">New ' + esc(_categoryLabel) + ' Item</div>'
        + '<div style="font-size:12px;color:#64748b;margin:2px 0 14px;">Adds a new item to the ' + esc(_categoryLabel) + ' catalog with 0 opening stock.</div>'
      + '</div>'
      + '<form id="outw-ni-form" style="padding:0 24px 22px;display:flex;flex-direction:column;gap:12px;">'
        + _textField('outw-ni-code', 'Item Code')
        + _textField('outw-ni-desc', 'Description')
        + _textField('outw-ni-size', 'Size')
        + _fieldWrap('UOM', _uomFieldHtml('ni-uom'))
        + _textField('outw-ni-moq', 'MOQ (Min Order Qty)')
        + _textField('outw-ni-maxlevel', 'Max Level')
        + _textField('outw-ni-vendor', 'Vendor Name')
        + '<div class="outw-ni-actions" style="display:flex;gap:10px;margin-top:4px;">'
          + '<button type="submit" id="outw-ni-submit" style="padding:9px 22px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13px;font-weight:700;cursor:pointer;">Add Item</button>'
          + '<button type="button" id="outw-ni-cancel" style="padding:9px 22px;border-radius:9px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:13px;font-weight:600;cursor:pointer;">Cancel</button>'
        + '</div>'
      + '</form>'
    + '</div>';
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    document.getElementById('outw-ni-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function escHandler(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', escHandler); }
    });
    _bindUomField(overlay, 'ni-uom');

    document.getElementById('outw-ni-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const itemCode = document.getElementById('outw-ni-code').value.trim();
      if (!itemCode) { Utils.showToast('Item Code is required', 'error'); return; }
      const btn = document.getElementById('outw-ni-submit');
      btn.disabled = true; btn.textContent = 'Adding…';
      try {
        await Utils.apiFetch('/api/ims/items', {
          method: 'POST',
          body: JSON.stringify({
            itemCode,
            description: document.getElementById('outw-ni-desc').value.trim(),
            size: document.getElementById('outw-ni-size').value.trim(),
            uom: _getUomValue(overlay, 'ni-uom'),
            moq: document.getElementById('outw-ni-moq').value.trim(),
            maxLevel: document.getElementById('outw-ni-maxlevel').value.trim(),
            vendorName: document.getElementById('outw-ni-vendor').value.trim(),
            openingStock: '0',
            category: _category,
          }),
        });
        Utils.showToast('"' + itemCode + '" added to ' + _categoryLabel, 'success');
        close();
      } catch (err) {
        Utils.showToast(err.message || 'Failed to add item', 'error');
        btn.disabled = false; btn.textContent = 'Add Item';
      }
    });
  }

  /* ── List (in-page tab) ────────────────────────────────────────────── */
  // Bumped on every _load() and on every book switch. The four IMS book pages
  // all mount this same module into the same #outwl-body, so without this a
  // slow Stores request that lands after you've moved to Alu & SS would paint
  // Stores entries into the Alu & SS list.
  let _loadGen = 0;
  async function _load() {
    const gen = ++_loadGen;
    _loaded = false;
    _loadError = '';
    _renderTable();
    let rows = [], err = '', paged = null;
    try {
      const qs = new URLSearchParams({ category: _category, page: String(_page), limit: String(LIST_PAGE_SIZE) });
      if (_fItem.trim()) qs.set('q', _fItem.trim());
      if (_fFrom) qs.set('from', _fFrom);
      if (_fTo) qs.set('to', _fTo);
      const res = await Utils.apiFetch('/api/ims/outward/list?' + qs.toString());
      if (Array.isArray(res)) rows = res;
      else if (res) { paged = res; rows = res.rows || []; }
    } catch (e) {
      err = e.message || 'Failed to load Outward entries';
    }
    if (gen !== _loadGen) return; // superseded — a newer load (or another book) owns the table now
    _rows = rows;
    _paged = paged;
    if (paged) _page = paged.page;
    _loadError = err;
    _loaded = true;
    _fetchedAt = err ? 0 : Date.now();
    _renderTable();
  }

  // A filter changed: back to page 1 of the new result (the item search is
  // debounced so typing a code doesn't fire a request per keystroke).
  let _filterTimer = null;
  function _reloadFiltered(delay) {
    clearTimeout(_filterTimer);
    _filterTimer = setTimeout(() => { _page = 1; _load(); }, delay || 0);
  }

  function _filteredRows() {
    if (_paged) return _rows; // already filtered by the server
    return _rows.filter(r => {
      if (_fItem && !((r.itemCode || '') + ' ' + (r.itemName || '')).toLowerCase().includes(_fItem.toLowerCase())) return false;
      if (_fFrom && (r.date || '') < _fFrom) return false;
      if (_fTo && (r.date || '') > _fTo) return false;
      return true;
    });
  }

  // 1234.5 -> "1,234.5" — quantities are stored as decimals but are whole
  // numbers most of the time, so trailing .00 is dropped rather than padded.
  function _fmtQty(n) {
    return (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  /* ── Quantity roll-up ─────────────────────────────────────────────────────
     Cancelled entries are left out — their quantity was already added back to
     current stock, so counting it would overstate what actually went out.
     Quantities can be in mixed units within one book, so the UOM cell carries a
     per-unit breakdown whenever more than one unit is in play instead of
     implying a single grand total is meaningful. ──────────────────────────── */
  function _qtySummary(rows) {
    const active = rows.filter(r => r.status !== 'Cancelled');
    const byUom = new Map();
    active.forEach(r => {
      const u = (r.uom || '').trim() || '—';
      byUom.set(u, (byUom.get(u) || 0) + _num(r.quantity));
    });
    return {
      active,
      cancelled: rows.length - active.length,
      total: active.reduce((sum, r) => sum + _num(r.quantity), 0),
      uomCell: byUom.size > 1
        ? Array.from(byUom.entries()).map(([u, v]) => esc(_fmtQty(v) + ' ' + u)).join('<br>')
        : esc(Array.from(byUom.keys())[0] || ''),
    };
  }

  // Column spans either side of the Quantity/UOM pair, which shift with the
  // book's optional Size and Issued To columns.
  function _lotCellHtml(r) {
    const lot = r.lotId === 'OPENING' ? 'Opening stock' : r.lotDate ? 'Lot ' + _dayLabel(String(r.lotDate).slice(0, 10)) : '';
    const cost = r.costRate != null && r.costRate !== '' ? Number(r.costRate) : null;
    const sale = r.rate != null && r.rate !== '' ? Number(r.rate) : null;
    if (!lot && cost === null && sale === null) return '<span style="color:#94a3b8;">—</span>';
    return (lot ? '<div style="color:#475569;">' + esc(lot) + '</div>' : '')
      + '<div>' + (cost !== null ? esc(_money(cost)) : '?') + ' → ' + (sale !== null ? esc(_money(sale)) : '?') + '</div>'
      + (cost !== null && sale !== null ? '<div>' + _pnlHtml((sale - cost) * _num(r.quantity)) + '</div>' : '');
  }
  function _leadSpan() { return 3 + (_showSize() ? 1 : 0); }      // Date, Item Code, Description [, Size]
  function _tailSpan() { return 3 + (_showDepartment() ? 1 : 0) + (_showLots() ? 1 : 0); } // [Issued To,] Source, Remarks, Actions

  // prefix is what the row is summing up ('Total', or a date) — the entry count
  // and the "cancelled excluded" note are appended the same way for both, so a
  // day whose only entry was cancelled reads as 0 from 0 rather than 0 from 1.
  // Same shape as _qtySummary, from a server roll-up ({ active, cancelled,
  // total, byUom }) that covers rows beyond the current page.
  function _qtySummaryFromAgg(a) {
    const uoms = Object.keys(a.byUom || {});
    return {
      active: { length: a.active || 0 },
      cancelled: a.cancelled || 0,
      total: a.total || 0,
      uomCell: uoms.length > 1
        ? uoms.map(u => esc(_fmtQty(a.byUom[u]) + ' ' + u)).join('<br>')
        : esc(uoms[0] || ''),
    };
  }

  function _summaryRowHtml(prefix, rows, opts) {
    const s = Array.isArray(rows) ? _qtySummary(rows) : _qtySummaryFromAgg(rows || {});
    const grand = !!(opts && opts.grand);
    const label = prefix + ' · ' + s.active.length + ' entr' + (s.active.length === 1 ? 'y' : 'ies')
      + (s.cancelled ? ' (' + s.cancelled + ' cancelled excluded)' : '');
    const cell = 'padding:' + (grand ? '10px' : '7px 10px') + ';font-size:12.5px;background:#f8fafc;'
      + (grand ? 'font-weight:700;color:#0f172a;' : 'font-weight:600;color:#475569;');
    return '<tr class="outwl-sum" style="border-top:' + (grand ? '2px solid #e2e8f0' : '1px solid #e2e8f0') + ';">'
      + '<td colspan="' + _leadSpan() + '" style="' + cell + 'text-transform:uppercase;letter-spacing:.04em;font-size:11px;color:#64748b;">' + esc(label) + '</td>'
      + '<td style="' + cell + 'text-align:right;">' + esc(_fmtQty(s.total)) + '</td>'
      + '<td style="' + cell + 'font-weight:600;color:#64748b;font-size:11.5px;">' + s.uomCell + '</td>'
      + '<td colspan="' + _tailSpan() + '" style="' + cell + '"></td>'
    + '</tr>';
  }

  // Grand total, pinned to the bottom of the list.
  function _totalsRowHtml(rows) { return _summaryRowHtml('Total', rows, { grand: true }); }

  /* ── Day-wise grouping ────────────────────────────────────────────────────
     The list is a dated ledger, so it reads by day: entries are grouped under
     the date they were logged for (newest day first) and each day closes with
     its own issued-quantity total, worked out from whatever the filters
     currently show. That replaces the raw created_at ordering the list used to
     have — two entries typed on different days no longer interleave just
     because one was keyed in late. ─────────────────────────────────────────── */
  function _dayKey(r) { return String(r.date || '').slice(0, 10); }
  function _dayLabel(key) { return (window.Utils && Utils.formatDate ? Utils.formatDate(key) : '') || key || 'No date'; }

  function _dayGroups(rows) {
    const map = new Map();
    rows.forEach(r => {
      const k = _dayKey(r);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    });
    // Newest day first; undated entries (there shouldn't be any) sink to the end.
    return Array.from(map.keys())
      .sort((a, b) => (a && b) ? b.localeCompare(a) : (a ? -1 : 1))
      .map(k => ({ key: k, rows: map.get(k) }));
  }

  function _renderTable() {
    const body = document.getElementById('outwl-body');
    const countEl = document.getElementById('outwl-count');
    if (!body) return;

    if (!_loaded) {
      Utils.clearPager('outward-list');
      body.innerHTML = '<tr><td colspan="' + _colCount() + '" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    if (_loadError) {
      Utils.clearPager('outward-list');
      body.innerHTML = '<tr><td colspan="' + _colCount() + '" style="padding:16px;text-align:center;color:#ef4444;font-size:12.5px;">' + esc(_loadError) + '</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    const rows = _filteredRows();
    const matchCount = _paged ? _paged.total : rows.length;
    const allCount = _paged ? _paged.all : _rows.length;
    if (countEl) countEl.textContent = matchCount + ' of ' + allCount;
    if (!rows.length) {
      Utils.clearPager('outward-list');
      body.innerHTML = '<tr><td colspan="' + _colCount() + '" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">' + (allCount ? 'No entries match these filters' : 'No ' + esc(_categoryLabel) + ' Outward entries yet') + '</td></tr>';
      return;
    }
    const rowHtml = (r) => ''
      + '<tr style="border-bottom:1px solid #f1f5f9;">'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.date) + '</td>'
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;">' + esc(r.itemCode) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.itemName) + '</td>'
        + (_showSize() ? '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.size) + '</td>' : '')
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;">' + esc(r.quantity) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.uom) + '</td>'
        + (_showLots() ? '<td data-label="Lot · P&amp;L" style="padding:8px 10px;font-size:12px;line-height:1.45;">' + _lotCellHtml(r) + '</td>' : '')
        + (_showDepartment() ? '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.department) + '</td>' : '')
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.source) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;color:#64748b;">' + esc(r.remarks) + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + (r.status === 'Cancelled'
            ? '<span style="display:inline-flex;padding:2px 8px;border-radius:10px;background:#f1f5f9;color:#64748b;font-size:11px;font-weight:600;">Cancelled</span>'
            : '<button type="button" class="outw-cancel-btn" data-id="' + esc(r.id) + '" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:12.5px;font-weight:600;padding:2px 6px;">Cancel</button>')
          + Utils.ownerDeleteBtn('outw-delete-btn', 'id', r.id)
        + '</td>'
      + '</tr>';

    // Paged: each day's subtotal and the grand total come from the server and
    // cover every matching row, not just the ones on this page.
    body.innerHTML = _dayGroups(rows).map(g =>
      g.rows.map(rowHtml).join('')
      + _summaryRowHtml(_dayLabel(g.key), (_paged && _paged.dayTotals && _paged.dayTotals[g.key]) || g.rows)
    ).join('') + _totalsRowHtml(_paged ? (_paged.totals || {}) : rows);

    if (_paged) {
      const from = (_paged.page - 1) * _paged.limit + 1;
      Utils.mountPager(body, 'outward-list',
        { page: _paged.page, pages: _paged.pages, total: _paged.total, from, to: from + rows.length - 1 },
        (p) => { _page = p; _load(); });
    } else {
      Utils.clearPager('outward-list');
    }
  }

  function _bindRowActions() {
    const body = document.getElementById('outwl-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    body.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('.outw-delete-btn');
      if (delBtn) {
        // A live entry still counts toward current stock, so the server
        // backs its quantity out before removing the row.
        if (!(await Utils.ownerDeleteConfirm('This Outward entry'))) return;
        try {
          await Utils.apiFetch('/api/ims/outward?id=' + encodeURIComponent(delBtn.dataset.id), { method: 'DELETE' });
          Utils.showToast('Entry deleted', 'success');
          await _load();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to delete', 'error');
        }
        return;
      }
      const cancelBtn = e.target.closest('.outw-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('This Outward entry will be marked Cancelled and the quantity added back to current stock. This can\'t be undone.', { title: 'Cancel Outward Entry', confirmText: 'Cancel Entry', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/ims/outward/cancel?id=' + encodeURIComponent(cancelBtn.dataset.id), { method: 'PUT' });
          Utils.showToast('Entry cancelled', 'success');
          await _load();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to cancel', 'error');
        }
      }
    });
  }

  function _filterBarHtml() {
    return '<div class="outwl-fbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px;">'
      + '<input type="text" id="outwl-item" placeholder="Search item code / name…" style="' + _inputStyle + 'min-width:200px;width:auto;flex:1;" />'
      + '<input type="date" id="outwl-from" style="' + _inputStyle + 'width:auto;" />'
      + '<span class="outwl-fbar-to" style="color:#94a3b8;font-size:12px;">to</span>'
      + '<input type="date" id="outwl-to" style="' + _inputStyle + 'width:auto;" />'
      + '<button type="button" id="outwl-clear" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:12.5px;font-weight:600;cursor:pointer;">Clear</button>'
      + '<button type="button" id="outwl-refresh" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Refresh</button>'
    + '</div>';
  }

  function _bindFilterBar() {
    // Rebuilt on every visit to the tab; the filters are kept, so show them.
    document.getElementById('outwl-item').value = _fItem;
    document.getElementById('outwl-from').value = _fFrom;
    document.getElementById('outwl-to').value = _fTo;
    document.getElementById('outwl-item').addEventListener('input', (e) => { _fItem = e.target.value; _reloadFiltered(350); });
    document.getElementById('outwl-from').addEventListener('change', (e) => { _fFrom = e.target.value; _reloadFiltered(); });
    document.getElementById('outwl-to').addEventListener('change', (e) => { _fTo = e.target.value; _reloadFiltered(); });
    document.getElementById('outwl-clear').addEventListener('click', () => {
      _fItem = ''; _fFrom = ''; _fTo = '';
      document.getElementById('outwl-item').value = '';
      document.getElementById('outwl-from').value = '';
      document.getElementById('outwl-to').value = '';
      _reloadFiltered();
    });
    document.getElementById('outwl-refresh').addEventListener('click', _load);
  }

  function _listViewHtml() {
    return '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap;">'
        + '<p style="font-size:12.5px;color:#64748b;margin:0;">Every stock-out entry logged against the ' + esc(_categoryLabel) + ' catalog.</p>'
        + '<span id="outwl-count" style="font-size:12px;color:#94a3b8;font-weight:600;"></span>'
      + '</div>'
      + _filterBarHtml()
      + '<div class="outwl-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards outwl-tbl" style="width:100%;border-collapse:collapse;min-width:' + (_showLots() ? 1160 : _showSize() ? 1020 : 920) + 'px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + ['Date', 'Item Code', 'Description'].concat(_showSize() ? ['Size'] : []).concat(['Quantity', 'UOM']).concat(_showLots() ? ['Lot · P&L'] : []).concat(_showDepartment() ? ['Issued To'] : []).concat(['Source', 'Remarks', 'Actions']).map(h => '<th style="padding:8px 10px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="outwl-body"><tr><td colspan="' + _colCount() + '" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
      + '</div>';
  }

  /* ── Tabs ───────────────────────────────────────────────────────────── */
  function _tabTab(label, active, extraAttrs) {
    return '<button type="button" ' + extraAttrs + ' style="'
      + 'padding:9px 16px;border:none;background:transparent;cursor:pointer;font-size:13px;font-weight:700;'
      + 'color:' + (active ? 'var(--color-primary)' : '#94a3b8') + ';'
      + 'border-bottom:2px solid ' + (active ? 'var(--color-primary)' : 'transparent') + ';margin-bottom:-1px;'
      + '">' + esc(label) + '</button>';
  }

  function _tabsHtml() {
    return '<div class="outw-tabs" style="display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid #e2e8f0;">'
      + _tabTab('Log Outward', _view === 'create', 'class="outw-create-tab"')
      + _tabTab('Outward List', _view === 'list', 'class="outw-list-tab"')
    + '</div>';
  }

  /* ── Create form ────────────────────────────────────────────────────── */
  // Source (In/Out (Manual) vs IN/OUT(HINDALCO)) only applies to the Trading
  // catalog — every other book keeps behaving exactly as before this field
  // existed, so it's only rendered at all when this mount is the Trading book.
  function _sourceFieldHtml() {
    return _fieldWrap('Source', '<select id="outw-source" style="' + _inputStyle + '">'
      + _sources.map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('')
    + '</select>');
  }

  function _formHtml() {
    return '<form id="outw-form" style="display:flex;flex-direction:column;gap:16px;">'
      + '<div class="outw-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;">'
        + _textField('outw-date', 'Date', { type: 'date', value: _today() })
        + (_showDepartment() ? _fieldWrap('Issued To (Department)', '<select id="outw-department" style="' + _inputStyle + '"><option value="">Select…</option></select>') : '')
        + (_category === 'Trading' ? _sourceFieldHtml() : '')
      + '</div>'
      + '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:4px 2px -4px;">' + esc(_categoryLabel) + ' Items</div>'
      + _itemsTableHtml()
      + '<div class="outw-btnrow" style="display:flex;gap:8px;">'
        + '<button type="button" id="outw-add-row" style="padding:7px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">+ Add Item Row</button>'
        + '<button type="button" id="outw-new-item" style="padding:7px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">+ New Item…</button>'
      + '</div>'
      + _fieldWrap('Remarks (applies to this whole batch)', '<textarea id="outw-remarks" rows="2" style="' + _inputStyle + 'resize:vertical;"></textarea>')
      + '<button type="submit" id="outw-submit-btn" style="align-self:flex-start;padding:10px 28px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13.5px;font-weight:700;cursor:pointer;">Log Outward</button>'
    + '</form>';
  }

  async function _submit(e) {
    e.preventDefault();
    _fetchedAt = 0; // a new entry → the List tab must fetch again
    const date = document.getElementById('outw-date').value;
    const deptSel = document.getElementById('outw-department');
    const department = deptSel ? deptSel.value : ''; // absent on the Trading book
    const remarks = document.getElementById('outw-remarks').value.trim();
    const sourceSel = document.getElementById('outw-source');
    const source = (_category === 'Trading' && sourceSel) ? sourceSel.value : '';
    const items = _collectItemRows();

    if (!date) { Utils.showToast('Date is required', 'error'); return; }
    if (!items.length) { Utils.showToast('Add at least one item', 'error'); return; }
    const badQty = items.find(it => !_num(it.quantity) || _num(it.quantity) <= 0);
    if (badQty) { Utils.showToast('"' + badQty.itemCode + '" needs a Quantity greater than 0', 'error'); return; }
    if (_showLots()) {
      const noLot = items.find(it => it.lotCount > 0 && !it.lotId);
      if (noLot) { Utils.showToast('Pick the purchase lot for "' + noLot.itemCode + '"', 'error'); return; }
      const overLot = items.find(it => it.lotId && it.lotRemaining !== null && _num(it.quantity) > it.lotRemaining + 0.001);
      if (overLot) { Utils.showToast('"' + overLot.itemCode + '": only ' + overLot.lotRemaining + ' left in that lot — use another row for the rest', 'error'); return; }
      const badRate = items.find(it => (it.rate !== '' && isNaN(Number(it.rate))) || (it.costRate !== '' && isNaN(Number(it.costRate))));
      if (badRate) { Utils.showToast('"' + badRate.itemCode + '": rate must be a number', 'error'); return; }
    }

    // Warn but allow — never block a real issuance over a paperwork mismatch;
    // the server itself never hard-blocks this either (see _imsCreateTxn).
    // Combined into one confirm covering every short row in the batch.
    const shortRows = items.filter(it => it.stock !== undefined && _num(it.quantity) > _num(it.stock));
    if (shortRows.length) {
      const lines = shortRows.map(it => it.itemCode + ' (' + it.stock + ' in stock, issuing ' + it.quantity + ')').join('; ');
      const ok = await Utils.showConfirm('Short on stock for: ' + lines + '. Continue anyway?', { title: 'Stock is short', confirmText: 'Issue Anyway', danger: true });
      if (!ok) return;
    }

    const btn = document.getElementById('outw-submit-btn');
    btn.disabled = true; btn.textContent = 'Saving…';

    // Sequential POSTs to the existing single-item endpoint (not one atomic
    // batch insert) -- each row succeeds/fails independently, same as if it
    // had been logged one at a time, and each still shows up individually
    // (and cancellably) in the Outward List tab.
    let okCount = 0;
    const failed = [];
    for (const it of items) {
      try {
        await Utils.apiFetch('/api/ims/outward', {
          method: 'POST',
          body: JSON.stringify({ date, itemCode: it.itemCode, description: it.description, size: it.size, uom: it.uom, quantity: it.quantity, department, remarks, category: _category, source, lotId: it.lotId, costRate: it.costRate, rate: it.rate }),
        });
        okCount++;
      } catch (err) {
        failed.push(it.itemCode + ' (' + (err.message || 'failed') + ')');
      }
    }

    if (failed.length) {
      Utils.showToast(okCount + ' of ' + items.length + ' items logged. Failed: ' + failed.join(', '), okCount ? 'warning' : 'error');
    } else {
      Utils.showToast(okCount + ' item' + (okCount === 1 ? '' : 's') + ' logged', 'success');
    }
    if (okCount > 0) { renderPage(); return; } // reset back to one empty row on at least partial success
    btn.disabled = false; btn.textContent = 'Log Outward';
  }

  /* ── Phone layout (< 768px only; desktop untouched). Date/Department share
     one card, each item line becomes a compact card, the list rows become
     cards (shared .m-cards) with the day totals as slim strips, and the
     "+ New Item" popup opens as a bottom sheet. ──────────────────────────── */
  const MOBILE_CSS = `@media (max-width: 767px) {
    .outw-page { padding-bottom: 16px !important; }
    .outw-tabs { gap: 0 !important; margin-bottom: 14px !important; }
    .outw-tabs > button { flex: 1 1 0; padding: 10px 12px !important; white-space: nowrap; }
    .outw-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; gap: 12px 10px !important; background: var(--surface); border: 1px solid var(--border-light); border-radius: 12px; padding: 14px 12px; }
    .outw-grid > .outw-fw { background: transparent !important; border: none !important; border-radius: 0 !important; padding: 0 !important; display: flex; flex-direction: column; justify-content: flex-end; min-width: 0; }
    .outw-page .outw-fl, .outw-sheet .outw-fl { font-size: 11.5px !important; font-weight: 600 !important; color: var(--text-secondary) !important; margin-bottom: 5px !important; }
    .outw-grid input, .outw-grid select { min-height: 40px; }
    .outw-page form > .outw-fw { padding: 14px 12px !important; }
    .outw-items-wrap { overflow: visible !important; border: none !important; border-radius: 0 !important; }
    table.outw-items { min-width: 0 !important; display: block; }
    table.outw-items thead { display: none; }
    table.outw-items tbody { display: flex; flex-direction: column; gap: 10px; }
    table.outw-items tr.outw-item-row { position: relative; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 12px; background: var(--surface); border: 1px solid var(--border-light) !important; border-radius: 12px; }
    table.outw-items td { display: block; padding: 0 !important; min-width: 0 !important; }
    table.outw-items td[data-label]::before { content: attr(data-label); display: block; font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 4px; }
    table.outw-items td.outw-c-code { grid-column: 1 / -1; padding-right: 46px !important; }
    table.outw-items td.outw-c-wide { grid-column: 1 / -1; }
    table.outw-items td.outw-c-rm { position: absolute; top: 29px; right: 12px; }
    table.outw-items .outw-row-remove { width: 38px; height: 40px; border-radius: 8px !important; background: var(--color-danger-bg) !important; font-size: 20px !important; }
    table.outw-items input, table.outw-items select { min-height: 40px; }
    table.outw-items .outw-row-qty { text-align: left !important; }
    .outw-btnrow > button { flex: 1 1 0; min-height: 42px; }
    .outw-btnrow > #outw-add-row { border-style: dashed !important; }
    #outw-submit-btn { align-self: stretch !important; min-height: 46px; font-size: 14.5px !important; }
    .outwl-fbar { display: grid !important; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px !important; }
    .outwl-fbar > * { width: 100% !important; min-width: 0 !important; min-height: 40px; }
    .outwl-fbar > #outwl-item { grid-column: 1 / -1; }
    .outwl-fbar > .outwl-fbar-to { display: none; }
    .outwl-wrap { overflow: visible !important; background: var(--surface); }
    table.outwl-tbl { min-width: 0 !important; }
    table.outwl-tbl td.m-card-title { font-size: 14.5px !important; }
    table.outwl-tbl td.m-card-actions { align-items: center; gap: 6px; }
    table.outwl-tbl td.m-card-actions button { min-height: 34px; }
    table.outwl-tbl tr.outwl-sum { flex-direction: row; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding: 9px 14px; background: var(--surface-alt); }
    table.outwl-tbl tr.outwl-sum td { background: transparent !important; }
    table.outwl-tbl tr.outwl-sum td[colspan]:first-child { flex: 1 1 100%; }
    table.outwl-tbl tr.outwl-sum td::before { display: none !important; }
    #outw-newitem-overlay { place-items: end stretch !important; padding: 0 !important; }
    #outw-newitem-overlay .outw-sheet { max-width: 100% !important; max-height: 92vh !important; border-radius: 16px 16px 0 0 !important; padding-bottom: env(safe-area-inset-bottom, 0px); }
    .outw-sheet form { gap: 10px !important; }
    .outw-sheet .outw-fw { padding: 0 !important; border: none !important; border-radius: 0 !important; background: transparent !important; }
    .outw-sheet .outw-fw input, .outw-sheet .outw-fw select { min-height: 42px; font-size: 16px !important; }
    .outw-ni-actions > button { flex: 1 1 0; min-height: 44px; padding: 9px 10px !important; white-space: nowrap; }
  }`;

  /* ── Render ─────────────────────────────────────────────────────────── */
  // opts.containerId / opts.embedded let the IMS page (see ims.js) mount this
  // whole module inside one book's "Outward" tab instead of #main-content, and
  // opts.category locks that mount to the book. They're passed once from
  // render(opts) and every internal re-render (submit, tab switch) keeps
  // reusing them via _renderOpts, no threading needed — so a later
  // renderPage() with no args stays on the same book.
  let _renderOpts = {};
  function renderPage(opts) {
    if (opts) _renderOpts = opts;
    const containerId = _renderOpts.containerId || 'main-content';
    const embedded = !!_renderOpts.embedded;
    if (_renderOpts.category && _renderOpts.category !== _category) {
      // Switched book. This module is a singleton shared by every IMS book
      // page, so all of its state still describes the previous book: the
      // loaded rows, the list filters, and _view — without that last reset,
      // leaving Stores on the "Outward List" tab would drop you straight into
      // Alu & SS's list instead of its Log Outward form.
      _category = _renderOpts.category;
      _view = 'create';
      _loadGen++; // drop any response still in flight for the previous book
      _rows = []; _loaded = false; _loadError = '';
      _fItem = ''; _fFrom = ''; _fTo = '';
      _page = 1; _paged = null; _fetchedAt = 0;
    }
    _categoryLabel = _renderOpts.categoryLabel || _category;
    const el = document.getElementById(containerId);
    if (!el) return;

    const isList = _view === 'list';
    const bodyHtml = isList ? _listViewHtml() : _formHtml();

    el.innerHTML = '<style>' + MOBILE_CSS + '</style>'
      + '<div class="outw-page" style="max-width:' + (isList ? '1200px' : '980px') + ';margin:0 auto;padding:4px 0 40px;">'
      + (embedded ? '' : '<div style="margin-bottom:14px;">'
        + '<h1 style="font-size:19px;font-weight:700;color:#0f172a;letter-spacing:-0.02em;margin:0;">Outward</h1>'
        + '<p style="font-size:12.5px;color:#64748b;margin:3px 0 0;">Log stock issued out of the Store to a department — updates each item\'s current stock on the IMS dashboard.</p>'
      + '</div>')
      + _tabsHtml()
      + bodyHtml
    + '</div>';

    document.querySelector('.outw-create-tab').addEventListener('click', () => { _view = 'create'; renderPage(); });
    document.querySelector('.outw-list-tab').addEventListener('click', () => { _view = 'list'; renderPage(); });

    if (isList) {
      _bindFilterBar();
      _bindRowActions();
      // Coming back to the tab reuses a fresh page instead of re-querying.
      if (_loaded && !_loadError && Date.now() - _fetchedAt < LIST_FRESH_MS) _renderTable();
      else _load();
      return;
    }

    document.getElementById('outw-add-row').addEventListener('click', () => {
      document.getElementById('outw-items-tbody').insertAdjacentHTML('beforeend', _itemRowHtml());
      _bindItemRow(document.getElementById('outw-items-tbody').lastElementChild);
    });
    document.getElementById('outw-new-item').addEventListener('click', _openNewItemModal);
    _bindAllItemRows();
    document.getElementById('outw-form').addEventListener('submit', _submit);
    _loadMasters(); // fills the freshly-built selects; only fetches on the first call
  }

  return {
    render(opts) { renderPage(opts); },
  };
})();
