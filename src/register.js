import { randomUUID } from 'node:crypto';
import {
  certificateOfPaymentLabel, certificateVoucher, paymentNAKey, readCertificateFields, sumVouchers,
} from '../public/certificate-of-payment.js';
import { complianceDescription, complianceReasons } from '../public/checklist-compliance.js';
import { createAmendment, readContractDetails, readTransactionAmendments } from './amendments.js';
import { checklistFields, checklistItemDetails, isPaymentCertificate, paymentFieldDefinitions, updateDocumentFields } from './bac-fields.js';
import { RequestError } from './database.js';
import {
  addCalendarDays, amount, amountForCopy, auditRoles, checklistStates, date, id, movementKinds,
  oneOf, requireRevision, statusNames, text, today, types,
} from './domain.js';
import { groupBacChecklist, groupFinalChecklist, isLetterRequest, letterRequestLabel, renderSlip, retiredRetentionRequest } from './references.js';

const txColumns = `
  t.id, t.project_id, p.title AS project, p.reference AS project_reference, t.type, t.reference,
  t.obligation_request_reference, t.received_on::text,
  t.assigned_auditor_id, a.display_name AS assigned_auditor, t.revision, t.notes,
  movement.new_status AS status, movement.actual_on::text AS latest_action_on,
  movement.kind = 'void' AS voided
`;
const txTables = `
  transactions t JOIN projects p ON p.id = t.project_id
  JOIN accounts a ON a.id = t.assigned_auditor_id
  JOIN LATERAL (
    SELECT kind, new_status, actual_on, id
    FROM audit_events WHERE transaction_id = t.id AND kind = ANY($1::text[])
    ORDER BY id DESC LIMIT 1
  ) movement ON true
`;
const projectSummaryColumns = `id, title, reference`;
const projectColumns = `
  p.id, title, barangay, municipality, reference, contractor_id, c.name AS contractor, contract_amount, contract_date::text,
  contract_duration, revision, created_by, updated_by, created_at, updated_at
`;
const projectTables = 'projects p LEFT JOIN contractors c ON c.id = p.contractor_id';
const eventColumns = `id, kind, actor_id, actor_name, actual_on::text, recorded_at,
  previous_status, new_status, details`;

function projectFields(body, previous) {
  const required = !previous;
  previous ??= {};
  const contractAmount = Object.hasOwn(body, 'contract_amount')
    ? amount(body.contract_amount, 'Contract amount') : previous.contract_amount ?? null;
  if (required && contractAmount === null) throw new RequestError(400, 'Contract amount is required.');
  return {
    title: text(Object.hasOwn(body, 'title') ? body.title : previous.title, 'Project name', 200, true),
    barangay: Object.hasOwn(body, 'barangay') ? text(body.barangay, 'Barangay', 200) : previous.barangay ?? null,
    municipality: Object.hasOwn(body, 'municipality')
      ? text(body.municipality, 'Municipality', 200) : previous.municipality ?? null,
    reference: Object.hasOwn(body, 'reference') || required
      ? text(body.reference, 'Project reference', 200, required) : previous.reference,
    contract_amount: contractAmount,
    contract_date: Object.hasOwn(body, 'contract_date')
      ? date(body.contract_date, 'Contract date') : previous.contract_date ?? null,
    contract_duration: Object.hasOwn(body, 'contract_duration')
      ? text(body.contract_duration, 'Contract duration', 100) : previous.contract_duration ?? null,
  };
}

