CREATE TABLE IF NOT EXISTS rte_diagnostic_reports (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  installation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version VARCHAR(40) NOT NULL,
  platform VARCHAR(16) NOT NULL,
  reason VARCHAR(40) NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  received_at BIGINT UNSIGNED NOT NULL,
  payload MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  payload_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_bytes INT UNSIGNED NOT NULL,
  INDEX diagnostics_received (received_at, id),
  INDEX diagnostics_installation (installation_id, received_at),
  INDEX diagnostics_session (session_id, received_at),
  INDEX diagnostics_version (version, received_at),
  CONSTRAINT diagnostics_valid_json CHECK (JSON_VALID(payload))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
