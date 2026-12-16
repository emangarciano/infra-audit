import { readFile } from 'node:fs/promises';
import { certificateOfPaymentLabel } from '../public/certificate-of-payment.js';
import { types, text } from './domain.js';

export const letterRequestLabel = 'Letter Request';
export const retiredRetentionRequest = "contractor's request";

export function isLetterRequest(label) {
  return label.trim().toLowerCase() === letterRequestLabel.toLowerCase();
}

export const performanceSecurityFields = ['effectivity_date', 'surety_name', 'reference', 'includes_after_completion'];
export const completionCertificateLabel = 'Certificate of Completion/Provisional Acceptance';
const expiryDocuments = [
  ['VSWA as of Expiry', 'Verified SWA'],
  ['AIR as of Expiry', 'AIR'],
  ['Statement of Time Elapsed as of Expiry', 'Time Elapsed & Work Accomplished'],
];
export const expirySources = new Map(expiryDocuments.map(([label, source]) => [label.toLowerCase(), source.toLowerCase()]));
const completionDocuments = [
  ['Request for Final Inspection', []],
  ['Certificate of Acceptance (End User)', ['date']],
  [completionCertificateLabel, ['date']],
  ['Warranty after Completion', performanceSecurityFields],
  ['Affidavit of No Pending Claims', ['date']],
  ['Affidavit of Quit Claim', ['date']],
  ['Certificate of Negative Slippage', ['date']],
  ['Certificate of No Negative Slippage', ['date']],
  ['Computation of Liquidated Damages', ['amount']],
  ['As Built Plan', []],
  ['PTO Certification on Aggregates Paid', ['quantity']],
  ['BIR Tax Clearance for Final Settlement', ['amount']],
  ['Certificate of Turnover', []],
];
export const completionFields = new Map(completionDocuments.map(([label, keys]) => [label.toLowerCase(), keys]));

function standardBillingLabel(item) {
  const label = item.label.trim().toLowerCase();
  // Recognize manually added equivalents on historical checklists.
  if (!item.custom || isLetterRequest(label) || label === certificateOfPaymentLabel.toLowerCase() ||
      expirySources.has(label)) return label;
  return null;
}

export function missingFinalRequirements(items, labels) {
  const recorded = new Set(items.map(standardBillingLabel));
  // Two-tab records retain their Progress configuration, adding only the Final-specific requirements.
  if ([...completionFields.keys()].every((label) => recorded.has(label))) {
    return expiryDocuments.map(([label]) => label).filter(label => !recorded.has(label.toLowerCase()));
  }
  return labels.filter((label) => !recorded.has(label.toLowerCase()));
}

export function groupFinalChecklist(items, labels) {
  const order = new Map(labels.map((label, i) => [label.toLowerCase(), i]));
  const position = (item) => order.get(standardBillingLabel(item)) ?? labels.length;
  const progress = [];
  const completion = [];
  for (const item of items) {
    if (completionFields.has(standardBillingLabel(item))) completion.push({ ...item, checklist_group: 'completion' });
    else progress.push({ ...item, checklist_group: 'progress' });
  }
  const compare = (a, b) => position(a) - position(b);
  return [...progress.sort(compare), ...completion.sort(compare)];
}

const bacGroupRanges = [
  ['preparation', 'APP/SPP', 'Checklist of Requirements'],
  ['evaluation', 'Abstract of Bids as Read', 'Notice of Post-Qualification'],
  ['award', 'BAC Resolution', 'Certificate of PhilGEPS Award Notice Abstract'],
  ['financial', 'Financial Bid Form', 'Cash Flow by the Quarter & Payments Schedule'],
  ['technical', 'Statement of all ongoing government and private contracts', 'Latest Income Tax Return'],
];

export function groupBacChecklist(items) {
  const standardItems = items.filter((item) => !item.custom);
  const labels = standardItems.map((item) => item.label.toLowerCase());
  const groups = new Map();
  for (const [group, first, last] of bacGroupRanges) {
    const start = labels.indexOf(first.toLowerCase());
    const end = labels.indexOf(last.toLowerCase(), start + 1);
    if (start < 0 || end < 0) continue;
    for (const { id } of standardItems.slice(start, end + 1)) {
      // The financial range is assigned before the enclosing technical range.
      if (!groups.has(id)) groups.set(id, group);
    }
  }
  const grouped = items.map((item) => ({ ...item, checklist_group: groups.get(item.id) ?? 'others' }));
  const certificateIndex = grouped.findIndex(({ custom, label }) =>
    !custom && label.toLowerCase() === 'philgeps certificate of registration and membership');
  if (certificateIndex < 0) return grouped;

  const certificate = grouped[certificateIndex];
  certificate.checklist_group = 'technical';
  const firstTechnicalIndex = grouped.findIndex(({ checklist_group }) => checklist_group === 'technical');
  if (certificateIndex > firstTechnicalIndex) {
    grouped.splice(certificateIndex, 1);
    grouped.splice(firstTechnicalIndex, 0, certificate);
  }
  return grouped;
}

