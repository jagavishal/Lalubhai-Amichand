/* Sidebar component — vanilla JS equivalent of Sidebar.jsx */
window.Sidebar = {
  _pendingCount: 0,
  _user: null,

  // SVG icon strings (same paths as Sidebar.jsx Icon map)
  _icons: {
    dashboard:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
    tasks:        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/></svg>',
    approve:      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>',
    // Scheduler — a calendar with a clock, since the page mixes dated items
    // (holidays, task due-dates) with timed ones (meetings).
    scheduler:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M8 2v4M16 2v4M3 10h18"/><circle cx="16.5" cy="16.5" r="3.2"/><path d="M16.5 15.3v1.2l.9.6"/></svg>',
    users:        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    mis:          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m7 14 4-4 4 4 5-6"/></svg>',
    fms:          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    profile:      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    leave:        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M8 2v4M16 2v4M3 10h18"/><path d="M8 15h2M14 15h2"/></svg>',
    clientmaster: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V7l8-4 8 4v14M9 9h1M9 13h1M9 17h1M14 9h1M14 13h1M14 17h1"/></svg>',
    consignee:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 20a3 3 0 0 0 2.5-1.4 3 3 0 0 1 5 0 3 3 0 0 0 5 0 3 3 0 0 1 5 0A3 3 0 0 0 22 20"/><path d="M4 18 2.6 12.6A1 1 0 0 1 3.6 11.4h16.8a1 1 0 0 1 1 1.2L20 18"/><path d="M12 11.4V4"/><path d="M8 7h8"/></svg>',
    // Export Documentation — a document with a globe, since it is the customs
    // paper set (invoice, packing list, annexure, DBK, VGM) for a shipment.
    exportdocs:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><circle cx="12" cy="15" r="4"/><path d="M8 15h8M12 11c1.5 1.2 1.5 6.8 0 8c-1.5-1.2-1.5-6.8 0-8z"/></svg>',
    prcreation:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 12v6M9 15h6"/></svg>',
    pocreation:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14l2 2 4-4"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/></svg>',
    grncreation:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
    ordersheet:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M9 12h6M9 16h4"/></svg>',
    packinglist:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
    picreation:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1-2-1Z"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
    signout:        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>',
    // Daily Trivia — a light bulb.
    trivia:         '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.74V16h8v-1.26A7 7 0 0 0 12 2z"/></svg>',
    helpticket:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    announcements:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
    // One icon per IMS book, so the four entries stay tellable apart when the
    // sidebar is collapsed to icons only: box (Stores), layers (Alu & SS
    // sheet/coil stock), bolt-and-nut (Accessories), handshake-ish arrows
    // (Trading job-work).
    ims:          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.73Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
    imsalu:       '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 12.09-9.17 4.16a2 2 0 0 1-1.66 0L2 12.09"/><path d="m22 16.92-9.17 4.17a2 2 0 0 1-1.66 0L2 16.92"/></svg>',
    imsaccess:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.2 2.2M16.9 16.9l2.2 2.2M19.1 4.9l-2.2 2.2M7.1 16.9l-2.2 2.2"/></svg>',
    imstrading:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h13l-3-3"/><path d="M21 16H8l3 3"/></svg>',
    // Bulk Email — an envelope with a send arrow, since the page's whole job
    // is one button that mails a folder of PDFs out.
    // Office Inventory — a box.
    prodnorms:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>',
    moulding:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 10h14l-1.5 9a2 2 0 0 1-2 1.7h-7a2 2 0 0 1-2-1.7z"/><path d="M8 10V6M12 10V3M16 10V6"/></svg>',
    circlereq:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/></svg>',
    officeinv:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
    bulkemail:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h9"/><path d="m22 7-10 6L2 7"/><path d="M16 19h6"/><path d="m19 16 3 3-3 3"/></svg>',
    // HR module — the Leave entry reuses the existing calendar icon, so these
    // three only cover what the sidebar did not already have a mark for:
    // an ID card (Employee Master), a clock-in (Attendance), a rupee note
    // (Payroll) and a person-with-chart (HR Reports).
    policies:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h8M9 11h6"/></svg>',
    orgchart:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="5" rx="1.2"/><rect x="2" y="17" width="6" height="5" rx="1.2"/><rect x="16" y="17" width="6" height="5" rx="1.2"/><path d="M12 7v4M5 17v-2h14v2M12 11v4"/></svg>',
    hremployees:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><circle cx="9" cy="10" r="2.2"/><path d="M5.5 16a3.6 3.6 0 0 1 7 0"/><path d="M15 9h4M15 13h4"/></svg>',
    hrattendance: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 1.8"/></svg>',
    hrpayroll:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M9 10h6M9 13h4M11 10v6"/><path d="m13.5 13 2.5 3"/></svg>',
    hrreports:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6" rx="1"/><rect x="12" y="8" width="3" height="10" rx="1"/><rect x="17" y="5" width="3" height="13" rx="1"/></svg>',
    // Assets — a laptop, since electronics are most of the register.
    hiring:       '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="7" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M19 8v6M16 11h6"/></svg>',
    hrassets:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="10" rx="1.5"/><path d="M2 19h20"/><path d="M9 19v-1.5h6V19"/></svg>',
    // Retail Dashboard — a plain bar chart, now an in-app page.
    retaildashboard: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6" rx="0.5"/><rect x="12" y="8" width="3" height="10" rx="0.5"/><rect x="17" y="5" width="3" height="13" rx="0.5"/></svg>',
    // New Expense — a plus in a circle, the sidebar's direct shortcut into
    // Retail Dashboard's "+ New Expense" drawer.
    // Shop Daily Report — a receipt; Daily Report (Tally) — a ledger book.
    retailtally:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h12a4 4 0 0 1 4 4v12H8a4 4 0 0 1-4-4z"/><path d="M8 9h8M8 13h8M8 17h4"/></svg>',
    retailsales:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
    newexpense:   '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v8M8 12h8"/></svg>',
    // Service Management — a wrench, the maintenance mark.
    tradingdocs:  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7"/><path d="M14 3v6h6v4"/><path d="M15 19c1.5-2 2.5-2 3 0s1.5 2 3 0"/><path d="M8 13h5M8 17h3"/></svg>',
    quotation:    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="m9 15 2 2 4-4"/></svg>',
    // Board Resolution — a document with a signature stroke.
    boardres:     '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M7 17c1.5-2 2.5-2 3 0s1.5 1 2.5-.5 2 0 3.5.5"/><path d="M8 11h5"/></svg>',
    // MIS Financials — a rupee over a rising line.
    misfin:       '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/><path d="M15 8h4v4"/></svg>',
    amc:          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    // Company Overview — a briefcase, the plain "company/business" glyph,
    // distinct from every module's own icon since this page sits above all of them.
    companyoverview: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><path d="M2 13h20"/></svg>',
    // Section open/close arrow — drawn pointing right and rotated 90° when the
    // section is open, so one icon covers both states.
    chevron:      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>',
  },

  /* ── Section open/closed state ─────────────────────────────────────────
     Sections work as an accordion — opening one folds the others — so only
     the section being worked in is on screen. The choice is remembered per browser; on a
     first visit only the section holding the current page is open. ─────── */
  _SECTIONS_KEY: 'sb-open-sections',
  _openSections: null,

  _loadOpenSections(activeRoute) {
    const sec = this._sections.find(s => s.items.some(i => i.route === activeRoute));
    try {
      const raw = localStorage.getItem(this._SECTIONS_KEY);
      const arr = raw ? JSON.parse(raw) : null;
      // One section at a time (see toggleSection) — a set saved before that
      // rule may hold several, so keep the current page's, else the first.
      if (Array.isArray(arr) && arr.length) return new Set([sec && arr.includes(sec.title) ? sec.title : arr[0]]);
    } catch {}
    return new Set([(sec || this._sections[0]).title]);
  },

  /* ── Pinned (always-expanded) rail ─────────────────────────────────────
     The collapsed rail is icons only; pinning keeps the labels on screen and
     pushes the page over, for people who'd rather not hover to read them. */
  _PINNED_KEY: 'sb-pinned',

  // No saved choice yet: open by default on wide screens, where the extra
  // 176px costs nothing, so labels are visible without discovering the pin.
  _isPinned() {
    let saved = null;
    try { saved = localStorage.getItem(this._PINNED_KEY); } catch {}
    return saved === null ? window.innerWidth >= 1440 : saved === '1';
  },

  togglePinned() {
    const pinned = !document.documentElement.classList.contains('sb-pinned');
    document.documentElement.classList.toggle('sb-pinned', pinned);
    try { localStorage.setItem(this._PINNED_KEY, pinned ? '1' : '0'); } catch {}
    const btn = document.getElementById('sb-pin-btn');
    if (btn) {
      btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      btn.title = pinned ? 'Collapse sidebar' : 'Keep sidebar open';
      btn.setAttribute('aria-label', btn.title);
      const txt = btn.querySelector('.sb-pin-text');
      if (txt) txt.textContent = btn.title;
    }
  },

  toggleSection(title) {
    if (!this._openSections) this._openSections = new Set();
    const open = !this._openSections.has(title);
    // Accordion: opening one section folds the rest, so the rail never lists
    // every module at once.
    if (open) [...this._openSections].forEach(t => { this._openSections.delete(t); this._paintSection(t, false); });
    if (open) this._openSections.add(title);
    else      this._openSections.delete(title);
    try { localStorage.setItem(this._SECTIONS_KEY, JSON.stringify([...this._openSections])); } catch {}
    this._paintSection(title, open);
  },

  _paintSection(title, open) {
    const items = document.querySelector(`#sidebar [data-section-items="${title}"]`);
    const arrow = document.querySelector(`#sidebar [data-section-arrow="${title}"]`);
    const head  = document.querySelector(`#sidebar [data-section-head="${title}"]`);
    if (items) items.style.display = open ? 'flex' : 'none';
    if (arrow) arrow.style.transform = open ? 'rotate(90deg)' : 'rotate(0deg)';
    if (head) {
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      // Keep the open-section highlight in step (the hover handler restores
      // whatever this is when the pointer leaves).
      const rest = open ? 'rgba(255,255,255,.05)' : 'transparent';
      head.style.background = rest;
      head.setAttribute('onmouseout', `this.style.background='${rest}'`);
    }
  },

  // Nav sections — the whole ERP grouped into the company's own five
  // categories: Basic (everyone's day-to-day), the two operating departments
  // (Export / Trading), Admin Section and Accounts. A section whose items are
  // all hidden by permissions renders nothing at all (see _buildHTML), so a
  // user only ever sees the departments they actually work in.
  // route = hash fragment used by Router (href without leading slash)
  _sections: [
    // CEO Dashboard first, above Basic, for the Admin role only (Saloni,
    // 20 Nov 2026: "basic ke bhi upar" — and it is where an Admin lands
    // after login, see Router.home). `flat`: no section head of its own.
    { title: 'CEO', flat: true, items: [
      // Admin role, or an explicit "CEO Dashboard" tick in Users → Access (25 Nov 2026).
      { route: 'company-overview', label: 'CEO Dashboard', icon: 'companyoverview', grantedOnly: true, grantsToo: true },
    ]},
    { title: 'Basic', items: [
      { route: 'dashboard',     label: 'Dashboard',      icon: 'dashboard',     alwaysShow: true },
      { route: 'all-tasks',     label: 'All Tasks',      icon: 'tasks' },
      { route: 'approvals',     label: 'Approvals',      icon: 'approve',       badge: true },
      { route: 'scheduler',     label: 'Scheduler',      icon: 'scheduler' },
      // No entry for 'leave-tracker': the HR module's Leave Management page
      // replaced it and does everything it did (plus balances, half days, leave
      // types and the holiday calendar), so keeping both meant two menu entries
      // for one job. The old route still resolves and redirects there, so
      // bookmarks keep working — see hr-leave.js.
      // No entry for 'announcements' (Saloni, 20 Nov 2026): they show on
      // everyone's Dashboard instead. The route still opens — the Dashboard
      // card links to it for the full list.
      { route: 'help-ticket',   label: 'Help Ticket',    icon: 'helpticket' },
      // Service Management System (route 'amc' — it was AMC Management).
      // alwaysShow: anyone may raise a service request and follow it, and the
      // approver / Accounts must reach it from the mail link. What each person
      // sees inside is decided by the API; the admin side (all requests,
      // vendors, settings) is the Users → Access grant (hasAmcAccess).
      { route: 'amc',           label: 'Service Management', icon: 'amc', alwaysShow: true },
      // Board Resolution — anyone may request a resolution and follow it; the
      // CS / Directors are set on the page's Settings, and seeing everyone's
      // requests is the Admin role or the 'board-resolution' grant
      // (backend/board-resolution.js).
      { route: 'board-resolution', label: 'Board Resolution', icon: 'boardres', alwaysShow: true },
      // Daily Trivia — one 30-second question a day; everyone plays.
      { route: 'trivia',        label: 'Daily Trivia',   icon: 'trivia', alwaysShow: true },
      { route: 'profile',       label: 'Profile',        icon: 'profile' },
    ]},
    // The Export department is three desks ("Export ke andar bhi category
    // hai"): Factory raises PRs/POs/GRNs and keeps the stock books, Marketing
    // does the proforma and consignees, and Documentation does the customs
    // paper set. `group` draws a small sub-heading before each run of items.
    { title: 'Export Department', items: [
      // FMS workflows run across the Export desks (stores approval, lead to
      // order, order to dispatch), so it heads the section above the groups.
      { route: 'fms',            label: 'FMS',            icon: 'fms',         flag: 'fms' },
      { route: 'pr-creation',    label: 'PR Creation',    icon: 'prcreation',  group: 'Factory' },
      { route: 'po-creation',    label: 'PO Creation',    icon: 'pocreation',  group: 'Factory' },
      { route: 'grn-creation',   label: 'GRN Creation',   icon: 'grncreation', group: 'Factory' },
      // No entry for 'po-pending': it lives inside the FMS page's "Stores
      // Approval FMS Report" tab (see fms.js). The route still resolves on its
      // own so older links to #po-pending keep working.
      // One entry per IMS stock book -- each route is its own page with its
      // own Inward/Outward/Report tabs, hard-scoped to that book's category
      // (see IMS_BOOKS in ims.js; routes must match it exactly). The first
      // three books are the export unit's own stock; the Trading book belongs
      // to the Trading department below.
      { route: 'ims-stores',      label: 'IMS Stores',      icon: 'ims',       group: 'Factory' },
      { route: 'ims-alu',         label: 'IMS Alu & SS',    icon: 'imsalu',    group: 'Factory' },
      { route: 'ims-accessories', label: 'IMS Accessories', icon: 'imsaccess', group: 'Factory' },
      // Kg of circle to order for an export order (was the planning sheets).
      { route: 'circle-requirement', label: 'Circle Requirement', icon: 'circlereq', group: 'Factory' },
      // Piece-rate norms, daily production per worker and the wage report.
      { route: 'production-norms', label: 'Production Norms', icon: 'prodnorms', group: 'Factory' },
      // Daily bhatti DPR (was "MOULDING IN OUT") and the job-work lots sent
      // to outside parties (was the VAKHARIA / SUBHASH METAL sheet).
      { route: 'moulding-jobwork', label: 'Moulding (DPR)', icon: 'moulding', group: 'Factory' },
      // Job work lots, on their own since 2026-10-29 (same data, own page key;
      // an older 'moulding-jobwork' grant still shows it — see the aliases).
      { route: 'job-work', label: 'Job Work', icon: 'moulding', group: 'Factory' },
      { route: 'proforma-invoice', label: 'Proforma Invoice', icon: 'picreation', group: 'Marketing' },
      // The Proforma Invoice page's Order Sheets / Packing List tabs on their
      // own, for the packing desk — granted without the PI's prices. Anyone
      // who has the whole Proforma Invoice page already has both as tabs
      // there, so the shortcuts stay out of their menu (hiddenWith).
      { route: 'order-sheet',  label: 'Order Sheet',  icon: 'ordersheet',  group: 'Marketing', hiddenWith: 'proforma-invoice' },
      { route: 'packing-list', label: 'Packing List', icon: 'packinglist', group: 'Marketing', hiddenWith: 'proforma-invoice' },
      { route: 'consignee-master', label: 'Consignee Master', icon: 'consignee',  group: 'Marketing' },
      { route: 'export-documentation', label: 'Export Documentation', icon: 'exportdocs', group: 'Export Documentation' },
    ]},
    { title: 'Trading Department', items: [
      { route: 'ims-trading',     label: 'IMS Trading',     icon: 'imstrading' },
      // Requisition (PO) to Hindalco + Proforma Invoice: create → Suresh →
      // Brinda Ma'am, digitally signed PDF (backend/trading-docs.js).
      { route: 'trading-docs',    label: 'PO & PI Approval', icon: 'tradingdocs' },
    ]},
    // Retail — the shop-side books.
    { title: 'Retail', items: [
      // Shortcut onto Retail Dashboard's own "+ New Expense" drawer (see
      // retail-dashboard.js) — same page, same access, just one click
      // instead of dashboard-then-button. canAccess() below aliases this
      // route to the 'retail-dashboard' permission.
      { route: 'retail-new-expense', label: 'New Expense', icon: 'newexpense' },
      // Was an external link to the Google Apps Script expense tracker;
      // rebuilt as a native page (see retail-dashboard.js and
      // /api/retail-dashboard/* in server.js) the same way HRMS was.
      { route: 'retail-dashboard', label: 'Retail Dashboard', icon: 'retaildashboard' },
      // The two daily reports that were Google Sheets — separate systems
      // with separate users, each on its own page key (no alias): the
      // shop's own sheet, and the one kept as per Tally.
      { route: 'retail-shop-report', label: 'Shop Daily Report', icon: 'retailsales' },
      { route: 'retail-sales', label: 'Daily Report (Tally)', icon: 'retailtally' },
      // Shop bills by party → overdue past 60 days → cheque settlement (25 Nov 2026).
      { route: 'retail-creditors', label: 'Creditor List', icon: 'retailtally' },
    ]},
    { title: 'Admin Section', items: [
      // CEO Dashboard — Admin role only ("this page only show while admin
      // login"): trueAdminOnly hides it from HOD too, unlike adminOnly, and it
      // is not grantable from Users → Access. The API gate is requireTrueAdmin.
      // Managed from Users → Access: the Admin role always has it, anyone else
      // (HOD included) only with an explicit 'users' tick — no saved record is
      // not a grant here. Mirrors canManageUsers in server.js.
      { route: 'users',         label: 'Users',        icon: 'users',        grantedOnly: true },
      { route: 'mis',           label: 'MIS Report',   icon: 'mis' },
      // P&L / Cash Flow / Ratios from each division's Tally Trial Balance
      // (Excel upload). The company's books: Admin role always, anyone else
      // (HOD included) only with an explicit tick — like Users.
      { route: 'mis-finance',   label: 'MIS Financials', icon: 'misfin', grantedOnly: true },
      // Office consumables (was the "Inventory Management System" sheet).
      // adminOnly but grantable from Users → Access, like Bulk Email; the
      // API gates on the same rule (requireAdminOrPage).
      { route: 'office-inventory', label: 'Office Inventory', icon: 'officeinv', adminOnly: true },
      // 3 vendor quotations → a Director approves one → Accounts pays.
      // adminOnly but grantable from Users → Access; Directors and Accounts
      // are set on the page's own Settings tab (backend/quotation-approval.js).
      { route: 'quotation-approval', label: 'Quotation Approval', icon: 'quotation', adminOnly: true },
      // No entry for 'developer': it is a maintenance console (reset, restore,
      // export) rather than day-to-day work, so it stays off the menu. The
      // route still resolves, so #developer reaches it when it is needed --
      // and every /api/developer route already refuses to answer without the
      // DEVELOPER_SECRET query param (see checkSecret in server.js), so the
      // page can do nothing on its own.
    ]},
    // The HR module. 'hr-attendance' and 'hr-payroll' are deliberately not
    // adminOnly: both open on the person's own view (their punch card, their
    // payslips) and show the company-wide tabs only to Admin/HOD, so an
    // ordinary employee still has somewhere to check in and collect a slip.
    { title: 'HR Section', items: [
      { route: 'hr-employees',  label: 'Employee Master', icon: 'hremployees', adminOnly: true },
      // Not adminOnly: knowing who to ask, and who signs off your leave, is
      // exactly the thing an ordinary employee needs this page for. alwaysShow
      // because every user permissioned before this page existed has an explicit
      // pages list that cannot mention it — without this the page would be
      // invisible to everyone but the users who have no permission record at all.
      { route: 'hr-org-chart',  label: 'Company Tree',    icon: 'orgchart', alwaysShow: true },
      { route: 'hr-attendance', label: 'Attendance',      icon: 'hrattendance' },
      { route: 'hr-leave',      label: 'Leave Management', icon: 'leave' },
      { route: 'hr-payroll',    label: 'Payroll',         icon: 'hrpayroll' },
      // Not adminOnly: an employee's view is scoped to their own assigned
      // assets, the same way Attendance and Payroll scope to their own punch
      // card and payslips. alwaysShow for the Company Tree reason: permission
      // records saved before this page existed cannot mention it, and every
      // employee has a "my assets" answer worth seeing.
      { route: 'hr-assets',     label: 'Assets',          icon: 'hrassets', alwaysShow: true },
      { route: 'hr-reports',    label: 'HR Reports',      icon: 'hrreports',  adminOnly: true },
      // Hiring → Onboarding → Exit FMS (backend/hiring.js). alwaysShow: anyone
      // may raise a job request, interview, or submit their own notice; what
      // each person sees inside is decided by the API. HR / management / dues
      // clearers are set on the page's Settings; the 'hr-hiring' grant (Users
      // → Access) makes a non-Admin a manager of it.
      { route: 'hr-hiring',     label: 'Hiring & Exit FMS', icon: 'hiring', alwaysShow: true },
      // alwaysShow for the same reason as Company Tree: users permissioned
      // before this page existed have an explicit pages list that cannot
      // mention it, and the policy book is for everyone by definition.
      { route: 'hr-policies',   label: 'HR Policies',     icon: 'policies', alwaysShow: true },
    ]},
    { title: 'Accounts', items: [
      { route: 'client-master',  label: 'Vendor Master',  icon: 'clientmaster' },
      // adminOnly, but grantable to a non-admin from Users → Access like
      // Employee Master — the API gates on the same rule (requireAdminOrPage).
      { route: 'bulk-email',     label: 'Bulk Email',     icon: 'bulkemail', adminOnly: true },
    ]},
  ],

  // The owner account counts as an Admin here, so the adminOnly entries (Users,
  // Employee Master, HR Reports) are on its menu whether or not somebody
  // remembered to also give it the Admin role. It outranks Admin everywhere
  // else — it is the only account that can delete a record or reopen a
  // finalised payroll — so it should never be shown less. Mirrors
  // isAdminUser() in server.js, which decides the same thing for the routes.
  _isAdmin(user) {
    if (user?.isSuperAdmin) return true;
    const roles = user?.roles || [];
    return roles.includes('Admin') || roles.includes('HOD');
  },

  /* Re-read the pending count and redraw only the Approvals badge (rail and
     bottom nav) — called after a request is raised or decided so the number
     does not wait for the next full page load. Deliberately not render(): that
     rebuilds the whole rail and binds another hashchange listener each time. */
  async refreshBadge() {
    const user = this._user || window.currentUser;
    if (!user || !this._isAdmin(user)) return;
    const count = await this._fetchPendingCount();
    this._pendingCount = count;
    const link = document.querySelector('#sidebar a[data-route="approvals"]');
    const iconWrap = link && link.querySelector('span[style*="flex-shrink:0"]');
    if (iconWrap) {
      iconWrap.querySelector('span[style*="top:-5px"]')?.remove();
      if (count > 0) {
        iconWrap.insertAdjacentHTML('beforeend',
          `<span style="position:absolute;top:-5px;right:-5px;box-shadow:0 0 0 2px var(--sidebar-bg);border-radius:9999px;line-height:0;">${window.UI.badge(count, { variant: 'primary' })}</span>`);
      }
    }
    this._renderBottomNav(user, count);
  },

  async _fetchPendingCount() {
    try {
      const res = await fetch('/api/approvals/pending-count');
      if (!res.ok) return 0;
      const { count } = await res.json();
      return count || 0;
    } catch { return 0; }
  },

  /* May this user open this route at all?

     The sidebar has always decided what to SHOW; nothing decided what could be
     OPENED, so a restricted user only had to type the page name into the URL.
     This is the single answer to that question, used both to build the menu
     below and by the router before it renders anything. Unknown routes are
     allowed through so the page modules stay free to add routes that have no
     menu entry (and an unknown one just renders nothing).

     The two exceptions are the sidebar's own, unchanged: the owner is never
     restricted, and an account with no saved permissions record still sees
     everything. */
  // The Admin role itself (or the owner) — HOD does not count, unlike the
  // isAdmin checks used for adminOnly.
  _isTrueAdmin(u) {
    if (!u) return false;
    if (u.isSuperAdmin) return true;
    const roles = Array.isArray(u.roles) ? u.roles : String(u.roles || '').split(',').map(r => r.trim());
    return roles.includes('Admin');
  },

  canAccess(route, user) {
    const u = user || window.currentUser;
    if (!u) return false;
    if (u.isSuperAdmin) return true;

    const roles = u.roles || [];
    const isAdmin = Array.isArray(roles)
      ? roles.includes('Admin') || roles.includes('HOD')
      : String(roles).includes('Admin') || String(roles).includes('HOD');

    let item = null;
    for (const sec of this._sections) {
      const found = sec.items.find(i => i.route === route);
      if (found) { item = found; break; }
    }
    if (!item) return true;
    if (item.trueAdminOnly && !this._isTrueAdmin(u)) return false;
    if (item.grantOnly) return !!(u.permissions && Array.isArray(u.permissions.grants) && u.permissions.grants.includes(route));
    if (item.grantedOnly) return this._isTrueAdmin(u) || !!(u.permissions && Array.isArray(u.permissions.pages) && u.permissions.pages.includes(route))
      || !!(item.grantsToo && u.permissions && Array.isArray(u.permissions.grants) && u.permissions.grants.includes(route));

    const permissions = u.permissions || null;
    // An explicit page grant from Users → Access outranks adminOnly: HR staff
    // who are not Admins can be handed Employee Master without being handed
    // everything else an Admin sees. Absence of a grant keeps it hidden.
    const granted = !!(permissions && permissions.pages && permissions.pages.includes(route));
    if (item.adminOnly && !isAdmin && !granted) return false;
    if (item.flag && !((u.featureFlags || {})[item.flag])) return false;
    if (item.alwaysShow || (item.adminOnly && granted)) return true;
    if (!permissions || !permissions.pages) return true;
    const routeAliases = route.startsWith('ims')
      ? [route, 'ims', 'inward', 'outward']
      : route === 'hr-leave'
      ? ['hr-leave', 'leave-tracker']
      : route === 'retail-new-expense'
      ? ['retail-new-expense', 'retail-dashboard']
      : (route === 'order-sheet' || route === 'packing-list')
      ? [route, 'proforma-invoice']
      : route === 'job-work'
      ? ['job-work', 'moulding-jobwork']
      : [route];
    return routeAliases.some(r => permissions.pages.includes(r));
  },

  _buildNavItem(item, isAdmin, pendingCount, activeRoute, permissions, featureFlags) {
    // Same grant-outranks-adminOnly rule as canAccess above — the menu and the
    // router must never disagree about who can open a page.
    if (item.trueAdminOnly && !this._isTrueAdmin(window.currentUser)) return '';
    if ((item.grantOnly || item.grantedOnly) && !this.canAccess(item.route)) return '';
    const grantedAdminPage = !!(permissions && permissions.pages && permissions.pages.includes(item.route));
    if (item.adminOnly && !isAdmin && !grantedAdminPage) return '';
    if (item.flag && !(featureFlags || {})[item.flag]) return '';
    if (item.hiddenWith && this.canAccess(item.hiddenWith)) return '';
    // 'inward'/'outward' were their own toggleable pages once, and 'ims' was
    // the single combined page before the per-book split (see users.js). A
    // user permissioned before either change only has those old keys saved,
    // so honor any of them as access to every IMS book rather than letting
    // the grant silently disappear.
    // 'hr-leave' replaced the retired 'leave-tracker' page. Anybody who was
    // permissioned for the old one is permissioned for its replacement —
    // otherwise retiring the page would silently take leave away from every
    // user who has an explicit permission record.
    const routeAliases = item.route.startsWith('ims')
      ? [item.route, 'ims', 'inward', 'outward']
      : item.route === 'hr-leave'
      ? ['hr-leave', 'leave-tracker']
      : item.route === 'retail-new-expense'
      ? ['retail-new-expense', 'retail-dashboard']
      : (item.route === 'order-sheet' || item.route === 'packing-list')
      ? [item.route, 'proforma-invoice']
      : item.route === 'job-work'
      ? ['job-work', 'moulding-jobwork']
      : [item.route];
    if (!item.alwaysShow && !item.grantedOnly && permissions && permissions.pages && !routeAliases.some(r => permissions.pages.includes(r))) return '';

    const active = activeRoute === item.route;
    const icon   = this._icons[item.icon] || '';
    const badge  = item.badge && pendingCount > 0
      ? `<span style="position:absolute;top:-5px;right:-5px;box-shadow:0 0 0 2px var(--sidebar-bg);border-radius:9999px;line-height:0;">${window.UI.badge(pendingCount, { variant: 'primary' })}</span>`
      : '';

    const activeBg   = active ? 'var(--sidebar-active-bg)' : 'transparent';
    const activeBar  = active
      ? `<span class="sb-active-bar" style="position:absolute;left:0;top:5px;bottom:5px;width:2px;border-radius:0 2px 2px 0;background:var(--sidebar-accent-bar);"></span>`
      : '';
    const iconColor  = active ? 'var(--sidebar-accent)' : 'var(--sidebar-icon-muted)';
    const textColor  = active ? 'var(--sidebar-text)' : 'var(--sidebar-text-muted)';
    const fontWeight = active ? '600' : '500';

    return `
      <a data-route="${item.route}"
         href="#${item.route}"
         onclick="Router.navigate('${item.route}');return false;"
         title="${item.label}"
         style="
           display:flex;align-items:center;gap:10px;
           height:34px;padding:0 8px;
           border-radius:7px;
           font-size:12.5px;font-weight:${fontWeight};
           color:${textColor};text-decoration:none;
           background:${activeBg};
           position:relative;
           transition:background 0.14s,color 0.14s;
           white-space:nowrap;
         "
         onmouseenter="if(this.dataset.active!=='1'){this.style.background='rgba(255,255,255,0.06)';this.style.color='var(--sidebar-text)';}"
         onmouseleave="if(this.dataset.active!=='1'){this.style.background='transparent';this.style.color='var(--sidebar-text-muted)';}"
         ${active ? 'data-active="1"' : ''}
      >
        ${activeBar}
        <span style="position:relative;flex-shrink:0;color:${iconColor};">
          ${icon}
          ${badge}
        </span>
        <span class="sb-label" style="opacity:0;transition:opacity 0.22s;white-space:nowrap;overflow:hidden;">
          ${item.label}
        </span>
      </a>`;
  },

  _buildHTML(user, pendingCount) {
    const isAdmin    = this._isAdmin(user);
    const activeRoute = (window.location.hash || '').replace('#', '') || 'dashboard';
    const roles      = (user?.roles || ['User']).join(' · ');
    /* What this person is allowed to see.
       ---------------------------------------------------------------------
       Admins used to be handed `null` here, which means "unrestricted" — so
       whatever an Admin was given in Users → Access was collected, saved, and
       then ignored by the menu. Their saved record is now honoured like
       everybody else's, which is the whole point of that screen.

       Two deliberate exceptions:

       - The owner is never restricted. It is the account that fixes a
         permissions mistake, and it must not be able to lock itself out of
         the screen it would fix it from.

       - An account with no saved record at all still sees everything. That is
         every Admin who has never been through Users → Access, so nothing
         changes for them until somebody actually sets their access — this is
         a switch that only takes effect once it is used. */
    const permissions = user?.isSuperAdmin ? null : (user?.permissions || null);
    const featureFlags = user?.featureFlags || {};

    if (!this._openSections) this._openSections = this._loadOpenSections(activeRoute);
    const pinned = this._isPinned();
    document.documentElement.classList.toggle('sb-pinned', pinned);

    const sectionsHTML = this._sections.map(sec => {
      // A `group` on an item opens a sub-heading (Factory / Marketing / …)
      // before the first visible item that carries it; a group whose items
      // are all hidden by permissions never shows its heading either.
      let lastGroup = null;
      const itemsHTML = sec.items
        .map(item => {
          const html = this._buildNavItem(item, isAdmin, pendingCount, activeRoute, permissions, featureFlags);
          if (!html.trim()) return '';
          const head = item.group && item.group !== lastGroup
            ? `<div class="sb-label" style="display:flex;align-items:center;gap:7px;padding:9px 8px 3px;opacity:0;transition:opacity .22s;">
                 <span style="font-size:12px;font-weight:600;color:var(--sidebar-group-label);white-space:nowrap;">${item.group}</span>
                 <span style="flex:1;height:1px;background:rgba(255,255,255,.08);"></span>
               </div>`
            : '';
          if (item.group) lastGroup = item.group;
          return head + html;
        })
        .join('');
      if (!itemsHTML.trim()) return '';
      if (sec.flat) return `<div style="padding:6px 6px 2px;display:flex;flex-direction:column;gap:2px;">${itemsHTML}</div>`;
      const open = this._openSections.has(sec.title);
      // Section head: a readable label on the navy rail (it used to be a
      // near-invisible #3d5878), a hairline above every section but the
      // first, and a soft highlight when the section is open.
      return `
        <div style="margin-bottom:4px;${sec !== this._sections[0] ? 'border-top:1px solid rgba(255,255,255,.07);margin-top:4px;padding-top:2px;' : ''}">
          <button
            class="sb-sec-head"
            data-section-head="${sec.title}"
            aria-expanded="${open ? 'true' : 'false'}"
            onclick="window.Sidebar.toggleSection('${sec.title}')"
            title="${sec.title}"
            style="
              position:relative;display:flex;align-items:center;justify-content:space-between;gap:6px;
              width:calc(100% - 12px);margin:6px 6px 2px;padding:6px 8px;border-radius:7px;
              background:${open ? 'rgba(255,255,255,.05)' : 'transparent'};border:none;cursor:pointer;font-family:inherit;
              transition:background .15s;
            "
            onmouseover="this.style.background='rgba(255,255,255,.08)'"
            onmouseout="this.style.background='${open ? 'rgba(255,255,255,.05)' : 'transparent'}'"
          >
            <span class="sb-label" style="font-size:12px;font-weight:700;color:var(--sidebar-section-label);">${sec.title}</span>
            <span class="sb-label" data-section-arrow="${sec.title}"
                  style="display:flex;flex-shrink:0;color:var(--sidebar-section-label);transform:rotate(${open ? 90 : 0}deg);transition:transform .18s;">
              ${this._icons.chevron}
            </span>
          </button>
          <div data-section-items="${sec.title}"
               style="padding:0 6px;display:${open ? 'flex' : 'none'};flex-direction:column;gap:2px;">
            ${itemsHTML}
          </div>
        </div>`;
    }).join('');

    return `
      <style>
        #sidebar { transition: width 0.22s cubic-bezier(0.4,0,0.2,1); }
        #sidebar:hover { width: var(--sidebar-w-expanded, 228px) !important; }
        /* The rail is position:fixed, so widening it alone would just lay it
           over the page. Push #shell-body (its next sibling) by the same
           amount so the content stays fully visible instead of being covered.
           The mobile rules use !important and win, which is right — the rail
           is display:none there. */
        #sidebar:hover ~ #shell-body {
          margin-left: var(--sidebar-w-expanded, 228px);
          width: calc(100vw - var(--sidebar-w-expanded, 228px));
        }
        #sidebar:hover .sb-label    { opacity: 1 !important; }
        /* Collapsed rail: a section head shows as a short centred rule, not an
           empty hit-area that looks like one more nav icon. */
        #sidebar .sb-sec-head::before {
          content: ''; position: absolute; left: 50%; top: 50%;
          width: 16px; height: 2px; margin: -1px 0 0 -8px; border-radius: 2px;
          background: var(--sidebar-section-label); opacity: .35;
          transition: opacity .22s; pointer-events: none;
        }
        #sidebar:hover .sb-sec-head::before { opacity: 0; }
        #sidebar:hover .sb-brand-name { opacity: 1 !important; }
        #sidebar:hover .sb-user-info  { opacity: 1 !important; }
        #sidebar:hover .sb-signout    { opacity: 1 !important; }
        #sidebar nav::-webkit-scrollbar { width: 0; }
        /* Pinned: the hover state, held open. No !important on #shell-body so
           the mobile rules (rail hidden) still win. */
        html.sb-pinned #sidebar { width: var(--sidebar-w-expanded, 228px) !important; }
        html.sb-pinned #sidebar ~ #shell-body {
          margin-left: var(--sidebar-w-expanded, 228px);
          width: calc(100vw - var(--sidebar-w-expanded, 228px));
        }
        html.sb-pinned #sidebar :is(.sb-label, .sb-brand-name, .sb-user-info, .sb-signout) { opacity: 1 !important; }
        html.sb-pinned #sidebar .sb-sec-head::before { opacity: 0; }
        /* Expand / collapse toggle: its icon stays visible on the collapsed
           rail (like a nav icon), so keeping labels on is discoverable. */
        #sb-pin-btn { display:flex;align-items:center;gap:10px;width:calc(100% - 12px);height:34px;margin:6px 6px 0;padding:0 8px;
          border-radius:7px;background:transparent;border:none;cursor:pointer;font:inherit;font-size:12.5px;font-weight:500;
          color:var(--sidebar-icon-muted);white-space:nowrap;transition:background .14s,color .14s; }
        #sb-pin-btn:hover { color:var(--sidebar-text);background:rgba(255,255,255,.06); }
        #sb-pin-btn:focus-visible { outline:2px solid var(--sidebar-accent);outline-offset:1px; }
        #sb-pin-btn svg { flex-shrink:0;transition:transform .2s; }
        html.sb-pinned #sb-pin-btn svg { transform:rotate(180deg); }
      </style>

      <!-- Brand -->
      <div style="height:52px;padding:0 10px;display:flex;align-items:center;gap:10px;flex-shrink:0;border-bottom:1px solid var(--sidebar-border);">
        <img src="/logo.png" alt="Logo" width="30" height="30" style="flex-shrink:0;border-radius:7px;object-fit:contain;background:#fff;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
        <svg width="30" height="30" viewBox="0 0 28 28" fill="none" style="flex-shrink:0;display:none;">
          <rect width="28" height="28" rx="7" fill="#DF0419"/>
          <path d="M7 20V10l7-4 7 4v10" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M11 20v-5h6v5" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <div class="sb-brand-name" style="opacity:0;transition:opacity 0.22s;white-space:nowrap;overflow:hidden;min-width:0;">
          <div style="font-size:13px;font-weight:600;letter-spacing:-0.02em;color:var(--sidebar-text);white-space:nowrap;">Lallubhai Amichand</div>
        </div>
      </div>

      <!-- Nav -->
      <nav style="flex:1;overflow-y:auto;overflow-x:hidden;padding:6px 0;">
        ${sectionsHTML}
      </nav>

      <!-- Expand / collapse -->
      <div style="border-top:1px solid var(--sidebar-border);flex-shrink:0;">
        <button id="sb-pin-btn" type="button" onclick="window.Sidebar.togglePinned()"
                aria-pressed="${pinned ? 'true' : 'false'}"
                title="${pinned ? 'Collapse sidebar' : 'Keep sidebar open'}" aria-label="${pinned ? 'Collapse sidebar' : 'Keep sidebar open'}">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/></svg>
          <span class="sb-label sb-pin-text">${pinned ? 'Collapse sidebar' : 'Keep sidebar open'}</span>
        </button>
      </div>

      <!-- User card -->
      <div style="padding:6px 6px 10px;flex-shrink:0;">
        <div style="display:flex;align-items:center;gap:8px;padding:6px;border-radius:7px;transition:background .14s;cursor:default;" onmouseenter="this.style.background='rgba(255,255,255,0.05)';" onmouseleave="this.style.background='transparent';">
          ${window.UI.avatar(user?.name, { variant: 'brand', size: 30, shape: 'square' })}
          <div class="sb-user-info" style="opacity:0;transition:opacity 0.22s;min-width:0;flex:1;overflow:hidden;">
            <div style="font-size:12px;font-weight:600;color:var(--sidebar-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${user?.name || 'User'}</div>
            <div style="font-size:10px;color:var(--sidebar-signout-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${roles}</div>
          </div>
          <button
            class="sb-signout"
            onclick="window.Sidebar._logout()"
            title="Sign out"
            style="
              opacity:0;
              flex-shrink:0;
              padding:5px;border-radius:6px;
              background:transparent;border:none;cursor:pointer;
              color:var(--sidebar-signout-muted);
              transition:color 0.14s,background 0.14s,opacity 0.22s;
            "
            onmouseenter="this.style.color='#f87171';this.style.background='rgba(220,38,38,0.12)';"
            onmouseleave="this.style.color='var(--sidebar-signout-muted)';this.style.background='transparent';"
          >
            ${this._icons.signout}
          </button>
        </div>
      </div>
    `;
  },

  // Same sign-out as the topbar button — one implementation, two buttons.
  _logout() { return window.Topbar._logout(); },

  // Highlight the active nav link when the hash changes
  _syncActive() {
    const activeRoute = (window.location.hash || '').replace('#', '') || 'dashboard';
    document.querySelectorAll('#sidebar [data-route]').forEach(el => {
      const isActive = el.dataset.route === activeRoute;
      el.style.background   = isActive ? 'var(--sidebar-active-bg)' : 'transparent';
      el.style.fontWeight   = isActive ? '600' : '500';
      el.style.color        = isActive ? 'var(--sidebar-text)' : 'var(--sidebar-text-muted)';
      el.dataset.active     = isActive ? '1' : '';
      const iconSpan = el.querySelector('span');
      if (iconSpan) iconSpan.style.color = isActive ? 'var(--sidebar-accent)' : 'var(--sidebar-icon-muted)';
      let bar = el.querySelector('.sb-active-bar');
      if (isActive && !bar) {
        bar = document.createElement('span');
        bar.className = 'sb-active-bar';
        bar.style.cssText = 'position:absolute;left:0;top:5px;bottom:5px;width:2px;border-radius:0 2px 2px 0;background:var(--sidebar-accent-bar);';
        el.prepend(bar);
      } else if (!isActive && bar) {
        bar.remove();
      }
    });
  },

  _syncBottomNav() {
    const activeRoute = (window.location.hash || '').replace('#', '') || 'dashboard';
    let anyActive = false;
    document.querySelectorAll('#bottom-nav [data-route]').forEach(el => {
      const on = el.dataset.route === activeRoute;
      if (on) anyActive = true;
      el.classList.toggle('active', on);
    });
    // Any page that isn't one of the fixed tabs lives behind "Menu", so the
    // Menu tab lights up for it — the bar always shows where you are.
    document.getElementById('bn-menu')?.classList.toggle('active', !anyActive);
    this.closeMobileMenu();
  },

  /* ── Mobile bottom bar ─────────────────────────────────────────────
     The rail is hidden under 768px, so the phone gets four fixed tabs plus a
     "Menu" tab that opens a sheet with every page the rail would show —
     same sections, same permission rules (canAccess), nothing left out. ── */
  _BOTTOM_TABS: [
    { route: 'dashboard', label: 'Home',      icon: 'dashboard' },
    { route: 'all-tasks', label: 'Tasks',     icon: 'tasks' },
    { route: 'approvals', label: 'Approvals', icon: 'approve', badge: true },
    { route: 'profile',   label: 'Profile',   icon: 'profile' },
  ],

  // One accent per section so the sheet reads as departments at a glance.
  _SECTION_ACCENTS: {
    'Basic':              '#2563EB',
    'Export Department':  '#4F46E5',
    'Trading Department': '#D97706',
    'Retail':             '#059669',
    'Admin Section':      '#DC2626',
    'HR Section':         '#9333EA',
    'Accounts':           '#0D9488',
  },

  _renderBottomNav(user, pendingCount) {
    const nav = document.getElementById('bottom-nav');
    if (!nav) return;
    const activeRoute = (window.location.hash || '').replace('#', '') || 'dashboard';
    const tabs = this._BOTTOM_TABS.filter(t => this.canAccess(t.route, user));

    let anyActive = false;
    const tabsHTML = tabs.map(item => {
      const active = activeRoute === item.route;
      if (active) anyActive = true;
      const badge = item.badge && pendingCount > 0 ? `<span class="bn-badge">${pendingCount > 99 ? '99+' : pendingCount}</span>` : '';
      return `<a class="bn-item${active ? ' active' : ''}" data-route="${item.route}" href="#${item.route}" onclick="Router.navigate('${item.route}');return false;">
        <span class="bn-ico">${this._icons[item.icon] || ''}${badge}</span>
        <span class="bn-label">${item.label}</span>
      </a>`;
    }).join('');

    const menuIcon = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
    nav.innerHTML = tabsHTML + `
      <button type="button" id="bn-menu" class="bn-item${anyActive ? '' : ' active'}" onclick="window.Sidebar.openMobileMenu()" aria-label="All pages">
        <span class="bn-ico">${menuIcon}</span>
        <span class="bn-label">Menu</span>
      </button>`;
  },

  _esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  _buildMobileMenuHTML(user) {
    const activeRoute = (window.location.hash || '').replace('#', '') || 'dashboard';
    const roles = (user?.roles || ['User']).join(' · ');
    const pending = this._pendingCount;

    const sectionsHTML = this._sections.map(sec => {
      const accent = this._SECTION_ACCENTS[sec.title] || 'var(--color-primary)';
      let lastGroup = null;
      const visible = sec.items.filter(i => this.canAccess(i.route, user));
      if (!visible.length) return '';
      const tiles = visible.map(item => {
        const head = item.group && item.group !== lastGroup
          ? `<div class="mm-group">${this._esc(item.group)}</div>` : '';
        if (item.group) lastGroup = item.group;
        const active = item.route === activeRoute;
        const badge = item.badge && pending > 0 ? `<span class="bn-badge">${pending > 99 ? '99+' : pending}</span>` : '';
        return head + `
          <a class="mm-tile${active ? ' active' : ''}" href="#${item.route}" data-label="${this._esc(item.label.toLowerCase())}"
             onclick="window.Sidebar.closeMobileMenu();Router.navigate('${item.route}');return false;">
            <span class="mm-ico">${this._icons[item.icon] || ''}${badge}</span>
            <span class="mm-label">${this._esc(item.label)}</span>
          </a>`;
      }).join('');
      return `
        <section class="mm-sec" style="--mm-accent:${accent};">
          <div class="mm-sec-head">
            <span class="mm-sec-dot"></span>
            <span class="mm-sec-title">${this._esc(sec.title)}</span>
            <span class="mm-sec-count">${visible.length}</span>
          </div>
          <div class="mm-grid">${tiles}</div>
        </section>`;
    }).join('');

    const isDark = document.documentElement.dataset.theme === 'dark';
    const themeIcon = isDark
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

    return `
      <div class="mm-handle" onclick="window.Sidebar.closeMobileMenu()"></div>
      <div class="mm-user">
        ${window.UI.avatar(user?.name, { variant: 'brand', size: 40, shape: 'square' })}
        <div class="mm-user-info">
          <div class="mm-user-name">${this._esc(user?.name || 'User')}</div>
          <div class="mm-user-role">${this._esc(roles)}</div>
        </div>
        <button type="button" class="mm-icon-btn" title="Light / dark mode"
                onclick="window.Theme && window.Theme.toggle(); window.Sidebar.openMobileMenu();">${themeIcon}</button>
        <button type="button" class="mm-icon-btn mm-signout" title="Sign out" onclick="window.Sidebar._logout()">${this._icons.signout}</button>
      </div>
      <div class="mm-search">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
        <input type="search" id="mm-search-input" placeholder="Search pages…" autocomplete="off"
               oninput="window.Sidebar._filterMobileMenu(this.value)" />
      </div>
      <div class="mm-body" id="mm-body">
        ${sectionsHTML}
        <div class="mm-empty" id="mm-empty">No page matches that search.</div>
      </div>`;
  },

  _filterMobileMenu(q) {
    const term = String(q || '').trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll('#mm-sheet .mm-sec').forEach(sec => {
      let n = 0;
      sec.querySelectorAll('.mm-tile').forEach(t => {
        const hit = !term || t.dataset.label.includes(term);
        t.style.display = hit ? '' : 'none';
        if (hit) n++;
      });
      // Sub-headings only make sense when the full list is showing.
      sec.querySelectorAll('.mm-group').forEach(g => { g.style.display = term ? 'none' : ''; });
      sec.style.display = n ? '' : 'none';
      shown += n;
    });
    const empty = document.getElementById('mm-empty');
    if (empty) empty.style.display = shown ? 'none' : 'block';
  },

  openMobileMenu() {
    const user = this._user || window.currentUser;
    let overlay = document.getElementById('mm-overlay');
    let sheet = document.getElementById('mm-sheet');
    if (!sheet) {
      overlay = document.createElement('div');
      overlay.id = 'mm-overlay';
      overlay.onclick = () => this.closeMobileMenu();
      sheet = document.createElement('div');
      sheet.id = 'mm-sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', 'All pages');
      document.body.append(overlay, sheet);
      document.addEventListener('keydown', e => { if (e.key === 'Escape') this.closeMobileMenu(); });
    }
    sheet.innerHTML = this._buildMobileMenuHTML(user);
    // Next frame so the slide-up transition runs on first open too.
    requestAnimationFrame(() => {
      overlay.classList.add('open');
      sheet.classList.add('open');
      sheet.querySelector('.mm-tile.active')?.scrollIntoView({ block: 'center' });
    });
    document.body.style.overflow = 'hidden';
  },

  closeMobileMenu() {
    const sheet = document.getElementById('mm-sheet');
    if (!sheet || !sheet.classList.contains('open')) return;
    sheet.classList.remove('open');
    document.getElementById('mm-overlay')?.classList.remove('open');
    document.body.style.overflow = '';
  },

  async render(user) {
    this._user = user;
    const el = document.getElementById('sidebar');
    if (!el) return;

    // Apply sidebar shell styles
    el.style.cssText = `
      position:fixed;left:0;top:0;
      height:100vh;width:var(--sidebar-w, 52px);
      background:var(--sidebar-bg);
      border-right:1px solid var(--sidebar-border);
      box-shadow:1px 0 0 rgba(255,255,255,0.04);
      display:flex;flex-direction:column;
      z-index:40;overflow:hidden;
      transition:width 0.22s cubic-bezier(0.4,0,0.2,1);
    `;

    const isAdmin = this._isAdmin(user);
    let pendingCount = 0;
    if (isAdmin) pendingCount = await this._fetchPendingCount();
    this._pendingCount = pendingCount;

    el.innerHTML = this._buildHTML(user, pendingCount);
    this._renderBottomNav(user, pendingCount);

    // Keep active state in sync with hash navigation
    window.addEventListener('hashchange', () => { this._syncActive(); this._syncBottomNav(); });
  },
};