async function projectContractor(client, body, previous) {
  if (body.contractor_id != null && body.contractor_id !== '') {
    const { rows: [contractor] } = await client.query(
      'SELECT id, name FROM contractors WHERE id = $1', [id(body.contractor_id, 'Contractor')],
    );
    if (!contractor) throw new RequestError(400, 'Choose a saved contractor.');
    return contractor;
  }
  if (previous && !Object.hasOwn(body, 'contractor') && !Object.hasOwn(body, 'contractor_id')) {
    return { id: previous.contractor_id, name: previous.contractor };
  }
  const name = text(body.contractor, 'Contractor', 200, !previous);
  if (!name) return { id: null, name: null };
  const { rows: [created] } = await client.query(`
    INSERT INTO contractors (name) VALUES (clean_contractor_name($1))
    ON CONFLICT (name_key) DO NOTHING RETURNING id, name
  `, [name]);
  if (created) return created;
  // A separate statement sees the winning row if another transaction added the name.
  const { rows: [saved] } = await client.query(
    'SELECT id, name FROM contractors WHERE name_key = contractor_name_key($1)', [name],
  );
  return saved;
}

function diff(before, after) {
  return Object.fromEntries(Object.entries(after)
    .filter(([field, value]) => before[field] !== value)
    .map(([field, value]) => [field, { before: before[field], after: value }]));
}

function obligationRequestReference(value) {
  return text(value, 'Obligation request reference', 200);
}

async function event(client, user, record, kind, options = {}) {
  const result = await client.query(`
    INSERT INTO audit_events
      (project_id, transaction_id, kind, actor_id, actor_name, actual_on, previous_status, new_status, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id
  `, [
    record.project_id, record.id, kind, user.id, user.displayName,
    options.actualOn ?? today(), options.previous ?? null, options.next ?? null,
    JSON.stringify(options.details ?? {}),
  ]);
  return result.rows[0].id;
}

function visibleEvent(row, includeDetails) {
  const { details, ...metadata } = row;
  if (!includeDetails) return metadata;
  const { slip_html: slipHtml, ...visible } = details;
  return { ...metadata, details: visible, has_slip: Boolean(slipHtml) };
}

export async function listContractors(client) {
  const { rows } = await client.query('SELECT id, name FROM contractors ORDER BY name_key, id');
  return rows;
}

export async function lookups(client) {
  const projects = await listProjects(client);
  const contractors = await listContractors(client);
  const auditors = await client.query(`
    SELECT id, display_name, active, role FROM accounts
    WHERE role = ANY($1::text[]) OR EXISTS (
      SELECT 1 FROM transactions WHERE assigned_auditor_id = accounts.id
    )
    ORDER BY lower(display_name), id
  `, [auditRoles]);
  return {
    projects,
    contractors,
    auditors: auditors.rows.map(({ id, display_name, active, role }) => ({
      id, display_name, assignable: active && auditRoles.includes(role),
    })),
    types,
    statuses: statusNames,
  };
}

export async function listProjects(client, query) {
  const search = text(query, 'Search', 200);
  const result = await client.query(`
    SELECT p.id, p.title, p.reference, p.barangay, p.municipality, c.name AS contractor, p.contract_amount
    FROM ${projectTables}
    WHERE $1::text IS NULL
      OR strpos(lower(p.title), lower($1)) > 0
      OR strpos(lower(p.reference), lower($1)) > 0
      OR EXISTS (
        SELECT 1 FROM transactions t WHERE t.project_id = p.id
          AND strpos(lower(t.obligation_request_reference), lower($1)) > 0
      )
    ORDER BY lower(p.title), p.id
  `, [search]);
  return result.rows;
}

export async function createProject(client, user, body) {
  const { title, barangay, municipality, reference, contract_amount } = body;
  const values = projectFields(auditRoles.includes(user.role) ? body : {
    title, barangay, municipality, reference, contract_amount,
  });
  await client.query('SELECT pg_advisory_xact_lock(712, hashtext(lower($1)))', [values.reference]);
  const contractor = await projectContractor(client, body);
  if (body.allow_duplicate !== true) {
    const duplicate = await client.query(`
      SELECT id FROM projects WHERE lower(reference) = lower($1)
        OR (reference IS NULL AND lower(title) = lower($2)) LIMIT 1
    `, [values.reference, values.title]);
    if (duplicate.rowCount) {
      throw new RequestError(409, 'A project already uses this reference or has this name with no reference. Create another anyway?', 'duplicate');
    }
  }
  const result = await client.query(`
    INSERT INTO projects (title, barangay, municipality, reference, contract_amount, contract_date,
      contract_duration, contractor_id, created_by, updated_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING ${projectSummaryColumns}
  `, [...Object.values(values), contractor.id, user.id]);
  return result.rows[0];
}

