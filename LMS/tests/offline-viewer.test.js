// START HERE.html in school exports (model/backup/offlineViewer.js): data embedded safely, script valid, every
// sheet and column translated into French. (Rendering was checked in a browser, including hostile data.)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildViewer, embed } = require('../model/backup/offlineViewer');
const { SHEETS } = require('../model/backup/exportCatalog');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '../model/backup/offlineViewer.html'), 'utf8');
const OPEN = '<script type="application/json" id="kodo-data">';
const dataOf = html => html.split(OPEN)[1].split('</script>')[0];

test('the data block can never be ended early by a value, and reads back exactly', () => {
    const hostile = { name: '</script><script>alert(1)</script>', note: '<!-- <img src=x onerror=alert(1)>', sep: 'a' + String.fromCharCode(0x2028) + 'b' };
    const text = embed(hostile);
    assert.ok(!text.includes('<'), 'no raw "<" in the embedded data');
    assert.ok(!text.includes(String.fromCharCode(0x2028)), 'no raw line separator');
    assert.deepEqual(JSON.parse(text), hostile);

    const html = buildViewer({
        school: { name: hostile.name, code: 'X', timeZone: 'Africa/Douala' }, generatedAtLocal: '2026-12-03 10:00',
        sheets: [{ name: 'Students', file: 'students.csv', header: ['Matricule', 'Last name'], rows: [['S1', hostile.name]] }],
        photos: { S1: 'files/p.jpg' },
    });
    assert.equal(html.split(OPEN).length, 2, 'one data block');
    const data = JSON.parse(dataOf(html));
    assert.equal(data.school.name, hostile.name);
    assert.deepEqual(data.sheets[0].rows, [['S1', hostile.name]]);
    assert.equal(data.photos.S1, 'files/p.jpg');
    assert.equal((html.match(/<\/script>/g) || []).length, 2, 'only the two real script ends');
});

test('the viewer is self-contained and its script is valid JavaScript', () => {
    assert.equal(TEMPLATE.split('__KODOSCHOOL_DATA__').length, 2, 'placeholder exactly once');
    assert.doesNotMatch(TEMPLATE, /<(script|link|img|iframe)[^>]+(src|href)=["']?https?:/i, 'nothing loaded from the internet');
    const script = TEMPLATE.split('<script>')[1].split('</script>')[0];
    assert.doesNotThrow(() => new Function(script));
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/, 'text is never parsed as HTML');
});

test('every sheet name and column has a French label in the viewer', () => {
    const missing = [];
    for (const sheet of SHEETS) {
        for (const word of [sheet.name, ...sheet.header]) if (!TEMPLATE.includes(`'${word}':`)) missing.push(word);
    }
    assert.deepEqual([...new Set(missing)], []);
});
