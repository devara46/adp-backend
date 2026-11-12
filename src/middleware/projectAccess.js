const pool = require('../db/pool');

async function hasProjectAccess(user, projectId) {
  if (user.role === 'admin') return true;
  const [restricted] = await pool.query('SELECT 1 FROM project_members WHERE project_id = ? LIMIT 1', [projectId]);
  if (restricted.length === 0) return true; // unrestricted project
  const [member] = await pool.query('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?', [
    projectId,
    user.id,
  ]);
  return member.length > 0;
}

// Expects the router to be mounted so req.params.projectId is set (mergeParams: true).
async function requireProjectAccess(req, res, next) {
  const projectId = Number(req.params.projectId);
  const [projects] = await pool.query('SELECT id FROM projects WHERE id = ?', [projectId]);
  if (!projects.length) return res.status(404).json({ error: 'Project not found' });

  const ok = await hasProjectAccess(req.user, projectId);
  if (!ok) return res.status(403).json({ error: 'You do not have access to this project' });
  next();
}

module.exports = { hasProjectAccess, requireProjectAccess };