function projectDeadline(receivedDate, duration) {
  if (!receivedDate || duration == null || duration === '') return null;
  const days = Number(duration);
  return days < 0 ? null : addCalendarDays(receivedDate, days);
}

function firstVoucher(certificates) {
  for (const { document_fields, type } of certificates) {
    const voucher = certificateVoucher(document_fields, type);
    if (voucher) return voucher;
  }
  return null;
}

async function readProjectVoucher(client, transactions) {
  const billingIds = transactions.filter(({ type, status, voided }) =>
    status === 'Audited' && !voided && (type === 'progress' || type === 'final')).map(({ id }) => id);
  if (!billingIds.length) return null;
  const { rows } = await client.query(`
    SELECT t.id, t.type, c.document_fields
    FROM transactions t
    JOIN checklist_items c ON c.transaction_id = t.id
    WHERE t.id = ANY($1::int[])
      AND lower(btrim(c.label)) = lower($2) AND c.state <> 'N/A' AND c.document_fields <> '{}'::jsonb
    ORDER BY c.id
  `, [billingIds, certificateOfPaymentLabel]);
  const vouchers = new Map();
  for (const { id, type, document_fields } of rows) {
    if (vouchers.has(id)) continue;
    const voucher = certificateVoucher(document_fields, type);
    if (voucher) vouchers.set(id, voucher);
  }
  return sumVouchers(vouchers.values());
}

export async function readProject(client, user, projectId, { summaryOnly = false } = {}) {
  const intake = user.role === 'intake';
  const query = intake
    ? `SELECT ${projectSummaryColumns} FROM projects WHERE id = $1`
    : `SELECT ${projectColumns} FROM ${projectTables} WHERE p.id = $1${summaryOnly ? '' : ' FOR SHARE OF p'}`;
  const { rows: [project] } = await client.query(query, [projectId]);
  if (!project) throw new RequestError(404, 'Project not found.');
  const { rows } = await client.query(`
    SELECT ${txColumns} FROM ${txTables}
    WHERE t.project_id = $2 ORDER BY movement.id DESC
  `, [movementKinds, projectId]);
  const finalBillingIds = rows.filter((row) => row.type === 'final' && !row.voided).map(({ id }) => id);
  const completion = finalBillingIds.length ? await client.query(`
    SELECT 1 FROM checklist_items
    WHERE transaction_id = ANY($1::int[]) AND state = 'Checked'
      AND lower(btrim(label)) = 'certificate of completion'
    LIMIT 1
  `, [finalBillingIds]) : null;
  const project_status = completion?.rowCount ? 'Complete' : 'On-going';
  const overview = { ...project, project_status };
  if (!summaryOnly) overview.transactions = rows.map((row) => intake ? summary(row) : { ...summary(row), notes: row.notes });
  if (intake) return overview;
  const bacIds = rows.filter((row) => row.type === 'bac' && !row.voided).map(({ id }) => id);
  const latestBacId = bacIds.reduce((latest, id) => Math.max(latest, id), 0);
  const { rows: documents } = bacIds.length ? await client.query(`
    SELECT transaction_id, label, document_fields
    FROM checklist_items
    WHERE transaction_id = ANY($1::int[]) AND NOT custom AND state <> 'N/A'
      AND (transaction_id = $2 OR document_fields->>'amount' IS NOT NULL)
    ORDER BY transaction_id DESC, id
  `, [bacIds, latestBacId]) : { rows: [] };
  const contracts = documents.filter((item) => checklistFields('bac', item).some(({ key }) => key === 'duration'));
  const contract = contracts.find((item) => item.transaction_id === latestBacId);
  const ntp = documents.find((item) => item.transaction_id === latestBacId && item.label.toLowerCase() === 'notice to proceed');
  const contractWithAmount = contracts.find((item) => item.document_fields.amount != null);
  overview.bac_contract_amount = contractWithAmount?.document_fields.amount ?? null;
  const duration = contract?.document_fields.duration ?? null;
  const receivedDate = ntp?.document_fields.received_date ?? null;
  const bac_schedule = {
    contract_duration: duration,
    ntp_received_date: receivedDate,
    deadline: projectDeadline(receivedDate, duration),
  };
  const contract_details = await readContractDetails(client, project, bac_schedule);
  if (summaryOnly) return { ...overview, bac_schedule, contract_details };
  const voucher = await readProjectVoucher(client, rows);
  const history = await client.query(`
    SELECT ${eventColumns} FROM audit_events
    WHERE project_id = $1 AND transaction_id IS NULL ORDER BY id
  `, [projectId]);
  return { ...overview, bac_schedule, contract_details, voucher, history: history.rows };
}

