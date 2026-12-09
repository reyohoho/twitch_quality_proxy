'use strict';
const mysql = require('mysql2/promise');
const fs = require('node:fs');
const { join } = require('node:path');

function createStore(env = process.env) {
  for (const name of ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) if (!env[name]) throw new Error(`${name} is required`);
  const pool = mysql.createPool({
    host: env.DB_HOST, port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    connectionLimit: 4, connectTimeout: 2000, waitForConnections: true, queueLimit: 32,
    enableKeepAlive: true, charset: 'utf8mb4',
    ssl: env.DB_TLS === 'true' ? { rejectUnauthorized: true, ...(env.DB_CA_FILE ? { ca: fs.readFileSync(env.DB_CA_FILE) } : {}) } : undefined
  });
  return {
    async initialize() { await pool.query(fs.readFileSync(join(__dirname, 'schema.sql'), 'utf8')); },
    async ping() { await pool.query({ sql: 'SELECT 1', timeout: 2000 }); },
    async insert(record) {
      const r = JSON.parse(record.payload);
      try {
        await pool.execute({ sql: `INSERT INTO rte_diagnostic_reports
          (id, installation_id, session_id, version, platform, reason, created_at, received_at, payload, payload_hash, payload_bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, timeout: 2500 },
        [r.id, r.installationId, r.sessionId, r.version, r.platform, r.reason, r.createdAt, record.receivedAt, record.payload, record.hash, Buffer.byteLength(record.payload)]);
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        const [rows] = await pool.execute({ sql: 'SELECT payload_hash FROM rte_diagnostic_reports WHERE id = ?', timeout: 2000 }, [r.id]);
        if (rows[0]?.payload_hash !== record.hash) throw Object.assign(new Error('Report ID conflict'), { status: 409 });
      }
    },
    async cleanup(cutoff) {
      // Bounded indexed deletes; each replica may safely run this on the shared table.
      await pool.execute({ sql: 'DELETE FROM rte_diagnostic_reports WHERE received_at < ? ORDER BY received_at LIMIT 2000', timeout: 5000 }, [cutoff]);
    },
    close() { return pool.end(); }
  };
}
module.exports = { createStore };
