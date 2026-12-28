window.Pages = window.Pages || {};

// ── PO Creation ──────────────────────────────────────────────────────────────
// Mirrors the store team's live "PO July 2026" Google Sheet field-for-field —
// the sheet itself is the database (see POST /api/po-creation in server.js).
// Three formats, each its own template tab in that sheet: PurchaseOrder / ENR PO
// / Diamond PO. Submitting fills the matching tab, exports it as a PDF (saved
// to Drive), and logs it — the "PO List" tab (in-page, alongside the 3 format
// tabs) shows that created-PO history with filters.
window.Pages['po-creation'] = (() => {
  const FORMATS = ['PurchaseOrder', 'ENR PO', 'Diamond PO', 'Service PO'];
  const FORMAT_LABEL = { PurchaseOrder: 'Purchase Order', 'ENR PO': 'ENR PO', 'Diamond PO': 'Diamond PO', 'Service PO': 'Service PO' };
  const PARTY_LABEL  = { PurchaseOrder: 'Customer Name', 'ENR PO': 'Vendor', 'Diamond PO': 'Vendor', 'Service PO': 'Vendor' };
  const ITEM_CODE_LABEL = { PurchaseOrder: 'Item Code', 'ENR PO': 'Item #', 'Diamond PO': 'Item #', 'Service PO': 'Service Description' };

  // Service PO is the one fully manual format: services aren't raised through a
  // PR and have no ITEM_CODES catalog entry, so its first column is free text
  // typed by hand rather than a code picked off a typeahead — which is also why
  // it's the only format that still offers "+ Add Item" (the others get their
  // lines from the PR they're raised against). Everything below keyed off this
  // list rather than a hardcoded === 'Service PO' scattered through the file.
  const MANUAL_FORMATS = ['Service PO'];
  const SHIP_TO_FORMATS = ['PurchaseOrder', 'Service PO'];
  const EXTRA_FORMATS = ['PurchaseOrder', 'Service PO'];   // Terms & Conditions + Comments
  const TEST_CERT_FORMATS = ['PurchaseOrder'];             // goods-only — a service has nothing to certify
  // Which item field is the line's identity, i.e. what the first column holds
  // and what a row must have filled in to count as a real line.
  const ITEM_KEY_FIELD = { PurchaseOrder: 'itemCode', 'ENR PO': 'itemCode', 'Diamond PO': 'itemCode', 'Service PO': 'description' };

  function _isManual() { return MANUAL_FORMATS.includes(_format); }
  // Diamond PO box lines can carry a hand-typed box spec (box-spec.js); its
  // inputs replace the Description / Size preview cells.
  function _isBox() { return _format === 'Diamond PO'; }
  function _boxCells(row) { return { desc: row.querySelector('.poc-item-desc'), size: row.querySelector('.poc-item-size') }; }

  // Departments are the app-wide master list (Utils' shared cache, primed from
  // /api/po-creation/masters and served by GET /api/departments) — the same one
  // Users, Daily Task, IMS Inward/Outward and PR Creation use. This page used to
  // keep its own copy of the sheet's Vendor Details!N3:N31 dropdown, which spelt
  // the same shop floors differently from every other form.

  // Manual columns per format, in on-sheet order — everything else (description,
  // size, amount/total) is computed by the sheet's own formulas once Item Code
  // is filled in, so those are shown read-only and never sent to the server.
  const ITEM_FIELDS = {
    PurchaseOrder: [
      { key: 'hsnCode',   label: 'HSN Code' },
      { key: 'uom',       label: 'UOM' },
      { key: 'qty',       label: 'Qty', numeric: true },
      { key: 'unitPrice', label: 'Unit Price (INR)', numeric: true },
      { key: 'gst',       label: 'GST %', numeric: true },
    ],
    'ENR PO': [
      { key: 'customerCodeRef', label: 'Customer Code/Ref.' },
      { key: 'barcode',         label: 'Barcode' },
      { key: 'stickerQty',      label: 'Sticker Qty (Nos.)', numeric: true },
      { key: 'rate',            label: 'Rate (INR)', numeric: true },
      { key: 'taxPercent',      label: 'Tax %', numeric: true },
    ],
    'Diamond PO': [
      { key: 'boxQty',    label: 'Box Qty (Nos.)', numeric: true },
      { key: 'boxRate',   label: 'Box Rate (INR)', numeric: true },
      { key: 'plateQty',  label: 'Plate Qty (Nos.)', numeric: true },
      { key: 'plateRate', label: 'Plate Rate (INR)', numeric: true },
    ],
    // Same D:H column set as PurchaseOrder, minus HSN (a service carries a
    // SAC code in column C instead) — Size is typed here rather than looked
    // up, since there's no catalog behind a service line. Amount is the
    // sheet's own qty x unit price formula, like the goods formats.
    'Service PO': [
      { key: 'sacCode',   label: 'SAC Code' },
      { key: 'size',      label: 'Size' },
      { key: 'uom',       label: 'UOM' },
      { key: 'qty',       label: 'Qty', numeric: true },
      { key: 'unitPrice', label: 'Unit Price (INR)', numeric: true },
      { key: 'gst',       label: 'GST %', numeric: true },
    ],
  };

  // Read-only, live-computed columns — same math the sheet's own formulas do,
  // shown here purely as a preview (the sheet recomputes these itself; these
  // values are never sent to the server).
  const ITEM_COMPUTED = {
    PurchaseOrder: [
      // editable: the store team often has only the line's total — an
      // Aluminium Circle vendor quotes the amount, not a per-kg rate ("PO me
      // abhi bhi amount edit nahi ho pa rahi he"). Typing it back-fills Unit
      // Price = Amount ÷ Qty; the sheet itself only has Qty and Unit Price
      // columns (its own Amount is a formula), so Unit Price is what's sent.
      { key: 'amount',        label: 'Amount (INR)',         compute: v => _num(v.qty) * _num(v.unitPrice), editable: true },
      { key: 'amountWithTax', label: 'Amount w/ Tax (INR)',   compute: v => { const a = _num(v.qty) * _num(v.unitPrice); return a + a * _num(v.gst) / 100; } },
    ],
    'ENR PO': [
      { key: 'total', label: 'Total Amount (INR)', compute: v => { const b = _num(v.stickerQty) * _num(v.rate); return b + b * _num(v.taxPercent) / 100; } },
    ],
    'Diamond PO': [
      { key: 'total', label: 'Total (INR)', compute: v => _num(v.boxQty) * _num(v.boxRate) + _num(v.plateQty) * _num(v.plateRate) },
    ],
    'Service PO': [
      { key: 'amount',        label: 'Amount (INR)',         compute: v => _num(v.qty) * _num(v.unitPrice) },
      { key: 'amountWithTax', label: 'Amount w/ Tax (INR)',   compute: v => { const a = _num(v.qty) * _num(v.unitPrice); return a + a * _num(v.gst) / 100; } },
    ],
  };

  // Financial fields below the item table that feed the sheet's own Total
  // formula — always sent (defaulting to 0) so a previous PO's numbers can
  // never bleed into a new one.
  const SUMMARY_FIELDS = {
    PurchaseOrder: [
      { key: 'freightCharges', label: 'Freight Charges' },
      { key: 'packingCharges', label: 'Packing Charges' },
      { key: 'discount',       label: 'Discount' },
    ],
    'ENR PO': [
      { key: 'shipping',        label: 'Shipping' },
      { key: 'other',           label: 'Other' },
      { key: 'discountPercent', label: 'Discount %' },
    ],
    'Diamond PO': [
      { key: 'gstPercent',      label: 'GST %' },
      { key: 'shipping',        label: 'Shipping' },
      { key: 'other',           label: 'Other' },
      { key: 'discountPercent', label: 'Discount %' },
    ],
    // Freight/Packing don't apply to a service — their cells still exist on the
    // tab (and the server zeroes them on every submit so nothing bleeds through)
    // but there's no reason to show them here.
    'Service PO': [
      { key: 'discount', label: 'Discount' },
    ],
  };

  // Maps a PR Creation tab name (returned as prTabName by /pending-prs) to the
  // PO format it corresponds to, and maps that PR format's own item fields
  // onto this PO format's item fields — lets picking a pending PR carry its
  // items over, not just its header fields. ALU has no clean PO analog, so it
  // falls back to PurchaseOrder.
  const PR_TAB_TO_PO_FORMAT = {
    'Purchase Requisition': 'PurchaseOrder',
    'PURCHASE REQUISITION(PACKING_STICKER)': 'ENR PO',
    'PURCHASE REQUISITION(PACKING_BOX)': 'Diamond PO',
    'purchase_requisition(ALU)': 'PurchaseOrder',
  };
  const PR_ITEM_MAPPERS = {
    'Purchase Requisition': it => ({ itemCode: it.itemCode || '', hsnCode: '', uom: it.uom || '', qty: it.qtyRequired || '', unitPrice: it.lastUnitPrice || '', gst: it.tax || '' }),
    'PURCHASE REQUISITION(PACKING_STICKER)': it => ({ itemCode: it.itemCode || '', customerCodeRef: '', barcode: '', stickerQty: it.stickerQty || '', rate: it.rate || '', taxPercent: '' }),
    // A PR line typed with a manual box spec brings that spec along.
    'PURCHASE REQUISITION(PACKING_BOX)': it => ({ itemCode: it.itemCode || '', boxQty: it.boxQty || '', boxRate: it.boxRate || '', plateQty: it.plateQty || '', plateRate: it.plateRate || '',
      ...(it.manual ? { manual: true, ...Object.fromEntries(window.BoxSpec.FIELDS.map(f => [f, it[f] || ''])) } : {}) }),
    // ALU PRs are raised before a vendor has quoted anything, so the requester
    // routinely leaves Rate as a literal "-" placeholder (confirmed on the live
    // sheet — every ALU PR item logged has rate:"-"). Passed through as-is,
    // that "-" landed in the PO's Unit Price input looking pre-filled/stuck —
    // "PO section me quantity to change ho pa rahi he but rate ke option me
    // editing nahi ho pa rahi he" (Aluminium Circle PO, via WhatsApp). Treat
    // it the same as blank so the field starts empty, ready for the vendor's
    // actual PO-time price.
    'purchase_requisition(ALU)': it => ({ itemCode: it.itemCode || '', hsnCode: '', uom: it.uom || '', qty: it.qtyRequired || '', unitPrice: String(it.rate || '').trim() === '-' ? '' : (it.rate || ''), gst: it.tax || '' }),
  };

  // Item fields that stay editable once a PR has been applied to the form —
  // either because PR_ITEM_MAPPERS never fills them from the PR (hardcoded
  // to '' — there's no PR-side source for them; ENR's customer code/barcode
  // are auto-filled off the item master instead, see _applyItemFill, and
  // stay editable for the ~1/3 of stickers the master has no code for), or
  // because price genuinely needs to move at PO time (a vendor's actual
  // quoted price at PO stage routinely differs from the PR's own estimate).
  // Quantity does too ("PO me PR no. dalte hi pure PR ke items aate hai...
  // quantity editing ka option bhi nahi aa raha hai") — a
  // single PR's items can be split across more than one vendor's PO, each
  // getting less than the PR's own qty, or a vendor simply confirms a
  // different quantity at PO time than the PR estimated. Item Code stays
  // locked — that one is meant to track back to exactly what the PR
  // approved; everything else the PR filled locks the same way as before.
  // GST too (Khurshid, 2 Dec 2026, PO505: "PO me GST edit karne ka option
  // nahi hai — item pehli baar buy kiya, PR banate samay GST nahi dala tha"):
  // a first-time item's PR often has no tax, and the rate is only known once
  // the vendor quotes — ENR PO's Tax % was already editable for this reason.
  const PO_ONLY_ITEM_FIELDS = {
    PurchaseOrder: ['hsnCode', 'unitPrice', 'qty', 'gst'],
    'ENR PO': ['customerCodeRef', 'barcode', 'taxPercent', 'rate', 'stickerQty'],
    'Diamond PO': ['boxRate', 'plateRate', 'boxQty', 'plateQty'],
  };
  const READONLY_FIELD_STYLE = 'background:#f8fafc;color:#64748b;cursor:not-allowed;';

  /* ── state ──────────────────────────────────────────────────── */
  let _view = 'create'; // 'create' | 'list'
  let _format = 'PurchaseOrder';
  let _mastersLoaded = false;
  let _vendors = [];
  let _shipToLocations = [];
  let _nextPoNumber = null;
  // When the pending-PR list was last fetched. The page module lives for the
  // whole SPA session, so a once-only load went stale the moment someone
  // raised a PR after PO Creation was first opened — "PR231 approved ho gaya
  // but PO me PR No. dalne par kuch nahi aa raha". Every visit and every
  // focus of the P.R. NO field re-fetches once this is older than
  // PENDING_PRS_MAX_AGE_MS; the current list stays usable meanwhile.
  let _pendingPrsAt = 0;
  const PENDING_PRS_MAX_AGE_MS = 20000;
  let _pendingPrs = []; // PRs (from the PR Creation sheet) not yet used on any PO
  let _pendingPrToApply = null; // set when a PR selection also needs a format switch + re-render first
  // PRs applied to the form so far ("PO mai multipal PR select kr sake") —
  // one PO can now carry more than one PR's items, as long as every PR
  // shares the same party/vendor (a PO still goes to exactly one vendor) and
  // PO format. Each entry is the full pending-PR object from _pendingPrs.
  let _appliedPrs = [];

  // PO List (in-page tab) state — read-only history from the ERP PO Log tab.
  let _polRows = [];
  let _polLoaded = false;
  let _polLoadError = '';
  // When the list was last fetched. Opening the List tab used to re-read the
  // whole PO log sheet (+ GRN log + FMS sheet) on every click; now it reuses a
  // fetch younger than LIST_FRESH_MS unless a PO was submitted meanwhile.
  let _polFetchedAt = 0;
  const LIST_FRESH_MS = 60 * 1000;
  let _polFFormat = '';
  let _polFDept = '';
  let _polFParty = '';
  let _polFFrom = '';
  let _polFTo = '';

  function _today() { return Utils.todayISO(); }
  const esc = Utils.esc;
  function _num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function _fmtMoney(n) { return (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  /* ── Helpers (styled like the PR Form tab, for a consistent look) ─────── */
  function _fieldWrap(label, innerHtml, extra, cls) {
    return '<div class="poc-fw' + (cls ? ' ' + cls : '') + '" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;' + (extra || '') + '">'
      + '<div class="poc-fl" style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:8px;">' + esc(label) + '</div>'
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
  function _textareaField(id, label, opts) {
    opts = opts || {};
    return _fieldWrap(label, '<textarea id="' + id + '" rows="' + (opts.rows || 3) + '" placeholder="' + esc(opts.placeholder || '') + '" style="' + _inputStyle + 'resize:vertical;font-family:inherit;">' + esc(opts.value || '') + '</textarea>');
  }
  function _selectField(id, label, options) {
    return _fieldWrap(label, '<select id="' + id + '" style="' + _inputStyle + 'background:#fff;">' + options.map(o => '<option value="' + esc(o) + '">' + (o || 'Select…') + '</option>').join('') + '</select>');
  }

  /* ── Masters (vendors / ship-to / departments / next PO number) ───────── */
  async function _loadMasters(attempt) {
    attempt = attempt || 0;
    try {
      const data = await Utils.apiFetch('/api/po-creation/masters');
      if (!data) return;
      _vendors = data.vendors || [];
      _shipToLocations = data.shipToLocations || [];
      Utils.setDepartments(data.departments || []);
      _nextPoNumber = data.nextPoNumber;
      _mastersLoaded = true;
      const el = document.getElementById('poc-next-no');
      if (el) el.textContent = _nextPoNumber != null ? _nextPoNumber : '—';
      // Options render before this fetch resolves (shows "Loading…") — patch
      // selects in place so an in-progress fill on other fields isn't wiped out.
      const shipToSel = document.getElementById('poc-ship-to');
      if (shipToSel && _shipToLocations.length) {
        shipToSel.innerHTML = _shipToLocations.map(s => '<option value="' + esc(s) + '"' + (s.includes('(Factory)') ? ' selected' : '') + '>' + esc(s) + '</option>').join('');
      }
      const deptSel = document.getElementById('poc-department');
      if (deptSel) {
        Utils.fillDeptSelect(deptSel);
        Utils.bindDeptSelect(deptSel);
      }
    } catch (e) {
      // A failed fetch used to strand P.O. NO / Ship To on "Loading…" for
      // good (the sheet-side read quota can be exhausted for a minute at a
      // time) — retry a couple of times, then offer a click-to-retry.
      if (attempt < 2) { setTimeout(() => _loadMasters(attempt + 1), (attempt + 1) * 5000); return; }
      Utils.showToast(e.message || 'Failed to load PO masters', 'error');
      const el = document.getElementById('poc-next-no');
      if (el) {
        el.textContent = 'Couldn\'t load — click to retry';
        el.style.cursor = 'pointer';
        el.onclick = () => { el.onclick = null; el.style.cursor = ''; el.textContent = 'Loading…'; _loadMasters(); };
      }
    }
  }

  let _pendingPrsInFlight = null;
  function _loadPendingPrs(force) {
    if (_pendingPrsInFlight) return _pendingPrsInFlight;
    if (!force && (Date.now() - _pendingPrsAt) < PENDING_PRS_MAX_AGE_MS) return Promise.resolve();
    _pendingPrsInFlight = (async () => {
      try {
        _pendingPrs = await Utils.apiFetch('/api/po-creation/pending-prs') || [];
        _pendingPrsAt = Date.now();
      } catch (e) {
        Utils.showToast(e.message || 'Failed to load pending PRs', 'error');
      } finally {
        _pendingPrsInFlight = null;
      }
    })();
    return _pendingPrsInFlight;
  }

  /* ── P.R. NO — chip box + suggestion dropdown of pending PRs (raised via PR
     Creation, not yet used on any PO); picking one adds it as a chip and
     carries its items onto the form. More than one PR can be picked onto the
     same PO ("PO mai multipal PR select kr sake") as long as they share the
     same party/vendor and PO format — a PO still goes to exactly one vendor,
     so once the first PR is picked the dropdown only offers PRs matching it.
     Removing a chip drops that PR's rows back out of the item table. ─────── */
  function _prNoField() {
    return _fieldWrap('P.R. NO', ''
      + '<div id="poc-prno-box" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-height:38px;box-sizing:border-box;padding:5px 8px;border:1.5px solid #e2e8f0;border-radius:8px;background:#fff;cursor:text;">'
      + '<input type="text" id="poc-pr-no" autocomplete="off" placeholder="Pick pending PR(s) — required" style="flex:1;min-width:140px;border:none;outline:none;font-size:12.5px;background:transparent;color:#1e293b;" />'
      + '</div>'
      + '<div id="poc-prno-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>', '', 'poc-wide');
  }

  function _prNoChipHtml(pr) {
    return '<span class="poc-prno-chip" data-pr="' + esc(pr.prNo) + '" style="display:inline-flex;align-items:center;gap:5px;background:#eef4fc;color:#2a78d6;font-size:12px;font-weight:600;padding:3px 6px 3px 10px;border-radius:999px;">'
      + '#' + esc(pr.prNo) + '<button type="button" class="poc-prno-chip-x" style="border:none;background:transparent;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;">×</button></span>';
  }

  function _bindPrNoField() {
    const box = document.getElementById('poc-prno-box');
    const input = document.getElementById('poc-pr-no');
    const dd = document.getElementById('poc-prno-dd');
    if (!box || !input || !dd) return;
    const picked = () => new Set(_appliedPrs.map(p => String(p.prNo).toLowerCase()));
    // Once at least one PR is on the form, only its own party+PR-tab match —
    // a second vendor's PR (or one that would switch the PO format) simply
    // isn't offered, rather than letting a mismatched pick get rejected after
    // the fact.
    const eligible = () => {
      const already = picked();
      let list = _pendingPrs.filter(p => !already.has(String(p.prNo).toLowerCase()));
      // Only this PO format's own PRs: Diamond PO ← Packing Box PRs, ENR PO ←
      // Packing Sticker PRs, PurchaseOrder ← Purchase Requisition / ALU
      // ("Diamond pe click karein to sirf Diamond ke PR").
      list = list.filter(p => (PR_TAB_TO_PO_FORMAT[p.prTabName] || 'PurchaseOrder') === _format);
      if (_appliedPrs.length) {
        const first = _appliedPrs[0];
        const norm = s => String(s || '').replace(/[\s ​]+/g, ' ').trim().toLowerCase();
        list = list.filter(p => norm(p.party) === norm(first.party) && p.prTabName === first.prTabName);
      }
      return list;
    };
    const showMatches = () => {
      const q = input.value.trim().toLowerCase();
      const matches = (q
        ? eligible().filter(p => String(p.prNo).toLowerCase().includes(q) || (p.party || '').toLowerCase().includes(q))
        : eligible()).slice(0, 30);
      if (!matches.length) { dd.style.display = 'none'; return; }
      // partiallyOrdered: this PR already has an earlier PO against it but
      // isn't fully ordered yet — its items can be split across more than
      // one vendor's PO, so it stays offered here too ("PO me PR no. dalte
      // hi pure PR ke items aate hai... ek hi sath koi b party ka maal
      // nahi aata"). Flagged so it doesn't look like an untouched PR.
      dd.innerHTML = matches.map(p => '<div class="poc-prno-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-pr="' + esc(p.prNo) + '">'
        + '<b>#' + esc(p.prNo) + '</b> — ' + esc(p.party) + (p.department ? ' <span style="color:#94a3b8;">(' + esc(p.department) + ')</span>' : '')
        + (p.partiallyOrdered ? ' <span style="color:#b45309;font-weight:600;">· part ordered</span>' : '') + '</div>').join('');
      const rect = box.getBoundingClientRect();
      dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = Math.max(rect.width, 260) + 'px';
      dd.style.display = 'block';
    };
    input.addEventListener('input', showMatches);
    // Focus re-fetches a list older than PENDING_PRS_MAX_AGE_MS, then redraws
    // the dropdown so a PR raised while this page sat open turns up too.
    input.addEventListener('focus', () => {
      showMatches();
      _loadPendingPrs().then(() => { if (document.activeElement === input) showMatches(); });
    });
    box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.poc-prno-opt');
      if (!opt) return;
      dd.style.display = 'none';
      const pr = _pendingPrs.find(p => String(p.prNo) === opt.dataset.pr);
      if (pr) { _applyPendingPr(pr); input.value = ''; showMatches(); }
    });
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('.poc-prno-chip-x');
      if (!btn) return;
      const prNo = btn.closest('.poc-prno-chip').dataset.pr;
      const pr = _appliedPrs.find(p => String(p.prNo) === prNo);
      if (pr) _removeAppliedPr(pr);
    });
    document.addEventListener('click', (e) => { if (!box.contains(e.target) && e.target !== dd) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Applying a picked pending PR — prefills Party/Department, carries the
     PR's own items over (mapped field-for-field), and switches format first
     if the PR's format doesn't match the one currently open. Everything
     stays a prefill: every field (including P.R. NO itself) is still freely
     editable afterward, nothing gets locked. ──────────────────────────────── */
  function _applyPendingPr(pr) {
    const targetFormat = PR_TAB_TO_PO_FORMAT[pr.prTabName] || _format;
    _appliedPrs.push(pr);
    if (targetFormat !== _format) {
      _format = targetFormat;
      _pendingPrToApply = pr;
      renderPage(); // _fillPrIntoForm + chip redraw run after the new format's DOM exists
    } else {
      _fillPrIntoForm(pr);
      _renderPrChip(pr);
    }
  }

  // The picked PRs' order numbers, shown on the form and sent with the PO.
  function _appliedOrderNo() {
    return [...new Set(_appliedPrs.map(p => String(p.orderNo || '').trim()).filter(Boolean))].join(', ');
  }
  function _syncOrderNo() {
    const el = document.getElementById('poc-order-no');
    if (el) el.textContent = _appliedOrderNo() || '—';
  }

  function _renderPrChip(pr) {
    const input = document.getElementById('poc-pr-no');
    if (input) input.insertAdjacentHTML('beforebegin', _prNoChipHtml(pr));
    _syncOrderNo();
  }

  // Drops a picked PR back off the form: removes its chip, its rows from the
  // item table, and — once no PR is left applied — unlocks Party/Department
  // so the form goes back to being a fully manual PO.
  function _removeAppliedPr(pr) {
    _appliedPrs = _appliedPrs.filter(p => String(p.prNo) !== String(pr.prNo));
    document.querySelector('.poc-prno-chip[data-pr="' + CSS.escape(String(pr.prNo)) + '"]')?.remove();
    _syncOrderNo();
    document.querySelectorAll('#poc-items-tbody .poc-item-row[data-pr-no="' + CSS.escape(String(pr.prNo)) + '"]').forEach(row => row.remove());
    if (!_appliedPrs.length) {
      const partyInput = document.getElementById('poc-party');
      if (partyInput) { partyInput.readOnly = false; partyInput.style.cssText = _inputStyle; }
      const deptSel = document.getElementById('poc-department');
      if (deptSel) { deptSel.disabled = false; deptSel.style.cssText = _inputStyle; }
      // No PR left, and its rows just came out — leave the table in the same
      // one-blank-row state a fresh page load starts in, not empty.
      const tbody = document.getElementById('poc-items-tbody');
      if (tbody && !tbody.children.length) {
        tbody.insertAdjacentHTML('beforeend', _itemRowHtml());
        _bindItemRow(tbody.lastElementChild);
      }
    }
    _recomputeGrandTotal();
  }

  // Once a pending PR is actually applied, the Basic Detail + Item List
  // fields it supplied become non-editable — only fields the PR has no
  // analog for (PO_ONLY_ITEM_FIELDS, plus everything outside Party/
  // Department/Items) stay editable. A manually-created PO (no PR ever
  // applied) is completely unaffected.
  // Fills in one PR's Party/Department (idempotent — every applied PR shares
  // them, see the eligible() filter above) and APPENDS its items to whatever
  // is already on the table, tagging each new row with data-pr-no so
  // _removeAppliedPr can pull exactly this PR's rows back out later.
  function _fillPrIntoForm(pr) {
    const partyInput = document.getElementById('poc-party');
    if (partyInput && pr.party) {
      const hit = _matchVendor(pr.party) || _uniqueNearVendor(pr.party);
      partyInput.value = hit || pr.party;
      // Locked to the PR's party only once it is a name the template can find;
      // otherwise left open so the right Vendor Details name can be picked.
      if (hit) { partyInput.readOnly = true; partyInput.style.cssText += READONLY_FIELD_STYLE; }
      _paintPartyHint();
    }
    const deptSel = document.getElementById('poc-department');
    if (deptSel && pr.department) {
      if (!deptSel.querySelector('option[value="' + CSS.escape(pr.department) + '"]')) {
        deptSel.insertAdjacentHTML('beforeend', '<option value="' + esc(pr.department) + '">' + esc(pr.department) + '</option>');
      }
      deptSel.value = pr.department;
      deptSel.disabled = true;
      deptSel.style.cssText += READONLY_FIELD_STYLE;
    }

    const mapper = PR_ITEM_MAPPERS[pr.prTabName];
    const tbody = document.getElementById('poc-items-tbody');
    if (!mapper || !tbody || !Array.isArray(pr.items) || !pr.items.length) return;
    const poOnlyFields = PO_ONLY_ITEM_FIELDS[_format] || [];
    // The very first PR applied to an untouched, still-empty table replaces
    // the one blank starter row rather than leaving it dangling above the
    // PR's own items.
    if (tbody.children.length === 1 && !tbody.children[0].querySelector('.poc-item-code')?.value) tbody.innerHTML = '';
    pr.items.forEach(it => {
      tbody.insertAdjacentHTML('beforeend', _itemRowHtml());
      const row = tbody.lastElementChild;
      row.dataset.prNo = pr.prNo;
      _bindItemRow(row);
      const mapped = mapper(it);
      const codeInput = row.querySelector('.poc-item-code');
      if (codeInput) { codeInput.value = mapped.itemCode || ''; codeInput.readOnly = true; codeInput.style.cssText += READONLY_FIELD_STYLE; }
      // The PR's own manual box spec — shown as inputs, still editable here.
      if (mapped.manual && _isBox()) window.BoxSpec.paint(row, _boxCells(row), true, mapped);
      Object.entries(mapped).forEach(([field, val]) => {
        if (field === 'itemCode' || field === 'manual' || window.BoxSpec.FIELDS.includes(field)) return;
        const fieldInput = row.querySelector('[data-field="' + field + '"]');
        if (!fieldInput) return;
        fieldInput.value = val;
        if (!poOnlyFields.includes(field)) { fieldInput.readOnly = true; fieldInput.style.cssText += READONLY_FIELD_STYLE; }
      });
      // After the PR's own values are in (customer code/barcode arrive as ''
      // — the PR has no source for them) so the item master's fill lands on
      // top, never underneath a blank written later.
      _resolveItemPreview(row, mapped.itemCode);
      _recomputeRow(row);
    });
    _recomputeGrandTotal();
  }

  /* ── Party ↔ Vendor Details. The PO template prints the address with an
     exact VLOOKUP into Vendor Details, so a party spelt even slightly
     differently prints with no address. The PR's party comes from the PR
     sheet's own vendor list (other spellings: "AMIGO TREDERS" for "AMIGO
     TRADERS", "RUSHABH SALES" for "RUSHABH SALES,"), so it is matched to the
     Vendor Details spelling here, and anything that still doesn't match is
     flagged with the nearest names to pick from. ────────────────────────── */
  const _vendorClean = (s) => String(s || '').replace(/[\s\u00a0\u200b]+/g, ' ').trim().toLowerCase();
  // Same key as server.js _partyKey.
  const _vendorKey = (s) => _vendorClean(s).replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
  function _matchVendor(name) {
    const c = _vendorClean(name), k = _vendorKey(name);
    if (!c) return '';
    return _vendors.find(v => _vendorClean(v) === c) || (k && _vendors.find(v => _vendorKey(v) === k)) || '';
  }
  function _editDistance(a, b) {
    if (Math.abs(a.length - b.length) > 8) return 99;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  // The PR's short spelling of exactly one Vendor Details name ("ANAYRA WATER
  // SOLUTION" → "ANAYRA WATER SOLUTIONS"). Same rule as server.js
  // _resolvePoVendorName's fallback.
  function _uniqueNearVendor(name) {
    const k = _vendorKey(name);
    const near = [...new Set(_vendors.map(_vendorKey).filter(v => v && (v.startsWith(k) || k.startsWith(v)) && Math.min(v.length, k.length) >= 8))];
    return near.length === 1 ? _vendors.find(v => _vendorKey(v) === near[0]) : '';
  }
  function _vendorSuggestions(name) {
    const k = _vendorKey(name);
    if (k.length < 3) return [];
    return _vendors
      .map(v => {
        const vk = _vendorKey(v);
        const d = (vk.startsWith(k) || k.startsWith(vk)) && Math.min(vk.length, k.length) >= 5 ? 1 : _editDistance(k, vk);
        return { v, d };
      })
      .filter(x => x.d <= Math.max(2, Math.floor(k.length * 0.3)))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .map(x => x.v);
  }
  // The hint under the party box: nothing when the name is in Vendor
  // Details, otherwise a warning plus click-to-use suggestions.
  function _paintPartyHint() {
    const input = document.getElementById('poc-party');
    const hint = document.getElementById('poc-party-hint');
    if (!input || !hint) return;
    const val = input.value.trim();
    if (!val || !_vendors.length || _matchVendor(val)) { hint.innerHTML = ''; hint.hidden = true; return; }
    const sugg = _vendorSuggestions(val);
    hint.hidden = false;
    hint.innerHTML = '<b>Not in Vendor Details</b> — the PO will print without an address.'
      + (sugg.length ? ' Did you mean: ' + sugg.map(v => '<button type="button" class="poc-party-sugg" data-v="' + esc(v) + '">' + esc(v) + '</button>').join(' ') : ' Pick a listed name, or add it:')
      // A PR's vendor missing from the PO list — fill its details into the
      // vendor master right here, then this PO prints the address.
      + ' <button type="button" class="poc-party-add" style="background:#2563eb;color:#fff;border:none;border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:700;cursor:pointer;">Add "' + esc(val) + '" to Vendor Details</button>';
  }

  /* ── Party (customer/vendor) typeahead — plain text input + filtered list,
     same pattern as the PR Form's vendor search box ─────────────────────── */
  function _partyField() {
    return _fieldWrap(PARTY_LABEL[_format], ''
      + '<input type="text" id="poc-party" autocomplete="off" placeholder="Type to search…" aria-describedby="poc-party-hint" style="' + _inputStyle + '" />'
      + '<div id="poc-party-hint" class="poc-party-hint" role="status" hidden></div>'
      + '<div id="poc-party-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>', '', 'poc-wide');
  }

  function _bindPartyField() {
    const input = document.getElementById('poc-party');
    const dd = document.getElementById('poc-party-dd');
    if (!input || !dd) return;
    const showMatches = () => {
      const q = input.value.trim().toLowerCase();
      const matches = (q ? _vendors.filter(v => v.toLowerCase().includes(q)) : _vendors).slice(0, 30);
      if (!matches.length) { dd.style.display = 'none'; return; }
      dd.innerHTML = matches.map(v => '<div class="poc-party-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-v="' + esc(v) + '">' + esc(v) + '</div>').join('');
      const rect = input.getBoundingClientRect();
      dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = rect.width + 'px';
      dd.style.display = 'block';
    };
    input.addEventListener('input', showMatches);
    input.addEventListener('focus', showMatches);
    input.addEventListener('blur', () => {
      // A typed name that is in Vendor Details takes its exact spelling.
      const hit = _matchVendor(input.value);
      if (hit && !input.readOnly) input.value = hit;
      _paintPartyHint();
    });
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.poc-party-opt');
      if (!opt) return;
      input.value = opt.dataset.v;
      dd.style.display = 'none';
      _paintPartyHint();
    });
    document.getElementById('poc-party-hint')?.addEventListener('click', (e) => {
      if (e.target.closest('.poc-party-add')) {
        window.VendorDetails.open(input.value, {
          onSaved: (saved) => {
            if (!_vendors.some(v => _vendorKey(v) === _vendorKey(saved))) _vendors.push(saved);
            // The PO sends the PR's spelling; the server maps it to this row.
            if (!input.readOnly) input.value = saved;
            _paintPartyHint();
          },
        });
        return;
      }
      const b = e.target.closest('.poc-party-sugg');
      if (!b) return;
      input.value = b.dataset.v;
      _paintPartyHint();
    });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  // Looks up an exact item code and fills that row's Description/Size preview
  // cells — shared by the item-code input's blur handler (manual typing) and
  // _fillPrIntoForm (programmatic prefill from a picked PR), since setting
  // .value in JS doesn't fire the input events the dropdown/blur flow relies on.
  async function _resolveItemPreview(row, code) {
    const q = String(code || '').trim();
    if (!q) return;
    const previewDesc = row.querySelector('.poc-item-desc');
    const previewSize = row.querySelector('.poc-item-size');
    if (!previewDesc || !previewSize) return;
    try {
      const res = await fetch('/api/po-creation/items?format=' + encodeURIComponent(_format) + '&q=' + encodeURIComponent(q));
      if (!res.ok) return;
      const matches = await res.json();
      // Spaces don't count ("ALC - 10.0/1.219 - s" = "ALC-10.0/1.219-s"), and
      // the input then takes the catalog's own spelling so the PO saves it.
      const tight = (x) => String(x || '').toLowerCase().replace(/\s+/g, '');
      const exact = matches.find(m => m.code.toLowerCase() === q.toLowerCase()) || matches.find(m => tight(m.code) === tight(q));
      if (!exact) return;
      const codeInput = row.querySelector('.poc-item-code');
      if (codeInput && !codeInput.readOnly && codeInput.value.trim() === q && exact.code !== q) codeInput.value = exact.code;
      // A "Manual spec" box line keeps its inputs; the catalog is only remembered.
      if (_isBox()) row._bsCat = window.BoxSpec.fromCatalog(exact.spec || exact);
      if (row.dataset.bsManual === '1') return;
      previewDesc.textContent = exact.description || '—'; previewSize.textContent = exact.size || '—'; _applyItemFill(row, exact.fill);
    } catch {}
  }

  // Drops the item master's own values (ENR PO: customer code + barcode)
  // into the row's matching inputs. Only fills what the master actually has,
  // and never a locked field — a blank on the master leaves the input as
  // typed, so the store team can still key it off the physical sticker.
  function _applyItemFill(row, fill) {
    if (!fill) return;
    Object.entries(fill).forEach(([field, value]) => {
      if (!value) return;
      const inp = row.querySelector('.poc-item-field[data-field="' + field + '"]');
      if (inp && !inp.readOnly) inp.value = value;
    });
  }

  /* ── Item-code typeahead per row — fixed-position dropdown so it isn't
     clipped by the item table's horizontal scroll ───────────────────────── */
  let _itemSearchTimer = null;
  function _bindItemCodeInput(input) {
    const row = input.closest('.poc-item-row');
    const dd = row.querySelector('.poc-item-dd');
    const previewDesc = row.querySelector('.poc-item-desc');
    const previewSize = row.querySelector('.poc-item-size');
    const runSearch = () => {
      clearTimeout(_itemSearchTimer);
      _itemSearchTimer = setTimeout(async () => {
        const q = input.value.trim();
        try {
          const res = await fetch('/api/po-creation/items?format=' + encodeURIComponent(_format) + '&q=' + encodeURIComponent(q));
          if (!res.ok) return;
          const matches = await res.json();
          if (!matches.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = matches.map(m => '<div class="poc-item-opt" style="padding:7px 12px;font-size:12.5px;cursor:pointer;" data-code="' + esc(m.code) + '" data-desc="' + esc(m.description) + '" data-size="' + esc(m.size) + '" data-fill="' + esc(JSON.stringify(m.fill || null)) + '" data-spec="' + esc(m.spec ? JSON.stringify(m.spec) : '') + '">'
            + '<b>' + esc(m.code) + '</b> — ' + esc(m.description) + (m.size ? ' (' + esc(m.size) + ')' : '') + '</div>').join('');
          const rect = input.getBoundingClientRect();
          dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = Math.max(rect.width, 260) + 'px';
          dd.style.display = 'block';
        } catch {}
      }, 220);
    };
    input.addEventListener('input', runSearch);
    input.addEventListener('focus', runSearch);
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.poc-item-opt');
      if (!opt) return;
      input.value = opt.dataset.code;
      dd.style.display = 'none';
      // A "Manual spec" box line takes the pick's spec into its inputs instead.
      if (_isBox()) {
        let spec = null; try { spec = JSON.parse(opt.dataset.spec || 'null'); } catch {}
        window.BoxSpec.setCatalog(row, () => _boxCells(row), spec || { description: opt.dataset.desc, size: opt.dataset.size });
        if (row.dataset.bsManual === '1') return;
      }
      previewDesc.textContent = opt.dataset.desc || '—';
      previewSize.textContent = opt.dataset.size || '—';
      try { _applyItemFill(row, JSON.parse(opt.dataset.fill || 'null')); } catch {}
    });
    // Typing an exact, valid code and tabbing/clicking away — without ever
    // opening the suggestion dropdown — used to leave Description/Size stuck
    // on the placeholder "—". Resolve it on blur too, not just on an
    // explicit dropdown click.
    input.addEventListener('blur', () => _resolveItemPreview(row, input.value));
    window.addEventListener('scroll', (e) => { if (e.target !== dd) dd.style.display = 'none'; }, { capture: true, signal: window.Router.pageSignal() });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Live computed previews (Amount / Amount w/ Tax / Total, Grand Total) ─ */
  // `editing` is the Amount input the user is typing in, if any — it's left
  // exactly as typed rather than rewritten from the value it just produced.
  function _recomputeRow(row, editing) {
    const vals = {};
    row.querySelectorAll('.poc-item-field').forEach(inp => { vals[inp.dataset.field] = inp.value; });
    ITEM_COMPUTED[_format].forEach(c => {
      const cell = row.querySelector('.poc-item-computed[data-key="' + c.key + '"]');
      if (cell) cell.textContent = _fmtMoney(c.compute(vals));
      const inp = row.querySelector('.poc-item-amount[data-key="' + c.key + '"]');
      if (inp && inp !== editing) {
        const v = c.compute(vals);
        inp.value = v ? (Math.round(v * 100) / 100).toFixed(2) : '';
      }
    });
  }

  // Amount typed → Unit Price = Amount ÷ Qty (6 decimals, so Qty × Unit Price
  // lands back on the typed amount to the paisa). Needs a Qty first.
  function _onAmountInput(inp) {
    const row = inp.closest('.poc-item-row');
    const qtyInp = row.querySelector('.poc-item-field[data-field="qty"]');
    const priceInp = row.querySelector('.poc-item-field[data-field="unitPrice"]');
    if (!qtyInp || !priceInp) return;
    const amount = _num(inp.value);
    const qty = _num(qtyInp.value);
    inp.style.borderColor = (inp.value.trim() && !qty) ? '#f59e0b' : '#e2e8f0';
    if (!qty || priceInp.readOnly) return;
    priceInp.value = inp.value.trim() ? String(Math.round(amount / qty * 1e6) / 1e6) : '';
    _recomputeRow(row, inp);
  }

  function _recomputeGrandTotal() {
    const el = document.getElementById('poc-grand-total');
    if (!el) return;
    let subtotal = 0, taxInclusive = 0, itemsSum = 0;
    document.querySelectorAll('#poc-items-tbody .poc-item-row').forEach(row => {
      const vals = {};
      row.querySelectorAll('.poc-item-field').forEach(inp => { vals[inp.dataset.field] = inp.value; });
      if (_format === 'PurchaseOrder') {
        const amt = _num(vals.qty) * _num(vals.unitPrice);
        subtotal += amt;
        taxInclusive += amt + amt * _num(vals.gst) / 100;
      } else if (_format === 'ENR PO') {
        const base = _num(vals.stickerQty) * _num(vals.rate);
        itemsSum += base + base * _num(vals.taxPercent) / 100;
      } else if (_format === 'Diamond PO') {
        itemsSum += _num(vals.boxQty) * _num(vals.boxRate) + _num(vals.plateQty) * _num(vals.plateRate);
      } else if (_format === 'Service PO') {
        const amt = _num(vals.qty) * _num(vals.unitPrice);
        taxInclusive += amt + amt * _num(vals.gst) / 100;
      }
    });

    const s = {};
    document.querySelectorAll('.poc-summary-field').forEach(inp => { s[inp.dataset.field] = inp.value; });

    let total = 0;
    if (_format === 'PurchaseOrder') {
      total = taxInclusive + _num(s.freightCharges) + _num(s.packingCharges) - _num(s.discount);
    } else if (_format === 'ENR PO') {
      total = itemsSum + _num(s.shipping) + _num(s.other) - itemsSum * _num(s.discountPercent) / 100;
    } else if (_format === 'Diamond PO') {
      const gstAmt = itemsSum * _num(s.gstPercent) / 100;
      total = itemsSum + gstAmt + _num(s.shipping) + _num(s.other) - itemsSum * _num(s.discountPercent) / 100;
    } else if (_format === 'Service PO') {
      total = taxInclusive - _num(s.discount);
    }
    el.textContent = '₹' + _fmtMoney(total);
  }

  function _onFormInput(e) {
    if (e.target.matches('.poc-item-amount')) {
      e.target.dataset.typed = e.target.value.trim() ? '1' : '';
      _onAmountInput(e.target);
    }
    if (e.target.matches('.poc-item-field')) {
      const row = e.target.closest('.poc-item-row');
      const amountInp = row && row.querySelector('.poc-item-amount');
      // Typing Unit Price takes over from a typed Amount; changing Qty keeps a
      // typed Amount fixed and re-derives the price from it instead.
      if (amountInp && e.target.dataset.field === 'unitPrice') amountInp.dataset.typed = '';
      if (amountInp && amountInp.dataset.typed && e.target.dataset.field === 'qty') _onAmountInput(amountInp);
      else if (row) _recomputeRow(row);
    }
    if (e.target.matches('.poc-item-field, .poc-summary-field, .poc-item-amount')) _recomputeGrandTotal();
  }

  /* ── Item rows ──────────────────────────────────────────────────────── */
  // The first cell is the line's identity: an item-code typeahead (with the
  // sheet-derived Description/Size preview cells beside it) on the goods
  // formats, or a plain free-text box on a manual format, where there's no
  // catalog to look anything up in and the text itself IS the description.
  // Both carry .poc-item-code so everything downstream reads them the same way.
  function _itemKeyCellHtml() {
    if (_isManual()) {
      return '<td class="poc-c-code" data-label="' + esc(ITEM_CODE_LABEL[_format]) + '" style="padding:6px;min-width:320px;">'
        + '<textarea class="poc-item-code" rows="2" placeholder="' + esc(ITEM_CODE_LABEL[_format]) + '…" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;resize:vertical;font-family:inherit;"></textarea>'
      + '</td>';
    }
    return '<td class="poc-c-code" data-label="' + esc(ITEM_CODE_LABEL[_format]) + '" style="padding:6px;min-width:150px;position:relative;">'
        + '<input type="text" class="poc-item-code" autocomplete="off" placeholder="' + esc(ITEM_CODE_LABEL[_format]) + '…" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" />'
        + '<div class="poc-item-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:220px;overflow-y:auto;"></div>'
        + (_isBox() ? window.BoxSpec.toggleHtml() : '')
      + '</td>'
      + '<td style="padding:6px;min-width:140px;font-size:12px;color:#64748b;" class="poc-item-desc poc-c-wide" data-label="Description">—</td>'
      + '<td style="padding:6px;min-width:90px;font-size:12px;color:#64748b;" class="poc-item-size" data-label="Size">—</td>';
  }

  function _itemRowHtml() {
    const fields = ITEM_FIELDS[_format];
    const computed = ITEM_COMPUTED[_format];
    const fieldCells = fields.map(f => ''
      + '<td data-label="' + esc(f.label) + '" style="padding:6px;"><input type="text" inputmode="' + (f.numeric ? 'decimal' : 'text') + '" data-field="' + f.key + '" class="poc-item-field" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" /></td>'
    ).join('');
    const computedCells = computed.map(c => c.editable
      ? '<td data-label="' + esc(c.label) + '" style="padding:6px;min-width:110px;"><input type="text" inputmode="decimal" class="poc-item-amount" data-key="' + c.key + '" placeholder="0.00" title="Type the line total — Unit Price is worked out from it (Amount ÷ Qty)" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;" /></td>'
      : '<td class="poc-item-computed" data-label="' + esc(c.label) + '" data-key="' + c.key + '" style="padding:6px 10px;font-size:12.5px;color:#64748b;text-align:right;white-space:nowrap;">0.00</td>').join('');
    return '<tr class="poc-item-row" style="border-bottom:1px solid #f1f5f9;">'
      + _itemKeyCellHtml()
      + fieldCells
      + computedCells
      + '<td class="poc-c-rm" style="padding:6px;text-align:center;"><button type="button" class="poc-item-remove" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;line-height:1;" title="Remove row">×</button></td>'
    + '</tr>';
  }

  function _itemsTableHtml() {
    const fields = ITEM_FIELDS[_format];
    const computed = ITEM_COMPUTED[_format];
    const th = (align, label) => '<th style="padding:8px 6px;text-align:' + align + ';font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;' + (align === 'right' ? 'white-space:nowrap;' : '') + '">' + esc(label) + '</th>';
    const headCells = fields.map(f => th('left', f.label)).join('');
    const computedHeadCells = computed.map(c => th('right', c.label)).join('');
    // A manual format drops the two catalog-preview columns, so it needs far
    // less horizontal room before the table starts scrolling.
    const keyHeadCells = _isManual()
      ? th('left', ITEM_CODE_LABEL[_format])
      : th('left', ITEM_CODE_LABEL[_format]) + th('left', 'Description') + th('left', 'Size');
    return '<div class="poc-items-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table class="poc-items" style="width:100%;border-collapse:collapse;min-width:' + (_isManual() ? '720px' : '960px') + ';">'
        + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + keyHeadCells
          + headCells
          + computedHeadCells
          + '<th></th>'
        + '</tr></thead>'
        + '<tbody id="poc-items-tbody">' + _itemRowHtml() + '</tbody>'
      + '</table>'
    + '</div>';
  }

  function _bindItemRow(rowEl) {
    // Manual formats have no catalog behind them — nothing to look up, so no
    // typeahead to bind (and no .poc-item-dd/desc/size cells for it to drive).
    if (!_isManual()) _bindItemCodeInput(rowEl.querySelector('.poc-item-code'));
    if (_isBox()) window.BoxSpec.bind(rowEl, () => _boxCells(rowEl));
    const removeBtn = rowEl.querySelector('.poc-item-remove');
    removeBtn.addEventListener('click', () => {
      const tbody = document.getElementById('poc-items-tbody');
      if (tbody.querySelectorAll('.poc-item-row').length <= 1) { Utils.showToast('At least one item row is required', 'warning'); return; }
      rowEl.remove();
      _recomputeGrandTotal();
    });
  }

  function _bindAllItemRows() {
    document.querySelectorAll('#poc-items-tbody .poc-item-row').forEach(_bindItemRow);
  }

  /* ── PO List (in-page tab) — read-only history from the ERP PO Log tab,
     filterable by format/department/party/date range ───────────────────── */
  async function _polLoad() {
    _polLoaded = false;
    _polLoadError = '';
    _polRenderTable();
    try {
      _polRows = await Utils.apiFetch('/api/po-creation/list') || [];
      _polFetchedAt = Date.now();
    } catch (e) {
      _polFetchedAt = 0;
      _polRows = [];
      _polLoadError = e.message || 'Failed to load POs';
    }
    _polLoaded = true;
    _polRefreshDeptOptions();
    _polRenderTable();
  }

  function _polDepartmentOptions() {
    return Array.from(new Set(_polRows.map(r => r.department).filter(Boolean))).sort();
  }

  function _polRefreshDeptOptions() {
    const sel = document.getElementById('pol-dept');
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = '<option value="">All Departments</option>' + _polDepartmentOptions().map(d => '<option value="' + esc(d) + '">' + esc(d) + '</option>').join('');
    if (current || _polFDept) sel.value = current || _polFDept;
  }

  function _polFilteredRows() {
    return _polRows.filter(r => {
      if (_polFFormat && r.format !== _polFFormat) return false;
      if (_polFDept && r.department !== _polFDept) return false;
      if (_polFParty && !(r.party || '').toLowerCase().includes(_polFParty.toLowerCase())) return false;
      if (_polFFrom && (r.date || '') < _polFFrom) return false;
      if (_polFTo && (r.date || '') > _polFTo) return false;
      return true;
    });
  }

  function _polRenderTable() {
    const body = document.getElementById('pol-body');
    const countEl = document.getElementById('pol-count');
    if (!body) return;

    if (!_polLoaded) {
      Utils.clearPager('po-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    if (_polLoadError) {
      Utils.clearPager('po-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#ef4444;font-size:12.5px;">' + esc(_polLoadError) + '</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    const rows = _polFilteredRows();
    if (countEl) countEl.textContent = 'Showing ' + rows.length + ' of ' + _polRows.length + ' POs';
    if (!rows.length) {
      Utils.clearPager('po-list');
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">' + (_polRows.length ? 'No POs match these filters' : 'No POs created yet') + '</td></tr>';
      return;
    }
    // One page in the DOM at a time; the filters above still run over all rows.
    Utils.renderPaged({ tbody: body, key: 'po-list', rows, sig: [_polFFormat, _polFDept, _polFParty, _polFFrom, _polFTo], render: (pageRows) => pageRows.map(r => ''
      + '<tr style="border-bottom:1px solid #f1f5f9;">'
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;">' + esc(r.poNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;"><span style="display:inline-flex;padding:2px 8px;border-radius:10px;background:#eff6ff;color:#1d4ed8;font-size:11px;font-weight:600;">' + esc(FORMAT_LABEL[r.format] || r.format) + '</span></td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.date) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.party) + (r.form?.orderNo ? '<div style="font-size:11px;color:var(--text-muted);">Order: ' + esc(r.form.orderNo) + '</div>' : '') + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.department) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;">' + esc(r.total) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.createdBy) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + (r.pdfLink ? '<a href="' + esc(r.pdfLink) + '" target="_blank" rel="noopener" style="color:var(--color-primary);font-weight:600;">View PDF</a>' : '<span style="color:#cbd5e1;">—</span>') + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">' + _polStatusPill(r) + _polReceiptPill(r) + _polPendingWithHtml(r) + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + (r.status === 'Approved'
            ? '<button type="button" class="poc-mailapproved-btn btn-secondary btn-sm" data-po="' + esc(r.poNo) + '" title="Mail the approved PO (PDF attached) to store, factory, Khurshid and packing again">Mail approved PO</button>'
            : r.status === 'Rejected' || r.status === 'Cancelled'
            ? ''
            : '<button type="button" class="poc-resend-btn btn-secondary btn-sm" data-po="' + esc(r.poNo) + '" title="Email the approver again with Approve / Reject buttons">Resend mail</button>')
          + (r.status === 'Cancelled' || r.status === 'Rejected'
            ? ''
            : '<button type="button" class="poc-cancel-btn btn-outline-danger btn-sm" data-po="' + esc(r.poNo) + '">Cancel PO</button>')
          + Utils.ownerDeleteBtn('poc-delete-btn', 'po', r.poNo)
        + '</td>'
      + '</tr>').join('') });
  }

  // Approval state, as decided from the approver's email (see /po-action in
  // server.js). "Active" is the plain not-yet-decided state — shown as
  // "Awaiting approval" so the store team can tell it apart at a glance.
  function _polStatusPill(r) {
    const pill = (label, bg, fg, title) => '<span title="' + esc(title || '') + '" style="display:inline-flex;padding:2px 8px;border-radius:10px;background:' + bg + ';color:' + fg + ';font-size:11px;font-weight:600;">' + esc(label) + '</span>';
    const who = r.decidedBy ? 'by ' + r.decidedBy + (r.decidedAt ? ' on ' + r.decidedAt : '') : '';
    if (r.status === 'Cancelled') return pill('Cancelled', 'var(--color-neutral-bg)', 'var(--color-neutral-text)');
    if (r.status === 'Approved')  return pill('Approved', 'var(--color-success-bg)', 'var(--color-success-text)', who);
    if (r.status === 'Rejected')  return pill('Rejected', 'var(--color-danger-bg)', 'var(--color-danger-text)', who);
    return pill('Awaiting approval', 'var(--color-warning-bg)', 'var(--color-warning-text)');
  }

  // Has the material come? From the GRNs raised against the PO (receipt field
  // of /api/po-creation/list): open until a GRN, closed once every item is in.
  function _polReceiptPill(r) {
    const pill = (label, bg, fg, title) => ' <span title="' + esc(title) + '" style="display:inline-flex;padding:2px 8px;border-radius:10px;background:' + bg + ';color:' + fg + ';font-size:11px;font-weight:600;">' + esc(label) + '</span>';
    if (r.receipt === 'closed') return pill('Closed — maal aa gaya', 'var(--color-neutral-bg)', 'var(--color-neutral-text)', 'Every item received (GRN)');
    if (r.receipt === 'part') return pill('Part received', 'var(--color-info-bg)', 'var(--color-info-text)', 'Some items received (GRN), rest still open');
    if (r.receipt === 'open') return pill('Open — maal nahi aaya', 'var(--color-warning-bg)', 'var(--color-warning-text)', 'No GRN against this PO yet');
    return '';
  }

  // Where the PO's PR sits in the Stores FMS and whose step that is (see the
  // fmsPending field of /api/po-creation/list) — names who it is pending with.
  function _polPendingWithHtml(r) {
    const p = r.fmsPending;
    if (!p || !p.owner) return '';
    return '<div style="margin-top:4px;font-size:11px;color:var(--color-warning-text);white-space:normal;min-width:150px;" title="Stores FMS step: ' + esc(p.label) + '">'
      + 'Pending with <b>' + esc(p.owner) + '</b> <span style="color:var(--text-muted);">· ' + esc(p.label) + '</span></div>';
  }

  function _polBindRowActions() {
    const body = document.getElementById('pol-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    body.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('.poc-delete-btn');
      if (delBtn) {
        const key = delBtn.dataset.po;
        if (!(await Utils.ownerDeleteConfirm('PO #' + key))) return;
        try {
          await Utils.apiFetch('/api/po-creation?poNo=' + encodeURIComponent(key), { method: 'DELETE' });
          Utils.showToast('PO #' + key + ' deleted', 'success');
          await _polLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to delete', 'error');
          await _polLoad();
        }
        return;
      }
      const mailBtn = e.target.closest('.poc-mailapproved-btn');
      if (mailBtn) {
        mailBtn.disabled = true; mailBtn.textContent = 'Sending…';
        try {
          const r = await Utils.apiFetch('/api/po-creation/resend-approved?poNo=' + encodeURIComponent(mailBtn.dataset.po), { method: 'POST' });
          Utils.showToast('PO #' + mailBtn.dataset.po + ' mailed to ' + ((r.sentTo || []).join(', ') || 'the list'), 'success');
        } catch (err) {
          Utils.showToast(err.message || 'Failed to send', 'error');
        }
        mailBtn.disabled = false; mailBtn.textContent = 'Mail approved PO';
        return;
      }
      const resendBtn = e.target.closest('.poc-resend-btn');
      if (resendBtn) {
        resendBtn.disabled = true; resendBtn.textContent = 'Sending…';
        try {
          const r = await Utils.apiFetch('/api/po-creation/resend-approval?poNo=' + encodeURIComponent(resendBtn.dataset.po), { method: 'POST' });
          Utils.showToast('Approval mail for PO #' + resendBtn.dataset.po + ' sent to ' + (r.sentTo || 'the approver'), 'success');
        } catch (err) {
          Utils.showToast(err.message || 'Failed to send', 'error');
        }
        resendBtn.disabled = false; resendBtn.textContent = 'Resend mail';
        return;
      }
      const cancelBtn = e.target.closest('.poc-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('PO #' + cancelBtn.dataset.po + ' will be marked Cancelled and excluded from future GRN creation. This can\'t be undone.', { title: 'Cancel PO', confirmText: 'Cancel PO', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/po-creation/cancel?poNo=' + encodeURIComponent(cancelBtn.dataset.po), { method: 'PUT' });
          Utils.showToast('PO #' + cancelBtn.dataset.po + ' cancelled', 'success');
          await _polLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to cancel', 'error');
          // "Entry not found" means the row went away under us (deleted from
          // another tab) — re-sync so the list stops offering a stale PO.
          await _polLoad();
        }
      }
    });
  }

  function _polFilterBarHtml() {
    const formatOptions = '<option value="">All Formats</option>' + FORMATS.map(f => '<option value="' + esc(f) + '">' + esc(FORMAT_LABEL[f]) + '</option>').join('');
    return '<div class="poc-fbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px;">'
      + '<select id="pol-format" style="' + _inputStyle + 'min-width:140px;width:auto;background:#fff;">' + formatOptions + '</select>'
      + '<select id="pol-dept" style="' + _inputStyle + 'min-width:160px;width:auto;background:#fff;"><option value="">All Departments</option></select>'
      + '<input type="text" id="pol-party" placeholder="Search customer/vendor…" style="' + _inputStyle + 'min-width:200px;width:auto;flex:1;" />'
      + '<div class="poc-fbar-dates" role="group" aria-label="PO date range">'
        + '<input type="date" id="pol-from" aria-label="From date" />'
        + '<span class="poc-fbar-to" aria-hidden="true">to</span>'
        + '<input type="date" id="pol-to" aria-label="To date" />'
      + '</div>'
      + '<button type="button" id="pol-clear" class="btn-secondary">Clear</button>'
      + '<button type="button" id="pol-refresh" class="btn-secondary">Refresh</button>'
    + '</div>';
  }

  function _polBindFilterBar() {
    // The bar is rebuilt on every visit to the tab; the filters themselves are
    // kept, so show them rather than blank inputs over a filtered list.
    document.getElementById('pol-format').value = _polFFormat;
    document.getElementById('pol-party').value = _polFParty;
    document.getElementById('pol-from').value = _polFFrom;
    document.getElementById('pol-to').value = _polFTo;
    document.getElementById('pol-format').addEventListener('change', (e) => { _polFFormat = e.target.value; _polRenderTable(); });
    document.getElementById('pol-dept').addEventListener('change', (e) => { _polFDept = e.target.value; _polRenderTable(); });
    document.getElementById('pol-party').addEventListener('input', (e) => { _polFParty = e.target.value; _polRenderTable(); });
    document.getElementById('pol-from').addEventListener('change', (e) => { _polFFrom = e.target.value; _polRenderTable(); });
    document.getElementById('pol-to').addEventListener('change', (e) => { _polFTo = e.target.value; _polRenderTable(); });
    document.getElementById('pol-clear').addEventListener('click', () => {
      _polFFormat = ''; _polFDept = ''; _polFParty = ''; _polFFrom = ''; _polFTo = '';
      document.getElementById('pol-format').value = '';
      document.getElementById('pol-dept').value = '';
      document.getElementById('pol-party').value = '';
      document.getElementById('pol-from').value = '';
      document.getElementById('pol-to').value = '';
      _polRenderTable();
    });
    document.getElementById('pol-refresh').addEventListener('click', _polLoad);
  }

  function _polViewHtml() {
    return '<p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 14px;">Every PO created here, read live from the sheet\'s ERP PO Log.</p>'
      + _polFilterBarHtml()
      + '<div class="poc-list-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards poc-list" style="width:100%;border-collapse:collapse;min-width:1020px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + ['PO No','Format','Date','Party','Department','Total (INR)','Created By','PDF','Status','Actions'].map(h => '<th style="padding:8px 10px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + h + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="pol-body"><tr><td colspan="10" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
        + '<div class="poc-list-foot"><span id="pol-count" aria-live="polite"></span></div>'
      + '</div>';
  }

  /* ── Summary (financial) fields ─────────────────────────────────────── */
  function _summaryFieldsHtml() {
    return SUMMARY_FIELDS[_format].map(f => _fieldWrap(f.label,
      '<input type="text" inputmode="decimal" data-field="' + f.key + '" class="poc-summary-field" style="' + _inputStyle + '" placeholder="0" />'
    )).join('');
  }

  /* ── Header fields per format ───────────────────────────────────────── */
  function _headerFieldsHtml() {
    const shipToOptions = _shipToLocations.length
      ? _shipToLocations.map(s => '<option value="' + esc(s) + '"' + (s.includes('(Factory)') ? ' selected' : '') + '>' + esc(s) + '</option>').join('')
      : '<option value="">Loading…</option>';
    // Rendered from Utils' cache; _loadMasters() re-fills this select in place
    // once the master list lands, so an early render is never left empty.
    const deptOptions = Utils.deptOptionsHtml();

    const common = ''
      + _textField('poc-date', 'Date', { type: 'date', value: _today() })
      + _readonlyField('poc-next-no', 'P.O. NO (auto-assigned)', _nextPoNumber != null ? _nextPoNumber : 'Loading…')
      // Services are raised as a PO directly, never off a PR — the field is
      // omitted entirely rather than shown-and-ignored, and that tab's sheet
      // template has no P.R. NO cell either.
      + (_isManual() ? '' : _prNoField())
      // Filled from the picked PR(s) — the order these goods are for.
      + (_isManual() ? '' : _readonlyField('poc-order-no', 'Order No (from PR)', '—'))
      + _fieldWrap('Department', '<select id="poc-department" style="' + _inputStyle + 'background:#fff;">' + deptOptions + '</select>')
      + _partyField();

    const shipTo = SHIP_TO_FORMATS.includes(_format)
      ? _fieldWrap('Ship To', '<select id="poc-ship-to" style="' + _inputStyle + 'background:#fff;">' + shipToOptions + '</select>', '', 'poc-wide')
      : '';

    const terms = ''
      + _textField('poc-delivery-schedule', 'Delivery Schedule', { type: 'date' })
      + _textField('poc-po-validity', 'PO Validity From Date of Issuing', { placeholder: '1 MONTH', value: '1 MONTH' })
      + _textField('poc-payment-terms', 'Payment Terms', { placeholder: '30 days', value: '30 days' })
      + _textField('poc-po-made-by', 'PO Made By', { value: (window.currentUser && window.currentUser.name) || '' });

    return '<div class="poc-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;">' + common + shipTo + terms + '</div>';
  }

  /* ── Additional Details — Terms & Conditions / Comments / Test Certificate
     (PurchaseOrder format only: the live template has a clean, dedicated,
     always-blank cell for each of these three; ENR PO/Diamond PO bake their
     own "YES / NO" placeholder into the label itself with nowhere separate
     to write, so they don't get this section). ─────────────────────────── */
  function _extraFieldsHtml() {
    if (!EXTRA_FORMATS.includes(_format)) return '';
    return '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:4px 2px -4px;">Additional Details</div>'
      + '<div class="poc-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;">'
        + _textareaField('poc-terms', 'Terms and Conditions', { rows: 4, placeholder: 'One line per row (up to 5 lines)…' })
        + _textField('poc-comments', 'Any Comments')
        // Test certificates are a goods-inspection thing — the Service PO
        // template has no cell for it (its printed label was removed).
        + (TEST_CERT_FORMATS.includes(_format) ? _selectField('poc-test-cert', 'Test Certificate Required', ['', 'Yes', 'No']) : '')
      + '</div>';
  }

  /* ── Format tabs (+ the PO List tab, alongside the 3 create formats) ──── */
  function _tabTab(label, active, extraAttrs) {
    return '<button type="button" ' + extraAttrs + (active ? ' data-active="1"' : '') + ' style="'
      + 'padding:9px 16px;border:none;background:transparent;cursor:pointer;font-size:13px;font-weight:700;'
      + 'color:' + (active ? 'var(--color-primary)' : '#94a3b8') + ';'
      + 'border-bottom:2px solid ' + (active ? 'var(--color-primary)' : 'transparent') + ';margin-bottom:-1px;'
      + '">' + esc(label) + '</button>';
  }

  function _tabsHtml() {
    const formatTabs = FORMATS.map(f => _tabTab(FORMAT_LABEL[f], _view === 'create' && f === _format, 'class="poc-format-tab" data-format="' + esc(f) + '"')).join('');
    const listTab = _tabTab('PO List', _view === 'list', 'class="poc-list-tab"');
    return '<div class="poc-tabs" style="display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid #e2e8f0;">' + formatTabs + listTab + '</div>';
  }

  /* ── Submit ─────────────────────────────────────────────────────────── */
  function _collectItems() {
    const fields = ITEM_FIELDS[_format];
    const keyField = ITEM_KEY_FIELD[_format];
    return Array.from(document.querySelectorAll('#poc-items-tbody .poc-item-row')).map(row => {
      const item = { [keyField]: row.querySelector('.poc-item-code').value.trim() };
      fields.forEach(f => { item[f.key] = row.querySelector('[data-field="' + f.key + '"]').value.trim(); });
      if (_isBox()) Object.assign(item, window.BoxSpec.collect(row));
      return item;
    }).filter(it => it[keyField]);
  }

  function _collectSummary() {
    const summary = {};
    document.querySelectorAll('.poc-summary-field').forEach(inp => { summary[inp.dataset.field] = inp.value.trim(); });
    return summary;
  }

  /* ── Success popup — shows the Drive PDF link right after creation ────── */
  function _showPoCreatedModal(poNumber, pdfLink) {
    const existing = document.getElementById('poc-success-overlay');
    if (existing) existing.remove();

    const pdfSection = pdfLink
      ? '<a href="' + esc(pdfLink) + '" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:8px;padding:10px 22px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);font-size:13.5px;font-weight:700;text-decoration:none;">'
        + '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 12v6M9 15h6"/></svg>'
        + 'Open PDF in Drive</a>'
      : '<div style="font-size:12px;color:#b45309;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:10px 14px;text-align:left;">PDF wasn\'t saved (Drive export/upload failed) — the PO itself is safely saved in the sheet. Check the Drive folder\'s sharing permissions for the service account.</div>';

    const overlay = document.createElement('div');
    overlay.id = 'poc-success-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10000;display:grid;place-items:center;padding:16px;backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);';
    overlay.innerHTML = ''
      + '<div style="background:#fff;border-radius:18px;width:100%;max-width:380px;box-shadow:0 24px 64px rgba(0,0,0,.2);overflow:hidden;animation:pop-in 200ms cubic-bezier(.16,1,.3,1);">'
        + '<div style="padding:26px 24px 22px;text-align:center;">'
          + '<div style="width:46px;height:46px;border-radius:50%;background:#f0fdf4;display:grid;place-items:center;margin:0 auto 14px;">'
            + '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>'
          + '</div>'
          + '<div style="font-size:16px;font-weight:700;color:#0f172a;margin-bottom:4px;">' + esc(poNumber) + ' Created</div>'
          + '<div style="font-size:12.5px;color:#64748b;margin-bottom:18px;">Saved into the live PO Google Sheet.</div>'
          + pdfSection
        + '</div>'
        + '<div style="padding:0 24px 22px;display:flex;justify-content:center;">'
          + '<button id="poc-success-close" style="padding:8px 20px;border-radius:9px;border:1.5px solid #e2e8f0;background:#fff;color:#475569;font-size:12.5px;font-weight:600;cursor:pointer;">Close</button>'
        + '</div>'
      + '</div>';
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    document.getElementById('poc-success-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function escHandler(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', escHandler); }
    });
  }

  async function _submit(e) {
    e.preventDefault();
    _polFetchedAt = 0; // a new PO → the List tab must fetch again
    const date = document.getElementById('poc-date').value;
    const department = document.getElementById('poc-department').value;
    const party = document.getElementById('poc-party').value.trim();
    const shipTo = SHIP_TO_FORMATS.includes(_format) ? document.getElementById('poc-ship-to').value : '';
    const deliverySchedule = document.getElementById('poc-delivery-schedule').value;
    const poValidity = document.getElementById('poc-po-validity').value.trim();
    const paymentTerms = document.getElementById('poc-payment-terms').value.trim();
    const poMadeBy = document.getElementById('poc-po-made-by').value.trim();
    const items = _collectItems();
    const summary = _collectSummary();
    const hasExtras = EXTRA_FORMATS.includes(_format);
    const termsAndConditions = hasExtras ? document.getElementById('poc-terms').value : '';
    const comments = hasExtras ? document.getElementById('poc-comments').value.trim() : '';
    const testCertificateRequired = TEST_CERT_FORMATS.includes(_format) ? document.getElementById('poc-test-cert').value : '';

    if (!date) { Utils.showToast('Date is required', 'error'); return; }
    // Every goods PO is raised against a PR — only a Service PO may be created
    // without one ("PO without PR nahi banna chahiye, sirf Service wala PO
    // bane"). Chips only ever come from _appliedPrs (added via the dropdown,
    // never free-typed), so there's nothing left to re-validate here beyond
    // "at least one" — the server checks the ERP PR Log again regardless.
    // More than one chip joins into one comma-separated PR No, same as a
    // single pick ("PO mai multipal PR select kr sake").
    let prNoOut = _appliedPrs.map(p => p.prNo).join(', ');
    if (!_isManual() && !_appliedPrs.length) {
      Utils.showToast('A PO cannot be raised without a PR — pick a pending PR in P.R. NO (only a Service PO can be created without one)', 'error');
      document.getElementById('poc-pr-no')?.focus();
      return;
    }
    if (!party) { Utils.showToast(PARTY_LABEL[_format] + ' is required', 'error'); return; }
    if (_vendors.length && !_matchVendor(party)) {
      _paintPartyHint();
      const ok = await Utils.showConfirm('"' + party + '" is not in Vendor Details, so this PO will print without the vendor\'s address. Create it anyway?', { title: 'Vendor address missing', confirmText: 'Create anyway' });
      if (!ok) { document.getElementById('poc-party')?.focus(); return; }
    }
    if (!poMadeBy) { Utils.showToast('PO Made By is required', 'error'); return; }
    if (!items.length) { Utils.showToast(_isManual() ? 'Add at least one service line' : 'Add at least one item', 'error'); return; }
    const specBad = items.find(it => it.error);
    if (specBad) { Utils.showToast((specBad.itemCode || 'A line') + ': ' + specBad.error, 'error'); return; }

    const btn = document.getElementById('poc-submit-btn');
    btn.disabled = true; btn.textContent = 'Creating…';
    try {
      const result = await Utils.apiFetch('/api/po-creation', {
        method: 'POST',
        body: JSON.stringify({ format: _format, date, prNo: prNoOut, orderNo: _appliedOrderNo(), department, party, shipTo, deliverySchedule, poValidity, paymentTerms, poMadeBy, items, summary, termsAndConditions, comments, testCertificateRequired }),
      });
      await _loadMasters();
      _appliedPrs = [];
      renderPage();
      _showPoCreatedModal(result.poNumber, result.pdfLink);
    } catch (err) {
      Utils.showToast(err.message || 'Failed to create PO', 'error');
      btn.disabled = false; btn.textContent = 'Create Purchase Order';
    }
  }

  /* ── Phone layout (< 768px only; desktop untouched). Tabs scroll sideways,
     each field group shares one card in two columns, each item line becomes
     a compact card, PO List rows become cards (shared .m-cards). ────────── */
  const MOBILE_CSS = `
  .poc-party-hint { margin-top:6px;padding:7px 10px;border-radius:8px;background:var(--color-warning-bg);color:var(--color-warning-text);font-size:12px;line-height:1.5; }
  .poc-party-sugg { margin:2px 2px 0 0;padding:2px 8px;border-radius:999px;border:1px solid var(--color-warning-border);background:var(--surface);color:var(--text-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer; }
  .poc-party-sugg:hover { background:var(--surface-alt); }
  .poc-party-sugg:focus-visible { outline:2px solid var(--color-primary);outline-offset:1px; }
  .poc-fbar-dates { display: inline-flex; align-items: center; gap: 6px; padding: 0 4px; border: 1.5px solid #e2e8f0; border-radius: 8px; background: var(--surface); }
  .poc-fbar-dates input { border: none; outline: none; background: transparent; padding: 7px 6px; font-size: 13px; color: var(--text-primary); font-family: inherit; }
  .poc-fbar-dates:focus-within { border-color: var(--color-primary); }
  .poc-fbar-to { font-size: 12px; color: var(--text-muted); line-height: 1; }
  table.poc-list td.m-card-actions > button + button { margin-left: 6px; }
  table.poc-list .poc-delete-btn { border: 1.5px solid var(--color-danger-border) !important; background: var(--surface) !important; border-radius: var(--radius-sm); padding: 5px 11px !important; font-size: 12px !important; font-weight: 600 !important; margin-left: 6px !important; line-height: 1; }
  table.poc-list .poc-delete-btn:hover { background: var(--color-danger-bg) !important; }
  .poc-list-foot { display: flex; justify-content: flex-end; padding: 8px 12px; border-top: 1px solid #e2e8f0; background: #f8fafc; font-size: 12px; font-weight: 600; color: var(--text-muted); }
  .poc-list-foot:has(#pol-count:empty) { display: none; }
  @media (max-width: 767px) {
    .poc-page { padding-bottom: 16px !important; }
    .poc-tabs { flex-wrap: nowrap !important; overflow-x: auto; scrollbar-width: none; gap: 0 !important; border-bottom: none !important; box-shadow: inset 0 -1px 0 var(--border-light); margin-bottom: 14px !important; }
    .poc-tabs::-webkit-scrollbar { display: none; }
    .poc-tabs > button { flex-shrink: 0; white-space: nowrap; margin-bottom: 0 !important; padding: 10px 12px !important; }
    .poc-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; grid-auto-flow: dense; gap: 12px 10px !important; background: var(--surface); border: 1px solid var(--border-light); border-radius: 12px; padding: 14px 12px; }
    .poc-grid > .poc-fw { background: transparent !important; border: none !important; border-radius: 0 !important; padding: 0 !important; display: flex; flex-direction: column; justify-content: flex-end; min-width: 0; }
    .poc-grid > .poc-wide, .poc-grid > .poc-fw:has(textarea) { grid-column: 1 / -1; }
    .poc-grid .poc-fl { font-size: 11.5px !important; font-weight: 600 !important; color: var(--text-secondary) !important; margin-bottom: 5px !important; }
    .poc-grid input, .poc-grid select, .poc-grid #poc-next-no { min-height: 40px; }
    .poc-grid #poc-prno-box { min-height: 42px !important; }
    .poc-items-wrap { overflow: visible !important; border: none !important; border-radius: 0 !important; }
    table.poc-items { min-width: 0 !important; display: block; }
    table.poc-items thead { display: none; }
    table.poc-items tbody { display: flex; flex-direction: column; gap: 10px; }
    table.poc-items tr.poc-item-row { position: relative; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 12px; background: var(--surface); border: 1px solid var(--border-light) !important; border-radius: 12px; }
    table.poc-items td { display: block; padding: 0 !important; min-width: 0 !important; white-space: normal !important; text-align: left !important; overflow-wrap: anywhere; }
    table.poc-items td[data-label]::before { content: attr(data-label); display: block; font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 4px; }
    table.poc-items td.poc-c-code { grid-column: 1 / -1; padding-right: 46px !important; }
    table.poc-items td.poc-c-wide { grid-column: 1 / -1; }
    table.poc-items td.poc-item-computed { font-weight: 700; color: var(--text-primary) !important; }
    table.poc-items td.poc-c-rm { position: absolute; top: 29px; right: 12px; }
    table.poc-items .poc-item-remove { width: 38px; height: 40px; border-radius: 8px !important; background: var(--color-danger-bg) !important; font-size: 20px !important; }
    table.poc-items input { min-height: 40px; }
    table.poc-items .poc-item-amount { text-align: left !important; }
    .poc-addrow > button { width: 100%; min-height: 42px; border-style: dashed !important; }
    .poc-total { justify-content: space-between !important; }
    #poc-submit-btn { align-self: stretch !important; min-height: 46px; font-size: 14.5px !important; }
    .poc-fbar { display: grid !important; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px !important; }
    .poc-fbar > * { width: 100% !important; min-width: 0 !important; min-height: 40px; }
    .poc-fbar > #pol-party { grid-column: 1 / -1; order: -1; }
    .poc-fbar > .poc-fbar-dates { grid-column: 1 / -1; padding: 0 6px; }
    .poc-fbar-dates input { flex: 1; min-width: 0; min-height: 38px; }
    table.poc-list td.m-card-actions > button + button, table.poc-list .poc-delete-btn { margin-left: 0 !important; }
    .poc-list-wrap { overflow: visible !important; background: var(--surface); }
    table.poc-list { min-width: 0 !important; }
    table.poc-list td.m-card-title { font-size: 14.5px !important; gap: 0; }
    table.poc-list td.m-card-title::before { display: inline !important; content: "PO #" !important; flex: none !important; font-size: inherit !important; font-weight: inherit !important; color: inherit !important; }
    table.poc-list td.m-card-actions { align-items: center; gap: 6px; }
    table.poc-list td.m-card-actions button { min-height: 34px; }
  }`;

  /* ── Render ─────────────────────────────────────────────────────────── */
  function renderPage() {
    const el = document.getElementById('main-content');
    if (!el) return;

    const isList = _view === 'list';
    const bodyHtml = isList
      ? _polViewHtml()
      : '<form id="poc-form" style="display:flex;flex-direction:column;gap:16px;">'
        + _headerFieldsHtml()
        + '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:4px 2px -4px;">' + (_isManual() ? 'Services' : 'Items') + '</div>'
        + _itemsTableHtml()
        // Every format can grow its own line list. The PR-driven formats used
        // to hide this (lines were meant to come only from the picked PR), but
        // the store team needs to add lines below the PR's own — a PO raised
        // without a PR, or an extra line the PR missed — so the button is
        // always there now; rows a PR prefilled stay locked either way.
        + '<div class="poc-addrow"><button type="button" id="poc-add-item" style="padding:7px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">' + (_isManual() ? '+ Add Service' : '+ Add Item') + '</button></div>'
        + '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:4px 2px -4px;">Charges</div>'
        + '<div class="poc-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px;">' + _summaryFieldsHtml() + '</div>'
        + _extraFieldsHtml()
        + '<div class="poc-total" style="display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">'
          + '<span style="font-size:12.5px;font-weight:700;color:#64748b;">Estimated Total</span>'
          + '<span id="poc-grand-total" style="font-size:17px;font-weight:800;color:#0f172a;">₹0.00</span>'
        + '</div>'
        + '<button type="submit" id="poc-submit-btn" style="align-self:flex-start;padding:10px 28px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13.5px;font-weight:700;cursor:pointer;">Create Purchase Order</button>'
      + '</form>';

    el.innerHTML = '<style>' + MOBILE_CSS + '</style>'
      + '<div class="poc-page" style="max-width:' + (isList ? '1200px' : '1080px') + ';margin:0 auto;padding:4px 0 40px;">'
      + '<div style="margin-bottom:14px;">'
        + '<h1 style="font-size:19px;font-weight:700;color:#0f172a;letter-spacing:-0.02em;margin:0;">PO Creation</h1>'
        + '<p style="font-size:12.5px;color:#64748b;margin:3px 0 0;">Fills the same live PO Google Sheet the store team already uses, then saves a PDF of it to Drive.</p>'
      + '</div>'
      + _tabsHtml()
      + bodyHtml
    + '</div>';

    // Phone: the tab strip scrolls sideways — bring the active tab into view.
    const tabStrip = el.querySelector('.poc-tabs');
    const activeTab = tabStrip && tabStrip.querySelector('[data-active]');
    if (activeTab && tabStrip.scrollWidth > tabStrip.clientWidth) tabStrip.scrollLeft = activeTab.offsetLeft - tabStrip.offsetLeft - 24;

    document.querySelectorAll('.poc-format-tab').forEach(btn => {
      btn.addEventListener('click', () => { _view = 'create'; _format = btn.dataset.format; _appliedPrs = []; renderPage(); });
    });
    const listTab = document.querySelector('.poc-list-tab');
    if (listTab) listTab.addEventListener('click', () => { _view = 'list'; renderPage(); });

    if (isList) {
      _polBindFilterBar();
      _polBindRowActions();
      if (_polLoaded && !_polLoadError && Date.now() - _polFetchedAt < LIST_FRESH_MS) {
        _polRefreshDeptOptions();
        _polRenderTable();
      } else {
        _polLoad();
      }
      return;
    }

    _bindPartyField();
    _bindPrNoField(); // no-ops on manual formats — the field isn't rendered there
    _bindAllItemRows();

    // Department dropdown: bound on every render (the form is rebuilt from
    // scratch each time), not just inside _loadMasters — which only runs on the
    // first render — so its "+ Add new department" option keeps working when
    // you switch format or come back from the List tab.
    Utils.bindDeptSelect(document.getElementById('poc-department'));

    const addItemBtn = document.getElementById('poc-add-item');
    if (addItemBtn) addItemBtn.addEventListener('click', () => {
      document.getElementById('poc-items-tbody').insertAdjacentHTML('beforeend', _itemRowHtml());
      _bindItemRow(document.getElementById('poc-items-tbody').lastElementChild);
    });

    const form = document.getElementById('poc-form');
    form.addEventListener('submit', _submit);
    form.addEventListener('input', _onFormInput);
    Utils.guardEnterSubmit(form);
    Utils.bindGridArrows(document.getElementById('poc-items-tbody'), 'poc-add-item');

    if (!_mastersLoaded) _loadMasters();
    // Manual formats never touch PRs, so don't pay for the pending-PR fetch
    // just because that tab happened to be the first one opened. Every other
    // render refreshes the list (subject to PENDING_PRS_MAX_AGE_MS).
    if (!_isManual()) _loadPendingPrs();

    if (_pendingPrToApply) {
      const pr = _pendingPrToApply;
      _pendingPrToApply = null;
      _fillPrIntoForm(pr);
      _renderPrChip(pr);
    }
  }

  return {
    render() { renderPage(); },
  };
})();