export async function correctProject(client, user, projectId, body) {
  const result = await client.query(`SELECT ${projectColumns} FROM ${projectTables} WHERE p.id = $1 FOR UPDATE OF p`, [projectId]);
  const current = result.rows[0];
  if (!current) throw new RequestError(404, 'Project not found.');
  requireRevision(current.revision, body.revision);
  const values = projectFields(body, current);
  const contractor = await projectContractor(client, body, current);
  const changes = diff(current, { ...values, contractor: contractor.name });
  if (Object.keys(changes).length) {
    await client.query(`
      UPDATE projects SET title = $2, barangay = $3, municipality = $4, reference = $5, contract_amount = $6,
        contract_date = $7, contract_duration = $8, contractor_id = $9, revision = revision + 1,
        updated_by = $10, updated_at = clock_timestamp()
      WHERE id = $1
    `, [projectId, ...Object.values(values), contractor.id, user.id]);
    await event(client, user, { project_id: projectId, id: null }, 'project_correction', {
      actualOn: date(body.actual_on, 'Action date', today()),
      details: { changes },
    });
  }
  return readProject(client, user, projectId);
}

export async function createTransaction(client, user, body, references) {
  const projectId = id(body.project_id, 'Project');
  const type = oneOf(body.type, Object.keys(types), 'Transaction type');
  const obligationReference = obligationRequestReference(body.obligation_request_reference);
  const receivedOn = date(body.received_on, 'Received date', today());
  const auditorId = user.role === 'intake' ? id(body.assigned_auditor_id, 'Assigned auditor') : user.id;
  const notes = user.role === 'intake' ? null : text(body.notes, 'Notes', 2500);
  const project = await client.query('SELECT id FROM projects WHERE id = $1', [projectId]);
  if (!project.rowCount) throw new RequestError(400, 'Select an existing project.');
  const auditor = await client.query(
    'SELECT id FROM accounts WHERE id = $1 AND active AND role = ANY($2::text[]) FOR SHARE',
    [auditorId, auditRoles],
  );
  if (!auditor.rowCount) throw new RequestError(400, 'Select an active auditor.');
  if (type !== 'progress' && body.allow_duplicate !== true) {
    await client.query('SELECT pg_advisory_xact_lock(713, hashtext($1))', [`${projectId}:${type}:${receivedOn}`]);
    const existing = await client.query(`
      SELECT t.id FROM transactions t
      WHERE t.project_id = $1 AND t.type = $2 AND t.received_on = $3
        AND lower(t.obligation_request_reference) IS NOT DISTINCT FROM lower($4::text)
        AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.transaction_id = t.id AND e.kind = 'void')
      LIMIT 1
    `, [projectId, type, receivedOn, obligationReference]);
    if (existing.rowCount) {
      throw new RequestError(409, 'This project already has a transaction with the same type, received date, and obligation request reference. Create another anyway?', 'duplicate');
    }
  }
  const reference = `TX-${randomUUID()}`;
  const saved = await client.query(`
    INSERT INTO transactions (project_id, type, reference, received_on, assigned_auditor_id, notes,
      obligation_request_reference)
    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, project_id
  `, [projectId, type, reference, receivedOn, auditorId, notes, obligationReference]);
  const record = saved.rows[0];
  const labels = (references.checklists[type] ?? []).filter((label) => type !== 'bac' ||
    label.toLowerCase() !== 'other appropriate licenses and permits required by law and stated in the pbd');
  if (labels.length) {
    await client.query(`
      INSERT INTO checklist_items (transaction_id, label) SELECT $1, label FROM unnest($2::text[]) AS label
    `, [record.id, labels]);
  }
  const initialStatus = user.role === 'intake' ? 'Pending' : 'Under Audit';
  await event(client, user, record, 'register', { actualOn: receivedOn, next: initialStatus });
  return record;
}

