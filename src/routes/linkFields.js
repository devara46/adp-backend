const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireProjectAccess } = require('../middleware/projectAccess');

const router = express.Router({ mergeParams: true });

router.use(requireAuth, requireProjectAccess);

// Any user with project access can see the configured link fields (needed to render
// and edit document links). Only admins can change the configuration.
router.get('/', async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, label, position FROM project_link_fields WHERE project_id = ? ORDER BY position, id',
    [req.params.projectId]
  );
  res.json(rows);
});

router.post('/', requireAdmin, async (req, res) => {
  const { label } = req.body || {};
  if (!label || !label.trim()) {
    return res.status(400).json({ error: 'label is required' });
  }

  const [[{ nextPosition }]] = await pool.query(
    'SELECT COALESCE(MAX(position), -1) + 1 AS nextPosition FROM project_link_fields WHERE project_id = ?',
    [req.params.projectId]
  );

  const [result] = await pool.query(
    'INSERT INTO project_link_fields (project_id, label, position) VALUES (?, ?, ?)',
    [req.params.projectId, label.trim(), nextPosition]
  );

  res.status(201).json({ id: result.insertId, label: label.trim(), position: nextPosition });
});

router.put('/:fieldId', requireAdmin, async (req, res) => {
  const { label } = req.body || {};
  if (!label || !label.trim()) {
    return res.status(400).json({ error: 'label is required' });
  }

  await pool.query('UPDATE project_link_fields SET label = ? WHERE id = ? AND project_id = ?', [
    label.trim(),
    req.params.fieldId,
    req.params.projectId,
  ]);
  res.json({ ok: true });
});

// Swap this field's position with the one immediately before/after it.
router.post('/:fieldId/move', requireAdmin, async (req, res) => {
  const { direction } = req.body || {};
  if (direction !== 'up' && direction !== 'down') {
    return res.status(400).json({ error: 'direction must be "up" or "down"' });
  }

  const [fields] = await pool.query(
    'SELECT id, position FROM project_link_fields WHERE project_id = ? ORDER BY position, id',
    [req.params.projectId]
  );
  const idx = fields.findIndex((f) => f.id === Number(req.params.fieldId));
  if (idx === -1) return res.status(404).json({ error: 'Link field not found' });

  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= fields.length) return res.json({ ok: true }); // already at the edge

  const a = fields[idx];
  const b = fields[swapIdx];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('UPDATE project_link_fields SET position = ? WHERE id = ?', [b.position, a.id]);
    await conn.query('UPDATE project_link_fields SET position = ? WHERE id = ?', [a.position, b.id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  res.json({ ok: true });
});

router.delete('/:fieldId', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM project_link_fields WHERE id = ? AND project_id = ?', [
    req.params.fieldId,
    req.params.projectId,
  ]);
  res.json({ ok: true });
});

module.exports = router;
