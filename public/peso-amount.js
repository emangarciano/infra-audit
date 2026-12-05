export function parsePesoAmount(input, { signed = false, maxWholeDigits = 13 } = {}) {
  if (typeof input !== 'string') return { error: 'format' };
  const negative = input.startsWith('-');
  const unsigned = negative ? input.slice(1) : input;
  if ((negative && !signed) || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(unsigned)) {
    return { error: 'format' };
  }
  const [digits, fraction = ''] = unsigned.replaceAll(',', '').split('.');
  const whole = BigInt(digits).toString();
  if (whole.length > maxWholeDigits) return { error: 'size' };
  const sign = negative && (whole !== '0' || Number(fraction) !== 0) ? '-' : '';
  return { value: `${sign}${whole}.${fraction.padEnd(2, '0')}` };
}
