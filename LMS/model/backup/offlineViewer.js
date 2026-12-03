// "START HERE.html" in a school export: one self-contained page (model/backup/offlineViewer.html) with the school's
// spreadsheets built in, readable in any browser without internet or KodoSchool, in English and French.
//
// A browser opening a file from disk will not let the page load other data files, so the data is placed inside the
// page, in a <script type="application/json"> element the page reads as text (it is never run). Every "<" is
// written as < so no value, such as a pupil named "</script>", can end that element early.
const fs = require('node:fs');
const path = require('node:path');

const TEMPLATE = path.join(__dirname, 'offlineViewer.html');
const PLACEHOLDER = '__KODOSCHOOL_DATA__';

function embed(data) {
    return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// school: { name, code, educationSystem, timeZone }; generatedAtLocal: date and time as shown to people;
// sheets: [{ name, file, header, rows }]; photos: { matricule: 'files/<name>' } for photos inside the archive.
function buildViewer({ school, generatedAtLocal, sheets, photos = {} }) {
    const template = fs.readFileSync(TEMPLATE, 'utf8');
    const parts = template.split(PLACEHOLDER);
    if (parts.length !== 2) throw new Error('The offline viewer template must contain the data placeholder exactly once');
    const data = {
        school: { name: school.name, code: school.code, educationSystem: school.educationSystem || null, timeZone: school.timeZone },
        generatedAtLocal,
        sheets: sheets.map(s => ({ name: s.name, file: s.file, header: s.header, rows: s.rows })),
        photos,
    };
    return parts[0] + embed(data) + parts[1];
}

module.exports = { buildViewer, embed };
