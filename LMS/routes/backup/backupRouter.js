// School data backups (model/backup/exportJobs.js). School administrators only.
//   GET  /api/v1/backups                 the school's exports (who, when, state, downloads) and the last download
//   POST /api/v1/backups                 { accountPassword, zipPassword? } prepares a new export (202)
//   GET  /api/v1/backups/:id/download    the archive, while it is available (24 hours)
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
        if (err.number === 208) { // the table is missing: migration 027 not applied yet
            return res.status(503).json({ status: 'error', message: 'Backups need the database update 027_school_exports. Ask the person who maintains the server to apply it.' });
        }
        next(err);
    }
};

router.use(isLogin, administratorOnly, (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

router.get('/', handle(async (req, res) => {
    res.json({ status: 'success', data: await jobsFor(req).history(req.schoolId) });
}));

router.post('/', handle(async (req, res) => {
    const { accountPassword, zipPassword } = req.body || {};
    const job = await jobsFor(req).request({ schoolId: req.schoolId, admin: { id: req.auth.legacyId }, accountPassword, zipPassword, ip: req.ip });
    res.status(202).json({ status: 'success', data: job });
}));

router.get('/:id/download', handle(async (req, res) => {
    const { file, fileName } = await jobsFor(req).download({ schoolId: req.schoolId, admin: { id: req.auth.legacyId }, id: req.params.id });
    res.download(file, fileName, { dotfiles: 'deny', headers: { 'Content-Type': 'application/zip' } }, err => {
        if (err && !res.headersSent) res.status(404).json({ status: 'error', message: 'This archive is no longer available.' });
    });
}));

module.exports = router;
