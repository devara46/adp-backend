const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

// Any logged-in user can see the user list (needed for the "assign to" dropdown).
router.get('/', requireAuth, async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, username, full_name, role, created_at FROM users ORDER BY full_name'
  );
  res.json(rows);
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { username, password, full_name, role } = req.body || {};

  if (!username || !password || !full_name) {
    return res.status(400).json({ error: 'username, password and full_name are required' });
  }

  const [existing] = await pool.query('SELECT id FROM users WHERE username = ?', [username]);
  if (existing.length) {
    return res.status(409).json({ error: 'Username already exists' });
  }

  const hash = await bcrypt.hash(password, 10);
  const userRole = role === 'admin' ? 'admin' : 'user';

  const [result] = await pool.query(
    'INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)',
    [username, hash, full_name, userRole]
  );

  res.status(201).json({ id: result.insertId, username, full_name, role: userRole });
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const targetId = Number(req.params.id);
  const { username, full_name, role } = req.body || {};

  if (!username || !full_name) {
    return res.status(400).json({ error: 'username and full_name are required' });
  }

  const [existing] = await pool.query('SELECT id FROM users WHERE username = ? AND id != ?', [username, targetId]);
  if (existing.length) {
    return res.status(409).json({ error: 'Username already exists' });
  }

  const userRole = role === 'admin' ? 'admin' : 'user';
  await pool.query('UPDATE users SET username = ?, full_name = ?, role = ? WHERE id = ?', [
    username,
    full_name,
    userRole,
    targetId,
  ]);
  res.json({ ok: true });
});

router.put('/:id/password', requireAuth, async (req, res) => {
  const targetId = Number(req.params.id);
  const { password } = req.body || {};

  if (req.user.role !== 'admin' && req.user.id !== targetId) {
    return res.status(403).json({ error: 'You can only change your own password' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const hash = await bcrypt.hash(password, 10);
  await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, targetId]);
  res.json({ ok: true });
});

module.exports = router;
