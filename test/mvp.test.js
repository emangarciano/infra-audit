import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { hashPin } from '../src/auth.js';
import { connectDatabase, migrate } from '../src/database.js';
import { amount, amountForCopy, date } from '../src/domain.js';
import { loadReferences } from '../src/references.js';
import { certificateAmounts, readCertificateFields } from '../public/certificate-of-payment.js';

test('Dates and manually entered amounts preserve exact input', () => {
  assert.equal(date('2024-02-29', 'Date'), '2024-02-29');
  assert.throws(() => date('2023-02-29', 'Date'));
  assert.equal(amount('1,234.5', 'Amount'), '1234.50');
  assert.deepEqual(amountForCopy('1234.50'), {
    figures: '₱1,234.50', words: 'one thousand two hundred thirty-four pesos and fifty centavos',
  });
  assert.equal(amountForCopy('1.01').words, 'one peso and one centavo');
  assert.equal(amountForCopy('9999999999999.99').figures, '₱9,999,999,999,999.99');
  assert.throws(() => amount('1,23.45', 'Amount'));
  assert.throws(() => amount('1.234', 'Amount'));
});

test('Certificate deductions round the finished amounts half up', () => {
  for (const [gross, retention] of [['5.56', '0.56'], ['5.45', '0.55'], ['5.44', '0.54']]) {
    assert.equal(certificateAmounts({ gross }).retention, retention);
  }
  assert.deepEqual(certificateAmounts({ gross: '0.22', liquidated_damage: '0.11' }), {
    adjusted_gross: '0.11', retention: '0.01', vat: '0.00', ewt: '0.00', net_amount: '0.10',
  });
  assert.deepEqual(certificateAmounts({ adjusted_gross: '0.56', adjusted_gross_overridden: true }), {
    adjusted_gross: '0.56', retention: '0.06', vat: '0.03', ewt: '0.01', net_amount: null,
  });
  assert.equal(certificateAmounts({ gross: '0.28' }).ewt, '0.01');
  assert.equal(certificateAmounts({ gross: '0.10', liquidated_damage: '0.15' }).retention, '-0.01');
});

test('A previously entered adjusted gross becomes an override if it differs from the formula', () => {
  const fields = { gross: '100.00', liquidated_damage: '10.00', adjusted_gross: '80.00' };
  assert.deepEqual(readCertificateFields(fields), {
    ...fields, adjusted_gross_overridden: true, retention: '8.00', vat: '3.57', ewt: '1.43', net_amount: '77.00',
  });
  assert.equal(readCertificateFields({ ...fields, adjusted_gross: '90.00' }).adjusted_gross_overridden, undefined);
});

const expiryPairs = [
  ['Verified SWA', 'VSWA as of Expiry'],
  ['AIR', 'AIR as of Expiry'],
  ['Time Elapsed & Work Accomplished', 'Statement of Time Elapsed as of Expiry'],
];

test('Standard checklists start with Letter Request except for BAC documentation', async () => {
  const { checklists } = await loadReferences({});
  assert.equal(checklists.bac.includes('Letter Request'), false);
  for (const type of ['advance', 'progress', 'final', 'retention']) {
    assert.equal(checklists[type][0], 'Letter Request', type);
  }
  const finalProgress = [...checklists.progress];
  for (const [source, expiry] of expiryPairs) {
    assert.ok(!checklists.progress.includes(expiry));
    finalProgress.splice(finalProgress.indexOf(source), 0, expiry);
  }
  assert.deepEqual(checklists.final.slice(0, finalProgress.length), finalProgress);
  assert.equal(checklists.final.length, finalProgress.length + 13);
  assert.deepEqual(checklists.retention, ['Letter Request', 'Certificate of Final Acceptance', 'Warranty Bond']);
});

const url = process.env.PACCO_TEST_DATABASE_URL;
const philgepsCertificate = 'PhilGEPS Certificate of Registration and Membership';
const retiredBacRequirement = 'Other Appropriate Licenses and Permits required by law and stated in the PBD';

