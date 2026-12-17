import { parsePesoAmount } from './peso-amount.js';
import { formatGroupedNumber } from './grouped-number.js';

const form = document.querySelector('form');
const status = document.querySelector('#status');
const preview = document.querySelector('main');
const controls = document.querySelector('#controls');
const query = new URLSearchParams(location.search);
const id = query.get('id');

function message(text) {
  status.textContent = text;
  status.hidden = !text;
}

async function load() {
  if (!/^\d+$/.test(id)) throw new Error('Open a transmittal from an audited BAC transaction.');
  const params = new URLSearchParams({ revision: query.get('revision'), account_id: query.get('account_id') });
  const response = await fetch(`/api/transactions/${id}/transmittal?${params}`);
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Sign in again and reopen the transmittal from the transaction.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function fill(values) {
  for (const field of document.querySelectorAll('[data-field]')) {
    if (Object.hasOwn(values, field.dataset.field)) field.textContent = values[field.dataset.field] ?? '';
  }
}

function render(data, details) {
  const [year, , day] = details.date.split('-');
  const monthName = new Date(details.date).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  fill({
    ...data, ...details, date: `${Number(day)}-${monthName}-${year.slice(-2)}`,
    amount: data.amount == null ? '' : formatGroupedNumber(data.amount),
    budget: formatGroupedNumber(data.budget ?? details.budget),
    public: details.mode === 'Public Bidding' ? '/' : ' ',
    negotiated: details.mode === 'Negotiated Procurement' ? '/' : ' ',
  });
  const body = document.querySelector('tbody');
  body.replaceChildren();
  data.rows.forEach(({ label, state, remarks }, index) => {
    const row = body.insertRow();
    for (const value of [index + 1, label, state === 'Yes' ? '/' : '', state === 'No' ? '/' : '', remarks]) {
      row.insertCell().textContent = value;
    }
  });
  for (const list of preview.querySelectorAll('ol[data-group]')) {
    list.replaceChildren(...data.annex[list.dataset.group].map(label => {
      const item = document.createElement('li');
      item.textContent = label;
      return item;
    }));
  }
  form.hidden = true;
  preview.hidden = controls.hidden = false;
  fitPages();
  document.querySelector('#print').focus();
}

// Measure each sheet separately so a long list never changes the letter's scale.
function fitPages() {
  if (preview.hidden) return;
  for (const sheet of preview.querySelectorAll('.sheet')) {
    const content = sheet.querySelector('article');
    content.style.zoom = 1;
    const available = sheet.clientHeight - 2 * parseFloat(getComputedStyle(sheet).paddingTop) - 4;
    if (content.getBoundingClientRect().height <= available) continue;

    // Wrapping changes with zoom. Find the largest scale that fits within 1%.
    let low = 0;
    let high = 1;
    while (high - low > 0.01) {
      const scale = (low + high) / 2;
      content.style.zoom = scale;
      if (content.getBoundingClientRect().height <= available) low = scale;
      else high = scale;
    }
    content.style.zoom = low;
  }
}

async function setup() {
  const data = await load();
  message('');
  fill({ project: data.project });
  const key = 'pacco:transmittal:' + data.accountId;
  const recordKey = key + ':' + id;
  const { budget, date } = form.elements;
  date.value = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Manila' }).format(new Date());
  try {
    const defaults = JSON.parse(localStorage.getItem(recordKey) ?? localStorage.getItem(key) ?? '{}');
    for (const input of form.querySelectorAll('input, select')) {
      if (typeof defaults[input.name] === 'string') input.value = defaults[input.name];
    }
  } catch {
    message('Saved details could not be loaded. Enter them again to continue.');
  }
  if (data.budget != null) {
    budget.value = formatGroupedNumber(data.budget);
    budget.readOnly = true;
    document.querySelector('#budget-help').textContent = 'Approved budget comes from the ABC checklist item.';
  }

  form.hidden = false;
  form.addEventListener('input', event => event.target.setCustomValidity(''));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const details = Object.fromEntries(new FormData(form));
    for (const name of Object.keys(details)) {
      details[name] = details[name].trim();
      if (!details[name]) form.elements[name].setCustomValidity('Enter a value.');
    }
    const parsed = parsePesoAmount(details.budget);
    if (parsed.error) budget.setCustomValidity('Enter a valid peso amount with up to two decimal places.');
    if (!form.reportValidity()) return;
    details.budget = parsed.value;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const current = await load();
      message('');
      const { mode, budget, ...defaults } = details;
      try {
        localStorage.setItem(key, JSON.stringify(defaults));
        localStorage.setItem(recordKey, JSON.stringify({ ...defaults, mode, budget: current.budget == null ? budget : undefined }));
      } catch {
        message('This browser could not remember your entries. You can still print this letter.');
      }
      render(current, details);
    } catch (error) {
      message(error.message);
    } finally {
      button.disabled = false;
    }
  });
}

document.querySelector('#cancel').addEventListener('click', () => window.close());
document.querySelector('#print').addEventListener('click', () => window.print());
document.querySelector('#edit').addEventListener('click', () => {
  preview.hidden = controls.hidden = true;
  form.hidden = false;
  form.elements.date.focus();
});
window.addEventListener('beforeprint', fitPages);
setup().catch(error => message(error.message));
