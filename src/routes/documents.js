const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { parse: parseCsv } = require('csv-parse/sync');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireProjectAccess } = require('../middleware/projectAccess');

const router = express.Router({ mergeParams: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname);
    cb(ok ? null : new Error('Only .xlsx, .xls or .csv files are allowed'), ok);
  },
});

// --- helpers -----------------------------------------------------------

const HEADER_ALIASES = {
  external_id: ['id', 'external_id', 'external id', 'document id', 'kode', 'nomor induk'],
  region_id: ['region_id', 'region id', 'id wilayah', 'kode wilayah', 'kode_wilayah', 'region code'],
  region: ['region', 'wilayah', 'kecamatan', 'desa', 'area'],
  nama_kk: ['nama_kk', 'nama kk', 'kepala keluarga', 'nama kepala keluarga', 'name'],
  eligible: ['eligible', 'eligibility', 'layak', 'status layak', 'kelayakan'],
  operator: ['operator', 'assigned to', 'ditugaskan', 'petugas', 'pic'],
  received: ['received', 'diterima', 'status diterima'],
  finished: ['finished', 'selesai', 'done', 'completed'],
  notes: ['notes', 'note', 'remarks', 'catatan'],
};

const CORE_TRUE_VALUES = ['1', 'true', 'yes', 'y', 'ya'];
const ELIGIBLE_TRUE_VALUES = new Set([...CORE_TRUE_VALUES, 'eligible', 'layak']);
const RECEIVED_TRUE_VALUES = new Set([...CORE_TRUE_VALUES, 'received', 'diterima']);
const FINISHED_TRUE_VALUES = new Set([...CORE_TRUE_VALUES, 'finished', 'selesai', 'done', 'completed']);

function normalizeHeader(h) {
  return String(h || '').trim().toLowerCase();
}

function buildColumnMap(headerRow) {
  const map = {}; // field -> column index
  headerRow.forEach((raw, idx) => {
    const h = normalizeHeader(raw);
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(h) && map[field] === undefined) {
        map[field] = idx;
      }
    }
  });
  return map;
}

function parseBoolean(value, trueValues) {
  const s = String(value ?? '').trim().toLowerCase();
  return trueValues.has(s);
}

// linkFields: the project's configured link slots ([{id, label}]) — a header that
// exactly matches a field's label (case-insensitive) is imported into that slot.
// operators: the global operator roster ([{id, full_name}]) — an "Operator" column value
// matching one by name (case-insensitive) assigns that document on import, for restoring
// a backup where documents already had a known assignment.
async function parseWorkbookRows(buffer, filename, linkFields, operators) {
  const isCsv = /\.csv$/i.test(filename);
  let rows = [];

  if (isCsv) {
    const text = buffer.toString('utf8');
    rows = parseCsv(text, { skip_empty_lines: true });
  } else {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      rows.push(row.values.slice(1).map((c) => (c && c.text ? c.text : c)));
    });
  }

  if (rows.length === 0) return { records: [], presentFields: {} };

  const colMap = buildColumnMap(rows[0]);
  if (colMap.region === undefined && colMap.nama_kk === undefined) {
    throw new Error(
      'Could not find recognizable column headers (expected something like "Region ID", "Region", "Nama KK", "Eligible")'
    );
  }

  const linkColumnByField = {}; // field_id -> column index
  rows[0].forEach((raw, idx) => {
    const h = normalizeHeader(raw);
    const field = linkFields.find((f) => normalizeHeader(f.label) === h);
    if (field) linkColumnByField[field.id] = idx;
  });

  const operatorByName = new Map(operators.map((o) => [normalizeHeader(o.full_name), o.id]));
  const dataRows = rows.slice(1).filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ''));

  const records = dataRows.map((r) => {
    const operatorRaw = colMap.operator !== undefined ? String(r[colMap.operator] ?? '').trim() : '';
    return {
      external_id: colMap.external_id !== undefined ? String(r[colMap.external_id] ?? '').trim() || null : null,
      region_id: colMap.region_id !== undefined ? String(r[colMap.region_id] ?? '').trim() || null : null,
      region: colMap.region !== undefined ? String(r[colMap.region] ?? '').trim() || null : null,
      nama_kk: colMap.nama_kk !== undefined ? String(r[colMap.nama_kk] ?? '').trim() || null : null,
      eligible: colMap.eligible !== undefined ? parseBoolean(r[colMap.eligible], ELIGIBLE_TRUE_VALUES) : false,
      receivedFlag: colMap.received !== undefined ? parseBoolean(r[colMap.received], RECEIVED_TRUE_VALUES) : false,
      finishedFlag: colMap.finished !== undefined ? parseBoolean(r[colMap.finished], FINISHED_TRUE_VALUES) : false,
      notes: colMap.notes !== undefined ? String(r[colMap.notes] ?? '').trim() || null : null,
      operatorRaw,
      operatorId: operatorRaw ? operatorByName.get(normalizeHeader(operatorRaw)) || null : null,
      links: Object.entries(linkColumnByField)
        .map(([fieldId, idx]) => ({ field_id: Number(fieldId), url: String(r[idx] ?? '').trim() }))
        .filter((l) => l.url),
    };
  });

  // Which optional fields actually had a column in this file — used by the caller to
  // decide which overwrite toggles make sense to offer when resolving duplicate IDs.
  const presentFields = {
    region_id: colMap.region_id !== undefined,
    region: colMap.region !== undefined,
    nama_kk: colMap.nama_kk !== undefined,
    eligible: colMap.eligible !== undefined,
    notes: colMap.notes !== undefined,
    operator: colMap.operator !== undefined,
    received: colMap.received !== undefined,
    finished: colMap.finished !== undefined,
    linkFieldIds: Object.keys(linkColumnByField).map(Number),
  };

  return { records, presentFields };
}

