// School data backups (model/backup/exportJobs.js). School administrators only.
//   GET  /api/v1/backups                 the school's exports (who, when, state, downloads) and the last download
//   POST /api/v1/backups                 { accountPassword, zipPassword? } prepares a new export (202)
//   GET  /api/v1/backups/:id/download    the archive, while it is available (24 hours; automatic exports 14 days);
//                                        ?format=excel for only the Excel workbook (not for password-protected exports)
//   GET  /api/v1/backups/status          for the dashboard reminder: an automatic export ready, days since a download
//   PUT  /api/v1/backups/settings        { monthly: true|false, termEnds: "20/12, 31/03, 30/06" } automatic exports
const express = require('express');
const isLogin = require('../../middlewares/isLogin');
const { isLegacyAdministrator } = require('../../utils/legacyAccountRole');
const { exportJobs } = require('../../model/backup/exportJobs');

const router = express.Router();
const jobsFor = req => req.app.locals.exportJobs || exportJobs();

// isLogin admits every account in the Admins table; exports are for the school administrator role only.
function administratorOnly(req, res, next) {
    if (!isLegacyAdministrator(req.userAuth?.role)) {
        return res.status(403).json({ status: 'error', message: 'Only a school administrator can export the school data.' });
    }
    next();
}

const handle = fn => async (req, res, next) => {
    try { await fn(req, res); } catch (err) {
        if (err.statusCode && err.statusCode < 500) {
            return res.status(err.statusCode).json({ status: 'error', message: err.message, ...(err.field ? { field: err.field } : {}) });
        }
        if (err.number === 208 || err.number === 207) { // a table or column is missing: migration 027 or 029 not applied yet
            return res.status(503).json({ status: 'error', message: 'Backups need the database updates 027_school_exports and 029_backup_schedule. Ask the person who maintains the server to apply them.' });
        }
        next(err);
    }
};

router.use(isLogin, administratorOnly, (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

router.get('/', handle(async (req, res) => {
    res.json({ status: 'success', data: await jobsFor(req).history(req.schoolId) });
}));

router.get('/status', handle(async (req, res) => {
    res.json({ status: 'success', data: await jobsFor(req).status(req.schoolId) });
}));

router.put('/settings', handle(async (req, res) => {
    const { monthly, termEnds } = req.body || {};
    res.json({ status: 'success', data: await jobsFor(req).saveSettings({ schoolId: req.schoolId, admin: { id: req.auth.legacyId }, monthly, termEnds }) });
}));

router.post('/', handle(async (req, res) => {
    const { accountPassword, zipPassword } = req.body || {};
    const job = await jobsFor(req).request({ schoolId: req.schoolId, admin: { id: req.auth.legacyId }, accountPassword, zipPassword, ip: req.ip });
    res.status(202).json({ status: 'success', data: job });
}));

// ?format=excel: only the Excel workbook (every table as a sheet), read out of the archive; otherwise the ZIP.
router.get('/:id/download', handle(async (req, res) => {
    const format = req.query.format === 'excel' ? 'excel' : 'zip';
    const result = await jobsFor(req).download({ schoolId: req.schoolId, admin: { id: req.auth.legacyId }, id: req.params.id, format });
    if (result.data) {
        return res.attachment(result.fileName).type(result.contentType).send(result.data);
    }
    const { file, fileName, contentType } = result;
    res.download(file, fileName, { dotfiles: 'deny', headers: { 'Content-Type': contentType } }, err => {
        if (err && !res.headersSent) res.status(404).json({ status: 'error', message: 'This archive is no longer available.' });
    });
}));

module.exports = router;
