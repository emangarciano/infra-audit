export const certificateOfPaymentLabel = 'Certificate of Payment';
export const certificateCalculatedFields = ['adjusted_gross', 'retention', 'vat', 'ewt', 'net_amount'];
export const certificateOverrideKey = (key) => `${key}_overridden`;
export const certificateOverrideAmountOptions = (key) => ({ signed: true, maxWholeDigits: key === 'net_amount' ? 14 : 13 });

const centavos = (amount) => amount ? BigInt(amount.replace('.', '')) : 0n;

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
export function certificateAmounts(fields) {
  const effective = (key, calculated) => fields[certificateOverrideKey(key)] ? fields[key] ?? null : calculated;
  const adjusted_gross = effective('adjusted_gross', adjustedGrossAmount(fields));
  const adjustedGross = centavos(adjusted_gross);
  // Dividing by 1.12 and applying the tax rates is exactly 5/112 and 2/112.
  const retention = effective('retention', adjusted_gross && formatAmount(roundCentavos(adjustedGross, 10n)));
  const vat = effective('vat', adjusted_gross && formatAmount(roundCentavos(adjustedGross * 5n, 112n)));
  const ewt = effective('ewt', adjusted_gross && formatAmount(roundCentavos(adjustedGross * 2n, 112n)));
  const net = centavos(fields.gross) - centavos(fields.liquidated_damage) - centavos(fields.recoupment)
    - centavos(retention) - centavos(vat) - centavos(ewt) - centavos(fields.accounts_payable);
  const net_amount = effective('net_amount', fields.gross ? formatAmount(net) : null);
  return { adjusted_gross, retention, vat, ewt, net_amount };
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

export function readCertificateFields(fields) {
  const updated = { ...fields };
  // Before overrides existed, adjusted gross was entered manually. Preserve it
  // if it differs from the formula, along with older manually entered deductions.
  if (fields.adjusted_gross && fields.adjusted_gross !== adjustedGrossAmount(fields)) {
    updated.adjusted_gross_overridden = true;
  } else if (!fields.adjusted_gross && !fields.adjusted_gross_overridden) {
    for (const key of certificateCalculatedFields) {
      if (fields[key] != null) updated[certificateOverrideKey(key)] = true;
    }
  }
  return applyCertificateAmounts(updated);
}
