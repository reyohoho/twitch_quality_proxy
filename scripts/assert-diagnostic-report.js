const assert = require('node:assert/strict');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

module.exports = function assertDiagnosticReport(report) {
    assert.deepEqual(Object.keys(report).sort(), [
        'schema', 'id', 'installationId', 'sessionId', 'createdAt', 'version',
        'platform', 'reason', 'context', 'events'
    ].sort());
    assert.equal(report.schema, 1);
    for (const key of ['id', 'installationId', 'sessionId']) assert.match(report[key], uuid);
    assert(Number.isSafeInteger(report.createdAt) && report.createdAt >= 0 && report.createdAt <= Date.now() + 300000);
    for (const key of ['version', 'reason']) {
        assert(typeof report[key] === 'string' && report[key].length > 0 && report[key].length <= 40);
    }
    assert(['chromium', 'firefox', 'userscript', 'background'].includes(report.platform));
    assert(report.context !== null && typeof report.context === 'object' && !Array.isArray(report.context));
    assert(Array.isArray(report.events) && report.events.length <= 128);

    let nodes = 0;
    function bounded(value, depth) {
        assert(++nodes <= 4096 && depth <= 8, 'JSON bounds exceeded');
        if (typeof value === 'string') assert(value.length <= 4096);
        if (typeof value === 'number') assert(Number.isFinite(value));
        if (value && typeof value === 'object') {
            const keys = Object.keys(value);
            assert(keys.length <= (Array.isArray(value) ? 256 : 128));
            for (const key of keys) {
                assert(key.length <= 120);
                bounded(value[key], depth + 1);
            }
        }
    }
    bounded(report.context, 0);
    for (const event of report.events) {
        assert.deepEqual(Object.keys(event).sort(), ['at', 'source', 'type', 'data'].sort());
        assert(Number.isSafeInteger(event.at) && event.at >= 0 && event.at <= Date.now() + 300000);
        assert(typeof event.source === 'string' && event.source.length > 0 && event.source.length <= 40);
        assert(typeof event.type === 'string' && event.type.length > 0 && event.type.length <= 60);
        bounded(event.data, 0);
    }
};