// Attaches a `links` array (field_id, label, url) to each document row, grouped from a
// single bulk query rather than one query per row.
async function attachLinks(rows) {
  if (rows.length === 0) return rows;

  const [linkRows] = await pool.query(
    `SELECT dl.document_id, dl.field_id, dl.url, lf.label, lf.position
     FROM document_links dl
     JOIN project_link_fields lf ON lf.id = dl.field_id
     WHERE dl.document_id IN (?)
     ORDER BY lf.position, lf.id`,
    [rows.map((r) => r.id)]
  );

  const byDoc = {};
  linkRows.forEach((l) => {
    (byDoc[l.document_id] = byDoc[l.document_id] || []).push({
      field_id: l.field_id,
      label: l.label,
      url: l.url,
    });
  });

  return rows.map((r) => ({ ...r, links: byDoc[r.id] || [] }));
}

async function logAction(documentId, userId, action, fromStatus, toStatus, notes) {
  await pool.query(
    'INSERT INTO document_logs (document_id, user_id, action, from_status, to_status, notes) VALUES (?, ?, ?, ?, ?, ?)',
    [documentId, userId, action, fromStatus || null, toStatus || null, notes || null]
  );
}

router.use(requireAuth, requireProjectAccess);

// --- list / detail -------------------------------------------------------