const draftLayout = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Suspension slip</title>
<style>
body { color: #1d2422; font: 16px system-ui, sans-serif; margin: 2rem; }
main { max-width: 46rem; margin: auto; }
dt { font-weight: 650; margin-top: .5rem; }
dd { margin-left: 0; }
li { margin-bottom: .6rem; break-inside: avoid; }
@media print { body { margin: 0; } .print-help { display: none; } }
</style>
<main>
<p class="print-help">Use your browser’s Print command to print this slip.</p>
<h1>Suspension slip</h1>
<dl>
<dt>Project</dt><dd>{{project}}</dd>
<dt>Project reference number</dt><dd>{{projectreference}}</dd>
<dt>Transaction type</dt><dd>{{type}}</dd>
<dt>Action date</dt><dd>{{date}}</dd>
<dt>Issued by</dt><dd>{{issuer}}</dd>
</dl>
<h2>Needing compliance:</h2>
{{requirements}}
{{remarks}}
</main></html>`;

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export async function loadReferences(env = process.env, { bacSource } = {}) {
  const checklists = {
    advance: ['COA Received Contract', 'Billboard Photo', 'Advance Payment Bond'],
    progress: [
      'Contractor SWA',
      'Verified SWA',
      'AIR',
      'Progress Photos',
      'Time Elapsed & Work Accomplished',
      certificateOfPaymentLabel,
      'Actual PERT/CPM/S-Curves',
      'Materials Test Report',
      'Certificate of Material Testing',
      'Quality Control Assurance',
      'Previous Vouchers with SWA/AIR',
    ],
    retention: ['Certificate of Final Acceptance', 'Warranty Bond'],
  };
  if (env.PACCO_CHECKLIST_FILE) {
    const source = JSON.parse(await readFile(env.PACCO_CHECKLIST_FILE, 'utf8'));
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('The checklist file must map transaction types to requirement labels.');
    }
    if (Object.keys(source).some((key) => !Object.hasOwn(types, key))) {
      throw new Error('The checklist file contains an unknown transaction type.');
    }
    for (const [type, labels] of Object.entries(source)) {
      if (!Array.isArray(labels)) throw new Error(`Supply an array of checklist labels for ${type}.`);
      checklists[type] = labels.map((label) => text(label, 'Checklist label', 240, true));
    }
  }
  if (!checklists.progress.some((label) => label.toLowerCase() === certificateOfPaymentLabel.toLowerCase())) {
    checklists.progress.push(certificateOfPaymentLabel);
  }
  if (!checklists.progress.some((label) => label.toLowerCase() === 'amendments')) {
    checklists.progress.push('Amendments');
  }
  if (!Object.hasOwn(checklists, 'bac')) {
    const source = bacSource ?? await readFile(new URL('../docs/BAC Documentation.csv', import.meta.url), 'utf8');
    checklists.bac = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((row) => {
      const cell = /^(?:"((?:[^"]|"")*)"|([^",]+))$/.exec(row);
      if (!cell) throw new Error('Each BAC checklist row must contain one requirement label.');
      const label = cell[1] === undefined ? cell[2] : cell[1].replaceAll('""', '"');
      return text(label, 'Checklist label', 240, true);
    });
  }
  for (const type of Object.keys(types)) {
    const labels = checklists[type] ?? [];
    checklists[type] = labels.filter((label) => !isLetterRequest(label) &&
      !(type === 'retention' && label.toLowerCase() === retiredRetentionRequest));
    if (type !== 'bac') checklists[type].unshift(labels.find(isLetterRequest) ?? letterRequestLabel);
  }
  const standard = new Set(checklists.progress.map((label) => label.toLowerCase()));
  const extras = checklists.final.filter((label) => !standard.has(label.toLowerCase()) && !completionFields.has(label.toLowerCase()));
  const finalProgress = [...checklists.progress, ...extras].filter(label => !expirySources.has(label.toLowerCase()));
  for (const [expiry, source] of expiryDocuments) {
    const index = finalProgress.findIndex(label => label.toLowerCase() === source.toLowerCase());
    finalProgress.splice(index < 0 ? finalProgress.length : index, 0, expiry);
  }
  checklists.final = [...finalProgress, ...completionDocuments.map(([label]) => label)];
  const layout = env.PACCO_SLIP_TEMPLATE_FILE
    ? await readFile(env.PACCO_SLIP_TEMPLATE_FILE, 'utf8')
    : draftLayout;
  if (!layout.includes('{{requirements}}')) throw new Error('The suspension slip template needs {{requirements}}.');
  return { checklists, layout };
}

export function renderSlip(layout, snapshot) {
  const values = {
    project: escapeHtml(snapshot.project),
    projectreference: escapeHtml(snapshot.projectReference),
    transaction: escapeHtml(snapshot.reference),
    type: escapeHtml(types[snapshot.type]),
    date: escapeHtml(snapshot.actualOn),
    issuer: escapeHtml(snapshot.issuer),
    requirements: '<ol>' + snapshot.items.map((item) =>
      `<li><strong>${escapeHtml(item.label)}</strong>` +
      (item.remarks ? `<p>${escapeHtml(item.remarks).replace(/\r?\n/g, '<br>')}</p>` : '') + '</li>',
    ).join('') + '</ol>',
    remarks: snapshot.remarks ? `<p>${escapeHtml(snapshot.remarks)}</p>` : '',
  };
  return layout.replace(/\{\{([a-z]+)\}\}/g, (match, field) =>
    Object.hasOwn(values, field) ? values[field] : match);
}
