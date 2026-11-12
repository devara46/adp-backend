-- Replaces the single documents.link column with an admin-configurable, per-project set
-- of link fields (project_link_fields) and the actual values (document_links). Run this
-- once against an existing doc_admin database.
USE doc_admin;

CREATE TABLE IF NOT EXISTS project_link_fields (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  label VARCHAR(100) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS document_links (
  id INT AUTO_INCREMENT PRIMARY KEY,
  document_id INT NOT NULL,
  field_id INT NOT NULL,
  url VARCHAR(500) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_document_field (document_id, field_id),
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
  FOREIGN KEY (field_id) REFERENCES project_link_fields(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- For every project that has at least one document with an existing single `link`
-- value, create a default "Link" field and carry those values over.
INSERT INTO project_link_fields (project_id, label, position)
SELECT DISTINCT project_id, 'Link', 0
FROM documents
WHERE link IS NOT NULL AND link <> '';

INSERT INTO document_links (document_id, field_id, url)
SELECT d.id, lf.id, d.link
FROM documents d
JOIN project_link_fields lf ON lf.project_id = d.project_id AND lf.label = 'Link'
WHERE d.link IS NOT NULL AND d.link <> '';

ALTER TABLE documents DROP COLUMN link;
