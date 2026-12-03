export function parseProgressPercentage(input) {
  const value = typeof input === 'string' ? input.trim() : input;
  if (value == null || value === '') return { value: null };
  if (!['string', 'number'].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) > 100) {
    return { error: 'Enter a percentage from 0 to 100 with up to two decimal places.' };
  }
  return { value: Number(value).toFixed(2) };
}
