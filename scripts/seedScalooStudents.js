const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { Client } = require('pg');

const FILE = path.join(__dirname, '..', 'data', 'Scaloo 1000+ Student Influencerss .xlsx');
const SHEET = 'Student Influencer Database';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const apply = process.argv.includes('--apply');
const manifestArg = process.argv.find((a) => a.startsWith('--manifest='));
const manifestPath = manifestArg ? manifestArg.slice('--manifest='.length) : null;

const text = (v) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

const toE164 = (raw) => {
  const digits = text(raw).replace(/[^\d]/g, '');
  if (/^234\d{10}$/.test(digits)) return `+${digits}`;
  if (/^0\d{10}$/.test(digits)) return `+234${digits.slice(1)}`;
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;
  return null;
};

const loadRows = () => {
  const sheet = XLSX.readFile(FILE).Sheets[SHEET];
  return XLSX.utils.sheet_to_json(sheet, { defval: null });
};

const buildCandidates = (rows) => {
  const stats = { rows: rows.length, noEmail: 0, badEmail: 0, duplicateRows: 0, conflictingNames: 0, phoneFromWhatsapp: 0, phoneFromCallLine: 0, noPhone: 0 };
  const byEmail = new Map();

  for (const row of rows) {
    const email = text(row['Email Address']).toLowerCase();
    if (!email) { stats.noEmail++; continue; }
    if (!EMAIL_RE.test(email)) { stats.badEmail++; continue; }

    const candidate = {
      email,
      firstname: text(row['First Name']).slice(0, 255),
      lastname: text(row['Last Name']).slice(0, 255),
      whatsapp: toE164(row['Phone no- Whatsapp']),
      callLine: toE164(row['Call line/ SMS'])
    };

    const existing = byEmail.get(email);
    if (!existing) { byEmail.set(email, candidate); continue; }

    stats.duplicateRows++;
    if (existing.firstname.toLowerCase() !== candidate.firstname.toLowerCase() || existing.lastname.toLowerCase() !== candidate.lastname.toLowerCase()) stats.conflictingNames++;
    if (!existing.whatsapp && candidate.whatsapp) existing.whatsapp = candidate.whatsapp;
    if (!existing.callLine && candidate.callLine) existing.callLine = candidate.callLine;
  }

  const candidates = [...byEmail.values()].filter((c) => c.firstname && c.lastname).map((c) => {
    const phone = c.whatsapp || c.callLine || null;
    if (c.whatsapp) stats.phoneFromWhatsapp++; else if (c.callLine) stats.phoneFromCallLine++; else stats.noPhone++;
    return { email: c.email, firstname: c.firstname, lastname: c.lastname, phone };
  });
  stats.uniqueEmails = byEmail.size;
  stats.candidates = candidates.length;
  return { candidates, stats };
};

(async () => {
  const connectionString = process.env.DBURL;
  if (!connectionString) throw new Error('Set DBURL to the Postgres connection string');

  const { candidates, stats } = buildCandidates(loadRows());
  console.log('Sheet:', JSON.stringify(stats));

  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const { rows: found } = await client.query('SELECT lower(email) AS email FROM "Users" WHERE lower(email) = ANY($1)', [candidates.map((c) => c.email)]);
    const taken = new Set(found.map((r) => r.email));
    const toInsert = candidates.filter((c) => !taken.has(c.email));
    console.log(`Already in database (skipped): ${taken.size}`);
    console.log(`To insert: ${toInsert.length} (${toInsert.filter((c) => c.phone).length} with a phone number)`);

    const { rows: [before] } = await client.query('SELECT count(*)::int AS n FROM "Users"');
    console.log(`Users before: ${before.n}`);

    if (!apply) {
      console.log('DRY RUN - nothing written. Re-run with --apply to insert.');
      console.log('Sample:', JSON.stringify(toInsert.slice(0, 3)));
      return;
    }

    await client.query('BEGIN');
    const inserted = [];
    for (let i = 0; i < toInsert.length; i += 200) {
      const chunk = toInsert.slice(i, i + 200);
      const values = [];
      const params = [];
      chunk.forEach((c, j) => {
        const o = j * 4;
        values.push(`($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, 'viewer', false, false, NOW(), NOW())`);
        params.push(c.firstname, c.lastname, c.email, c.phone);
      });
      const { rows } = await client.query(
        `INSERT INTO "Users" (firstname, lastname, email, phone_number, role, newsletter_subscribed, feedback_submitted, "createdAt", "updatedAt")
         VALUES ${values.join(', ')} ON CONFLICT (email) DO NOTHING RETURNING id, email`,
        params
      );
      inserted.push(...rows);
    }

    const { rows: [after] } = await client.query('SELECT count(*)::int AS n FROM "Users"');
    if (after.n - before.n !== inserted.length) throw new Error(`Row count mismatch: expected +${inserted.length}, got +${after.n - before.n}`);
    await client.query('COMMIT');

    if (manifestPath) fs.writeFileSync(manifestPath, JSON.stringify(inserted, null, 2));
    console.log(`INSERTED ${inserted.length} users. Users after: ${after.n}`);
    if (manifestPath) console.log(`Manifest of inserted ids: ${manifestPath}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
})().catch((error) => {
  console.error('FAILED:', error.message);
  process.exit(1);
});
