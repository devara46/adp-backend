-- Adds a "link" field to documents (URL to the actual document file, e.g. a scan or
-- Drive/SharePoint link). Run this once against an existing doc_admin database.
USE doc_admin;

ALTER TABLE documents
  ADD COLUMN link VARCHAR(500) NULL AFTER eligible;
