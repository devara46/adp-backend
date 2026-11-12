require('dotenv').config();
require('express-async-errors');
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const operatorRoutes = require('./routes/operators');
const projectRoutes = require('./routes/projects');
const documentRoutes = require('./routes/documents');
const linkFieldRoutes = require('./routes/linkFields');

const app = express();

const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim());

app.use(cors({ origin: allowedOrigins }));
// Default (100kb) is far too small for resolving duplicate-ID imports, which round-trip
// every matched row's full data back to the server in one request (e.g. a project with
// several thousand documents re-imported from a backup).
app.use(express.json({ limit: '50mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/operators', operatorRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/projects/:projectId/documents', documentRoutes);
app.use('/api/projects/:projectId/link-fields', linkFieldRoutes);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Central error handler so route handlers can just throw/reject.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

const port = process.env.PORT || 4000;
app.listen(port, () => {
  console.log(`Doc admin API listening on port ${port}`);
});