test('Lean MVP API against PostgreSQL', { skip: !url && 'Set PACCO_TEST_DATABASE_URL for database tests.' }, async (t) => {
  const coordinator = connectDatabase(url);
  const schema = `pacco_test_${randomBytes(8).toString('hex')}`;
  let db;
  let server;
  t.after(async () => {
    try {
      if (server?.listening) {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        });
      }
      await db?.close();
      await coordinator.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await coordinator.close();
    }
  });
  await coordinator.pool.query(`CREATE SCHEMA ${schema}`);
  const isolated = new URL(url);
  isolated.searchParams.set('options', `-c search_path=${schema}`);
  db = connectDatabase(isolated.toString());
  await migrate(db);
  const users = [
    ['intake', 'Intake Staff', 'intake'],
    ['auditor-a', 'Auditor A', 'auditor'],
    ['auditor-b', 'Auditor B', 'auditor'],
    ['supervisor', 'Supervisor', 'supervisor'],
    ['system-admin', 'System Administrator', 'system-admin'],
    ['lockout', 'Lockout Fixture', 'auditor'],
  ];
  const credentials = {};
  for (const [name, displayName, role] of users) {
    const result = await db.pool.query(`
      INSERT INTO accounts (username, display_name, role, pin_verifier) VALUES ($1, $2, $3, $4) RETURNING id
    `, [name, displayName, role, await hashPin('0123')]);
    credentials[name] = result.rows[0].id;
  }
  const references = await loadReferences({ PACCO_DEVELOPMENT_FIXTURES: '1' });
  server = createApp(db, references).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;

  async function request(path, { method = 'GET', body, cookie } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const data = response.status === 204 ? null
      : response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function login(name, pin = '0123') {
    return request('/session', { method: 'POST', body: { username: name, pin } });
  }
  async function success(path, options, status = 200) {
    const response = await request(path, options);
    assert.equal(response.status, status, JSON.stringify(response.data));
    return response.data;
  }
  function post(body, cookie) { return { method: 'POST', body, cookie }; }
  function patch(body, cookie) { return { method: 'PATCH', body, cookie }; }

  const intake = (await login('intake')).cookie;
  const auditor = (await login('auditor-a')).cookie;
  const otherAuditor = (await login('auditor-b')).cookie;
  const supervisor = (await login('supervisor')).cookie;
  const admin = (await login('system-admin')).cookie;
  assert.ok(intake && auditor && otherAuditor && supervisor && admin);

  await t.test('HTTPS reverse proxy accepts the configured browser origin and sets a secure session', async (proxyTest) => {
    const origin = 'https://audit.example.test';
    const proxyApp = createApp(db, references, { origin }).listen(0, '127.0.0.1');
    proxyTest.after(() => new Promise((resolve) => proxyApp.close(resolve)));
    await once(proxyApp, 'listening');
    const endpoint = `http://127.0.0.1:${proxyApp.address().port}/api/session`;
    const browserLogin = (browserOrigin, fetchSite = 'same-origin') => fetch(endpoint, {
      method: 'POST',
      headers: {
        Origin: browserOrigin, 'Sec-Fetch-Site': fetchSite, 'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'auditor-a', pin: '0123' }),
    });

    const session = await browserLogin(origin);
    assert.equal(session.status, 200, await session.text());
    const cookie = session.headers.get('set-cookie');
    assert.match(cookie, /; Secure(?:;|$)/);
    const otherOrigin = await browserLogin('https://elsewhere.example.test');
    assert.equal(otherOrigin.status, 403);
    await otherOrigin.text();
    const crossSite = await browserLogin(origin, 'cross-site');
    assert.equal(crossSite.status, 403);
    await crossSite.text();
  });

  let project;
  let record;
  let selfAssigned;
  let repeatBilling;
  let generatedReference;
  let firstSlip;
  let firstSlipPath;
  const txPath = () => `/transactions/${record.id}`;
  const act = async (kind, cookie, body = {}) => {
    const result = await success(`${txPath()}/actions/${kind}`, post({ revision: record.revision, ...body }, cookie));
    record = result.record;
    return result.event_id;
  };
  const read = () => success(txPath(), { cookie: auditor });

  await t.test('Project register search finds names, project references, and linked obligation requests', async () => {
    assert.deepEqual(await success('/projects', { cookie: intake }), []);
    const north = await success('/projects', post({
      title: 'North bridge', reference: 'CAP-N100', contractor: 'North Builders', contract_amount: '100',
      barangay: 'San Isidro', municipality: 'Sample municipality',
    }, intake), 201);
    const south = await success('/projects', post({
      title: 'South road', reference: 'CAP-S200', contractor: 'South Builders', contract_amount: '100',
    }, intake), 201);
    const search = (query) => success(`/projects?${new URLSearchParams({ q: query })}`, { cookie: intake });
    assert.deepEqual(await search('  OrTh Bri  '), [{
      id: north.id, title: 'North bridge', reference: 'CAP-N100', contractor: 'North Builders', contract_amount: '100.00',
      barangay: 'San Isidro', municipality: 'Sample municipality',
    }]);
    assert.deepEqual((await search('s200')).map(({ id }) => id), [south.id]);
    assert.deepEqual(await search('South Builders'), []);
    assert.equal((await request('/projects?q=bridge', { cookie: admin })).status, 403);

    const body = { project_id: south.id, type: 'progress', assigned_auditor_id: credentials['auditor-a'] };
    const first = await success('/transactions', post({
      ...body, reference: 'First billing', obligation_request_reference: '  ORS-701  ',
    }, intake), 201);
    const second = await success('/transactions', post({
      ...body, reference: 'Second billing', obligation_request_reference: 'ORS-701 supplemental',
    }, supervisor), 201);
    for (const invalid of [42, 'X'.repeat(201)]) {
      assert.equal((await request('/transactions', post({
        ...body, reference: 'Invalid obligation', obligation_request_reference: invalid,
      }, auditor))).status, 400);
    }
    assert.deepEqual((await search('  ors-701 ')).map(({ id }) => id), [south.id]);
    assert.equal((await success(`/projects/${south.id}`, { cookie: intake })).title, 'South road');
    assert.deepEqual(await search('First billing'), []);

    const path = `/transactions/${first.id}`;
    const before = await success(path, { cookie: intake });
    assert.equal(before.obligation_request_reference, 'ORS-701');
    assert.ok(before.reference);
    assert.notEqual(before.reference, 'First billing');
    const correction = { revision: before.revision, obligation_request_reference: 'ORS-702' };
    assert.equal((await request(path, patch(correction, intake))).status, 403);
    const corrected = await success(path, patch(correction, auditor));
    assert.equal(corrected.revision, before.revision + 1);
    assert.equal((await request(path, patch(correction, auditor))).status, 409);
    const event = corrected.history.at(-1);
    assert.equal(event.actor_name, 'Auditor A');
    assert.deepEqual(event.details.changes.obligation_request_reference, { before: 'ORS-701', after: 'ORS-702' });
    assert.deepEqual((await search('ORS-702')).map(({ id }) => id), [south.id]);

    for (const transaction of [first, second]) {
      const path = `/transactions/${transaction.id}`;
      const current = await success(path, { cookie: supervisor });
      const cleared = await success(path, patch({
        revision: current.revision, obligation_request_reference: '  ',
      }, supervisor));
      assert.equal(cleared.obligation_request_reference, null);
    }
    assert.deepEqual(await search('ors-70'), []);
  });

  await t.test('AC-01 intake assignment, auditor self-assignment, and duplicate warning', async () => {
    const fields = {
      reference: 'PW-101', title: 'Development fixture project',
      contractor: 'Original contractor', contract_amount: '999.99',
    };
    for (const cookie of [intake, auditor, supervisor]) {
      for (const key of Object.keys(fields)) {
        assert.equal((await request('/projects', post({ ...fields, [key]: undefined }, cookie))).status, 400, key);
        assert.equal((await request('/projects', post({ ...fields, [key]: '   ' }, cookie))).status, 400, key);
      }
      assert.equal((await request('/projects', post({ ...fields, contract_amount: '-1.234' }, cookie))).status, 400);
    }
    project = await success('/projects', post(fields, intake), 201);
    const auditProject = await success('/projects', post({ ...fields, reference: 'PW-102' }, otherAuditor), 201);
    const duplicateProject = await request('/projects', post({
      ...fields, reference: ' pw-101 ', title: 'Different name',
    }, intake));
    assert.equal(duplicateProject.status, 409);
    assert.equal(duplicateProject.data.code, 'duplicate');
    await success('/projects', post({ ...fields, allow_duplicate: true }, intake), 201);
    const savedProject = await success(`/projects/${project.id}`, { cookie: auditor });
    for (const [key, value] of Object.entries(fields)) assert.equal(savedProject[key], value);
    assert.equal(savedProject.contract_date, null);
    assert.equal(savedProject.contract_duration, null);
    assert.deepEqual(await success(`/projects/${project.id}`, { cookie: intake }), {
      id: project.id, reference: fields.reference, title: fields.title, project_status: 'On-going', transactions: [],
    });
    const body = {
      project_id: project.id, type: 'progress',
      assigned_auditor_id: credentials['auditor-a'], received_on: '2026-11-09',
    };
    for (const assigned_auditor_id of [undefined, credentials.intake]) {
      assert.equal((await request('/transactions', post({ ...body, assigned_auditor_id }, intake))).status, 400);
    }
    record = await success('/transactions', post(body, intake), 201);
    const repeatBillings = await Promise.all([1, 2].map(() =>
      success('/transactions', post(body, intake), 201)));
    [repeatBilling] = repeatBillings;
    const registrations = await Promise.all([record, ...repeatBillings].map(({ id }) =>
      success(`/transactions/${id}`, { cookie: intake })));
    assert.ok(registrations.every(({ reference }) => reference));
    assert.equal(new Set(registrations.map(({ reference }) => reference)).size, 3);
    generatedReference = registrations[0].reference;
    const byReference = await success(`/transactions?q=${encodeURIComponent(generatedReference)}`, { cookie: intake });
    assert.deepEqual(byReference.map(({ id }) => id), [record.id]);
    selfAssigned = await success('/transactions', post({
      ...body, project_id: auditProject.id, type: 'bac',
      assigned_auditor_id: credentials['auditor-a'],
    }, otherAuditor), 201);

    const intakeProject = await success(`/projects/${project.id}`, { cookie: intake });
    const pending = intakeProject.transactions;
    assert.deepEqual(new Set(pending.map(({ id }) => id)), new Set([record.id, ...repeatBillings.map(({ id }) => id)]));
    assert.ok(pending.every((item) => item.status === 'Pending' && item.assigned_auditor_id === credentials['auditor-a']));
    const viewedAuditProject = await success(`/projects/${auditProject.id}`, { cookie: intake });
    assert.deepEqual(viewedAuditProject.transactions.map(({ id }) => id), [selfAssigned.id]);
    const [underAudit] = viewedAuditProject.transactions;
    assert.equal(underAudit.assigned_auditor_id, credentials['auditor-b']);
    assert.equal(underAudit.status, 'Under Audit');
    const supervisorCreated = await success('/transactions', post({
      ...body, received_on: '2026-11-11',
    }, supervisor), 201);
    const supervisorRecord = await success(`/transactions/${supervisorCreated.id}`, { cookie: intake });
    assert.equal(supervisorRecord.status, 'Under Audit');
    assert.equal(supervisorRecord.assigned_auditor_id, credentials.supervisor);
    assert.equal(supervisorRecord.history[0].new_status, 'Under Audit');
    const refreshedProject = await success(`/projects/${project.id}`, { cookie: intake });
    assert.equal(refreshedProject.transactions[0].id, supervisorCreated.id);
    assert.equal(refreshedProject.transactions[0].status, 'Under Audit');
    const byProjectReference = await success('/transactions?q=pw-101', { cookie: intake });
    assert.deepEqual([...new Set(byProjectReference.map((item) => item.project_id))], [project.id]);
    assert.equal(byProjectReference[0].project_reference, fields.reference);

    const advance = { ...body, type: 'advance' };
    await success('/transactions', post(advance, intake), 201);
    const duplicate = await request('/transactions', post(advance, intake));
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.code, 'duplicate');
    await success('/transactions', post({ ...advance, allow_duplicate: true }, intake), 201);

    const bac = await success(`/transactions/${selfAssigned.id}`, { cookie: otherAuditor });
    assert.equal(bac.checklist.length, 62);
    assert.equal(bac.checklist[0].label, 'APP/SPP');
    assert.equal(bac.checklist.at(-1).label, 'Construction Safety and Health Program approved by DOLE');
    assert.ok(bac.checklist.some((item) => item.label === 'Valid Joint Venture Agreement, if applicable'));
    assert.ok(bac.checklist.every((item) => item.state === 'Unchecked' && !item.custom));
    assert.equal(bac.checklist.find(({ checklist_group }) => checklist_group === 'technical').label, philgepsCertificate);
    assert.ok(bac.checklist.every(({ label }) => label !== retiredBacRequirement));
  });

  await t.test('AC-07 Start Audit records a Pending movement with revision and role checks', async () => {
    const path = `/transactions/${record.id}`;
    const before = await success(path, { cookie: intake });
    assert.equal(before.status, 'Pending');
    assert.equal(before.history[0].new_status, 'Pending');
    const action = { revision: before.revision, actual_on: '2026-11-10' };
    assert.equal((await request(`${path}/actions/start`, post(action, intake))).status, 403);
    for (const kind of ['suspend', 'certify', 'resume']) {
      assert.equal((await request(`${path}/actions/${kind}`, post(action, otherAuditor))).status, 409);
    }
    await success(`${path}/actions/start`, post(action, otherAuditor));
    const { transactions } = await success(`/projects/${before.project_id}`, { cookie: intake });
    assert.equal(transactions[0].id, record.id, 'A newly recorded status change moves the transaction to the top');
    const after = await success(path, { cookie: intake });
    assert.equal(after.status, 'Under Audit');
    assert.equal(after.latest_action_on, action.actual_on);
    assert.equal(after.assigned_auditor_id, before.assigned_auditor_id);
    assert.deepEqual(after.history[0], before.history[0]);
    const movement = after.history[1];
    assert.equal(movement.kind, 'start');
    assert.equal(movement.actor_id, credentials['auditor-b']);
    assert.equal(movement.previous_status, 'Pending');
    assert.equal(movement.new_status, 'Under Audit');
    assert.equal(movement.actual_on, action.actual_on);
    assert.ok(movement.recorded_at);
    const stale = await request(`${path}/actions/start`, post(action, supervisor));
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'revision');
    assert.equal((await request(`${path}/actions/start`, post({ revision: after.revision }, supervisor))).status, 409);

    const repeatPath = `/transactions/${repeatBilling.id}`;
    const detail = await success(repeatPath, { cookie: supervisor });
    const started = await success(`${repeatPath}/actions/start`, post({ revision: detail.revision }, supervisor));
    assert.equal(started.record.history.at(-1).actor_id, credentials.supervisor);

    const voidCandidate = await success('/transactions', post({
      project_id: before.project_id, type: 'progress', reference: 'Voided Pending fixture',
      assigned_auditor_id: before.assigned_auditor_id,
    }, intake), 201);
    const voidPath = `/transactions/${voidCandidate.id}`;
    const candidate = await success(voidPath, { cookie: auditor });
    const { record: voided } = await success(`${voidPath}/actions/void`, post({
      revision: candidate.revision, remarks: 'Development fixture duplicate',
    }, auditor));
    assert.equal(voided.status, 'Pending');
    assert.equal((await request(`${voidPath}/actions/start`, post({ revision: voided.revision }, auditor))).status, 409);
  });

  await t.test('Existing projects preserve their IDs and labels across migration', async () => {
    // Use a second schema so current-format projects do not lose their references.
    const legacySchema = `${schema}_legacy`;
    const legacyUrl = new URL(url);
    legacyUrl.searchParams.set('options', `-c search_path=${legacySchema}`);
    const legacyDb = connectDatabase(legacyUrl.toString());
    try {
      await coordinator.pool.query(`CREATE SCHEMA ${legacySchema}`);
      await migrate(legacyDb);
      await legacyDb.pool.query(`
        ALTER TABLE audit_events DROP CONSTRAINT audit_events_kind_check,
          ADD CONSTRAINT audit_events_kind_check CHECK (kind IN (
            'project_correction', 'register', 'checklist', 'correct',
            'suspend', 'resubmit', 'resume', 'certify', 'void'
          ))
      `);
      await legacyDb.pool.query(`
        ALTER TABLE projects DROP COLUMN reference, DROP COLUMN contractor_id, ADD COLUMN contractor text;
        DROP TABLE contractors;
      `);
      await legacyDb.pool.query('ALTER TABLE transactions DROP COLUMN obligation_request_reference');
      const account = await legacyDb.pool.query(`
        INSERT INTO accounts (username, display_name, role, pin_verifier)
        VALUES ('legacy', 'Legacy Auditor', 'auditor', $1) RETURNING id
      `, [await hashPin('0123')]);
      const inserted = await legacyDb.pool.query(`
        INSERT INTO projects (title, created_by, updated_by)
        VALUES ('Old bridge', $1, $1) RETURNING id
      `, [account.rows[0].id]);
      const { id } = inserted.rows[0];
      await legacyDb.pool.query(`
        INSERT INTO projects (title, contractor, created_by, updated_by)
        VALUES ('Legacy station east', ' Old  Builders ', $1, $1),
          ('Legacy station west', 'OLD BUILDERS', $1, $1)
      `, [account.rows[0].id]);
      const existing = await legacyDb.pool.query(`
        INSERT INTO transactions (project_id, type, reference, received_on, assigned_auditor_id)
        VALUES ($1, 'bac', 'Existing BAC', '2026-11-01', $2) RETURNING id
      `, [id, account.rows[0].id]);
      await legacyDb.pool.query(`
        INSERT INTO audit_events
          (project_id, transaction_id, kind, actor_id, actor_name, actual_on, new_status)
        VALUES ($1, $2, 'register', $3, 'Legacy Auditor', '2026-11-01', 'Under Audit')
      `, [id, existing.rows[0].id, account.rows[0].id]);
      await migrate(legacyDb);
      const legacyServer = createApp(legacyDb, references).listen(0, '127.0.0.1');
      try {
        await once(legacyServer, 'listening');
        const api = `http://127.0.0.1:${legacyServer.address().port}/api`;
        const send = (path, body, cookie) => fetch(api + path, {
          method: body ? 'POST' : 'GET',
          headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
          body: JSON.stringify(body),
        });
        const session = await send('/session', { username: 'legacy', pin: '0123' });
        const cookie = session.headers.get('set-cookie').split(';')[0];
        await session.json();
        const project = await (await send(`/projects/${id}`, undefined, cookie)).json();
        assert.equal(project.id, id);
        assert.equal(project.title, 'Old bridge');
        assert.equal(project.reference, null);
        assert.equal(project.contractor, null);
        assert.equal(project.contract_amount, null);
        const existingTransaction = await (await send(
          `/transactions/${existing.rows[0].id}`, undefined, cookie,
        )).json();
        assert.equal(existingTransaction.project_id, id);
        assert.equal(existingTransaction.obligation_request_reference, null);
        const matches = await (await send('/projects?q=old%20bri', undefined, cookie)).json();
        assert.deepEqual(matches, [{
          id, title: 'Old bridge', reference: null, contractor: null, contract_amount: null,
          barangay: null, municipality: null,
        }]);
        const stations = await (await send('/projects?q=Legacy%20station', undefined, cookie)).json();
        assert.deepEqual(stations.map(({ contractor }) => contractor), ['Old Builders', 'Old Builders']);
        const { contractors } = await (await send('/lookups', undefined, cookie)).json();
        assert.deepEqual(contractors.map(({ name }) => name), ['Old Builders']);
        assert.equal(existingTransaction.status, 'Under Audit');
        assert.equal(existingTransaction.history[0].new_status, 'Under Audit');
        assert.equal(existingTransaction.history[0].actor_name, 'Legacy Auditor');
        const fields = { title: 'old bridge', reference: 'PW-OLD', contractor: 'Builder', contract_amount: '100' };
        const warning = await send('/projects', fields, cookie);
        assert.equal(warning.status, 409);
        assert.equal((await warning.json()).code, 'duplicate');
        assert.equal((await send('/projects', { ...fields, allow_duplicate: true }, cookie)).status, 201);
        const transaction = await send('/transactions', { project_id: id, type: 'bac', reference: 'Old bridge BAC' }, cookie);
        assert.equal(transaction.status, 201);
        assert.equal((await transaction.json()).project_id, id);
      } finally {
        await new Promise((resolve) => legacyServer.close(resolve));
      }
    } finally {
      await legacyDb.close();
      await coordinator.pool.query(`DROP SCHEMA IF EXISTS ${legacySchema} CASCADE`);
    }
  });

  await t.test('BAC document fields are scoped, persisted and recorded in history', async () => {
    const path = `/transactions/${selfAssigned.id}`;
    const bac = await success(path, { cookie: otherAuditor });
    const obr = bac.checklist.find(({ label }) => label === 'OBR');
    assert.deepEqual(obr.field_definitions, [
      { key: 'reference_number', label: 'Reference number', kind: 'text' },
      { key: 'amount', label: 'Amount (₱)', kind: 'amount' },
    ]);
    const values = {
      ABC: { amount: '15000000.00' },
      OBR: { reference_number: '0007-2026', amount: '2500.50' },
      'Notice of Award': { issue_date: '2026-11-01', received_date: '2026-11-02', amount: '1234.50' },
      'Performance Security': {
        effectivity_date: '2026-11-02', surety_name: 'Test Surety', reference: 'PS-01',
        includes_after_completion: false,
      },
      'Duly notarized contract': { issue_date: '2026-11-03', amount: '1234.50', duration: '90' },
      'Notice to Proceed': { issue_date: '2026-11-04', received_date: '2026-11-05' },
      "Contractor's All Risk Insurance (CARI)": { effectivity_date: '2026-11-05', surety_name: 'Test Insurer' },
    };
    const documents = bac.checklist.filter((item) => item.field_definitions.length);
    assert.equal(documents.length, 7);
    const items = documents.map((item) => {
      assert.deepEqual(item.field_definitions.map(({ key }) => key), Object.keys(values[item.label]));
      return { id: item.id, state: item.state, document_fields: values[item.label] };
    });
    const saved = await success(`${path}/checklist`, patch({ revision: bac.revision, items }, otherAuditor));
    const reloaded = await success(path, { cookie: otherAuditor });
    const project = await success(`/projects/${reloaded.project_id}`, { cookie: otherAuditor });
    assert.deepEqual(project.bac_schedule, {
      contract_duration: '90', ntp_received_date: '2026-11-05', deadline: '2027-02-03',
    });
    const { transactions: _transactions, history: _history, voucher: _voucher, ...projectSummary } = project;
    assert.deepEqual(reloaded.project_summary, projectSummary);
    assert.deepEqual(saved.project_summary, projectSummary);
    const intakeTransaction = await success(path, { cookie: intake });
    assert.deepEqual(intakeTransaction.project_summary, {
      id: project.id, title: project.title, reference: project.reference, project_status: project.project_status,
    });
    for (const item of reloaded.checklist.filter((item) => item.field_definitions.length)) {
      assert.deepEqual(item.document_fields, values[item.label]);
    }
    const { changes } = saved.history.at(-1).details;
    assert.equal(changes.length, 7);
    assert.deepEqual(changes.find(({ after }) => after.label === 'OBR').after.document_fields, values.OBR);
    assert.equal(changes.find(({ after }) => after.label === 'Performance Security')
      .after.document_fields.includes_after_completion, false);
    const invalid = await request(`${path}/checklist`, patch({
      revision: saved.revision,
      items: [{ ...items[0], document_fields: { surety_name: 'Wrong document' } }],
    }, otherAuditor));
    assert.equal(invalid.status, 400);
    const contract = items[documents.findIndex(({ label }) => label === 'Duly notarized contract')];
    const invalidDuration = await request(`${path}/checklist`, patch({
      revision: saved.revision,
      items: [{ ...contract, document_fields: { duration: '90 calendar days' } }],
    }, otherAuditor));
    assert.equal(invalidDuration.status, 400);
    const unchanged = await success(`${path}/checklist`, patch({ revision: saved.revision, items }, otherAuditor));
    assert.equal(unchanged.revision, saved.revision);
  });

  await t.test('Transmittals read only saved, audited BAC records and enforce access', async () => {
    const project = await success('/projects', post({
      title: 'School improvement', reference: 'COA-001', municipality: 'Aborlan',
      contractor: 'Test contractor', contract_amount: '123.00',
    }, auditor), 201);
    for (const type of ['advance', 'bac']) {
      const { id } = await success('/transactions', post({ project_id: project.id, type }, auditor), 201);
      const path = `/transactions/${id}`;
      const record = await success(path, { cookie: auditor });
      const endpoint = `${path}/transmittal`;
      assert.equal((await request(endpoint + '?revision=' + record.revision, { cookie: auditor })).status, 409);
      const documents = {
        ABC: { amount: '10000' },
        'Duly notarized contract': { amount: '9900', duration: '90', issue_date: '2026-10-07' },
        'Notice of Award': { issue_date: '2026-10-05', received_date: '2026-10-06' },
        OBR: { reference_number: '000123' },
        'Performance Security': { effectivity_date: '2026-10-06' },
        "Contractor's All Risk Insurance (CARI)": { effectivity_date: '2026-10-13' },
        'Notice to Proceed': { issue_date: '2026-10-08', received_date: '2026-10-12' },
      };
      const items = record.checklist.map(({ id, label }) => ({
        id, state: label === 'PR' ? 'N/A' : label === 'DUPA' ? 'Unchecked' : 'Checked',
        document_fields: documents[label],
      }));
      const saved = await success(path + '/checklist', patch({
        revision: record.revision, items, new_label: type === 'bac' ? 'Additional BAC document' : undefined,
      }, auditor));
      const { record: audited } = await success(path + '/actions/certify', post({
        revision: saved.revision, justification: 'Test case',
      }, auditor));
      const url = endpoint + '?revision=' + audited.revision;
      if (type !== 'bac') {
        assert.equal((await request(url, { cookie: auditor })).status, 409);
        continue;
      }
      for (const cookie of [intake, admin]) assert.equal((await request(url, { cookie })).status, 403);
      assert.equal((await request(url)).status, 401);
      assert.equal((await request(url + '&account_id=' + credentials['auditor-b'], { cookie: auditor })).status, 403);
      assert.equal((await request(endpoint + '?revision=' + saved.revision, { cookie: auditor })).status, 409);
      const letter = await success(url, { cookie: supervisor });
      assert.equal(letter.project, 'School improvement');
      assert.equal(letter.reference, 'COA-001');
      assert.equal(letter.location, 'Aborlan');
      assert.equal(letter.budget, '10000.00');
      assert.equal(letter.amount, '9900.00');
      assert.equal(letter.duration, '90 CD');
      assert.equal(letter.contractor, 'Test contractor');
      assert.deepEqual(Object.keys(letter.annex), ['technical', 'financial', 'others']);
      for (const [group, labels] of Object.entries(letter.annex)) {
        const expected = audited.checklist.filter(item => item.checklist_group === group);
        assert.deepEqual(labels, expected.map(item => item.label));
      }
      assert.equal(letter.annex.technical[0], philgepsCertificate);
      assert.equal(letter.annex.financial[0], 'Financial Bid Form');
      assert.equal(letter.annex.others.at(-1), 'Additional BAC document');
      assert.equal(letter.rows.length, 27);
      assert.deepEqual(letter.rows.slice(20, 26).map(row => row.remarks), [
        '10/05/26 <> 10/06/26', '000123', '10/06/26', '10/13/26', '10/07/26', '10/08/26 <> 10/12/26',
      ]);
      assert.equal(letter.rows[2].remarks, 'N/A');
      assert.equal(letter.rows[5].state, 'No');
      assert.equal(letter.rows.filter(row => row.state === 'Yes').length, 25);
      assert.deepEqual(await success(path, { cookie: auditor }), audited);
      const { record: voided } = await success(path + '/actions/void', post({
        revision: audited.revision, remarks: 'Test duplicate',
      }, auditor));
      assert.equal((await request(endpoint + '?revision=' + voided.revision, { cookie: auditor })).status, 409);
    }
  });

  await t.test('Project amendments enforce order types and update the running contract details', async () => {
    const path = `/projects/${selfAssigned.project_id}`;
    const endpoint = `${path}/amendments`;
    const extension = {
      type: 'extension', order_number: 'EO-01', order_date: '2026-11-07',
      request_letter_date: '2026-11-06', extension_days: '10',
    };
    const suspension = { type: 'suspension', order_number: 'SO-01', order_date: '2026-11-10' };
    const resumption = { type: 'resume', order_date: '2026-11-18' };
    const variation = {
      type: 'variation', order_number: 'VO-02', order_date: '2026-11-21',
      extension_days: '0', revised_contract_amount: '1,000.03',
    };
    assert.equal((await request(endpoint, post(extension, intake))).status, 403);
    for (const invalid of [
      { ...extension, revised_contract_amount: '1100' },
      { ...extension, extension_days: '0' },
      { ...extension, request_letter_date: '2026-11-31' },
      { ...suspension, extension_days: '1' },
      resumption,
      { ...resumption, order_date: '2026-11-31' },
      { ...variation, revised_contract_amount: undefined },
      { ...variation, type: ['extension', 'variation'] },
    ]) {
      assert.equal((await request(endpoint, post(invalid, auditor))).status, 400);
    }

    const add = (order) => success(endpoint, post(order, auditor), 201);
    await add(extension);
    assert.equal((await request(endpoint, post({ ...extension, order_number: ' eo-01 ' }, auditor))).status, 409);
    const { contract_details: firstSuspension } = await add(suspension);
    const suspensionId = firstSuspension.suspensions[0].id;
    const { contract_details: withSecondSuspension } = await add({
      ...suspension, order_number: 'SO-02', order_date: '2026-11-12',
    });
    const secondSuspensionId = withSecondSuspension.suspensions[1].id;
    const foreignSuspension = await success(`/projects/${project.id}/amendments`, post(suspension, auditor), 201);
    const resume = { ...resumption, suspension_id: suspensionId };
    for (const invalid of [
      { ...resume, order_number: 'RO-01' },
      { ...resume, request_letter_date: '2026-11-09' },
      { ...resume, order_date: '2026-11-09' },
      { ...resume, suspension_id: firstSuspension.extensions[0].id },
      { ...resume, suspension_id: foreignSuspension.contract_details.suspensions[0].id },
    ]) {
      assert.equal((await request(endpoint, post(invalid, auditor))).status, 400);
    }
    await add(resume);
    assert.equal((await request(endpoint, post(resume, auditor))).status, 409);
    await add(variation);
    await add({
      ...variation, order_number: 'VO-01', order_date: '2026-11-20',
      extension_days: '3', revised_contract_amount: '1000.10',
    });

    const { contract_details: details } = await success(path, { cookie: supervisor });
    assert.equal(details.original_contract_amount, '999.99');
    assert.equal(details.revised_contract_amount, '1000.03');
    assert.equal(details.commencement_date, '2026-11-05');
    assert.equal(details.original_deadline, '2027-02-03');
    assert.equal(details.revised_deadline, '2027-02-16');
    assert.deepEqual(details.extensions.map(({ order_number, extension_days }) => [order_number, extension_days]), [['EO-01', 10]]);
    assert.equal(details.extensions[0].request_letter_date, '2026-11-06');
    assert.equal(details.suspensions[0].request_letter_date, null);
    assert.deepEqual(details.suspensions.map(({ order_number }) => order_number), ['SO-01', 'SO-02']);
    assert.deepEqual(details.resumptions.map(({ order_number, suspension_order_number, suspended_days }) =>
      [order_number, suspension_order_number, suspended_days]), [[null, 'SO-01', 8]]);
    assert.deepEqual(details.variation_orders.map(({ order_number, contract_amount_delta }) => [order_number, contract_amount_delta]), [
      ['VO-01', '0.11'], ['VO-02', '-0.07'],
    ]);
    assert.equal((await success(path, { cookie: intake })).contract_details, undefined);

    const editPath = (order) => `${endpoint}/${order.id}`;
    const update = (order, fields) => success(
      editPath(order), patch({ revision: order.revision, ...fields }, auditor),
    );
    const [savedExtension] = details.extensions;
    const [savedSuspension] = details.suspensions;
    const [savedResume] = details.resumptions;
    const [, savedVariation] = details.variation_orders;
    const longerExtension = {
      type: 'extension', order_number: 'EO-01 revised', order_date: extension.order_date, extension_days: '12',
    };
    assert.equal((await request(editPath(savedExtension), patch({
      ...longerExtension, revision: savedExtension.revision,
    }, intake))).status, 403);
    assert.equal((await request(`/projects/${project.id}/amendments/${savedExtension.id}`, patch({
      ...longerExtension, revision: savedExtension.revision,
    }, auditor))).status, 404);
    await update(savedExtension, longerExtension);
    assert.equal((await request(editPath(savedExtension), patch({
      ...extension, revision: savedExtension.revision,
    }, auditor))).status, 409);
    for (const invalid of [
      { ...suspension, order_date: '2026-11-19' },
      { ...suspension, type: 'extension', extension_days: '1' },
    ]) {
      assert.equal((await request(editPath(savedSuspension), patch({
        ...invalid, revision: savedSuspension.revision,
      }, auditor))).status, 409);
    }
    const { contract_details: renamed } = await update(savedSuspension, {
      ...suspension, order_number: 'SO-01 revised', order_date: '2026-11-11', request_letter_date: '2026-11-09',
    });
    assert.equal(renamed.suspensions[0].request_letter_date, '2026-11-09');
    assert.equal(renamed.resumptions[0].suspension_order_number, 'SO-01 revised');
    assert.equal(renamed.resumptions[0].suspended_days, 7);
    await update(savedResume, { ...resume, order_date: '2026-11-19' });
    assert.equal((await request(editPath(savedVariation), patch({
      ...variation, order_number: 'vo-01', revision: savedVariation.revision,
    }, auditor))).status, 409);
    const { contract_details: edited } = await update(savedVariation, {
      ...variation, extension_days: '1', revised_contract_amount: '1100.00', request_letter_date: '2026-11-20',
    });
    assert.equal(edited.extensions[0].id, savedExtension.id);
    assert.equal(edited.extensions[0].order_number, 'EO-01 revised');
    assert.equal(edited.extensions[0].extension_days, 12);
    assert.equal(edited.extensions[0].request_letter_date, '2026-11-06');
    assert.equal(edited.suspensions[0].order_date, '2026-11-11');
    assert.equal(edited.resumptions[0].order_date, '2026-11-19');
    assert.equal(edited.resumptions[0].suspended_days, 8);
    assert.equal(edited.revised_contract_amount, '1100.00');
    assert.equal(edited.variation_orders[1].request_letter_date, '2026-11-20');
    assert.equal(edited.revised_deadline, '2027-02-19');
    const { contract_details: cleared } = await update(edited.extensions[0], { ...longerExtension, request_letter_date: '' });
    assert.equal(cleared.extensions[0].request_letter_date, null);

    const { rows: [legacy] } = await db.pool.query(`
      INSERT INTO amendments (project_id, type, order_number, order_date, recorded_by)
      VALUES ($1, 'resume', 'RO-legacy', '2026-11-20', $2) RETURNING id, revision
    `, [selfAssigned.project_id, credentials['auditor-a']]);
    const { contract_details: withLegacy } = await success(path, { cookie: supervisor });
    assert.equal(withLegacy.resumptions[1].suspension_order_number, null);
    assert.equal(withLegacy.resumptions[1].suspended_days, null);
    const { contract_details: linkedLegacy } = await update(legacy, {
      ...resumption, order_date: '2026-11-20', suspension_id: secondSuspensionId,
    });
    assert.equal(linkedLegacy.resumptions[1].order_number, null);
    assert.equal(linkedLegacy.resumptions[1].suspension_order_number, 'SO-02');
    assert.equal(linkedLegacy.resumptions[1].suspended_days, 8);
    const { rows: [retainedLegacy] } = await db.pool.query('SELECT order_number FROM amendments WHERE id = $1', [legacy.id]);
    assert.equal(retainedLegacy.order_number, 'RO-legacy');
  });

  await t.test('Letter Request comes first and appears once on each applicable checklist and saves its Date Received', async () => {
    const transactions = {};
    for (const type of ['advance', 'progress', 'final', 'retention', 'bac']) {
      const { id } = await success('/transactions', post({ project_id: project.id, type, received_on: '2026-10-02' }, auditor), 201);
      const path = `/transactions/${id}`;
      const opened = await success(path, { cookie: auditor });
      transactions[type] = opened;
      assert.equal((await request(`${path}/checklist`, patch({
        revision: opened.revision, new_label: 'letter request',
      }, auditor))).status, 400);
      const letters = opened.checklist.filter(({ label }) => label === 'Letter Request');
      assert.equal(letters.length, type === 'bac' ? 0 : 1, type);
      if (type === 'bac') continue;
      const [letter] = letters;
      assert.equal(opened.checklist[0].id, letter.id, type);
      assert.deepEqual(letter.field_definitions, [{ key: 'received_date', label: 'Date Received', kind: 'date' }]);
      await success(`${path}/checklist`, patch({
        revision: opened.revision,
        items: [{ id: letter.id, state: 'Checked', remarks: 'Letter filed', document_fields: { received_date: '2026-10-01' } }],
      }, auditor));
      const saved = await success(path, { cookie: auditor });
      assert.equal(saved.checklist.find((item) => item.id === letter.id).document_fields.received_date, '2026-10-01');
    }
    const { advance, bac, retention } = transactions;
    await db.pool.query(`
      INSERT INTO checklist_items (transaction_id, label, custom, remarks)
      SELECT id, 'Letter Request', true, 'Legacy custom letter' FROM unnest($1::int[]) AS id
    `, [[advance.id, bac.id]]);
    await db.pool.query('DELETE FROM checklist_items WHERE transaction_id = $1 AND label = $2', [retention.id, 'Letter Request']);
    await migrate(db);
    await migrate(db);

    const reloaded = await success(`/transactions/${advance.id}`, { cookie: auditor });
    const [letter, ...duplicates] = reloaded.checklist.filter(({ label }) => label === 'Letter Request');
    assert.deepEqual(duplicates, []);
    assert.equal(letter.id, advance.checklist.find(({ label }) => label === 'Letter Request').id);
    assert.equal(letter.remarks, 'Letter filed');
    assert.equal(letter.document_fields.received_date, '2026-10-01');
    assert.equal(reloaded.history.at(-1).details.checklist_removals[0].before.remarks, 'Legacy custom letter');
    const reloadedBac = await success(`/transactions/${bac.id}`, { cookie: auditor });
    assert.equal(reloadedBac.checklist.some(({ label }) => label === 'Letter Request'), false);
    const reloadedRetention = await success(`/transactions/${retention.id}`, { cookie: auditor });
    assert.equal(reloadedRetention.checklist[0].label, 'Letter Request');
    assert.deepEqual(reloadedRetention.checklist.filter(({ label }) => label === 'Letter Request').map(({ state }) => state), ['N/A']);
  });

  await t.test('Existing retention claims exclude the retired requirement from counts and new slips', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'retention', received_on: '2026-09-22',
    }, auditor), 201);
    const path = `/transactions/${id}`;
    await db.pool.query(`
      INSERT INTO checklist_items (transaction_id, label, remarks)
      VALUES ($1, 'Contractor''s request', 'Legacy note')
    `, [id]);
    const opened = await success(path, { cookie: auditor });
    const labels = ['Letter Request', 'Certificate of Final Acceptance', 'Warranty Bond'];
    assert.deepEqual(opened.checklist.map(({ label }) => label), labels);
    assert.equal((await success(path, { cookie: intake })).items_needing_compliance, labels.length);
    const { record: suspended } = await success(`${path}/actions/suspend`, post({ revision: opened.revision }, auditor));
    assert.deepEqual(suspended.history.at(-1).details.slip.items.map(({ label }) => label), labels);
  });

  await t.test('Retention claims save certificate and bond details', async () => {
    const { id } = await success('/transactions', post({ project_id: project.id, type: 'retention' }, auditor), 201);
    const path = `/transactions/${id}`;
    const retention = await success(path, { cookie: auditor });
    assert.deepEqual(retention.checklist.map(({ label, state }) => [label, state]), [
      ['Letter Request', 'Unchecked'],
      ['Certificate of Final Acceptance', 'Unchecked'],
      ['Warranty Bond', 'Unchecked'],
    ]);
    const [, certificate, bond] = retention.checklist;
    assert.deepEqual(certificate.field_definitions, [
      { key: 'issuance_date', label: 'Issuance date', kind: 'date' },
    ]);
    assert.deepEqual(bond.field_definitions, [
      { key: 'effectivity_date', label: 'Effectivity date', kind: 'date' },
      { key: 'surety_name', label: 'Surety name', kind: 'text' },
      { key: 'amount_covered', label: 'Amount covered', kind: 'amount' },
      { key: 'reference_number', label: 'Reference number', kind: 'text' },
    ]);

    const items = [
      { id: certificate.id, state: 'Checked', document_fields: { issuance_date: '2026-11-04' } },
      { id: bond.id, state: 'Checked', document_fields: {
        effectivity_date: '2026-11-05', surety_name: 'Test Surety', amount_covered: '1,234.5', reference_number: '0007',
      } },
    ];
    const save = (entries) => patch({ revision: retention.revision, items: entries }, auditor);
    const invalid = await request(`${path}/checklist`, save([
      { ...items[0], document_fields: { effectivity_date: '2026-11-05' } },
    ]));
    assert.equal(invalid.status, 400);
    await success(`${path}/checklist`, save(items));
    const reloaded = await success(path, { cookie: auditor });
    assert.deepEqual(reloaded.checklist.map(({ document_fields }) => document_fields), [
      {}, items[0].document_fields, { ...items[1].document_fields, amount_covered: '1234.50' },
    ]);
  });

  await t.test('AC-02 project transactions, restricted intake history, and audited project corrections', async () => {
    const { transactions } = await success(`/projects/${project.id}`, { cookie: otherAuditor });
    assert.ok(transactions.some((item) => item.id === record.id && item.type === 'progress'));
    const progress = await success(txPath(), { cookie: otherAuditor });
    assert.deepEqual(progress.checklist.map(({ label }) => label), [
      'Letter Request', 'Contractor SWA', 'Verified SWA', 'AIR', 'Progress Photos', 'Time Elapsed & Work Accomplished',
      'Certificate of Payment', 'Actual PERT/CPM/S-Curves', 'Materials Test Report',
      'Certificate of Material Testing', 'Quality Control Assurance', 'Previous Vouchers with SWA/AIR', 'Amendments',
    ]);
    assert.ok(progress.checklist.every(({ state, custom }) => state === 'Unchecked' && !custom));
    const order = { type: 'extension', order_number: 'PB-EO-1', order_date: '2026-11-12', extension_days: '1,003' };
    const amendmentsPath = `${txPath()}/amendments`;
    await success(`/projects/${project.id}/amendments`, post({ ...order, order_number: 'PROJECT-EO' }, auditor), 201);
    assert.equal((await request(amendmentsPath, post({ ...order, actor_id: credentials['auditor-a'] }, otherAuditor))).data.code,
      'session_account');
    assert.equal((await request(amendmentsPath, post(order, intake))).status, 403);
    const savedOrders = await success(amendmentsPath, post({ ...order, actor_id: credentials['auditor-a'] }, auditor), 201);
    assert.deepEqual(savedOrders.map(({ order_number }) => order_number), [order.order_number]);
    const updatedProgress = await success(txPath(), { cookie: otherAuditor });
    assert.equal(updatedProgress.revision, progress.revision);
    assert.deepEqual(updatedProgress.checklist, progress.checklist);
    assert.deepEqual(updatedProgress.amendments, savedOrders);
    const otherBilling = await success(`/transactions/${repeatBilling.id}`, { cookie: otherAuditor });
    assert.deepEqual(otherBilling.amendments, []);
    const projectOrders = await success(`/projects/${project.id}`, { cookie: auditor });
    assert.deepEqual(projectOrders.contract_details.extensions.map(({ order_number }) => order_number),
      ['PROJECT-EO', order.order_number]);
    assert.equal(projectOrders.contract_details.extensions.at(-1).extension_days, 1003);
    const summary = await success(txPath(), { cookie: intake });
    assert.equal(summary.checklist, undefined);
    assert.equal(summary.amendments, undefined);
    assert.equal(summary.items_needing_compliance, progress.checklist.length);
    assert.equal(summary.history[0].details, undefined);
    assert.equal((await request(`${txPath()}/checklist`, patch({ revision: summary.revision }, intake))).status, 403);
    const current = await success(`/projects/${project.id}`, { cookie: supervisor });
    const updated = await success(`/projects/${project.id}`, patch({
      revision: current.revision, contractor: 'Development fixture contractor',
    }, supervisor));
    assert.equal(updated.history[0].details.changes.contractor.after, 'Development fixture contractor');
    assert.ok(updated.transactions.some((item) => item.id === record.id));
    const referenceCorrected = await success(`/projects/${project.id}`, patch({
      revision: updated.revision, reference: 'PW-103',
    }, supervisor));
    assert.equal(referenceCorrected.title, current.title);
    const nameCorrected = await success(`/projects/${project.id}`, patch({
      revision: referenceCorrected.revision, title: 'Corrected project name',
    }, auditor));
    assert.equal(nameCorrected.reference, 'PW-103');
    assert.deepEqual(referenceCorrected.history.at(-1).details.changes, {
      reference: { before: 'PW-101', after: 'PW-103' },
    });
    assert.equal(referenceCorrected.history.at(-1).actor_name, 'Supervisor');
    assert.deepEqual(nameCorrected.history.at(-1).details.changes, {
      title: { before: current.title, after: 'Corrected project name' },
    });
    assert.equal(nameCorrected.history.at(-1).actor_name, 'Auditor A');
    assert.equal((await request(`/projects/${project.id}`, patch({
      revision: referenceCorrected.revision, title: 'Stale title',
    }, auditor))).status, 409);

    assert.equal((await success(`/projects/${project.id}`, { cookie: intake })).contractor, undefined);
  });

  await t.test('Progress Billing document details preserve dates and signed slippage and calculate certificate amounts', async () => {
    const path = `/transactions/${repeatBilling.id}`;
    const billing = await success(path, { cookie: auditor });
    const values = {
      'Verified SWA': { date: '2026-11-12', start_date: '2026-10-01', end_date: '2026-10-31', progress: '52.25', amount: '500000.00' },
      AIR: { date: '2026-11-14', progress: '51.50' },
      'Time Elapsed & Work Accomplished': { time_elapsed: '1057.25', slippage: '-1005.75' },
      'Certificate of Payment': {
        gross: '500000.00', liquidated_damage: '50.00', adjusted_gross: '499950.00', recoupment: '5000.00',
        retention: '49995.00', vat: '22319.20', ewt: '8927.68', accounts_payable: '2500.00',
        gravel_sand_taxes: '12.34', other_deductions: '56.78', net_amount: '411139.00',
      },
      'Materials Test Report': { date: '2026-11-01' },
      'Certificate of Material Testing': { date_issued: '2026-11-02' },
      'Quality Control Assurance': { start_date: '2026-10-01', end_date: '2026-10-31' },
      'Letter Request': { received_date: '2026-10-02' },
    };
    const items = billing.checklist.filter(({ field_definitions }) => field_definitions.length).map((item) => {
      assert.deepEqual(item.field_definitions.map(({ key }) => key), Object.keys(values[item.label]));
      return { id: item.id, state: item.state, document_fields: values[item.label] };
    });
    assert.equal(items.length, Object.keys(values).length);
    const save = (entries) => patch({ revision: billing.revision, items: entries }, auditor);
    const air = items.find(({ document_fields }) => document_fields === values.AIR);
    for (const document_fields of [
      { progress: '-1' }, { progress: '100.01' }, { progress: '51.555' }, { date: '2026-02-29' }, { gross: '1.00' },
    ]) {
      assert.equal((await request(`${path}/checklist`, save([{ ...air, document_fields }]))).status, 400);
    }
    air.document_fields = { ...values.AIR, progress: '51.5' };
    const elapsed = items.find(({ document_fields }) => document_fields === values['Time Elapsed & Work Accomplished']);
    assert.equal((await request(`${path}/checklist`, save([
      { ...elapsed, document_fields: { time_elapsed: '10,57.25' } },
    ]))).status, 400);
    elapsed.document_fields = { time_elapsed: '1,057.25', slippage: '-1,005.75' };
    const certificate = items.find(({ document_fields }) => document_fields === values['Certificate of Payment']);
    certificate.document_fields = { ...certificate.document_fields, adjusted_gross: '480,000', vat: '0.00', net_amount: '1.00' };
    await success(`${path}/checklist`, save(items));
    const reloaded = await success(path, { cookie: auditor });
    for (const item of reloaded.checklist.filter(({ field_definitions }) => field_definitions.length)) {
      assert.deepEqual(item.document_fields, values[item.label]);
    }
    assert.equal(reloaded.history.at(-1).details.changes.length, items.length);
  });

  await t.test('Final Billing adds VSWA as of Expiry to Progress and saves Completion fields in one checklist', async () => {
    const { id: project_id } = await success('/projects', post({
      reference: 'PW-FINAL', title: 'Final billing fixture', contractor: 'Test contractor', contract_amount: '5000',
    }, auditor), 201);
    const register = async (type) => {
      const { id } = await success('/transactions', post({ project_id, type }, auditor), 201);
      return success(`/transactions/${id}`, { cookie: auditor });
    };
    const progress = await register('progress');
    const billing = await register('final');
    const path = `/transactions/${billing.id}`;
    const definition = ({ label, field_definitions }) => [label, field_definitions];
    const expected = progress.checklist.map(definition);
    for (const [source, expiry] of expiryPairs) {
      const index = expected.findIndex(([label]) => label === source);
      expected.splice(index, 0, [expiry, expected[index][1]]);
    }
    assert.deepEqual(billing.checklist.filter(item => item.checklist_group === 'progress').map(definition), expected);
    assert.ok(billing.checklist.every(item => !item.custom && item.state === 'Unchecked'));
    const completion = billing.checklist.slice(expected.length);
    assert.ok(completion.every(item => item.checklist_group === 'completion'));
    const bond = (await register('bac')).checklist.find(item => item.label === 'Performance Security');
    assert.deepEqual(completion.map(item => [item.label, item.field_definitions.map(field => field.key)]), [
      ['Request for Final Inspection', []],
      ['Certificate of Acceptance (End User)', ['date']],
      ['Certificate of Completion/Provisional Acceptance', ['date']],
      ['Warranty after Completion', bond.field_definitions.map(field => field.key)],
      ['Affidavit of No Pending Claims', ['date']],
      ['Affidavit of Quit Claim', ['date']],
      ['Certificate of Negative Slippage', ['date']],
      ['Certificate of No Negative Slippage', ['date']],
      ['Computation of Liquidated Damages', ['amount']],
      ['As Built Plan', []],
      ['PTO Certification on Aggregates Paid', ['quantity']],
      ['BIR Tax Clearance for Final Settlement', ['amount']],
      ['Certificate of Turnover', []],
    ]);
    assert.deepEqual(completion[3].field_definitions, bond.field_definitions);
    const save = items => patch({ revision: billing.revision, items }, auditor);
    const change = (label, document_fields) => ({
      id: billing.checklist.find(item => item.label === label).id, state: 'Checked', document_fields,
    });
    for (const item of [
      change('VSWA as of Expiry', { progress: '100.01' }),
      change('Certificate of Turnover', { date: '2026-10-15' }),
      change('Affidavit of Quit Claim', { date: '2026-02-29' }),
      change('PTO Certification on Aggregates Paid', { quantity: '-0.5' }),
      change('BIR Tax Clearance for Final Settlement', { amount: '100.123' }),
    ]) assert.equal((await request(`${path}/checklist`, save([item]))).status, 400);

    const warranty = {
      effectivity_date: '2026-11-12', surety_name: 'Test Surety', reference: 'W-01', includes_after_completion: false,
    };
    const expirySwa = {
      date: '2026-10-01', start_date: '2026-09-01', end_date: '2026-09-30', progress: '85.25', amount: '4262.50',
    };
    const verifiedSwa = {
      date: '2026-11-01', start_date: '2026-10-01', end_date: '2026-10-31', progress: '100.00', amount: '5000.00',
    };
    const entries = [
      change('AIR as of Expiry', { date: '2026-10-01', progress: '85.25' }),
      change('Statement of Time Elapsed as of Expiry', { time_elapsed: '100', slippage: '-14.75' }),
      change('Time Elapsed & Work Accomplished', { time_elapsed: '110', slippage: '0' }),
      change('VSWA as of Expiry', expirySwa),
      change('Verified SWA', verifiedSwa),
      change('AIR', { date: '2026-11-01', progress: '100' }),
      change('Certificate of Completion/Provisional Acceptance', { date: '2026-11-11' }),
      change('Warranty after Completion', warranty),
      change('PTO Certification on Aggregates Paid', { quantity: '1,200.125' }),
      change('Computation of Liquidated Damages', { amount: '1,200.5' }),
      change('BIR Tax Clearance for Final Settlement', { amount: '45' }),
    ];
    const order = { type: 'extension', order_number: 'FB-1', order_date: '2026-11-10', extension_days: '2' };
    const orders = await success(`${path}/amendments`, post(order, auditor), 201);
    await success(`${path}/checklist`, save(entries));
    const saved = await success(path, { cookie: supervisor });
    assert.deepEqual(saved.amendments, orders);
    assert.equal(saved.project_summary.project_status, 'Complete');
    assert.deepEqual(entries.map(({ id }) => saved.checklist.find(row => row.id === id).document_fields), [
      { date: '2026-10-01', progress: '85.25' },
      { time_elapsed: '100', slippage: '-14.75' }, { time_elapsed: '110', slippage: '0' },
      expirySwa, verifiedSwa,
      { date: '2026-11-01', progress: '100.00' }, { date: '2026-11-11' }, warranty,
      { quantity: '1200.125' }, { amount: '1200.50' }, { amount: '45.00' },
    ]);
    const summary = await success(path, { cookie: intake });
    assert.equal(summary.checklist, undefined);
    assert.equal(summary.items_needing_compliance, billing.checklist.length - entries.length);
    const { record: suspended } = await success(`${path}/actions/suspend`, post({ revision: saved.revision }, auditor));
    assert.deepEqual(suspended.history.at(-1).details.slip.items.map(item => item.label),
      billing.checklist.filter(row => !entries.some(entry => entry.id === row.id)).map(row => row.label));
  });

  await t.test('An existing two-tab Final Billing receives the expiry rows once without changing Verified SWA', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'final', obligation_request_reference: 'Prior two-tab checklist',
    }, auditor), 201);
    await db.pool.query("DELETE FROM checklist_items WHERE transaction_id = $1 AND label LIKE '%as of Expiry'", [id]);
    await db.pool.query("UPDATE checklist_items SET remarks = 'Original' WHERE transaction_id = $1 AND label = 'Verified SWA'", [id]);
    const open = () => success(`/transactions/${id}`, { cookie: auditor });
    const { checklist, revision } = await open();
    const verified = checklist.findIndex(item => item.label === 'Verified SWA');
    for (const [source, expiry] of expiryPairs) {
      const index = checklist.findIndex(item => item.label === source);
      assert.equal(checklist[index - 1].label, expiry);
      assert.equal(checklist[index - 1].state, 'N/A');
      assert.deepEqual(checklist[index - 1].field_definitions, checklist[index].field_definitions);
    }
    assert.equal(checklist[verified].remarks, 'Original');
    assert.equal((await open()).revision, revision);
  });

  await t.test('Opening an older Final Billing concurrently adds each missing requirement once and preserves evidence', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'final', obligation_request_reference: 'Legacy final fixture',
    }, auditor), 201);
    const path = `/transactions/${id}`;
    await db.pool.query(`DELETE FROM checklist_items WHERE transaction_id = $1
      AND label NOT IN ('Letter Request', 'Certificate of Payment')`, [id]);
    const { rows: [certificate] } = await db.pool.query(`
      UPDATE checklist_items SET state = 'Checked', remarks = 'Original', document_fields = '{"gross":"250.00"}'
      WHERE transaction_id = $1 AND label = 'Certificate of Payment' RETURNING id
    `, [id]);
    await db.pool.query(`
      INSERT INTO checklist_items (transaction_id, label, custom, remarks) VALUES
        ($1, 'Development fixture — sample requirement A', false, NULL),
        ($1, 'Development fixture — sample requirement B', false, 'Preserve this note'),
        ($1, 'Additional document', true, NULL)
    `, [id]);
    const open = cookie => success(path, { cookie });
    const before = await open(intake);
    const [updated, concurrent] = await Promise.all([open(auditor), open(otherAuditor)]);
    assert.deepEqual(updated.checklist, concurrent.checklist);
    assert.equal(updated.revision, before.revision + 1);
    assert.equal((await open(auditor)).revision, updated.revision);
    assert.equal(updated.history.at(-1).actor_name, 'Database migration');
    const rows = updated.checklist;
    const payment = rows.find(item => item.id === certificate.id);
    assert.equal(payment.remarks, 'Original');
    assert.equal(payment.document_fields.gross, '250.00');
    assert.equal(payment.state, 'Checked');
    assert.deepEqual(rows.filter(item => item.label.startsWith('Development fixture')).map(item => item.remarks),
      ['Preserve this note']);
    assert.equal(rows.filter(item => item.custom && item.label === 'Additional document').length, 1);
    assert.deepEqual(rows.filter(item => references.checklists.final.includes(item.label)).map(item => item.label),
      references.checklists.final);
    assert.ok(rows.filter(item => item.checklist_group === 'completion').every(item => item.state === 'N/A'));
    assert.equal((await open(intake)).items_needing_compliance, rows.filter(item => item.state === 'Unchecked').length);
  });

  await t.test('Audited and voided Final Billings keep their historical checklists', async () => {
    for (const action of ['certify', 'void']) {
      const { id } = await success('/transactions', post({
        project_id: project.id, type: 'final', obligation_request_reference: 'Historical ' + action,
      }, auditor), 201);
      const path = `/transactions/${id}`;
      const { revision } = await success(path, { cookie: supervisor });
      await db.pool.query(`DELETE FROM checklist_items WHERE transaction_id = $1 AND label <> 'Letter Request'`, [id]);
      const { record: closed } = await success(`${path}/actions/${action}`, post({
        revision, remarks: 'Historical fixture', justification: 'Reviewed the legacy checklist',
      }, supervisor));
      const reopened = await success(path, { cookie: auditor });
      assert.deepEqual(reopened.checklist.map(item => item.label), ['Letter Request']);
      assert.equal(reopened.revision, closed.revision);
      assert.equal(reopened.history.at(-1).kind, action);
    }
  });

  await t.test('Final Billing preserves earlier manual values and saves and resets certificate overrides', async () => {
    const { id } = await success('/transactions', post({ project_id: project.id, type: 'final' }, auditor), 201);
    const path = `/transactions/${id}`;
    let billing = await success(path, { cookie: auditor });
    const certificate = (record) => record.checklist.find(({ label }) => label === 'Certificate of Payment');
    const { id: certificateId, field_definitions } = certificate(billing);
    assert.deepEqual(field_definitions.filter(({ computed }) => computed).map(({ key }) => key),
      ['adjusted_gross', 'retention', 'vat', 'ewt', 'net_amount']);

    const legacy = { gross: '10.00', vat: '1.00', net_amount: '9.00' };
    await db.pool.query('UPDATE checklist_items SET custom = true, document_fields = $2 WHERE id = $1', [certificateId, legacy]);
    await migrate(db);
    billing = await success(path, { cookie: auditor });
    assert.equal(billing.checklist.filter(({ label }) => label === 'Certificate of Payment').length, 1);
    assert.deepEqual(certificate(billing).document_fields, {
      ...legacy, adjusted_gross: '10.00', retention: '1.00', ewt: '0.18', vat_overridden: true, net_amount_overridden: true,
    });
    const change = (document_fields) => patch({
      revision: billing.revision, items: [{ id: certificateId, state: 'Checked', document_fields }],
    }, auditor);
    const save = (document_fields) => success(`${path}/checklist`, change(document_fields));
    for (const invalid of [{ vat_overridden: 'yes' }, { gross_overridden: true }, { vat: '0.123' }]) {
      assert.equal((await request(`${path}/checklist`, change(invalid))).status, 400);
    }
    billing = await save({
      gross: '100', liquidated_damage: '10', adjusted_gross: '80', adjusted_gross_overridden: true,
      retention: '1.25', retention_overridden: true, vat: '2', ewt: '0.95', ewt_overridden: true,
      net_amount: '-7.77', recoupment: '3', accounts_payable: '2',
    });
    const overridden = {
      gross: '100.00', liquidated_damage: '10.00', adjusted_gross: '80.00', adjusted_gross_overridden: true,
      recoupment: '3.00', retention: '1.25', retention_overridden: true, vat: '2.00', vat_overridden: true,
      ewt: '0.95', ewt_overridden: true, accounts_payable: '2.00', net_amount: '-7.77', net_amount_overridden: true,
    };
    assert.deepEqual(certificate(await success(path, { cookie: auditor })).document_fields, overridden);
    assert.deepEqual(billing.history.at(-1).details.changes[0].after.document_fields, overridden);

    billing = await save({ net_amount_overridden: false });
    assert.equal(certificate(billing).document_fields.net_amount, '80.80');
    billing = await save({ retention_overridden: false, vat_overridden: false, ewt_overridden: false });
    assert.equal(certificate(billing).document_fields.adjusted_gross, '80.00');
    assert.equal(certificate(billing).document_fields.net_amount, '72.00');
    billing = await save({ adjusted_gross_overridden: false, adjusted_gross: '0.56' });
    assert.deepEqual(certificate(billing).document_fields, {
      gross: '100.00', liquidated_damage: '10.00', adjusted_gross: '90.00', recoupment: '3.00',
      retention: '9.00', vat: '4.02', ewt: '1.61', accounts_payable: '2.00', net_amount: '70.37',
    });

    await db.pool.query('DELETE FROM checklist_items WHERE id = $1', [certificateId]);
    await migrate(db);
    await migrate(db);
    const migrated = await success(path, { cookie: auditor });
    assert.equal(migrated.checklist.filter(({ label }) => label === 'Certificate of Payment').length, 1);
    assert.equal(certificate(migrated).state, 'N/A');
    assert.equal(migrated.revision, billing.revision + 1);
  });

  await t.test('Project voucher uses the latest registered billing with applicable certificate amounts', async () => {
    const { id } = await success('/projects', post({
      reference: 'PW-VOUCHER', title: 'Voucher fixture project', contractor: 'Test contractor', contract_amount: '1000',
    }, auditor), 201);
    const projectPath = `/projects/${id}`;
    const voucher = async (cookie = auditor) => (await success(projectPath, { cookie })).voucher;
    const register = async (type, received_on) => {
      const billing = await success('/transactions', post({ project_id: id, type, received_on }, auditor), 201);
      return `/transactions/${billing.id}`;
    };
    const saveCertificate = async (path, document_fields, state = 'Checked') => {
      const billing = await success(path, { cookie: auditor });
      const certificate = billing.checklist.find(({ label }) => label === 'Certificate of Payment');
      return success(`${path}/checklist`, patch({
        revision: billing.revision, items: [{ id: certificate.id, state, document_fields }],
      }, auditor));
    };

    assert.equal(await voucher(), null);
    const progress = await register('progress', '2026-11-08');
    await saveCertificate(progress, { accounts_payable: '1.01' });
    assert.equal((await voucher()).others, '1.01');
    await saveCertificate(progress, {
      gross: '1000', liquidated_damage: '10', recoupment: '20', retention: '3.33', retention_overridden: true,
      vat: '0', vat_overridden: true, ewt: '2', ewt_overridden: true, gravel_sand_taxes: '0.03', other_deductions: '0.02',
    });
    const progressVoucher = {
      gross: '1000.00', liquidated_damage: '10.00', adjusted_gross: '990.00', recoupment: '20.00',
      retention: '3.33', vat: '0.00', ewt: '2.00', gravel_sand_taxes: '0.03', others: '1.03',
      deductions: '36.39', net_amount: '963.61',
    };
    assert.deepEqual(await voucher(supervisor), progressVoucher);
    assert.deepEqual((await success(progress, { cookie: supervisor })).voucher, progressVoucher);
    assert.equal((await success(progress, { cookie: intake })).voucher, undefined);
    assert.equal(await voucher(intake), undefined);

    const final = await register('final', '2026-11-01');
    assert.deepEqual(await voucher(), progressVoucher);
    await saveCertificate(final, { net_amount_overridden: true });
    assert.deepEqual(await voucher(), progressVoucher);
    const savedFinal = await saveCertificate(final, { recoupment: '0.01', net_amount: '-99999999999999.01' });
    await saveCertificate(progress, { recoupment: '21' });
    const newest = await register('progress', '2026-11-09');
    assert.equal((await success(newest, { cookie: auditor })).voucher, null);
    await saveCertificate(newest, { gross: '50' }, 'N/A');
    assert.equal((await success(newest, { cookie: auditor })).voucher, null);
    assert.equal((await success(progress, { cookie: auditor })).voucher.net_amount, '962.61');
    assert.equal(savedFinal.voucher.net_amount, '-99999999999999.01');
    assert.deepEqual(await voucher(), {
      gross: null, liquidated_damage: null, adjusted_gross: null, recoupment: '0.01',
      retention: null, vat: null, ewt: null, gravel_sand_taxes: null, others: null,
      deductions: '0.01', net_amount: '-99999999999999.01',
    });

    await success(`${final}/actions/void`, post({ revision: savedFinal.revision, remarks: 'Duplicate final billing' }, auditor));
    assert.deepEqual(await voucher(), { ...progressVoucher, recoupment: '21.00', deductions: '37.39', net_amount: '962.61' });
  });

  await t.test('The Progress Billing upgrade adds a single Amendments row to older checklists', async () => {
    const path = `/transactions/${repeatBilling.id}`;
    await db.pool.query("DELETE FROM checklist_items WHERE transaction_id = $1 AND label = 'Amendments'", [
      repeatBilling.id,
    ]);
    const before = await success(path, { cookie: auditor });
    await migrate(db);
    await migrate(db);
    const upgraded = await success(path, { cookie: auditor });
    const amendmentRows = upgraded.checklist.filter(({ label }) => label === 'Amendments');
    assert.equal(amendmentRows.length, 1);
    assert.equal(amendmentRows[0].state, 'N/A');
    assert.equal(upgraded.revision, before.revision + 1);
    assert.equal(upgraded.history.at(-1).details.changes[0].after.id, amendmentRows[0].id);
    assert.deepEqual(upgraded.amendments, []);
  });

  await t.test('Authorized transaction notes edits can be reopened and cleared', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'advance', received_on: '2026-10-03', notes: 'Intake note',
    }, auditor), 201);
    const path = `/transactions/${id}`;
    const original = await success(path, { cookie: supervisor });
    const notes = 'Followed up with the project engineer.';
    const edit = { revision: original.revision, notes, actor_id: credentials.supervisor };
    assert.equal((await request(path, patch(edit, intake))).status, 403);
    const wrongAccount = await request(path, patch(edit, auditor));
    assert.equal(wrongAccount.status, 403);
    assert.equal(wrongAccount.data.code, 'session_account');
    const updated = await success(path, patch(edit, supervisor));
    assert.equal((await success(path, { cookie: auditor })).notes, notes);
    assert.equal((await success(path, { cookie: intake })).notes, undefined);
    assert.equal(updated.history.at(-1).actor_name, 'Supervisor');
    assert.deepEqual(updated.history.at(-1).details.changes.notes, { before: 'Intake note', after: notes });
    assert.equal((await request(path, patch({ ...edit, notes: '' }, supervisor))).status, 409);
    await success(path, patch({ ...edit, revision: updated.revision, notes: '' }, supervisor));
    assert.equal((await success(path, { cookie: auditor })).notes, null);
  });

  await t.test('Browser checklist saves are attributed only to the expected signed-in auditor', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'advance', received_on: '2026-11-20',
    }, auditor), 201);
    const path = `/transactions/${id}`;
    const original = await success(path, { cookie: auditor });
    const body = {
      actor_id: credentials['auditor-a'], revision: original.revision,
      items: [{ id: original.checklist[0].id, state: 'Checked', remarks: 'Browser checklist draft' }],
    };
    const openedAsOther = await request(`${path}?account_id=${body.actor_id}`, { cookie: otherAuditor });
    assert.equal(openedAsOther.status, 403);
    assert.equal(openedAsOther.data.code, 'session_account');
    assert.equal(openedAsOther.data.checklist, undefined);
    const rejected = await request(`${path}/checklist`, patch(body, otherAuditor));
    assert.equal(rejected.status, 403);
    assert.equal((await success(path, { cookie: auditor })).revision, original.revision);

    const saved = await success(`${path}/checklist`, patch(body, auditor));
    assert.equal(saved.checklist[0].state, 'Checked');
    assert.equal(saved.checklist[0].remarks, 'Browser checklist draft');
    assert.equal(saved.history.at(-1).actor_name, 'Auditor A');
  });

  await t.test('AC-03 three checklist states, custom items and exact slip contents', async () => {
    record = await read();
    record = await success(`${txPath()}/checklist`, patch({
      revision: record.revision,
      items: [
        { id: record.checklist[0].id, state: 'Checked', compliance_reasons: ['Has discrepancy'] },
        ...record.checklist.slice(1).map(({ id }) => ({ id, state: 'N/A' })),
      ],
      new_label: 'Development fixture <custom requirement>',
      actual_on: '2026-11-10',
    }, auditor));
    assert.equal(record.latest_action_on, '2026-11-10');
    const custom = record.checklist.find((item) => item.custom);
    assert.equal(custom.state, 'Unchecked');
    const summary = await success(txPath(), { cookie: intake });
    assert.equal(summary.items_needing_compliance, 1);
    assert.equal(summary.checklist, undefined);
    const complianceDetails = 'Provide the <signed> copy.\nInclude both pages.';
    record = await success(`${txPath()}/checklist`, patch({
      revision: record.revision,
      items: [{
        id: custom.id, state: 'Unchecked', remarks: 'Internal checklist note',
        compliance_reasons: ['Lacking signature/s', 'Not attached'], compliance_details: complianceDetails,
      }],
    }, auditor));
    const compliance = (await read()).checklist.find(({ id }) => id === custom.id);
    assert.deepEqual(compliance.compliance_reasons, ['Not attached', 'Lacking signature/s']);
    assert.equal(compliance.compliance_details, complianceDetails);
    const event = await act('suspend', otherAuditor, { actual_on: '2026-11-08' });
    assert.equal(record.status, 'Suspended');
    assert.equal(record.latest_action_on, '2026-11-08');
    const suspension = record.history.find((entry) => entry.id === event);
    assert.equal(suspension.actor_id, credentials['auditor-b']);
    assert.equal(record.history.at(-2).kind, 'checklist');
    assert.equal(suspension.details.slip.items.length, 1);
    assert.equal(suspension.details.slip.items[0].remarks,
      'Not attached, Lacking signature/s\nProvide the <signed> copy.\nInclude both pages.');
    firstSlipPath = `${txPath()}/slips/${event}`;
    firstSlip = await success(firstSlipPath, { cookie: auditor });
    assert.match(firstSlip, /<dt>Project reference number<\/dt><dd>PW-103<\/dd>/);
    assert.match(firstSlip, /<h2>Needing compliance:<\/h2>/);
    assert.equal(firstSlip.includes(record.reference), false);
    assert.doesNotMatch(firstSlip, /Development fixture · For testing only/);
    assert.match(firstSlip, /&lt;custom requirement&gt;/);
    assert.match(firstSlip, /Not attached, Lacking signature\/s<br>Provide the &lt;signed&gt; copy\.<br>Include both pages\./);
    assert.doesNotMatch(firstSlip, /sample requirement [AB]|Internal checklist note|Has discrepancy/);
    assert.equal((await request(firstSlipPath, { cookie: intake })).status, 403);
    assert.equal((await success(txPath(), { cookie: intake })).history.at(-1).details, undefined);
  });

  await t.test('AC-04 slip is reproduced after checklist edits and a new form is loaded', async () => {
    record = await success(`${txPath()}/checklist`, patch({
      revision: record.revision, items: [
        {
          id: record.checklist.find((item) => item.custom).id, state: 'Checked', remarks: 'Later assessment',
          compliance_reasons: [], compliance_details: null,
        },
      ],
    }, auditor));
    references.layout = references.layout.replace('Suspension slip', 'Different print title');
    assert.equal(await success(firstSlipPath, { cookie: auditor }), firstSlip);
  });

  await t.test('AC-05 resubmission preserves checklist and requires explicit resumption', async () => {
    await act('resubmit', intake);
    assert.equal(record.status, 'Resubmitted');
    for (const kind of ['start', 'certify']) {
      const premature = await request(`${txPath()}/actions/${kind}`, post({ revision: record.revision }, auditor));
      assert.equal(premature.status, 409);
    }
    await act('resume', auditor);
    assert.equal(record.status, 'Under Audit');
    assert.equal(record.checklist.find((item) => item.custom).state, 'Checked');
    const empty = await request(`${txPath()}/actions/suspend`, post({ revision: record.revision }, auditor));
    assert.equal(empty.status, 400);
    record = await success(`${txPath()}/checklist`, patch({
      revision: record.revision, new_label: 'Development fixture second deficiency',
    }, auditor));
    const second = record.checklist.find(({ label }) => label === 'Development fixture second deficiency');
    const secondEvent = await act('suspend', auditor, { item_remarks: { [second.id]: 'Old per-slip override' } });
    const secondSlip = record.history.find(({ id }) => id === secondEvent).details.slip;
    assert.deepEqual(secondSlip.items, [{ label: second.label, remarks: null }]);
    await act('resubmit', auditor);
    await act('resume', supervisor);
    assert.equal(record.history.filter((entry) => entry.has_slip).length, 2);
  });

  await t.test('AC-06 certification warns by requiring justification, captures identity and ends audit flow', async () => {
    const missing = await request(`${txPath()}/actions/certify`, post({ revision: record.revision }, supervisor));
    assert.equal(missing.status, 400);
    await act('certify', supervisor, {
      certified_amount: '1,234.5', justification: 'Development fixture justification', actual_on: '2026-11-11',
      actor_id: credentials['auditor-a'],
    });
    assert.equal(record.status, 'Audited');
    const certification = record.history.at(-1);
    assert.equal(certification.actor_id, credentials.supervisor);
    assert.equal(certification.details.certified_amount, '1234.50');
    assert.equal(certification.details.figures, '₱1,234.50');
    assert.match(certification.details.words, /fifty centavos/);
    assert.equal((await request(`${txPath()}/actions/resume`, post({ revision: record.revision }, auditor))).status, 409);
    const intakeRecord = await success(txPath(), { cookie: intake });
    assert.equal(intakeRecord.history.at(-1).details, undefined);
  });

  await t.test('AC-07 ordered history, concurrent corrections, immutable certification and duplicate void', async () => {
    const results = await Promise.all([
      request(txPath(), patch({ revision: record.revision, reference: 'Fixture corrected A' }, auditor)),
      request(txPath(), patch({ revision: record.revision, reference: 'Fixture corrected B' }, otherAuditor)),
    ]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(results.find(({ status }) => status === 409).data.code, 'revision');
    record = await read();
    assert.equal(record.history.at(-1).details.changes.reference.before, generatedReference);
    assert.equal(record.history.at(-1).details.changes.reference.after, record.reference);
    assert.equal(record.history.find((entry) => entry.kind === 'certify').details.certified_amount, '1234.50');
    assert.equal(record.latest_action_on, '2026-11-11');
    assert.ok(record.history.every((entry) => entry.actor_id && entry.actual_on && entry.recorded_at));
    await assert.rejects(db.pool.query('UPDATE audit_events SET details = details WHERE transaction_id = $1', [record.id]), /immutable/);
    assert.equal((await request(`${txPath()}/actions/void`, post({ revision: record.revision }, auditor))).status, 400);
    await act('void', auditor, { remarks: 'Development fixture duplicate', actual_on: '2026-11-12' });
    assert.equal(record.voided, true);
    assert.equal(record.status, 'Audited');
    const { transactions } = await success(`/projects/${project.id}`, { cookie: intake });
    assert.equal(transactions.find((entry) => entry.id === record.id).voided, true);
    assert.ok((await success('/transactions', { cookie: intake })).every((entry) => entry.id !== record.id));
    const exact = await success(`/transactions?q=${encodeURIComponent(record.reference)}`, { cookie: intake });
    assert.equal(exact.find((entry) => entry.id === record.id).voided, true);
    assert.equal(await success(firstSlipPath, { cookie: auditor }), firstSlip);
  });

  await t.test('AC-08 server permissions, PIN validation, lockout and inactive sessions', async () => {
    assert.equal((await request('/transactions')).status, 401);
    assert.equal((await request('/transactions', { cookie: admin })).status, 403);
    assert.equal((await request(`/projects/${project.id}`, { cookie: admin })).status, 403);
    assert.equal((await request(txPath(), { cookie: admin })).status, 403);
    assert.equal((await login('lockout', '123')).status, 400);
    for (let i = 1; i <= 5; i++) {
      assert.equal((await login('lockout', '4444')).status, i === 5 ? 423 : 401);
    }
    assert.equal((await login('lockout')).status, 423);
    const lock = await db.pool.query(`
      SELECT EXTRACT(EPOCH FROM (locked_until - clock_timestamp()))::integer AS seconds
      FROM accounts WHERE username = 'lockout'
    `);
    assert.ok(lock.rows[0].seconds >= 895 && lock.rows[0].seconds <= 900);
    await db.pool.query("UPDATE accounts SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE username = 'lockout'");
    const unlocked = await login('lockout');
    assert.equal(unlocked.status, 200);
    await db.pool.query(`
      UPDATE sessions SET last_seen_at = clock_timestamp() - INTERVAL '60 minutes' WHERE account_id = $1
    `, [credentials.lockout]);
    assert.equal((await request('/session', { cookie: unlocked.cookie })).status, 401);
    const active = await login('lockout');
    await db.pool.query('UPDATE accounts SET active = false WHERE id = $1', [credentials.lockout]);
    assert.equal((await request('/session', { cookie: active.cookie })).status, 401);
  });

  await t.test('BAC groups follow the checklist copied into the transaction', async () => {
    const expected = [
      ['APP/SPP', 'preparation'],
      ['Development fixture — alternate procurement requirement', 'preparation'],
      ['Checklist of Requirements', 'preparation'],
      [philgepsCertificate, 'technical'],
      ['Statement of all ongoing government and private contracts', 'technical'],
      ['Financial Bid Form', 'financial'],
      ['Development fixture — alternate financial requirement', 'financial'],
      ['Cash Flow by the Quarter & Payments Schedule', 'financial'],
      ['Latest Income Tax Return', 'technical'],
      ['PPMP', 'others'],
    ];
    const defaultBac = references.checklists.bac;
    references.checklists.bac = [
      ...expected.map(([label]) => label).filter((label) => label !== philgepsCertificate),
      philgepsCertificate, retiredBacRequirement,
    ];
    let transaction;
    try {
      transaction = await success('/transactions', post({
        project_id: project.id, type: 'bac', reference: 'Development fixture — alternate BAC checklist',
      }, auditor), 201);
    } finally {
      references.checklists.bac = defaultBac;
    }
    const path = `/transactions/${transaction.id}`;
    const initial = await success(path, { cookie: auditor });
    assert.deepEqual(initial.checklist.map(({ label, checklist_group }) => [label, checklist_group]), expected);

    const saved = await success(`${path}/checklist`, patch({ revision: initial.revision, new_label: 'APP/SPP' }, auditor));
    const custom = saved.checklist.find((item) => item.custom);
    assert.equal(custom.checklist_group, 'others');
  });

  await t.test('BAC migration removes the retired standard requirement and preserves saved audit evidence', async () => {
    const { id } = await success('/transactions', post({
      project_id: project.id, type: 'bac', received_on: '2026-11-14',
    }, auditor), 201);
    const path = `/transactions/${id}`;
    const { rows: [retired] } = await db.pool.query(`
      INSERT INTO checklist_items (transaction_id, label) VALUES ($1, $2) RETURNING id
    `, [id, retiredBacRequirement]);
    const initial = await success(path, { cookie: auditor });
    const certificate = initial.checklist.find(({ label }) => label === philgepsCertificate);
    const saved = await success(`${path}/checklist`, patch({
      revision: initial.revision,
      items: [
        { id: certificate.id, state: 'Checked', remarks: 'Verified certificate' },
        { id: retired.id, state: 'Unchecked', remarks: 'Earlier suspension ground' },
      ],
      new_label: 'Development fixture — custom permit',
    }, auditor));
    const { record: suspended, event_id: eventId } = await success(`${path}/actions/suspend`, post({
      revision: saved.revision, actual_on: '2026-11-15',
    }, auditor));
    const slipPath = `${path}/slips/${eventId}`;
    const slip = await success(slipPath, { cookie: auditor });
    assert.ok(slip.includes(retiredBacRequirement));

    await migrate(db);
    await migrate(db);

    const migrated = await success(path, { cookie: auditor });
    assert.equal(migrated.revision, suspended.revision + 1);
    assert.equal(migrated.checklist.find(({ checklist_group }) => checklist_group === 'technical').id, certificate.id);
    assert.deepEqual(migrated.checklist, suspended.checklist.filter((item) => item.id !== retired.id));
    assert.equal(migrated.history.length, suspended.history.length + 1);
    assert.deepEqual(migrated.history.slice(0, -1), suspended.history);
    const migration = migrated.history.at(-1);
    assert.equal(migration.kind, 'checklist');
    assert.equal(migration.actor_id, null);
    assert.equal(migration.actor_name, 'Database migration');
    assert.ok(migration.actual_on && migration.recorded_at);
    assert.deepEqual(migration.details.checklist_removals, [{
      before: {
        id: retired.id, label: retiredBacRequirement, state: 'Unchecked', remarks: 'Earlier suspension ground',
        custom: false, document_fields: {}, compliance_reasons: [], compliance_details: null,
      },
      after: null,
    }]);
    assert.equal(await success(slipPath, { cookie: auditor }), slip);
    assert.equal((await db.pool.query('SELECT id FROM checklist_items WHERE id = $1', [retired.id])).rowCount, 0);
    assert.equal((await request(`${path}/checklist`, patch({
      revision: suspended.revision, items: [{ id: retired.id, state: 'Checked' }],
    }, auditor))).status, 409);
  });

  await t.test('Projects reuse saved contractors and failed creation leaves the list unchanged', async () => {
    const fields = { title: 'Contractor fixture', contract_amount: '100' };
    const [first, second] = await Promise.all([
      success('/projects', post({ ...fields, reference: 'CT-1', contractor: ' Contractor Ñandú ΟΣ ' }, intake), 201),
      success('/projects', post({ ...fields, reference: 'CT-2', contractor: 'CONTRACTOR\t ÑANDÚ\u00a0 ος' }, auditor), 201),
    ]);
    const { contractors } = await success('/lookups', { cookie: intake });
    const matches = contractors.filter(({ name }) => name.toLowerCase() === 'contractor ñandú ος');
    assert.equal(matches.length, 1);
    const [saved] = matches;
    assert.deepEqual(await success('/contractors', { cookie: intake }), contractors);
    assert.equal((await request('/contractors', { cookie: admin })).status, 403);
    const third = await success('/projects', post({
      ...fields, reference: 'CT-3', contractor_id: saved.id,
    }, supervisor), 201);
    const projects = await success('/projects?q=Contractor%20fixture', { cookie: intake });
    assert.equal(projects.length, 3);
    for (const project of [first, second, third]) {
      assert.equal(projects.find(({ id }) => id === project.id).contractor, saved.name);
    }
    assert.equal((await request('/projects', post({
      ...fields, reference: 'CT-1', contractor: 'Uncommitted Contractor',
    }, intake))).status, 409);
    assert.equal((await request('/projects', post({
      ...fields, reference: 'CT-4', contractor_id: 2147483647,
    }, intake))).status, 400);
    assert.deepEqual((await success('/lookups', { cookie: intake })).contractors, contractors);
  });

  await t.test('Authorized project corrections can reassign a verified contractor variant', async () => {
    const { contractors } = await success('/lookups', { cookie: auditor });
    const saved = contractors.find(({ name }) => name === 'North Builders');
    const { id: projectId } = await success('/projects', post({
      title: 'Contractor variant fixture', reference: 'CT-5', contractor: 'North Builders Inc.', contract_amount: '100',
    }, auditor), 201);
    const transaction = await success('/transactions', post({ project_id: projectId, type: 'bac' }, auditor), 201);
    const path = `/projects/${projectId}`;
    const before = await success(path, { cookie: auditor });
    const correction = { revision: before.revision, contractor_id: saved.id };
    assert.equal((await request(path, patch(correction, intake))).status, 403);
    const updated = await success(path, patch(correction, supervisor));
    assert.equal(updated.id, projectId);
    assert.equal(updated.contractor, 'North Builders');
    assert.deepEqual(updated.transactions.map(({ id }) => id), [transaction.id]);
    const [event] = updated.history;
    assert.equal(event.actor_name, 'Supervisor');
    assert.deepEqual(event.details.changes.contractor, { before: 'North Builders Inc.', after: 'North Builders' });
    assert.equal((await request(path, patch(correction, supervisor))).status, 409);
    const equivalent = await success(path, patch({
      revision: updated.revision, contractor: ' NORTH  BUILDERS ',
    }, auditor));
    assert.equal(equivalent.revision, updated.revision);
    assert.equal(equivalent.contractor_id, saved.id);
    assert.equal((await request(path, patch({
      revision: updated.revision, contractor: 'Uncommitted Correction', actual_on: 'invalid',
    }, auditor))).status, 400);
    const lookups = await success('/lookups', { cookie: auditor });
    assert.equal(lookups.projects.find(({ id }) => id === projectId).contractor, 'North Builders');
    assert.ok(!lookups.contractors.some(({ name }) => name === 'Uncommitted Correction'));
  });
});
