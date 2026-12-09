'use strict';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const date = value => Number.isSafeInteger(value) && value >= 0 && value <= Date.now() + 300000;
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function validate(report) {
  if (!exactKeys(report, ['schema', 'id', 'installationId', 'sessionId', 'createdAt', 'version', 'platform', 'reason', 'context', 'events']) ||
      report.schema !== 1 || !['id', 'installationId', 'sessionId'].every(key => typeof report[key] === 'string' && uuid.test(report[key])) ||
      !date(report.createdAt) || !text(report.version, 40) || !text(report.reason, 40) ||
      !['chromium', 'firefox', 'userscript', 'background'].includes(report.platform) || !object(report.context) ||
      !Array.isArray(report.events) || report.events.length > 128) throw fail(400, 'Invalid report');
  let nodes = 0;
  function bounded(value, depth) {
    if (++nodes > 4096 || depth > 8) throw fail(400, 'JSON bounds exceeded');
    if (typeof value === 'string' && value.length > 4096) throw fail(400, 'JSON string too long');
    if (typeof value === 'number' && !Number.isFinite(value)) throw fail(400, 'Invalid number');
    if (value && typeof value === 'object') {
      const keys = Object.keys(value);
      if (keys.length > (Array.isArray(value) ? 256 : 128)) throw fail(400, 'Too many JSON entries');
      for (const key of keys) {
        if (key.length > 120) throw fail(400, 'JSON key too long');
        bounded(value[key], depth + 1);
      }
    }
  }
  bounded(report.context, 0);
  for (const event of report.events) {
    if (!exactKeys(event, ['at', 'source', 'type', 'data']) || !date(event.at) || !text(event.source, 40) || !text(event.type, 60)) throw fail(400, 'Invalid event');
    bounded(event.data, 0);
  }
  for (const key of ['id', 'installationId', 'sessionId']) report[key] = report[key].toLowerCase();
  return canonical(report);
}

module.exports = { validate };
