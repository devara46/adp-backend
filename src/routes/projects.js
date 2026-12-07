const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

// Projects a user can see: all projects if they have no member restriction,
// otherwise only ones they're a member of. Admins always see everything.
router.get('/', requireAuth, async (req, res) => {
  if (req.user.role === 'admin') {
    const [rows] = await pool.query(`
      SELECT p.*,
        (SELECT COUNT(*) FROM documents d WHERE d.project_id = p.id) AS document_count
      FROM projects p ORDER BY p.created_at DESC
    `);
    return res.json(rows);
  }

  const [rows] = await pool.query(
    `
    SELECT p.*,
      (SELECT COUNT(*) FROM documents d WHERE d.project_id = p.id) AS document_count
    FROM projects p
    WHERE NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id)
       OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
    ORDER BY p.created_at DESC
    `,
    [req.user.id]
  );
  res.json(rows);
});

router.get('/:id', requireAuth, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM projects WHERE id = ?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Project not found' });

  const [[importStats]] = await pool.query(
    'SELECT MIN(imported_at) AS first_import_at, MAX(imported_at) AS latest_import_at FROM import_batches WHERE project_id = ?',
    [req.params.id]
  );
  const [[docStats]] = await pool.query(
    `SELECT
       MAX(updated_at) AS latest_update_at,
       COALESCE(SUM(status IN ('received', 'assigned', 'finished')), 0) AS received_count,
       COALESCE(SUM(status = 'finished'), 0) AS finished_count,
       COALESCE(SUM(eligible = 1), 0) AS eligible_count
     FROM documents WHERE project_id = ?`,
    [req.params.id]
  );

  res.json({ ...rows[0], ...importStats, ...docStats });
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, code, description } = req.body || {};
  if (!name || !code) {
    return res.status(400).json({ error: 'name and code are required' });
  }

  const [existing] = await pool.query('SELECT id FROM projects WHERE code = ?', [code]);
  if (existing.length) {
    return res.status(409).json({ error: 'Project code already exists' });
  }

  const [result] = await pool.query(
    'INSERT INTO projects (name, code, description, created_by) VALUES (?, ?, ?, ?)',
    [name, code, description || null, req.user.id]
  );

  res.status(201).json({ id: result.insertId, name, code, description });
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, description } = req.body || {};
  await pool.query('UPDATE projects SET name = COALESCE(?, name), description = COALESCE(?, description) WHERE id = ?', [
    name || null,
    description ?? null,
    req.params.id,
  ]);
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM projects WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

// Member management
router.get('/:id/members', requireAuth, requireAdmin, async (req, res) => {
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.full_name FROM project_members pm
     JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ?`,
    [req.params.id]
  );
  res.json(rows);
});

router.put('/:id/members', requireAuth, requireAdmin, async (req, res) => {
  const { userIds } = req.body || {};
  if (!Array.isArray(userIds)) {
    return res.status(400).json({ error: 'userIds must be an array' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM project_members WHERE project_id = ?', [req.params.id]);
    for (const uid of userIds) {
      await conn.query('INSERT INTO project_members (project_id, user_id) VALUES (?, ?)', [req.params.id, uid]);
    }
    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

module.exports = router;
