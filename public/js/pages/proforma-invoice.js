window.Pages = window.Pages || {};

// ── Proforma Invoice (PI) Creation ────────────────────────────────────────────
// Fills a brand-new, dedicated live Google Sheet ("ERP - Proforma Invoice" —
// see PI_CREATION_SHEET_ID in server.js / scripts/rebuild-pi-sheet.js). Unlike
// PO/PR/GRN Creation (create-then-Cancel-only), a PI is a genuine two-stage
// record: any User creates it (consignee + shipping + items — no price at all),
// then whoever is granted the 'set_price' feature for this page (Admin/HOD
// always, or a specific User granted it from Users → Access tab) opens that
// same PI and fills in the rate per piece — along with the price basis (CNF /
// CIF / FOB / Ex Fact) and the currency, which is what every money label on
// the printed document is then built from. That finalizes it in place.
//
// This is the company's EXPORT PI / OCS document — priced C&F in US$ by
// default, though the basis and currency are per PI now, with
// consignee/port/container details and CBM + weight per line. There is no
// GST/HSN/INR anywhere: those belong to a domestic invoice, which this app
// does not raise. The printed layout lives in backend/lib/pi-format.js.
window.Pages['proforma-invoice'] = (() => {
  /* ── permission helper — same hasFeature() shape as all-tasks.js /
     client-master.js, scoped to this page's one feature key ───────────── */
  function _hasFeature(feat) {
    const roles = window.currentUser?.roles || [];
    const isAdmin = Array.isArray(roles)
      ? (roles.includes('Admin') || roles.includes('HOD'))
      : (String(roles).includes('Admin') || String(roles).includes('HOD'));
    if (isAdmin) return true;
    const perms = window.currentUser?.permissions;
    if (!perms || !perms.features) return true;
    const pageFeats = perms.features['proforma-invoice'];
    if (!pageFeats) return false;
    return pageFeats.includes(feat);
  }

  // The buyer's own Order No. as typed on the PI, as a muted second line under
  // whatever cell it rides in — the PI, Order Sheet and Packing List lists all
  // show it the same way.
  function _buyerOrderLine(no) {
    return no ? '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">Order No. <b style="color:var(--text-secondary);">' + esc(no) + '</b></div>' : '';
  }

  /* ── which tabs this user gets ─────────────────────────────────────────
     The whole page ('proforma-invoice') is all four tabs. The packing desk
     can instead be granted just 'order-sheet' and/or 'packing-list' in
     Users → Access, which open this same page on those tabs alone — no
     Create PI, no PI List, so no prices. ─────────────────────────────── */
  const _ROUTE_OF_VIEW = { orders: 'order-sheet', packing: 'packing-list' };
  function _canRoute(route) {
    return !(window.Sidebar && window.Sidebar.canAccess) || window.Sidebar.canAccess(route);
  }
  function _fullAccess() { return _canRoute('proforma-invoice'); }
  function _allowedViews() {
    if (_fullAccess()) return ['create', 'list', 'orders', 'packing'];
    return ['orders', 'packing'].filter(v => _canRoute(_ROUTE_OF_VIEW[v]));
  }
  // The hash this page lives under for the current view — the user's own
  // route when they only hold the tab grant, so the router lets them in.
  function _hostRoute() {
    return _fullAccess() ? 'proforma-invoice' : (_ROUTE_OF_VIEW[_view] || 'order-sheet');
  }
  function _isHere() {
    const h = (window.location.hash || '').replace('#', '');
    return h === 'proforma-invoice' || h === 'order-sheet' || h === 'packing-list';
  }

  /* ── state ──────────────────────────────────────────────────── */
  let _view = 'create'; // 'create' | 'list'
  let _mastersLoaded = false;
  let _nextPiNumber = null;
  let _recentBuyers = [];
  let _consignees = [];     // buyer master from the export team's fetch_consignee sheet
  // Options for the three shipping selects, from the values that master
  // already uses (see _piShippingOptions in server.js).
  let _shippingOptions = { portOfLoading: [], portOfDischarge: [], placeOfDelivery: [] };
  // Price basis and currency — chosen on the Add Price screen, and what the
  // whole printed PI's money labels are built from (see priceLabels in
  // backend/lib/pi-format.js).
  let _priceTypes = [];
  let _currencies = [];
  let _priceDefault = { priceType: 'CNF', currency: 'USD' };
  let _defaults = null;     // boilerplate from backend/lib/pi-format.js
  let _maxItems = 100;
  // Usable CBM / payload per container size, for the running total under the
  // item table (see CONTAINERS in backend/lib/pi-format.js).
  let _containers = [];
  let _containerKey = '20';
  // The export team's own CBM / rate sheet, linked from the Add Price screen.
  let _rateSheetUrl = '';
  // The client's own product codes this buyer used on earlier PIs, keyed by
  // our model number — fetched when a consignee is picked, so a line added
  // after that starts with the code the buyer knows.
  let _buyerCodes = {};
  let _buyerCodesFor = '';
  // Same idea, for Per Box Dozen Packing / CBM per Box / Weight per Pc — the
  // product master's figures are a generic default; a buyer-specific box
  // count or CBM correction made on an earlier PI should keep applying to
  // every later line for that buyer + model instead of being re-typed each time.
  let _buyerSpecs = {};
  let _buyerSpecsFor = '';

  // PI List (in-page tab) state — read-only history from the ERP PI Log tab.
  let _pilRows = [];
  let _pilLoaded = false;
  let _pilLoadError = '';
  let _pilFBuyer = '';
  let _pilFFrom = '';
  let _pilFTo = '';
  // PI-number families (a PI plus its R1, R2… revisions) the user has opened
  // up. Collapsed is the default: the list shows the PI currently in force,
  // not the paperwork it replaced.
  let _pilOpenFamilies = new Set();

  // Add Price modal state.
  let _priceModalRow = null; // the PI row (from _pilRows) currently being priced, or null
  let _priceSaving = false;
  // Set only when the Add Price screen was reached from an FMS "Add Pricing"
  // step (see openPriceFor below) — the hash to send the user back to once the
  // price is saved, so they land where they clicked Done, not on the PI List.
  let _priceReturnHash = '';
  // True for exactly one router render: the one openPriceFor() is navigating
  // into. Without it, a price modal the user walked away from instead of
  // closing would pop up again the next time they opened this page.
  let _priceQueued = false;

  // Order Sheet tab state — the third view on this page. An order sheet is
  // always raised against a PI, so _osOf holds that PI (number, buyer and its
  // stored form) for as long as the create form is open.
  let _oslRows = [];
  let _oslLoaded = false;
  let _oslLoadError = '';
  let _oslFBuyer = '';
  let _oslFFrom = '';
  let _oslFTo = '';
  let _osOf = null;
  let _osSaving = false;
  // Standing packing instructions, from /masters so the page never keeps a
  // second copy of what the server decides.
  let _orderDefaults = null;

  // Packing List tab state — the fourth view, and the end of the chain:
  // PI → Order Sheet → Packing List. Two things shape it and neither is true
  // of the tabs above:
  //   * one packing list can ship SEVERAL orders (same consignee), so the
  //     create form starts with an order picker rather than a single parent;
  //   * an order rarely goes out in one lot, so every line is packed against
  //     a balance the server computes from all the live packing lists.
  let _pklRows = [];
  let _pklLoaded = false;
  let _pklLoadError = '';
  let _pklFBuyer = '';
  let _pklFFrom = '';
  let _pklFTo = '';
  // Orders that still have something left to ship, from /packing-list/pending.
  let _plPending = [];
  let _plPendingLoaded = false;
  let _plPendingError = '';
  // null while the list is showing; otherwise the create form's whole state.
  // Values are held HERE rather than read off the DOM at the end, because
  // picking another order re-renders the line table and would otherwise throw
  // away everything already typed into it.
  let _plNew = null;
  let _plSaving = false;
  let _packingDefaults = null;
  // The "click anywhere else to close the Order No. picker" handler lives on
  // document, so it is bound ONCE for the life of the module rather than on
  // every render — the form repaints each time an order is ticked, and a
  // per-render binding would stack up a new listener each time.
  let _plDocCloseBound = false;

  // Revision state — set while the Create tab is being used to re-issue an
  // existing PI rather than raise a new one. { piNo, status } of the parent.
  let _reviseOf = null;

  // New Product modal state.
  let _newProductOpen = false;
  let _newProductPhoto = null;   // data URL, uploaded to Drive on save
  let _newProductSaving = false;

  function _today() { return Utils.todayISO(); }
  const esc = Utils.esc;
  function _num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function _fmtUsd(n) { return (n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  // A rate always reads with at least two decimals ("2.50", never "2.5") and
  // keeps up to four when the figure has them ("5.4405") — a per-piece rate is
  // often set to the third place.
  function _fmtRate(v) {
    const n = parseFloat(String(v ?? '').replace(/,/g, ''));
    if (!Number.isFinite(n)) return String(v ?? '');
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }

  /* ── field helpers (styled like PO/GRN Creation, for a consistent look) ── */
  function _fieldWrap(label, innerHtml, extra) {
    return '<div class="pi-fw" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;' + (extra || '') + '">'
      + '<div style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:8px;">' + esc(label) + '</div>'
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
  function _textareaField(id, label, value, rows) {
    return _fieldWrap(label, '<textarea id="' + id + '" rows="' + (rows || 8) + '" style="' + _inputStyle + 'resize:vertical;line-height:1.5;font-family:inherit;">' + esc(value) + '</textarea>');
  }
  function _sectionTitle(text) {
    return '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:8px 2px -4px;">' + esc(text) + '</div>';
  }

  /* ── Masters (next PI number / recent buyers / boilerplate defaults) ──
     The PI number is scoped to the PI date's financial year ("VTV/052/25-26"),
     so it is re-fetched whenever the date changes — the server assigns the
     real one at submit time regardless, this is only the preview. */
  async function _loadMasters(date) {
    try {
      const data = await Utils.apiFetch('/api/proforma-invoice/masters?date=' + encodeURIComponent(date || _today()));
      if (!data) return;
      _nextPiNumber = data.nextPiNumber;
      _recentBuyers = data.recentBuyers || [];
      _consignees = data.consignees || [];
      if (data.shippingOptions) _shippingOptions = data.shippingOptions;
      if (data.priceTypes) _priceTypes = data.priceTypes;
      if (data.currencies) _currencies = data.currencies;
      if (data.priceDefault) _priceDefault = data.priceDefault;
      if (data.defaults) _defaults = data.defaults;
      if (data.orderDefaults) _orderDefaults = data.orderDefaults;
      if (data.packingDefaults) _packingDefaults = data.packingDefaults;
      if (data.maxItems) _maxItems = data.maxItems;
      if (Array.isArray(data.containers) && data.containers.length) _containers = data.containers;
      if (data.rateSheetUrl) _rateSheetUrl = data.rateSheetUrl;
      _fillContainerSelect();
      _mastersLoaded = true;
      const el = document.getElementById('pic-next-no');
      if (el) el.textContent = _piNoDisplay();
      const terms = document.getElementById('pic-terms');
      if (terms && !terms.value && _defaults) terms.value = (_defaults.terms || []).join('\n');
      _applyShippingOptions();
      // The Add Price screen may already be open and waiting on these two
      // lists. Refill the selects in place rather than re-rendering it — a
      // re-render would throw away any rate already typed.
      _refreshPriceSelects();
      const origin = document.getElementById('pic-origin');
      if (origin && !origin.value && _defaults) origin.value = _defaults.countryOfOrigin || '';
      const validity = document.getElementById('pic-validity');
      if (validity && !validity.value && _defaults) validity.value = _defaults.validity || '';
      const shipment = document.getElementById('pic-shipment-note');
      if (shipment && !shipment.value && _defaults) shipment.value = _defaults.shipmentNote || '';
    } catch (e) {
      Utils.showToast(e.message || 'Failed to load Proforma Invoice masters', 'error');
    }
  }

  /* ── Consignee — free-text input + suggestion dropdown over the export
     team's own buyer master (the fetch_consignee tab of "PI Export (Final)";
     this app has no Buyer/Customer master of its own). Picking one fills the
     rest of the consignee block and the ports, all of which used to be copied
     by hand off an older PI. Buyers seen on past PIs but missing from that
     sheet still show up underneath, name only. ─────────────────────────── */
  function _buyerField() {
    return _fieldWrap('Consignee Name', ''
      + '<input type="text" id="pic-buyer" autocomplete="off" placeholder="M/s. …" style="' + _inputStyle + '" />'
      + '<div id="pic-buyer-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:260px;overflow-y:auto;"></div>');
  }

  function _buyerKey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

  // The master first, then any past-PI buyer it does not already cover.
  function _buyerMatches(q) {
    const hit = (name) => !q || name.toLowerCase().includes(q);
    const inMaster = new Set(_consignees.map(c => _buyerKey(c.name)));
    return _consignees.filter(c => hit(c.name))
      .concat(_recentBuyers.filter(b => !inMaster.has(_buyerKey(b)) && hit(b)).map(b => ({ name: b, recent: true })));
  }

  // Address and Tel./Email belong to the buyer as one block, so they are
  // replaced outright — otherwise switching from a two-line address to a
  // one-line one leaves the previous buyer's second line behind.
  //
  // Port of Discharge and Place of Delivery both come from the buyer — that is
  // where their goods land and where they take delivery, and neither changes
  // much shipment to shipment. Port of Loading deliberately does not: that is
  // ours to choose, and it stays on its own dropdown.
  function _fillFromConsignee(c) {
    const put = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
    put('pic-buyer-addr1', c.address1);
    put('pic-buyer-addr2', c.address2);
    put('pic-buyer-contact', c.contact);
    if (c.portOfDischarge) put('pic-port-discharge', c.portOfDischarge);
    // A dropdown, so it takes a forced selection rather than an assignment —
    // and _fillShippingSelect adds an option for a value the master's own list
    // does not already carry.
    if (c.placeOfDelivery) _fillShippingSelect('pic-place-delivery', _optionsFor('placeOfDelivery'), '', c.placeOfDelivery);
    // Terms of Payment is a dropdown now, so a value has to go in as a forced
    // selection rather than an assignment. (The master's own column is empty
    // top to bottom today; this is here for the day it is not.)
    if (c.paymentTerms) _fillShippingSelect('pic-payment-terms', _optionsFor('paymentTerms'), '', c.paymentTerms);
  }

  /* ── The three shipping fields — dropdowns over the values the consignee
     master already uses, so a PI cannot invent a 4th spelling of DAMMAM.
     "Other…" is still there for a destination the company has not shipped to
     before; it reveals a text box beside the select. ──────────────────── */
  const _OTHER = '__other__';
  // The fields the buyer wants picked from a list rather than typed. Port of
  // Discharge is NOT one of them — it fills in from the consignee and stays a
  // plain text box with suggestions, because it is the one that genuinely
  // varies per shipment (see _dischargeField below). Port of Loading moved off
  // this list too: it is now a text box with the house ports as suggestions
  // and "Mundra Port" pre-filled, so it can simply be typed over.
  const _SHIP_FIELDS = [
    { id: 'pic-payment-terms', key: 'paymentTerms' },
    { id: 'pic-place-delivery', key: 'placeOfDelivery' },
  ];

  // Free text with suggestions, not a dropdown: this one is filled in from the
  // consignee when a buyer is picked, and still has to be typeable over for a
  // shipment going somewhere the buyer does not normally receive at.
  function _dischargeField() {
    return _fieldWrap('Port of Discharge',
      '<input type="text" id="pic-port-discharge" list="pic-port-discharge-list" autocomplete="off" placeholder="e.g. JEBEL ALI" style="' + _inputStyle + '" />'
      + '<datalist id="pic-port-discharge-list"></datalist>'
      + '<div style="font-size:11px;color:#94a3b8;margin-top:5px;">Fills in from the consignee — type over it for a one-off destination.</div>');
  }

  // Same pattern for Port of Loading: starts on the house default but fully
  // editable, with the known ports one keystroke away as suggestions.
  function _polField() {
    return _fieldWrap('Port of Loading',
      '<input type="text" id="pic-port-loading" list="pic-port-loading-list" autocomplete="off" placeholder="e.g. Mundra Port" style="' + _inputStyle + '" />'
      + '<datalist id="pic-port-loading-list"></datalist>'
      + '<div style="font-size:11px;color:#94a3b8;margin-top:5px;">Starts on the usual port — type over it when this shipment loads elsewhere.</div>');
  }

  function _fillPortLoadingList() {
    const list = document.getElementById('pic-port-loading-list');
    if (list) {
      list.innerHTML = (_shippingOptions.portOfLoading || [])
        .map(v => '<option value="' + esc(v) + '"></option>').join('');
    }
    const input = document.getElementById('pic-port-loading');
    if (input && !input.value && _defaults) input.value = _defaults.portOfLoading || '';
  }

  function _selectField(id, label) {
    return _fieldWrap(label,
      '<select id="' + id + '" style="' + _inputStyle + 'background:#fff;cursor:pointer;">'
        + '<option value="">Select…</option>'
      + '</select>'
      + '<input type="text" id="' + id + '-other" placeholder="Type the new one" style="' + _inputStyle + 'margin-top:8px;display:none;" />');
  }

  // Options arrive with the masters, i.e. after the form is already on screen,
  // so the selects are (re)filled rather than rendered complete. Whatever is
  // already chosen survives the refill — a date change reloads the masters and
  // must not reset a half-filled form.
  // `forced` is for a revision loading the parent's own choice: without it the
  // Port of Loading default already sitting in the select would win, since a
  // refill otherwise keeps whatever is selected.
  function _fillShippingSelect(id, values, fallback, forced) {
    const sel = document.getElementById(id);
    if (!sel) return;
    const keep = forced || ((sel.value && sel.value !== _OTHER) ? sel.value : (fallback || ''));
    const all = (keep && !values.includes(keep)) ? values.concat([keep]) : values;
    sel.innerHTML = '<option value="">Select…</option>'
      + all.map(v => '<option value="' + esc(v) + '">' + esc(v) + '</option>').join('')
      + '<option value="' + _OTHER + '">Other…</option>';
    sel.value = keep;
  }

  // Payment terms come straight off the boilerplate (pi-format.js), the two
  // location lists off the consignee master — see _piShippingOptions.
  function _optionsFor(key) {
    if (key === 'paymentTerms') return (_defaults && _defaults.paymentTermsOptions) || [];
    return _shippingOptions[key] || [];
  }

  function _applyShippingOptions() {
    _SHIP_FIELDS.forEach(f => _fillShippingSelect(f.id, _optionsFor(f.key), ''));
    _fillPortLoadingList();
    _fillDischargeList();
  }

  /* ── Term 3's dispatch-days blank ───────────────────────────────────────
     Matches the blank AND whatever was put in it last, so the number can be
     changed as often as the user likes. Kept in step with SHIPMENT_DAYS_RE in
     backend/lib/pi-format.js, which is where the sentence itself lives. */
  const _SHIPMENT_DAYS_RE = /(SHIPMENT TO BE DISPATCHED\s+)(\S+)(\s+DAYS\b)/i;

  function _applyShipmentDays() {
    const daysEl = document.getElementById('pic-shipment-days');
    const termsEl = document.getElementById('pic-terms');
    if (!daysEl || !termsEl) return;
    const days = daysEl.value.trim();
    termsEl.value = termsEl.value.split('\n').map(line => (
      _SHIPMENT_DAYS_RE.test(line) ? line.replace(_SHIPMENT_DAYS_RE, '$1' + (days || '____') + '$3') : line
    )).join('\n');
  }

  // Port of Discharge stays a text input; the master's values just ride along
  // as a datalist so the common ones are one keystroke away.
  function _fillDischargeList() {
    const list = document.getElementById('pic-port-discharge-list');
    if (!list) return;
    list.innerHTML = (_shippingOptions.portOfDischarge || [])
      .map(v => '<option value="' + esc(v) + '"></option>').join('');
  }

  function _bindShippingSelects() {
    _SHIP_FIELDS.forEach(f => {
      const sel = document.getElementById(f.id);
      const other = document.getElementById(f.id + '-other');
      if (!sel || !other) return;
      sel.addEventListener('change', () => {
        const on = sel.value === _OTHER;
        other.style.display = on ? 'block' : 'none';
        if (on) other.focus(); else other.value = '';
      });
    });
  }

  // "Other…" hands the value over to the text box beside the select.
  function _shippingVal(id) {
    const sel = document.getElementById(id);
    if (!sel) return '';
    if (sel.value !== _OTHER) return sel.value.trim();
    const other = document.getElementById(id + '-other');
    return other ? other.value.trim() : '';
  }

  function _bindBuyerField() {
    const input = document.getElementById('pic-buyer');
    const dd = document.getElementById('pic-buyer-dd');
    if (!input || !dd) return;
    let matches = [];
    const showMatches = () => {
      matches = _buyerMatches(input.value.trim().toLowerCase()).slice(0, 30);
      if (!matches.length) { dd.style.display = 'none'; return; }
      dd.innerHTML = matches.map((c, i) => {
        // Where the goods go and how they get there — enough to tell two
        // similarly named establishments apart at a glance.
        const sub = c.recent ? 'From an earlier PI' : [c.placeOfDelivery, [c.portOfLoading, c.portOfDischarge].filter(Boolean).join(' → ')].filter(Boolean).join(' · ');
        return '<div class="pic-buyer-opt" style="padding:7px 12px;cursor:pointer;" data-i="' + i + '">'
          + '<div style="font-size:12.5px;color:#1e293b;">' + esc(c.name) + '</div>'
          + (sub ? '<div style="font-size:11px;color:#94a3b8;margin-top:1px;">' + esc(sub) + '</div>' : '')
        + '</div>';
      }).join('');
      const rect = input.getBoundingClientRect();
      dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = rect.width + 'px';
      dd.style.display = 'block';
    };
    input.addEventListener('input', showMatches);
    input.addEventListener('focus', showMatches);
    // A name typed straight in (a buyer not on either list) still gets its
    // earlier client codes looked up once the box is left.
    input.addEventListener('change', () => { _loadBuyerCodes(input.value.trim()); _loadBuyerSpecs(input.value.trim()); });
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.pic-buyer-opt');
      if (!opt) return;
      const c = matches[Number(opt.dataset.i)];
      if (!c) return;
      input.value = c.name;
      if (!c.recent) _fillFromConsignee(c);
      _loadBuyerCodes(c.name);
      _loadBuyerSpecs(c.name);
      dd.style.display = 'none';
    });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Client product codes ────────────────────────────────────────────────
     The buyer's own code for each of our models, remembered from their
     earlier PIs (the log is scanned server-side). Fetched when the consignee
     is settled and applied to every line that has a model but no code yet —
     and to each line picked after that. Typed-over codes are never touched. */
  async function _loadBuyerCodes(buyerName) {
    const name = String(buyerName || '').trim();
    if (!name || name === _buyerCodesFor) return;
    _buyerCodesFor = name;
    _buyerCodes = {};
    try {
      const data = await Utils.apiFetch('/api/proforma-invoice/buyer-codes?buyer=' + encodeURIComponent(name));
      if (_buyerCodesFor !== name) return;   // the buyer changed again meanwhile
      _buyerCodes = (data && data.codes) || {};
    } catch { return; }
    document.querySelectorAll('#pic-items-tbody .pic-item-row').forEach(_applyBuyerCode);
  }

  function _sizeKey(s) {
    return String(s || '').toLowerCase().replace(/inch(es)?|["'”″]+/g, '').replace(/[^a-z0-9.]+/g, '').replace(/\.0+$/, '');
  }

  function _applyBuyerCode(row) {
    const codeEl = row.querySelector('[data-field="clientCode"]');
    const modelEl = row.querySelector('[data-field="modelNo"]');
    const sizeEl = row.querySelector('[data-field="size"]');
    if (!codeEl || !modelEl || codeEl.value.trim()) return;
    const model = modelEl.value.trim().toLowerCase();
    if (!model) return;
    const code = _buyerCodes[model + '|' + _sizeKey(sizeEl ? sizeEl.value : '')] || _buyerCodes[model] || '';
    if (code) codeEl.value = code;
  }

  /* ── Buyer-specific Per Box Dozen Packing / CBM per Box / Weight per Pc ──
     Same fetch-once-per-buyer, apply-to-every-matching-line pattern as the
     client codes above, just for these three physical specs instead — see
     GET /api/proforma-invoice/buyer-item-specs. Unlike a client code, these
     DO overwrite whatever the product master just filled in (picking a
     product already overwrites a typed value for the same reason — see
     _applyProduct), since a buyer-specific figure is more specific than the
     master's generic one; a further hand-edit after that still wins. */
  async function _loadBuyerSpecs(buyerName) {
    const name = String(buyerName || '').trim();
    if (!name || name === _buyerSpecsFor) return;
    _buyerSpecsFor = name;
    _buyerSpecs = {};
    try {
      const data = await Utils.apiFetch('/api/proforma-invoice/buyer-item-specs?buyer=' + encodeURIComponent(name));
      if (_buyerSpecsFor !== name) return;   // the buyer changed again meanwhile
      _buyerSpecs = (data && data.specs) || {};
    } catch { return; }
    document.querySelectorAll('#pic-items-tbody .pic-item-row').forEach(_applyBuyerSpec);
  }

  function _applyBuyerSpec(row) {
    const modelEl = row.querySelector('[data-field="modelNo"]');
    if (!modelEl) return;
    const model = modelEl.value.trim().toLowerCase();
    if (!model) return;
    const sizeEl = row.querySelector('[data-field="size"]');
    const spec = _buyerSpecs[model + '|' + _sizeKey(sizeEl ? sizeEl.value : '')] || _buyerSpecs[model];
    if (!spec) return;
    const put = (f, v) => { if (!v) return; const el = row.querySelector('[data-field="' + f + '"]'); if (el) el.value = v; };
    put('packing', spec.packing);
    put('cbmPerBox', spec.cbmPerBox);
    put('weightPerPc', spec.weightPerPc);
    _recomputeRow(row);
  }

  /* ── Model-No typeahead per row — same fixed-position dropdown pattern
     used by PO/GRN Creation, but backed by the finished-goods master
     (fetch_product), not PO's raw-material ITEM_CODES. Picking a model fills
     the whole line: name, size, SWG, per-box packing, and the per-box CBM /
     per-piece weight that Qty is multiplied against below. The product photo
     rides along on the row and ends up in the printed PI. ───────────────── */
  let _itemSearchTimer = null;

  // Boxes, CBM and Weight all fall out of Qty once a model is picked, so they
  // are computed rather than typed — but only for fields the user hasn't
  // overridden by hand, since a part-box order is a real thing. The per-box
  // CBM and per-piece weight they are worked from are their own columns now
  // (they used to hide on the row), so a figure the master has wrong can be
  // corrected on the line and the totals follow.
  function _recomputeRow(row) {
    const get = (f) => row.querySelector('[data-field="' + f + '"]');
    const qty = _num(get('qty').value);
    const packing = _num(get('packing').value);
    const cbmPerBox = _num(get('cbmPerBox').value);
    const weightPerPc = _num(get('weightPerPc').value);
    if (qty) {
      const boxesEl = get('boxes'), cbmEl = get('cbm'), weightEl = get('weight');
      let boxes = _num(boxesEl.value);
      if (packing > 0 && boxesEl.dataset.touched !== '1') {
        boxes = Math.round((qty / packing) * 1000) / 1000;
        boxesEl.value = boxes;
      }
      if (cbmPerBox > 0 && boxes > 0 && cbmEl.dataset.touched !== '1') {
        cbmEl.value = (boxes * cbmPerBox).toFixed(4);
      }
      if (weightPerPc > 0 && weightEl.dataset.touched !== '1') {
        weightEl.value = (qty * weightPerPc).toFixed(2);
      }
    }
    _recomputeTotals(row.closest('tbody'));
  }

  /* ── Running totals under an item table ───────────────────────────────
     Qty, boxes, CBM and weight across every line as they are typed, set
     against the container being booked — the question the export team is
     actually asking while they build the PI is "do more or fewer lines fit
     in this box?". Shared by the PI create form and the Order Sheet form
     (both tables carry the same data-field names). ─────────────────────── */
  function _totalsBarHtml(id) {
    return '<div id="' + id + '" style="display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;margin-top:10px;padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:12.5px;color:#475569;">'
      + '<span style="font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#94a3b8;">Running total</span>'
      + '<span><b class="pic-tot-qty" style="color:#0f172a;">0</b> pcs / sets</span>'
      + '<span><b class="pic-tot-boxes" style="color:#0f172a;">0</b> boxes</span>'
      + '<span><b class="pic-tot-cbm" style="color:#0f172a;">0.0000</b> CBM</span>'
      + '<span><b class="pic-tot-weight" style="color:#0f172a;">0.00</b> kgs</span>'
      + '<span style="display:inline-flex;align-items:center;gap:6px;margin-left:auto;">'
        + '<span style="color:#94a3b8;">Container</span>'
        + '<select class="pic-container" style="padding:4px 8px;border:1.5px solid #e2e8f0;border-radius:7px;font-size:12px;background:#fff;cursor:pointer;"></select>'
      + '</span>'
      + '<span class="pic-tot-fill" style="flex-basis:100%;"></span>'
    + '</div>';
  }

  function _fillContainerSelect() {
    document.querySelectorAll('.pic-container').forEach(sel => {
      if (!_containers.length) return;
      const keep = sel.value || _containerKey;
      sel.innerHTML = _containers.map(c => '<option value="' + esc(c.key) + '">' + esc(c.label) + ' · ~' + esc(c.cbm) + ' CBM</option>').join('');
      sel.value = _containers.some(c => c.key === keep) ? keep : _containers[0].key;
      _containerKey = sel.value;
    });
    document.querySelectorAll('#pic-items-tbody, #os-items-tbody').forEach(tb => _recomputeTotals(tb));
  }

  function _recomputeTotals(tbody) {
    if (!tbody) return;
    const bar = tbody.closest('form')?.querySelector('#pic-totals, #os-totals');
    if (!bar) return;
    let qty = 0, boxes = 0, cbm = 0, weight = 0, lines = 0;
    tbody.querySelectorAll('tr').forEach(row => {
      const v = (f) => { const el = row.querySelector('[data-field="' + f + '"]'); return el ? _num(el.value) : 0; };
      const q = v('qty');
      if (!q) return;
      lines++; qty += q; boxes += v('boxes'); cbm += v('cbm'); weight += v('weight');
    });
    const set = (cls, text) => { const el = bar.querySelector(cls); if (el) el.textContent = text; };
    set('.pic-tot-qty', qty.toLocaleString('en-IN'));
    set('.pic-tot-boxes', (Math.round(boxes * 1000) / 1000).toLocaleString('en-IN'));
    set('.pic-tot-cbm', cbm.toFixed(4));
    set('.pic-tot-weight', weight.toFixed(2));
    const fill = bar.querySelector('.pic-tot-fill');
    const sel = bar.querySelector('.pic-container');
    const c = _containers.find(x => x.key === (sel && sel.value)) || null;
    if (!fill) return;
    if (!c || !lines) { fill.innerHTML = ''; return; }
    const cbmPct = c.cbm ? (cbm / c.cbm) * 100 : 0;
    const kgPct = c.kgs ? (weight / c.kgs) * 100 : 0;
    const over = cbmPct > 100 || kgPct > 100;
    const room = c.cbm - cbm;
    const bar1 = (pct, label) => '<div style="display:flex;align-items:center;gap:8px;min-width:220px;flex:1;">'
      + '<span style="width:78px;color:#94a3b8;">' + label + '</span>'
      + '<span style="flex:1;height:8px;background:#e2e8f0;border-radius:4px;overflow:hidden;"><span style="display:block;height:100%;width:' + Math.min(100, pct).toFixed(1) + '%;background:' + (pct > 100 ? '#ef4444' : pct > 90 ? '#f59e0b' : '#22c55e') + ';"></span></span>'
      + '<b style="width:44px;text-align:right;color:' + (pct > 100 ? '#dc2626' : '#0f172a') + ';">' + Math.round(pct) + '%</b>'
      + '</div>';
    fill.innerHTML = '<div style="display:flex;flex-wrap:wrap;gap:8px 24px;align-items:center;">'
      + bar1(cbmPct, 'CBM')
      + bar1(kgPct, 'Weight')
      + '<span style="font-size:12px;color:' + (over ? '#dc2626' : '#475569') + ';">'
        + (over
          ? 'Over the ' + esc(c.label) + ' — ' + (cbmPct > 100 ? (cbm - c.cbm).toFixed(2) + ' CBM' : '') + (cbmPct > 100 && kgPct > 100 ? ' and ' : '') + (kgPct > 100 ? Math.round(weight - c.kgs).toLocaleString('en-IN') + ' kgs' : '') + ' too much'
          : 'Room for about <b>' + room.toFixed(2) + ' CBM</b> more in a ' + esc(c.label))
      + '</span>'
    + '</div>';
  }

  function _bindTotalsBar(bar) {
    if (!bar) return;
    const sel = bar.querySelector('.pic-container');
    if (sel) sel.addEventListener('change', () => { _containerKey = sel.value; _recomputeTotals(bar.closest('form').querySelector('#pic-items-tbody, #os-items-tbody')); });
    _fillContainerSelect();
  }

  function _applyProduct(row, p) {
    const set = (f, v) => { const el = row.querySelector('[data-field="' + f + '"]'); if (el && v) el.value = v; };
    set('itemName', p.itemName);
    set('size', p.size);
    set('swg', p.swg);
    set('packing', p.perBoxPacking);
    // The master's own figures go in even over a typed value — picking a
    // product IS choosing its specification. Anything typed after wins.
    const put = (f, v) => { const el = row.querySelector('[data-field="' + f + '"]'); if (el) { el.value = v || ''; el.dataset.touched = ''; } };
    put('cbmPerBox', p.perBoxCbm);
    put('weightPerPc', p.perPcsWeight);
    row.querySelector('[data-field="imageUrl"]').value = p.imageUrl || '';
    const thumb = row.querySelector('.pic-item-thumb');
    thumb.innerHTML = p.imageUrl
      ? '<img src="' + esc(p.imageUrl) + '" alt="" onerror="this.remove()" style="max-width:44px;max-height:40px;object-fit:contain;border-radius:4px;" />'
      : '<span style="font-size:10px;color:#cbd5e1;">no photo</span>';
    _applyBuyerCode(row);
    _applyBuyerSpec(row);
    _recomputeRow(row);
  }

  function _bindItemCodeInput(input) {
    const row = input.closest('.pic-item-row');
    // Both Model No. and Item Name carry their own dropdown now, so the list
    // has to be the one in THIS cell, not the first one in the row.
    const dd = input.parentElement.querySelector('.pic-item-dd');
    let _lastMatches = [];
    const runSearch = () => {
      clearTimeout(_itemSearchTimer);
      _itemSearchTimer = setTimeout(async () => {
        const q = input.value.trim();
        try {
          const res = await fetch('/api/proforma-invoice/items?q=' + encodeURIComponent(q));
          if (!res.ok) return;
          _lastMatches = await res.json();
          if (!_lastMatches.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = _lastMatches.slice(0, 50).map((m, i) => '<div class="pic-item-opt" style="display:flex;align-items:center;gap:10px;padding:6px 10px;font-size:12.5px;cursor:pointer;border-bottom:1px solid #f8fafc;" data-i="' + i + '">'
            + '<span style="width:40px;height:40px;flex:none;display:grid;place-items:center;background:#f8fafc;border-radius:5px;overflow:hidden;">'
              + (m.imageUrl
                  // A dead thumbnail must not leave a broken-image glyph in the list.
                  ? '<img src="' + esc(m.imageUrl) + '" alt="" onerror="this.remove()" style="max-width:38px;max-height:38px;object-fit:contain;" />'
                  : '')
            + '</span>'
            + '<span><b>' + esc(m.modelNo) + '</b> — ' + esc(m.itemName) + (m.size ? ' <span style="color:#94a3b8;">(size ' + esc(m.size) + ')</span>' : '') + '</span>'
            + '</div>').join('');
          const rect = input.getBoundingClientRect();
          dd.style.top = (rect.bottom + 3) + 'px'; dd.style.left = rect.left + 'px'; dd.style.width = Math.max(rect.width, 360) + 'px';
          dd.style.display = 'block';
        } catch {}
      }, 220);
    };
    input.addEventListener('input', runSearch);
    input.addEventListener('focus', runSearch);
    dd.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('.pic-item-opt');
      if (!opt) return;
      const p = _lastMatches[parseInt(opt.dataset.i, 10)];
      if (!p) return;
      // Picking from either column fills the whole line, Model No. included.
      const codeEl = row.querySelector('[data-field="modelNo"]');
      if (codeEl) codeEl.value = p.modelNo;
      _applyProduct(row, p);
      dd.style.display = 'none';
    });
    window.addEventListener('scroll', (e) => { if (e.target !== dd) dd.style.display = 'none'; }, { capture: true, signal: window.Router.pageSignal() });
    document.addEventListener('click', (e) => { if (e.target !== input) dd.style.display = 'none'; }, { signal: window.Router.pageSignal() });
  }

  /* ── Item rows (Create form) — deliberately NO Rate/Amount column here:
     pricing is a separate, permission-gated step done later. The columns
     mirror the printed PI exactly, minus the two priced ones. ──────────── */
  const _ITEM_COLS = [
    { field: 'modelNo', label: 'Model No.', width: 120, typeahead: true, group: 'Product' },
    { field: 'clientCode', label: 'Client Code', width: 96, group: 'Product' },
    { field: 'itemName', label: 'Item Name', width: 170, typeahead: true, group: 'Product' },
    { field: 'size', label: 'Size', width: 64, group: 'Product' },
    { field: 'swg', label: 'SWG', width: 56, group: 'Product' },
    { field: 'packing', label: 'Per Box Dozen Packing', width: 84, numeric: true, group: 'Packing & Qty' },
    { field: 'qty', label: 'Total Qty (Pcs/Set)', width: 88, numeric: true, group: 'Packing & Qty' },
    { field: 'boxes', label: 'Total Box', width: 72, numeric: true, derived: true, group: 'Packing & Qty' },
    // The per-box and per-piece figures the two totals are multiplied from —
    // from the master, but on the line and editable, so a wrong master figure
    // is a one-cell fix here rather than a wrong PI.
    { field: 'cbmPerBox', label: 'CBM / Box', width: 78, numeric: true, basis: true, group: 'Volume' },
    { field: 'cbm', label: 'Total CBM', width: 80, numeric: true, derived: true, group: 'Volume' },
    { field: 'weightPerPc', label: 'Weight / Pc (Kgs)', width: 82, numeric: true, basis: true, group: 'Weight' },
    { field: 'weight', label: 'Total Weight (Kgs)', width: 88, numeric: true, derived: true, group: 'Weight' },
    { field: 'remarks', label: 'Remarks', width: 100, group: '' },
  ];
  const _cellInput = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;';

  function _itemRowHtml() {
    return '<tr class="pic-item-row" style="border-bottom:1px solid #f1f5f9;">'
      // Photo cell — filled in once a model is picked; also the visual
      // confirmation that the image the PDF will use actually loads.
      + '<td class="pic-c-photo" style="padding:6px;width:56px;text-align:center;">'
        + '<div class="pic-item-thumb" style="width:46px;height:42px;display:grid;place-items:center;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;overflow:hidden;">'
          + '<span style="font-size:10px;color:#cbd5e1;">—</span>'
        + '</div>'
        + (_hasFeature('add_product')
          ? '<button type="button" class="pic-photo-set" title="Add / change this product\'s photo in the product master" style="margin-top:3px;border:none;background:none;padding:0;font-size:10.5px;font-weight:700;color:var(--color-primary);cursor:pointer;white-space:nowrap;">📷 Photo</button>'
            + '<input type="file" class="pic-photo-file" accept="image/*" style="display:none;" />'
          : '')
        + '<input type="hidden" data-field="imageUrl" />'
      + '</td>'
      + _ITEM_COLS.map(c => '<td class="pic-c-' + c.field + '" data-l="' + esc(c.label) + '" style="padding:6px;min-width:' + c.width + 'px;' + (c.typeahead ? 'position:relative;' : '') + '">'
          + '<input type="text" ' + (c.typeahead ? 'class="pic-item-code" autocomplete="off" ' : '') + (c.numeric ? 'inputmode="decimal" ' : '')
            + (c.derived ? 'class="pic-derived" ' : '')
            + 'data-field="' + c.field + '" aria-label="' + esc(c.label) + '" placeholder="' + esc(c.label) + '" style="' + _cellInput + (c.numeric ? 'text-align:right;' : '') + '" />'
          + (c.typeahead ? '<div class="pic-item-dd" style="display:none;position:fixed;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:260px;overflow-y:auto;"></div>' : '')
        + '</td>').join('')
      + '<td class="pic-c-rm" style="padding:6px;text-align:center;"><button type="button" class="pic-item-remove" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;line-height:1;" title="Remove row">×</button></td>'
    + '</tr>';
  }

  // One header cell per run of columns sharing a group, so 13 inputs read
  // as four blocks instead of one long row.
  function _itemGroupsHeadHtml() {
    const runs = [];
    _ITEM_COLS.forEach(c => {
      const last = runs[runs.length - 1];
      if (last && last.group === c.group) last.span++;
      else runs.push({ group: c.group, span: 1 });
    });
    return '<th></th>' + runs.map(g => '<th colspan="' + g.span + '" scope="colgroup" class="pic-th-group">' + esc(g.group) + '</th>').join('') + '<th></th>';
  }

  function _itemsTableHtml() {
    const minWidth = _ITEM_COLS.reduce((sum, c) => sum + c.width, 0) + 120;
    return '<div class="pic-items-wrap" style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table class="pic-items-tbl" style="width:100%;border-collapse:collapse;min-width:' + minWidth + 'px;">'
        + '<thead>'
          + '<tr class="pic-items-groups">' + _itemGroupsHeadHtml() + '</tr>'
          + '<tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + '<th scope="col" class="pic-th">Photo</th>'
          // th padding = cell padding (6px) + input padding (8px) + border, so
          // each header starts exactly where its input's text does; numeric
          // columns are right-aligned like their inputs.
          + _ITEM_COLS.map(c => '<th scope="col" class="pic-th' + (c.numeric ? ' pic-th-num' : '') + '">' + esc(c.label) + '</th>').join('')
          + '<th scope="col"><span class="sr-only">Remove</span></th>'
        + '</tr></thead>'
        + '<tbody id="pic-items-tbody">' + _itemRowHtml() + '</tbody>'
      + '</table>'
    + '</div>'
    + _totalsBarHtml('pic-totals')
    + '<p style="font-size:var(--text-sm);color:var(--text-secondary);margin:8px 2px 0;line-height:1.5;">Click into Model No. or Item Name to pick from the product list (type to narrow it down) — the name, size, SWG, packing, CBM per box, weight per piece and photo fill in from the product master; Total Box, CBM and Weight are then worked out from Qty. Type over any of them to override. Client Code is the buyer\'s own code for the line and fills in from their earlier PIs where one is known. The rate, its basis and its currency are added later by an authorized user.</p>';
  }

  function _bindItemRow(rowEl) {
    rowEl.querySelectorAll('.pic-item-code').forEach(_bindItemCodeInput);
    _bindPhotoSet(rowEl);

    // Qty (or a corrected packing, CBM per box or weight per piece)
    // re-derives the three computed columns…
    ['qty', 'packing', 'cbmPerBox', 'weightPerPc'].forEach(f => {
      rowEl.querySelector('[data-field="' + f + '"]').addEventListener('input', () => _recomputeRow(rowEl));
    });
    // …until the user types in one of them, which pins it for good. The
    // running total still has to follow the typed figure.
    rowEl.querySelectorAll('.pic-derived').forEach(el => {
      el.addEventListener('input', () => { el.dataset.touched = '1'; _recomputeTotals(rowEl.closest('tbody')); });
    });
    // A model typed by hand (rather than picked) still gets the buyer's code.
    rowEl.querySelector('[data-field="modelNo"]').addEventListener('change', () => _applyBuyerCode(rowEl));

    const removeBtn = rowEl.querySelector('.pic-item-remove');
    removeBtn.addEventListener('click', () => {
      const tbody = document.getElementById('pic-items-tbody');
      if (tbody.querySelectorAll('.pic-item-row').length <= 1) { Utils.showToast('At least one item row is required', 'warning'); return; }
      rowEl.remove();
      _recomputeTotals(tbody);
    });
  }

  /* A product already in the master but with no photo (or a wrong one):
     pick a picture on the line and it is saved to the master — this model,
     plus the same item's other sizes that have none yet — and shows here. */
  function _bindPhotoSet(rowEl) {
    const btn = rowEl.querySelector('.pic-photo-set');
    const file = rowEl.querySelector('.pic-photo-file');
    if (!btn || !file) return;
    btn.addEventListener('click', () => {
      if (!rowEl.querySelector('[data-field="modelNo"]').value.trim()) { Utils.showToast('Pick the product (Model No.) on this line first', 'warning'); return; }
      file.value = '';
      file.click();
    });
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      const modelNo = rowEl.querySelector('[data-field="modelNo"]').value.trim();
      btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const photo = await Utils.readOriginalImage(f, 512 * 1024, 900);
        const r = await Utils.apiFetch('/api/proforma-invoice/products/photo', { method: 'POST', body: JSON.stringify({ modelNo, photo }) });
        // Every line on this PI with one of the updated models picks it up.
        const set = new Set((r.models || [modelNo]).map(m => m.toLowerCase()));
        document.querySelectorAll('#pic-items-tbody .pic-item-row').forEach(row => {
          const m = row.querySelector('[data-field="modelNo"]').value.trim().toLowerCase();
          if (row !== rowEl && !set.has(m)) return;
          row.querySelector('[data-field="imageUrl"]').value = r.imageUrl;
          const thumb = row.querySelector('.pic-item-thumb');
          if (thumb) thumb.innerHTML = '<img src="' + esc(r.imageUrl) + '" alt="" onerror="this.remove()" style="max-width:44px;max-height:40px;object-fit:contain;border-radius:4px;" />';
        });
        const others = (r.models || []).filter(m => m.toLowerCase() !== modelNo.toLowerCase());
        Utils.showToast('Photo saved for ' + modelNo + (others.length ? ' and ' + others.length + ' other size' + (others.length === 1 ? '' : 's') + ' (' + others.join(', ') + ')' : ''), 'success');
      } catch (err) {
        Utils.showToast(err.message || 'Could not save the photo', 'error');
      } finally {
        btn.disabled = false; btn.textContent = '📷 Photo';
      }
    });
  }

  function _bindAllItemRows() {
    document.querySelectorAll('#pic-items-tbody .pic-item-row').forEach(_bindItemRow);
  }

  /* ── New Product — adds a finished good to the shared product master so it
     is pickable straight away, here and on every future PI. The photo is
     uploaded to Drive server-side and stored as the same thumbnail URL the
     existing rows use. ─────────────────────────────────────────────────── */
  const _NP_FIELDS = [
    { id: 'np-model', label: 'Model No.', key: 'modelNo', required: true, placeholder: 'e.g. NMJB-7' },
    { id: 'np-name', label: 'Item Name', key: 'itemName', required: true, placeholder: 'e.g. New Milk Jug Bright' },
    { id: 'np-size', label: 'Size', key: 'size', placeholder: 'e.g. 7' },
    { id: 'np-swg', label: 'SWG', key: 'swg', placeholder: 'e.g. 1.22' },
    { id: 'np-packing', label: 'Per Box Packing (pcs)', key: 'perBoxPacking', placeholder: 'e.g. 36' },
    { id: 'np-cbm', label: 'Per Box CBM', key: 'perBoxCbm', placeholder: 'e.g. 0.0419' },
    { id: 'np-weight', label: 'Per Pcs Weight (kg)', key: 'perPcsWeight', placeholder: 'e.g. 0.17' },
  ];

  function _renderNewProductModal() {
    const host = document.getElementById('pi-product-modal');
    if (!host) return;
    if (!_newProductOpen) { host.innerHTML = ''; return; }

    host.innerHTML = '<div class="pi-sheet-ov" style="position:fixed;inset:0;background:rgba(15,23,42,.5);display:grid;place-items:center;z-index:60;padding:16px;overflow-y:auto;" id="np-backdrop">'
      + '<div class="pi-sheet" style="background:#fff;border-radius:18px;width:100%;max-width:640px;box-shadow:0 24px 64px rgba(0,0,0,.18);overflow:hidden;" onclick="event.stopPropagation()">'
        + '<div style="padding:20px 24px 16px;border-bottom:1px solid #f1f5f9;display:flex;align-items:center;gap:12px;">'
          + '<div style="flex:1;"><div style="font-size:15px;font-weight:700;color:#1e293b;">New Product</div>'
            + '<div style="font-size:12px;color:#94a3b8;margin-top:1px;">Saved to the shared product master — available on every PI from now on.</div></div>'
          // type="button" is load-bearing: this modal lives INSIDE the PI
          // form, and a bare <button> defaults to submit — clicking the ×
          // used to create the PI.
          + '<button type="button" id="np-close" style="background:transparent;border:none;cursor:pointer;width:32px;height:32px;border-radius:8px;display:grid;place-items:center;color:#94a3b8;">'
            + '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
          + '</button>'
        + '</div>'
        + '<div class="pi-sheet-body" style="padding:22px 24px;max-height:65vh;overflow-y:auto;display:flex;flex-direction:column;gap:14px;">'
          + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;">'
            + _NP_FIELDS.map(f => _fieldWrap(f.label + (f.required ? ' *' : ''),
                '<input type="text" id="' + f.id + '" placeholder="' + esc(f.placeholder || '') + '" style="' + _inputStyle + '" />')).join('')
          + '</div>'
          + _fieldWrap('Product Photo',
              '<div style="display:flex;align-items:center;gap:14px;">'
                + '<div id="np-preview" style="width:76px;height:70px;flex:none;display:grid;place-items:center;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">'
                  + (_newProductPhoto
                      ? '<img src="' + esc(_newProductPhoto) + '" alt="" style="max-width:72px;max-height:66px;object-fit:contain;" />'
                      : '<span style="font-size:10.5px;color:#cbd5e1;">no photo</span>')
                + '</div>'
                + '<div style="flex:1;">'
                  + '<input type="file" id="np-photo" accept="image/*" style="font-size:12.5px;" />'
                  + '<div style="font-size:11.5px;color:#94a3b8;margin-top:6px;">Shown on the printed PI next to this item. Optional — you can add it later.</div>'
                + '</div>'
              + '</div>')
        + '</div>'
        + '<div class="pi-sheet-foot" style="padding:16px 24px;border-top:1px solid #f1f5f9;display:flex;justify-content:flex-end;gap:10px;">'
          + '<button type="button" id="np-cancel" style="padding:9px 18px;border-radius:9px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:13px;font-weight:700;cursor:pointer;">Cancel</button>'
          + '<button type="button" id="np-save" style="padding:9px 22px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13px;font-weight:700;cursor:pointer;">Save Product</button>'
        + '</div>'
      + '</div>'
    + '</div>';

    const close = () => { _newProductOpen = false; _newProductPhoto = null; _renderNewProductModal(); };
    document.getElementById('np-backdrop').addEventListener('click', close);
    document.getElementById('np-close').addEventListener('click', close);
    document.getElementById('np-cancel').addEventListener('click', close);
    document.getElementById('np-photo').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      // 900px is plenty for a cell-sized picture on an A4 page, and keeps the
      // request well inside the server's 10mb JSON limit.
      _newProductPhoto = await Utils.readOriginalImage(file, 512 * 1024, 900);
      const prev = document.getElementById('np-preview');
      prev.innerHTML = _newProductPhoto
        ? '<img src="' + esc(_newProductPhoto) + '" alt="" style="max-width:72px;max-height:66px;object-fit:contain;" />'
        : '<span style="font-size:10.5px;color:#cbd5e1;">no photo</span>';
    });
    document.getElementById('np-save').addEventListener('click', _saveNewProduct);
  }

  async function _saveNewProduct() {
    if (_newProductSaving) return;
    const payload = { photo: _newProductPhoto || undefined };
    for (const f of _NP_FIELDS) payload[f.key] = document.getElementById(f.id).value.trim();
    if (!payload.modelNo || !payload.itemName) { Utils.showToast('Model No. and Item Name are required', 'error'); return; }

    _newProductSaving = true;
    const btn = document.getElementById('np-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const result = await Utils.apiFetch('/api/proforma-invoice/products', { method: 'POST', body: JSON.stringify(payload) });
      if (result.pending) {
        // Not in the master yet — the approver has to accept it first, so
        // there is nothing to drop onto this PI.
        Utils.showToast('Product ' + result.product.modelNo + ' sent for approval — it can be picked once approved'
          + (result.photoSaved ? '' : ' (photo upload failed)'), 'success');
        _newProductOpen = false; _newProductPhoto = null;
        _renderNewProductModal();
        return;
      }
      Utils.showToast('Product ' + result.product.modelNo + ' added'
        + (result.photoSaved ? '' : ' — photo upload failed, add it later'), result.photoSaved ? 'success' : 'warning');
      _newProductOpen = false; _newProductPhoto = null;
      _renderNewProductModal();
      // Drop it straight onto the PI being written, so adding a product and
      // using it is one motion rather than two.
      _useProductOnFirstFreeRow(result.product);
    } catch (err) {
      Utils.showToast(err.message || 'Failed to add product', 'error');
      btn.disabled = false; btn.textContent = 'Save Product';
    } finally {
      _newProductSaving = false;
    }
  }

  /* ── Revision — the Create tab, pre-filled from the PI being re-issued ──
     The buyer asked for changes, so everything starts as it was and only what
     they asked about gets touched. ────────────────────────────────────── */
  // What the auto-assigned number field shows. While revising, the next NEW
  // PI number is the wrong answer — the revision keeps its parent's number.
  // A preview either way: the server assigns the real one at submit.
  function _piNoDisplay() {
    if (!_reviseOf) return _nextPiNumber || 'Loading…';
    return _nextRevNo(_reviseOf.piNo);
  }

  function _nextRevNo(piNo) {
    const m = /^(.*?)\s+R(\d+)$/i.exec(piNo);
    return m ? m[1] + ' R' + (parseInt(m[2], 10) + 1) : piNo + ' R1';
  }

  function _startRevise(row) {
    _reviseOf = { piNo: row.piNo, status: row.status };
    _view = 'create';
    renderPage();
    _prefillForm(row.form || {});
    _loadBuyerCodes((row.form || {}).buyerName);
    _loadBuyerSpecs((row.form || {}).buyerName);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* A recurring order: a fresh PI (new number, today's date) started from an
     old one's consignee, terms and items. Order No. and Target Date are left
     blank — they are what changes each time. Prices are set again as usual. */
  function _startDuplicate(row) {
    _reviseOf = null;
    _view = 'create';
    renderPage();
    const form = Object.assign({}, row.form || {}, { date: _today(), orderNo: '', targetDate: '' });
    _prefillForm(form);
    _loadBuyerCodes(form.buyerName);
    _loadBuyerSpecs(form.buyerName);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    Utils.showToast('Copied from ' + row.piNo + ' — enter the new Order No. / PO and check the items, then Save', 'success');
  }

  function _cancelRevise() {
    _reviseOf = null;
    _view = 'create';
    renderPage();
  }

  function _prefillForm(form) {
    const put = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
    put('pic-date', form.date || _today());
    put('pic-order-no', form.orderNo);
    put('pic-port-discharge', form.portOfDischarge);
    put('pic-target-date', form.targetDate);
    put('pic-buyer', form.buyerName);
    put('pic-buyer-trn', form.buyerTrn);
    put('pic-buyer-addr1', form.buyerAddress1);
    put('pic-buyer-addr2', form.buyerAddress2);
    put('pic-buyer-contact', form.buyerContact);
    put('pic-origin', form.countryOfOrigin);
    put('pic-shipment-note', form.shipmentNote);
    put('pic-validity', form.validity);
    put('pic-terms', (form.terms || []).join('\n'));
    // Lift the parent's dispatch days back into their own box, so changing
    // them on the revision is one edit rather than a hunt through the terms.
    const daysEl = document.getElementById('pic-shipment-days');
    const daysMatch = _SHIPMENT_DAYS_RE.exec((form.terms || []).join('\n'));
    if (daysEl && daysMatch && !/^_+$/.test(daysMatch[2])) daysEl.value = daysMatch[2];
    const decl = document.getElementById('pic-declaration');
    if (decl) decl.checked = form.includeDeclaration !== false;

    // The parent's ports may pre-date the dropdowns (or be spelled a way the
    // master no longer lists), so they are passed as the value to keep —
    // _fillShippingSelect adds an option for anything it does not already have.
    _SHIP_FIELDS.forEach(f => _fillShippingSelect(f.id, _optionsFor(f.key), '', form[f.key] || ''));
    // A text box now, so the parent's port goes in as a plain value — set it
    // BEFORE the list fill, which only applies the default to an empty box.
    put('pic-port-loading', form.portOfLoading);
    _fillPortLoadingList();
    _fillDischargeList();

    const noEl = document.getElementById('pic-next-no');
    if (noEl) noEl.textContent = _piNoDisplay();

    _prefillItems(Array.isArray(form.items) ? form.items : []);
  }

  function _prefillItems(items) {
    const tbody = document.getElementById('pic-items-tbody');
    if (!tbody) return;
    tbody.innerHTML = (items.length ? items : [null]).map(() => _itemRowHtml()).join('');
    Array.from(tbody.querySelectorAll('.pic-item-row')).forEach((row, i) => {
      const it = items[i];
      if (it) {
        _ITEM_COLS.forEach(c => {
          const el = row.querySelector('[data-field="' + c.field + '"]');
          if (el) el.value = it[c.field] ?? '';
        });
        row.querySelector('[data-field="imageUrl"]').value = it.imageUrl || '';
        const thumb = row.querySelector('.pic-item-thumb');
        if (thumb) {
          thumb.innerHTML = it.imageUrl
            ? '<img src="' + esc(it.imageUrl) + '" alt="" onerror="this.remove()" style="max-width:44px;max-height:40px;object-fit:contain;border-radius:4px;" />'
            : '<span style="font-size:10px;color:#cbd5e1;">no photo</span>';
        }
        // A parent raised before the per-box CBM and per-piece weight were
        // stored with the line: back them out of its own totals, so changing
        // Qty — far and away the commonest reason a buyer asks for a revision
        // — still re-derives Box/CBM/Weight instead of leaving the old PI's
        // figures behind.
        const qty = _num(it.qty), boxes = _num(it.boxes), cbm = _num(it.cbm), weight = _num(it.weight);
        const cbmEl = row.querySelector('[data-field="cbmPerBox"]');
        if (cbmEl && !cbmEl.value && boxes > 0 && cbm > 0) cbmEl.value = String(Math.round((cbm / boxes) * 100000) / 100000);
        const wEl = row.querySelector('[data-field="weightPerPc"]');
        if (wEl && !wEl.value && qty > 0 && weight > 0) wEl.value = String(Math.round((weight / qty) * 1000) / 1000);
      }
      _bindItemRow(row);
    });
    _recomputeTotals(tbody);
  }

  function _reviseBannerHtml() {
    if (!_reviseOf) return '';
    return '<div class="pi-banner" style="display:flex;align-items:flex-start;gap:12px;padding:12px 16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;">'
      + '<div style="flex:1;">'
        + '<div style="font-size:13px;font-weight:700;color:#1e40af;">Revising ' + esc(_reviseOf.piNo) + '</div>'
        + '<div style="font-size:12px;color:#3b6fc4;margin-top:2px;">Saving issues the next revision of this same number. '
          + esc(_reviseOf.piNo) + ' is marked Superseded and keeps its own PDF as the record of what was first offered'
          + (_reviseOf.status === 'Priced' ? '. Rates carry over for every line whose model and size you leave unchanged (rewording the item name is fine); a new or re-specced line comes through unpriced. To change a rate, use Edit Price instead.' : '.')
        + '</div>'
      + '</div>'
      + '<button type="button" id="pic-revise-cancel" style="padding:6px 12px;border-radius:8px;background:#fff;border:1.5px solid #bfdbfe;color:#1e40af;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">Start a new PI instead</button>'
    + '</div>';
  }

  function _useProductOnFirstFreeRow(product) {
    const tbody = document.getElementById('pic-items-tbody');
    if (!tbody) return;
    let row = Array.from(tbody.querySelectorAll('.pic-item-row'))
      .find(r => !r.querySelector('[data-field="modelNo"]').value.trim());
    if (!row) {
      tbody.insertAdjacentHTML('beforeend', _itemRowHtml());
      row = tbody.lastElementChild;
      _bindItemRow(row);
    }
    row.querySelector('[data-field="modelNo"]').value = product.modelNo;
    _applyProduct(row, product);
  }

  /* ── Header fields (Create form), grouped the way the printed PI reads:
     invoice details, then consignee, then shipping. ─────────────────────── */
  const _grid = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;';

  function _invoiceFieldsHtml() {
    // Target Date is not printed on the PI — it goes to the export team's
    // follow-up tracker, which wants a date to chase against. Optional; blank
    // just leaves that cell for the team. The tracker's owner column is no
    // longer asked for either: every PI opens against FMS_TRACKER's
    // defaultAssignee (see backend/lib/pi-format.js).
    return '<div style="' + _grid + '">'
      + _textField('pic-date', 'PI Date', { type: 'date', value: _today() })
      + _readonlyField('pic-next-no', _reviseOf ? 'Pro. Invoice No. (revision)' : 'Pro. Invoice No. (auto-assigned)', _piNoDisplay())
      + _textField('pic-order-no', 'Order No.', { placeholder: 'Buyer order reference' })
      + _selectField('pic-payment-terms', 'Terms of Payment')
      + _textField('pic-target-date', 'Target Date', { type: 'date' })
    + '</div>';
  }

  function _consigneeFieldsHtml() {
    return '<div style="' + _grid + '">'
      + _buyerField()
      + _textField('pic-buyer-trn', 'TRN / Tax Reg. No.', { placeholder: 'e.g. TRN NO: 100502326000003' })
      + _textField('pic-buyer-addr1', 'Address Line 1', { placeholder: 'P.O. Box, plot, block…' })
      + _textField('pic-buyer-addr2', 'Address Line 2', { placeholder: 'Area, city, country' })
      + _textField('pic-buyer-contact', 'Tel. / Email', { placeholder: 'TEL: +971 … , Email: …' })
    + '</div>';
  }

  function _shippingFieldsHtml() {
    return '<div style="' + _grid + '">'
      + _polField()
      + _dischargeField()
      + _selectField('pic-place-delivery', 'Place of Delivery')
      + _textField('pic-origin', 'Country of Origin of Goods', { value: _defaults ? _defaults.countryOfOrigin : '' })
      + _textField('pic-shipment-note', 'Shipment / Container Note', { value: _defaults ? _defaults.shipmentNote : '' })
    + '</div>';
  }

  function _footerFieldsHtml() {
    return '<div style="' + _grid + '">'
      + _textField('pic-validity', 'Price Validity', { value: _defaults ? _defaults.validity : '', placeholder: 'e.g. 03 WORKING DAYS' })
      // Term 3 reads "…DISPATCHED ____ DAYS FROM RECEIPT OF CONFIRMATION AND
      // ADVANCE PAYMENT." — this box is what fills the blank. It writes
      // straight into the terms below rather than being spliced in at submit,
      // so the textarea stays exactly what the buyer will read.
      + _fieldWrap('Shipment in (days)',
          '<input type="text" id="pic-shipment-days" inputmode="numeric" autocomplete="off" placeholder="e.g. 45" style="' + _inputStyle + '" />'
          + '<div style="font-size:11px;color:#94a3b8;margin-top:5px;">Fills the blank in term 3 below.</div>')
      + _fieldWrap('Declaration', '<label style="display:flex;align-items:flex-start;gap:9px;font-size:12.5px;color:#475569;cursor:pointer;line-height:1.45;">'
          + '<input type="checkbox" id="pic-declaration" checked style="margin-top:2px;" />'
          + '<span>Print the non-Israeli origin / material declaration (required by most Gulf buyers).</span>'
        + '</label>')
    + '</div>'
    + '<div style="margin-top:14px;">'
      + _textareaField('pic-terms', 'Terms & Conditions (one per line, printed as-is)', _defaults ? (_defaults.terms || []).join('\n') : '', 9)
      // One-off terms for THIS PI only — they go into the textarea above (so
      // they print like any other term) without touching the standard list,
      // which comes back untouched on the next PI.
      + '<div class="pi-btnrow" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center;">'
        + '<input type="text" id="pic-new-term" autocomplete="off" placeholder="Add a temporary term / condition for this PI only…" style="' + _inputStyle + 'flex:1;min-width:220px;width:auto;" />'
        + '<button type="button" id="pic-add-term" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid var(--color-primary);color:var(--color-primary);font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap;">+ Add Term</button>'
        + '<button type="button" id="pic-reset-terms" title="Put the standard terms back, dropping any added or edited lines" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;">Reset to standard terms</button>'
      + '</div>'
    + '</div>';
  }

  function _bindTermsButtons() {
    const addBtn = document.getElementById('pic-add-term');
    const resetBtn = document.getElementById('pic-reset-terms');
    const newTerm = document.getElementById('pic-new-term');
    const termsEl = document.getElementById('pic-terms');
    if (!addBtn || !termsEl) return;
    addBtn.addEventListener('click', () => {
      const t = newTerm.value.trim();
      if (!t) { newTerm.focus(); return; }
      termsEl.value = (termsEl.value.replace(/\n+$/, '') + '\n' + t).replace(/^\n+/, '');
      newTerm.value = '';
      newTerm.focus();
      // The new line may carry the term-3 blank; keep it consistent.
      _applyShipmentDays();
    });
    if (resetBtn) resetBtn.addEventListener('click', () => {
      termsEl.value = _defaults ? (_defaults.terms || []).join('\n') : '';
      _applyShipmentDays();
    });
  }

  /* ── Tabs (Create + PI List, same in-page-tab pattern as PO/GRN Creation) ── */
  function _tabTab(label, active, extraAttrs) {
    return '<button type="button" role="tab" aria-selected="' + (active ? 'true' : 'false') + '" ' + extraAttrs + ' style="'
      + 'padding:9px 16px;border:none;cursor:pointer;font-size:13px;font-weight:' + (active ? 700 : 600) + ';border-radius:8px 8px 0 0;'
      + 'background:' + (active ? 'var(--color-primary-light)' : 'transparent') + ';'
      + 'color:' + (active ? 'var(--color-primary-strong)' : 'var(--text-secondary)') + ';'
      + 'border-bottom:2.5px solid ' + (active ? 'var(--color-primary)' : 'transparent') + ';margin-bottom:-1px;'
      + '">' + esc(label) + '</button>';
  }

  function _tabsHtml() {
    const views = _allowedViews();
    const tab = (v, label, cls) => views.includes(v) ? _tabTab(label, _view === v, 'class="' + cls + '"') : '';
    return '<div class="pi-tabs" role="tablist" aria-label="Proforma invoice views" style="display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid var(--border-base);">'
      + tab('create', 'Create PI', 'pic-create-tab')
      + tab('list', 'PI List', 'pic-list-tab')
      + tab('orders', 'Order Sheets', 'pic-orders-tab')
      + tab('packing', 'Packing List', 'pic-packing-tab')
    + '</div>';
  }

  /* ── Submit (Create) ────────────────────────────────────────────────── */
  function _collectItems() {
    return Array.from(document.querySelectorAll('#pic-items-tbody .pic-item-row')).map(row => {
      const item = {};
      _ITEM_COLS.forEach(c => { item[c.field] = row.querySelector('[data-field="' + c.field + '"]').value.trim(); });
      // Not a visible column — it rides along from the product master so the
      // printed PI can show the photo.
      item.imageUrl = row.querySelector('[data-field="imageUrl"]').value.trim();
      return item;
    }).filter(it => it.modelNo || it.itemName);
  }

  async function _submit(e) {
    e.preventDefault();
    const val = (id) => document.getElementById(id).value.trim();
    const date = document.getElementById('pic-date').value;
    const buyerName = val('pic-buyer');
    const items = _collectItems();

    if (!date) { Utils.showToast('PI Date is required', 'error'); return; }
    if (!buyerName) { Utils.showToast('Consignee Name is required', 'error'); return; }
    // "SHIPMENT TO BE DISPATCHED ____ DAYS" going out to a buyer as-is is a
    // visible defect, so the blank has to be filled or the line removed.
    const termsText = val('pic-terms');
    if (/SHIPMENT TO BE DISPATCHED\s+_+\s+DAYS/i.test(termsText)) {
      Utils.showToast('Fill in Shipment in (days) — term 3 still has a blank in it', 'error');
      document.getElementById('pic-shipment-days')?.focus();
      return;
    }
    if (!items.length) { Utils.showToast('Add at least one item', 'error'); return; }
    if (items.length > _maxItems) { Utils.showToast('The PI template holds ' + _maxItems + ' item rows — this PI has ' + items.length, 'error'); return; }

    const payload = {
      date, buyerName, items,
      orderNo: val('pic-order-no'),
      paymentTerms: _shippingVal('pic-payment-terms'),
      buyerTrn: val('pic-buyer-trn'),
      buyerAddress1: val('pic-buyer-addr1'),
      buyerAddress2: val('pic-buyer-addr2'),
      buyerContact: val('pic-buyer-contact'),
      portOfLoading: val('pic-port-loading'),
      portOfDischarge: val('pic-port-discharge'),
      placeOfDelivery: _shippingVal('pic-place-delivery'),
      countryOfOrigin: val('pic-origin'),
      shipmentNote: val('pic-shipment-note'),
      validity: val('pic-validity'),
      targetDate: document.getElementById('pic-target-date').value,
      terms: val('pic-terms').split('\n').map(t => t.trim()).filter(Boolean),
      includeDeclaration: document.getElementById('pic-declaration').checked,
    };

    const revising = _reviseOf;
    const url = revising
      ? '/api/proforma-invoice/revise?piNo=' + encodeURIComponent(revising.piNo)
      : '/api/proforma-invoice';

    const btn = document.getElementById('pic-submit-btn');
    btn.disabled = true; btn.textContent = revising ? 'Issuing revision…' : 'Creating…';
    try {
      _listsStale(); // a new PI / order / packing list → the list tabs fetch again
      const result = await Utils.apiFetch(url, { method: 'POST', body: JSON.stringify(payload) });
      const warnings = [];
      if (!result.pdfLink) warnings.push('PDF export failed');
      if (result.fmsTracked === false) warnings.push('Export Marketing FMS row not added');
      if (revising) {
        // Whether the rates survived decides what happens next, so it is said
        // outright rather than left to be discovered on the list.
        Utils.showToast('PI ' + result.piNumber + ' issued — ' + revising.piNo + ' is now Superseded'
          + (warnings.length ? ' (' + warnings.join('; ') + ')' : '')
          + (result.status === 'Priced' ? '. Rates carried over.' : '. Needs pricing.'),
          warnings.length ? 'warning' : 'success');
        _reviseOf = null;
        _view = 'list';
      } else {
        Utils.showToast('PI ' + result.piNumber + ' created'
          + (warnings.length ? ' — ' + warnings.join('; ') + ' (PI itself is saved)' : ' — PDF saved to Drive, FMS row opened'),
          warnings.length ? 'warning' : 'success');
      }
      await _loadMasters(date);
      renderPage();
    } catch (err) {
      Utils.showToast(err.message || (revising ? 'Failed to issue the revision' : 'Failed to create Proforma Invoice'), 'error');
      btn.disabled = false; btn.textContent = revising ? 'Issue Revision' : 'Create Proforma Invoice';
    }
  }

  /* ── PI List (in-page tab) — read-only history from the ERP PI Log tab ── */
  /* Tab switches used to refetch every list on every click — each a full read
     of its Google Sheet log (the PI List tab also re-read the order log for
     its badge), so PI List → Orders → PI List read the order log three times.
     A list fetched less than LIST_FRESH_MS ago is now repainted from memory;
     Refresh, a row action, or creating a PI / order / packing list (which
     calls _listsStale) still fetches. */
  const LIST_FRESH_MS = 60 * 1000;
  const _fetchedAt = { pil: 0, osl: 0, pkl: 0 };
  function _listsStale() { _fetchedAt.pil = 0; _fetchedAt.osl = 0; _fetchedAt.pkl = 0; }
  const _isFresh = (k, loaded, err) => loaded && !err && Date.now() - _fetchedAt[k] < LIST_FRESH_MS;

  async function _pilLoad() {
    _pilLoaded = false;
    _pilLoadError = '';
    _pilRenderTable();
    try {
      _pilRows = await Utils.apiFetch('/api/proforma-invoice/list') || [];
      _fetchedAt.pil = Date.now();
    } catch (e) {
      _fetchedAt.pil = 0;
      _pilRows = [];
      _pilLoadError = e.message || 'Failed to load Proforma Invoices';
    }
    _pilLoaded = true;
    _pilRenderTable();
  }

  // "VTV/001/26-27 R2" and "VTV/001/26-27" are one PI's paper trail, keyed by
  // the number without its revision suffix — the same shape _piNoDisplay()
  // builds a revision number from.
  function _piFamilyOf(piNo) {
    const m = /^(.*?)\s+R\d+$/i.exec(String(piNo || ''));
    return m ? m[1] : String(piNo || '');
  }
  function _piRevisionOf(piNo) {
    const m = /^.*?\s+R(\d+)$/i.exec(String(piNo || ''));
    return m ? parseInt(m[1], 10) : 0;
  }

  // The filtered list as it is actually drawn: each family's superseded PIs
  // fold in under the live one that replaced them, hidden until its number is
  // clicked. A superseded PI is history — still reachable, still holding its
  // own PDF, but no longer sitting in the list beside the PI now in force.
  function _pilVisibleRows() {
    const filtered = _pilFilteredRows();

    const kidsBy = new Map();
    const hasLiveHead = new Set();
    filtered.forEach(r => {
      const fam = _piFamilyOf(r.piNo);
      if (r.status !== 'Superseded') { hasLiveHead.add(fam); return; }
      if (!kidsBy.has(fam)) kidsBy.set(fam, []);
      kidsBy.get(fam).push(r);
    });
    // Newest revision first, so opening a family reads backwards in time.
    kidsBy.forEach(list => list.sort((a, b) => _piRevisionOf(b.piNo) - _piRevisionOf(a.piNo)));

    const out = [];
    filtered.forEach(r => {
      const fam = _piFamilyOf(r.piNo);
      if (r.status === 'Superseded') {
        // Its live sibling is filtered out, or was deleted — nothing to fold
        // under, so it is listed in its own right rather than lost.
        if (!hasLiveHead.has(fam)) out.push({ r, fam, child: false, kids: 0 });
        return;
      }
      const kids = kidsBy.get(fam) || [];
      out.push({ r, fam, child: false, kids: kids.length });
      if (kids.length && _pilOpenFamilies.has(fam)) {
        kids.forEach(k => out.push({ r: k, fam, child: true, kids: 0 }));
      }
    });
    return out;
  }

  function _pilFilteredRows() {
    return _pilRows.filter(r => {
      if (_pilFBuyer) {
        const q = _pilFBuyer.toLowerCase();
        if (!(r.buyer || '').toLowerCase().includes(q) && !String((r.form && r.form.orderNo) || '').toLowerCase().includes(q)) return false;
      }
      if (_pilFFrom && (r.date || '') < _pilFFrom) return false;
      if (_pilFTo && (r.date || '') > _pilFTo) return false;
      return true;
    });
  }

  function _statusPillHtml(status) {
    const styles = {
      Draft: 'background:#fffbeb;color:#b45309;',
      Priced: 'background:#f0fdf4;color:#15803d;',
      Cancelled: 'background:#f1f5f9;color:#64748b;',
      // Not dead like a cancelled PI — replaced by its own revision, and still
      // the record of what was offered before that.
      Superseded: 'background:#eff6ff;color:#1e40af;',
    };
    return '<span style="display:inline-flex;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600;' + (styles[status] || styles.Draft) + '">' + esc(status || 'Draft') + '</span>';
  }

  function _pilRenderTable() {
    Utils.clearPager('pi-list'); // re-mounted below when there are rows to page
    const body = document.getElementById('pil-body');
    const countEl = document.getElementById('pil-count');
    if (!body) return;

    if (!_pilLoaded) {
      body.innerHTML = '<tr><td colspan="8" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    if (_pilLoadError) {
      body.innerHTML = '<tr><td colspan="8" style="padding:16px;text-align:center;color:#ef4444;font-size:12.5px;">' + esc(_pilLoadError) + '</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    const rows = _pilVisibleRows();
    if (countEl) countEl.textContent = rows.length + ' of ' + _pilRows.length;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="8" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">' + (_pilRows.length ? 'No Proforma Invoices match these filters' : 'No Proforma Invoices created yet') + '</td></tr>';
      return;
    }
    const ordered = _osOrderedPiNos();
    // One page of PI families in the DOM; the filters still run over all rows.
    const pg = Utils.pageSlice(rows, Utils.pageOf('pi-list', [_pilFBuyer, _pilFFrom, _pilFTo]));
    Utils.mountPager(body, 'pi-list', pg, (p) => { Utils.setPage('pi-list', p); _pilRenderTable(); });
    body.innerHTML = pg.rows.map(v => {
      const r = v.r;
      const open = _pilOpenFamilies.has(v.fam);
      const isOrdered = r.status === 'Priced' && !!r.form && ordered.has(String(r.piNo).trim());
      return ''
      + '<tr style="border-bottom:1px solid #f1f5f9;' + (v.child ? 'background:#fafbfd;' : '') + '">'
        // The number is the fold handle: click the PI in force to see the ones
        // it replaced. Rows with nothing folded under them stay plain text.
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;white-space:nowrap;' + (v.child ? 'padding-left:30px;' : '') + '">'
          + (v.kids
            ? '<span class="pic-fam-toggle" data-fam="' + esc(v.fam) + '" role="button" tabindex="0"'
              + ' title="' + (open ? 'Hide the' : 'Show the') + ' ' + v.kids + ' earlier ' + (v.kids === 1 ? 'version' : 'versions') + ' of this PI"'
              + ' style="cursor:pointer;display:inline-flex;align-items:center;gap:6px;">'
              + '<span style="display:inline-block;width:9px;color:#94a3b8;font-size:10px;transform:rotate(' + (open ? '90deg' : '0deg') + ');transition:transform .12s;">▶</span>'
              + esc(r.piNo)
              + '<span style="font-weight:600;font-size:10.5px;color:#1e40af;background:#eff6ff;border-radius:9px;padding:1px 7px;">+' + v.kids + '</span>'
            + '</span>'
            : (v.child ? '<span style="color:#94a3b8;font-weight:400;margin-right:5px;">↳</span>' : '') + esc(r.piNo))
        + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.date) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.buyer) + _buyerOrderLine(r.form && r.form.orderNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">' + _statusPillHtml(r.status)
          + (isOrdered ? ' <span title="An Order Sheet has already been raised against this PI" style="display:inline-flex;padding:2px 8px;border-radius:10px;background:var(--color-success-bg);color:var(--color-success-text);font-size:11px;font-weight:600;">Ordered</span>' : '')
        + '</td>'
        // Not every PI is in the same currency any more, so the column
        // says which one rather than assuming US$ in its header.
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;white-space:nowrap;">'
          + (r.status === 'Priced'
            ? (isNaN(parseFloat(r.total)) ? esc(r.total) : _fmtUsd(parseFloat(r.total))) + ' <span style="color:#94a3b8;font-size:11px;">' + esc(_currencyLabel((r.form && r.form.currency) || _priceDefault.currency)) + '</span>'
            : '<span style="color:#cbd5e1;">—</span>')
        + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + (r.pdfLink ? '<a href="' + esc(r.pdfLink) + '" target="_blank" rel="noopener" class="pil-pdf">View PDF <span aria-hidden="true">↗</span><span class="sr-only"> (opens in a new tab)</span></a>' : '<span style="color:var(--text-muted);">—</span>') + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + '<div class="pil-acts">'
          + _pilActionsHtml(r, isOrdered)
          + '</div>'
        + '</td>'
      + '</tr>';
    }).join('');
  }

  // A row's actions: the one next step as the primary button (Add Price on
  // an unpriced PI, Create Order Sheet on a priced one), Revise beside it,
  // and everything rarer or destructive behind "More". The classes are the
  // ones _pilBindRowActions() already listens for.
  function _pilActionsHtml(r, isOrdered) {
    const pi = esc(r.piNo);
    const live = r.status !== 'Cancelled' && r.status !== 'Superseded';
    const canPrice = r.status !== 'Cancelled' && r.canSetPrice;
    let primary = '';
    if (canPrice && r.status !== 'Priced') {
      primary = '<button type="button" class="pic-price-btn btn-primary btn-sm" data-pi="' + pi + '">Add Price</button>';
    } else if (r.status === 'Priced' && r.form && !isOrdered) {
      primary = '<button type="button" class="pic-order-btn btn-primary btn-sm" data-pi="' + pi + '">Create Order Sheet</button>';
    }
    // The buyer came back with changes: re-issue as R1, R2… rather than
    // editing a PI they already hold a copy of.
    const revise = (r.canRevise && r.form)
      ? '<button type="button" class="pic-revise-btn btn-secondary btn-sm" data-pi="' + pi + '">Revise</button>' : '';
    // A wrong rate or a charge added afterwards — out in the open rather than
    // behind "More", since it is the usual reason to touch a priced PI.
    const editPrice = (canPrice && r.status === 'Priced')
      ? '<button type="button" class="pic-price-btn btn-secondary btn-sm" data-pi="' + pi + '">Edit Price</button>' : '';
    const menu = [
      r.form ? '<button type="button" role="menuitem" class="pil-mi pic-dup-btn" data-pi="' + pi + '">Duplicate as new PI</button>' : '',
      live ? '<button type="button" role="menuitem" class="pil-mi pic-cancel-btn" data-pi="' + pi + '">Cancel PI</button>' : '',
      Utils.ownerDeleteBtn('pic-delete-btn pil-mi pil-mi-danger', 'pi', r.piNo).replace('<button ', '<button role="menuitem" '),
    ].join('');
    return primary + editPrice + revise + _moreMenuHtml(menu, 'More actions for PI ' + r.piNo);
  }

  // A "⋯" button and its menu; '' when there is nothing to put in it.
  function _moreMenuHtml(itemsHtml, label) {
    if (!itemsHtml) return '';
    return '<span class="pil-more">'
      + '<button type="button" class="pil-more-btn" aria-haspopup="menu" aria-expanded="false" aria-label="' + esc(label) + '" title="More actions">'
        + '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>'
      + '</button>'
      + '<span class="pil-menu" role="menu" hidden>' + itemsHtml + '</span>'
    + '</span>';
  }

  // "More" menus are position:fixed so the table's overflow box can't clip
  // them; any scroll, resize, outside click or Escape closes the open one.
  function _pilCloseMenus(focusBtn) {
    document.querySelectorAll('.pi-page .pil-menu:not([hidden])').forEach(m => {
      m.hidden = true;
      const b = m.parentElement.querySelector('.pil-more-btn');
      if (b) { b.setAttribute('aria-expanded', 'false'); if (focusBtn) b.focus(); }
    });
  }
  function _pilToggleMenu(btn) {
    const menu = btn.parentElement.querySelector('.pil-menu');
    const wasOpen = !menu.hidden;
    _pilCloseMenus();
    if (wasOpen) return;
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    const rect = btn.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    const top = rect.bottom + 4 + mh > window.innerHeight ? rect.top - 4 - mh : rect.bottom + 4;
    menu.style.top = Math.max(8, top) + 'px';
    menu.style.left = Math.max(8, Math.min(rect.right - mw, window.innerWidth - mw - 8)) + 'px';
    menu.querySelector('.pil-mi')?.focus();
  }
  let _pilMenuDocBound = false;
  function _pilBindMenuDoc() {
    if (_pilMenuDocBound) return;
    _pilMenuDocBound = true;
    document.addEventListener('click', (e) => { if (!e.target.closest('.pil-more')) _pilCloseMenus(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') _pilCloseMenus(true); });
    window.addEventListener('resize', () => _pilCloseMenus());
    document.addEventListener('scroll', () => _pilCloseMenus(), true);
  }

  function _pilBindRowActions() {
    const body = document.getElementById('pil-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    _pilBindMenuDoc();
    body.addEventListener('click', async (e) => {
      const moreBtn = e.target.closest('.pil-more-btn');
      if (moreBtn) { _pilToggleMenu(moreBtn); return; }
      if (e.target.closest('.pil-mi')) _pilCloseMenus();
      const famToggle = e.target.closest('.pic-fam-toggle');
      if (famToggle) {
        const fam = famToggle.dataset.fam;
        if (_pilOpenFamilies.has(fam)) _pilOpenFamilies.delete(fam);
        else _pilOpenFamilies.add(fam);
        _pilRenderTable();
        return;
      }
      const cancelBtn = e.target.closest('.pic-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('PI ' + cancelBtn.dataset.pi + ' will be marked Cancelled. This can\'t be undone.', { title: 'Cancel Proforma Invoice', confirmText: 'Cancel PI', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/proforma-invoice/cancel?piNo=' + encodeURIComponent(cancelBtn.dataset.pi), { method: 'PUT' });
          Utils.showToast('PI ' + cancelBtn.dataset.pi + ' cancelled', 'success');
          await _pilLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to cancel', 'error');
        }
        return;
      }
      const delBtn = e.target.closest('.pic-delete-btn');
      if (delBtn) {
        const piNo = delBtn.dataset.pi;
        // Worth spelling out here: the next PI number comes off the highest
        // one still on the log, so deleting the latest hands its number to the
        // next PI raised — while its PDF may already be with the buyer.
        if (!(await Utils.ownerDeleteConfirm('PI ' + piNo + ' (its number can then be re-issued to a new PI)'))) return;
        try {
          await Utils.apiFetch('/api/proforma-invoice?piNo=' + encodeURIComponent(piNo), { method: 'DELETE' });
          Utils.showToast('PI ' + piNo + ' deleted', 'success');
          await _pilLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to delete', 'error');
        }
        return;
      }
      const dupBtn = e.target.closest('.pic-dup-btn');
      if (dupBtn) {
        const row = _pilRows.find(r => String(r.piNo) === dupBtn.dataset.pi);
        if (!row || !row.form) { Utils.showToast('This PI has no saved detail to copy from', 'error'); return; }
        _startDuplicate(row);
        return;
      }
      const reviseBtn = e.target.closest('.pic-revise-btn');
      if (reviseBtn) {
        const row = _pilRows.find(r => String(r.piNo) === reviseBtn.dataset.pi);
        if (!row || !row.form) { Utils.showToast('This PI has no saved detail to revise from', 'error'); return; }
        _startRevise(row);
        return;
      }
      const orderBtn = e.target.closest('.pic-order-btn');
      if (orderBtn) {
        const row = _pilRows.find(r => String(r.piNo) === orderBtn.dataset.pi);
        if (!row || !row.form) { Utils.showToast('This PI has no saved detail to build an order from', 'error'); return; }
        _osStartFrom(row);
        return;
      }
      const priceBtn = e.target.closest('.pic-price-btn');
      if (priceBtn) {
        const row = _pilRows.find(r => String(r.piNo) === priceBtn.dataset.pi);
        if (row) { _priceModalRow = row; _renderPriceModal(); }
      }
    });
    // The fold handle is a span, so it only answers the keyboard because this
    // says so — and it advertises itself as a button either way.
    body.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const famToggle = e.target.closest('.pic-fam-toggle');
      if (!famToggle) return;
      e.preventDefault();
      famToggle.click();
    });
  }

  function _pilFilterBarHtml() {
    return '<div class="pi-fbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px;">'
      + '<input type="text" id="pil-buyer" placeholder="Search consignee…" style="' + _inputStyle + 'min-width:200px;width:auto;flex:1;" />'
      + '<input type="date" id="pil-from" style="' + _inputStyle + 'width:auto;" />'
      + '<span style="color:#94a3b8;font-size:12px;">to</span>'
      + '<input type="date" id="pil-to" style="' + _inputStyle + 'width:auto;" />'
      + '<button type="button" id="pil-clear" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:12.5px;font-weight:600;cursor:pointer;">Clear</button>'
      + '<button type="button" id="pil-refresh" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Refresh</button>'
    + '</div>';
  }

  function _pilBindFilterBar() {
    // Rebuilt on every visit to the tab; the filters are kept, so show them.
    document.getElementById('pil-buyer').value = _pilFBuyer;
    document.getElementById('pil-from').value = _pilFFrom;
    document.getElementById('pil-to').value = _pilFTo;
    document.getElementById('pil-buyer').addEventListener('input', (e) => { _pilFBuyer = e.target.value; _pilRenderTable(); });
    document.getElementById('pil-from').addEventListener('change', (e) => { _pilFFrom = e.target.value; _pilRenderTable(); });
    document.getElementById('pil-to').addEventListener('change', (e) => { _pilFTo = e.target.value; _pilRenderTable(); });
    document.getElementById('pil-clear').addEventListener('click', () => {
      _pilFBuyer = ''; _pilFFrom = ''; _pilFTo = '';
      document.getElementById('pil-buyer').value = '';
      document.getElementById('pil-from').value = '';
      document.getElementById('pil-to').value = '';
      _pilRenderTable();
    });
    document.getElementById('pil-refresh').addEventListener('click', _pilLoad);
  }

  function _pilViewHtml() {
    return '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap;">'
        + '<p style="font-size:12.5px;color:var(--text-secondary);margin:0;">Every Proforma Invoice created here, read live from the sheet\'s ERP PI Log.</p>'
        + '<span id="pil-count" style="font-size:12px;color:var(--text-muted);font-weight:600;"></span>'
      + '</div>'
      + _pilFilterBarHtml()
      + '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards pi-mtbl" style="width:100%;border-collapse:collapse;min-width:880px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + ['Pro. Invoice No', 'Date', 'Consignee', 'Status', 'Total', 'PDF', 'Actions'].map(h => '<th scope="col" style="padding:8px 10px;text-align:' + (h === 'Total' ? 'right' : 'left') + ';font-size:11px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="pil-body"><tr><td colspan="8" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
      + '</div>'
      + '<div id="pi-price-modal"></div>';
  }

  /* ── Add Price modal — lists the PI's own stored items (read-only
     model/name/size/qty from Form JSON) with a per-piece rate input per
     row. Rows are addressed by index, not model number: an export PI can
     legitimately list the same model twice at different sizes. Submits to
     PUT /api/proforma-invoice/price ────────────────────────────────────── */
  function _priceRecompute() {
    const modal = document.getElementById('pi-price-modal');
    if (!modal) return;
    let itemsTotal = 0;
    const kgEl = document.getElementById('pipm-rate-kg');
    const rateKg = kgEl ? _num(kgEl.value) : 0;
    const perKgBasis = (document.getElementById('pipm-basis') || {}).value === 'kg';
    modal.querySelectorAll('.pipm-item-row').forEach(row => {
      const qty = _num(row.dataset.qty);
      const weightPc = _num(row.dataset.weightPc);
      const rate = _num(row.querySelector('.pipm-rate').value);
      // Per Kg: the line's Total Weight × the rate, as the printed PI does.
      const amt = Math.round((perKgBasis ? _num(row.dataset.weight) : qty) * rate * 100) / 100;
      row.querySelector('.pipm-amount').textContent = _fmtUsd(amt);
      itemsTotal += amt;
      // The typed rate read back as a rate per kg — the check the pricer
      // does in their head, done for them.
      const perKg = row.querySelector('.pipm-perkg');
      if (perKg) perKg.textContent = perKgBasis ? ((rate > 0 && weightPc > 0) ? '= ' + _fmtRate(rate * weightPc) + ' /pc' : '')
        : ((rate > 0 && weightPc > 0) ? '= ' + _fmtRate(rate / weightPc) + ' /kg' : '');
      // And the other way round: the rate per kg typed at the top, times
      // this line's weight, offered as the rate to use.
      const kg = row.querySelector('.pipm-kg');
      if (kg) {
        if (rateKg > 0 && (perKgBasis || weightPc > 0)) {
          const suggested = perKgBasis ? rateKg : Math.round(rateKg * weightPc * 1000) / 1000;
          kg.innerHTML = 'At ' + esc(_fmtRate(rateKg)) + '/kg: <a href="#" class="pipm-rate-use" data-rate="' + esc(suggested) + '" style="color:#b45309;font-weight:700;text-decoration:none;">' + esc(_fmtRate(suggested)) + '</a>';
        } else {
          kg.innerHTML = '';
        }
      }
    });
    // Extra Charges / Special Discount — whole-PI, not per item (see the
    // section below the item table). Grand Total is what the PI actually
    // prints (see PI_FMT.CELLS.grandTotalRow server-side).
    const sumCharges = (kind) => Array.from(modal.querySelectorAll('.pipm-charge-row[data-kind="' + kind + '"] .pipm-charge-amount'))
      .reduce((s, el) => s + _num(el.value), 0);
    const extraTotal = sumCharges('extra');
    const discountTotal = sumCharges('discount');
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('pipm-items-total', _fmtUsd(itemsTotal));
    set('pipm-extra-total', _fmtUsd(extraTotal));
    set('pipm-discount-total', _fmtUsd(discountTotal));
    set('pipm-total', _fmtUsd(itemsTotal + extraTotal - discountTotal));
  }

  /* ── Extra Charges / Special Discount — repeatable, whole-PI lines ────── */
  function _chargeLineHtml(kind, line) {
    line = line || {};
    return '<div class="pipm-charge-row" data-kind="' + esc(kind) + '" style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">'
      + '<input type="text" class="pipm-charge-label" placeholder="Description" value="' + esc(line.label || '') + '" style="flex:1;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" />'
      + '<input type="text" inputmode="decimal" class="pipm-charge-amount" placeholder="0.00" value="' + esc(line.amount ?? '') + '" style="width:96px;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;" />'
      + '<button type="button" class="pipm-charge-remove" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;line-height:1;flex:none;" title="Remove line">×</button>'
    + '</div>';
  }

  function _chargeSectionHtml(kind, label, lines, color) {
    return '<div style="flex:1;min-width:240px;">'
      + '<div style="font-size:11px;font-weight:700;color:' + color + ';text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px;">' + esc(label) + '</div>'
      + '<div class="pipm-charge-list" data-kind="' + esc(kind) + '">' + (lines.length ? lines.map(l => _chargeLineHtml(kind, l)).join('') : '') + '</div>'
      + '<button type="button" class="pipm-charge-add" data-kind="' + esc(kind) + '" style="padding:5px 12px;border-radius:7px;background:#fff;border:1.5px dashed #cbd5e1;color:#64748b;font-size:12px;font-weight:600;cursor:pointer;">+ Add line</button>'
    + '</div>';
  }

  // Bound once on the modal (the outer div persists across opens — only its
  // innerHTML is rebuilt — same reason _bindRateUseLinks guards itself).
  function _bindChargeLines(modal) {
    if (modal.dataset.chargeLinesBound) return;
    modal.dataset.chargeLinesBound = '1';
    modal.addEventListener('click', (e) => {
      const addBtn = e.target.closest('.pipm-charge-add');
      if (addBtn) {
        const list = modal.querySelector('.pipm-charge-list[data-kind="' + addBtn.dataset.kind + '"]');
        if (list) list.insertAdjacentHTML('beforeend', _chargeLineHtml(addBtn.dataset.kind, null));
        return;
      }
      const rmBtn = e.target.closest('.pipm-charge-remove');
      if (rmBtn) {
        rmBtn.closest('.pipm-charge-row').remove();
        _priceRecompute();
      }
    });
    modal.addEventListener('input', (e) => {
      if (e.target.classList.contains('pipm-charge-amount')) _priceRecompute();
    });
  }

  // Every "use this rate" link on the Add Price screen — last price, sheet
  // rate, rate-per-kg suggestion — lands in the row's own rate box the same
  // way. Bound once on the modal, since the links are re-rendered as the
  // lookups come back.
  function _bindRateUseLinks(modal) {
    // The container outlives the modal's markup (only innerHTML is redrawn
    // per open), so bind it once or every open would stack another handler.
    if (modal.dataset.rateUseBound) return;
    modal.dataset.rateUseBound = '1';
    modal.addEventListener('click', (e) => {
      const a = e.target.closest('.pipm-rate-use');
      if (!a) return;
      e.preventDefault();
      const input = a.closest('td').querySelector('.pipm-rate');
      if (!input) return;
      input.value = a.dataset.rate;
      _priceRecompute();
    });
  }

  function _closePriceModal() {
    _priceModalRow = null;
    _priceReturnHash = '';
    const modal = document.getElementById('pi-price-modal');
    if (modal) modal.innerHTML = '';
  }

  /* ── Add Price: the two things that decide how the whole PI reads ────── */
  // "US$" is what the sheet prints for USD; the rest print their own code.
  // Kept in step with CURRENCIES in backend/lib/pi-format.js, which is what
  // actually writes the headers.
  const _CURRENCY_LABELS = { INR: 'INR', USD: 'US$', GBP: 'GBP', SAR: 'SAR', KWD: 'KWD', EUR: 'EUR' };
  function _currencyLabel(code) { return _CURRENCY_LABELS[code] || code || ''; }

  // Repopulates the two selects once the lists arrive, keeping whatever is
  // selected. A no-op when the modal is closed or the options are already in.
  function _refreshPriceSelects() {
    [['pipm-price-type', _priceTypes], ['pipm-currency', _currencies]].forEach(([id, values]) => {
      const sel = document.getElementById(id);
      if (!sel || !values.length || sel.options.length === values.length) return;
      const keep = sel.value;
      sel.innerHTML = values.map(v => '<option value="' + esc(v) + '"' + (v === keep ? ' selected' : '') + '>' + esc(v) + '</option>').join('');
      sel.value = keep;
    });
  }

  function _priceSelectHtml(id, label, values, selected) {
    // A list that has not loaded yet must still show what the PI is on, or
    // saving would quietly change it.
    const opts = (values && values.length ? values : [selected]).filter(Boolean);
    return '<div>'
      + '<div style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">' + esc(label) + '</div>'
      + '<select id="' + id + '" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;color:#1e293b;background:#fff;cursor:pointer;outline:none;">'
        + opts.map(v => '<option value="' + esc(v) + '"' + (v === selected ? ' selected' : '') + '>' + esc(v) + '</option>').join('')
      + '</select>'
    + '</div>';
  }

  function _renderPriceModal() {
    const modal = document.getElementById('pi-price-modal');
    if (!modal) return;
    if (!_priceModalRow) { modal.innerHTML = ''; return; }
    const row = _priceModalRow;
    const form = row.form || {};
    const items = Array.isArray(form.items) ? form.items : [];
    // A PI already priced re-opens on what it was priced in; a fresh one on
    // the house default.
    const priceType = form.priceType || _priceDefault.priceType;
    const currency = form.currency || _priceDefault.currency;
    const basis = String(form.rateBasis || '').toLowerCase() === 'kg' ? 'kg' : 'pc';
    const per = basis === 'kg' ? ' Per Kg' : ' Per Pc';

    modal.innerHTML = '<div class="pi-sheet-ov" style="position:fixed;inset:0;background:rgba(15,23,42,.5);display:grid;place-items:center;z-index:50;padding:16px;overflow-y:auto;" id="pipm-backdrop">'
      + '<div class="pi-sheet" style="background:#fff;border-radius:18px;width:100%;max-width:1040px;box-shadow:0 24px 64px rgba(0,0,0,.18);overflow:hidden;">'
        + '<div style="padding:20px 24px 16px;border-bottom:1px solid #f1f5f9;display:flex;align-items:center;gap:12px;">'
          + '<div style="flex:1;"><div style="font-size:15px;font-weight:700;color:#1e293b;">' + (row.status === 'Priced' ? 'Edit Price' : 'Add Price') + ' — PI ' + esc(row.piNo) + '</div><div style="font-size:12px;color:#94a3b8;margin-top:1px;">' + esc(row.buyer) + '</div></div>'
          + '<button type="button" id="pipm-close" style="background:transparent;border:none;cursor:pointer;width:32px;height:32px;border-radius:8px;display:grid;place-items:center;color:#94a3b8;">'
            + '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
          + '</button>'
        + '</div>'
        + '<div class="pi-sheet-body" style="padding:22px 24px;max-height:82vh;overflow-y:auto;display:flex;flex-direction:column;gap:16px;">'
          + (row.status === 'Priced'
              ? '<div style="padding:10px 14px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;font-size:12.5px;color:#1e40af;">'
                + 'This PI is already priced, so saving issues it again as <b>' + esc(_nextRevNo(row.piNo)) + '</b> with a new PDF. '
                + esc(row.piNo) + ' is marked Superseded and keeps its own PDF as the record of what was first offered.</div>'
              : '')
          // Basis and currency come first because everything under them is
          // read in those terms — and because they relabel the PI itself, not
          // just this screen.
          + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;">'
            + _priceSelectHtml('pipm-price-type', 'Price Type', _priceTypes, priceType)
            + _priceSelectHtml('pipm-currency', 'Currency', _currencies, currency)
            + '<div><div style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">Rate per</div>'
              + '<select id="pipm-basis" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;color:#1e293b;background:#fff;cursor:pointer;outline:none;">'
                + '<option value="pc"' + (basis === 'pc' ? ' selected' : '') + '>Per Pc</option>'
                + '<option value="kg"' + (basis === 'kg' ? ' selected' : '') + '>Per Kg (weight printed on the PI)</option>'
              + '</select></div>'
          + '</div>'
          + '<div id="pipm-price-note" style="font-size:11.5px;color:#94a3b8;margin:-8px 2px 0;">The PI prints these: “' + esc(priceType + ' ' + _currencyLabel(currency) + per) + '” on the rate column, and the total and amount in words to match.' + (basis === 'kg' ? ' Total Weight (Kgs) is printed and each amount is weight × rate.' : '') + '</div>'
          // The rate-per-kg working. Aluminium is priced by weight: the
          // pricer settles a rate per kg, and each line's per-piece rate is
          // that times the piece's weight. Typed once here, it is offered on
          // every line (click to use, or apply to all), read back per line
          // as an implied /kg beside any rate typed by hand, and saved with
          // the PI for the record.
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:10px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;">'
            + '<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:#92400e;font-weight:700;white-space:nowrap;">Rate per kg'
              + '<input type="text" inputmode="decimal" id="pipm-rate-kg" value="' + esc(form.ratePerKg || '') + '" placeholder="e.g. 9.75" style="width:90px;box-sizing:border-box;padding:6px 8px;border:1.5px solid #fde68a;border-radius:6px;font-size:12.5px;text-align:right;" />'
            + '</label>'
            + '<span style="font-size:11.5px;color:#92400e;flex:1;min-width:200px;">× weight per pc = the rate offered on each line below. Each typed rate also reads back as its /kg. Kept with the PI for your record.</span>'
            + '<button type="button" id="pipm-apply-kg" style="padding:6px 12px;border-radius:7px;background:#fff;border:1.5px solid #f59e0b;color:#92400e;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">Apply to all empty rates</button>'
            + (_rateSheetUrl ? '<a href="' + esc(_rateSheetUrl) + '" target="_blank" rel="noopener" style="font-size:12px;color:var(--color-primary);font-weight:700;white-space:nowrap;">Open the CBM / rate sheet ↗</a>' : '')
          + '</div>'
          + '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
            + '<table class="m-cards pi-mtbl pipm-tbl" style="width:100%;border-collapse:collapse;min-width:900px;">'
              + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
                // Weight per pc and Total Weight ride along for reference —
                // neither is printed on the PI (see printHiddenCols in
                // pi-format.js), but they are what the rate is worked from.
                // The last two follow the dropdowns above, so this screen
                // reads the same way the printed PI will.
                + ['Photo', 'Model No.', 'Client Code', 'Item Name', 'Size', 'Total Qty', 'Wt / Pc (Kgs)', 'Total Weight (Kgs)'].map(h => '<th style="padding:7px 8px;text-align:left;font-size:10.5px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
                + '<th id="pipm-rate-head" style="padding:7px 8px;text-align:left;font-size:10.5px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(priceType + ' ' + _currencyLabel(currency) + per) + '</th>'
                + '<th id="pipm-amount-head" style="padding:7px 8px;text-align:left;font-size:10.5px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc('Amount (' + _currencyLabel(currency) + ')') + '</th>'
              + '</tr></thead>'
              + '<tbody>' + items.map((it, i) => {
                  const qty = _num(it.qty), weight = _num(it.weight);
                  const weightPc = _num(it.weightPerPc) || (qty > 0 && weight > 0 ? Math.round((weight / qty) * 1000) / 1000 : 0);
                  return ''
                + '<tr class="pipm-item-row" data-index="' + i + '" data-qty="' + esc(it.qty || 0) + '" data-weight="' + esc(it.weight || 0) + '" data-weight-pc="' + esc(weightPc || '') + '" style="border-bottom:1px solid #f1f5f9;">'
                  + '<td class="m-card-hide" style="padding:6px 8px;">' + (it.imageUrl
                      ? '<img src="' + esc(it.imageUrl) + '" alt="" onerror="this.remove()" style="width:34px;height:34px;object-fit:contain;" />'
                      : '<span style="color:#cbd5e1;font-size:11px;">—</span>') + '</td>'
                  // itemCode/description are the pre-export-format field names —
                  // a Draft raised before the switch still has to be priceable.
                  + '<td class="m-card-title" style="padding:6px 8px;font-size:12.5px;">' + esc(it.modelNo || it.itemCode || '—') + '</td>'
                  + '<td style="padding:6px 8px;font-size:12.5px;color:#64748b;">' + esc(it.clientCode || '—') + '</td>'
                  // Editable here: a description fix should not need a whole
                  // revision of the PI. Blank keeps the stored one.
                  + '<td data-label="Item Name" style="padding:6px 8px;"><input type="text" class="pipm-name" aria-label="Item Name" value="' + esc(it.itemName || it.description || '') + '" placeholder="Item Name" style="width:100%;min-width:170px;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;" /></td>'
                  + '<td style="padding:6px 8px;font-size:12.5px;color:#64748b;">' + esc(it.size || '—') + '</td>'
                  + '<td style="padding:6px 8px;font-size:12.5px;text-align:right;">' + esc(it.qty || '') + '</td>'
                  + '<td style="padding:6px 8px;font-size:12.5px;color:#64748b;text-align:right;">' + (weightPc ? esc(weightPc) : '—') + '</td>'
                  + '<td style="padding:6px 8px;font-size:12.5px;color:#64748b;text-align:right;">' + esc(it.weight || '—') + '</td>'
                  + '<td class="pipm-rate-td" data-label="Rate / Pc" style="padding:6px 8px;"><input type="text" inputmode="decimal" class="pipm-rate" value="' + esc(it.rate || '') + '" placeholder="0.000" style="width:110px;box-sizing:border-box;padding:6px 8px;border:1.5px solid #e2e8f0;border-radius:6px;font-size:12.5px;text-align:right;" />'
                    // Filled in by _loadLastPrices once the log and the CBM
                    // sheet have been read: the last rate this buyer was
                    // quoted for this item on an earlier PI, what the export
                    // team's own sheet holds for the party, and the sheet's
                    // cost / minimum where it has them — each click-to-use.
                    + '<div class="pipm-last" style="font-size:10.5px;color:#94a3b8;margin-top:3px;max-width:190px;">Checking last price…</div>'
                    + '<div class="pipm-sheet" style="font-size:10.5px;color:#94a3b8;margin-top:2px;max-width:190px;"></div>'
                    + '<div class="pipm-kg" style="font-size:10.5px;color:#92400e;margin-top:2px;max-width:190px;"></div>'
                  + '</td>'
                  + '<td data-label="Amount" style="padding:6px 8px;font-size:12.5px;color:#64748b;text-align:right;white-space:nowrap;"><span class="pipm-amount">0.00</span>'
                    + '<div class="pipm-perkg" style="font-size:10.5px;color:#94a3b8;margin-top:3px;"></div></td>'
                + '</tr>';
                }).join('')
              + '</tbody>'
            + '</table>'
          + '</div>'
          // Extra Charges / Special Discount — whole-PI, not per item, and
          // each can hold more than one line (freight, handling, a loyalty
          // discount, ...). Printed on the PI just above its Grand Total.
          + '<div class="pipm-charges" style="display:flex;flex-wrap:wrap;gap:20px;padding:14px 16px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;">'
            + _chargeSectionHtml('extra', 'Extra Charges', Array.isArray(form.extraCharges) ? form.extraCharges : [], '#b45309')
            + _chargeSectionHtml('discount', 'Special Discount', Array.isArray(form.specialDiscounts) ? form.specialDiscounts : [], '#b91c1c')
          + '</div>'
          + '<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">'
            + '<div style="font-size:12.5px;color:#64748b;">Items Total <b id="pipm-items-total" style="color:#0f172a;">0.00</b></div>'
            + '<div style="font-size:12.5px;color:#b45309;">Extra Charges <b id="pipm-extra-total">0.00</b></div>'
            + '<div style="font-size:12.5px;color:#b91c1c;">Special Discount <b id="pipm-discount-total">0.00</b></div>'
            + '<div style="border-top:1px solid #e2e8f0;width:100%;margin:2px 0;"></div>'
            + '<div><span id="pipm-total-cap" style="font-size:12.5px;font-weight:700;color:#64748b;">' + esc('Grand Total ' + priceType + ' ' + _currencyLabel(currency)) + ' </span><span style="font-size:17px;font-weight:800;color:#0f172a;"><span id="pipm-total">0.00</span></span></div>'
            + '<div style="font-size:11.5px;color:#94a3b8;">Shown for confirmation — the printed total is the sheet\'s own formula.</div>'
          + '</div>'
        + '</div>'
        + '<div class="pi-sheet-foot" style="padding:16px 24px;border-top:1px solid #f1f5f9;display:flex;justify-content:flex-end;gap:10px;">'
          + '<button type="button" id="pipm-cancel" style="padding:9px 18px;border-radius:9px;background:#fff;border:1.5px solid #e2e8f0;color:#64748b;font-size:13px;font-weight:700;cursor:pointer;">Cancel</button>'
          + '<button type="button" id="pipm-save" style="padding:9px 22px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13px;font-weight:700;cursor:pointer;">Save Price</button>'
        + '</div>'
      + '</div>'
    + '</div>';

    // Close only on a click on the backdrop itself. (The sheet used to stop
    // propagation instead, which also kept every click from reaching the
    // delegated handlers on #pi-price-modal — "+ Add line", the line ×, and
    // the "use this rate" links all silently did nothing.)
    document.getElementById('pipm-backdrop').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) _closePriceModal();
    });
    document.getElementById('pipm-close').addEventListener('click', _closePriceModal);
    document.getElementById('pipm-cancel').addEventListener('click', _closePriceModal);
    modal.querySelectorAll('.pipm-rate').forEach(inp => inp.addEventListener('input', _priceRecompute));
    // Relabel in place rather than re-rendering — a re-render would throw away
    // the rates already typed in.
    const relabel = () => {
      const t = document.getElementById('pipm-price-type').value;
      const c = _currencyLabel(document.getElementById('pipm-currency').value);
      const kgB = (document.getElementById('pipm-basis') || {}).value === 'kg';
      const p = kgB ? ' Per Kg' : ' Per Pc';
      const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
      set('pipm-rate-head', t + ' ' + c + p);
      set('pipm-amount-head', 'Amount (' + c + ')');
      set('pipm-total-cap', 'Grand Total ' + t + ' ' + c + ' ');
      set('pipm-price-note', 'The PI prints these: “' + t + ' ' + c + p + '” on the rate column, and the total and amount in words to match.' + (kgB ? ' Total Weight (Kgs) is printed and each amount is weight × rate.' : ''));
      _priceRecompute();
    };
    ['pipm-price-type', 'pipm-currency', 'pipm-basis'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', relabel);
    });
    document.getElementById('pipm-save').addEventListener('click', _submitPrice);
    const kgEl = document.getElementById('pipm-rate-kg');
    if (kgEl) kgEl.addEventListener('input', _priceRecompute);
    const applyKg = document.getElementById('pipm-apply-kg');
    if (applyKg) applyKg.addEventListener('click', () => {
      const rateKg = _num(kgEl && kgEl.value);
      if (!(rateKg > 0)) { Utils.showToast('Type the rate per kg first', 'warning'); kgEl && kgEl.focus(); return; }
      let filled = 0;
      const kgBasis = (document.getElementById('pipm-basis') || {}).value === 'kg';
      modal.querySelectorAll('.pipm-item-row').forEach(rowEl => {
        const input = rowEl.querySelector('.pipm-rate');
        const weightPc = _num(rowEl.dataset.weightPc);
        if (!input || input.value.trim() || (!kgBasis && !(weightPc > 0))) return;
        // Per Kg: the rate itself; per Pc: the rate per kg × the piece's weight.
        input.value = String(kgBasis ? rateKg : Math.round(rateKg * weightPc * 1000) / 1000);
        filled++;
      });
      _priceRecompute();
      Utils.showToast(filled ? filled + ' rate' + (filled > 1 ? 's' : '') + ' filled from ' + _fmtRate(rateKg) + '/kg' : 'Every line already has a rate (or no weight per pc to work from)', filled ? 'success' : 'warning');
    });
    _bindRateUseLinks(modal);
    _bindChargeLines(modal);
    _priceRecompute();
    _loadLastPrices(row);
  }

  // The last price this buyer was quoted per item, off earlier priced PIs on
  // the same log — and, beside it, what the export team's own CBM / rate
  // sheet says for the line (the party's column there, plus the sheet's cost
  // and minimum). Fetched after the modal paints — the rates screen must not
  // wait on a log scan — and dropped silently if the modal has moved on.
  async function _loadLastPrices(row) {
    let data = null;
    try {
      data = await Utils.apiFetch('/api/proforma-invoice/last-prices?piNo=' + encodeURIComponent(row.piNo));
    } catch {}
    if (_priceModalRow !== row) return;
    const modal = document.getElementById('pi-price-modal');
    if (!modal) return;
    const lastPrices = (data && data.lastPrices) || [];
    const sheetRates = (data && data.sheetRates) || [];
    const use = (rate, title, color) => '<a href="#" class="pipm-rate-use" data-rate="' + esc(rate) + '" title="' + esc(title || '') + ' — click to use it" style="color:' + (color || 'var(--color-primary)') + ';font-weight:700;text-decoration:none;">' + esc(_fmtRate(rate)) + '</a>';
    modal.querySelectorAll('.pipm-item-row').forEach(rowEl => {
      const i = parseInt(rowEl.dataset.index, 10);
      const holder = rowEl.querySelector('.pipm-last');
      if (holder) {
        const lp = lastPrices[i];
        if (!lp) holder.innerHTML = '<span style="color:#cbd5e1;">No earlier PI price for this buyer</span>';
        else {
          holder.innerHTML = 'Last PI: ' + use(lp.rate, 'Quoted on PI ' + lp.piNo + (lp.date ? ' (' + lp.date + ')' : ''))
            + ' <span style="color:#cbd5e1;">' + esc((lp.priceType ? lp.priceType + ' ' : '') + _currencyLabel(lp.currency)) + ' · ' + esc(lp.piNo) + '</span>';
        }
      }
      const sheet = rowEl.querySelector('.pipm-sheet');
      if (sheet) {
        const sr = sheetRates[i];
        if (!sr) sheet.innerHTML = '';
        else if (!sr.found) sheet.innerHTML = '<span style="color:#cbd5e1;">Not on the CBM sheet</span>';
        else {
          const bits = [];
          if (sr.partyRate != null) bits.push('Sheet · ' + esc(sr.party) + ': ' + use(sr.partyRate, 'Last rate for ' + sr.party + ' on the CBM sheet', '#15803d'));
          else if (sr.party) bits.push('<span>Sheet · no rate for ' + esc(sr.party) + '</span>');
          else bits.push('<span>Sheet · party column not found</span>');
          if (sr.minRate != null) bits.push('min ' + use(sr.minRate, 'Minimum rate on the CBM sheet'));
          if (sr.ratePerKg != null) bits.push('sheet ' + esc(_fmtRate(sr.ratePerKg)) + '/kg');
          if (sr.cost != null) bits.push('cost ' + esc(_fmtRate(sr.cost)));
          const others = (sr.others || []).filter(o => o.party !== sr.party);
          if (others.length) {
            bits.push('<span title="' + esc(others.map(o => o.party + ': ' + _fmtRate(o.rate)).join('\n')) + '" style="cursor:help;border-bottom:1px dotted #94a3b8;">' + others.length + ' other ' + (others.length === 1 ? 'party' : 'parties') + '</span>');
          }
          sheet.innerHTML = bits.join(' <span style="color:#cbd5e1;">·</span> ');
        }
      }
    });
  }

  async function _submitPrice() {
    if (_priceSaving || !_priceModalRow) return;
    const piNo = _priceModalRow.piNo;
    const modal = document.getElementById('pi-price-modal');
    const items = Array.from(modal.querySelectorAll('.pipm-item-row')).map(row => ({
      index: parseInt(row.dataset.index, 10),
      rate: row.querySelector('.pipm-rate').value.trim(),
      itemName: row.querySelector('.pipm-name').value.trim(),
    }));
    const chargeLines = (kind) => Array.from(modal.querySelectorAll('.pipm-charge-row[data-kind="' + kind + '"]')).map(row => ({
      label: row.querySelector('.pipm-charge-label').value.trim(),
      amount: row.querySelector('.pipm-charge-amount').value.trim(),
    }));

    _priceSaving = true;
    const btn = document.getElementById('pipm-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const result = await Utils.apiFetch('/api/proforma-invoice/price?piNo=' + encodeURIComponent(piNo), {
        method: 'PUT',
        body: JSON.stringify({
          items,
          priceType: document.getElementById('pipm-price-type').value,
          currency: document.getElementById('pipm-currency').value,
          rateBasis: (document.getElementById('pipm-basis') || {}).value || 'pc',
          ratePerKg: (document.getElementById('pipm-rate-kg') || {}).value || '',
          extraCharges: chargeLines('extra'),
          specialDiscounts: chargeLines('discount'),
        }),
      });
      // The server closes the tracker's "Add Pricing" step as part of this
      // save, so say so — that step is why the user is on this screen at all.
      Utils.showToast((result.revisedFrom ? 'Price revised — issued as PI ' + result.piNo : 'PI ' + piNo + ' priced')
        + (result.pdfLink ? ' — PDF updated on Drive' : '')
        + (result.fmsStepDone ? ' · Add Pricing step marked done' : ''), 'success');
      const returnTo = _priceReturnHash;
      _closePriceModal();
      if (returnTo) { window.Router.navigate(returnTo); return; }
      await _pilLoad();
    } catch (err) {
      Utils.showToast(err.message || 'Failed to save price', 'error');
      btn.disabled = false; btn.textContent = 'Save Price';
    } finally {
      _priceSaving = false;
    }
  }

  /* ── Order Sheet tab ──────────────────────────────────────────────────
     The document raised once a PI is final and the advance has landed. It is
     always built FROM a PI — never keyed from scratch — so the customer and
     the shipping terms come across verbatim and only the order-side dates and
     the packing note are asked for. No rate, no amount: see
     backend/lib/order-sheet-format.js. ─────────────────────────────────── */

  function _osFilteredRows() {
    return _oslRows.filter(r => {
      if (_oslFBuyer) {
        const q = _oslFBuyer.toLowerCase();
        if (!(r.buyer || '').toLowerCase().includes(q) && !(r.orderNo || '').toLowerCase().includes(q)
          && !(r.piNo || '').toLowerCase().includes(q) && !(r.buyerOrderNo || '').toLowerCase().includes(q)) return false;
      }
      if (_oslFFrom && (r.orderDate || '') < _oslFFrom) return false;
      if (_oslFTo && (r.orderDate || '') > _oslFTo) return false;
      return true;
    });
  }

  // Which PIs already have a live order sheet against them — so the PI List
  // can say so rather than letting the same PI be ordered twice by accident.
  function _osOrderedPiNos() {
    return new Set(_oslRows.filter(r => r.status !== 'Cancelled').map(r => String(r.piNo || '').trim()).filter(Boolean));
  }

  async function _osLoad() {
    _oslLoaded = false;
    _oslLoadError = '';
    _osRenderTable();
    try {
      _oslRows = await Utils.apiFetch('/api/order-sheet/list') || [];
      _fetchedAt.osl = Date.now();
    } catch (e) {
      _fetchedAt.osl = 0;
      _oslRows = [];
      _oslLoadError = e.message || 'Failed to load Order Sheets';
    }
    _oslLoaded = true;
    _osRenderTable();
    // The PI List's "Ordered" badge reads the same rows. When this load was
    // kicked off from that tab there is no #osl-body to paint, so repaint the
    // PI table instead — otherwise the badge stays missing until a reload.
    if (document.getElementById('pil-body')) _pilRenderTable();
  }

  // Open is what raising the order sets; the middle two are written back by
  // the Packing List tab as shipments go out against it (see
  // _plSyncOrderStatuses in server.js).
  function _osStatusPillHtml(status) {
    const styles = {
      Open: 'background:#f0fdf4;color:#15803d;',
      'Partly Packed': 'background:#fffbeb;color:#b45309;',
      Packed: 'background:#eff6ff;color:#1d4ed8;',
      Cancelled: 'background:#f1f5f9;color:#64748b;',
    };
    return '<span style="display:inline-flex;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600;'
      + (styles[status] || styles.Open) + '">' + esc(status || 'Open') + '</span>';
  }

  function _osFilterBarHtml() {
    return '<div class="pi-fbar" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">'
      + '<input type="text" id="osl-q" value="' + esc(_oslFBuyer) + '" placeholder="Search order no, buyer order no, PI no or customer…" style="flex:1;min-width:220px;' + _inputStyle + '" />'
      + '<input type="date" id="osl-from" value="' + esc(_oslFFrom) + '" style="' + _inputStyle + 'width:auto;" />'
      + '<span style="align-self:center;font-size:12px;color:#94a3b8;">to</span>'
      + '<input type="date" id="osl-to" value="' + esc(_oslFTo) + '" style="' + _inputStyle + 'width:auto;" />'
      + '<button type="button" id="osl-clear" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Clear</button>'
      + '<button type="button" id="osl-refresh" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Refresh</button>'
    + '</div>';
  }

  function _osListHtml() {
    return '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap;">'
        + '<p style="font-size:12.5px;color:var(--text-secondary);margin:0;">Raised once a PI is final and the advance is in. Pick the priced PI on the right, or use Create Order Sheet on it in the PI List.</p>'
        + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">'
          + '<span id="osl-count" style="font-size:12px;color:var(--text-muted);font-weight:600;"></span>'
          + '<select id="osl-new-pi" aria-label="New Order Sheet against a priced PI" style="' + _inputStyle + 'width:auto;max-width:340px;font-weight:600;">'
            + '<option value="">+ New Order Sheet — pick a priced PI…</option>'
          + '</select>'
        + '</div>'
      + '</div>'
      + _osFilterBarHtml()
      + '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards pi-mtbl" style="width:100%;border-collapse:collapse;min-width:960px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + ['Order No', 'Buyer Order No', 'Order Date', 'Against PI', 'Customer', 'Status', 'Total Qty', 'PDF', 'Actions'].map(h => '<th scope="col" style="padding:8px 10px;text-align:' + (h === 'Total Qty' ? 'right' : 'left') + ';font-size:11px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="osl-body"><tr><td colspan="9" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
      + '</div>';
  }

  function _osRenderTable() {
    Utils.clearPager('order-list'); // re-mounted below when there are rows to page
    const body = document.getElementById('osl-body');
    const countEl = document.getElementById('osl-count');
    if (!body) return;
    if (!_oslLoaded) {
      body.innerHTML = '<tr><td colspan="9" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    if (_oslLoadError) {
      body.innerHTML = '<tr><td colspan="9" style="padding:16px;text-align:center;color:#ef4444;font-size:12.5px;">' + esc(_oslLoadError) + '</td></tr>';
      if (countEl) countEl.textContent = '';
      return;
    }
    _osFillNewPicker();
    const rows = _osFilteredRows();
    if (countEl) countEl.textContent = rows.length + ' of ' + _oslRows.length;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="9" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">'
        + (_oslRows.length ? 'No Order Sheets match these filters' : 'No Order Sheets raised yet') + '</td></tr>';
      return;
    }
    const pg = Utils.pageSlice(rows, Utils.pageOf('order-list', [_oslFBuyer, _oslFFrom, _oslFTo]));
    Utils.mountPager(body, 'order-list', pg, (p) => { Utils.setPage('order-list', p); _osRenderTable(); });
    body.innerHTML = pg.rows.map(r => ''
      + '<tr style="border-bottom:1px solid #f1f5f9;">'
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;white-space:nowrap;">' + esc(r.orderNo) + '</td>'
        + '<td data-label="Buyer Order No" style="padding:8px 10px;font-size:12.5px;font-weight:600;">' + (r.buyerOrderNo ? esc(r.buyerOrderNo) : '<span style="color:#cbd5e1;">—</span>') + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.orderDate) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">' + esc(r.piNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.buyer) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + _osStatusPillHtml(r.status) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;white-space:nowrap;">' + (r.totalQty ? esc(r.totalQty) : '<span style="color:#cbd5e1;">—</span>') + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + (r.pdfLink ? '<a href="' + esc(r.pdfLink) + '" target="_blank" rel="noopener" class="pil-pdf">View PDF <span aria-hidden="true">↗</span><span class="sr-only"> (opens in a new tab)</span></a>' : '<span style="color:var(--text-muted);">—</span>')
          // The same order as a workbook, built server-side from its stored
          // lines — the factory and the loading team work it in Excel.
          + (r.form ? ' <span style="color:var(--text-muted);" aria-hidden="true">·</span> <a href="/api/order-sheet/xlsx?orderNo=' + encodeURIComponent(r.orderNo) + '" class="pil-pdf" title="Download this order as an Excel workbook">Excel</a>' : '')
        + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + '<div class="pil-acts">'
          // Straight into a new Packing List with this order already ticked —
          // the common case is shipping one order, and the picker is still
          // there for the times it is two or three.
          + (r.status === 'Cancelled' || r.status === 'Packed'
            ? ''
            : '<button type="button" class="osl-pack-btn btn-primary btn-sm" data-order="' + esc(r.orderNo) + '">Pack</button>')
          + _moreMenuHtml(
              // Packing material for this order: a Packing Box / Packing Sticker
              // PR pre-filled with its lines (box qty / pcs), order no. + buyer.
              (r.status === 'Cancelled' || !r.form ? '' : '<button type="button" role="menuitem" class="pil-mi osl-packpr-btn" data-order="' + esc(r.orderNo) + '" data-fmt="PACKING_BOX">Packing PR — Box</button>'
                + '<button type="button" role="menuitem" class="pil-mi osl-packpr-btn" data-order="' + esc(r.orderNo) + '" data-fmt="PACKING_STICKER">Packing PR — Sticker</button>')
              + (r.status === 'Cancelled' ? '' : '<button type="button" role="menuitem" class="pil-mi osl-cancel-btn" data-order="' + esc(r.orderNo) + '">Cancel Order</button>')
              + Utils.ownerDeleteBtn('osl-delete-btn pil-mi pil-mi-danger', 'order', r.orderNo).replace('<button ', '<button role="menuitem" '),
              'More actions for order ' + r.orderNo)
          + '</div>'
        + '</td>'
      + '</tr>').join('');
  }

  // An order's packing PR: one row per order line — boxes for a Packing Box
  // PR, pieces for a Packing Sticker PR — with the order no. and buyer in
  // Order No. The PAC-B / PAC-S code is picked per row (the order lines carry
  // no box or sticker code); the row says which item it is for.
  function _osOpenPackingPr(orderNo, fmt) {
    const r = _oslRows.find(x => x.orderNo === orderNo);
    const pr = window.Pages && window.Pages['pr-creation'];
    if (!r || !r.form || !pr || !pr.openWith) { Utils.showToast('PR page could not be opened', 'error'); return; }
    const box = fmt === 'PACKING_BOX';
    const num = (v) => Number(String(v ?? '').replace(/,/g, '')) || 0;
    const items = (r.form.items || []).filter(it => num(box ? it.boxes : it.qty) > 0).map(it => ({
      hint: [it.modelNo, it.itemName, it.size].filter(Boolean).join(' ') + (box ? ' · ' + (it.packing ? it.packing + ' pcs/box · ' : '') + num(it.boxes) + ' boxes' : ' · ' + num(it.qty) + ' pcs'),
      search: it.itemName || it.modelNo || '',
      fields: box ? { boxQty: num(it.boxes) } : { stickerQty: num(it.qty) },
    }));
    if (!items.length) { Utils.showToast('This order has no ' + (box ? 'box counts' : 'quantities') + ' to put on a PR', 'warning'); return; }
    const buyer = r.buyer || r.form.buyerName || '';
    pr.openWith({
      format: fmt, department: 'Packing Dept.',
      header: { orderNo: orderNo + (buyer ? ' — ' + buyer : ''), requestedBy: (window.currentUser && window.currentUser.name) || '' },
      items, note: items.length + ' line' + (items.length === 1 ? '' : 's') + ' from order ' + orderNo + ' — pick each ' + (box ? 'box' : 'sticker') + ' Item No.',
    });
  }

  // Priced PIs with no live order sheet yet — what "+ New Order Sheet" offers.
  // The PI List rows are fetched once here when this tab is opened on its own.
  let _osPiChoicesLoading = false;
  function _osFillNewPicker() {
    const sel = document.getElementById('osl-new-pi');
    if (!sel) return;
    if (!_pilLoaded) {
      if (!_osPiChoicesLoading) {
        _osPiChoicesLoading = true;
        Utils.apiFetch('/api/proforma-invoice/list')
          .then(rows => { _pilRows = rows || []; _pilLoaded = true; _pilLoadError = ''; })
          .catch(() => {})
          .finally(() => { _osPiChoicesLoading = false; if (_pilLoaded) _osFillNewPicker(); });
      }
      return;
    }
    const ordered = _osOrderedPiNos();
    const choices = _pilRows.filter(r => r.status === 'Priced' && r.form && !ordered.has(String(r.piNo).trim()));
    sel.innerHTML = '<option value="">' + (choices.length ? '+ New Order Sheet — pick a priced PI…' : 'No priced PI is waiting for an Order Sheet') + '</option>'
      + choices.map(r => '<option value="' + esc(r.piNo) + '">' + esc(r.piNo + ' — ' + (r.buyer || '') + (r.form.orderNo ? ' (Order No. ' + r.form.orderNo + ')' : '')) + '</option>').join('');
  }

  function _osBindListBar() {
    const q = document.getElementById('osl-q');
    if (!q) return;
    q.value = _oslFBuyer;
    document.getElementById('osl-from').value = _oslFFrom;
    document.getElementById('osl-to').value = _oslFTo;
    const newPi = document.getElementById('osl-new-pi');
    if (newPi) newPi.addEventListener('change', () => {
      const row = _pilRows.find(r => String(r.piNo) === newPi.value);
      if (row) _osStartFrom(row);
    });
    q.addEventListener('input', (e) => { _oslFBuyer = e.target.value; _osRenderTable(); });
    document.getElementById('osl-from').addEventListener('change', (e) => { _oslFFrom = e.target.value; _osRenderTable(); });
    document.getElementById('osl-to').addEventListener('change', (e) => { _oslFTo = e.target.value; _osRenderTable(); });
    document.getElementById('osl-clear').addEventListener('click', () => {
      _oslFBuyer = ''; _oslFFrom = ''; _oslFTo = '';
      q.value = ''; document.getElementById('osl-from').value = ''; document.getElementById('osl-to').value = '';
      _osRenderTable();
    });
    document.getElementById('osl-refresh').addEventListener('click', _osLoad);

    const body = document.getElementById('osl-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    _pilBindMenuDoc();
    body.addEventListener('click', async (e) => {
      const moreBtn = e.target.closest('.pil-more-btn');
      if (moreBtn) { _pilToggleMenu(moreBtn); return; }
      if (e.target.closest('.pil-mi')) _pilCloseMenus();
      const packBtn = e.target.closest('.osl-pack-btn');
      if (packBtn) { _plStartNew(packBtn.dataset.order); return; }
      const prBtn = e.target.closest('.osl-packpr-btn');
      if (prBtn) { _osOpenPackingPr(prBtn.dataset.order, prBtn.dataset.fmt); return; }
      const cancelBtn = e.target.closest('.osl-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('Order ' + cancelBtn.dataset.order + ' will be marked Cancelled. This can\'t be undone.', { title: 'Cancel Order Sheet', confirmText: 'Cancel Order', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/order-sheet/cancel?orderNo=' + encodeURIComponent(cancelBtn.dataset.order), { method: 'PUT' });
          Utils.showToast('Order ' + cancelBtn.dataset.order + ' cancelled', 'success');
          await _osLoad();
        } catch (err) { Utils.showToast(err.message || 'Failed to cancel', 'error'); }
        return;
      }
      const delBtn = e.target.closest('.osl-delete-btn');
      if (delBtn) {
        const orderNo = delBtn.dataset.order;
        if (!(await Utils.ownerDeleteConfirm('Order ' + orderNo + ' (its number can then be re-issued to a new order)'))) return;
        try {
          await Utils.apiFetch('/api/order-sheet?orderNo=' + encodeURIComponent(orderNo), { method: 'DELETE' });
          Utils.showToast('Order ' + orderNo + ' deleted', 'success');
          await _osLoad();
        } catch (err) { Utils.showToast(err.message || 'Failed to delete', 'error'); }
      }
    });
  }

  /* ── Create Order Sheet form (opened from a PI) ───────────────────────── */

  function _osStartFrom(row) {
    _osOf = { piNo: row.piNo, buyer: row.buyer, form: row.form };
    _view = 'orders';
    renderPage();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function _osCancelForm() {
    _osOf = null;
    renderPage();
  }

  // The PI stores the master's per-piece weight with each line (newer PIs);
  // an older PI's lines back it out of Total Weight ÷ Qty instead of leaving
  // the new column blank.
  function _osWeightPerPc(it) {
    if (it.weightPerPc) return it.weightPerPc;
    const qty = _num(it.qty), weight = _num(it.weight);
    return (qty > 0 && weight > 0) ? String(Math.round((weight / qty) * 1000) / 1000) : '';
  }

  // A PI raised before the per-box CBM was stored with the line backs it out
  // of Total CBM ÷ Total Box, same as the weight above.
  function _osCbmPerBox(it) {
    if (it.cbmPerBox) return it.cbmPerBox;
    const boxes = _num(it.boxes), cbm = _num(it.cbm);
    return (boxes > 0 && cbm > 0) ? String(Math.round((cbm / boxes) * 100000) / 100000) : '';
  }

  function _osOrderItemsHtml(items) {
    const head = ['#', 'Model No.', 'Client Code', 'Item Name', 'Size', 'SWG', 'Per Box Dozen Packing', 'Total Qty (Pcs/Set)', 'Total Box', 'CBM / Box', 'Total CBM', 'Weight Per Pc (Kgs)', 'Total Weight (Kgs)', 'Remarks'];
    // Identity columns are read-only — an order sheet confirms the PI's goods,
    // so changing what the item IS belongs on a PI revision, not here. The
    // quantities stay editable for a part shipment or a corrected box count,
    // and follow Qty the same way the PI form's do (see _recomputeRow).
    const editable = ['packing', 'qty', 'boxes', 'cbmPerBox', 'cbm', 'weightPerPc', 'weight', 'remarks'];
    const valOf = (it, f) => f === 'weightPerPc' ? _osWeightPerPc(it) : f === 'cbmPerBox' ? _osCbmPerBox(it) : (it[f] == null ? '' : it[f]);
    return '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table style="width:100%;border-collapse:collapse;min-width:1240px;">'
        + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + head.map(h => '<th style="padding:7px 8px;text-align:left;font-size:10.5px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;">' + esc(h) + '</th>').join('')
        + '</tr></thead>'
        + '<tbody id="os-items-tbody">'
          + items.map((it, i) => '<tr class="os-item-row" style="border-bottom:1px solid #f1f5f9;">'
            + '<td style="padding:6px 8px;font-size:12px;color:#94a3b8;">' + (i + 1) + '</td>'
            + ['modelNo', 'clientCode', 'itemName', 'size', 'swg'].map(f =>
                '<td style="padding:6px 8px;font-size:12.5px;">' + esc(it[f] || '')
                + '<input type="hidden" data-field="' + f + '" value="' + esc(it[f] || '') + '" /></td>').join('')
            + editable.map(f =>
                '<td style="padding:6px 8px;"><input type="text" data-field="' + f + '" ' + (['boxes', 'cbm', 'weight'].includes(f) ? 'class="pic-derived" ' : '') + 'value="' + esc(valOf(it, f)) + '" style="' + _cellInput + '" /></td>').join('')
            + '<input type="hidden" data-field="imageUrl" value="' + esc(it.imageUrl || '') + '" />'
          + '</tr>').join('')
        + '</tbody>'
      + '</table>'
    + '</div>'
    + _totalsBarHtml('os-totals');
  }

  function _osBindItems() {
    const tbody = document.getElementById('os-items-tbody');
    if (!tbody) return;
    tbody.addEventListener('input', (e) => {
      const input = e.target.closest('[data-field]');
      const row = e.target.closest('.os-item-row');
      if (!input || !row) return;
      const f = input.dataset.field;
      // A total typed by hand is pinned, as on the PI form; anything else
      // re-derives the totals from Qty.
      if (['boxes', 'cbm', 'weight'].includes(f)) { input.dataset.touched = '1'; _recomputeTotals(tbody); return; }
      if (['qty', 'packing', 'cbmPerBox', 'weightPerPc'].includes(f)) _recomputeRow(row);
    });
    _bindTotalsBar(document.getElementById('os-totals'));
  }

  function _osFormHtml() {
    const pi = (_osOf && _osOf.form) || {};
    const items = pi.items || [];
    const notes = (_orderDefaults && _orderDefaults.notes) || [];
    const noteSlots = 5;
    return '<form id="os-form" style="display:flex;flex-direction:column;gap:16px;">'
      + '<div class="pi-banner" style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">'
        + '<div>'
          + '<div style="font-size:13px;font-weight:700;color:#1e40af;">Order against ' + esc(_osOf.piNo) + '</div>'
          + '<div style="font-size:11.5px;color:#1e40af;opacity:.85;margin-top:2px;">The customer, the shipping terms and the lines come across from that PI. No pricing appears on an Order Sheet.</div>'
        + '</div>'
        + '<button type="button" id="os-form-cancel" style="padding:6px 12px;border-radius:8px;background:#fff;border:1.5px solid #bfdbfe;color:#1e40af;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">Back to Order Sheets</button>'
      + '</div>'

      + _sectionTitle('Order Details')
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">'
        // Issued server-side on submit, so the form cannot promise a number
        // that a concurrent order would take first.
        + _readonlyField('os-next-no', 'Order No.', 'Assigned on save')
        + _readonlyField('os-buyer-order-no', 'Buyer Order No. (from the PI)', pi.orderNo || '—')
        + _textField('os-order-date', 'Order Date', { type: 'date', value: _today() })
        + _textField('os-advance-date', 'Advance Received On', { type: 'date' })
        + _textField('os-delivery-date', 'Delivery / Dispatch Date', { type: 'date' })
      + '</div>'

      + _sectionTitle('Customer (from the PI)')
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">'
        + _readonlyField('os-buyer', 'Consignee', pi.buyerName || _osOf.buyer || '—')
        + _readonlyField('os-buyer-trn', 'TRN / VAT No.', pi.buyerTrn || '—')
        + _readonlyField('os-buyer-contact', 'Contact', pi.buyerContact || '—')
        + _readonlyField('os-terms', 'Terms of Payment', pi.paymentTerms || '—')
        + _readonlyField('os-pol', 'Port of Loading', pi.portOfLoading || '—')
        + _readonlyField('os-pod', 'Port of Discharge', pi.portOfDischarge || '—')
        + _readonlyField('os-pdel', 'Place of Delivery', pi.placeOfDelivery || '—')
        + _textField('os-email', 'Email (optional)', { value: '' })
      + '</div>'

      + _sectionTitle('Items')
      + _textField('os-shipment-note', 'Container / Shipment Note', { value: pi.shipmentNote || '' })
      + _osOrderItemsHtml(items)

      + _sectionTitle('Special Instructions / Packing & Marking')
      + '<div style="display:flex;flex-direction:column;gap:8px;">'
        + Array.from({ length: noteSlots }, (_, i) =>
            '<input type="text" class="os-note" value="' + esc(notes[i] || '') + '" placeholder="' + (i < notes.length ? '' : 'Anything the buyer asked for on this order…') + '" style="' + _inputStyle + '" />').join('')
      + '</div>'

      + '<button type="submit" id="os-submit-btn" style="align-self:flex-start;padding:10px 28px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13.5px;font-weight:700;cursor:pointer;">Create Order Sheet</button>'
    + '</form>';
  }


  function _osCollectItems() {
    return Array.from(document.querySelectorAll('#os-items-tbody .os-item-row')).map(row => {
      const item = {};
      row.querySelectorAll('[data-field]').forEach(el => { item[el.dataset.field] = el.value.trim(); });
      return item;
    }).filter(it => it.modelNo || it.itemName);
  }

  async function _osSubmit(e) {
    e.preventDefault();
    if (_osSaving) return;
    const btn = document.getElementById('os-submit-btn');
    const orderDate = document.getElementById('os-order-date').value;
    if (!orderDate) { Utils.showToast('Order Date is required', 'error'); return; }
    const items = _osCollectItems();
    if (!items.length) { Utils.showToast('This order has no items', 'error'); return; }

    _osSaving = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
    try {
      const body = {
        piNo: _osOf.piNo,
        orderDate,
        advanceReceivedOn: document.getElementById('os-advance-date').value,
        deliveryDate: document.getElementById('os-delivery-date').value,
        buyerEmail: document.getElementById('os-email').value.trim(),
        shipmentNote: document.getElementById('os-shipment-note').value.trim(),
        notes: Array.from(document.querySelectorAll('.os-note')).map(el => el.value.trim()).filter(Boolean),
        items,
      };
      _listsStale(); // a new PI / order / packing list → the list tabs fetch again
      const out = await Utils.apiFetch('/api/order-sheet', { method: 'POST', body: JSON.stringify(body) });
      Utils.showToast('Order Sheet ' + out.orderNo + ' created', 'success');
      if (!out.pdfLink) Utils.showToast('The order is logged, but its PDF could not be filed — raise it again or export the tab by hand', 'error');
      _osOf = null;
      _view = 'orders';
      renderPage();
    } catch (err) {
      Utils.showToast(err.message || 'Failed to create the Order Sheet', 'error');
    } finally {
      _osSaving = false;
      const b2 = document.getElementById('os-submit-btn');
      if (b2) { b2.disabled = false; b2.textContent = 'Create Order Sheet'; }
    }
  }

  /* ── Packing List — list view ──────────────────────────────────────────
     The end of the chain: PI → Order Sheet → Packing List. Read-only history
     off the "ERP Packing List Log" tab, same shape as the two lists above.
     Two columns are its own: the export INVOICE NO. the document is raised
     under (their LA-07 / LA-14 / LA-16 series), and an Orders column that is
     a list rather than a single number. ─────────────────────────────────── */
  function _pklFilteredRows() {
    return _pklRows.filter(r => {
      if (_pklFBuyer) {
        const q = _pklFBuyer.toLowerCase();
        if (!(r.buyer || '').toLowerCase().includes(q) && !(r.plNo || '').toLowerCase().includes(q)
          && !(r.invoiceNo || '').toLowerCase().includes(q)
          && !(r.orderNos || '').toLowerCase().includes(q) && !(r.piNos || '').toLowerCase().includes(q)
          && !(r.buyerOrderNos || '').toLowerCase().includes(q)) return false;
      }
      if (_pklFFrom && (r.plDate || '') < _pklFFrom) return false;
      if (_pklFTo && (r.plDate || '') > _pklFTo) return false;
      return true;
    });
  }

  async function _pklLoad() {
    _pklLoaded = false;
    _pklLoadError = '';
    _pklRenderTable();
    try {
      _pklRows = await Utils.apiFetch('/api/packing-list/list') || [];
      _fetchedAt.pkl = Date.now();
    } catch (e) {
      _fetchedAt.pkl = 0;
      _pklRows = [];
      _pklLoadError = e.message || 'Failed to load Packing Lists';
    }
    _pklLoaded = true;
    _pklRenderTable();
  }

  function _pklStatusPillHtml(status) {
    const styles = {
      Open: 'background:#f0fdf4;color:#15803d;',
      Cancelled: 'background:#f1f5f9;color:#64748b;',
    };
    return '<span style="display:inline-flex;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600;'
      + (styles[status] || styles.Open) + '">' + esc(status || 'Open') + '</span>';
  }

  // Sajil Sir's approve/reject decision, as recorded from the emailed
  // /pl-action link — a SEPARATE axis from the Open/Cancelled pill above
  // (see the comment on PACKING_LOG_HEADER in packing-list-format.js). Same
  // pill styling as po-creation.js's own approval pill.
  function _pklApprovalPillHtml(r) {
    const pill = (label, bg, fg, title) => '<span title="' + esc(title || '') + '" style="display:inline-flex;padding:2px 8px;border-radius:10px;background:' + bg + ';color:' + fg + ';font-size:11px;font-weight:600;">' + esc(label) + '</span>';
    if (r.status === 'Cancelled') return pill('—', '#f1f5f9', '#94a3b8');
    const who = r.decidedBy ? 'by ' + r.decidedBy + (r.decidedAt ? ' on ' + r.decidedAt : '') : '';
    if (r.approvalStatus === 'Approved') return pill('Approved', '#dcfce7', '#15803d', who);
    if (r.approvalStatus === 'Rejected') return pill('Rejected', '#fee2e2', '#b91c1c', who);
    return pill('Awaiting approval', '#fef3c7', '#b45309');
  }

  const _PKL_COLS = ['Packing List No', 'Date', 'Invoice No', 'Orders Shipped', 'Party', 'Status', 'Approval', 'Packed Qty', 'Cartons', 'PDF', 'Actions'];

  function _pklFilterBarHtml() {
    return '<div class="pi-fbar" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">'
      + '<input type="text" id="pkl-q" value="' + esc(_pklFBuyer) + '" placeholder="Search packing list no, invoice no, order no, buyer order no or party…" style="flex:1;min-width:220px;' + _inputStyle + '" />'
      + '<input type="date" id="pkl-from" value="' + esc(_pklFFrom) + '" style="' + _inputStyle + 'width:auto;" />'
      + '<span style="align-self:center;font-size:12px;color:#94a3b8;">to</span>'
      + '<input type="date" id="pkl-to" value="' + esc(_pklFTo) + '" style="' + _inputStyle + 'width:auto;" />'
      + '<button type="button" id="pkl-clear" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Clear</button>'
      + '<button type="button" id="pkl-refresh" style="padding:8px 14px;border-radius:8px;background:#fff;border:1.5px solid #e2e8f0;color:#1e293b;font-size:12.5px;font-weight:600;cursor:pointer;">Refresh</button>'
    + '</div>';
  }

  function _pklListHtml() {
    return '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap;">'
        + '<p style="font-size:12.5px;color:#64748b;margin:0;">The export department’s own packing list. One list can ship several orders for the same party, and a line can go part-shipped — the balance stays on the order for the next one.</p>'
        + '<div class="pi-pkl-head" style="display:flex;align-items:center;gap:10px;">'
          + '<span id="pkl-count" style="font-size:12px;color:#94a3b8;font-weight:600;"></span>'
          + '<button type="button" id="pkl-new" style="padding:8px 16px;border-radius:8px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap;">+ New Packing List</button>'
        + '</div>'
      + '</div>'
      + _pklFilterBarHtml()
      + '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
        + '<table class="m-cards pi-mtbl" style="width:100%;border-collapse:collapse;min-width:1020px;">'
          + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
            + _PKL_COLS.map(h => '<th style="padding:8px 10px;text-align:left;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">' + esc(h) + '</th>').join('')
          + '</tr></thead>'
          + '<tbody id="pkl-body"><tr><td colspan="' + _PKL_COLS.length + '" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading…</td></tr></tbody>'
        + '</table>'
      + '</div>';
  }

  function _pklRenderTable() {
    Utils.clearPager('packing-list'); // re-mounted below when there are rows to page
    const body = document.getElementById('pkl-body');
    const countEl = document.getElementById('pkl-count');
    if (!body) return;
    const span = _PKL_COLS.length;
    const notice = (html, color) => {
      body.innerHTML = '<tr><td colspan="' + span + '" style="padding:16px;text-align:center;color:' + color + ';font-size:12.5px;">' + html + '</td></tr>';
      if (countEl) countEl.textContent = '';
    };
    if (!_pklLoaded) return notice('Loading…', '#94a3b8');
    if (_pklLoadError) return notice(esc(_pklLoadError), '#ef4444');

    const rows = _pklFilteredRows();
    if (countEl) countEl.textContent = rows.length + ' of ' + _pklRows.length;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="' + span + '" style="padding:16px;text-align:center;color:#94a3b8;font-size:12.5px;">'
        + (_pklRows.length ? 'No Packing Lists match these filters' : 'No Packing Lists raised yet') + '</td></tr>';
      return;
    }
    const num = (v) => v ? esc(v) : '<span style="color:#cbd5e1;">—</span>';
    const pg = Utils.pageSlice(rows, Utils.pageOf('packing-list', [_pklFBuyer, _pklFFrom, _pklFTo]));
    Utils.mountPager(body, 'packing-list', pg, (p) => { Utils.setPage('packing-list', p); _pklRenderTable(); });
    body.innerHTML = pg.rows.map(r => ''
      + '<tr style="border-bottom:1px solid #f1f5f9;">'
        + '<td class="m-card-title" style="padding:8px 10px;font-size:12.5px;font-weight:700;white-space:nowrap;">' + esc(r.plNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">' + esc(r.plDate) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;font-weight:600;white-space:nowrap;">' + num(r.invoiceNo) + '</td>'
        + '<td style="padding:8px 10px;font-size:12px;line-height:1.5;">' + esc(r.orderNos || '—') + _buyerOrderLine(r.buyerOrderNos) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + esc(r.buyer) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + _pklStatusPillHtml(r.status) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + _pklApprovalPillHtml(r) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;white-space:nowrap;">' + num(r.totalQty) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;text-align:right;white-space:nowrap;">' + num(r.totalCartons) + '</td>'
        + '<td style="padding:8px 10px;font-size:12.5px;">' + (r.pdfLink ? '<a href="' + esc(r.pdfLink) + '" target="_blank" rel="noopener" style="color:var(--color-primary);font-weight:600;">View PDF</a>' : '<span style="color:#cbd5e1;">—</span>') + '</td>'
        + '<td class="m-card-actions" style="padding:8px 10px;font-size:12.5px;white-space:nowrap;">'
          + (r.status === 'Cancelled'
            ? '<span style="display:inline-flex;padding:2px 8px;border-radius:10px;background:#f1f5f9;color:#64748b;font-size:11px;font-weight:600;">Cancelled</span>'
            : '<button type="button" class="pkl-revise-btn" data-pl="' + esc(r.plNo) + '" title="Change cartons / lines and re-print under the same number" style="border:none;background:transparent;color:var(--color-primary);cursor:pointer;font-size:12.5px;font-weight:700;padding:2px 6px;">Revise</button>'
              + '<button type="button" class="pkl-inv-btn" data-pl="' + esc(r.plNo) + '" data-inv="' + esc(r.invoiceNo || '') + '" title="Change the invoice number and re-print the PDF" style="border:none;background:transparent;color:var(--color-primary);cursor:pointer;font-size:12.5px;font-weight:600;padding:2px 6px;">Edit Inv. No.</button>'
              + '<button type="button" class="pkl-cancel-btn" data-pl="' + esc(r.plNo) + '" style="border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:12.5px;font-weight:600;padding:2px 6px;">Cancel</button>')
          + (r.status !== 'Cancelled' && r.approvalStatus !== 'Approved' && r.approvalStatus !== 'Rejected'
            ? '<button type="button" class="pkl-resend-btn" data-pl="' + esc(r.plNo) + '" title="Email the approver again with Approve / Reject buttons" style="border:none;background:transparent;color:var(--color-primary);cursor:pointer;font-size:12.5px;font-weight:600;padding:2px 6px;">Resend mail</button>'
            : '')
          + Utils.ownerDeleteBtn('pkl-delete-btn', 'pl', r.plNo)
        + '</td>'
      + '</tr>').join('');
  }

  function _pklBindListBar() {
    const q = document.getElementById('pkl-q');
    if (!q) return;
    q.value = _pklFBuyer;
    document.getElementById('pkl-from').value = _pklFFrom;
    document.getElementById('pkl-to').value = _pklFTo;
    q.addEventListener('input', (e) => { _pklFBuyer = e.target.value; _pklRenderTable(); });
    document.getElementById('pkl-from').addEventListener('change', (e) => { _pklFFrom = e.target.value; _pklRenderTable(); });
    document.getElementById('pkl-to').addEventListener('change', (e) => { _pklFTo = e.target.value; _pklRenderTable(); });
    document.getElementById('pkl-clear').addEventListener('click', () => {
      _pklFBuyer = ''; _pklFFrom = ''; _pklFTo = '';
      q.value = ''; document.getElementById('pkl-from').value = ''; document.getElementById('pkl-to').value = '';
      _pklRenderTable();
    });
    document.getElementById('pkl-refresh').addEventListener('click', _pklLoad);
    document.getElementById('pkl-new').addEventListener('click', () => _plStartNew());

    const body = document.getElementById('pkl-body');
    if (!body || body.dataset.actionsBound) return;
    body.dataset.actionsBound = '1';
    body.addEventListener('click', async (e) => {
      // The invoice number follows the container stuffing order, which can
      // change after the list is raised — swapping two is two edits.
      const invBtn = e.target.closest('.pkl-inv-btn');
      if (invBtn) {
        const plNo = invBtn.dataset.pl;
        const next = await Utils.showPrompt('New invoice number for Packing List ' + plNo + '. The PDF is re-printed with it; nothing else on the list changes.',
          { title: 'Edit Invoice No.', value: invBtn.dataset.inv || '', placeholder: 'e.g. LA-22/26-27', confirmText: 'Save & Re-print' });
        if (next == null || !String(next).trim() || String(next).trim() === (invBtn.dataset.inv || '')) return;
        const dupe = _pklRows.find(x => x.plNo !== plNo && x.status !== 'Cancelled' && String(x.invoiceNo || '').trim().toLowerCase() === String(next).trim().toLowerCase());
        if (dupe && !(await Utils.showConfirm(String(next).trim() + ' is already on ' + dupe.plNo + '. Save it here as well? (Change ' + dupe.plNo + ' next if you are swapping the two.)', { title: 'Invoice No. already used', confirmText: 'Save anyway' }))) return;
        invBtn.disabled = true; invBtn.textContent = 'Saving…';
        try {
          await Utils.apiFetch('/api/packing-list/invoice-no?plNo=' + encodeURIComponent(plNo), { method: 'PUT', body: JSON.stringify({ invoiceNo: String(next).trim() }) });
          Utils.showToast('Invoice No. of ' + plNo + ' changed to ' + String(next).trim() + ' — PDF re-printed', 'success');
          await _pklLoad();
        } catch (err) {
          Utils.showToast(err.message || 'Failed to change the invoice number', 'error');
          invBtn.disabled = false; invBtn.textContent = 'Edit Inv. No.';
        }
        return;
      }
      const reviseBtn = e.target.closest('.pkl-revise-btn');
      if (reviseBtn) {
        const row = _pklRows.find(x => x.plNo === reviseBtn.dataset.pl);
        if (!row || !row.form || !Array.isArray(row.form.items)) { Utils.showToast('This packing list has no stored lines to revise from', 'error'); return; }
        _plStartRevise(row);
        return;
      }
      const cancelBtn = e.target.closest('.pkl-cancel-btn');
      if (cancelBtn) {
        const ok = await Utils.showConfirm('Packing List ' + cancelBtn.dataset.pl + ' will be marked Cancelled, and the quantities on it go back onto the orders as still to ship.', { title: 'Cancel Packing List', confirmText: 'Cancel Packing List', danger: true });
        if (!ok) return;
        try {
          await Utils.apiFetch('/api/packing-list/cancel?plNo=' + encodeURIComponent(cancelBtn.dataset.pl), { method: 'PUT' });
          Utils.showToast('Packing List ' + cancelBtn.dataset.pl + ' cancelled', 'success');
          await _pklLoad();
        } catch (err) { Utils.showToast(err.message || 'Failed to cancel', 'error'); }
        return;
      }
      const resendBtn = e.target.closest('.pkl-resend-btn');
      if (resendBtn) {
        try {
          const result = await Utils.apiFetch('/api/packing-list/resend-approval?plNo=' + encodeURIComponent(resendBtn.dataset.pl), { method: 'POST' });
          Utils.showToast('Approval mail resent to ' + (result.sentTo || 'the approver'), 'success');
        } catch (err) { Utils.showToast(err.message || 'Failed to resend', 'error'); }
        return;
      }
      const delBtn = e.target.closest('.pkl-delete-btn');
      if (delBtn) {
        const plNo = delBtn.dataset.pl;
        if (!(await Utils.ownerDeleteConfirm('Packing List ' + plNo + ' (its number can then be re-issued to a new one)'))) return;
        try {
          await Utils.apiFetch('/api/packing-list?plNo=' + encodeURIComponent(plNo), { method: 'DELETE' });
          Utils.showToast('Packing List ' + plNo + ' deleted', 'success');
          await _pklLoad();
        } catch (err) { Utils.showToast(err.message || 'Failed to delete', 'error'); }
      }
    });
  }

  /* ── Packing List — create form ────────────────────────────────────────
     Two steps on one screen. First pick the orders going into this shipment
     (several are normal, as long as they are for one party); then COUNT THE
     CARTONS. The document is carton-driven — cartons × pcs-per-carton is the
     packed quantity, and the per-carton weights and CBM multiply up the same
     way — so this form asks for exactly what the packer has in front of them
     and computes the rest live, the way their own sheet does.

     Nothing is read off the DOM until submit EXCEPT when the picked set
     changes: picking another order re-renders the line table, so what has been
     typed is harvested into _plNew.values first and seeded straight back in. */

  function _plLineKey(orderNo, lineIdx) { return orderNo + '#' + lineIdx; }

  // Round the way the printed sheet does, so what is shown here and what is
  // filed are the same number.
  function _plRound(v, dp) {
    const f = Math.pow(10, dp);
    return Math.round((_num(v)) * f) / f;
  }

  // A line the form has not seen before starts from the order's own figures.
  // Cartons FLOOR the balance rather than rounding it up — a rounded-up carton
  // count would ship more than the order has left and be refused on submit.
  // Whatever the floor leaves behind is the part carton, and the packer says
  // what is in it by typing over Packed Qty.
  function _plSeedValues(line) {
    const perCarton = _num(line.perCartonHint);
    const cartons = perCarton > 0 ? Math.floor(line.balanceQty / perCarton) : 0;
    return {
      // Pre-loaded from the sticker master by the line's client code; the
      // packer can still type over it.
      barcode: line.barcodeHint || '',
      cartons: cartons > 0 ? String(cartons) : '',
      perCarton: perCarton > 0 ? String(perCarton) : '',
      packedQty: '',
      netPerCarton: line.netPerCartonHint ? String(line.netPerCartonHint) : '',
      grossPerCarton: '',
      cbmPerCarton: line.cbmPerCartonHint ? String(line.cbmPerCartonHint) : '',
      // Packed Qty follows cartons × pcs-per-carton until the packer types
      // over it — the only way their format can express a part carton.
      auto: { packedQty: true },
    };
  }

  // ?all=1 keeps the fully-shipped orders in the answer. They are not offered
  // for ticking — _plShippable filters them out — but having them here is what
  // lets the empty tick-list say which of the two empty states it is in: no
  // order sheets raised at all, or every one of them already shipped. Guessing
  // wrong there sent someone looking for a bug that was not one.
  async function _plLoadPending() {
    _plPendingLoaded = false;
    _plPendingError = '';
    try {
      // When revising, that list's own quantities are added back to the
      // balance — otherwise its own cartons would read as already shipped.
      const ex = _plNew && _plNew.revising ? '&except=' + encodeURIComponent(_plNew.revising) : '';
      _plPending = await Utils.apiFetch('/api/packing-list/pending?all=1' + ex) || [];
    } catch (e) {
      _plPending = [];
      _plPendingError = e.message || 'Failed to load orders pending dispatch';
    }
    _plPendingLoaded = true;
  }

  // The orders with something still to ship — the only ones worth ticking.
  function _plShippable() {
    return _plPending.filter(o => o.balanceQty > 0);
  }

  function _plPickedOrders() {
    if (!_plNew) return [];
    return _plNew.picked.map(no => _plPending.find(o => o.orderNo === no)).filter(Boolean);
  }

  // Which party this packing list is locked to, once anything is picked. The
  // server refuses a mixed-party packing list outright; the picker greys the
  // others out so nobody gets that far.
  function _plLockedBuyerKey() {
    const first = _plPickedOrders()[0];
    return first ? first.buyerKey : '';
  }

  // State only — _plStartNew paints it; openPackingListFor() navigates first
  // when the doer is arriving from another page.
  function _plSeedNew(orderNo) {
    const D = _packingDefaults || {};
    _plNew = {
      picked: [],
      values: {},
      // Set when the form was opened from an order row rather than from the
      // New button. It cannot be picked yet — the pending orders may not have
      // arrived — so renderPage applies it once they have.
      preselect: String(orderNo || '').trim(),
      // Whether the Order No. tick-list is showing. Kept in state, not in the
      // DOM, so it survives the repaint each tick causes.
      pickerOpen: false,
      header: {
        plDate: _today(), invoiceNo: '', cha: '',
        containerSize: D.containerSize || '',
        productCategory: D.productCategory || '',
      },
    };
    // Always re-read the orders when the form opens. They were being fetched
    // once and kept for the life of the page, so an order sheet raised after
    // this page loaded never showed up — and the empty list it left behind
    // looked exactly like "there is nothing to pack".
    _plPendingLoaded = false;
    _view = 'packing';
  }

  // Revise (Khurshid, 27 Nov: "addition or deletion ka option nahi hai" —
  // one carton was added after the list was raised). The same form, filled
  // from the stored list; saving rewrites it under the same number.
  function _plStartRevise(row) {
    const f = row.form || {};
    _plSeedNew('');
    _plNew.revising = row.plNo;
    _plNew.revision = (Number(f.revision) || 0) + 1;
    _plNew.picked = (f.orderNos || []).slice();
    _plNew.order = [];
    const str = (v) => (v == null || v === '' || Number(v) === 0) ? '' : String(v);
    (f.items || []).forEach(it => {
      const key = _plLineKey(it.orderNo, it.lineIdx);
      _plNew.order.push(key);
      const auto = _num(it.packedQty) === _num(it.cartons) * _num(it.perCarton);
      _plNew.values[key] = {
        barcode: it.barcode || '', cartons: str(it.cartons), perCarton: str(it.perCarton),
        packedQty: auto ? '' : str(it.packedQty),
        netPerCarton: str(it.netPerCarton), grossPerCarton: str(it.grossPerCarton), cbmPerCarton: str(it.cbmPerCarton),
        auto: { packedQty: auto },
      };
    });
    _plNew.header = {
      plDate: row.plDate || f.plDate || _today(), invoiceNo: f.invoiceNo || row.invoiceNo || '', cha: f.cha || '',
      containerSize: f.containerSize || '', productCategory: f.productCategory || '',
    };
    _goToView();
  }

  function _plStartNew(orderNo) {
    _plSeedNew(orderNo);
    _goToView();
  }

  // Consumes _plNew.preselect once — a second pass must not re-tick an order
  // the user has since unticked.
  function _plApplyPreselect() {
    if (!_plNew || !_plNew.preselect) return;
    const orderNo = _plNew.preselect;
    _plNew.preselect = '';
    // Against the shippable ones, not every order the server sent back — a
    // fully-shipped order is in _plPending now (see _plLoadPending) but must
    // still not be tickable.
    if (!_plShippable().some(o => o.orderNo === orderNo)) {
      Utils.showToast('Order ' + orderNo + ' has nothing left to ship', 'warning');
    } else if (!_plNew.picked.includes(orderNo)) {
      _plNew.picked = _plNew.picked.concat([orderNo]);
    }
  }

  function _plCancelForm() {
    _plNew = null;
    renderPage();
  }

  // Reads the form back into _plNew so a re-render does not lose it.
  function _plHarvest() {
    if (!_plNew) return;
    const dateEl = document.getElementById('pl-date');
    if (dateEl) {
      const h = _plNew.header;
      h.plDate = dateEl.value;
      h.invoiceNo = document.getElementById('pl-invoice-no').value;
      h.containerSize = document.getElementById('pl-container-size').value;
      h.cha = document.getElementById('pl-cha').value;
      h.productCategory = document.getElementById('pl-category').value;
    }
    document.querySelectorAll('#pl-lines-tbody .pl-line-row, #pl-lines-tbody .pl-line-removed').forEach(row => {
      const key = row.dataset.key;
      const v = _plNew.values[key] || (_plNew.values[key] = { auto: {} });
      row.querySelectorAll('[data-field]').forEach(el => { v[el.dataset.field] = el.value; });
      const qtyEl = row.querySelector('[data-field="packedQty"]');
      if (qtyEl) v.auto.packedQty = qtyEl.dataset.auto === '1';
    });
  }

  /* ── header fields ────────────────────────────────────────────────────
     Container Size and the product-category band are free text with their
     usual answers offered — "20 FT HC" and "ALUMINIUM UTENSILS (QUEEN BRAND)"
     cover almost every shipment, but the band has always been typed per
     container and must stay typeable. ─────────────────────────────────── */
  function _plListField(id, label, value, options, placeholder) {
    const listId = id + '-list';
    return _fieldWrap(label, ''
      + '<input type="text" id="' + id + '" list="' + listId + '" value="' + esc(value || '') + '"'
      + ' placeholder="' + esc(placeholder || '') + '" style="' + _inputStyle + '" />'
      + '<datalist id="' + listId + '">'
        + (options || []).map(o => '<option value="' + esc(o) + '"></option>').join('')
      + '</datalist>');
  }

  /* ── the Order No. field IS the order picker ──────────────────────────
     The printed document's header carries "ORDER NO :- P00595, P00660", so
     that is where picking them belongs: clicking the field drops a tick-list
     of every order with something left to ship. Each row shows the party and
     the balance, because two orders for different buyers look identical by
     number alone — and orders for a DIFFERENT party than the one already
     picked are shown greyed and untickable, since a packing list ships to one
     consignee (the server refuses a mixed one outright). ───────────────── */
  function _plOrderOptionHtml(o) {
    const locked = _plLockedBuyerKey();
    const picked = _plNew.picked.includes(o.orderNo);
    const blocked = !!locked && !picked && o.buyerKey !== locked;
    return '<label style="display:flex;gap:9px;align-items:flex-start;padding:8px 11px;border-bottom:1px solid #f1f5f9;'
      + 'background:' + (picked ? '#f0f9ff' : '#fff') + ';cursor:' + (blocked ? 'not-allowed' : 'pointer') + ';opacity:' + (blocked ? '.5' : '1') + ';">'
      + '<input type="checkbox" class="pl-order-pick" data-order="' + esc(o.orderNo) + '"' + (picked ? ' checked' : '') + (blocked ? ' disabled' : '') + ' style="margin-top:2px;flex:none;" />'
      + '<div style="min-width:0;flex:1;">'
        + '<div style="font-size:12.5px;font-weight:700;color:#0f172a;">' + esc(o.orderNo) + '</div>'
        + '<div style="font-size:11.5px;color:#64748b;margin-top:1px;">' + esc(o.buyer || '—') + '</div>'
        + '<div style="font-size:11px;color:#94a3b8;margin-top:2px;">'
          + esc(o.orderDate || '') + (o.piNo ? ' · ' + esc(o.piNo) : '')
        + '</div>'
        + _buyerOrderLine(o.buyerOrderNo)
        + '<div style="font-size:11.5px;margin-top:3px;font-weight:600;color:' + (o.packedQty ? '#b45309' : '#15803d') + ';">'
          + 'Balance ' + esc(o.balanceQty) + ' of ' + esc(o.orderedQty)
          + (o.packedQty ? ' · ' + esc(o.packedQty) + ' already shipped' : '')
        + '</div>'
        + (blocked ? '<div style="font-size:11px;color:#ef4444;margin-top:3px;">Different party — not on this packing list</div>' : '')
      + '</div>'
    + '</label>';
  }

  // A Refresh sits at the top of the list because an order raised in another
  // tab while this form was open would otherwise never appear — the list is
  // read when the form opens, and a stale empty one reads exactly like "there
  // is nothing to pack".
  function _plOrderDdHeadHtml(countText) {
    return '<div style="position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:8px;'
      + 'padding:7px 11px;background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
      + '<span style="font-size:11px;color:#94a3b8;font-weight:600;text-transform:uppercase;letter-spacing:.04em;">' + esc(countText) + '</span>'
      + '<button type="button" id="pl-order-refresh" style="border:none;background:transparent;color:var(--color-primary);cursor:pointer;font-size:11.5px;font-weight:700;padding:2px 4px;">Refresh</button>'
    + '</div>';
  }

  function _plOrderDdHtml() {
    const note = (text, color) => '<div style="padding:14px;text-align:center;color:' + color + ';font-size:12.5px;line-height:1.5;">' + esc(text) + '</div>';
    if (!_plPendingLoaded) return note('Loading orders…', '#94a3b8');
    if (_plPendingError) return _plOrderDdHeadHtml('Could not load') + note(_plPendingError, '#ef4444');
    // Two different empty states, and saying the wrong one is worse than
    // saying nothing: "everything is shipped" when in fact no order sheet has
    // ever been raised sends someone hunting for a fault that is not there.
    if (!_plPending.length) {
      return _plOrderDdHeadHtml('No orders')
        + note('No Order Sheets have been raised yet. Raise one from a priced PI on the PI List, then come back.', '#94a3b8');
    }
    const rows = _plShippable();
    if (!rows.length) {
      return _plOrderDdHeadHtml('0 of ' + _plPending.length)
        + note('All ' + _plPending.length + ' order' + (_plPending.length > 1 ? 's are' : ' is') + ' fully shipped — there is nothing left to pack.', '#94a3b8');
    }
    return _plOrderDdHeadHtml(rows.length + ' of ' + _plPending.length + ' still to ship')
      + rows.map(_plOrderOptionHtml).join('');
  }

  function _plOrderNoField() {
    const picked = _plNew.picked;
    const empty = !picked.length;
    return _fieldWrap('Order No.', ''
      + '<div id="pl-order-no" style="display:flex;align-items:center;gap:8px;padding:8px 10px;border:1.5px solid '
        + (empty ? '#cbd5e1' : 'var(--color-primary)') + ';border-radius:8px;font-size:13px;cursor:pointer;background:#fff;'
        + (empty ? 'border-style:dashed;' : '') + '">'
        + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:'
          + (empty ? '#94a3b8' : '#1e293b') + ';font-weight:' + (empty ? '400' : '600') + ';">'
          + esc(empty ? 'Click to tick the orders going in' : picked.join(', ')) + '</span>'
        + (empty ? '' : '<span style="flex:none;padding:1px 7px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);font-size:11px;font-weight:700;">' + picked.length + '</span>')
        + '<span style="flex:none;color:#94a3b8;font-size:10px;">▼</span>'
      + '</div>'
      + '<div id="pl-order-dd" style="display:none;position:fixed;z-index:60;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:340px;overflow-y:auto;"></div>');
  }

  function _plCloseOrderDd() {
    const dd = document.getElementById('pl-order-dd');
    if (dd) dd.style.display = 'none';
    if (_plNew) _plNew.pickerOpen = false;
  }

  function _plBindOrderPicker() {
    const field = document.getElementById('pl-order-no');
    const dd = document.getElementById('pl-order-dd');
    if (!field || !dd) return;

    const open = () => {
      dd.innerHTML = _plOrderDdHtml();
      const rect = field.getBoundingClientRect();
      dd.style.top = (rect.bottom + 3) + 'px';
      dd.style.left = rect.left + 'px';
      // The field sits in a narrow grid column; the list needs room for a
      // party name and a balance line, so it is allowed to be wider.
      dd.style.width = Math.max(rect.width, 320) + 'px';
      dd.style.display = 'block';
      _plNew.pickerOpen = true;
    };

    field.addEventListener('click', (e) => {
      e.stopPropagation();                       // do not trip the close-on-document handler
      if (dd.style.display === 'block') _plCloseOrderDd(); else open();
    });
    dd.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!e.target.closest('#pl-order-refresh')) return;
      dd.innerHTML = '<div style="padding:14px;text-align:center;color:#94a3b8;font-size:12.5px;">Loading orders…</div>';
      _plLoadPending().then(() => {
        if (_view !== 'packing' || !_plNew) return;
        _plNew.pickerOpen = true;
        renderPage();
      });
    });
    dd.addEventListener('change', (e) => {
      const box = e.target.closest('.pl-order-pick');
      if (!box) return;
      // Everything typed so far survives the re-render the new line table
      // forces — see the note on _plNew.
      _plHarvest();
      const orderNo = box.dataset.order;
      _plNew.picked = box.checked
        ? _plNew.picked.concat([orderNo])
        : _plNew.picked.filter(n => n !== orderNo);
      // Ticking a second order should not mean re-opening the list to tick a
      // third, so the repaint below puts it straight back.
      _plNew.pickerOpen = true;
      renderPage();
    });

    if (!_plDocCloseBound) {
      _plDocCloseBound = true;
      document.addEventListener('click', _plCloseOrderDd);
    }
    if (_plNew.pickerOpen) open();
  }

  // Column set of the line table, in the order the printed document has them.
  // `w` is the column's min-width in px and `al` its alignment — header and
  // cells share both, so a number's heading sits over the number. Without
  // fixed widths the auto table layout let a long Item Code (no-wrap) eat the
  // row and squeezed Description into a wrapped sliver, while the inputs
  // (width:100%) collapsed — the "alignment" complaint of 19 Nov.
  const _PL_LINE_COLS = [
    { label: 'Move', kind: 'move', w: 74, al: 'center' },
    { label: 'Order No.', kind: 'ro', w: 112 },
    { label: 'Item Code', kind: 'ro', w: 130 },
    { label: 'Description', kind: 'ro', w: 210 },
    { label: 'Size', kind: 'ro', w: 64 },
    { label: 'Size (MM)', kind: 'ro', w: 58 },
    { label: 'Barcode', kind: 'in', field: 'barcode', w: 128 },
    { label: 'Carton No.', kind: 'calc', w: 76, al: 'center' },
    { label: 'Ordered', kind: 'ro', w: 64, al: 'right' },
    { label: 'Already Packed', kind: 'ro', w: 64, al: 'right' },
    { label: 'Balance', kind: 'ro', w: 64, al: 'right' },
    { label: 'Total Cartons', kind: 'in', field: 'cartons', w: 72, al: 'right' },
    { label: 'Pcs / Carton', kind: 'in', field: 'perCarton', w: 72, al: 'right' },
    { label: 'Packed Qty', kind: 'in', field: 'packedQty', w: 80, al: 'right' },
    { label: 'Net Wt / Carton', kind: 'in', field: 'netPerCarton', w: 80, al: 'right' },
    { label: 'Gr. Wt / Carton', kind: 'in', field: 'grossPerCarton', w: 80, al: 'right' },
    { label: 'CBM / Carton', kind: 'in', field: 'cbmPerCarton', w: 86, al: 'right' },
    { label: 'Total Net Wt', kind: 'calc', w: 76, al: 'right' },
    { label: 'Total Gr. Wt', kind: 'calc', w: 76, al: 'right' },
    { label: 'Total CBM', kind: 'calc', w: 76, al: 'right' },
    { label: 'Per Pcs Wt', kind: 'calc', w: 70, al: 'right' },
  ];
  const _PL_COL_BY_FIELD = {};
  _PL_LINE_COLS.forEach(c => { if (c.field) _PL_COL_BY_FIELD[c.field] = c; });

  function _plLinesHtml() {
    const orders = _plPickedOrders();
    if (!orders.length) {
      return '<div style="padding:18px;text-align:center;color:#94a3b8;font-size:12.5px;border:1px dashed #e2e8f0;border-radius:10px;">Tick the orders in the Order No. box above and their lines appear here.</div>';
    }
    const ro = 'padding:7px 7px;font-size:11.5px;white-space:nowrap;vertical-align:top;';
    // Item Code / Description wrap inside their column instead of widening it.
    const wrap = 'padding:7px 7px;font-size:11.5px;white-space:normal;word-break:break-word;line-height:1.35;vertical-align:top;';
    const calc = 'padding:7px 7px;font-size:11.5px;white-space:nowrap;text-align:right;color:#475569;background:#f8fafc;vertical-align:top;';
    const rows = [];
    // Row order is the packer's to set (drag / ▲▼ — Sajil sir, 19 Nov: an
    // item landing at the end should be movable up). Carton numbers run down
    // the rows in this order and the server keeps the order it is sent.
    const entries = [];
    orders.forEach(o => o.lines.forEach(line => entries.push({ o, line, key: _plLineKey(o.orderNo, line.lineIdx), i: entries.length })));
    const pos = new Map((_plNew.order || []).map((k, i) => [k, i]));
    const rank = (e) => pos.has(e.key) ? pos.get(e.key) : 1e6 + e.i;
    entries.sort((a, b) => rank(a) - rank(b));
    _plNew.order = entries.map(e => e.key);
    const mvBtn = 'display:block;width:22px;height:16px;line-height:14px;padding:0;margin:0 auto;border:1px solid #e2e8f0;border-radius:4px;background:#fff;color:#64748b;font-size:9px;cursor:pointer;';
    // A row removed with ✕ (2 Dec 2026: "item row deletion ka option") stays in
    // the DOM hidden, under another class — so it is not saved, counted or
    // numbered — and Restore brings it back with what was typed in it.
    const removed = new Set(_plNew.removed || []);
    // Lines already fully packed on other lists are hidden unless asked for
    // (2 Dec 2026: a 30-line order showed 26 locked rows to scroll past).
    const doneCount = entries.filter(e => e.line.balanceQty <= 0).length;
    entries.forEach(({ o, line }) => {
      if (line.balanceQty <= 0 && !_plNew.showDone) return;
      // A line with nothing left is shown, greyed and locked — seeing that it
      // is done is more useful than wondering where it went.
      const done = line.balanceQty <= 0;
      const key = _plLineKey(o.orderNo, line.lineIdx);
      // On a revision a line that was not on the list starts with its
      // per-carton hints but no cartons — typing cartons adds it.
      const v = _plNew.values[key] || (_plNew.values[key] = (!done && _plNew.revising)
        ? Object.assign(_plSeedValues(line), { cartons: '' })
        : done
        ? { barcode: '', cartons: '', perCarton: '', packedQty: '', netPerCarton: '', grossPerCarton: '', cbmPerCarton: '', auto: {} }
        : _plSeedValues(line));
      const cell = (f, extra) => '<td style="padding:3px 4px;vertical-align:top;"><input type="text" data-field="' + f + '" value="' + esc(v[f] == null ? '' : v[f]) + '"'
        + (done ? ' disabled' : '') + (extra || '') + ' style="' + _cellInput + 'font-size:11.5px;padding:5px 6px;text-align:' + (_PL_COL_BY_FIELD[f].al || 'left') + ';' + (done ? 'background:#f8fafc;color:#cbd5e1;' : '') + '" /></td>';
      const gone = removed.has(key);
      rows.push('<tr class="' + (gone ? 'pl-line-removed' : 'pl-line-row') + '" data-key="' + esc(key) + '" data-order="' + esc(o.orderNo) + '" data-line="' + line.lineIdx + '" data-balance="' + line.balanceQty + '" style="border-bottom:1px solid #f1f5f9;' + (done ? 'opacity:.55;' : '') + (gone ? 'display:none;' : '') + '">'
        // The buyer's own order no. and item code (Saif Plus "001-0243")
        // ride under ours — the printed sheet carries both in ORDER NO. /
        // BUYER CODE, and the packer matches cartons by them.
        + '<td style="padding:4px 2px;vertical-align:top;text-align:center;white-space:nowrap;">'
          + '<span class="pl-drag" title="Drag to move this line" style="display:inline-block;cursor:grab;color:#94a3b8;font-size:14px;line-height:1;padding:0 2px;vertical-align:middle;">⠿</span>'
          + '<span style="display:inline-block;vertical-align:middle;">'
            + '<button type="button" data-move="up" title="Move up" style="' + mvBtn + 'margin-bottom:2px;">▲</button>'
            + '<button type="button" data-move="down" title="Move down" style="' + mvBtn + '">▼</button>'
          + '</span>'
          + '<button type="button" data-del="1" title="Remove this line from the packing list" style="display:inline-block;vertical-align:middle;margin-left:4px;width:22px;height:22px;line-height:20px;padding:0;border:1px solid #fecaca;border-radius:5px;background:#fef2f2;color:#dc2626;font-size:12px;font-weight:700;cursor:pointer;">✕</button>'
          + '</td>'
        + '<td style="' + ro + 'font-weight:600;color:#475569;">' + esc(o.orderNo)
          + (o.buyerOrderNo ? '<div style="font-weight:500;font-size:10.5px;color:#64748b;margin-top:2px;">Buyer: ' + esc(o.buyerOrderNo) + '</div>' : '') + '</td>'
        + '<td style="' + wrap + '">' + esc(line.modelNo)
          + (line.clientCode ? '<div style="font-size:10.5px;color:#1d4ed8;font-weight:600;margin-top:2px;">Buyer code: ' + esc(line.clientCode) + '</div>' : '') + '</td>'
        + '<td style="' + wrap + '">' + esc(line.itemName) + '</td>'
        + '<td style="' + wrap + '">' + esc(line.size) + '</td>'
        + '<td style="' + ro + '">' + esc(line.swg) + '</td>'
        + cell('barcode')
        + '<td class="pl-carton-no" style="' + calc + 'text-align:center;">—</td>'
        + '<td style="' + ro + 'text-align:right;color:#64748b;">' + esc(line.orderedQty) + '</td>'
        + '<td style="' + ro + 'text-align:right;color:' + (line.packedQty ? '#b45309' : '#cbd5e1') + ';">' + esc(line.packedQty || 0)
          + (done && (line.packedIn || []).length ? '<div style="font-size:9.5px;color:#64748b;white-space:normal;text-align:right;margin-top:2px;" title="Fully packed on this packing list — revise that one to change it">in ' + esc(line.packedIn.join(', ')) + '</div>' : '') + '</td>'
        + '<td style="' + ro + 'text-align:right;font-weight:700;color:' + (done ? '#94a3b8' : '#15803d') + ';">' + esc(line.balanceQty) + '</td>'
        + cell('cartons')
        + cell('perCarton')
        + cell('packedQty', ' data-auto="' + (v.auto && v.auto.packedQty ? '1' : '0') + '"')
        + cell('netPerCarton')
        + cell('grossPerCarton')
        + cell('cbmPerCarton')
        + '<td class="pl-net-total" style="' + calc + '">—</td>'
        + '<td class="pl-gross-total" style="' + calc + '">—</td>'
        + '<td class="pl-cbm-total" style="' + calc + '">—</td>'
        + '<td class="pl-per-pcs" style="' + calc + '">—</td>'
      + '</tr>');
    });
    return (doneCount ? '<div style="margin-bottom:8px;padding:7px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:12px;color:#475569;">'
        + doneCount + ' line(s) are already fully packed on other packing lists' + (_plNew.showDone ? ' — shown greyed and locked (revise that list to change them).' : ' and are hidden.')
        + ' <button type="button" id="pl-toggle-done" style="margin-left:6px;border:0;background:none;color:#1d4ed8;font-weight:700;cursor:pointer;text-decoration:underline;font-size:12px;">' + (_plNew.showDone ? 'Hide them' : 'Show them') + '</button></div>' : '')
      + '<div id="pl-removed-bar" style="' + (removed.size ? '' : 'display:none;') + 'margin-bottom:8px;padding:7px 12px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-size:12px;color:#991b1b;">'
        + '<span id="pl-removed-n">' + removed.size + '</span> line(s) removed — not on this packing list. '
        + '<button type="button" id="pl-restore" style="margin-left:6px;border:0;background:none;color:#1d4ed8;font-weight:700;cursor:pointer;text-decoration:underline;font-size:12px;">Restore</button></div>'
      + '<div style="overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;">'
      + '<table style="width:100%;border-collapse:collapse;table-layout:fixed;min-width:' + _PL_LINE_COLS.reduce((s, c) => s + c.w, 0) + 'px;">'
        + '<colgroup>' + _PL_LINE_COLS.map(c => '<col style="width:' + c.w + 'px;">').join('') + '</colgroup>'
        + '<thead><tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;">'
          + _PL_LINE_COLS.map(c => '<th style="padding:6px 7px;text-align:' + (c.al || 'left') + ';vertical-align:bottom;font-size:10px;line-height:1.25;color:'
              + (c.kind === 'calc' ? '#cbd5e1' : '#94a3b8') + ';text-transform:uppercase;letter-spacing:.04em;white-space:normal;">'
              + esc(c.label) + (c.kind === 'calc' ? ' *' : '') + '</th>').join('')
        + '</tr></thead>'
        + '<tbody id="pl-lines-tbody">' + rows.join('') + '</tbody>'
      + '</table>'
    + '</div>'
    + '<div style="font-size:11px;color:#94a3b8;margin-top:6px;">* computed: Packed Qty = Cartons × Pcs/Carton · the three totals = per-carton × Cartons · Per Pcs Wt = Net Wt per Carton ÷ Pcs/Carton. Carton numbers run in one unbroken series down the document. Type over Packed Qty for a part carton.</div>'
    + '<div id="pl-totals" style="display:flex;gap:18px;flex-wrap:wrap;margin-top:10px;font-size:12.5px;color:#475569;"></div>';
  }

  function _plFormHtml() {
    const h = _plNew.header;
    const lead = _plPickedOrders()[0];
    const D = _packingDefaults || {};
    return '<form id="pl-form" style="display:flex;flex-direction:column;gap:16px;">'
      + '<div class="pi-banner" style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">'
        + '<div>'
          + (_plNew.revising
            ? '<div style="font-size:13px;font-weight:700;color:#1e40af;">Revise Packing List ' + esc(_plNew.revising) + ' (Rev ' + _plNew.revision + ')</div>'
              + '<div style="font-size:11.5px;color:#1e40af;opacity:.85;margin-top:2px;">Change the cartons, add a line (type its cartons) or remove one (clear its cartons), or tick another order. Saving keeps the same number, re-prints the PDF as Rev ' + _plNew.revision + ' and sends it for approval again.</div>'
            : '<div style="font-size:13px;font-weight:700;color:#1e40af;">New Packing List</div>'
              + '<div style="font-size:11.5px;color:#1e40af;opacity:.85;margin-top:2px;">Pick every order going in this container — they must all be for one party. Then count the cartons; the quantities, weights, CBM and carton numbers follow from that.</div>')
        + '</div>'
        + '<button type="button" id="pl-form-cancel" style="padding:6px 12px;border-radius:8px;background:#fff;border:1.5px solid #bfdbfe;color:#1e40af;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">Back to Packing Lists</button>'
      + '</div>'

      + _sectionTitle('Header')
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">'
        // Issued server-side on submit, so the form cannot promise a number a
        // concurrent packing list would take first.
        + _readonlyField('pl-next-no', 'Packing List No.', _plNew.revising || 'Assigned on save')
        + _textField('pl-invoice-no', 'Invoice No.', { value: h.invoiceNo, placeholder: 'e.g. LA - 14' })
        + _textField('pl-date', 'Date', { type: 'date', value: h.plDate })
        + _plListField('pl-container-size', 'Container Size', h.containerSize, D.containerSizeOptions, 'e.g. 20 FT HC')
        + _textField('pl-cha', 'CHA', { value: h.cha })
        + _plOrderNoField()
        + _readonlyField('pl-party', 'Party Name', (lead && lead.buyer) || '— pick an order —')
        + _readonlyField('pl-total-cartons', 'Total Cartons', '0 NOS')
      + '</div>'
      + _plListField('pl-category', 'Product Category (the band above the table)', h.productCategory, D.productCategoryOptions, 'e.g. ALUMINIUM UTENSILS (QUEEN BRAND)')

      + _sectionTitle('Carton Count')
      + _plLinesHtml()

      + '<button type="submit" id="pl-submit-btn" style="align-self:flex-start;padding:10px 28px;border-radius:9px;background:var(--color-primary);color:var(--color-primary-text);border:none;font-size:13.5px;font-weight:700;cursor:pointer;">' + (_plNew.revising ? 'Save Revision' : 'Create Packing List') + '</button>'
    + '</form>';
  }

  /* ── live recompute ───────────────────────────────────────────────────
     Every derived cell on the form, recomputed from the cartons in one pass:
     the five relations the document is built on, plus the running carton
     serial, which depends on every row above this one and so cannot be done
     per-row. Mirrors _plCollectLines on the server — that one is the
     authority, this is so the packer sees the same numbers before saving. */
  function _plRecalc() {
    const tbody = document.getElementById('pl-lines-tbody');
    if (!tbody) return;
    let nextCarton = 1;
    let tCartons = 0, tQty = 0, tNet = 0, tGross = 0, tCbm = 0, tLines = 0, over = 0;

    tbody.querySelectorAll('.pl-line-row').forEach(row => {
      const get = (f) => row.querySelector('[data-field="' + f + '"]');
      const val = (f) => _num((get(f) || {}).value);
      const cartons = val('cartons');
      const perCarton = val('perCarton');
      const qtyEl = get('packedQty');
      const auto = qtyEl && qtyEl.dataset.auto === '1';
      const qty = auto ? cartons * perCarton : _num(qtyEl && qtyEl.value);
      if (auto && qtyEl && !qtyEl.disabled) qtyEl.value = qty > 0 ? String(qty) : '';

      const netTotal = _plRound(val('netPerCarton') * cartons, 3);
      const grossTotal = _plRound(val('grossPerCarton') * cartons, 3);
      const cbmTotal = _plRound(val('cbmPerCarton') * cartons, 4);
      const perPcs = perCarton > 0 ? _plRound(val('netPerCarton') / perCarton, 3) : 0;

      // Carton numbers run as one unbroken series down the whole document.
      let cartonNo = '—';
      if (cartons > 0) {
        const from = nextCarton, to = nextCarton + cartons - 1;
        const pad = (n) => String(n).padStart(2, '0');
        cartonNo = from === to ? pad(from) : pad(from) + '-' + pad(to);
        nextCarton = to + 1;
      }
      const show = (cls, text) => { const el = row.querySelector(cls); if (el) el.textContent = text; };
      show('.pl-carton-no', cartonNo);
      show('.pl-net-total', netTotal ? netTotal.toFixed(3) : '—');
      show('.pl-gross-total', grossTotal ? grossTotal.toFixed(3) : '—');
      show('.pl-cbm-total', cbmTotal ? cbmTotal.toFixed(4) : '—');
      show('.pl-per-pcs', perPcs ? perPcs.toFixed(3) : '—');

      // Over the balance is flagged at the cell, on whichever box caused it.
      const balance = _num(row.dataset.balance);
      const bad = qty > balance;
      if (bad) over++;
      ['cartons', 'perCarton', 'packedQty'].forEach(f => {
        const el = get(f);
        if (el && !el.disabled) el.style.borderColor = bad ? '#ef4444' : '#e2e8f0';
      });

      if (qty > 0) { tLines++; tQty += qty; tCartons += cartons; tNet += netTotal; tGross += grossTotal; tCbm += cbmTotal; }
    });

    const cartonsEl = document.getElementById('pl-total-cartons');
    if (cartonsEl) cartonsEl.textContent = tCartons ? tCartons + ' NOS' : '0 NOS';

    const el = document.getElementById('pl-totals');
    if (!el) return;
    const chip = (label, value) => '<span><strong style="color:#0f172a;">' + esc(value) + '</strong> ' + esc(label) + '</span>';
    el.innerHTML = (tLines
      ? [chip('lines', tLines), chip('cartons', tCartons.toLocaleString('en-IN')), chip('pcs / sets', tQty.toLocaleString('en-IN')),
         chip('kgs net', tNet.toFixed(3)), chip('kgs gross', tGross.toFixed(3)), chip('CBM', tCbm.toFixed(4))].join('')
      : '<span style="color:#94a3b8;">No cartons counted yet.</span>')
      + (over ? '<span style="color:#ef4444;font-weight:700;">' + over + ' line' + (over > 1 ? 's are' : ' is') + ' over the balance</span>' : '');
  }

  function _plBindForm() {
    document.getElementById('pl-form-cancel').addEventListener('click', _plCancelForm);
    document.getElementById('pl-form').addEventListener('submit', _plSubmit);
    // Enter in a box must not save the list (2 Dec 2026: "auto save ho raha hai,
    // nahi hona chahiye") — the browser submits a form on Enter, so a packer
    // typing cartons and pressing Enter raised the packing list. Enter now
    // moves to the next box; only the Create / Save button saves.
    document.getElementById('pl-form').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'BUTTON') return;
      e.preventDefault();
      const boxes = Array.from(document.querySelectorAll('#pl-form input:not([type=hidden]):not([disabled]):not([type=checkbox]), #pl-form select'))
        .filter(el => el.offsetParent !== null);
      const next = boxes[boxes.indexOf(e.target) + 1];
      if (next) { next.focus(); if (next.select) next.select(); }
    });
    _plBindOrderPicker();

    const tbody = document.getElementById('pl-lines-tbody');
    if (tbody) {
      tbody.addEventListener('input', (e) => {
        const input = e.target.closest('[data-field]');
        if (!input) return;
        // Typing into Packed Qty is the packer declaring a part carton — from
        // then on it stops following cartons × pcs-per-carton.
        if (input.dataset.field === 'packedQty') input.dataset.auto = '0';
        _plRecalc();
      });

      // Reordering lines: ▲▼ buttons, or drag by the ⠿ handle. Only the
      // handle makes a row draggable, so text in the inputs still selects.
      const syncOrder = () => {
        _plNew.order = Array.from(tbody.querySelectorAll('.pl-line-row')).map(r => r.dataset.key);
        _plRecalc();
      };
      const removedBar = () => {
        const n = (_plNew.removed || []).length;
        const bar = document.getElementById('pl-removed-bar');
        if (bar) { bar.style.display = n ? '' : 'none'; document.getElementById('pl-removed-n').textContent = n; }
      };
      tbody.addEventListener('click', (e) => {
        const del = e.target.closest('[data-del]');
        if (del) {
          const row = del.closest('.pl-line-row');
          if (!row) return;
          row.className = 'pl-line-removed';
          row.style.display = 'none';
          _plNew.removed = Array.from(new Set([...(_plNew.removed || []), row.dataset.key]));
          removedBar();
          syncOrder();
          return;
        }
        const btn = e.target.closest('[data-move]');
        if (!btn) return;
        const row = btn.closest('.pl-line-row');
        if (btn.dataset.move === 'up' && row.previousElementSibling) tbody.insertBefore(row, row.previousElementSibling);
        else if (btn.dataset.move === 'down' && row.nextElementSibling) tbody.insertBefore(row.nextElementSibling, row);
        else return;
        syncOrder();
      });
      let dragRow = null;
      tbody.addEventListener('mousedown', (e) => {
        const h = e.target.closest('.pl-drag');
        if (h) h.closest('.pl-line-row').draggable = true;
      });
      // A click on the handle that never became a drag must not leave the row
      // draggable — that blocks selecting text in its inputs.
      tbody.addEventListener('mouseup', (e) => {
        const h = e.target.closest('.pl-drag');
        if (h && !dragRow) h.closest('.pl-line-row').draggable = false;
      });
      tbody.addEventListener('dragstart', (e) => {
        dragRow = e.target.closest && e.target.closest('.pl-line-row');
        if (!dragRow) return;
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', dragRow.dataset.key); } catch (_) {}
        dragRow.style.background = '#eff6ff';
      });
      tbody.addEventListener('dragover', (e) => {
        if (!dragRow) return;
        e.preventDefault();
        const over = e.target.closest('.pl-line-row');
        if (!over || over === dragRow) return;
        const r = over.getBoundingClientRect();
        tbody.insertBefore(dragRow, (e.clientY - r.top) > r.height / 2 ? over.nextElementSibling : over);
      });
      tbody.addEventListener('drop', (e) => { if (dragRow) e.preventDefault(); });
      document.getElementById('pl-toggle-done')?.addEventListener('click', () => {
        _plHarvest();
        _plNew.showDone = !_plNew.showDone;
        renderPage();
      });
      document.getElementById('pl-restore')?.addEventListener('click', () => {
        tbody.querySelectorAll('.pl-line-removed').forEach(r => { r.className = 'pl-line-row'; r.style.display = ''; });
        _plNew.removed = [];
        removedBar();
        syncOrder();
      });
      tbody.addEventListener('dragend', () => {
        if (!dragRow) return;
        dragRow.draggable = false;
        dragRow.style.background = '';
        dragRow = null;
        syncOrder();
      });
    }
    _plRecalc();
  }

  function _plCollectItems() {
    return Array.from(document.querySelectorAll('#pl-lines-tbody .pl-line-row')).map(row => {
      const get = (f) => {
        const el = row.querySelector('[data-field="' + f + '"]');
        return el ? el.value.trim() : '';
      };
      const qtyEl = row.querySelector('[data-field="packedQty"]');
      const effective = (qtyEl && qtyEl.dataset.auto === '1')
        ? _num(get('cartons')) * _num(get('perCarton'))
        : _num(get('packedQty'));
      return {
        orderNo: row.dataset.order,
        lineIdx: Number(row.dataset.line),
        barcode: get('barcode'),
        cartons: get('cartons'),
        perCarton: get('perCarton'),
        // Sent only when the packer overruled it; otherwise the server does
        // the same multiplication and stays the single authority.
        packedQty: (qtyEl && qtyEl.dataset.auto === '1') ? '' : get('packedQty'),
        netPerCarton: get('netPerCarton'),
        grossPerCarton: get('grossPerCarton'),
        cbmPerCarton: get('cbmPerCarton'),
        // Not sent — only used for the over-packing check below.
        _qty: effective,
        _balance: _num(row.dataset.balance),
        _label: (row.children[1].textContent.trim() || row.children[2].textContent.trim() || 'This line') + ' on ' + row.dataset.order,
      };
    }).filter(it => it._qty > 0);
  }

  async function _plSubmit(e) {
    e.preventDefault();
    if (_plSaving) return;
    // Saved only by the button itself — never by an implicit (Enter) submit.
    if (e.submitter && e.submitter.id !== 'pl-submit-btn') return;
    if (!e.submitter && document.activeElement && document.activeElement.id !== 'pl-submit-btn') return;
    const btn = document.getElementById('pl-submit-btn');
    const plDate = document.getElementById('pl-date').value;
    if (!plDate) { Utils.showToast('Date is required', 'error'); return; }
    if (!_plNew.picked.length) { Utils.showToast('Pick at least one order to ship', 'error'); return; }

    const items = _plCollectItems();
    if (!items.length) { Utils.showToast('Count the cartons on at least one line', 'error'); return; }
    // The server checks this again against the live balance — this is only so
    // the user is told at the cell rather than after a round trip.
    const over = items.find(it => it._qty > it._balance);
    if (over) { Utils.showToast(over._label + ': only ' + over._balance + ' left to ship', 'error'); return; }

    _plSaving = true;
    const revising = _plNew.revising;
    if (btn) { btn.disabled = true; btn.textContent = revising ? 'Saving…' : 'Creating…'; }
    try {
      const body = {
        plDate,
        invoiceNo: document.getElementById('pl-invoice-no').value.trim(),
        containerSize: document.getElementById('pl-container-size').value.trim(),
        cha: document.getElementById('pl-cha').value.trim(),
        productCategory: document.getElementById('pl-category').value.trim(),
        items: items.map(({ _qty, _balance, _label, ...it }) => it),
      };
      _listsStale(); // a new PI / order / packing list → the list tabs fetch again
      const out = revising
        ? await Utils.apiFetch('/api/packing-list/revise?plNo=' + encodeURIComponent(revising), { method: 'PUT', body: JSON.stringify(body) })
        : await Utils.apiFetch('/api/packing-list', { method: 'POST', body: JSON.stringify(body) });
      Utils.showToast('Packing List ' + out.plNo + (revising ? ' revised (Rev ' + out.revision + ') — ' : ' created — ') + out.totalCartons + ' cartons, ' + out.totalQty + ' pcs' + (revising ? '. Sent for approval again.' : ''), 'success');
      if (!out.pdfLink) Utils.showToast('The packing list is logged, but its PDF could not be filed — raise it again or export the tab by hand', 'error');
      if (out.ordersUpdated === false) Utils.showToast('The packing list is saved, but the orders it ships could not be moved to Partly Packed / Packed', 'warning');
      // The balances every order carries have just changed, so the pending
      // list this form is built from has to be re-read, not reused.
      _plNew = null;
      _plPendingLoaded = false;
      _view = 'packing';
      renderPage();
    } catch (err) {
      Utils.showToast(err.message || 'Failed to create the Packing List', 'error');
    } finally {
      _plSaving = false;
      const b2 = document.getElementById('pl-submit-btn');
      if (b2) { b2.disabled = false; b2.textContent = revising ? 'Save Revision' : 'Create Packing List'; }
    }
  }

  /* ── Render ─────────────────────────────────────────────────────────── */
  /* ── Phone layout (under 768px) — on-screen app only. Desktop keeps its
     inline styles; the printed PI / order sheet / packing list are built
     server-side and are not touched by any of this. The PI item rows restack
     into a card each; the wider order-sheet and packing line grids keep their
     deliberate sideways scroll. ── */
  const _PI_MOBILE_CSS = '<style>'
    // Every width, not just phones: the modal body is a height-capped flex
    // column, and a child with overflow (the Add Price item table's sideways
    // scroller) has no min-height — so a long PI on a short laptop screen
    // squeezed the whole item table down to nothing.
    + '.pi-sheet-body > * { flex-shrink:0; }'
    + '@media (max-width: 767px) {'
    + '.pi-page { padding-bottom:24px !important; }'
    + '.pi-page h1 { font-size:18px !important; }'
    + '.pi-tabs { overflow-x:auto; scrollbar-width:none; gap:0 !important; margin-bottom:14px !important; }'
    + '.pi-tabs::-webkit-scrollbar { display:none; }'
    + '.pi-tabs > button { flex-shrink:0; white-space:nowrap; min-height:42px; padding:9px 12px !important; }'
    + '.pi-page form { gap:12px !important; }'
    + '.pi-page [style*="minmax(220px,1fr)"] { gap:10px !important; }'
    + '.pi-fw { padding:11px 12px !important; }'
    + '.pi-fw > div:first-child { margin-bottom:6px !important; }'
    + '.pi-banner { flex-direction:column; align-items:stretch !important; gap:10px !important; }'
    + '.pi-banner > button { min-height:38px; }'
    + '.pi-btnrow > button { flex:1 1 auto; min-height:40px; }'
    + '.pi-btnrow > #pic-new-term { flex:1 1 100% !important; min-width:0 !important; }'
    + '#pic-submit-btn, #os-submit-btn, #pl-submit-btn { align-self:stretch !important; width:100%; min-height:46px; }'
    /* PI item lines: one card per row */
    + '.pic-items-wrap { overflow:visible !important; border:none !important; }'
    + '.pic-items-tbl { min-width:0 !important; display:block; }'
    + '.pic-items-tbl thead { display:none; }'
    + '.pic-items-tbl tbody { display:flex; flex-direction:column; gap:10px; }'
    + '.pic-items-tbl tr.pic-item-row { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; padding:12px; background:var(--surface,#fff); border:1px solid var(--border-light,#e2e8f0) !important; border-radius:12px; }'
    + '.pic-items-tbl tr.pic-item-row td { display:block; padding:0 !important; min-width:0 !important; width:auto !important; grid-column:span 2; }'
    + '.pic-items-tbl td[data-l]::before { content:attr(data-l); display:block; font-size:10.5px; font-weight:600; color:var(--text-muted,#64748b); margin:0 0 3px 1px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-photo { grid-column:1; grid-row:1 / span 2; align-self:start; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-photo .pic-item-thumb { width:100% !important; height:72px !important; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-modelNo { grid-column:2 / 4; grid-row:1; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-rm { grid-column:4; grid-row:1; text-align:right !important; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-rm button { width:36px; height:36px; font-size:20px !important; border-radius:8px; background:#fef2f2 !important; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-itemName { grid-column:2 / 5; grid-row:2; }'
    + '.pic-items-tbl tr.pic-item-row td.pic-c-remarks { grid-column:1 / -1; }'
    + '.pic-items-tbl input[type="text"] { min-height:38px; }'
    /* list filter bars + list tables (m-cards) */
    + '.pi-fbar { gap:8px !important; }'
    + '.pi-fbar > input[type="text"] { flex:1 1 100% !important; min-width:0 !important; }'
    + '.pi-fbar > input[type="date"] { flex:1 1 38%; min-width:0; }'
    + '.pi-fbar > button { flex:1 1 38%; min-height:40px; }'
    + '.pi-pkl-head { width:100%; justify-content:space-between; }'
    + '.pi-pkl-head #pkl-new { min-height:40px; }'
    + '.pi-page table.pi-mtbl { min-width:0 !important; }'
    + '.pi-page table.pi-mtbl td.m-card-title { white-space:normal !important; }'
    + '.pi-page table.pi-mtbl td.m-card-actions { gap:6px; align-items:center; }'
    + '.pi-page table.pi-mtbl td.m-card-actions button { min-height:36px; margin-right:0 !important; }'
    + '.pi-page table.pi-mtbl td.m-card-actions button[style*="border:none"] { border:1px solid var(--border-base,#e2e8f0) !important; padding:6px 12px !important; border-radius:7px !important; }'
    /* price modal: rate cell stacks its helper lines under the input */
    + '.pipm-tbl td.pipm-rate-td { flex-wrap:wrap; }'
    + '.pipm-tbl td.pipm-rate-td > div { flex-basis:100%; max-width:none !important; padding-left:106px; }'
    + '.pipm-tbl td.pipm-rate-td input { flex:1; width:auto !important; min-width:0; min-height:38px; }'
    + '.pipm-charges > div { min-width:0 !important; flex-basis:100% !important; }'
    /* custom modals open as bottom sheets */
    + '.pi-sheet-ov { place-items:end center !important; padding:0 !important; }'
    + '.pi-sheet { max-width:100% !important; max-height:92vh; border-radius:16px 16px 0 0 !important; display:flex !important; flex-direction:column; }'
    + '.pi-sheet > div:first-child { padding:16px !important; }'
    + '.pi-sheet-body { max-height:none !important; flex:1; min-height:0; padding:14px 16px !important; }'
    + '.pi-sheet-body [style*="grid-template-columns"] { grid-template-columns:minmax(0,1fr) !important; }'
    + '.pi-sheet-foot { padding:12px 16px calc(12px + env(safe-area-inset-bottom,0px)) !important; }'
    + '.pi-sheet-foot > button { flex:1; min-height:44px; }'
  + '}</style>';

  // Create-form table and action bar (all widths; _PI_MOBILE_CSS reshapes
  // the table into cards on phones, where this thead is hidden anyway).
  const _PI_FORM_CSS = '<style>'
    + '.pic-th { padding:8px 14px;text-align:left;font-size:11px;font-weight:700;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.04em;vertical-align:bottom;line-height:1.3; }'
    + '.pic-th-num { text-align:right; }'
    + '.pic-th-group { padding:6px 14px 2px;text-align:left;font-size:10.5px;font-weight:700;color:var(--color-primary-strong);letter-spacing:.04em;border-left:1px solid var(--border-base);background:var(--surface); }'
    + '.pic-items-groups th:first-child, .pic-items-groups th:last-child { border-left:none;background:var(--surface); }'
    + '.pic-items-tbl input.pic-derived { background:var(--surface-alt); }'
    + '.pic-actionbar { position:sticky;bottom:0;z-index:5;display:flex;align-items:center;justify-content:flex-end;gap:12px;flex-wrap:wrap;'
      + 'margin:0 -12px;padding:12px;background:var(--surface);border-top:1px solid var(--border-base);box-shadow:0 -6px 16px rgba(15,23,42,.06);border-radius:12px 12px 0 0; }'
    + '.pic-actionbar-note { font-size:12px;color:var(--text-secondary);margin-right:auto; }'
    + '.pil-acts { display:flex;align-items:center;gap:8px; }'
    + '.pil-pdf { display:inline-flex;align-items:center;gap:3px;padding:4px 2px;color:var(--color-primary-strong);font-weight:600;text-decoration:none; }'
    + '.pil-pdf:hover { text-decoration:underline; }'
    + '.pil-more { position:relative;display:inline-flex; }'
    + '.pil-more-btn { display:grid;place-items:center;width:30px;height:30px;border-radius:var(--radius-sm);border:1px solid var(--border-base);background:var(--surface);color:var(--text-secondary);cursor:pointer; }'
    + '.pil-more-btn:hover, .pil-more-btn[aria-expanded="true"] { background:var(--surface-alt);color:var(--text-primary); }'
    + '.pil-more-btn:focus-visible, .pil-mi:focus-visible { outline:2px solid var(--color-primary);outline-offset:1px; }'
    + '.pil-menu { position:fixed;z-index:60;min-width:160px;padding:4px;display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--border-base);border-radius:var(--radius-md);box-shadow:var(--shadow-lg); }'
    + '.pil-menu[hidden] { display:none; }'
    + '.pil-menu .pil-mi { all:unset;box-sizing:border-box;display:block;width:100%;padding:8px 10px;border-radius:var(--radius-sm);font-size:12.5px;font-weight:600;color:var(--text-primary);cursor:pointer;white-space:nowrap; }'
    + '.pil-menu .pil-mi:hover { background:var(--surface-alt); }'
    + '.pil-menu .pil-mi-danger { color:var(--color-danger-text) !important;border-top:1px solid var(--border-light);border-radius:0 0 var(--radius-sm) var(--radius-sm);margin-top:2px; }'
    + '.pil-menu .pil-mi-danger:hover { background:var(--color-danger-bg) !important; }'
    + '.pil-menu .pil-mi-danger { padding:8px 10px !important;margin-left:0 !important;font-weight:600 !important; }'
    + '.pil-menu .pil-mi:focus-visible { outline:2px solid var(--color-primary);outline-offset:-2px; }'
    + '.sr-only { position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0; }'
    + '@media (max-width: 767px) { .pic-actionbar { margin:0;padding:10px 0 calc(10px + env(safe-area-inset-bottom,0px)); } .pic-actionbar-note { display:none; } }'
  + '</style>';

  function renderPage() {
    const el = document.getElementById('main-content');
    if (!el) return;

    const views = _allowedViews();
    if (views.length && !views.includes(_view)) { _view = views[0]; _osOf = null; _plNew = null; }

    const isList = _view === 'list';
    const isOrders = _view === 'orders';
    const isPacking = _view === 'packing';
    // The Order Sheets tab shows its list, or the create form once a PI has
    // been picked from the PI List; the Packing List tab does the same, except
    // its create form is started from the tab itself because it is not raised
    // against one single parent document.
    const bodyHtml = isPacking
      ? (_plNew ? _plFormHtml() : _pklListHtml())
      : isOrders
      ? (_osOf ? _osFormHtml() : _osListHtml())
      : isList
      ? _pilViewHtml()
      : '<form id="pic-form" style="display:flex;flex-direction:column;gap:16px;">'
        + _reviseBannerHtml()
        + _sectionTitle('Invoice Details')
        + _invoiceFieldsHtml()
        + _sectionTitle('Consignee')
        + _consigneeFieldsHtml()
        + _sectionTitle('Shipping')
        + _shippingFieldsHtml()
        + _sectionTitle('Items')
        + _itemsTableHtml()
        + '<div class="pi-btnrow" style="display:flex;gap:10px;flex-wrap:wrap;">'
          + '<button type="button" id="pic-add-item" class="btn-secondary btn-sm">+ Add Item</button>'
          + (_hasFeature('add_product')
            ? '<button type="button" id="pic-new-product" class="btn-secondary btn-sm" style="border-style:dashed;color:var(--color-primary-strong);">+ New Product</button>'
            : '')
        + '</div>'
        + '<div id="pi-product-modal"></div>'
        + _sectionTitle('Validity & Terms')
        + _footerFieldsHtml()
        + '<div class="pic-actionbar">'
          + '<span class="pic-actionbar-note">Rates are added afterwards from PI List → Add Price.</span>'
          + '<button type="submit" id="pic-submit-btn" class="btn-primary btn-lg">' + (_reviseOf ? 'Issue Revision' : 'Create Proforma Invoice') + '</button>'
        + '</div>'
      + '</form>';

    // The packing form's line table is the widest thing on this page — it
    // carries the order number, the ordered/packed/balance trio and both
    // weights on every row — so it gets more room than the other views.
    el.innerHTML = '<div class="pi-page" style="max-width:' + (isPacking ? '1360px' : isList || isOrders ? '1200px' : '1180px') + ';margin:0 auto;padding:4px 0 40px;">'
      + _PI_MOBILE_CSS
      + _PI_FORM_CSS
      + '<div style="margin-bottom:14px;">'
        + '<h1 style="font-size:19px;font-weight:700;color:#0f172a;letter-spacing:-0.02em;margin:0;">Proforma Invoice / OCS</h1>'
        + '<p style="font-size:12.5px;color:#64748b;margin:3px 0 0;">Export PI. Create captures consignee, shipping &amp; items only — the rate, its basis and its currency are added afterward by an authorized user.</p>'
      + '</div>'
      + _tabsHtml()
      + bodyHtml
    + '</div>';

    // Switching to Create by hand means a NEW PI — a half-finished revision
    // must not silently ride along on the tab the user thinks is blank.
    const onTab = (cls, fn) => { const t = document.querySelector(cls); if (t) t.addEventListener('click', fn); };
    onTab('.pic-create-tab', () => { _reviseOf = null; _view = 'create'; renderPage(); });
    onTab('.pic-list-tab', () => { _view = 'list'; renderPage(); });
    // Clicking the tab by hand means "show me the orders", not "carry on with
    // the one I started" — same reasoning as the Create tab clearing a revision.
    onTab('.pic-orders-tab', () => { _osOf = null; _view = 'orders'; renderPage(); });
    // Same reasoning again: clicking the tab means "show me the packing lists",
    // so a half-filled one is dropped rather than carried onto a tab the user
    // thinks is the list.
    onTab('.pic-packing-tab', () => { _plNew = null; _view = 'packing'; renderPage(); });

    // Both views need the masters, not just Create: the Add Price screen opens
    // off the LIST, and its Price Type / Currency dropdowns are filled from
    // them. Loading it only on Create left both dropdowns showing nothing but
    // the value the PI already had. Every field _loadMasters() touches is
    // looked up by id and skipped when absent, so it is safe on either view.
    if (!_mastersLoaded) _loadMasters(_today());

    if (isOrders) {
      if (_osOf) {
        document.getElementById('os-form-cancel').addEventListener('click', _osCancelForm);
        const osForm = document.getElementById('os-form');
        osForm.addEventListener('submit', _osSubmit);
        _guardEnterSubmit(osForm);
        _osBindItems();
      } else {
        _osBindListBar();
        if (_isFresh('osl', _oslLoaded, _oslLoadError)) _osRenderTable();
        else _osLoad();
      }
      return;
    }

    if (isPacking) {
      if (_plNew) {
        _plBindForm();
        // The order picker is the first thing on the form, so it cannot wait
        // for a click to fetch. Re-render once the orders land.
        if (!_plPendingLoaded) _plLoadPending().then(() => {
          if (_view !== 'packing' || !_plNew) return;
          _plApplyPreselect();
          renderPage();
        });
      } else {
        _pklBindListBar();
        if (_isFresh('pkl', _pklLoaded, _pklLoadError)) _pklRenderTable();
        else _pklLoad();
      }
      return;
    }

    if (isList) {
      _pilBindFilterBar();
      _pilBindRowActions();
      // renderPage() rebuilt the list's markup, #pi-price-modal included, so a
      // modal that was already open (or one openPriceFor() queued up before
      // navigating here) has to be painted again. _pilLoad() only ever touches
      // #pil-body, so it will not wipe it back out.
      _renderPriceModal();
      if (_isFresh('pil', _pilLoaded, _pilLoadError)) _pilRenderTable();
      else _pilLoad();
      // Which PIs already carry an order sheet is read from the same log the
      // Order Sheets tab uses; a failure here only costs the badge.
      if (!_isFresh('osl', _oslLoaded, _oslLoadError)) _osLoad().catch(() => {});
      return;
    }

    const shipDays = document.getElementById('pic-shipment-days');
    if (shipDays) shipDays.addEventListener('input', _applyShipmentDays);

    const reviseCancel = document.getElementById('pic-revise-cancel');
    if (reviseCancel) reviseCancel.addEventListener('click', _cancelRevise);

    _bindBuyerField();
    _bindShippingSelects();
    // The masters may already be in hand from an earlier render, in which case
    // _loadMasters() below does not run and these selects would stay empty.
    _applyShippingOptions();
    _bindAllItemRows();
    _bindTotalsBar(document.getElementById('pic-totals'));

    document.getElementById('pic-add-item').addEventListener('click', () => {
      const tbody = document.getElementById('pic-items-tbody');
      if (tbody.querySelectorAll('.pic-item-row').length >= _maxItems) {
        Utils.showToast('The PI template holds ' + _maxItems + ' item rows', 'warning');
        return;
      }
      tbody.insertAdjacentHTML('beforeend', _itemRowHtml());
      _bindItemRow(tbody.lastElementChild);
    });

    const newProductBtn = document.getElementById('pic-new-product');
    if (newProductBtn) {
      newProductBtn.addEventListener('click', () => { _newProductOpen = true; _renderNewProductModal(); });
    }

    _bindTermsButtons();

    // The PI number is FY-scoped, so a date change can change it.
    document.getElementById('pic-date').addEventListener('change', (e) => { _loadMasters(e.target.value); });

    const picForm = document.getElementById('pic-form');
    picForm.addEventListener('submit', _submit);
    _guardEnterSubmit(picForm);
  }

  // Enter in any text box of a form with a single submit button fires the
  // implicit submission — which is how half-typed PIs were "automatically
  // submitted". Only the Create button itself may submit now (shared guard in
  // Utils); Enter in the temporary-term box adds the term instead.
  function _guardEnterSubmit(form) {
    Utils.guardEnterSubmit(form, (target) => {
      if (target.id === 'pic-new-term') {
        const addBtn = document.getElementById('pic-add-term');
        if (addBtn) addBtn.click();
      }
    });
  }

  /* ── entry point for the FMS "Add Pricing" step ───────────────────────
     Clicking Done on that step does not open a Mark-as-Done modal — it lands
     the doer straight on this PI's Add Price screen, because saving the price
     is what completes the step (server-side, in PUT /price). Resolves to
     { ok: false, reason } instead of navigating when this PI can't be priced
     by this user, so the caller can fall back to the normal modal rather than
     stranding them on a page with nothing to do. ───────────────────────── */
  async function openPriceFor(piNo, opts) {
    const wanted = String(piNo || '').trim();
    if (!wanted) return { ok: false, reason: 'No PI number on this row' };

    let rows;
    try {
      rows = await Utils.apiFetch('/api/proforma-invoice/list') || [];
    } catch (e) {
      return { ok: false, reason: e.message || 'Could not load Proforma Invoices' };
    }
    const row = rows.find(r => String(r.piNo || '').trim() === wanted);
    if (!row) return { ok: false, reason: 'PI ' + wanted + ' is not in the PI log' };
    if (row.status === 'Cancelled') return { ok: false, reason: 'PI ' + wanted + ' has been cancelled' };
    // canSetPrice is the server's own verdict — the 'set_price' feature AND
    // a live (Draft or Priced) PI. Anything else and the PUT would come back
    // 403 or 400.
    if (!row.canSetPrice) {
      return {
        ok: false,
        reason: row.status === 'Superseded'
          ? 'PI ' + wanted + ' has been revised — price its latest revision'
          : 'You do not have permission to price a Proforma Invoice',
      };
    }

    _pilRows = rows;
    _pilLoaded = true;
    _pilLoadError = '';
    _view = 'list';
    _priceModalRow = row;
    _priceReturnHash = String((opts && opts.returnTo) || '').replace('#', '');

    // Navigating fires the router, which calls render() — and renderPage()
    // paints the queued modal. Already here, and nothing would fire, so paint
    // it directly.
    const here = (window.location.hash || '').replace('#', '') === 'proforma-invoice';
    _priceQueued = !here;
    if (here) renderPage(); else window.Router.navigate('proforma-invoice');
    return { ok: true };
  }

  // Lands the doer where render() will keep them: unlike the price modal,
  // _view/_osOf/_plNew survive the router's render() untouched, so no queue
  // flag is needed — set the state, then paint or navigate.
  function _goToView() {
    const route = _hostRoute();
    const here = (window.location.hash || '').replace('#', '') === route;
    if (here || (_isHere() && _fullAccess())) { renderPage(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    else window.Router.navigate(route);
  }

  /* ── entry point for the FMS "Order Sheet" step ───────────────────────
     Same contract as openPriceFor: lands the doer on the Create Order Sheet
     form for that PI, because raising the sheet is what completes the step
     (server-side, in POST /api/order-sheet). Resolves to { ok: false, reason }
     instead of navigating when no order can be raised, so the caller can fall
     back to the normal modal. ─────────────────────────────────────────── */
  async function openOrderSheetFor(piNo) {
    const wanted = String(piNo || '').trim();
    if (!wanted) return { ok: false, reason: 'No PI number on this row' };

    let rows, osRows;
    try {
      // Masters carry the form's boilerplate (default notes) — on a cold
      // arrival from another page nothing has loaded them yet.
      [rows, osRows] = await Promise.all([
        Utils.apiFetch('/api/proforma-invoice/list'),
        Utils.apiFetch('/api/order-sheet/list'),
        _mastersLoaded ? null : _loadMasters(),
      ]);
      rows = rows || []; osRows = osRows || [];
    } catch (e) {
      return { ok: false, reason: e.message || 'Could not load Proforma Invoices' };
    }
    const row = rows.find(r => String(r.piNo || '').trim() === wanted);
    if (!row) return { ok: false, reason: 'PI ' + wanted + ' is not in the PI log' };
    if (row.status === 'Cancelled') return { ok: false, reason: 'PI ' + wanted + ' has been cancelled' };
    if (row.status === 'Superseded') return { ok: false, reason: 'PI ' + wanted + ' has been revised — the order goes against its latest revision' };
    if (row.status !== 'Priced' || !row.form) {
      return { ok: false, reason: 'PI ' + wanted + ' must be priced before an Order Sheet can be raised' };
    }

    _pilRows = rows; _pilLoaded = true; _pilLoadError = '';
    _oslRows = osRows; _oslLoaded = true; _oslLoadError = '';
    if (_osOrderedPiNos().has(wanted)) {
      return { ok: false, reason: 'An Order Sheet has already been raised against PI ' + wanted };
    }
    _osOf = { piNo: row.piNo, buyer: row.buyer, form: row.form };
    _view = 'orders';
    _goToView();
    return { ok: true };
  }

  /* ── entry point for the FMS "Packing List" step ──────────────────────
     Lands the doer on a New Packing List with that order already ticked —
     saving the list is what completes the step (POST /api/packing-list).
     Same fall-back contract as the two above. ──────────────────────────── */
  async function openPackingListFor(orderNo) {
    const wanted = String(orderNo || '').trim();
    if (!wanted) return { ok: false, reason: 'No Order number on this row' };

    let rows, pending;
    try {
      // Masters carry the form's defaults (container size, product category) —
      // on a cold arrival from another page nothing has loaded them yet. The
      // pending list is the balance truth: the order log's status is only a
      // best-effort write-back, so 'Open' there can still mean nothing left.
      [rows, pending] = await Promise.all([
        Utils.apiFetch('/api/order-sheet/list'),
        Utils.apiFetch('/api/packing-list/pending'),
        _mastersLoaded ? null : _loadMasters(),
      ]);
      rows = rows || []; pending = pending || [];
    } catch (e) {
      return { ok: false, reason: e.message || 'Could not load Order Sheets' };
    }
    const row = rows.find(r => String(r.orderNo || '').trim() === wanted);
    if (!row) return { ok: false, reason: 'Order ' + wanted + ' is not in the Order Sheet log' };
    if (row.status === 'Cancelled') return { ok: false, reason: 'Order ' + wanted + ' has been cancelled' };
    if (!pending.some(o => String(o.orderNo || '').trim() === wanted && o.balanceQty > 0)) {
      return { ok: false, reason: 'Order ' + wanted + ' has nothing left to ship' };
    }

    _oslRows = rows; _oslLoaded = true; _oslLoadError = '';
    _plStartNew(wanted);
    return { ok: true };
  }

  return {
    render() {
      if (!_priceQueued) { _priceModalRow = null; _priceReturnHash = ''; }
      _priceQueued = false;
      renderPage();
    },
    // The 'order-sheet' / 'packing-list' routes: this same page opened on
    // that tab. A form already in progress there (e.g. openOrderSheetFor's)
    // is kept; arriving from another tab starts on the list.
    renderView(view) {
      _priceModalRow = null; _priceReturnHash = ''; _priceQueued = false;
      if (_view !== view) { _view = view; if (view === 'orders') _osOf = null; else _plNew = null; }
      renderPage();
    },
    openPriceFor,
    openOrderSheetFor,
    openPackingListFor,
  };
})();

window.Pages['order-sheet'] = { render() { window.Pages['proforma-invoice'].renderView('orders'); } };
window.Pages['packing-list'] = { render() { window.Pages['proforma-invoice'].renderView('packing'); } };
