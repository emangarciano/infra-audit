export const certificateOfPaymentLabel = 'Certificate of Payment';
export const certificateCalculatedFields = ['retention', 'vat', 'ewt', 'net_amount'];

const centavos = (amount) => amount ? BigInt(amount.replace('.', '')) : 0n;

function formatAmount(value) {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(3, '0');
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

// The inputs are nonnegative peso amounts normalized to two decimal places.
export function certificateAmounts(fields, previous) {
  if (!fields.adjusted_gross) {
    // Keep figures entered before this certificate had an adjusted gross field.
    return Object.fromEntries(certificateCalculatedFields.map((key) => [
      key, previous.adjusted_gross ? null : previous[key] ?? null,
    ]));
  }

  const adjustedGross = centavos(fields.adjusted_gross);
  // Round each finished deduction half up in centavos. The tax rates on
  // adjusted gross divided by 1.12 are exactly 5/112 and 2/112.
  const vat = (adjustedGross * 5n + 56n) / 112n;
  const ewt = (adjustedGross * 2n + 56n) / 112n;
  const retention = (adjustedGross + 5n) / 10n;
  const net = centavos(fields.gross) - centavos(fields.liquidated_damage) - centavos(fields.recoupment)
    - retention - vat - ewt - centavos(fields.accounts_payable);

  return {
    retention: formatAmount(retention),
    vat: formatAmount(vat),
    ewt: formatAmount(ewt),
    net_amount: fields.gross ? formatAmount(net) : null,
  };
}