router.get('/', async (req, res) => {
  const projectId = req.params.projectId;
  const { status, assigned_to, eligible, search, page = 1, pageSize = 50 } = req.query;

  const where = ['d.project_id = ?'];
  const params = [projectId];

  if (status) {
    where.push('d.status = ?');
    params.push(status);
  }
  if (assigned_to) {
    where.push('d.assigned_to_operator_id = ?');
    params.push(assigned_to);
  }
  if (eligible === '1' || eligible === '0') {
    where.push('d.eligible = ?');
    params.push(eligible === '1' ? 1 : 0);
  }
  if (search) {
    where.push('(d.region_id LIKE ? OR d.region LIKE ? OR d.nama_kk LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const limit = Math.min(Number(pageSize) || 50, 200);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const [countRows] = await pool.query(`SELECT COUNT(*) AS total FROM documents d WHERE ${where.join(' AND ')}`, params);

  const [rows] = await pool.query(
    `
    SELECT d.*,
      ru.full_name AS received_by_name,
      ao.full_name AS assigned_to_name,
      fu.full_name AS finished_by_name
    FROM documents d
    LEFT JOIN users ru ON ru.id = d.received_by
    LEFT JOIN operators ao ON ao.id = d.assigned_to_operator_id
    LEFT JOIN users fu ON fu.id = d.finished_by
    WHERE ${where.join(' AND ')}
    ORDER BY d.created_at DESC
    LIMIT ? OFFSET ?
    `,
    [...params, limit, offset]
  );

  const rowsWithLinks = await attachLinks(rows);
  res.json({ rows: rowsWithLinks, total: countRows[0].total, page: Number(page), pageSize: limit });
});

// Must come before GET /:id so "stats" isn't parsed as a document id.
router.get('/stats', async (req, res) => {
  const projectId = req.params.projectId;

  const [statusRows] = await pool.query(
    'SELECT status, COUNT(*) AS count FROM documents WHERE project_id = ? GROUP BY status',
    [projectId]
  );
  const [eligibleRows] = await pool.query(
    'SELECT eligible, COUNT(*) AS count FROM documents WHERE project_id = ? GROUP BY eligible',
    [projectId]
  );
  const [operatorRows] = await pool.query(
    `SELECT o.id, o.full_name, COUNT(*) AS count
     FROM documents d JOIN operators o ON o.id = d.assigned_to_operator_id
     WHERE d.project_id = ? GROUP BY o.id, o.full_name ORDER BY count DESC`,
    [projectId]
  );
  const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM documents WHERE project_id = ?', [projectId]);
  const [recentLogs] = await pool.query(
    `SELECT l.id, l.action, l.notes, l.created_at, u.full_name AS user_name, d.nama_kk, d.region
     FROM document_logs l
     JOIN documents d ON d.id = l.document_id
     LEFT JOIN users u ON u.id = l.user_id
     WHERE d.project_id = ?
     ORDER BY l.created_at DESC
     LIMIT 10`,
    [projectId]
  );

  // Cumulative: each later stage counts toward every earlier one too (assigned implies
  // already received, finished implies already assigned and received). "imported" (shown
  // as "Not received") is the one exception, since it's "hasn't reached the next stage yet".
  const exclusiveByStatus = { imported: 0, received: 0, assigned: 0, finished: 0 };
  statusRows.forEach((r) => { exclusiveByStatus[r.status] = r.count; });
  const byStatus = {
    imported: exclusiveByStatus.imported,
    received: exclusiveByStatus.received + exclusiveByStatus.assigned + exclusiveByStatus.finished,
    assigned: exclusiveByStatus.assigned + exclusiveByStatus.finished,
    finished: exclusiveByStatus.finished,
  };

  const byEligibility = { eligible: 0, not_eligible: 0 };
  eligibleRows.forEach((r) => {
    if (r.eligible) byEligibility.eligible = r.count;
    else byEligibility.not_eligible = r.count;
  });

  res.json({ total, byStatus, byEligibility, byOperator: operatorRows, recentActivity: recentLogs });
});

// Region progress, drilled down by region_id prefix length. Region IDs are
// hierarchical codes (e.g. kecamatan/desa codes): grouping by the first 7 digits
// gives a coarse level, and the first 10 digits a finer level nested under it.
// No ?prefix -> level 1 (7-digit groups, or the full id if it's 7 digits or shorter).
// ?prefix=<7-digit group key> -> level 2 (10-digit groups within that prefix).
router.get('/region-stats', async (req, res) => {
  const projectId = req.params.projectId;
  const prefix = (req.query.prefix || '').trim();

  if (prefix && prefix.length > 7) {
    return res.status(400).json({ error: 'prefix must be a level-1 region key (7 characters or fewer)' });
  }

  const params = [projectId];
  let whereExtra = '';
  let keyExpr;
  let longerExpr;

  if (prefix) {
    whereExtra = ' AND ((LENGTH(region_id) > 7 AND LEFT(region_id, 7) = ?) OR (LENGTH(region_id) <= 7 AND region_id = ?))';
    params.push(prefix, prefix);
    keyExpr = 'CASE WHEN LENGTH(region_id) >= 10 THEN LEFT(region_id, 10) ELSE region_id END';
    longerExpr = 'FALSE'; // 10 digits is the finest level this app drills to
  } else {
    keyExpr = 'CASE WHEN LENGTH(region_id) > 7 THEN LEFT(region_id, 7) ELSE region_id END';
    longerExpr = 'LENGTH(region_id) > 7';
  }

  const [rows] = await pool.query(
    `SELECT ${keyExpr} AS region_key, region, status, eligible, (${longerExpr}) AS is_longer, COUNT(*) AS cnt
     FROM documents
     WHERE project_id = ? AND region_id IS NOT NULL AND region_id <> ''${whereExtra}
     GROUP BY region_key, region, status, eligible, is_longer`,
    params
  );

  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.region_key)) {
      groups.set(r.region_key, {
        key: r.region_key,
        total: 0,
        received: 0,
        assigned: 0,
        eligible: 0,
        finished: 0,
        hasChildren: false,
        regionCounts: new Map(),
      });
    }
    const g = groups.get(r.region_key);
    const cnt = Number(r.cnt);
    g.total += cnt;
    // Cumulative: each later stage counts toward every earlier one too (assigned implies
    // already received, finished implies already assigned and received).
    if (r.status === 'received' || r.status === 'assigned' || r.status === 'finished') g.received += cnt;
    if (r.status === 'assigned' || r.status === 'finished') g.assigned += cnt;
    if (r.status === 'finished') g.finished += cnt;
    if (r.eligible) g.eligible += cnt;
    if (r.is_longer) g.hasChildren = true;
    if (r.region) g.regionCounts.set(r.region, (g.regionCounts.get(r.region) || 0) + cnt);
  }

  const result = Array.from(groups.values())
    .map((g) => {
      let label = g.key;
      let best = null;
      for (const [name, cnt] of g.regionCounts) {
        if (!best || cnt > best.cnt) best = { name, cnt };
      }
      if (best) label = g.regionCounts.size > 1 ? `${best.name} (+${g.regionCounts.size - 1} more)` : best.name;
      return {
        key: g.key,
        label,
        total: g.total,
        received: g.received,
        assigned: g.assigned,
        eligible: g.eligible,
        finished: g.finished,
        hasChildren: g.hasChildren,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  res.json({ level: prefix ? 2 : 1, parent: prefix || null, groups: result });
});

// Downloadable .xlsx with the exact headers the importer expects, including one column
// per the project's currently-configured link fields — must come before GET /:id.
router.get('/template', async (req, res) => {
  const [project] = await pool.query('SELECT code FROM projects WHERE id = ?', [req.params.projectId]);
  const [linkFields] = await pool.query(
    'SELECT label FROM project_link_fields WHERE project_id = ? ORDER BY position, id',
    [req.params.projectId]
  );

  const headers = [
    'ID',
    'Region ID',
    'Region',
    'Nama KK',
    'Eligible',
    ...linkFields.map((f) => f.label),
    'Received',
    'Operator',
    'Finished',
    'Notes',
  ];

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Import');
  sheet.addRow(headers);
  sheet.getRow(1).font = { bold: true };
  sheet.columns = headers.map((h) => ({ width: Math.max(h.length + 4, 16) }));

  const buffer = await workbook.xlsx.writeBuffer();
  const safeCode = (project[0]?.code || 'project').replace(/[^a-z0-9_-]/gi, '_');
  const filename = `${safeCode}-import-template.xlsx`;

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(Buffer.from(buffer));
});

router.get('/:id', async (req, res) => {
  const [rows] = await pool.query(
    `SELECT d.*, ru.full_name AS received_by_name, ao.full_name AS assigned_to_name, fu.full_name AS finished_by_name
     FROM documents d
     LEFT JOIN users ru ON ru.id = d.received_by
     LEFT JOIN operators ao ON ao.id = d.assigned_to_operator_id
     LEFT JOIN users fu ON fu.id = d.finished_by
     WHERE d.id = ? AND d.project_id = ?`,
    [req.params.id, req.params.projectId]
  );
  if (!rows.length) return res.status(404).json({ error: 'Document not found' });

  const [logs] = await pool.query(
    `SELECT l.*, u.full_name AS user_name FROM document_logs l
     LEFT JOIN users u ON u.id = l.user_id
     WHERE l.document_id = ? ORDER BY l.created_at ASC`,
    [req.params.id]
  );

  const [withLinks] = await attachLinks([rows[0]]);
  res.json({ ...withLinks, logs });
});

// --- manual create (one-off, outside of import) ---------------------------

router.post('/', async (req, res) => {
  const { external_id, region_id, region, nama_kk, eligible, notes } = req.body || {};
  const [result] = await pool.query(
    `INSERT INTO documents (project_id, external_id, region_id, region, nama_kk, eligible, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [req.params.projectId, external_id || null, region_id || null, region || null, nama_kk || null, eligible ? 1 : 0, notes || null]
  );
  await logAction(result.insertId, req.user.id, 'created', null, 'imported', 'Added manually');
  res.status(201).json({ id: result.insertId });
});

// --- import ---------------------------------------------------------------

router.post('/import', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });

  const [linkFields] = await pool.query('SELECT id, label FROM project_link_fields WHERE project_id = ?', [
    req.params.projectId,
  ]);
  const [operators] = await pool.query('SELECT id, full_name FROM operators');

  let records, presentFields;
  try {
    ({ records, presentFields } = await parseWorkbookRows(req.file.buffer, req.file.originalname, linkFields, operators));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (records.length === 0) {
    return res.status(400).json({ error: 'No data rows found in the file' });
  }

  // Rows whose ID already belongs to a document in this project aren't inserted here —
  // they're returned as `duplicates` for the caller to resolve (pick which fields to
  // overwrite) via POST /import/apply-duplicates, instead of silently creating copies.
  const incomingIds = records.map((r) => r.external_id).filter(Boolean);
  let existingByExternalId = new Map();
  if (incomingIds.length > 0) {
    const [existingRows] = await pool.query(
      'SELECT id, external_id FROM documents WHERE project_id = ? AND external_id IN (?)',
      [req.params.projectId, incomingIds]
    );
    existingByExternalId = new Map(existingRows.map((d) => [d.external_id, d.id]));
  }

  const newRecords = [];
  const duplicates = [];
  records.forEach((r) => {
    const existingId = r.external_id ? existingByExternalId.get(r.external_id) : undefined;
    if (existingId) {
      duplicates.push({ documentId: existingId, external_id: r.external_id, incoming: r });
    } else {
      newRecords.push(r);
    }
  });

  const warnings = [];
  newRecords.forEach((r, idx) => {
    if (r.operatorRaw && !r.operatorId) {
      warnings.push(`Row ${idx + 2}: operator "${r.operatorRaw}" doesn't match any existing operator — left unassigned.`);
    }
    if (r.finishedFlag && !r.operatorId) {
      warnings.push(`Row ${idx + 2}: marked Finished but has no matching operator — imported without the Finished status.`);
    }
  });
  if (duplicates.length > 0) {
    warnings.push(
      `${duplicates.length} row(s) matched an existing ID and were not imported — resolve them below to update or skip.`
    );
  }

  if (newRecords.length === 0) {
    return res.status(201).json({ batchId: null, imported: 0, warnings, duplicates, presentFields });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [batchResult] = await conn.query(
      'INSERT INTO import_batches (project_id, filename, row_count, imported_by) VALUES (?, ?, ?, ?)',
      [req.params.projectId, req.file.originalname, newRecords.length, req.user.id]
    );
    const batchId = batchResult.insertId;

    for (const r of newRecords) {
      // A matched operator means this row is restoring an already-assigned (or finished)
      // document (e.g. from a backup), so received/assigned/finished are set together.
      // "Finished" without a matched operator is impossible in this app's workflow (you
      // can't finish an unassigned document), so it's downgraded to "assigned" or
      // "received"/"imported" and flagged above as a warning. A "Received" flag with no
      // operator just marks the document received, same as the "Received" project action.
      const assigned = Boolean(r.operatorId);
      const finished = assigned && r.finishedFlag;
      const received = assigned || r.receivedFlag;
      const status = finished ? 'finished' : assigned ? 'assigned' : received ? 'received' : 'imported';

      const [docResult] = await conn.query(
        `INSERT INTO documents
           (project_id, external_id, region_id, region, nama_kk, eligible, notes, import_batch_id,
            status, received_at, received_by, assigned_to_operator_id, assigned_at, assigned_by,
            finished_at, finished_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.params.projectId,
          r.external_id,
          r.region_id,
          r.region,
          r.nama_kk,
          r.eligible ? 1 : 0,
          r.notes,
          batchId,
          status,
          received ? new Date() : null,
          received ? req.user.id : null,
          assigned ? r.operatorId : null,
          assigned ? new Date() : null,
          assigned ? req.user.id : null,
          finished ? new Date() : null,
          finished ? req.user.id : null,
        ]
      );
      for (const l of r.links) {
        await conn.query('INSERT INTO document_links (document_id, field_id, url) VALUES (?, ?, ?)', [
          docResult.insertId,
          l.field_id,
          l.url,
        ]);
      }
      await conn.query(
        'INSERT INTO document_logs (document_id, user_id, action, to_status, notes) VALUES (?, ?, ?, ?, ?)',
        [docResult.insertId, req.user.id, 'imported', 'imported', `From file ${req.file.originalname}`]
      );
      if (received && !assigned) {
        await conn.query(
          'INSERT INTO document_logs (document_id, user_id, action, to_status, notes) VALUES (?, ?, ?, ?, ?)',
          [docResult.insertId, req.user.id, 'received', 'received', 'Set via import']
        );
      }
      if (assigned) {
        await conn.query(
          'INSERT INTO document_logs (document_id, user_id, action, to_status, notes) VALUES (?, ?, ?, ?, ?)',
          [docResult.insertId, req.user.id, 'assigned', 'assigned', `Set via import (operator: ${r.operatorRaw})`]
        );
      }
      if (finished) {
        await conn.query(
          'INSERT INTO document_logs (document_id, user_id, action, to_status, notes) VALUES (?, ?, ?, ?, ?)',
          [docResult.insertId, req.user.id, 'finished', 'finished', 'Set via import']
        );
      }
    }

    await conn.commit();
    res.status(201).json({ batchId, imported: newRecords.length, warnings, duplicates, presentFields });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

const STATUS_ORDER = { imported: 0, received: 1, assigned: 2, finished: 3 };

// Applies chosen field overwrites to the documents matched as "duplicates" by a prior
// POST /import call (same ID already existed). Nothing here was written by that call —
// `duplicates` is exactly what it returned, round-tripped back with the user's choices.
// Body: { duplicates: [{ documentId, external_id, incoming }], overwrite: {
//   region_id, region, nama_kk, eligible, notes, assignment, links: { [field_id]: bool } } }
router.post('/import/apply-duplicates', async (req, res) => {
  const { duplicates, overwrite } = req.body || {};
  if (!Array.isArray(duplicates) || !overwrite) {
    return res.status(400).json({ error: 'duplicates (array) and overwrite (object) are required' });
  }

  let updated = 0;
  const skippedAssignment = [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const dup of duplicates) {
      const [rows] = await conn.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
        dup.documentId,
        req.params.projectId,
      ]);
      const doc = rows[0];
      if (!doc) continue; // deleted since the import was previewed — skip it

      const incoming = dup.incoming || {};
      const sets = [];
      const params = [];
      const changedFields = [];

      for (const field of ['region_id', 'region', 'nama_kk', 'notes']) {
        if (overwrite[field]) {
          sets.push(`${field} = ?`);
          params.push(incoming[field] ?? null);
          changedFields.push(field);
        }
      }
      if (overwrite.eligible) {
        sets.push('eligible = ?');
        params.push(incoming.eligible ? 1 : 0);
        changedFields.push('eligible');
      }

      if (overwrite.assignment) {
        if (incoming.operatorId) {
          const candidateStatus = incoming.finishedFlag ? 'finished' : 'assigned';
          sets.push('assigned_to_operator_id = ?');
          params.push(incoming.operatorId);
          if (!doc.received_at) {
            sets.push('received_at = NOW()', 'received_by = ?');
            params.push(req.user.id);
          }
          if (!doc.assigned_at) {
            sets.push('assigned_at = NOW()', 'assigned_by = ?');
            params.push(req.user.id);
          }
          if (candidateStatus === 'finished' && !doc.finished_at) {
            sets.push('finished_at = NOW()', 'finished_by = ?', "status = 'finished'");
            params.push(req.user.id);
          } else if (STATUS_ORDER[doc.status] < STATUS_ORDER.assigned) {
            sets.push("status = 'assigned'");
          }
          changedFields.push('assignment');
        } else if (incoming.operatorRaw) {
          // "Assignment & status" was checked but this row's Operator text doesn't match
          // any existing operator — leave the document alone rather than guess, and
          // report it so these rows aren't silently skipped.
          skippedAssignment.push({ external_id: dup.external_id, operatorRaw: incoming.operatorRaw });
        } else if (incoming.receivedFlag && !doc.received_at) {
          sets.push('received_at = NOW()', 'received_by = ?');
          params.push(req.user.id);
          if (STATUS_ORDER[doc.status] < STATUS_ORDER.received) {
            sets.push("status = 'received'");
          }
          changedFields.push('assignment');
        }
      }

      if (sets.length > 0) {
        await conn.query(`UPDATE documents SET ${sets.join(', ')} WHERE id = ?`, [...params, doc.id]);
      }

      for (const l of incoming.links || []) {
        if (!overwrite.links?.[l.field_id]) continue;
        if (l.url) {
          await conn.query(
            'INSERT INTO document_links (document_id, field_id, url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE url = ?',
            [doc.id, l.field_id, l.url, l.url]
          );
        } else {
          await conn.query('DELETE FROM document_links WHERE document_id = ? AND field_id = ?', [doc.id, l.field_id]);
        }
        changedFields.push(`link #${l.field_id}`);
      }

      if (changedFields.length > 0) {
        await conn.query(
          'INSERT INTO document_logs (document_id, user_id, action, notes) VALUES (?, ?, ?, ?)',
          [doc.id, req.user.id, 'updated_via_duplicate_import', `Fields: ${changedFields.join(', ')}`]
        );
        updated += 1;
      }
    }

    await conn.commit();

    const warnings = skippedAssignment
      .slice(0, 20)
      .map((s) => `Document ${s.external_id}: operator "${s.operatorRaw}" doesn't match any existing operator — assignment/status not updated.`);
    if (skippedAssignment.length > 20) {
      warnings.push(`...and ${skippedAssignment.length - 20} more row(s) with an unmatched operator.`);
    }

    res.json({ updated, warnings });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// --- workflow actions -------------------------------------------------------

router.post('/:id/receive', async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  if (doc.status !== 'imported') {
    return res.status(400).json({ error: `Document is already "${doc.status}"` });
  }

  await pool.query('UPDATE documents SET status = ?, received_at = NOW(), received_by = ? WHERE id = ?', [
    'received',
    req.user.id,
    doc.id,
  ]);
  await logAction(doc.id, req.user.id, 'received', doc.status, 'received');
  res.json({ ok: true });
});

router.post('/:id/assign', async (req, res) => {
  const { operatorId } = req.body || {};
  if (!operatorId) return res.status(400).json({ error: 'operatorId is required' });

  const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  if (doc.status === 'imported') {
    return res.status(400).json({ error: 'Document must be marked as received before it can be assigned' });
  }
  if (doc.status === 'finished') {
    return res.status(400).json({ error: 'Document is already finished' });
  }

  const [operatorRows] = await pool.query('SELECT id FROM operators WHERE id = ? AND active = 1', [operatorId]);
  if (!operatorRows.length) return res.status(400).json({ error: 'Operator not found (or inactive)' });

  await pool.query(
    'UPDATE documents SET status = ?, assigned_to_operator_id = ?, assigned_at = NOW(), assigned_by = ? WHERE id = ?',
    ['assigned', operatorId, req.user.id, doc.id]
  );
  await logAction(doc.id, req.user.id, 'assigned', doc.status, 'assigned', `Assigned to operator #${operatorId}`);
  res.json({ ok: true });
});

// Operators don't log in, so "finish" is performed by any user with access to the
// project on the operator's behalf (not restricted to a specific account).
router.post('/:id/finish', async (req, res) => {
  const { notes } = req.body || {};

  const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  if (doc.status !== 'assigned') {
    return res.status(400).json({ error: 'Document must be assigned before it can be finished' });
  }

  await pool.query(
    'UPDATE documents SET status = ?, finished_at = NOW(), finished_by = ?, finish_notes = ? WHERE id = ?',
    ['finished', req.user.id, notes || null, doc.id]
  );
  await logAction(doc.id, req.user.id, 'finished', doc.status, 'finished', notes);
  res.json({ ok: true });
});

router.post('/:id/eligibility', async (req, res) => {
  const { eligible } = req.body || {};
  if (typeof eligible !== 'boolean') {
    return res.status(400).json({ error: 'eligible must be true or false' });
  }

  const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  await pool.query('UPDATE documents SET eligible = ? WHERE id = ?', [eligible ? 1 : 0, doc.id]);
  await logAction(doc.id, req.user.id, 'eligibility_changed', null, null, `Set eligible = ${eligible}`);
  res.json({ ok: true });
});

router.post('/:id/notes', async (req, res) => {
  const { notes } = req.body || {};

  const [rows] = await pool.query('SELECT id FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  if (!rows.length) return res.status(404).json({ error: 'Document not found' });

  await pool.query('UPDATE documents SET notes = ? WHERE id = ?', [notes ? String(notes).trim() || null : null, req.params.id]);
  await logAction(req.params.id, req.user.id, 'notes_changed', null, null, notes || 'Notes cleared');
  res.json({ ok: true });
});

// Sets/clears this document's value for each of the project's configured link fields.
// Body: { links: [{ field_id, url }] } — an empty/missing url clears that field.
router.post('/:id/links', async (req, res) => {
  const { links } = req.body || {};
  if (!Array.isArray(links)) {
    return res.status(400).json({ error: 'links must be an array of { field_id, url }' });
  }

  const [docRows] = await pool.query('SELECT id FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  if (!docRows.length) return res.status(404).json({ error: 'Document not found' });

  const [validFields] = await pool.query('SELECT id FROM project_link_fields WHERE project_id = ?', [
    req.params.projectId,
  ]);
  const validFieldIds = new Set(validFields.map((f) => f.id));

  for (const { field_id, url } of links) {
    if (!validFieldIds.has(Number(field_id))) {
      return res.status(400).json({ error: `Unknown link field #${field_id}` });
    }
    const trimmed = url ? String(url).trim() : '';
    if (trimmed && !/^https?:\/\//i.test(trimmed)) {
      return res.status(400).json({ error: 'Each link must start with http:// or https://' });
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const { field_id, url } of links) {
      const trimmed = url ? String(url).trim() : '';
      if (trimmed) {
        await conn.query(
          'INSERT INTO document_links (document_id, field_id, url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE url = ?',
          [req.params.id, field_id, trimmed, trimmed]
        );
      } else {
        await conn.query('DELETE FROM document_links WHERE document_id = ? AND field_id = ?', [req.params.id, field_id]);
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await logAction(req.params.id, req.user.id, 'links_changed', null, null, `Updated ${links.length} link field(s)`);
  res.json({ ok: true });
});

// Admin-only correction: revert a document to an earlier status.
// Steps a document back to an earlier status — e.g. undoing a document mistakenly marked
// "Received", or revoking an assignment/finish that got pulled back. Open to any user with
// project access (same as the forward receive/assign/finish actions), not admin-only.
router.post('/:id/revert', async (req, res) => {
  const { toStatus } = req.body || {};
  const allowed = ['imported', 'received', 'assigned'];
  if (!allowed.includes(toStatus)) {
    return res.status(400).json({ error: `toStatus must be one of ${allowed.join(', ')}` });
  }

  const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND project_id = ?', [
    req.params.id,
    req.params.projectId,
  ]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  if (STATUS_ORDER[toStatus] >= STATUS_ORDER[doc.status]) {
    return res.status(400).json({ error: `Document is already "${doc.status}" or earlier` });
  }

  const resetFields = {
    imported: 'received_at = NULL, received_by = NULL, assigned_to_operator_id = NULL, assigned_at = NULL, assigned_by = NULL, finished_at = NULL, finished_by = NULL, finish_notes = NULL',
    received: 'assigned_to_operator_id = NULL, assigned_at = NULL, assigned_by = NULL, finished_at = NULL, finished_by = NULL, finish_notes = NULL',
    assigned: 'finished_at = NULL, finished_by = NULL, finish_notes = NULL',
  };

  await pool.query(`UPDATE documents SET status = ?, ${resetFields[toStatus]} WHERE id = ?`, [toStatus, doc.id]);
  await logAction(doc.id, req.user.id, 'reverted', doc.status, toStatus);
  res.json({ ok: true });
});

router.delete('/:id', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM documents WHERE id = ? AND project_id = ?', [req.params.id, req.params.projectId]);
  res.json({ ok: true });
});

module.exports = router;