function summary(record) {
  const { notes, revision, ...visible } = record;
  return visible;
}

export async function listTransactions(client, filters) {
  const values = [movementKinds];
  const conditions = [];
  const query = text(filters.q, 'Search', 200);
  if (query) {
    const n = values.push(query);
    conditions.push(`(movement.kind <> 'void' OR lower(t.reference) = lower($${n}))`);
    conditions.push(`(strpos(lower(t.reference), lower($${n})) > 0 OR strpos(lower(p.title), lower($${n})) > 0
      OR strpos(lower(p.reference), lower($${n})) > 0)`);
  } else {
    conditions.push("movement.kind <> 'void'");
  }
  if (filters.project_id) conditions.push(`t.project_id = $${values.push(id(filters.project_id, 'Project'))}`);
  if (filters.assigned_auditor_id) {
    conditions.push(`t.assigned_auditor_id = $${values.push(id(filters.assigned_auditor_id, 'Assigned auditor'))}`);
  }
  if (filters.type) conditions.push(`t.type = $${values.push(oneOf(filters.type, Object.keys(types), 'Transaction type'))}`);
  if (filters.status) conditions.push(`movement.new_status = $${values.push(oneOf(filters.status, statusNames, 'Status'))}`);
  const result = await client.query(`
    SELECT ${txColumns} FROM ${txTables}
    WHERE ${conditions.join(' AND ')} ORDER BY movement.id DESC
  `, values);
  return result.rows.map(summary);
}

async function findTransaction(client, transactionId) {
  const result = await client.query(`SELECT ${txColumns}, t.payment_fields FROM ${txTables} WHERE t.id = $2`, [
    movementKinds, transactionId,
  ]);
  if (!result.rowCount) throw new RequestError(404, 'Transaction not found.');
  return result.rows[0];
}

export async function readPreviousPayments(client, transactionId) {
  const transaction = await findTransaction(client, transactionId);
  return readProjectPreviousPayments(client, transaction.project_id);
}

export async function readProjectPreviousPayments(client, projectId) {
  const project = await client.query('SELECT id FROM projects WHERE id = $1', [projectId]);
  if (!project.rowCount) throw new RequestError(404, 'Project not found.');
  const { rows } = await client.query(`
    SELECT t.type, t.reference, t.received_on::text,
      CASE WHEN t.type = 'progress' THEN certificate.document_fields ELSE t.payment_fields END AS document_fields,
      certificate.state = 'N/A' AS certificate_not_applicable
    FROM ${txTables}
    LEFT JOIN LATERAL (
      SELECT c.state, c.document_fields
      FROM checklist_items c
      WHERE c.transaction_id = t.id AND lower(btrim(c.label)) = lower($3)
      ORDER BY c.custom, c.id LIMIT 1
    ) certificate ON t.type = 'progress'
    WHERE t.project_id = $2 AND movement.new_status = 'Audited' AND movement.kind <> 'void'
      AND t.type IN ('advance', 'progress', 'retention')
    ORDER BY t.received_on, t.id
  `, [movementKinds, projectId, certificateOfPaymentLabel]);
  const fields = paymentFieldDefinitions.map(({ key, label }) => ({ key, label }));
  const payments = rows.map(({ document_fields, certificate_not_applicable, ...payment }) => {
    const values = readCertificateFields(document_fields ?? {}, payment.type);
    const amounts = Object.fromEntries(fields.map(({ key }) => [key,
      certificate_not_applicable || values[paymentNAKey(key)] ? 'N/A' : values[key] ?? null,
    ]));
    return { ...payment, amounts };
  });
  return { fields, payments };
}

