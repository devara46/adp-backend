-- Adds operators.external_id and an operator<->project link table, so an operator can
-- belong to multiple projects and each project's "Assign to" dropdown only offers
-- operators linked to it. Run this once against an existing doc_admin database.
USE doc_admin;

ALTER TABLE operators
  ADD COLUMN external_id VARCHAR(100) NULL AFTER id;

CREATE TABLE IF NOT EXISTS operator_projects (
  operator_id INT NOT NULL,
  project_id INT NOT NULL,
  PRIMARY KEY (operator_id, project_id),
  FOREIGN KEY (operator_id) REFERENCES operators(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Preserve current dropdown visibility: link every operator to every project where they
-- already have at least one assignment, so existing data doesn't suddenly disappear from
-- the "Assign to" list once it becomes project-scoped.
INSERT IGNORE INTO operator_projects (operator_id, project_id)
SELECT DISTINCT assigned_to_operator_id, project_id
FROM documents
WHERE assigned_to_operator_id IS NOT NULL;
