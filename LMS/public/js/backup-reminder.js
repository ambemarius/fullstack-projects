// Admin dashboard: a reminder to download the school's backup (GET /api/v1/backups/status, administrators only).
// Shown when an automatic export is ready and nobody has downloaded it, or when no export was downloaded for a month.
(function () {
  const box = document.getElementById('backupReminder');
  if (!box || typeof api !== 'function') return;
  const when = v => new Date(v).toLocaleDateString(undefined, { dateStyle: 'medium' });

  function show(kind, text) {
    box.className = 'alert ' + (kind === 'ready' ? 'alert-info' : 'alert-warning') + ' backup-reminder';
    box.replaceChildren();
    const strong = document.createElement('strong');
    strong.textContent = kind === 'ready' ? 'Backup ready. ' : 'Backup reminder. ';
    const link = document.createElement('a');
    link.href = '/backups';
    link.textContent = kind === 'ready' ? 'Download it' : 'Open Backups';
    box.append(strong, text + ' ', link);
    box.hidden = false;
  }

  api('/backups/status').then(r => {
    if (!r.ok || !r.data || !r.data.data) return; // not an administrator, or backups not set up on this server
    const s = r.data.data;
    if (s.readyAutomatic) {
      const what = s.readyAutomatic.kind === 'term' ? 'An end-of-term backup' : 'A monthly backup';
      show('ready', `${what} of your school was prepared on ${when(s.readyAutomatic.created_at)}. Download it before ${when(s.readyAutomatic.expires_at)} and keep it off this computer.`);
    } else if (s.daysSinceDownload === null) {
      show('warn', 'No backup of your school has been downloaded yet. Keep a copy of your data off this computer.');
    } else if (s.daysSinceDownload > 31) {
      show('warn', `No backup has been downloaded for ${s.daysSinceDownload} days.`);
    }
  }).catch(() => {});
})();