// Exclude retired standard items from older checklists without changing saved audit data.
const applicableChecklist = `
  FROM checklist_items WHERE transaction_id = $1
    AND NOT ($2 = 'retention' AND NOT custom AND lower(btrim(label)) = $3)
`;

async function checklist(client, { id, type }) {
  const result = await client.query(`
    SELECT id, label, state, remarks, custom, document_fields, compliance_reasons, compliance_details
    ${applicableChecklist}
    ORDER BY (lower(btrim(label)) = lower($4)) DESC, id
  `, [id, type, retiredRetentionRequest, letterRequestLabel]);
  return result.rows;
}

export async function readTransaction(client, user, transactionId) {
  await client.query('SELECT id FROM transactions WHERE id = $1 FOR SHARE', [transactionId]);
  const { payment_fields, ...record } = await findTransaction(client, transactionId);
  const audit = auditRoles.includes(user.role);
  const result = await client.query(`
    SELECT ${eventColumns} FROM audit_events WHERE transaction_id = $1
      AND ($2 OR kind = ANY($3::text[])) ORDER BY id
  `, [transactionId, audit, movementKinds]);
  const history = result.rows.map((row) => visibleEvent(row, audit));
  const project_summary = await readProject(client, user, record.project_id, { summaryOnly: true });
  if (!audit) {
    const { rows: [counts] } = await client.query(`
      SELECT count(*)::int AS items_needing_compliance ${applicableChecklist} AND state = 'Unchecked'
    `, [transactionId, record.type, retiredRetentionRequest]);
    return { ...summary(record), revision: record.revision, history, project_summary, ...counts };
  }
  const items = await checklist(client, record);
  const groupChecklist = { bac: groupBacChecklist, final: groupFinalChecklist }[record.type];
  const orderedItems = groupChecklist ? groupChecklist(items) : items;
  const billing = record.type === 'progress' || record.type === 'final';
  const amendments = billing ? await readTransactionAmendments(client, transactionId) : undefined;
  const certificates = billing ? items.filter(isPaymentCertificate) : [];
  const certificate = certificates.find(({ custom }) => !custom) ?? certificates[0];
  const voucher = firstVoucher(certificates.filter(({ state }) => state !== 'N/A').map((item) => ({ ...item, type: record.type })));
  const payment = record.type === 'bac' ? undefined : {
    certificate_id: billing ? certificate?.id ?? null : undefined,
    field_definitions: paymentFieldDefinitions,
    document_fields: readCertificateFields(billing ? certificate?.document_fields ?? {} : payment_fields, record.type),
  };
  return { ...record, history, project_summary, amendments, voucher, payment,
    checklist: orderedItems.map((item) => checklistItemDetails(record.type, item)) };
}

export async function addTransactionAmendment(client, user, transactionId, body) {
  await client.query('SELECT id FROM transactions WHERE id = $1 FOR SHARE', [transactionId]);
  const record = await findTransaction(client, transactionId);
  if (!['progress', 'final'].includes(record.type) || record.voided) {
    throw new RequestError(409, 'Amendments can be added to active Progress or Final Billing transactions only.');
  }
  await createAmendment(client, user, record.project_id, body, transactionId);
  return readTransactionAmendments(client, transactionId);
}

async function openForChange(client, transactionId, revision) {
  const result = await client.query('SELECT revision FROM transactions WHERE id = $1 FOR UPDATE', [transactionId]);
  if (!result.rowCount) throw new RequestError(404, 'Transaction not found.');
  requireRevision(result.rows[0].revision, revision);
  const record = await findTransaction(client, transactionId);
  if (record.voided) throw new RequestError(409, 'This duplicate is voided. Its history is available for review.');
  return record;
}

