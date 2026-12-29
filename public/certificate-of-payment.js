export const certificateOfPaymentLabel = 'Certificate of Payment';
export const certificateCalculatedFields = ['adjusted_gross', 'retention', 'vat', 'ewt', 'net_amount'];
export const certificateOverrideKey = (key) => `${key}_overridden`;
export const certificateOverrideAmountOptions = (key) => ({ signed: true, maxWholeDigits: key === 'net_amount' ? 14 : 13 });

export const paymentNAKey = (key) => `${key}_not_applicable`;
const progressDefaults = ['liquidated_damage', 'adjusted_gross', 'gravel_sand_taxes', 'accounts_payable'];

const centavos = (amount) => amount ? BigInt(amount.replace('.', '')) : 0n;
const deductionFields = [
  'liquidated_damage', 'recoupment', 'retention', 'vat', 'ewt', 'accounts_payable', 'gravel_sand_taxes', 'other_deductions',
];
const totalDeductions = (fields) => deductionFields.reduce((total, key) => total + centavos(fields[key]), 0n);

function formatAmount(value) {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(3, '0');
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function roundCentavos(numerator, denominator) {
  if (numerator < 0n) return -roundCentavos(-numerator, denominator);
  return (numerator + denominator / 2n) / denominator;
}

function adjustedGrossAmount(fields) {
  return fields.gross ? formatAmount(centavos(fields.gross) - centavos(fields.liquidated_damage)) : null;
}

// Nonblank inputs are peso amounts normalized to two decimal places.
function calculateAmounts(fields) {
  const effective = (key, calculated) => {
    if (key !== 'adjusted_gross' && fields[paymentNAKey(key)]) return null;
    return fields[certificateOverrideKey(key)] ? fields[key] ?? null : calculated;
  };
  const adjusted_gross = effective('adjusted_gross', adjustedGrossAmount(fields));
  const adjustedGross = centavos(adjusted_gross);
  // Dividing by 1.12 and applying the tax rates is exactly 5/112 and 2/112.
  const retention = effective('retention', adjusted_gross && formatAmount(roundCentavos(adjustedGross, 10n)));
  const vat = effective('vat', adjusted_gross && formatAmount(roundCentavos(adjustedGross * 5n, 112n)));
  const ewt = effective('ewt', adjusted_gross && formatAmount(roundCentavos(adjustedGross * 2n, 112n)));
  const net = centavos(fields.gross) - totalDeductions({ ...fields, retention, vat, ewt });
  const net_amount = effective('net_amount', fields.gross ? formatAmount(net) : null);
  return { adjusted_gross, retention, vat, ewt, net_amount };
}

export function certificateAmounts(fields) {
  const applicable = { ...fields };
  for (const key of ['gross', 'adjusted_gross', 'net_amount', ...deductionFields]) {
    if (!fields[paymentNAKey(key)]) continue;
    delete applicable[key];
    delete applicable[certificateOverrideKey(key)];
  }
  const amounts = calculateAmounts(applicable);
  for (const key of certificateCalculatedFields) {
    if (fields[paymentNAKey(key)]) {
      amounts[key] = fields[certificateOverrideKey(key)] ? fields[key] ?? null : null;
    }
  }
  return amounts;
}

export function applyCertificateAmounts(fields) {
  const updated = { ...fields };
  for (const [key, value] of Object.entries(certificateAmounts(fields))) {
    if (value === null) delete updated[key];
    else updated[key] = value;
    if (!updated[certificateOverrideKey(key)]) delete updated[certificateOverrideKey(key)];
  }
  return updated;
}

export function readCertificateFields(fields, type) {
  const updated = { ...fields };
  // Before overrides existed, adjusted gross was entered manually. Preserve it
  // if it differs from the formula, along with older manually entered deductions.
  if (fields.adjusted_gross && fields.adjusted_gross !== adjustedGrossAmount(fields)) {
    updated.adjusted_gross_overridden = true;
  } else if (!fields.adjusted_gross && !fields.adjusted_gross_overridden && !fields[paymentNAKey('adjusted_gross')]) {
    for (const key of certificateCalculatedFields) {
      if (fields[key] != null) updated[certificateOverrideKey(key)] = true;
    }
  }
  const defaults = type === 'progress' ? progressDefaults
    : type === 'advance' || type === 'retention' ? ['adjusted_gross', ...deductionFields] : [];
  for (const key of defaults) {
    const marker = paymentNAKey(key);
    const manualAmount = fields[key] != null &&
      (!certificateCalculatedFields.includes(key) || updated[certificateOverrideKey(key)]);
    if (!Object.hasOwn(updated, marker) && !manualAmount) updated[marker] = true;
  }
  return applyCertificateAmounts(updated);
}

export function certificateVoucher(fields, type) {
  const amounts = readCertificateFields(fields, type);
  for (const key of ['gross', 'adjusted_gross', 'net_amount', ...deductionFields]) {
    if (amounts[paymentNAKey(key)]) delete amounts[key];
  }
  const voucher = Object.fromEntries([
    'gross', 'liquidated_damage', 'adjusted_gross', 'recoupment', 'retention', 'vat', 'ewt', 'gravel_sand_taxes', 'net_amount',
  ].map((key) => [key, amounts[key] || null]));
  const { accounts_payable, other_deductions } = amounts;
  voucher.others = accounts_payable || other_deductions
    ? formatAmount(centavos(accounts_payable) + centavos(other_deductions)) : null;
  if (!Object.values(voucher).some(Boolean)) return null;
  voucher.deductions = deductionFields.some((key) => amounts[key]) ? formatAmount(totalDeductions(amounts)) : null;
  return voucher;
}

export function sumVouchers(vouchers) {
  const totals = new Map();
  for (const voucher of vouchers) {
    for (const [key, amount] of Object.entries(voucher)) {
      if (amount !== null) totals.set(key, (totals.get(key) ?? 0n) + centavos(amount));
      else if (!totals.has(key)) totals.set(key, null);
    }
  }
  return totals.size ? Object.fromEntries([...totals].map(([key, total]) => [
    key, total === null ? null : formatAmount(total),
  ])) : null;
}
