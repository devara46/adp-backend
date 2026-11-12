-- Introduces a separate "operators" roster (people documents are assigned to) that is
-- distinct from "users" (people who log in and run the app). Run this once against an
-- existing doc_admin database that was created before this change.
USE doc_admin;

CREATE TABLE IF NOT EXISTS operators (
  id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(150) NOT NULL,
  notes VARCHAR(255),
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- Carry over anyone documents are currently assigned to as a starting operator roster,
-- so existing assignments can be remapped instead of silently cleared.
INSERT INTO operators (id, full_name, created_at)
SELECT u.id, u.full_name, u.created_at
FROM users u
WHERE u.id IN (SELECT DISTINCT assigned_to FROM documents WHERE assigned_to IS NOT NULL)
ON DUPLICATE KEY UPDATE full_name = VALUES(full_name);

-- Drop whatever the old "assigned_to -> users" foreign key happens to be named
-- (MySQL auto-names these, so the name varies by how the table was created).
SET @fk_name = (
  SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documents'
    AND COLUMN_NAME = 'assigned_to' AND REFERENCED_TABLE_NAME = 'users'
  LIMIT 1
);
SET @drop_fk_sql = CONCAT('ALTER TABLE documents DROP FOREIGN KEY ', @fk_name);
PREPARE stmt FROM @drop_fk_sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

ALTER TABLE documents
  CHANGE COLUMN assigned_to assigned_to_operator_id INT NULL;

ALTER TABLE documents
  ADD CONSTRAINT documents_assigned_to_operator_fk
  FOREIGN KEY (assigned_to_operator_id) REFERENCES operators(id) ON DELETE SET NULL;