async function incrementRevision(client, transactionId) {
  await client.query('UPDATE transactions SET revision = revision + 1 WHERE id = $1', [transactionId]);
}

export async function correctTransaction(client, user, transactionId, body) {
  const record = await openForChange(client, transactionId, body.revision);
  const values = {
    reference: text(body.reference ?? record.reference, 'Transaction reference or title', 200, true),
    received_on: date(body.received_on, 'Received date', record.received_on),
    notes: Object.hasOwn(body, 'notes') ? text(body.notes, 'Notes', 2500) : record.notes,
    obligation_request_reference: Object.hasOwn(body, 'obligation_request_reference')
      ? obligationRequestReference(body.obligation_request_reference) : record.obligation_request_reference,
  };
  const changes = diff(record, values);
  if (Object.keys(changes).length) {
    await client.query(`
      UPDATE transactions SET reference = $2, received_on = $3, notes = $4, obligation_request_reference = $5
      WHERE id = $1
    `, [transactionId, ...Object.values(values)]);
    await event(client, user, record, 'correct', {
      actualOn: date(body.actual_on, 'Action date', today()), details: { changes },
    });
    await incrementRevision(client, transactionId);
  }
  return readTransaction(client, user, transactionId);
}

export async function saveChecklist(client, user, transactionId, body) {
  const record = await openForChange(client, transactionId, body.revision);
  const currentItems = await checklist(client, record);
  const stored = new Map(currentItems.map((item) => [item.id, item]));
  const items = body.items ?? [];
  if (!Array.isArray(items)) throw new RequestError(400, 'Checklist items must be a list.');
  const changes = [];
  if (body.payment_fields !== undefined) {
    if (record.type !== 'advance' && record.type !== 'retention') {
      throw new RequestError(400, 'Separate payment fields are available for Advance Payment and Retention Claim.');
    }
    const documentFields = updateDocumentFields(record.payment_fields, body.payment_fields, paymentFieldDefinitions, record.type);
    if (JSON.stringify(record.payment_fields) !== JSON.stringify(documentFields)) {
      await client.query('UPDATE transactions SET payment_fields = $2 WHERE id = $1', [transactionId, documentFields]);
      changes.push({
        before: { label: 'Payment', document_fields: record.payment_fields },
        after: { label: 'Payment', document_fields: documentFields },
      });
    }
  }
  for (const entry of items) {
    if (entry == null || typeof entry !== 'object') throw new RequestError(400, 'Checklist item is invalid.');
    const item = stored.get(id(entry.id, 'Checklist item'));
    if (!item) throw new RequestError(400, 'Select each checklist item once from this transaction.');
    stored.delete(item.id);
    const state = oneOf(entry.state, checklistStates, 'Checklist state');
    const remarks = entry.remarks === item.remarks ? item.remarks : text(entry.remarks, 'Checklist remarks');
    const documentFields = updateDocumentFields(item.document_fields, entry.document_fields, checklistFields(record.type, item), record.type);
    const reasons = Object.hasOwn(entry, 'compliance_reasons') ? entry.compliance_reasons : item.compliance_reasons;
    if (!Array.isArray(reasons) || reasons.some((reason) => !complianceReasons.includes(reason))) {
      throw new RequestError(400, 'Select valid Needing compliance reasons.');
    }
    const selectedReasons = complianceReasons.filter((reason) => reasons.includes(reason));
    const additionalDetails = Object.hasOwn(entry, 'compliance_details')
      ? text(entry.compliance_details, 'Needing compliance additional details') : item.compliance_details;
    if (item.state !== state || item.remarks !== remarks || item.compliance_details !== additionalDetails ||
        item.compliance_reasons.join() !== selectedReasons.join() ||
        JSON.stringify(item.document_fields) !== JSON.stringify(documentFields)) {
      await client.query(`
        UPDATE checklist_items SET state = $2, remarks = $3, document_fields = $4,
          compliance_reasons = $5, compliance_details = $6 WHERE id = $1
      `, [item.id, state, remarks, documentFields, selectedReasons, additionalDetails]);
      changes.push({ before: item, after: {
        ...item, state, remarks, document_fields: documentFields,
        compliance_reasons: selectedReasons, compliance_details: additionalDetails,
      } });
    }
  }
  const label = text(body.new_label, 'Requirement label', 240);
  if (label && isLetterRequest(label)) {
    if (record.type === 'bac') throw new RequestError(400, 'Letter Request applies to payment and billing transactions.');
    if (currentItems.some((item) => isLetterRequest(item.label))) {
      throw new RequestError(400, 'Letter Request is already on this checklist.');
    }
  }
  if (label) {
    const saved = await client.query(`
      INSERT INTO checklist_items (transaction_id, label, custom) VALUES ($1, $2, true)
      RETURNING id, label, state, remarks, custom
    `, [transactionId, label]);
    changes.push({ before: null, after: saved.rows[0] });
  }
  if (changes.length) {
    await event(client, user, record, 'checklist', { details: { changes } });
    await incrementRevision(client, transactionId);
  }
  return readTransaction(client, user, transactionId);
}

