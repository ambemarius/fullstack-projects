// Backups page: prepare an export of the whole school (optionally password-protected) and download it.
// API: routes/backup/backupRouter.js. The list refreshes itself while an export is being prepared.
(function () {
  const $ = id => document.getElementById(id);
  const form = $('bkForm'), msg = $('bkMsg'), rows = $('bkRows'), encrypt = $('bkEncrypt');
  const STATE = { queued: 'Waiting', running: 'Being prepared…', ready: 'Ready', failed: 'Failed', expired: 'Deleted (expired)' };
  const say = (text, kind) => { msg.textContent = text; msg.className = 'msg' + (kind ? ' ' + kind : ''); };
  const when = v => (v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const size = n => (n === null || n === undefined ? '' : n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const ASCII = /^[\x20-\x7E]{8,128}$/;
  let timer = null;

  encrypt.addEventListener('change', () => { $('bkZipFields').hidden = !encrypt.checked; });

  let settingsShown = false;
  function render(data) {
    $('bkHours').textContent = data.expiryHours;
    $('bkAutoDays').textContent = data.autoExpiryDays;
    if (!settingsShown && data.settings) { // filled once, so a refresh never overwrites what is being typed
      $('bkMonthly').checked = data.settings.monthly;
      $('bkTermEnds').value = data.settings.termEndsText;
      settingsShown = true;
    }
    const last = data.lastDownload;
    if (last) {
      const days = Math.floor((Date.now() - new Date(last.last_downloaded_at).getTime()) / 86400000);
      $('bkLast').textContent = `Last export downloaded ${days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago'}` +
        (last.last_downloaded_by_name ? ` by ${last.last_downloaded_by_name}` : '') + '.';
      $('bkLast').className = days > 31 ? 'alert alert-warning' : 'muted';
    } else {
      $('bkLast').textContent = 'No export of this school has been downloaded yet.';
      $('bkLast').className = 'alert alert-warning';
    }
    if (!data.exports.length) { rows.innerHTML = '<tr><td colspan="8" class="muted">No exports yet.</td></tr>'; return; }
    rows.innerHTML = data.exports.map(e => {
      const action = e.status === 'ready'
        ? `<button type="button" class="btn btn-sm" data-download="${esc(e.id)}" data-format="zip" title="Everything: spreadsheets, exact data, documents and the offline page">Download ZIP</button> ` +
          (e.encrypted
            ? `<br><span class="muted">Password-protected: ZIP only</span>`
            : `<button type="button" class="btn btn-sm btn-secondary" data-download="${esc(e.id)}" data-format="excel" title="One Excel workbook with every table as a sheet (no documents or photos)">Download Excel</button>`) +
          `<br><span class="muted">until ${esc(when(e.expires_at))}</span>`
        : e.status === 'failed' ? `<span class="muted">${esc(e.error || '')}</span>` : '';
      const downloads = e.download_count ? `${esc(e.download_count)}<br><span class="muted">last ${esc(when(e.last_downloaded_at))}${e.last_downloaded_by_name ? ' by ' + esc(e.last_downloaded_by_name) : ''}</span>` : '0';
      return `<tr><td>${esc(when(e.created_at))}</td><td>${esc(e.requested_by_name || '')}</td><td>${esc(STATE[e.status] || e.status)}</td>` +
        `<td>${e.encrypted ? 'Yes' : 'No'}</td><td>${e.record_count === null ? '' : esc(Number(e.record_count).toLocaleString())}</td>` +
        `<td>${esc(size(e.file_bytes))}</td><td>${downloads}</td><td>${action}</td></tr>`;
    }).join('');
  }

  async function load() {
    clearTimeout(timer);
    const r = await api('/backups');
    if (!r.ok) { rows.innerHTML = `<tr><td colspan="8">${esc((r.data && r.data.message) || 'The exports could not be loaded.')}</td></tr>`; return; }
    render(r.data.data);
    if (r.data.data.exports.some(e => e.status === 'queued' || e.status === 'running')) timer = setTimeout(load, 3000);
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const accountPassword = $('bkAccountPassword').value;
    if (!accountPassword) return say('Type your password to confirm.', 'error');
    let zipPassword;
    if (encrypt.checked) {
      zipPassword = $('bkZipPassword').value;
      if (!ASCII.test(zipPassword)) return say('The archive password needs 8 to 128 characters: letters without accents, digits, spaces or symbols.', 'error');
      if (zipPassword !== $('bkZipPassword2').value) return say('The two archive passwords are not the same.', 'error');
    }
    $('bkSubmit').disabled = true;
    say('Starting the export…');
    const r = await api('/backups', { method: 'POST', body: JSON.stringify({ accountPassword, zipPassword }) });
    $('bkSubmit').disabled = false;
    if (!r.ok) return say((r.data && r.data.message) || 'The export could not be started.', 'error');
    form.reset();
    $('bkZipFields').hidden = true;
    say('The export is being prepared. It appears below when it is ready (usually under a minute).', 'ok');
    load();
  });

  $('bkAutoForm').addEventListener('submit', async e => {
    e.preventDefault();
    const out = $('bkAutoMsg');
    $('bkAutoSave').disabled = true;
    const r = await api('/backups/settings', { method: 'PUT', body: JSON.stringify({ monthly: $('bkMonthly').checked, termEnds: $('bkTermEnds').value }) });
    $('bkAutoSave').disabled = false;
    if (!r.ok) { out.textContent = (r.data && r.data.message) || 'The settings could not be saved.'; out.className = 'msg error'; return; }
    $('bkTermEnds').value = r.data.data.termEndsText;
    out.textContent = 'Saved.';
    out.className = 'msg ok';
  });

  // Downloads go through fetch so they work with token and cookie sessions alike.
  rows.addEventListener('click', async e => {
    const button = e.target.closest('[data-download]');
    if (!button) return;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = 'Downloading…';
    try {
      const token = typeof getToken === 'function' ? getToken() : null;
      const excel = button.dataset.format === 'excel';
      const res = await fetch(`/api/v1/backups/${encodeURIComponent(button.dataset.download)}/download${excel ? '?format=excel' : ''}`, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (typeof window.toast === 'function') window.toast(body.message || 'The file could not be downloaded.', 'error'); else alert(body.message || 'The file could not be downloaded.');
        return;
      }
      const name = (/filename="?([^";]+)"?/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || (excel ? 'KodoSchool_export.xlsx' : 'KodoSchool_export.zip');
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } finally {
      button.disabled = false;
      button.textContent = label;
      load();
    }
  });

  load();
})();
