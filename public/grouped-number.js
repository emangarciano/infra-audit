export function parseGroupedNumber(input, { signed = false, whole = false } = {}) {
  if (typeof input !== 'string' && typeof input !== 'number') return undefined;
  const value = String(input).trim();
  const sign = signed ? '-?' : '';
  const fraction = whole ? '' : '(?:\\.\\d+)?';
  const pattern = new RegExp(`^${sign}(?:\\d+|\\d{1,3}(?:,\\d{3})+)${fraction}$`);
  return pattern.test(value) ? value.replaceAll(',', '') : undefined;
}

export function formatGroupedNumber(value) {
  const [whole, fraction] = value.split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction === undefined ? '' : `.${fraction}`);
}
