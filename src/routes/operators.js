const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { parse: parseCsv } = require('csv-parse/sync');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname);
    cb(ok ? null : new Error('Only .xlsx, .xls or .csv files are allowed'), ok);
  },
});

// --- import helpers ---------------------------------------------------------

const HEADER_ALIASES = {
  external_id: ['operator id', 'id', 'external_id', 'external id', 'kode'],
  full_name: ['full name', 'full_name', 'name', 'nama', 'operator', 'operator name'],
  notes: ['notes', 'note', 'remarks', 'catatan'],
  projects: ['project', 'projects', 'project code', 'proyek'],
};

function normalizeHeader(h) {
  return String(h || '').trim().toLowerCase();
}

function buildColumnMap(headerRow) {
  const map = {};
  headerRow.forEach((raw, idx) => {
    const h = normalizeHeader(raw);
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(h) && map[field] === undefined) map[field] = idx;
    }
  });
  return map;
}

// Each row may list more than one project (comma/semicolon separated project codes),
// since one operator can belong to multiple projects.
async function parseOperatorRows(buffer, filename) {
  const isCsv = /\.csv$/i.test(filename);
  let rows = [];

  if (isCsv) {
    rows = parseCsv(buffer.toString('utf8'), { skip_empty_lines: true });
  } else {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    workbook.worksheets[0].eachRow({ includeEmpty: false }, (row) => {
      rows.push(row.values.slice(1).map((c) => (c && c.text ? c.text : c)));
    });
  }

  if (rows.length === 0) return [];

  const colMap = buildColumnMap(rows[0]);
  if (colMap.full_name === undefined) {
    throw new Error('Could not find a "Full Name" column');
  }

  const dataRows = rows.slice(1).filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ''));

  return dataRows
    .map((r) => ({
      external_id: colMap.external_id !== undefined ? String(r[colMap.external_id] ?? '').trim() || null : null,
      full_name: String(r[colMap.full_name] ?? '').trim(),
      notes: colMap.notes !== undefined ? String(r[colMap.notes] ?? '').trim() || null : null,
      projectCodes:
        colMap.projects !== undefined
          ? String(r[colMap.projects] ?? '')
              .split(/[,;]/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
    }))
    .filter((r) => r.full_name);
}

// --- list / template ---------------------------------------------------------

// With ?project_id=, only operators linked to that project are returned (and always
// active) — this is what feeds a project's "Assign to" dropdown. Without it, every
// operator is returned (global roster management).
router.get('/', requireAuth, async (req, res) => {
  if (req.query.project_id) {
    const [rows] = await pool.query(
      `SELECT o.id, o.external_id, o.full_name, o.notes
       FROM operators o
       JOIN operator_projects op ON op.operator_id = o.id
       WHERE op.project_id = ? AND o.active = 1
       ORDER BY o.full_name`,
      [req.query.project_id]
    );
    return res.json(rows);
  }

  const includeInactive = req.query.all === '1' && req.user.role === 'admin';
  const [rows] = await pool.query(
    `SELECT id, external_id, full_name, notes, active, created_at FROM operators
     ${includeInactive ? '' : 'WHERE active = 1'}
     ORDER BY full_name`
  );
  res.json(rows);
});

