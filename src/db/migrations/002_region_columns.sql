-- Replaces the generic document fields (doc_number, doc_date, subject, sender, category)
-- with the region/eligibility fields the document list is actually tracking: region_id,
-- region, nama_kk (head-of-household name) and an eligible boolean flag. Run this once
-- against an existing doc_admin database that predates this change.
USE doc_admin;

ALTER TABLE documents
  ADD COLUMN region_id VARCHAR(50) NULL AFTER project_id,
  ADD COLUMN region VARCHAR(150) NULL AFTER region_id,
  ADD COLUMN nama_kk VARCHAR(255) NULL AFTER region,
  ADD COLUMN eligible TINYINT(1) NOT NULL DEFAULT 0 AFTER nama_kk;

-- Best-effort carry-over so existing rows aren't left completely blank:
-- old "subject" often held a free-text description, which is the closest match to nama_kk.
UPDATE documents SET nama_kk = subject WHERE subject IS NOT NULL;

ALTER TABLE documents
  DROP COLUMN doc_number,
  DROP COLUMN doc_date,
  DROP COLUMN subject,
  DROP COLUMN sender,
  DROP COLUMN category;
