// Creates or updates a user with a bcrypt-hashed password.
// Usage: npm run seed:admin -- <username> <password> "<full name>" [role]
require('dotenv').config();
const bcrypt = require('bcryptjs');
const pool = require('./pool');

async function main() {
  const [username, password, fullName, role] = process.argv.slice(2);

  if (!username || !password || !fullName) {
    console.error('Usage: npm run seed:admin -- <username> <password> "<full name>" [role=admin]');
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 10);
  const userRole = role === 'user' ? 'user' : 'admin';

  await pool.query(
    `INSERT INTO users (username, password_hash, full_name, role)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE password_hash = ?, full_name = ?, role = ?`,
    [username, hash, fullName, userRole, hash, fullName, userRole]
  );

  console.log(`User "${username}" (${userRole}) is ready.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
