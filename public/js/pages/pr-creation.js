window.Pages = window.Pages || {};

// ── PR (Creation + Summary, all in one tab) ───────────────────────────────────
// Two in-page views, same pattern as po-creation.js folding in PO List (the
// digitized Google-Form intake that used to sit here as a 'PR Form' tab was
// retired in Sep 2026 — every PR is raised on a template tab now):
//   'create' — fills one of 4 live template tabs in the "PR July 2026" Google
//              Sheet (Purchase Requisition / Packing Sticker / Packing Box /
//              Aluminium), exports a PDF (saved to Drive), logs it
//   'list'   — "PR Summary": every sheet-filled PR, read live from ERP PR Log
window.Pages['pr-creation'] = (() => {
  const FORMATS = ['ITEM_CODE', 'PACKING_STICKER', 'PACKING_BOX', 'ALU'];
  const FORMAT_LABEL = { ITEM_CODE: 'Purchase Requisition', PACKING_STICKER: 'Packing Sticker', PACKING_BOX: 'Packing Box', ALU: 'Aluminium' };
  const PARTY_LABEL  = { ITEM_CODE: 'Vendor Name', PACKING_STICKER: 'Party Name', PACKING_BOX: 'Party Name', ALU: 'Vendor Name' };

  // Header fields shown above the item table, per format — matches each
  // template tab's own manual (non-formula) cells exactly (see PR_FORMAT_CONFIG
  // in server.js, reverse-engineered from the live sheet).
  const HEADER_FIELDS = {
    ITEM_CODE: [
      { key: 'requestedBy', label: 'Requested By' },
      { key: 'personWhoRaisedPr', label: 'Person Who Raised The PR' },
      // Log-only ("PR mai order number bhi aana chahiye") — this template has
      // no manual Order No cell of its own (see PR_FORMAT_CONFIG.ITEM_CODE in
      // server.js), same as Packing Sticker/Packing Box already have; server
      // already destructures+logs orderNo regardless of format, so this is a
      // frontend-only addition.
      { key: 'orderNo', label: 'Order No' },
      { key: 'estimatedDelDate', label: 'Estimated Del. Date', type: 'date' },
      { key: 'termsOfPayment', label: 'Terms Of Payment' },
      { key: 'dateRequested', label: 'Date Requested', type: 'date' },
    ],
    PACKING_STICKER: [
      { key: 'requestedBy', label: 'Requested By' },
      { key: 'orderNo', label: 'Order No' },
      { key: 'dateRequested', label: 'Date Requested', type: 'date' },
    ],
    PACKING_BOX: [
      { key: 'requestedBy', label: 'Requested By' },
      { key: 'orderNo', label: 'Order No' },
      { key: 'termsOfPayment', label: 'Terms Of Payment' },
      { key: 'estimatedDelDate', label: 'Estimated Del. Date', type: 'date' },
      { key: 'dateRequested', label: 'Date Requested', type: 'date' },
    ],
    ALU: [
      { key: 'requestedBy', label: 'Requested By' },
      { key: 'orderNo', label: 'Order No' }, // log-only, see ITEM_CODE's note above
      { key: 'termsOfPayment', label: 'Terms Of Payment' },
      { key: 'estimatedDelDate', label: 'Estimated Delivery Date', type: 'date' },
      { key: 'dateRequested', label: 'Date Requested', type: 'date' },
    ],
  };

  // Department: ITEM_CODE, PACKING_BOX and ALU all show the manual dropdown
  // below — the live template's own Department cell is still a formula on
  // ITEM_CODE (derived from the first item's category, D4) and is NEVER
  // written to (would destroy the formula), so this selection only ever
  // feeds our own records (ERP PR Log + the FMS sync) instead, overriding
  // what would otherwise be read back from that formula — see the
  // department read-back in POST /api/pr-creation. PACKING_BOX's template
  // has no department cell either, so it's log-only the same way. Defaults
  // to "Packing Dept." ("Packing box PR mai dept add kro and bydefult
  // packing dept selcted aana chahiye") since every Packing Box PR is
  // raised by that department in practice; staff can still switch it.
  // PACKING_STICKER has no department concept requested — left alone.
  // Packing Sticker too since 2026-10-29: both packing PRs (Diamond box, NR
  // sticker) are only ever raised by the packing department, so it comes
  // pre-selected on both ("by default Packing department uthale").
  const DEPARTMENT_MODE = { ITEM_CODE: 'manual', PACKING_STICKER: 'manual', PACKING_BOX: 'manual', ALU: 'manual' };
  const DEPARTMENT_DEFAULT = { PACKING_BOX: 'Packing Dept.', PACKING_STICKER: 'Packing Dept.' };

  // ALU's manual Department dropdown, and the PR Form tab's own Department
  // multi-select further down, are both built from the app-wide department
  // master (Utils' shared cache, primed from /api/pr-creation/masters) — the
  // same list Users, Daily Task, IMS Inward/Outward and PO Creation use. They
  // used to be two separate hardcoded lists here, spelled differently from each
  // other and from PO Creation's. "Other" is kept on the end of this one: it
  // reveals a free-text input, same as the sheet's own "If New Department then
  // Enter Here" column, for a one-off that isn't worth adding to the master.
  const PR_DEPARTMENT_EXTRAS = ['Other'];

  // Manual item columns per format, in on-sheet order — everything else
  // (description, size, totals) is computed by the sheet's own formulas once
  // Item No. is filled in, so those are shown read-only and never sent.
  const ITEM_FIELDS = {
    ITEM_CODE: [
      { key: 'monthlyConsumption', label: 'Monthly Consumption' },
      { key: 'qtyRequired',        label: 'Qty Required', numeric: true },
      { key: 'uom',                label: 'UOM' },
      { key: 'stock',              label: 'Stock', numeric: true },
      { key: 'lastOrderedDate',    label: 'Last Ordered Date', type: 'date' },
      { key: 'lastUnitPrice',      label: 'Last Unit Price (INR)', numeric: true },
      { key: 'tax',                label: 'Tax %', numeric: true },
    ],
    PACKING_STICKER: [
      { key: 'stickerQty', label: 'Sticker Qty (Nos.)', numeric: true },
      { key: 'rate',       label: 'Rate (INR)', numeric: true },
    ],
    PACKING_BOX: [
      { key: 'boxQty',     label: 'Box Qty (Nos.)', numeric: true },
      { key: 'boxRate',    label: 'Box Rate (INR)', numeric: true },
      { key: 'plateQty',   label: 'Plate Qty (Nos.)', numeric: true },
      { key: 'plateRate',  label: 'Plate Rate (INR)', numeric: true },
    ],
    ALU: [
      { key: 'qtyRequired', label: 'Qty Required', numeric: true },
      { key: 'uom',         label: 'UOM' },
      { key: 'tax',         label: 'Tax %', numeric: true },
      { key: 'rate',        label: 'Rate / Amount (INR)', numeric: true },
      { key: 'stock',       label: 'Stock', numeric: true },
    ],
  };

  // Read-only, live-computed preview columns — a UI-only estimate, never sent
  // to the server. ALU has none: its "rate" column already is the row total
  // per the sheet's own SUM formula, not qty×rate.
  //
  // ITEM_CODE's preview is tax-inclusive (qty × price × (1 + tax%)) by
  // request, but the live sheet's own per-row formula (=E*I, verified
  // 2026-08-04) and its SUM total do NOT multiply in tax — so this preview
  // will read higher than the actual totalAmount that gets saved/logged/
  // printed for this PR. Known, accepted tradeoff — not a bug to "fix" by
  // matching the sheet; that would need editing the live per-row formula,
  // which was explicitly declined.
  const ITEM_COMPUTED = {
    ITEM_CODE: [{ key: 'amount', label: 'Total (INR)', compute: v => { const base = _num(v.qtyRequired) * _num(v.lastUnitPrice); return base + base * _num(v.tax) / 100; } }],
    PACKING_STICKER: [{ key: 'total', label: 'Total Amount (INR)', compute: v => _num(v.stickerQty) * _num(v.rate) }],
    PACKING_BOX: [{ key: 'total', label: 'Total (INR)', compute: v => _num(v.boxQty) * _num(v.boxRate) + _num(v.plateQty) * _num(v.plateRate) }],
    ALU: [],
  };

  /* ── state ──────────────────────────────────────────────────── */
  let _view = 'create'; // 'create' | 'list'
  let _format = 'ITEM_CODE';
  let _mastersLoaded = false;
  let _vendors = [];
  let _nextPrNumber = null;

  // PR Summary (in-page tab) state — read-only history from the ERP PR Log tab.
  let _sumRows = [];
  let _sumLoaded = false;
  let _sumLoadError = '';
  // Opening the Summary tab used to re-read the whole PR log sheet every
  // click. A fetch younger than LIST_FRESH_MS is reused (Refresh still forces
  // one, and creating a PR marks it stale).
  let _sumFetchedAt = 0;
  const LIST_FRESH_MS = 60 * 1000;
  let _sumFFormat = '';
  let _sumFDept = '';
  let _sumFParty = '';
  let _sumFFrom = '';
  let _sumFTo = '';

  function _today() { return Utils.todayISO(); }
  const esc = Utils.esc;
  function _num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function _fmtMoney(n) { return (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  /* ── Helpers (Creation/Summary views) ──────────────────────────────────── */
  function _fieldWrap(label, innerHtml, extra, cls) {
    return '<div class="pcr-fw' + (cls ? ' ' + cls : '') + '" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;' + (extra || '') + '">'
      + '<div class="pcr-fl" style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:8px;">' + esc(label) + '</div>'
      + innerHtml
      + '</div>';
  }
  const _inputStyle = 'width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;color:#1e293b;outline:none;';
  function _textField(id, label, opts) {
    opts = opts || {};
    return _fieldWrap(label, '<input type="' + (opts.type || 'text') + '" id="' + id + '" value="' + esc(opts.value || '') + '" placeholder="' + esc(opts.placeholder || '') + '" style="' + _inputStyle + '" />');
  }
  function _readonlyField(id, label, value) {
    return _fieldWrap(label, '<div id="' + id + '" style="padding:8px 10px;border:1.5px dashed #e2e8f0;border-radius:8px;font-size:13px;color:#64748b;background:#f8fafc;">' + esc(value) + '</div>');
  }

  /* ── Masters (vendors / next PR number) ────────────────────────────────── */
  async function _loadMasters(attempt) {
    attempt = attempt || 0;
    try {
      const data = await Utils.apiFetch('/api/pr-creation/masters');
      if (!data) return;
      _vendors = data.vendors || [];
      _nextPrNumber = data.nextPrNumber;
      _paintPartyHint();
      Utils.setDepartments(data.departments || []);
      _mastersLoaded = true;
      const el = document.getElementById('pcr-next-no');
      if (el) el.textContent = _nextPrNumber != null ? _nextPrNumber : '—';
      // The Department select renders before this fetch resolves — re-fill it in
      // place (keeping any pick already made) rather than leaving it empty.
      const deptSel = document.getElementById('pcr-department');
      if (deptSel) Utils.fillDeptSelect(deptSel, null, { extra: PR_DEPARTMENT_EXTRAS });
    } catch (e) {
      // A failed fetch used to strand PR NO on "Loading…" for good (the
      // sheet-side read quota can be exhausted for a minute at a time) —
      // retry a couple of times, then offer a click-to-retry.
      if (attempt < 2) { setTimeout(() => _loadMasters(attempt + 1), (attempt + 1) * 5000); return; }
      Utils.showToast(e.message || 'Failed to load PR masters', 'error');
      const el = document.getElementById('pcr-next-no');
      if (el) {
        el.textContent = 'Couldn\'t load — click to retry';
        el.style.cursor = 'pointer';
        el.onclick = () => { el.onclick = null; el.style.cursor = ''; el.textContent = 'Loading…'; _loadMasters(); };
      }
    }
  }

  /* ── Party (vendor/customer) typeahead ─────────────────────────────────── */
  function _partyField() {
    return _fieldWrap(PARTY_LABEL[_format], ''
      + '<input type="text" id="pcr-party" autocomplete="off" placeholder="Type to search…" aria-describedby="pcr-party-hint" style="' + _inputStyle + '" />'
      + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin-top:6px;font-size:12px;">'
        + '<button type="button" id="pcr-party-add" style="background:none;border:none;padding:0;color:#2563eb;font-weight:700;font-size:12px;cursor:pointer;">+ Add new vendor</button>'
        + '<button type="button" id="pcr-party-edit" hidden style="background:none;border:none;padding:0;color:#475569;font-weight:600;font-size:12px;cursor:pointer;text-decoration:underline;">Edit vendor details</button>'
      + '</div>'
      + '<div id="pcr-party-hint" role="status" hidden style="margin-top:6px;padding:7px 10px;border-radius:8px;background:#fffbeb;border:1px solid #fde68a;color:#92400e;font-size:12px;line-height:1.5;"></div>'
      + '<div id="pcr-party-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>', '', 'pcr-wide');
  }

  function _bindPartyField() {
    const input = document.getElementById('pcr-party');
    const dd = document.getElementById('pcr-party-dd');
    if (!input || !dd) return;
    const showMatches = () => {
      const q = input.value.trim().toLowerCase();
      const matches = (q ? _vendors.filter(v => v.toLowerCase().includes(q)) : _vendors).slice(0, 30);
      if (!matches.length) { dd.style.display = 'none'; return; }
      dd.innerHTML = matches.map(v => '<div class="pcr-party-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-v="' + esc(v) + '">' + esc(v) + '</div>').join('');
      const rect = input.getBoundingClientRect();
      dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = rect.width + 'px';
      dd.style.display = 'block';
    };
    input.addEventListener('input', showMatches);
    input.addEventListener('focus', showMatches);
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.pcr-party-opt');
      if (!opt) return;
      input.value = opt.dataset.v;
      dd.style.display = 'none';
      _paintPartyHint();
    });
    input.addEventListener('blur', () => {
      // A typed name that is in Vendor Details takes its exact spelling.
      const hit = _matchVendor(input.value);
      if (hit) input.value = hit;
      _paintPartyHint();
    });
    const openVendor = (name) => window.VendorDetails.open(name, {
      onSaved: (saved) => {
        if (!_vendors.some(v => _vendorKey(v) === _vendorKey(saved))) _vendors.push(saved);
        input.value = saved;
        _paintPartyHint();
      },
    });
    document.getElementById('pcr-party-add')?.addEventListener('click', () => openVendor(_matchVendor(input.value) ? '' : input.value));
    document.getElementById('pcr-party-edit')?.addEventListener('click', () => openVendor(input.value));
    document.getElementById('pcr-party-hint')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-vd]');
      if (!b) return;
      if (b.dataset.vd === 'add') openVendor(input.value);
      else { input.value = b.dataset.vd; _paintPartyHint(); }
    });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  // Party ↔ Vendor Details (the PO sheet's vendor master). A party typed in
  // that isn't listed gets a hint with an "Add to Vendor Details" button, so
  // the PO raised from this PR prints the vendor's address. Same keys as
  // po-creation.js _vendorKey / server.js _partyKey.
  const _vendorClean = (s) => String(s || '').replace(/[\s ​]+/g, ' ').trim().toLowerCase();
  const _vendorKey = (s) => _vendorClean(s).replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
  function _matchVendor(name) {
    const c = _vendorClean(name), k = _vendorKey(name);
    if (!c) return '';
    return _vendors.find(v => _vendorClean(v) === c) || (k && _vendors.find(v => _vendorKey(v) === k)) || '';
  }
  function _paintPartyHint() {
    const input = document.getElementById('pcr-party');
    const hint = document.getElementById('pcr-party-hint');
    const edit = document.getElementById('pcr-party-edit');
    if (!input || !hint) return;
    const val = input.value.trim();
    const hit = val && _matchVendor(val);
    if (edit) edit.hidden = !hit;
    if (!val || !_vendors.length || hit) { hint.innerHTML = ''; hint.hidden = true; return; }
    const k = _vendorKey(val);
    const sugg = k.length < 3 ? [] : _vendors.filter(v => { const vk = _vendorKey(v); return vk.includes(k) || (k.includes(vk) && vk.length >= 5); }).slice(0, 3);
    hint.hidden = false;
    hint.innerHTML = '<b>"' + esc(val) + '" is not in Vendor Details</b> — its PO would print without an address. '
      + '<button type="button" data-vd="add" style="background:#2563eb;color:#fff;border:none;border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:700;cursor:pointer;">Add to Vendor Details</button>'
      + (sugg.length ? '<div style="margin-top:4px;">Or did you mean: ' + sugg.map(v => '<button type="button" data-vd="' + esc(v) + '" style="background:#fff;border:1px solid #fcd34d;border-radius:6px;padding:2px 8px;font-size:11.5px;cursor:pointer;margin:2px 2px 0 0;">' + esc(v) + '</button>').join('') + '</div>' : '');
  }

  /* ── "Add new item" modal — for when the picker below comes up empty.
     Writes straight into the current format's own item-master tab (see
     POST /api/pr-creation/items in server.js), then fills the row that
     triggered it exactly as if the new item had been picked from search. ── */
  function _closeAddItemModal() {
    document.getElementById('pcr-add-item-modal-overlay')?.remove();
  }

  function _openAddItemModal(prefillCode, ctx) {
    _closeAddItemModal();
    const bodyHTML = ''
      + '<div style="display:flex;flex-direction:column;gap:12px;">'
        + _fieldWrap('Item Code', '<input type="text" id="pcr-nai-code" autocomplete="off" value="' + esc(prefillCode || '') + '" style="' + _inputStyle + '" />')
        + _fieldWrap('Description', '<input type="text" id="pcr-nai-desc" autocomplete="off" style="' + _inputStyle + '" />')
        + _fieldWrap('Size', '<input type="text" id="pcr-nai-size" autocomplete="off" style="' + _inputStyle + '" />')
      + '</div>';
    const footerHTML = ''
      + '<button type="button" id="pcr-nai-cancel" class="btn-secondary">Cancel</button>'
      + '<button type="button" id="pcr-nai-save" class="btn-primary">Add Item</button>';
    document.body.insertAdjacentHTML('beforeend', window.UI.modal({
      id: 'pcr-add-item-modal-overlay',
      title: 'Add New Item',
      subtitle: FORMAT_LABEL[_format] + ' item master',
      width: 420,
      closeButtonId: 'pcr-nai-close',
      hiddenByDefault: false,
      bodyHTML, footerHTML,
    }));
    const overlay = document.getElementById('pcr-add-item-modal-overlay');
    overlay.addEventListener('click', (e) => { if (e.target === overlay) _closeAddItemModal(); });
    document.getElementById('pcr-nai-close').addEventListener('click', _closeAddItemModal);
    document.getElementById('pcr-nai-cancel').addEventListener('click', _closeAddItemModal);
    document.getElementById('pcr-nai-save').addEventListener('click', () => _submitAddItem(ctx));
    document.getElementById('pcr-nai-code').focus();
  }

  async function _submitAddItem(ctx) {
    const codeInput = document.getElementById('pcr-nai-code');
    const code = codeInput.value.trim();
    const description = document.getElementById('pcr-nai-desc').value.trim();
    const size = document.getElementById('pcr-nai-size').value.trim();
    if (!code) { Utils.showToast('Item code is required', 'warning'); codeInput.focus(); return; }
    const saveBtn = document.getElementById('pcr-nai-save');
    saveBtn.disabled = true; saveBtn.textContent = 'Adding…';
    try {
      const result = await Utils.apiFetch('/api/pr-creation/items', {
        method: 'POST', body: JSON.stringify({ format: _format, code, description, size }),
      });
      if (!result) return;
      ctx.input.value = result.code;
      const row = ctx.input.closest('.pcr-item-row');
      if (_hasBoxSize()) row._bsCat = { description: result.description || '', size: result.size || '' };
      if (row.dataset.bsManual !== '1') {
        ctx.previewDesc.textContent = result.description || '—';
        ctx.previewSize.textContent = result.size || '—';
        _setSticker(row, result.stickerSize);
      }
      ctx.dd.style.display = 'none';
      _closeAddItemModal();
      Utils.showToast('Item added — you can now use it right away', 'success');
    } catch (e) {
      Utils.showToast(e.message || 'Failed to add item', 'error');
      saveBtn.disabled = false; saveBtn.textContent = 'Add Item';
    }
  }

  /* ── Item-code typeahead per row — fixed-position dropdown so it isn't
     clipped by the item table's horizontal scroll ───────────────────────── */
  let _itemSearchTimer = null;
  function _bindItemCodeInput(input) {
    const row = input.closest('.pcr-item-row');
    const dd = row.querySelector('.pcr-item-dd');
    const previewDesc = row.querySelector('.pcr-item-desc');
    const previewSize = row.querySelector('.pcr-item-size');
    const runSearch = () => {
      clearTimeout(_itemSearchTimer);
      _itemSearchTimer = setTimeout(async () => {
        const q = input.value.trim();
        try {
          const res = await fetch('/api/pr-creation/items?format=' + encodeURIComponent(_format) + '&q=' + encodeURIComponent(q));
          if (!res.ok) return;
          const matches = await res.json();
          const addNewHtml = '<div class="pcr-item-add-new" style="padding:8px 12px;font-size:12.5px;cursor:pointer;font-weight:700;color:var(--color-primary);'
            + (matches.length ? 'border-top:1px solid #e2e8f0;' : '') + '">+ Add' + (q ? ' "' + esc(q) + '"' : '') + ' as new item</div>';
          dd.innerHTML = matches.map(m => '<div class="pcr-item-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-code="' + esc(m.code) + '" data-desc="' + esc(m.description) + '" data-size="' + esc(m.size) + '" data-sticker="' + esc(m.stickerSize || '') + '" data-boxsize="' + esc(m.boxSize || '') + '" data-spec="' + esc(m.spec ? JSON.stringify(m.spec) : '') + '">'
            + '<b>' + esc(m.code) + '</b> — ' + esc(m.description) + (m.size ? ' (' + esc(m.size) + ')' : '')
            + (m.stickerSize ? ' <span style="color:#94a3b8;">· Sticker ' + esc(m.stickerSize) + '</span>' : '')
            + (m.boxSize ? ' <span style="color:#94a3b8;">· Box ' + esc(m.boxSize) + '</span>' : '') + '</div>').join('') + addNewHtml;
          const rect = input.getBoundingClientRect();
          dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = Math.max(rect.width, 260) + 'px';
          dd.style.display = 'block';
        } catch {}
      }, 220);
    };
    input.addEventListener('input', runSearch);
    input.addEventListener('focus', runSearch);
    dd.addEventListener('mousedown', (e) => {
      const addNew = e.target.closest('.pcr-item-add-new');
      if (addNew) {
        dd.style.display = 'none';
        _openAddItemModal(input.value.trim(), { input, previewDesc, previewSize, dd });
        return;
      }
      const opt = e.target.closest('.pcr-item-opt');
      if (!opt) return;
      input.value = opt.dataset.code;
      dd.style.display = 'none';
      // A "Manual spec" line takes the pick's spec into its inputs instead.
      if (_hasBoxSize()) {
        let spec = null; try { spec = JSON.parse(opt.dataset.spec || 'null'); } catch {}
        window.BoxSpec.setCatalog(row, () => _boxCells(row), spec || { description: opt.dataset.desc, size: opt.dataset.size });
        if (row.dataset.bsManual === '1') return;
      }
      previewDesc.textContent = opt.dataset.desc || '—';
      previewSize.textContent = opt.dataset.size || '—';
      _setSticker(row, opt.dataset.sticker);
      _setBoxSize(row, opt.dataset.boxsize);
    });
    window.addEventListener('scroll', (e) => { if (e.target !== dd) dd.style.display = 'none'; }, { capture: true, signal: window.Router.pageSignal() });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Live computed previews (row totals + grand total) ─────────────────── */
  function _recomputeRow(row) {
    const vals = {};
    row.querySelectorAll('.pcr-item-field').forEach(inp => { vals[inp.dataset.field] = inp.value; });
    ITEM_COMPUTED[_format].forEach(c => {
      const cell = row.querySelector('.pcr-item-computed[data-key="' + c.key + '"]');
      if (cell) cell.textContent = _fmtMoney(c.compute(vals));
    });
  }

  function _recomputeGrandTotal() {
    const el = document.getElementById('pcr-grand-total');
    if (!el) return;
    let total = 0, kgs = 0;
    document.querySelectorAll('#pcr-items-tbody .pcr-item-row').forEach(row => {
      const vals = {};
      row.querySelectorAll('.pcr-item-field').forEach(inp => { vals[inp.dataset.field] = inp.value; });
      if (_format === 'ITEM_CODE') { const base = _num(vals.qtyRequired) * _num(vals.lastUnitPrice); total += base + base * _num(vals.tax) / 100; }
      else if (_format === 'PACKING_STICKER') total += _num(vals.stickerQty) * _num(vals.rate);
      else if (_format === 'PACKING_BOX') total += _num(vals.boxQty) * _num(vals.boxRate) + _num(vals.plateQty) * _num(vals.plateRate);
      else if (_format === 'ALU') { total += _num(vals.rate); kgs += _num(vals.qtyRequired); } // sheet sums the Rate column directly, not qty×rate
    });
    // An Aluminium PR is ordered by weight — its lines rarely carry a rate —
    // so the figure that matters is the total kgs, which the template now
    // also sums under the Qty column ("Qty ke niche Sum bhi hona chahiye").
    if (_format === 'ALU') el.textContent = kgs.toLocaleString('en-IN', { maximumFractionDigits: 3 }) + ' KGS' + (total > 0 ? ' · ₹' + _fmtMoney(total) : '');
    else el.textContent = '₹' + _fmtMoney(total);
  }

  function _onFormInput(e) {
    if (e.target.matches('.pcr-item-field')) {
      const row = e.target.closest('.pcr-item-row');
      if (row) _recomputeRow(row);
      _recomputeGrandTotal();
    }
    if (e.target.id === 'pcr-department') {
      const other = document.getElementById('pcr-department-other');
      const isOther = e.target.value === 'Other';
      other.style.display = isOther ? 'block' : 'none';
      if (isOther) other.focus(); else other.value = '';
    }
  }

  /* ── Item rows ──────────────────────────────────────────────────────── */
  // Sticker Size (L × W) is a read-only lookup column shown only on the
  // Packing Sticker format — it comes from the item master (cols E/F), the
  // same source the sheet's STICKER SIZE VLOOKUP prints into the PDF.
  function _hasStickerSize() { return _format === 'PACKING_STICKER'; }
  function _setSticker(row, value) {
    const cell = row && row.querySelector('.pcr-item-sticker');
    if (cell) cell.textContent = value || '—';
  }
  // Box Size (L × W × H) — same read-only-lookup pattern as Sticker Size
  // above, shown only on Packing Box ("Packing box mai Box size bhi aani
  // chahiye"): it comes from the item master (cols E/F/G), the same source
  // the sheet's BOX SIZE VLOOKUP prints into the PDF.
  function _hasBoxSize() { return _format === 'PACKING_BOX'; }
  // The cells a "Manual spec" box line turns into inputs (box-spec.js).
  function _boxCells(row) {
    return { desc: row.querySelector('.pcr-item-desc'), size: row.querySelector('.pcr-item-size'), box: row.querySelector('.pcr-item-boxsize') };
  }
  function _setBoxSize(row, value) {
    const cell = row && row.querySelector('.pcr-item-boxsize');
    if (cell) cell.textContent = value || '—';
  }

  function _itemRowHtml() {
    const fields = ITEM_FIELDS[_format];
    const computed = ITEM_COMPUTED[_format];
    const fieldCells = fields.map(f => ''
      + '<td data-label="' + esc(f.label) + '" style="padding:6px;"><input type="' + (f.type || 'text') + '" inputmode="' + (f.numeric ? 'decimal' : 'text') + '" data-field="' + f.key + '" class="pcr-item-field" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" /></td>'
    ).join('');
    const computedCells = computed.map(c => '<td class="pcr-item-computed" data-label="' + esc(c.label) + '" data-key="' + c.key + '" style="padding:6px 10px;font-size:12.5px;color:#64748b;text-align:right;white-space:nowrap;">0.00</td>').join('');
    return '<tr class="pcr-item-row" style="border-bottom:1px solid #f1f5f9;">'
      + '<td class="pcr-c-code" data-label="Item No." style="padding:6px;min-width:150px;position:relative;">'
        + '<input type="text" class="pcr-item-code" autocomplete="off" placeholder="Item No.…" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" />'
        + '<div class="pcr-item-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>'
        + (_hasBoxSize() ? window.BoxSpec.toggleHtml() : '')
      + '</td>'
      + '<td style="padding:6px;min-width:140px;font-size:12px;color:#64748b;" class="pcr-item-desc pcr-c-wide" data-label="Description">—</td>'
      + '<td style="padding:6px;min-width:90px;font-size:12px;color:#64748b;" class="pcr-item-size" data-label="Size">—</td>'
      + (_hasStickerSize() ? '<td style="padding:6px;min-width:120px;font-size:12px;color:#64748b;white-space:nowrap;" class="pcr-item-sticker" data-label="Sticker Size">—</td>' : '')
      + (_hasBoxSize() ? '<td style="padding:6px;min-width:130px;font-size:12px;color:#64748b;white-space:nowrap;" class="pcr-item-boxsize" data-label="Box Size">—</td>' : '')
      + fieldCells
      + computedCells
      + '<td class="pcr-c-rm" style="padding:6px;text-align:center;"><button type="button" class="pcr-item-remove" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;line-height:1;" title="Remove row">×</button></td>'
    + '</tr>';
  }

  function _itemsTableHtml() {
    const fields = ITEM_FIELDS[_format];
    const computed = ITEM_COMPUTED[_format];
    const headCells = fields.map(f => '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(f.label) + '</th>').join('');
    const computedHeadCells = computed.map(c => '<th style="padding:8px 6px;text-align:right;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;">' + esc(c.label) + '</th>').join('');
    return '<div class="pcr-items-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table class="pcr-items" style="width:100%;border-collapse:collapse;min-width:900px;">'
        + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">Item No.</th>'
          + '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">Description</th>'
          + '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">Size</th>'
          + (_hasStickerSize() ? '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;">Sticker Size (L × W)</th>' : '')
          + (_hasBoxSize() ? '<th style="padding:8px 6px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;">Box Size (L × W × H)</th>' : '')
          + headCells
          + computedHeadCells
          + '<th></th>'
        + '</tr></thead>'
        + '<tbody id="pcr-items-tbody">' + _itemRowHtml() + '</tbody>'
      + '</table>'
    + '</div>';
  }

  function _bindItemRow(rowEl) {
    _bindItemCodeInput(rowEl.querySelector('.pcr-item-code'));
    if (_hasBoxSize()) window.BoxSpec.bind(rowEl, () => _boxCells(rowEl));
    const removeBtn = rowEl.querySelector('.pcr-item-remove');
    removeBtn.addEventListener('click', () => {
      const tbody = document.getElementById('pcr-items-tbody');
      if (tbody.querySelectorAll('.pcr-item-row').length <= 1) { Utils.showToast('At least one item row is required', 'warning'); return; }
      rowEl.remove();
      _recomputeGrandTotal();
    });
  }

  function _bindAllItemRows() {
    document.querySelectorAll('#pcr-items-tbody .pcr-item-row').forEach(_bindItemRow);
  }

  /* ── Header + department fields (Creation view) ─────────────────────────── */
  function _headerFieldsHtml() {
    const common = HEADER_FIELDS[_format].map(f => _textField('pcr-' + f.key, f.label, { type: f.type, value: f.key === 'dateRequested' ? _today() : '' })).join('');
    const deptMode = DEPARTMENT_MODE[_format];
    const deptDefault = DEPARTMENT_DEFAULT[_format] || '';
    const dept = deptMode === 'manual'
      ? _fieldWrap('Department', ''
          + '<select id="pcr-department" style="' + _inputStyle + 'background:#fff;">'
            + Utils.deptOptionsHtml(deptDefault, { extra: PR_DEPARTMENT_EXTRAS }) + '</select>'
          + '<input type="text" id="pcr-department-other" placeholder="Enter department…" autocomplete="off" style="' + _inputStyle + 'margin-top:8px;display:none;" />')
      : '';
    return '<div class="pcr-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;">'
      + _readonlyField('pcr-next-no', 'PR NO (auto-assigned)', _nextPrNumber != null ? _nextPrNumber : 'Loading…')
      + _partyField()
      + common
      + dept
    + '</div>';
  }

  /* ── Submit (Creation view) ─────────────────────────────────────────────── */
  function _collectItems() {
    const fields = ITEM_FIELDS[_format];
    return Array.from(document.querySelectorAll('#pcr-items-tbody .pcr-item-row')).map(row => {
      const item = { itemCode: row.querySelector('.pcr-item-code').value.trim() };
      fields.forEach(f => { item[f.key] = row.querySelector('[data-field="' + f.key + '"]').value.trim(); });
      // A "Manual spec" box line carries its typed spec (box-spec.js).
      if (_hasBoxSize()) Object.assign(item, window.BoxSpec.collect(row));
      return item;
    }).filter(it => it.itemCode);
  }

  /* ── Success popup — shows the Drive PDF link right after creation, same
     as PO Creation's ────────────────────────────────────────────────────── */
  function _showPrCreatedModal(prNumber, pdfLink) {
    const existing = document.getElementById('pcr-success-overlay');
    if (existing) existing.remove();

    const pdfSection = pdfLink
      ? '<a href="' + esc(pdfLink) + '" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:8px;padding:10px 22px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);font-size:13.5px;font-weight:700;text-decoration:none;">'
        + '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 12v6M9 15h6"/></svg>'
        + 'Open PDF in Drive</a>'
      : '<div style="font-size:12px;color:#b45309;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:10px 14px;text-align:left;">PDF wasn\'t saved (Drive export/upload failed) — the PR itself is safely saved in the sheet. Check the Drive folder\'s sharing permissions for the service account.</div>';

    const overlay = document.createElement('div');
    overlay.id = 'pcr-success-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10000;display:grid;place-items:center;padding:16px;backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);';
    overlay.innerHTML = ''
      + '<div style="background:#fff;border-radius:18px;width:100%;max-width:380px;box-shadow:0 24px 64px rgba(0,0,0,.2);overflow:hidden;animation:pop-in 200ms cubic-bezier(.16,1,.3,1);">'
        + '<div style="padding:26px 24px 22px;text-align:center;">'
          + '<div style="width:46px;height:46px;border-radius:50%;background:#f0fdf4;display:grid;place-items:center;margin:0 auto 14px;">'
            + '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>'
          + '</div>'
          + '<div style="font-size:16px;font-weight:700;color:#0f172a;margin-bottom:4px;">' + esc(prNumber) + ' Created</div>'
          + '<div style="font-size:12.5px;color:#64748b;margin-bottom:18px;">Saved into the live PR Google Sheet.</div>'
          + pdfSection
        + '</div>'
        + '<div style="padding:0 24px 22px;display:flex;justify-content:center;">'
          + '<button id="pcr-success-close" style="padding:8px 20px;border-radius:9px;border:1.5px solid #e2e8f0;background:#fff;color:#475569;font-size:12.5px;font-weight:600;cursor:pointer;">Close</button>'
        + '</div>'
      + '</div>';
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    document.getElementById('pcr-success-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function escHandler(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', escHandler); }
    });
  }

  async function _createSubmit(e) {
    e.preventDefault();
    _sumFetchedAt = 0; // a new PR → the Summary tab must fetch again
    const body = { format: _format, items: _collectItems() };
    HEADER_FIELDS[_format].forEach(f => { body[f.key] = document.getElementById('pcr-' + f.key).value.trim(); });
    const party = document.getElementById('pcr-party').value.trim();
    if (_format === 'PACKING_STICKER' || _format === 'PACKING_BOX') body.partyName = party; else body.vendorName = party;
    if (DEPARTMENT_MODE[_format] === 'manual') {
      const selected = document.getElementById('pcr-department').value.trim();
      body.department = selected === 'Other' ? document.getElementById('pcr-department-other').value.trim() : selected;
    }

    if (!body.requestedBy) { Utils.showToast('Requested By is required', 'error'); return; }
    if (!party) { Utils.showToast(PARTY_LABEL[_format] + ' is required', 'error'); return; }
    if (!body.items.length) { Utils.showToast('Add at least one item', 'error'); return; }
    const specBad = body.items.find(it => it.error);
    if (specBad) { Utils.showToast((specBad.itemCode || 'A line') + ': ' + specBad.error, 'error'); return; }
    if (_vendors.length && !_matchVendor(party)) {
      const ok = await Utils.showConfirm('"' + party + '" is not in Vendor Details, so the PO raised from this PR will print without the vendor\'s address. Use "Add to Vendor Details" under the vendor box first, or create the PR anyway?', { title: 'Vendor not in Vendor Details', confirmText: 'Create anyway' });
      if (!ok) { _paintPartyHint(); document.getElementById('pcr-party')?.focus(); return; }
    }

    const btn = document.getElementById('pcr-submit-btn');
    btn.disabled = true; btn.textContent = 'Creating…';
    try {
      const result = await Utils.apiFetch('/api/pr-creation', { method: 'POST', body: JSON.stringify(body) });
      await _loadMasters();
      renderPage();
      _showPrCreatedModal(result.prNumber, result.pdfLink);
    } catch (err) {
      Utils.showToast(err.message || 'Failed to create PR', 'error');
      btn.disabled = false; btn.textContent = 'Create Purchase Requisition';
    }
  }

  function _createViewHtml() {
    return '<form id="pcr-form" style="display:flex;flex-direction:column;gap:16px;">'
      + _headerFieldsHtml()
      + '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:4px 2px -4px;">Items</div>'
      + _itemsTableHtml()
      + '<div class="pcr-addrow">'
        + '<button type="button" id="pcr-add-item" style="padding:7px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">+ Add Item</button>'
      + '</div>'
      + '<div class="pcr-total" style="display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">'
        + '<span style="font-size:12.5px;font-weight:700;color:#64748b;">Estimated Total</span>'
        + '<span id="pcr-grand-total" style="font-size:17px;font-weight:800;color:#0f172a;">₹0.00</span>'
      + '</div>'
      + '<button type="submit" id="pcr-submit-btn" style="align-self:flex-start;padding:10px 28px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13.5px;font-weight:700;cursor:pointer;">Create Purchase Requisition</button>'
    + '</form>';
  }

  function _bindCreateView() {
    _bindPartyField();
    _bindAllItemRows();
    document.getElementById('pcr-add-item').addEventListener('click', () => {
      document.getElementById('pcr-items-tbody').insertAdjacentHTML('beforeend', _itemRowHtml());
      _bindItemRow(document.getElementById('pcr-items-tbody').lastElementChild);
    });
    const form = document.getElementById('pcr-form');
    form.addEventListener('submit', _createSubmit);
    form.addEventListener('input', _onFormInput);
    Utils.guardEnterSubmit(form);
    Utils.bindGridArrows(document.getElementById('pcr-items-tbody'), 'pcr-add-item');
    // Bound on every render (the form is rebuilt from scratch each time), so the
    // Department dropdown's "+ Add new department" option keeps working after a
    // format switch or a trip through the Summary tab.
    Utils.bindDeptSelect(document.getElementById('pcr-department'), null, { extra: PR_DEPARTMENT_EXTRAS });
    if (!_mastersLoaded) _loadMasters();
    if (_prefill) _applyPrefill();
  }

  /* ── Opening the form pre-filled from another page (Circle Requirement's
     "Create PR", Order Sheet's "Packing PR"): openWith() sets the format and
     data, the next render fills party, header fields, department and one row
     per item. A row without an item code keeps the caller's hint (e.g.
     "10 X 18G · 120 kg") in Description and in the code box's search, and is
     filled in by itself when the catalog has exactly one match. ────────── */
  let _prefill = null;
  function openWith(p) {
    if (!p || !FORMATS.includes(p.format)) return;
    _prefill = p;
    _view = 'create';
    _format = p.format;
    if ((window.location.hash || '').replace('#', '') === 'pr-creation') renderPage();
    else window.Router.navigate('pr-creation');
  }

  function _applyPrefill() {
    const p = _prefill;
    _prefill = null;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v != null && v !== '') el.value = v; };
    setVal('pcr-party', p.party);
    _paintPartyHint();
    Object.entries(p.header || {}).forEach(([k, v]) => setVal('pcr-' + k, v));
    if (p.department) {
      const sel = document.getElementById('pcr-department');
      if (sel) {
        if (!sel.querySelector('option[value="' + CSS.escape(p.department) + '"]')) sel.insertAdjacentHTML('beforeend', '<option value="' + esc(p.department) + '">' + esc(p.department) + '</option>');
        sel.value = p.department;
      }
    }
    const tbody = document.getElementById('pcr-items-tbody');
    if (!tbody || !Array.isArray(p.items) || !p.items.length) return;
    tbody.innerHTML = '';
    p.items.forEach(it => {
      tbody.insertAdjacentHTML('beforeend', _itemRowHtml());
      const row = tbody.lastElementChild;
      _bindItemRow(row);
      Object.entries(it.fields || {}).forEach(([k, v]) => { const f = row.querySelector('[data-field="' + k + '"]'); if (f) f.value = v; });
      const code = row.querySelector('.pcr-item-code');
      const desc = row.querySelector('.pcr-item-desc');
      if (it.itemCode) { code.value = it.itemCode; return; }
      if (it.hint) {
        desc.innerHTML = '<span style="color:#b45309;">' + esc(it.hint) + '</span><div style="font-size:10.5px;color:#94a3b8;">Item No. chuno</div>';
        code.placeholder = 'search: ' + (it.search || it.hint);
        // One catalog match for the search text → take it.
        if (it.search) {
          fetch('/api/pr-creation/items?format=' + encodeURIComponent(_format) + '&q=' + encodeURIComponent(it.search))
            .then(r => (r.ok ? r.json() : []))
            .then(list => {
              if (Array.isArray(list) && list.length === 1 && !code.value) {
                code.value = list[0].code;
                desc.textContent = list[0].description || '—';
                const size = row.querySelector('.pcr-item-size'); if (size) size.textContent = list[0].size || '—';
                _setBoxSize(row, list[0].boxSize);
                if (_hasBoxSize()) row._bsCat = window.BoxSpec.fromCatalog(list[0].spec || list[0]);
                _setSticker(row, list[0].stickerSize);
              }
            }).catch(() => {});
        }
      }
    });
    _recomputeGrandTotal();
    if (p.note) Utils.showToast(p.note, 'info');
  }

  /* ── PR Summary (in-page tab) — read-only history from the ERP PR Log tab,
     filterable by format/department/party/date range ───────────────────── */
  async function _sumLoad() {
    _sumLoaded = false;
    _sumLoadError = '';
    _sumRenderTable();
    try {
      _sumRows = await Utils.apiFetch('/api/pr-creation/list') || [];
      _sumFetchedAt = Date.now();
    } catch (e) {
      _sumFetchedAt = 0;
      _sumRows = [];
      _sumLoadError = e.message || 'Failed to load PRs';
    }
    _sumLoaded = true;
    _sumRefreshDeptOptions();
    _sumRenderTable();
  }

  function _sumDepartmentOptions() {
    return Array.from(new Set(_sumRows.map(r => r.department).filter(Boolean))).sort();
  }

  function _sumRefreshDeptOptions() {
    const sel = document.getElementById('sum-dept');
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = '<option value="">All Departments</option>' + _sumDepartmentOptions().map(d => '<option value="' + esc(d) + '">' + esc(d) + '</option>').join('');
    if (current || _sumFDept) sel.value = current || _sumFDept;
  }

  // The log keeps the sheet tab name ("PURCHASE REQUISITION(PACKING_BOX)");
  // the filter and labels use the format key (PACKING_BOX).
  function _formatKey(r) {
    if (FORMATS.includes(r.form?.format)) return r.form.format;
    const t = String(r.format || '').toUpperCase();
    return FORMATS.find(f => f !== 'ITEM_CODE' && t.includes(f)) || (t ? 'ITEM_CODE' : '');
  }

  function _sumFilteredRows() {
    return _sumRows.filter(r => {
      if (_sumFFormat && _formatKey(r) !== _sumFFormat) return false;
      if (_sumFDept && r.department !== _sumFDept) return false;
      if (_sumFParty && !(r.party || '').toLowerCase().includes(_sumFParty.toLowerCase())) return false;
      if (_sumFFrom && (r.date || '') < _sumFFrom) return false;
      if (_sumFTo && (r.date || '') > _sumFTo) return false;
      return true;
    });
  }

  function _sumRenderTable() {
    const body = document.getElementById('sum-body');
    const countEl = document.getElementById('sum-count');
    if (!body) return;

    if (!_sumLoaded) {
      Utils.clearPager('pr-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    if (_sumLoadError) {
      Utils.clearPager('pr-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#ef4444;font-size:12.5px;">' + esc(_sumLoadError) + '</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    const rows = _sumFilteredRows();
    if (countEl) countEl.textContent = rows.length + ' of ' + _sumRows.length;
    if (!rows.length) {
      Utils.clearPager('pr-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">' + (_sumRows.length ? 'No PRs match these filters' : 'No PRs created yet') + '</td></tr>';
      return;
    }
    // One page in the DOM at a time; the filters still run over every row.
    Utils.renderPaged({ tbody: body, key: 'pr-list', rows, sig: [_sumFFormat, _sumFDept, _sumFParty, _sumFFrom, _sumFTo], render: (pageRows) => pageRows.map(r => ''
      + '<tr style="border-bottom:1px solid #f1f5f9;">'
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;">' + esc(r.prNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;"><span style="display:inline-flex;padding:2px 8px;border-radius:10px;background:#eff6ff;color:#1d4ed8;font-size:11px;font-weight:600;">' + esc(FORMAT_LABEL[_formatKey(r)] || r.format) + '</span></td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.date) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.party) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.requestedBy) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.form?.orderNo || '') + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.department) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;">' + esc(r.total) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + (r.pdfLink ? '<a href="' + esc(r.pdfLink) + '" target="_blank" rel="noopener" style="color:var(--color-primary);font-weight:600;">View PDF</a>' : '<span style="color:#cbd5e1;">—</span>') + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + _sumStatusPill(r)
          + (r.status === 'Cancelled' || r.status === 'Rejected'
            ? ''
            : '<button type="button" class="pcr-cancel-btn" data-pr="' + esc(r.prNo) + '" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:12.5px;font-weight:600;padding:2px 6px;">Cancel</button>')
          + Utils.ownerDeleteBtn('pcr-delete-btn', 'pr', r.prNo)
          + _pendingWithHtml(r)
        + '</td>'
      + '</tr>').join('') });
  }

  // Approval state — from the approver's email button (/pr-action) or, far
  // more often, from the Stores FMS Google Forms the approvers actually use
  // (see _fmsPrApprovals in server.js). "Approved" is Sajil Sir's YES.
  // "Active" is everything before that: Pending, then "Factory Approved"
  // (Khurshid Alam's YES) and "Manager Approved" (Kanaiyalal's YES) while
  // Sajil Sir's answer is still awaited. Hover the pill for who and when.
  function _sumStatusPill(r) {
    const pill = (label, bg, fg, title) => '<span title="' + esc(title || '') + '" style="display:inline-flex;margin-right:6px;padding:2px 8px;border-radius:10px;background:' + bg + ';color:' + fg + ';font-size:11px;font-weight:600;">' + esc(label) + '</span>';
    const who = r.decidedBy ? 'by ' + r.decidedBy + (r.decidedAt ? ' on ' + r.decidedAt : '') : '';
    const factory = r.factoryBy ? 'Factory Manager ' + r.factoryBy + (r.factoryOn ? ' on ' + r.factoryOn : '') : '';
    const manager = r.managerBy ? 'Manager ' + r.managerBy + (r.managerOn ? ' on ' + r.managerOn : '') : '';
    const trail = [who, factory, manager].filter(Boolean).join('; ');
    if (r.status === 'Cancelled') return pill('Cancelled', '#f1f5f9', '#64748b');
    if (r.status === 'Approved')  return pill('Approved', '#dcfce7', '#15803d', trail);
    if (r.status === 'Rejected')  return pill('Rejected', '#fee2e2', '#b91c1c', trail);
    if (r.stage === 'manager')    return pill('Manager Approved', '#ccfbf1', '#0f766e', trail + ' — Sajil Sir\'s approval pending');
    if (r.stage === 'factory')    return pill('Factory Approved', '#e0f2fe', '#0369a1', trail + ' — Manager and Sajil Sir\'s approval pending');
    return pill('Pending', '#fef3c7', '#b45309');
  }

  // Whose desk the PR is on, from the Stores FMS (see _prPendingWith in
  // server.js) — the step's owner by name, so "Pending" says who to chase.
  function _pendingWithHtml(r) {
    const p = r.fmsPending;
    if (!p || !p.owner) return '';
    return '<div style="margin-top:4px;font-size:11px;color:#b45309;white-space:normal;" title="Stores FMS step: ' + esc(p.label) + '">'
      + 'Pending with <b>' + esc(p.owner) + '</b> <span style="color:#94a3b8;">· ' + esc(p.label) + '</span></div>';
  }

  function _sumBindRowActions() {
    const body = document.getElementById('sum-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    body.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('.pcr-delete-btn');
      if (delBtn) {
        const key = delBtn.dataset.pr;
        if (!(await Utils.ownerDeleteConfirm('PR #' + key))) return;
        try {
          await Utils.apiFetch('/api/pr-creation?prNo=' + encodeURIComponent(key), { method: 'DELETE' });
          Utils.showToast('PR #' + key + ' deleted', 'success');
          await _sumLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to delete', 'error');
        }
        return;
      }
      const cancelBtn = e.target.closest('.pcr-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('PR #' + cancelBtn.dataset.pr + ' will be marked Cancelled and excluded from future PO creation. This can\'t be undone.', { title: 'Cancel PR', confirmText: 'Cancel PR', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/pr-creation/cancel?prNo=' + encodeURIComponent(cancelBtn.dataset.pr), { method: 'PUT' });
          Utils.showToast('PR #' + cancelBtn.dataset.pr + ' cancelled', 'success');
          await _sumLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to cancel', 'error');
        }
      }
    });
  }

  function _sumFilterBarHtml() {
    const formatOptions = '<option value="">All Formats</option>' + FORMATS.map(f => '<option value="' + esc(f) + '">' + esc(FORMAT_LABEL[f]) + '</option>').join('');
    // One-click Diamond (Packing Box) / NR (Packing Sticker), as the two
    // packing PR books are called on the floor.
    const quick = [['', 'All PRs'], ['PACKING_BOX', 'Diamond (Packing Box)'], ['PACKING_STICKER', 'NR (Packing Sticker)']];
    return '<div id="sum-quick" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">' + quick.map(([k, l]) => '<button type="button" data-qf="' + k + '" style="padding:6px 14px;border-radius:999px;font-size:12.5px;font-weight:600;cursor:pointer;border:1.5px solid ' + (_sumFFormat === k ? 'var(--color-primary)' : '#e2e8f0') + ';background:' + (_sumFFormat === k ? 'var(--color-primary)' : '#fff') + ';color:' + (_sumFFormat === k ? '#fff' : '#334155') + ';">' + esc(l) + '</button>').join('') + '</div>'
      + '<div class="pcr-fbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px;">'
      + '<select id="sum-format" style="' + _inputStyle + 'min-width:160px;width:auto;background:#fff;">' + formatOptions + '</select>'
      + '<select id="sum-dept" style="' + _inputStyle + 'min-width:160px;width:auto;background:#fff;"><option value="">All Departments</option></select>'
      + '<input type="text" id="sum-party" placeholder="Search vendor/party…" style="' + _inputStyle + 'min-width:200px;width:auto;flex:1;" />'
      + '<input type="date" id="sum-from" style="' + _inputStyle + 'width:auto;" />'
      + '<span class="pcr-fbar-to" style="color:#94a3b8;font-size:12px;">to</span>'
      + '<input type="date" id="sum-to" style="' + _inputStyle + 'width:auto;" />'
      + '<button type="button" id="sum-clear" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:12.5px;font-weight:600;cursor:pointer;">Clear</button>'
      + '<button type="button" id="sum-refresh" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Refresh</button>'
    + '</div>';
  }

  function _sumBindFilterBar() {
    // Rebuilt on every visit to the tab; the filters are kept, so show them.
    document.getElementById('sum-format').value = _sumFFormat;
    document.getElementById('sum-party').value = _sumFParty;
    document.getElementById('sum-from').value = _sumFFrom;
    document.getElementById('sum-to').value = _sumFTo;
    const paintQuick = () => document.querySelectorAll('#sum-quick [data-qf]').forEach(b => {
      const on = b.dataset.qf === _sumFFormat;
      b.style.background = on ? 'var(--color-primary)' : '#fff';
      b.style.color = on ? '#fff' : '#334155';
      b.style.borderColor = on ? 'var(--color-primary)' : '#e2e8f0';
    });
    document.getElementById('sum-quick')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-qf]');
      if (!b) return;
      _sumFFormat = b.dataset.qf;
      document.getElementById('sum-format').value = _sumFFormat;
      paintQuick(); _sumRenderTable();
    });
    document.getElementById('sum-format').addEventListener('change', (e) => { _sumFFormat = e.target.value; paintQuick(); _sumRenderTable(); });
    document.getElementById('sum-dept').addEventListener('change', (e) => { _sumFDept = e.target.value; _sumRenderTable(); });
    document.getElementById('sum-party').addEventListener('input', (e) => { _sumFParty = e.target.value; _sumRenderTable(); });
    document.getElementById('sum-from').addEventListener('change', (e) => { _sumFFrom = e.target.value; _sumRenderTable(); });
    document.getElementById('sum-to').addEventListener('change', (e) => { _sumFTo = e.target.value; _sumRenderTable(); });
    document.getElementById('sum-clear').addEventListener('click', () => {
      _sumFFormat = ''; _sumFDept = ''; _sumFParty = ''; _sumFFrom = ''; _sumFTo = '';
      document.getElementById('sum-format').value = '';
      document.getElementById('sum-dept').value = '';
      document.getElementById('sum-party').value = '';
      document.getElementById('sum-from').value = '';
      document.getElementById('sum-to').value = '';
      _sumRenderTable();
    });
    document.getElementById('sum-refresh').addEventListener('click', _sumLoad);
    paintQuick();
  }

  function _summaryViewHtml() {
    return '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap;">'
        + '<p style="font-size:12.5px;color:#64748b;margin:0;">Every PR created via the sheet-fill tool, read live from ERP PR Log.</p>'
        + '<span id="sum-count" style="font-size:12px;color:#94a3b8;font-weight:600;"></span>'
      + '</div>'
      + _sumFilterBarHtml()
      + '<div class="pcr-list-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards pcr-list" style="width:100%;border-collapse:collapse;min-width:920px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + ['PR No','Format','Date','Party','Requested By','Order No','Department','Total (INR)','PDF','Actions'].map(h => '<th style="padding:8px 10px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + h + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="sum-body"><tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
      + '</div>';
  }

  /* ── Tabs ───────────────────────────────────────────────────────────── */
  function _tabTab(label, active, extraAttrs) {
    return '<button type="button" ' + extraAttrs + (active ? ' data-active="1"' : '') + ' style="'
      + 'padding:9px 16px;border:none;background:transparent;cursor:pointer;font-size:13px;font-weight:700;'
      + 'color:' + (active ? 'var(--color-primary)' : '#94a3b8') + ';'
      + 'border-bottom:2px solid ' + (active ? 'var(--color-primary)' : 'transparent') + ';margin-bottom:-1px;'
      + '">' + esc(label) + '</button>';
  }

  function _tabsHtml() {
    const formatTabs = FORMATS.map(f => _tabTab(FORMAT_LABEL[f], _view === 'create' && f === _format, 'class="pcr-format-tab" data-format="' + esc(f) + '"')).join('');
    const summaryTab = _tabTab('PR Summary', _view === 'list', 'class="pcr-summary-tab"');
    return '<div class="pcr-tabs" style="display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid #e2e8f0;flex-wrap:wrap;">' + formatTabs + summaryTab + '</div>';
  }

  /* ── Phone layout (< 768px only; desktop untouched). Tabs scroll sideways,
     the header fields share one card in two columns, each item line becomes
     a compact card, PR Summary rows become cards (shared .m-cards). ─────── */
  const MOBILE_CSS = `@media (max-width: 767px) {
    .pcr-page { padding-bottom: 16px !important; }
    .pcr-tabs { flex-wrap: nowrap !important; overflow-x: auto; scrollbar-width: none; gap: 0 !important; border-bottom: none !important; box-shadow: inset 0 -1px 0 var(--border-light); margin-bottom: 14px !important; }
    .pcr-tabs::-webkit-scrollbar { display: none; }
    .pcr-tabs > button { flex-shrink: 0; white-space: nowrap; margin-bottom: 0 !important; padding: 10px 12px !important; }
    .pcr-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; grid-auto-flow: dense; gap: 12px 10px !important; background: var(--surface); border: 1px solid var(--border-light); border-radius: 12px; padding: 14px 12px; }
    .pcr-grid > .pcr-fw { background: transparent !important; border: none !important; border-radius: 0 !important; padding: 0 !important; display: flex; flex-direction: column; justify-content: flex-end; min-width: 0; }
    .pcr-grid > .pcr-wide { grid-column: 1 / -1; }
    .pcr-grid .pcr-fl { font-size: 11.5px !important; font-weight: 600 !important; color: var(--text-secondary) !important; margin-bottom: 5px !important; }
    .pcr-grid input, .pcr-grid select, .pcr-grid #pcr-next-no { min-height: 40px; }
    .pcr-items-wrap { overflow: visible !important; border: none !important; border-radius: 0 !important; }
    table.pcr-items { min-width: 0 !important; display: block; }
    table.pcr-items thead { display: none; }
    table.pcr-items tbody { display: flex; flex-direction: column; gap: 10px; }
    table.pcr-items tr.pcr-item-row { position: relative; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 12px; background: var(--surface); border: 1px solid var(--border-light) !important; border-radius: 12px; }
    table.pcr-items td { display: block; padding: 0 !important; min-width: 0 !important; white-space: normal !important; text-align: left !important; overflow-wrap: anywhere; }
    table.pcr-items td[data-label]::before { content: attr(data-label); display: block; font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 4px; }
    table.pcr-items td.pcr-c-code { grid-column: 1 / -1; padding-right: 46px !important; }
    table.pcr-items td.pcr-c-wide { grid-column: 1 / -1; }
    table.pcr-items td.pcr-item-computed { font-weight: 700; color: var(--text-primary) !important; }
    table.pcr-items td.pcr-c-rm { position: absolute; top: 29px; right: 12px; }
    table.pcr-items .pcr-item-remove { width: 38px; height: 40px; border-radius: 8px !important; background: var(--color-danger-bg) !important; font-size: 20px !important; }
    table.pcr-items input { min-height: 40px; }
    .pcr-addrow > button { width: 100%; min-height: 42px; border-style: dashed !important; }
    .pcr-total { justify-content: space-between !important; }
    #pcr-submit-btn { align-self: stretch !important; min-height: 46px; font-size: 14.5px !important; }
    .pcr-fbar { display: grid !important; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px !important; }
    .pcr-fbar > * { width: 100% !important; min-width: 0 !important; min-height: 40px; }
    .pcr-fbar > #sum-party { grid-column: 1 / -1; order: -1; }
    .pcr-fbar > .pcr-fbar-to { display: none; }
    .pcr-list-wrap { overflow: visible !important; background: var(--surface); }
    table.pcr-list { min-width: 0 !important; }
    table.pcr-list td.m-card-title { font-size: 14.5px !important; gap: 0; }
    table.pcr-list td.m-card-title::before { display: inline !important; content: "PR #" !important; flex: none !important; font-size: inherit !important; font-weight: inherit !important; color: inherit !important; }
    table.pcr-list td.m-card-actions { align-items: center; gap: 6px; }
    table.pcr-list td.m-card-actions button { min-height: 34px; }
  }`;

  /* ── Render ─────────────────────────────────────────────────────────── */
  function renderPage() {
    const el = document.getElementById('main-content');
    if (!el) return;

    const bodyHtml = _view === 'list' ? _summaryViewHtml() : _createViewHtml();
    const maxWidth = _view === 'list' ? '1200px' : '1080px';

    el.innerHTML = '<style>' + MOBILE_CSS + '</style>'
      + '<div class="pcr-page" style="max-width:' + maxWidth + ';margin:0 auto;padding:4px 0 40px;">'
      + '<div style="margin-bottom:14px;">'
        + '<h1 style="font-size:19px;font-weight:700;color:#0f172a;letter-spacing:-0.02em;margin:0;">PR</h1>'
        + '<p style="font-size:12.5px;color:#64748b;margin:3px 0 0;">Fill the store team\'s live PR Google Sheet directly, or browse everything already created. Every PR goes to the approver by email; its decision shows in PR Summary.</p>'
      + '</div>'
      + _tabsHtml()
      + bodyHtml
    + '</div>';

    // Phone: the tab strip scrolls sideways — bring the active tab into view.
    const tabStrip = el.querySelector('.pcr-tabs');
    const activeTab = tabStrip && tabStrip.querySelector('[data-active]');
    if (activeTab && tabStrip.scrollWidth > tabStrip.clientWidth) tabStrip.scrollLeft = activeTab.offsetLeft - tabStrip.offsetLeft - 24;
    document.querySelectorAll('.pcr-format-tab').forEach(btn => {
      btn.addEventListener('click', () => { _view = 'create'; _format = btn.dataset.format; renderPage(); });
    });
    document.querySelector('.pcr-summary-tab')?.addEventListener('click', () => { _view = 'list'; renderPage(); });

    if (_view === 'list') {
      _sumBindFilterBar(); _sumBindRowActions();
      if (_sumLoaded && !_sumLoadError && Date.now() - _sumFetchedAt < LIST_FRESH_MS) { _sumRefreshDeptOptions(); _sumRenderTable(); }
      else _sumLoad();
      return;
    }
    _bindCreateView();
  }

  return {
    render() { renderPage(); },
    openWith,
  };
})();
