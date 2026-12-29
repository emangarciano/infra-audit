import { parseGroupedNumber } from '../public/grouped-number.js';
import { parseProgressPercentage } from '../public/progress-percentage.js';
import {
  applyCertificateAmounts, certificateCalculatedFields, certificateOfPaymentLabel,
  certificateOverrideAmountOptions, certificateOverrideKey, paymentNAKey, readCertificateFields,
} from '../public/certificate-of-payment.js';
import { RequestError } from './database.js';
import { amount, date, oneOf, text } from './domain.js';
import { isLetterRequest } from './references.js';

const fields = {
  date: { label: 'Date', kind: 'date' },
  start_date: { label: 'Start date', kind: 'date' },
  end_date: { label: 'End date', kind: 'date' },
  date_issued: { label: 'Date issued', kind: 'date' },
  issue_date: { label: 'Issue date', kind: 'date' },
  issuance_date: { label: 'Issuance date', kind: 'date' },
  received_date: { label: 'Received date', kind: 'date' },
  effectivity_date: { label: 'Effectivity date', kind: 'date' },
  amount: { label: 'Amount (₱)', kind: 'amount' },
  amount_covered: { label: 'Amount covered', kind: 'amount' },
  surety_name: { label: 'Surety name', kind: 'text' },
  reference: { label: 'Reference', kind: 'text' },
  reference_number: { label: 'Reference number', kind: 'text' },
  includes_after_completion: { label: 'Includes after completion', kind: 'boolean' },
  duration: { label: 'Duration', kind: 'number' },
  progress: { label: 'Progress %', kind: 'progress-percentage' },
  time_elapsed: { label: 'Time elapsed', kind: 'number' },
  slippage: { label: 'Slippage', kind: 'signed-number' },
  gross: { label: 'Gross Amount', kind: 'amount' },
  adjusted_gross: { label: 'Adjusted Gross Amount', kind: 'amount' },
  liquidated_damage: { label: 'Liquidated Damages', kind: 'amount' },
  recoupment: { label: 'Recoupment', kind: 'amount' },
  retention: { label: 'Retention', kind: 'amount' },
  vat: { label: '5% VAT', kind: 'amount' },
  ewt: { label: '2% EWT', kind: 'amount' },
  accounts_payable: { label: 'Accounts Payable', kind: 'amount' },
  gravel_sand_taxes: { label: 'Gravel & Sand Taxes', kind: 'amount' },
  other_deductions: { label: 'Others', kind: 'amount' },
  net_amount: { label: 'Net Amount', kind: 'amount' },
};

const performanceSecurityFields = ['effectivity_date', 'surety_name', 'reference', 'includes_after_completion'];
export const paymentFieldDefinitions = [
  'gross', 'liquidated_damage', 'adjusted_gross', 'recoupment', 'retention', 'vat', 'ewt',
  'accounts_payable', 'gravel_sand_taxes', 'other_deductions', 'net_amount',
].map((key) => ({ key, ...fields[key], computed: certificateCalculatedFields.includes(key) }));

export function isPaymentCertificate(item) {
  return item.label.trim().toLowerCase() === certificateOfPaymentLabel.toLowerCase();
}

const documents = {
  bac: new Map([
    ['obr', ['reference_number', 'amount']],
    ['notice of award', ['issue_date', 'received_date', 'amount']],
    ['performance security', performanceSecurityFields],
    ['duly notarized contract', ['issue_date', 'amount', 'duration']],
    ['contract', ['issue_date', 'amount', 'duration']],
    ['notice to proceed', ['issue_date', 'received_date']],
    ["contractor's all risk insurance (cari)", ['effectivity_date', 'surety_name']],
    ['cari', ['effectivity_date', 'surety_name']],
  ]),
  advance: new Map([
    ['advance payment bond', performanceSecurityFields],
  ]),
  progress: new Map([
    ['verified swa', ['date', 'start_date', 'end_date', 'progress', 'amount']],
    ['air', ['date', 'progress']],
    ['time elapsed & work accomplished', ['time_elapsed', 'slippage']],
    ['time elapsed', ['time_elapsed', 'slippage']],
    ['materials test report', ['date']],
    ['certificate of material testing', ['date_issued']],
    ['quality control assurance', ['start_date', 'end_date']],
  ]),
  retention: new Map([
    ['certificate of final acceptance', ['issuance_date']],
    ['warranty bond', ['effectivity_date', 'surety_name', 'amount_covered', 'reference_number']],
  ]),
};

export function checklistFields(type, item) {
  if (type !== 'bac' && isLetterRequest(item.label)) {
    return [{ key: 'received_date', ...fields.received_date, label: 'Date Received' }];
  }
  if ((type === 'progress' || type === 'final') && isPaymentCertificate(item)) {
    return paymentFieldDefinitions;
  }
  const keys = item.custom ? null : documents[type === 'final' ? 'progress' : type]?.get(item.label.trim().toLowerCase());
  return (keys ?? []).map((key) => ({ key, ...fields[key] }));
}

export function checklistItemDetails(type, item) {
  const field_definitions = checklistFields(type, item);
  const document_fields = field_definitions.some(({ computed }) => computed)
    ? readCertificateFields(item.document_fields, type) : item.document_fields;
  return { ...item, field_definitions, document_fields };
}

function decimal(value, label, signed = false) {
  const input = text(typeof value === 'number' ? String(value) : value, label);
  if (input === null) return null;
  const parsed = parseGroupedNumber(input, { signed });
  if (parsed === undefined) {
    throw new RequestError(400, `${label} must be ${signed ? 'a number' : 'a non-negative number'}.`);
  }
  return text(parsed, label, 240);
}

const validate = {
  date,
  amount,
  text: (value, label) => text(value, label, 240),
  number: decimal,
  'progress-percentage': (value) => {
    const { value: formatted, error } = parseProgressPercentage(value);
    if (error) throw new RequestError(400, error);
    return formatted;
  },
  'signed-number': (value, label) => decimal(value, label, true),
  boolean: (value, label) => value === null ? null : oneOf(value, [true, false], label),
};

export function updateDocumentFields(current, input, definitions, type) {
  if (input === undefined) return current;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'Document fields must be an object.');
  }
  const computedFields = definitions.filter(({ computed }) => computed);
  const overrideKeys = computedFields.map(({ key }) => certificateOverrideKey(key));
  const naKeys = computedFields.length ? definitions.map(({ key }) => paymentNAKey(key)) : [];
  const updated = computedFields.length ? readCertificateFields(current, type) : { ...current };
  for (const key of overrideKeys) {
    if (!Object.hasOwn(input, key)) continue;
    if (oneOf(input[key], [true, false], 'Calculation override')) updated[key] = true;
    else delete updated[key];
  }
  for (const [key, value] of Object.entries(input)) {
    if (overrideKeys.includes(key)) continue;
    if (naKeys.includes(key)) {
      updated[key] = oneOf(value, [true, false], 'Payment field N/A');
      continue;
    }
    const definition = definitions.find((field) => field.key === key);
    if (!definition) throw new RequestError(400, 'Unexpected field for this checklist item.');
    if (definition.computed && !updated[certificateOverrideKey(key)]) continue;
    if (value === updated[key]) continue;
    const normalized = definition.computed
      ? amount(value, definition.label, certificateOverrideAmountOptions(key))
      : validate[definition.kind](value, definition.label);
    if (normalized === null) delete updated[key];
    else updated[key] = normalized;
  }
  return computedFields.length ? applyCertificateAmounts(updated) : updated;
}