router.get('/template', requireAuth, requireAdmin, async (req, res) => {
  const headers = ['Operator ID', 'Full Name', 'Notes', 'Project'];

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Operators');
  sheet.addRow(headers);
  sheet.getRow(1).font = { bold: true };
  sheet.columns = headers.map((h) => ({ width: Math.max(h.length + 4, 16) }));

  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="operators-import-template.xlsx"');
  res.send(Buffer.from(buffer));
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { external_id, full_name, notes } = req.body || {};
  if (!full_name) {
    return res.status(400).json({ error: 'full_name is required' });
  }

  const [result] = await pool.query(
    'INSERT INTO operators (external_id, full_name, notes, created_by) VALUES (?, ?, ?, ?)',
    [external_id || null, full_name, notes || null, req.user.id]
  );

  res.status(201).json({ id: result.insertId, external_id: external_id || null, full_name, notes: notes || null, active: 1 });
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { external_id, full_name, notes, active } = req.body || {};
  await pool.query(
    `UPDATE operators SET
       full_name = COALESCE(?, full_name),
       notes = COALESCE(?, notes),
       active = COALESCE(?, active),
       external_id = COALESCE(?, external_id)
     WHERE id = ?`,
    [full_name || null, notes ?? null, active === undefined ? null : (active ? 1 : 0), external_id ?? null, req.params.id]
  );
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM operators WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

// --- project links -----------------------------------------------------------

router.get('/:id/projects', requireAuth, requireAdmin, async (req, res) => {
  const [rows] = await pool.query(
    `SELECT p.id, p.name, p.code FROM operator_projects op
     JOIN projects p ON p.id = op.project_id
     WHERE op.operator_id = ?
     ORDER BY p.name`,
    [req.params.id]
  );
  res.json(rows);
});

router.put('/:id/projects', requireAuth, requireAdmin, async (req, res) => {
  const { projectIds } = req.body || {};
  if (!Array.isArray(projectIds)) {
    return res.status(400).json({ error: 'projectIds must be an array' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM operator_projects WHERE operator_id = ?', [req.params.id]);
    for (const projectId of projectIds) {
      await conn.query('INSERT INTO operator_projects (operator_id, project_id) VALUES (?, ?)', [
        req.params.id,
        projectId,
      ]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  res.json({ ok: true });
});

// --- import --------------------------------------------------------------------

// Upserts operators (matched by Operator ID when given, else by exact full name) and
// links each to the project(s) named in its "Project" column. Doesn't touch existing
// project links for operators not mentioned in the file.
router.post('/import', requireAuth, requireAdmin, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });

  let records;
  try {
    records = await parseOperatorRows(req.file.buffer, req.file.originalname);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (records.length === 0) {
    return res.status(400).json({ error: 'No data rows found in the file' });
  }

  const [existingOperators] = await pool.query('SELECT id, external_id, full_name FROM operators');
  const byExternalId = new Map(existingOperators.filter((o) => o.external_id).map((o) => [o.external_id, o.id]));
  const byName = new Map(existingOperators.map((o) => [normalizeHeader(o.full_name), o.id]));
  const nameById = new Map(existingOperators.map((o) => [o.id, o.full_name]));

  const [projects] = await pool.query('SELECT id, code FROM projects');
  const projectByCode = new Map(projects.map((p) => [normalizeHeader(p.code), p.id]));

  const errors = [];
  let created = 0;
  let updated = 0;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      let operatorId = r.external_id ? byExternalId.get(r.external_id) : byName.get(normalizeHeader(r.full_name));

      if (operatorId) {
        // Same Operator ID but a different name is a conflict, not a rename — skip the
        // whole row (no field or project-link changes) rather than guessing which name
        // is right.
        if (r.external_id && normalizeHeader(nameById.get(operatorId)) !== normalizeHeader(r.full_name)) {
          errors.push(
            `Row ${i + 2}: Operator ID "${r.external_id}" already belongs to "${nameById.get(operatorId)}", not "${r.full_name}" — row skipped.`
          );
          continue;
        }
        await conn.query('UPDATE operators SET notes = COALESCE(?, notes), external_id = COALESCE(?, external_id) WHERE id = ?', [
          r.notes,
          r.external_id,
          operatorId,
        ]);
        updated += 1;
      } else {
        const [result] = await conn.query(
          'INSERT INTO operators (external_id, full_name, notes, created_by) VALUES (?, ?, ?, ?)',
          [r.external_id, r.full_name, r.notes, req.user.id]
        );
        operatorId = result.insertId;
        if (r.external_id) byExternalId.set(r.external_id, operatorId);
        byName.set(normalizeHeader(r.full_name), operatorId);
        nameById.set(operatorId, r.full_name);
        created += 1;
      }

      for (const code of r.projectCodes) {
        const projectId = projectByCode.get(normalizeHeader(code));
        if (!projectId) {
          errors.push(`Row ${i + 2}: project "${code}" doesn't match any existing project code — skipped.`);
          continue;
        }
        await conn.query('INSERT IGNORE INTO operator_projects (operator_id, project_id) VALUES (?, ?)', [
          operatorId,
          projectId,
        ]);
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  res.status(201).json({ created, updated, errors });
});

module.exports = router;