const transitions = {
  start: { from: 'Pending', to: 'Under Audit' },
  suspend: { from: 'Under Audit', to: 'Suspended' },
  resubmit: { from: 'Suspended', to: 'Resubmitted' },
  resume: { from: 'Resubmitted', to: 'Under Audit' },
  certify: { from: 'Under Audit', to: 'Audited' },
};

export async function actOnTransaction(client, user, transactionId, kind, body, references) {
  const record = await openForChange(client, transactionId, body.revision);
  const transition = transitions[kind];
  if (transition && record.status !== transition.from) {
    throw new RequestError(409, `This action requires a transaction marked ${transition.from}.`);
  }
  const actualOn = date(body.actual_on, 'Action date', today());
  const remarks = text(body.remarks, kind === 'void' ? 'Duplicate reason' : 'Action remarks', 1000, kind === 'void');
  const details = { remarks };
  if (kind === 'suspend' || kind === 'certify') {
    const unchecked = (await checklist(client, record)).filter((item) => item.state === 'Unchecked');
    if (kind === 'suspend') {
      if (!unchecked.length) {
        throw new RequestError(400, 'There are no unchecked applicable requirements to include on a suspension slip.');
      }
      const snapshot = {
        project: record.project, projectReference: record.project_reference,
        type: record.type, reference: record.reference,
        issuer: user.displayName, actualOn, remarks,
        items: unchecked.map((item) => ({
          label: item.label,
          remarks: complianceDescription(item) || null,
        })),
      };
      details.slip_html = renderSlip(references.layout, snapshot);
      details.slip = snapshot;
    } else {
      details.justification = text(body.justification, 'Justification for unchecked requirements', 2500, unchecked.length > 0);
      details.certified_amount = amount(body.certified_amount, 'Certified amount');
      if (record.type === 'bac' && details.certified_amount !== null) {
        throw new RequestError(400, 'Certified amounts apply to payment, billing, and retention transactions.');
      }
      if (details.certified_amount !== null) Object.assign(details, amountForCopy(details.certified_amount));
    }
  }
  const eventId = await event(client, user, record, kind, {
    actualOn, previous: record.status, next: transition?.to ?? record.status, details,
  });
  await incrementRevision(client, transactionId);
  return { record: await readTransaction(client, user, transactionId), event_id: eventId };
}

export async function readSlip(client, transactionId, eventId) {
  if (typeof eventId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(eventId) || BigInt(eventId) > 9223372036854775807n) {
    throw new RequestError(404, 'Suspension slip not found.');
  }
  const result = await client.query(`
    SELECT details ->> 'slip_html' AS html FROM audit_events
    WHERE transaction_id = $1 AND id = $2 AND kind = 'suspend'
  `, [transactionId, eventId]);
  if (!result.rows[0]?.html) throw new RequestError(404, 'Suspension slip not found.');
  return result.rows[0].html;
}
