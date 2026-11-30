/* Vendor Details dialog — add a new vendor, or fill in / correct the details
   of one, straight into the PO sheet's 'Vendor Details' tab (the vendor
   master PR and PO Creation both read; the PO prints the address from it).
   Used by PR Creation ("+ Add new vendor", and the "not in Vendor Details"
   hint) and PO Creation (a PR's party missing from the list).

   VendorDetails.open(name, { onSaved(name, added) })  */
window.VendorDetails = (() => {
  const ID = 'vdm-overlay';
  const esc = (s) => Utils.esc(s);
  const inputStyle = 'width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;color:#1e293b;outline:none;font-family:inherit;';

  function field(label, inner, hint) {
    return '<label style="display:block;">'
      + '<div style="font-size:12px;font-weight:700;color:#1e293b;margin-bottom:6px;">' + esc(label) + '</div>'
      + inner
      + (hint ? '<div style="font-size:11px;color:#64748b;margin-top:4px;">' + esc(hint) + '</div>' : '')
      + '</label>';
  }

  function close() { document.getElementById(ID)?.remove(); }

  async function open(name, opts) {
    opts = opts || {};
    close();
    const typed = String(name || '').replace(/\s+/g, ' ').trim();
    const bodyHTML = ''
      + '<div id="vdm-status" style="font-size:12px;color:#64748b;margin-bottom:10px;">' + (typed ? 'Looking up "' + esc(typed) + '"…' : 'New vendor — fill in the details the PO prints.') + '</div>'
      + '<div style="display:flex;flex-direction:column;gap:12px;">'
        + field('Vendor Name *', '<input type="text" id="vdm-name" autocomplete="off" value="' + esc(typed) + '" style="' + inputStyle + '" />', 'Exactly as it should print on the PO.')
        + field('Address *', '<textarea id="vdm-address" rows="3" style="' + inputStyle + 'resize:vertical;"></textarea>')
        + '<div class="m-grid-1" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">'
          + field('Contact No.', '<input type="text" id="vdm-contact" autocomplete="off" inputmode="tel" style="' + inputStyle + '" />')
          + field('Contact Person', '<input type="text" id="vdm-person" autocomplete="off" style="' + inputStyle + '" />')
        + '</div>'
        + field('Email', '<input type="email" id="vdm-email" autocomplete="off" style="' + inputStyle + '" />')
      + '</div>';
    const footerHTML = '<button type="button" id="vdm-cancel" class="btn-secondary">Cancel</button>'
      + '<button type="button" id="vdm-save" class="btn-primary" disabled>Save to Vendor Details</button>';
    document.body.insertAdjacentHTML('beforeend', window.UI.modal({
      id: ID, title: typed ? 'Vendor details' : 'Add new vendor', subtitle: 'Vendor master (PO sheet · Vendor Details)',
      width: 520, closeButtonId: 'vdm-close', hiddenByDefault: false, bodyHTML, footerHTML,
    }));
    const overlay = document.getElementById(ID);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.getElementById('vdm-close').addEventListener('click', close);
    document.getElementById('vdm-cancel').addEventListener('click', close);
    const $ = (id) => document.getElementById(id);
    const status = $('vdm-status'), save = $('vdm-save');
    let existing = false;

    if (typed) {
      try {
        const d = await Utils.apiFetch('/api/vendor-details?name=' + encodeURIComponent(typed));
        if (!document.getElementById(ID)) return;
        if (d && d.found) {
          existing = true;
          $('vdm-name').value = d.name; $('vdm-name').readOnly = true; $('vdm-name').style.background = '#f8fafc';
          $('vdm-address').value = d.address || ''; $('vdm-contact').value = d.contact || '';
          $('vdm-person').value = d.person || ''; $('vdm-email').value = d.email || '';
          status.innerHTML = 'Already in Vendor Details — update the details below. (The name can\'t be changed here; older POs look it up.)';
        } else {
          status.innerHTML = '<b style="color:#b45309;">Not in Vendor Details yet.</b> Add it so the PO prints this vendor\'s address.';
        }
      } catch (e) {
        status.innerHTML = '<span style="color:#b91c1c;">Couldn\'t look the vendor up: ' + esc(e.message || 'error') + '</span>';
      }
    }
    save.disabled = false;
    (existing ? $('vdm-address') : ($('vdm-name').value ? $('vdm-address') : $('vdm-name'))).focus();

    save.addEventListener('click', async () => {
      const body = {
        name: $('vdm-name').value.trim(), address: $('vdm-address').value.trim(),
        contact: $('vdm-contact').value.trim(), person: $('vdm-person').value.trim(), email: $('vdm-email').value.trim(),
      };
      if (!body.name) { Utils.showToast('Vendor name is required', 'warning'); $('vdm-name').focus(); return; }
      if (!body.address) { Utils.showToast('Address is required — the PO prints it', 'warning'); $('vdm-address').focus(); return; }
      save.disabled = true; save.textContent = 'Saving…';
      try {
        const r = await Utils.apiFetch('/api/vendor-details', { method: 'POST', body: JSON.stringify(body) });
        if (!r) { save.disabled = false; save.textContent = 'Save to Vendor Details'; return; }
        Utils.showToast(r.added ? 'Vendor added to Vendor Details' : 'Vendor details updated', 'success');
        close();
        if (opts.onSaved) opts.onSaved(r.name, r.added);
      } catch (e) {
        Utils.showToast(e.message || 'Save failed', 'error');
        save.disabled = false; save.textContent = 'Save to Vendor Details';
      }
    });
  }

  return { open, close };
})();
