import { parsePesoAmount } from './peso-amount.js';
import { formatGroupedNumber, parseGroupedNumber } from './grouped-number.js';
import { parseProgressPercentage } from './progress-percentage.js';
import { complianceDescription, complianceReasons, documentComplianceHistory } from './checklist-compliance.js';
import { applyChecklistEdits, checklistDraftStore, checklistItemEdit, checklistSaveItems, documentFieldEdits } from './checklist-draft.js';
import { applyCertificateAmounts, certificateOverrideAmountOptions, certificateOverrideKey, paymentNAKey } from './certificate-of-payment.js';

const screen = document.querySelector('#screen');
const toast = document.querySelector('#toast');
const notice = document.querySelector('#notice');
const toastStatus = document.querySelector('#toast-status');
const navigation = document.querySelector('#navigation');
const account = document.querySelector('#account');
const dialog = document.querySelector('#action-dialog');
const manilaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Manila' });
const manilaTime = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila',
});
const pesoCurrency = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' });
const pesoDelta = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', signDisplay: 'exceptZero' });
const pesoAmountAttributes = 'inputmode="decimal" maxlength="23" data-numeric="amount"';
const amendmentTypes = [
  ['extension', 'Extension Order'], ['suspension', 'Suspension Order'],
  ['resume', 'Resume Order'], ['variation', 'Variation Order'],
];
const amendmentLabels = Object.fromEntries(amendmentTypes);
const roleNames = {
  intake: 'Administrative staff', auditor: 'Auditor', supervisor: 'Supervisor', 'system-admin': 'System administrator',
};
const actionLabels = {
  register: 'Registered', start: 'Audit started', checklist: 'Checklist updated', correct: 'Transaction corrected',
  project_correction: 'Project corrected', suspend: 'Suspended', resubmit: 'Resubmitted',
  resume: 'Audit resumed', certify: 'Marked Audited', void: 'Duplicate voided',
};
const fieldLabels = {
  title: 'Project name', barangay: 'Barangay', municipality: 'Municipality',
  contractor: 'Contractor', contract_amount: 'Contract amount',
  contract_date: 'Contract date', contract_duration: 'Contract duration',
  obligation_request_reference: 'Obligation request reference',
  reference: 'Reference or title', received_on: 'Received or created date', notes: 'Transaction notes',
};
let user;
let lookups;
let navigationVersion = 0;
let noticeTimer;
let projectListObserver;
let checklistNameObserver;
let checklistAutosaveTimer;
const checklistAutosaveInterval = 60 * 1000;

const today = () => manilaDate.format(new Date());
const isAuditRole = () => ['auditor', 'supervisor'].includes(user?.role);
const route = () => location.hash.slice(1) || 'projects';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

function showNotice(message, isError = false, latestLink) {
  clearTimeout(noticeTimer);
  toast.hidden = !message;
  toast.classList.toggle('error', isError);
  notice.textContent = message;
  toastStatus.textContent = message;
  if (message) noticeTimer = setTimeout(() => showNotice(''), 10_000);
  if (latestLink) {
    const review = document.createElement('a');
    review.href = latestLink;
    review.target = '_blank';
    review.rel = 'noopener';
    review.textContent = 'Open latest record in a new tab';
    notice.append(review);
  }
}

document.querySelector('#close-toast').addEventListener('click', () => showNotice(''));

async function api(path, method = 'GET', body, signal) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method, signal,
      ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
  } catch {
    throw new Error('Cannot reach the office server. Your form is still open.');
  }
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, code: data.code });
  return data;
}

function field(label, name, value = '', attributes = '', kind = 'text') {
  return `<label>${escape(label)}<input name="${name}" type="${kind}" value="${escape(value)}" ${attributes}></label>`;
}

function numericInputValue(input) {
  const raw = input.value.trim();
  if (!raw) return { value: '' };
  const kind = input.dataset.numeric;
  if (kind === 'amount') {
    const options = input.hasAttribute('data-computed') ? certificateOverrideAmountOptions(input.name) : undefined;
    const { value } = parsePesoAmount(raw, options);
    return value === undefined
      ? { error: `Enter a peso amount with at most ${options?.maxWholeDigits ?? 13} whole digits and two decimal places.` }
      : { value };
  }
  if (kind === 'progress-percentage') return parseProgressPercentage(raw);
  const signed = kind === 'signed-number';
  const whole = kind === 'extension-days';
  const value = parseGroupedNumber(raw, { signed, whole });
  if (whole && (value === undefined || Number(value) < Number(input.dataset.minimum) || Number(value) > 2147483647)) {
    return { error: `Enter a whole number from ${input.dataset.minimum} to 2,147,483,647.` };
  }
  if (value === undefined || value.length > 240) {
    return { error: signed ? 'Enter a number with correctly placed commas.' : 'Enter a non-negative number with correctly placed commas.' };
  }
  return { value };
}

function formatNumericInput(input) {
  const { value } = numericInputValue(input);
  if (value !== undefined) input.value = formatGroupedNumber(value);
}

function validateNumericInput(input) {
  input.setCustomValidity(numericInputValue(input).error ?? '');
}

function groupNumericEdit(input, regroup, movePastSeparator) {
  const raw = input.value;
  const kind = input.dataset.numeric;
  const whole = kind === 'extension-days';
  const trailingPoint = !whole && raw.endsWith('.') ? '.' : '';
  const digits = trailingPoint ? raw.slice(0, -1) : raw;
  const value = parseGroupedNumber(regroup ? digits.replaceAll(',', '') : digits, {
    signed: kind === 'signed-number' || input.hasAttribute('data-computed'), whole,
  });
  if (value === undefined) return false;

  const formatted = formatGroupedNumber(value) + trailingPoint;
  if (formatted !== raw) {
    const position = (offset) => {
      const characters = raw.slice(0, offset).replaceAll(',', '').length;
      let index = 0;
      for (let remaining = characters; remaining > 0 && index < formatted.length; index++) {
        if (formatted[index] !== ',') remaining--;
      }
      return movePastSeparator && formatted[index] === ',' ? index + 1 : index;
    };
    const start = position(input.selectionStart);
    const end = position(input.selectionEnd);
    const direction = input.selectionDirection;
    input.value = formatted;
    input.setSelectionRange(start, end, direction);
  }
  return true;
}

function bindNumericInputs(form) {
  for (const input of form.querySelectorAll('[data-numeric]')) {
    let grouped = false;
    const format = () => {
      formatNumericInput(input);
      grouped = Boolean(input.value) && !numericInputValue(input).error;
    };
    format();
    input.addEventListener('input', (event) => {
      if (input.dataset.numeric !== 'progress-percentage' && !event.isComposing) {
        const simpleEdit = event.inputType?.startsWith('delete') ||
          (event.inputType === 'insertText' && /^[0-9.-]$/.test(event.data ?? ''));
        grouped = groupNumericEdit(input, grouped && simpleEdit, event.inputType === 'deleteContentForward');
      }
      validateNumericInput(input);
    });
    if (input.hasAttribute('data-computed')) input.addEventListener('focus', format);
    input.addEventListener('blur', format);
    form.addEventListener('submit', format);
  }
}

function remarks(label, name, value = '', max = 1000) {
  return `<label>${escape(label)}<textarea name="${name}" maxlength="${max}">${escape(value)}</textarea></label>`;
}

function options(values, selected) {
  return values.map(([value, label]) => `<option value="${escape(value)}"${String(value) === String(selected) ? ' selected' : ''}>${escape(label)}</option>`).join('');
}

function select(label, name, values, selected, attributes = '') {
  return `<label>${escape(label)}<select name="${name}" ${attributes}>${options(values, selected)}</select></label>`;
}

function heading(title, actions = '', subtitle = '') {
  return `<div class="page-heading"><div><h1 tabindex="-1">${escape(title)}</h1>${subtitle ? `<p class="muted">${escape(subtitle)}</p>` : ''}</div><div class="actions">${actions}</div></div>`;
}

function backLink(path, name) {
  return `<a class="back" href="#${escape(path)}" aria-label="Back to ${escape(name)}"><span aria-hidden="true">←</span> Back</a>`;
}

function badge(status, voided = false) {
  const className = escape(status.toLowerCase().replaceAll(' ', '-'));
  return `<span class="badge ${className}">${escape(status)}</span>${voided ? ' <span class="badge voided">Voided</span>' : ''}`;
}

function mount(markup, focus = true) {
  clearInterval(checklistAutosaveTimer);
  checklistNameObserver?.disconnect();
  projectListObserver?.disconnect();
  screen.innerHTML = markup;
  if (focus) screen.querySelector('h1')?.focus();
}

function updateHeader(onProjectList = false) {
  navigation.innerHTML = user && user.role !== 'system-admin'
    ? `<a href="#projects"${onProjectList ? ' aria-current="page"' : ''}>Projects</a>` : '';
  account.innerHTML = user
    ? `<span>${escape(user.displayName)} · ${roleNames[user.role]}</span><button id="sign-out" type="button">Sign out</button>`
    : '';
  account.querySelector('button')?.addEventListener('click', async () => {
    try {
      await api('/session', 'DELETE', {});
      navigationVersion++;
      user = null;
      lookups = null;
      if (dialog.open) dialog.close();
      showNotice('');
      displayLogin();
    } catch (error) {
      showNotice(error.message, true);
    }
  });
}

function submit(form, work, { localError, conflict } = {}) {
  bindNumericInputs(form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const buttons = [...form.querySelectorAll('[type="submit"]')];
    if (buttons.some((button) => button.disabled)) return;
    buttons.forEach((button) => { button.disabled = true; });
    if (localError) localError.hidden = true;
    else showNotice('');
    try {
      await work(Object.fromEntries(new FormData(form)));
    } catch (error) {
      if (localError) {
        localError.textContent = error.message;
        localError.hidden = false;
        if (error.code === 'revision' && conflict) {
          const review = document.createElement('a');
          review.href = conflict;
          review.target = '_blank';
          review.rel = 'noopener';
          review.textContent = 'Open latest record in a new tab';
          localError.append(review);
        }
        localError.focus();
      } else {
        showNotice(error.message, true, error.code === 'revision' ? conflict : undefined);
      }
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  });
}

function displayLogin() {
  updateHeader();
  mount(`<section class="panel login"><h1 tabindex="-1">Sign in</h1><p class="muted">PACCO office audit register</p>
    <form id="login-form" class="stack">
      ${field('Username', 'username', '', 'autocomplete="username" required maxlength="64"')}
      ${field('Four-digit PIN', 'pin', '', 'autocomplete="current-password" required inputmode="numeric" pattern="[0-9]{4}" maxlength="4"', 'password')}
      <button class="primary" type="submit">Sign in</button>
    </form></section>`);
  submit(screen.querySelector('form'), async (body) => {
    user = await api('/session', 'POST', body);
    await displayRoute();
  });
}

async function saveNew(path, body) {
  try {
    return await api(path, 'POST', body);
  } catch (error) {
    if (error.code !== 'duplicate') throw error;
    if (window.confirm(error.message)) return api(path, 'POST', { ...body, allow_duplicate: true });
    return null;
  }
}

function transactionTable(rows, label) {
  return `<div class="table-panel" role="region" aria-label="${label}" tabindex="0"><table><thead><tr>
        <th scope="col">Type</th><th scope="col">Particulars</th>
        <th scope="col">Status</th><th scope="col">Assigned auditor</th><th scope="col">Latest action date</th>
      </tr></thead><tbody>${rows.map((row) => `<tr class="transaction-row">
        <td>${escape(lookups.types[row.type])}</td>
        <td class="transaction-particulars">${escape(row.notes || '—')}</td>
        <td>${badge(row.status, row.voided)}</td><td>${escape(row.assigned_auditor)}</td>
        <td>${escape(row.latest_action_on)}
          <a class="transaction-link" href="#transaction/${row.id}" aria-label="Open ${escape(lookups.types[row.type])} transaction"></a>
        </td>
      </tr>`).join('')}</tbody></table></div>`;
}

const newActionContent = `New
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" aria-hidden="true">
    <path d="M12 5v14M5 12h14"/>
  </svg>`;

function projectTransactions(projectId, rows, canViewAmendments) {
  const active = rows.filter(({ voided }) => !voided);
  const voided = rows.filter((row) => row.voided);
  return `<section class="panel stack" aria-labelledby="project-transactions">
    <div class="actions">
      <h2 id="project-transactions">Transactions</h2>
      <a class="button primary icon-button" href="#new-transaction/${projectId}" aria-label="New transaction">${newActionContent}</a>
      ${canViewAmendments ? `<a class="button icon-button" href="#amendments/${projectId}">Amendments
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 13h8m-8 4h8"/>
        </svg></a>` : ''}
    </div>
    ${active.length ? transactionTable(active, 'Active transactions')
      : `<p class="empty">${voided.length ? 'No active transactions for this project.' : 'No transactions for this project.'}</p>`}
    ${voided.length ? `<details><summary>Voided transactions (${voided.length})</summary>
      ${transactionTable(voided, 'Voided transactions')}</details>` : ''}
    </section>`;
}

function projectLabel(name, reference) {
  return reference ? `${name} (${reference})` : name;
}

function projectBrowser(inPicker = false) {
  const results = '<div data-project-results aria-live="polite"></div>';
  return `<section class="panel stack${inPicker ? '' : ' projects-browser'}" aria-label="Project register" data-project-browser>
    ${inPicker ? field('Search projects', 'project_search', '', 'placeholder="Name, project reference or obligation request"', 'search')
      : `<div class="project-browser-toolbar">
        <label class="project-search">Search: <input name="project_search" type="search" placeholder="Project name, project reference, obligation request number"></label>
        <a class="back" href="#projects" aria-label="Back to contractors" data-contractors hidden><span aria-hidden="true">←</span> Back</a>
      </div>`}
    ${inPicker ? results : `<p id="project-list-hint" class="project-list-hint muted">Scroll for more rows</p>
      <div class="project-list-scroll" role="region" aria-label="Project list" tabindex="0">${results}</div>`}
  </section>`;
}

function bindProjectBrowser(container, projects, chooseProject) {
  const input = container.querySelector('[name="project_search"]');
  const searchLabel = input.closest('label');
  const back = container.querySelector('[data-contractors]');
  const results = container.querySelector('[data-project-results]');
  const scrollRegion = container.querySelector('.project-list-scroll');
  if (scrollRegion) {
    const hint = container.querySelector('.project-list-hint');
    projectListObserver = new ResizeObserver(() => {
      const overflows = scrollRegion.scrollHeight > scrollRegion.clientHeight;
      hint.classList.toggle('is-visible', overflows);
      if (overflows) scrollRegion.setAttribute('aria-describedby', hint.id);
      else scrollRegion.removeAttribute('aria-describedby');
    });
    projectListObserver.observe(scrollRegion);
    projectListObserver.observe(results);
  }
  const missingContractor = 'No contractor recorded';
  const grouped = new Map();
  for (const project of projects) {
    const contractor = project.contractor?.trim() || null;
    if (!grouped.has(contractor)) grouped.set(contractor, []);
    grouped.get(contractor).push(project);
  }
  const contractors = [...grouped.keys()].sort((a, b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return a.localeCompare(b);
  });
  // Undefined shows the contractor list. Null selects projects with no contractor.
  let selectedContractor;
  let searchVersion = 0;
  let timer;
  let displayedProjects;

  function projectRows(rows, browsingContractor = false) {
    displayedProjects = rows;
    const contractorTable = browsingContractor && !chooseProject;
    const tableClass = contractorTable ? ' contractor-project-table' : '';
    return `<section class="table-panel project-table${tableClass}" aria-label="Project results"${chooseProject ? ' tabindex="0"' : ''}><table>
      <thead><tr>${chooseProject
        ? '<th scope="col">Project name</th><th scope="col">Project reference</th><th scope="col">Contractor</th>'
        : '<th scope="col">Ref</th><th scope="col">Name</th><th scope="col">Location</th><th scope="col" class="project-amount">Amount</th>'}</tr></thead>
      <tbody>${rows.map((project, index) => chooseProject
        ? `<tr><td><button class="link project-choice" type="button" data-project-choice="${index}"
          aria-label="${escape(projectLabel(project.title, project.reference))}, ${escape(project.contractor?.trim() || missingContractor)}">${escape(project.title)}</button></td>
          <td>${escape(project.reference ?? '—')}</td><td>${escape(project.contractor?.trim() || missingContractor)}</td></tr>`
        : `<tr class="project-row"><td>${escape(project.reference ?? '—')}</td>
          <td>${contractorTable
            ? `${escape(project.title)}<a class="project-row-link" href="#project/${project.id}" aria-label="Open ${escape(project.title)}"></a>`
            : `<a class="project-link" href="#project/${project.id}">${escape(project.title)}</a>`}</td>
          <td>${escape(projectLocation(project) || '—')}</td>
          <td class="project-amount">${project.contract_amount == null ? '—' : pesoCurrency.format(project.contract_amount)}</td></tr>`).join('')}</tbody>
    </table></section>`;
  }

  function browse() {
    if (scrollRegion) scrollRegion.scrollTop = 0;
    const browsingContractor = selectedContractor !== undefined;
    if (back) {
      searchLabel.hidden = browsingContractor;
      back.hidden = !browsingContractor;
    }
    if (!projects.length) {
      results.innerHTML = '<p class="empty">No projects registered.</p>';
    } else if (browsingContractor) {
      results.innerHTML = `<div class="project-results-heading">
        <h2 tabindex="-1">${escape(selectedContractor ?? missingContractor)}</h2>
        ${back ? '' : '<button type="button" data-contractors>Back to contractors</button>'}
      </div>${projectRows(grouped.get(selectedContractor), browsingContractor)}`;
    } else {
      results.innerHTML = `<h2 tabindex="-1">Contractors</h2><ul class="contractor-list">
        ${contractors.map((contractor, index) => `<li><button type="button" data-contractor="${index}">
          ${escape(contractor ?? missingContractor)}</button></li>`).join('')}
      </ul>`;
    }
  }

  container.addEventListener('click', (event) => {
    const choice = event.target.closest('[data-project-choice]');
    if (choice) {
      chooseProject(displayedProjects[Number(choice.dataset.projectChoice)]);
      return;
    }
    const contractor = event.target.closest('[data-contractor]');
    const returnToContractors = event.target.closest('[data-contractors]');
    if (!contractor && !returnToContractors) return;
    if (returnToContractors?.matches('a')) {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
    }
    selectedContractor = contractor ? contractors[Number(contractor.dataset.contractor)] : undefined;
    browse();
    if (back) (contractor ? back : input).focus();
    else results.querySelector('h2')?.focus();
  });
  input.addEventListener('input', () => {
    const version = ++searchVersion;
    const routeVersion = navigationVersion;
    const query = input.value.trim();
    clearTimeout(timer);
    if (!query) {
      browse();
      return;
    }
    if (scrollRegion) scrollRegion.scrollTop = 0;
    results.innerHTML = '<p class="empty">Searching projects…</p>';
    timer = setTimeout(async () => {
      const isCurrent = () => version === searchVersion && routeVersion === navigationVersion && container.isConnected;
      if (!isCurrent()) return;
      try {
        const matches = await api(`/projects?${new URLSearchParams({ q: query })}`);
        if (isCurrent()) results.innerHTML = matches.length ? projectRows(matches)
          : '<p class="empty">No projects match your search.</p>';
      } catch (error) {
        if (isCurrent()) results.innerHTML = `<p class="empty">${escape(error.message)}</p>`;
      }
    }, 250);
  });
  browse();
}

function displayProjects(projects) {
  mount(`<div class="page-heading projects-heading">
      <h1 tabindex="-1">Projects</h1>
      <a class="button primary icon-button" href="#new-project" aria-label="New project">${newActionContent}</a>
    </div>
    ${projectBrowser()}`);
  bindProjectBrowser(screen.querySelector('[data-project-browser]'), projects);
}

function contractorPicker(record, creating) {
  return `<div class="project-field">
    <strong>Contractor</strong>
    <div class="project-field">
      <p id="selected-contractor" aria-live="polite">${escape(record.contractor ?? (creating ? 'No contractor selected' : 'No contractor recorded'))}</p>
      <input type="hidden" name="contractor_id" value="${escape(record.contractor_id)}">
      <input type="hidden" name="contractor" value="${escape(record.contractor)}">
      <button type="button" id="choose-contractor" aria-haspopup="dialog" aria-controls="contractor-picker"
        aria-describedby="selected-contractor">Choose Contractor</button>
      ${creating ? '<p id="contractor-selection-error" role="alert" hidden>Choose a contractor to create this project.</p>' : ''}
    </div>
  </div>`;
}

function contractorSearchKey(name) {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function bindContractorPicker(form) {
  const button = form.querySelector('#choose-contractor');
  const selection = form.querySelector('#selected-contractor');
  const selectionError = form.querySelector('#contractor-selection-error');
  form.insertAdjacentHTML('afterend', `
    <dialog id="contractor-picker" aria-labelledby="contractor-picker-title">
      <div class="stack">
        <h2 id="contractor-picker-title">Choose Contractor</h2>
        <div class="stack" data-saved-contractors>
          <label>Search contractors<input type="search" maxlength="200"></label>
          <div class="actions">
            <button class="icon-button" type="button" data-add-contractor aria-label="New contractor">${newActionContent}</button>
            ${selectionError ? '' : '<button type="button" data-clear-contractor>No contractor recorded</button>'}
          </div>
          <div>
            <p data-empty-contractors role="status"></p>
            <ul class="contractor-list" aria-label="Saved contractors" hidden></ul>
          </div>
        </div>
        <form class="stack" hidden>
          ${field('New contractor name', 'contractor_name', '', 'required maxlength="200"')}
          <p data-contractor-match role="status" hidden></p>
          <div class="actions">
            <button type="submit" class="primary">Use contractor</button>
            <button type="button" data-back-to-contractors>Back to saved contractors</button>
          </div>
        </form>
        <div class="actions"><button type="button" data-cancel-contractor>Cancel</button></div>
      </div>
    </dialog>`);
  const chooser = form.nextElementSibling;
  const saved = chooser.querySelector('[data-saved-contractors]');
  const list = saved.querySelector('ul');
  const emptyList = saved.querySelector('[data-empty-contractors]');
  const search = saved.querySelector('input');
  const addForm = chooser.querySelector('form');
  const newName = addForm.elements.contractor_name;
  const matchMessage = addForm.querySelector('[data-contractor-match]');
  const useContractor = addForm.querySelector('[type="submit"]');
  let contractors = lookups.contractors;
  let refreshTimer;
  let refreshVersion = 0;

  function showSavedContractors() {
    const query = contractorSearchKey(search.value);
    const matches = contractors.filter(({ name }) => contractorSearchKey(name).includes(query));
    const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.contractorId : null;
    list.hidden = matches.length === 0;
    emptyList.textContent = matches.length ? ''
      : contractors.length ? 'No contractors match your search.' : 'No contractors saved.';
    list.innerHTML = matches.map(({ id, name }) => `<li><button type="button" data-contractor-id="${escape(id)}"
      ${String(id) === form.elements.contractor_id.value ? 'aria-current="true"' : ''}>${escape(name)}</button></li>`).join('');
    if (focusedId) (list.querySelector(`[data-contractor-id="${focusedId}"]`) ?? search).focus();
  }

  function setAddMode(adding) {
    saved.hidden = adding;
    addForm.hidden = !adding;
    (adding ? newName : search).focus();
  }

  function chooseContractor(id, name) {
    form.elements.contractor_id.value = id ?? '';
    form.elements.contractor.value = name;
    selection.textContent = name || 'No contractor recorded';
    if (selectionError) selectionError.hidden = true;
    button.setAttribute('aria-describedby', 'selected-contractor');
    chooser.close();
  }

  function findMatch() {
    const query = contractorSearchKey(newName.value);
    return contractors.find(({ name }) => contractorSearchKey(name) === query);
  }

  function showMatch() {
    const match = findMatch();
    matchMessage.hidden = !match;
    matchMessage.textContent = match ? `Already saved as ${match.name}.` : '';
    useContractor.textContent = match ? 'Use saved contractor' : 'Use contractor';
  }

  function refreshContractors() {
    const version = ++refreshVersion;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      if (!chooser.open || !chooser.isConnected) return;
      try {
        const updated = await api('/contractors');
        if (version !== refreshVersion || !chooser.open || !chooser.isConnected) return;
        if (updated.length === contractors.length && updated.every(({ id, name }, index) =>
          id === contractors[index].id && name === contractors[index].name)) return;
        contractors = updated;
        showSavedContractors();
        showMatch();
      } catch {
        // Keep the current list available during a temporary connection failure.
      }
    }, 200);
  }

  button.addEventListener('click', () => {
    search.value = '';
    newName.value = form.elements.contractor_id.value ? '' : form.elements.contractor.value;
    newName.setCustomValidity('');
    showSavedContractors();
    showMatch();
    saved.hidden = false;
    addForm.hidden = true;
    chooser.showModal();
    search.focus();
    refreshContractors();
  });
  chooser.addEventListener('close', () => {
    if (chooser.open) return;
    clearTimeout(refreshTimer);
    refreshVersion++;
    button.focus();
  });
  chooser.querySelector('[data-cancel-contractor]').addEventListener('click', () => chooser.close());
  chooser.querySelector('[data-add-contractor]').addEventListener('click', () => setAddMode(true));
  chooser.querySelector('[data-back-to-contractors]').addEventListener('click', () => setAddMode(false));
  chooser.querySelector('[data-clear-contractor]')?.addEventListener('click', () => chooseContractor(null, ''));
  search.addEventListener('input', () => {
    showSavedContractors();
    refreshContractors();
  });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      chooser.close();
    }
  });
  list.addEventListener('click', (event) => {
    const selected = event.target.closest('[data-contractor-id]');
    const contractor = selected && contractors.find(({ id }) => String(id) === selected.dataset.contractorId);
    if (contractor) chooseContractor(contractor.id, contractor.name);
  });
  newName.addEventListener('input', () => {
    newName.setCustomValidity('');
    showMatch();
    refreshContractors();
  });
  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = newName.value.trim().replace(/\s+/g, ' ');
    if (!name) {
      newName.setCustomValidity('Enter a contractor name.');
      newName.reportValidity();
      return;
    }
    const match = findMatch();
    chooseContractor(match?.id, match?.name ?? name);
  });
  return chooser;
}

function projectFields(record = {}, creating = false) {
  const required = creating ? 'required' : '';
  const name = field('Project name', 'title', record.title, 'required maxlength="200"');
  const optionalLabel = creating ? '' : ' (optional)';
  const barangay = field(`Barangay${optionalLabel}`, 'barangay', record.barangay, 'maxlength="200"');
  const municipality = field(`Municipality${optionalLabel}`, 'municipality', record.municipality, 'maxlength="200"');
  const reference = field('Project reference', 'reference', record.reference, `maxlength="200" ${required}`);
  return `${reference}${name}${barangay}${municipality}
    ${contractorPicker(record, creating)}
    ${field('Contract amount (₱)', 'contract_amount', record.contract_amount, `${pesoAmountAttributes} ${required}`)}`;
}

function displayNewProject() {
  mount(`${backLink('projects', 'Projects')}${heading('New project')}
    <form class="panel stack new-project-form">${projectFields({}, true)}
    <div class="actions"><button class="primary" type="submit">Create project</button></div></form>`);
  const form = screen.querySelector('form');
  bindContractorPicker(form);
  submit(form, async (body) => {
    if (!body.contractor_id && !body.contractor) {
      form.querySelector('#contractor-selection-error').hidden = false;
      const button = form.querySelector('#choose-contractor');
      button.setAttribute('aria-describedby', 'selected-contractor contractor-selection-error');
      button.focus();
      return;
    }
    const record = await saveNew('/projects', body);
    if (record) location.hash = `project/${record.id}`;
  });
}

function projectLocation({ barangay, municipality } = {}) {
  return [barangay, municipality].filter(Boolean).join(', ');
}

const projectMilestoneLabels = {
  bac: 'BAC Docs Audited',
  advance: 'Adv Payment Claimed',
  progress: '1st Billing Audited',
  final: 'Final Billing Audited',
  retention: 'Retention Claimed',
};

function latestProjectMilestoneLabel(transactions) {
  const latest = transactions.find(({ type, status, voided }) =>
    !voided && (status === 'Audited' || type === 'advance' || type === 'retention'));
  return projectMilestoneLabels[latest?.type] ?? null;
}

function voucherAmounts(voucher, rows) {
  return `<dl class="voucher-amounts">${rows.map(([key, label]) => {
    const amount = voucher?.[key];
    return `<div><dt>${escape(label)}</dt><dd>${amount == null ? '—' : pesoCurrency.format(amount)}</dd></div>`;
  }).join('')}</dl>`;
}

function openVoucherDetails(voucher, title = 'Voucher details') {
  dialog.innerHTML = `<h2 id="dialog-title">${escape(title)}</h2>
    ${voucherAmounts(voucher, [
      ['gross', 'Gross Amount'], ['liquidated_damage', 'Liquidated Damages'], ['adjusted_gross', 'Adjusted Gross Amount'],
      ['recoupment', 'Recoupment of Advance Payment'], ['retention', 'Retention'], ['vat', '5% VAT'], ['ewt', '2% EWT'],
      ['gravel_sand_taxes', 'Gravel & Sand Taxes'], ['others', 'Others'], ['net_amount', 'Net Amount'],
    ])}
    <form method="dialog" class="actions"><button autofocus>Close</button></form>`;
  dialog.showModal();
}

function previousPaymentsTable(fields, payments) {
  return `<div class="previous-payments-scroll" role="region" aria-labelledby="dialog-title" tabindex="0">
    <table class="previous-payments-table">
      <thead><tr><th scope="col">Payment field</th>${payments.map((payment) => `<th scope="col">
        ${escape(lookups.types[payment.type])}
        <span>${escape(payment.reference)}</span>
        <span><time datetime="${escape(payment.received_on)}">${escape(payment.received_on)}</time></span>
      </th>`).join('')}</tr></thead>
      <tbody>${fields.map(({ key, label }) => `<tr><th scope="row">${escape(label)}</th>${payments.map(({ amounts }) => {
        const amount = amounts[key];
        return `<td>${amount == null ? '—' : amount === 'N/A' ? 'N/A' : pesoCurrency.format(amount)}</td>`;
      }).join('')}</tr>`).join('')}</tbody>
    </table>
  </div>`;
}

async function openPreviousPayments(projectId) {
  dialog.innerHTML = `<h2 id="dialog-title">Previous payments</h2>
    <div class="previous-payments-content"><p class="muted" role="status">Loading previous payments…</p></div>
    <form method="dialog" class="actions"><button autofocus>Close</button></form>`;
  const content = dialog.querySelector('.previous-payments-content');
  dialog.showModal();
  try {
    const { fields, payments } = await api(`/projects/${projectId}/previous-payments?account_id=${user.id}`);
    if (content.isConnected && dialog.open) {
      content.innerHTML = payments.length ? previousPaymentsTable(fields, payments)
        : '<p class="muted" role="status">No audited payments recorded for this project.</p>';
    }
  } catch (error) {
    if (content.isConnected && dialog.open) {
      content.innerHTML = `<p role="alert">${escape(error.message)}</p>`;
    }
  }
}

function projectSummary(record, {
  contractAmount = record.contract_amount,
  badgeLabel = record.project_status,
  deadlineLabel = 'Revised deadline',
  showVoucher = false,
  showPreviousPayments = false,
  voucher = record.voucher,
  voucherHeading,
} = {}) {
  const audit = isAuditRole();
  const voucherVisible = audit && showVoucher;
  const contract = record.contract_details;
  const deadline = contract?.revised_deadline;
  const location = projectLocation(record);
  return `<div class="grid${voucherVisible ? ' project-summary-with-voucher' : ''}">
      <div>
        ${record.reference || badgeLabel ? `<p class="project-reference">${escape(record.reference)} ${badgeLabel ? badge(badgeLabel) : ''}</p>` : ''}
        <h1 tabindex="-1">${escape(record.title)}</h1>
        ${location ? `<p class="muted project-location">${escape(location)}</p>` : ''}
        ${audit ? `<div class="project-details">
            <p><strong>${escape(record.contractor ?? 'No contractor recorded')}</strong></p>
            <p><strong>${contractAmount == null ? '—' : pesoCurrency.format(contractAmount)}</strong></p>
          </div>` : ''}
      </div>
      ${audit ? `<dl class="project-schedule">
        <div><dt>Contract duration</dt><dd>${escape(record.bac_schedule?.contract_duration ?? '—')}</dd></div>
        <div><dt>NTP receipt</dt><dd>${escape(record.bac_schedule?.ntp_received_date ?? '—')}</dd></div>
        <div><dt>Extensions</dt><dd>${contract.extensions.length}</dd></div>
        <div><dt>Suspensions</dt><dd>${contract.suspensions.length}</dd></div>
        <div><dt>${escape(deadlineLabel)}</dt><dd>${escape(deadline ?? '—')}${deadline && today() > deadline ? ` ${badge('Expired')}` : ''}</dd></div>
      </dl>` : ''}
      ${voucherVisible ? `<div class="project-voucher">
        ${voucherHeading ? `<h2>${escape(voucherHeading)}</h2>` : ''}
        ${voucherAmounts(voucher, [['gross', 'Gross Amount'], ['deductions', 'Deductions'], ['net_amount', 'Net Amount']])}
        <button type="button" id="voucher-details" aria-haspopup="dialog" aria-controls="action-dialog">See details</button>
        ${showPreviousPayments ? '<button type="button" id="previous-payments" aria-haspopup="dialog" aria-controls="action-dialog">See previous payments</button>' : ''}
      </div>` : ''}
    </div>`;
}

function newTransactionProjectSummary(project) {
  return project
    ? `${projectSummary(project)}<div class="transaction-badges">${badge('New Transaction')}</div>`
    : '<h1 tabindex="-1">New Transaction</h1>';
}

function displayNewTransaction(selectedProject) {
  const assigned = lookups.auditors.filter(({ assignable }) => assignable).map(({ id, display_name }) => [id, display_name]);
  const projects = lookups.projects;
  const canRegister = projects.length && (user.role !== 'intake' || assigned.length);
  const precondition = projects.length
    ? '<p>An active auditor account is required for assignment.</p>'
    : '<p><a href="#new-project">Create a project</a> to register its first transaction.</p>';
  const back = selectedProject ? backLink(`project/${selectedProject.id}`, selectedProject.title) : backLink('projects', 'Projects');
  mount(`${back}<section class="panel record-summary">
    <div id="selected-project" aria-live="polite" aria-atomic="true">${newTransactionProjectSummary(selectedProject)}</div>
    ${canRegister ? `<div class="actions summary-actions">
        <button type="button" id="choose-project" aria-haspopup="dialog" aria-controls="project-picker"
          aria-describedby="selected-project">Choose project</button>
        ${user.role === 'intake' ? '<p class="muted">New transactions start Pending.</p>' : ''}
        <p id="project-selection-error" role="alert" hidden>Choose a project to register this transaction.</p>
      </div>` : ''}
    </section>
    ${canRegister ? `<form class="panel stack new-transaction-form">
      <input type="hidden" name="project_id" value="${escape(selectedProject?.id)}">
      ${select('Type', 'type', [['', 'Select a type'], ...Object.entries(lookups.types)], '', 'required')}
      ${user.role === 'intake'
        ? select('Assigned auditor', 'assigned_auditor_id', [['', 'Select an auditor'], ...assigned], '', 'required')
        : field('Assigned auditor', 'assigned_display', user.displayName, 'readonly')}
      ${isAuditRole() ? remarks('Notes', 'notes', '', 2500) : ''}
    <div class="actions"><button class="primary" type="submit">Register transaction</button></div></form>
    <dialog id="project-picker" aria-labelledby="project-picker-title"></dialog>`
      : `<section class="panel">${precondition}</section>`}`);
  const form = screen.querySelector('form');
  if (!form) return;

  const picker = screen.querySelector('#choose-project');
  const selection = screen.querySelector('#selected-project');
  const selectionError = screen.querySelector('#project-selection-error');
  const pickerDialog = screen.querySelector('#project-picker');
  picker.addEventListener('click', () => {
    pickerDialog.innerHTML = `<div class="stack"><h2 id="project-picker-title">Choose project</h2>
      ${projectBrowser(true)}<div class="actions"><button type="button" data-cancel-pick>Cancel</button></div></div>`;
    const browser = pickerDialog.querySelector('[data-project-browser]');
    bindProjectBrowser(browser, projects, async ({ id, barangay, municipality }) => {
      browser.inert = true;
      try {
        const details = await api(`/projects/${id}`);
        if (!browser.isConnected || !pickerDialog.open) return;
        form.elements.project_id.value = details.id;
        selection.innerHTML = newTransactionProjectSummary({ barangay, municipality, ...details });
        selectionError.hidden = true;
        picker.setAttribute('aria-describedby', 'selected-project');
        pickerDialog.close();
      } catch (error) {
        if (browser.isConnected && pickerDialog.open) showNotice(error.message, true);
      } finally {
        browser.inert = false;
      }
    });
    pickerDialog.querySelector('[data-cancel-pick]').addEventListener('click', () => pickerDialog.close());
    pickerDialog.showModal();
    pickerDialog.querySelector('[name="project_search"]').focus();
  });
  pickerDialog.addEventListener('close', () => {
    if (pickerDialog.open) return;
    pickerDialog.replaceChildren();
    picker.focus();
  });
  submit(form, async (body) => {
    if (!body.project_id) {
      selectionError.hidden = false;
      picker.setAttribute('aria-describedby', 'selected-project project-selection-error');
      picker.focus();
      return;
    }
    const record = await saveNew('/transactions', { ...body, received_on: today() });
    if (record) location.hash = `transaction/${record.id}`;
  });
}

function displayProject(record, focusHeading = true) {
  if (record.contractor_id && !lookups.contractors.some(({ id }) => id === record.contractor_id)) {
    lookups.contractors.push({ id: record.contractor_id, name: record.contractor });
    lookups.contractors.sort((a, b) => a.name.localeCompare(b.name));
  }
  const audit = isAuditRole();
  const contractAmount = record.bac_contract_amount ?? record.contract_amount;
  mount(`${backLink('projects', 'Projects')}<section class="panel record-summary">
    ${projectSummary(record, {
      contractAmount,
      badgeLabel: latestProjectMilestoneLabel(record.transactions),
      deadlineLabel: 'Contract Expiry',
      showVoucher: true,
      showPreviousPayments: true,
      voucherHeading: 'Cumulative billing',
    })}
    ${audit ? `
      <div class="actions summary-actions">
        <button class="icon-button" id="edit-project" type="button" aria-haspopup="dialog" aria-controls="action-dialog">Edit
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m14 6 4 4M4 20l4.5-1 11-11a2.83 2.83 0 0 0-4-4l-11 11L4 20Z"/>
          </svg></button>
      </div>` : ''}
    </section>
    ${projectTransactions(record.id, record.transactions, audit)}`, focusHeading);
  screen.querySelector('#edit-project')?.addEventListener('click', () => openProjectEditor(record));
  screen.querySelector('#voucher-details')?.addEventListener('click', () => openVoucherDetails(record.voucher, 'Cumulative voucher details'));
  screen.querySelector('#previous-payments')?.addEventListener('click', () => openPreviousPayments(record.id));
}

function orderTable(title, rows, columns = [], [orderHeading, orderLabel] = ['Order #', (order) => order.order_number]) {
  if (!rows.length) return `<section class="amendment-orders"><h3>${title}</h3><p class="muted">No orders recorded.</p></section>`;
  const headers = [orderHeading, 'Date', ...columns.map(([label]) => label)];
  return `<section class="amendment-orders">
    <h3>${title}</h3>
    <div class="table-panel" role="region" aria-label="${title}" tabindex="0"><table>
      <thead><tr>${headers.map((label) => `<th scope="col">${label}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((order) => {
        const label = orderLabel(order);
        const editLabel = order.type === 'resume' ? `Edit resumption for ${label}, ${order.order_date}` : `Edit ${label}`;
        const cells = [order.order_date, ...columns.map(([, value]) => value(order))];
        return `<tr data-amendment-id="${order.id}">
          <td><button type="button" class="amendment-order-button" aria-label="${escape(editLabel)}">${escape(label)}</button></td>
          ${cells.map((value) => `<td>${escape(value ?? '—')}</td>`).join('')}
        </tr>`;
      }).join('')}</tbody>
    </table></div>
  </section>`;
}

function contractTimeline(details, contractDate) {
  const dates = new Map();
  const addEvent = (date, label) => {
    if (!date) return;
    if (!dates.has(date)) dates.set(date, []);
    dates.get(date).push(label);
  };
  addEvent(contractDate, 'Contract date');
  addEvent(details.commencement_date, 'Commencement (NTP receipt)');
  addEvent(details.original_deadline, 'Original deadline');
  addEvent(details.revised_deadline, 'Revised deadline');
  for (const order of [...details.extensions, ...details.suspensions, ...details.variation_orders]) {
    const label = `${amendmentLabels[order.type]} ${order.order_number}`;
    addEvent(order.order_date, label);
    addEvent(order.request_letter_date, `Request letter for ${label}`);
  }
  for (const order of details.resumptions) {
    addEvent(order.order_date, order.suspension_order_number
      ? `Resumption of ${order.suspension_order_number}` : 'Resumption');
  }
  const points = [...dates.keys()].sort().map((date) => `<li>
    <time datetime="${escape(date)}">${escape(date)}</time>
    ${dates.get(date).map((label) => `<span>${escape(label)}</span>`).join('')}
  </li>`).join('');
  return `<section class="amendment-timeline">
    <h3 id="contract-timeline-title">Contract timeline</h3>
    ${points ? `<div class="amendment-timeline-scroll" role="region" aria-labelledby="contract-timeline-title" tabindex="0">
      <ol role="list">${points}</ol>
    </div>` : '<p class="muted">No contract dates recorded.</p>'}
  </section>`;
}

function contractDetails({ contract_details: details, contract_date: contractDate }) {
  const formatAmount = (value) => value == null ? '—' : pesoCurrency.format(value);
  const entry = (label, value) => `<div><dt>${label}</dt><dd>${escape(value ?? '—')}</dd></div>`;
  const extensionDays = ['Extension days', (order) => order.extension_days];
  const requestLetterDate = ['Request letter date', (order) => order.request_letter_date];
  return `<dl class="amendment-deadlines">
    ${entry('Original deadline', details.original_deadline)}
    ${entry('Revised deadline', details.revised_deadline)}
  </dl>
  <dl class="definition-grid amendment-baseline">
    ${entry('Original contract amount', formatAmount(details.original_contract_amount))}
    ${entry('Revised contract amount', formatAmount(details.revised_contract_amount))}
    ${entry('Commencement date (NTP receipt)', details.commencement_date)}
  </dl>
  ${details.original_deadline == null
    ? '<p class="muted">To calculate deadlines, record the Notice to Proceed receipt date and the contract duration in whole days in BAC.</p>'
    : ''}
  ${orderTable('Extensions', details.extensions, [requestLetterDate, extensionDays])}
  ${orderTable('Suspensions', details.suspensions, [requestLetterDate])}
  ${orderTable('Resumptions', details.resumptions, [
    ['Suspended days', (order) => order.suspended_days],
  ], ['Suspension order #', (order) => order.suspension_order_number ?? 'Unlinked'])}
  ${orderTable('Variation orders', details.variation_orders, [
    requestLetterDate,
    extensionDays,
    ['Contract amount delta', ({ contract_amount_delta }) => contract_amount_delta == null ? null : pesoDelta.format(contract_amount_delta)],
  ])}
  ${contractTimeline(details, contractDate)}
  <p class="muted">The revised deadline includes extension days from Extension and Variation Orders.</p>`;
}

function amendmentFields(required = false) {
  return `<fieldset class="stack amendment-fields">
      ${select('Amendment type', 'type', [['', 'Select a type'], ...amendmentTypes], '', required ? 'required' : '')}
      <fieldset class="stack amendment-fields" data-order-fields hidden disabled>
        <fieldset class="stack amendment-fields" data-numbered-order-fields hidden disabled>
          ${field('Order number', 'order_number', '', 'required maxlength="200"')}
          ${field('Request letter date (optional)', 'request_letter_date', '', '', 'date')}
        </fieldset>
        <label><span data-order-date>Order date</span><input type="date" name="order_date" required></label>
        <fieldset class="stack amendment-fields" data-resumption-fields hidden disabled>
          <label>
            <span id="suspension-order-label">Suspension order</span>
            <select name="suspension_id" aria-labelledby="suspension-order-label" required></select>
          </label>
          <p class="muted" data-no-suspension hidden>Record an open suspension order before saving this resumption.</p>
        </fieldset>
        <fieldset class="amendment-fields" data-extension-fields hidden disabled>
          ${field('Extension days', 'extension_days', '', 'required inputmode="numeric" data-numeric="extension-days" data-minimum="1"')}
        </fieldset>
        <fieldset class="amendment-fields" data-variation-fields hidden disabled>
          ${field('Revised contract amount (₱)', 'revised_contract_amount', '', `required ${pesoAmountAttributes}`)}
        </fieldset>
      </fieldset>
    </fieldset>`;
}

function amendmentForm() {
  return `<form class="stack" aria-labelledby="amendment-editor-title">
    <h2 id="amendment-editor-title">New amendment</h2>
    <div class="notice error" role="alert" tabindex="-1" hidden></div>
    ${amendmentFields(true)}
    <div class="actions">
      <button class="primary" type="submit">Save amendment</button>
      <button type="button" data-cancel-edit hidden>Cancel edit</button>
    </div>
  </form>`;
}

function contractOrders({ extensions, suspensions, resumptions, variation_orders }) {
  return [...extensions, ...suspensions, ...resumptions, ...variation_orders]
    .sort((first, second) => first.order_date.localeCompare(second.order_date) || first.id - second.id);
}

function bindAmendmentFields(form) {
  const type = form.elements.type;
  const orderDate = form.querySelector('[data-order-date]');
  const orderFields = form.querySelector('[data-order-fields]');
  const numberedOrderFields = form.querySelector('[data-numbered-order-fields]');
  const extensionFields = form.querySelector('[data-extension-fields]');
  const variationFields = form.querySelector('[data-variation-fields]');
  const resumptionFields = form.querySelector('[data-resumption-fields]');
  const suspensionOrder = form.elements.suspension_id;
  const noSuspension = form.querySelector('[data-no-suspension]');
  const loadSuspensionOptions = (orders, editing) => {
    const linked = new Set(orders
      .filter(({ type, id }) => type === 'resume' && id !== editing?.id)
      .map(({ suspension_id }) => suspension_id));
    const eligible = orders.filter(({ type, id }) => type === 'suspension' && id !== editing?.id && !linked.has(id));
    suspensionOrder.innerHTML = options([
      ['', 'Select a suspension order'],
      ...eligible.map(({ id, order_number, order_date }) => [id, `${order_number} (${order_date})`]),
    ], editing?.suspension_id ?? '');
    noSuspension.hidden = eligible.length > 0;
  };
  const updateFields = () => {
    const selected = type.value;
    orderFields.hidden = orderFields.disabled = !selected;
    numberedOrderFields.hidden = numberedOrderFields.disabled = selected === 'resume';
    extensionFields.hidden = extensionFields.disabled = selected !== 'extension' && selected !== 'variation';
    variationFields.hidden = variationFields.disabled = selected !== 'variation';
    resumptionFields.hidden = resumptionFields.disabled = selected !== 'resume';
    const days = form.elements.extension_days;
    days.dataset.minimum = selected === 'variation' ? '0' : '1';
    validateNumericInput(days);
    orderDate.textContent = { suspension: 'Suspension date', resume: 'Resumption date' }[selected] ?? 'Order date';
  };
  type.addEventListener('change', updateFields);
  updateFields();
  return { updateFields, loadSuspensionOptions };
}

function bindAmendmentForm(form, projectId, orders, onSaved) {
  const editor = form.querySelector('.amendment-fields');
  const type = form.elements.type;
  const { updateFields, loadSuspensionOptions } = bindAmendmentFields(form);
  const title = form.querySelector('h2');
  const save = form.querySelector('[type="submit"]');
  const cancel = form.querySelector('[data-cancel-edit]');
  const localError = form.querySelector('.notice');
  const endpoint = `/projects/${projectId}/amendments`;
  let editing = null;
  const showEditor = (order) => {
    editing = order;
    form.reset();
    localError.hidden = true;
    form.elements.revised_contract_amount.setCustomValidity('');
    title.textContent = order ? 'Edit amendment' : 'New amendment';
    save.textContent = order ? 'Save changes' : 'Save amendment';
    cancel.hidden = !order;
    if (order) {
      for (const name of ['type', 'order_number', 'request_letter_date', 'order_date', 'extension_days', 'revised_contract_amount']) {
        form.elements[name].value = order[name] ?? '';
      }
    }
    loadSuspensionOptions(orders, editing);
    updateFields();
    formatNumericInput(form.elements.extension_days);
    formatNumericInput(form.elements.revised_contract_amount);
    type.focus();
  };
  cancel.addEventListener('click', () => showEditor(null));
  loadSuspensionOptions(orders);
  submit(form, async (body) => {
    const version = navigationVersion;
    const order = editing;
    editor.disabled = true;
    cancel.disabled = true;
    const updated = await (order
      ? api(`${endpoint}/${order.id}`, 'PATCH', { ...body, revision: order.revision })
      : api(endpoint, 'POST', { ...body, actor_id: user.id }))
      .finally(() => {
        editor.disabled = cancel.disabled = false;
      });
    if (version !== navigationVersion || !form.isConnected) return;
    orders = contractOrders(updated.contract_details);
    showEditor(null);
    onSaved(updated);
    showNotice(order ? 'Amendment updated.' : 'Amendment saved.');
  }, { localError, conflict: `#amendments/${projectId}` });
  return (orderId) => {
    if (save.disabled) return;
    const order = orders.find(({ id }) => id === orderId);
    if (order) showEditor(order);
  };
}

function displayAmendments(record) {
  mount(`${backLink(`project/${record.id}`, record.title)}
    ${heading('Amendments', '', projectLabel(record.title, record.reference))}
    <div class="panel amendment-panel">
      ${amendmentForm()}
      <section class="stack amendment-details" aria-labelledby="contract-details-title">
        <h2 id="contract-details-title">Running contract details</h2>
        <div class="stack" id="contract-details">${contractDetails(record)}</div>
      </section>
    </div>`);
  const details = screen.querySelector('#contract-details');
  const edit = bindAmendmentForm(screen.querySelector('form'), record.id, contractOrders(record.contract_details),
    (updated) => { details.innerHTML = contractDetails(updated); });
  details.addEventListener('click', (event) => {
    const row = event.target.closest('[data-amendment-id]');
    if (row) edit(Number(row.dataset.amendmentId));
  });
}

function amendmentBadges(orders) {
  return orders.map(({ type, order_number, order_date, suspension_order_number }) => {
    let reference = order_number;
    if (type === 'resume') {
      reference = suspension_order_number ? `${order_date} (Suspension ${suspension_order_number})` : order_date;
    }
    return `<span class="badge">${escape(amendmentLabels[type])} ${escape(reference)}</span>`;
  }).join('');
}

function openProjectEditor(record) {
  dialog.innerHTML = `<h2 id="dialog-title">Edit project details</h2>
    <form class="stack">
      <div class="notice error" role="alert" tabindex="-1" hidden></div>
      ${projectFields(record)}
      <div class="actions">
        <button class="primary" type="submit">Save project details</button>
        <button id="cancel-project-edit" type="button">Cancel</button>
      </div>
    </form>`;
  const form = dialog.querySelector('form');
  const chooser = bindContractorPicker(form);
  const cancel = form.querySelector('#cancel-project-edit');
  const handleCancel = (event) => {
    if (cancel.disabled) event.preventDefault();
  };
  dialog.addEventListener('cancel', handleCancel);
  dialog.addEventListener('close', () => {
    chooser.close();
    dialog.removeEventListener('cancel', handleCancel);
  }, { once: true });
  cancel.addEventListener('click', () => dialog.close());
  submit(form, async (body) => {
    const selectedName = body.contractor;
    if (record.contractor && selectedName && contractorSearchKey(selectedName) !== contractorSearchKey(record.contractor) &&
        !window.confirm(`Change the contractor from ${record.contractor} to ${selectedName}?`)) return;
    const version = navigationVersion;
    cancel.disabled = true;
    const updated = await api(`/projects/${record.id}`, 'PATCH', { ...body, revision: record.revision })
      .finally(() => { cancel.disabled = false; });
    if (version !== navigationVersion) return;
    dialog.close();
    displayProject(updated, false);
    screen.querySelector('#edit-project').focus();
    showNotice('Project details saved.');
  }, { localError: form.querySelector('.notice'), conflict: `#project/${record.id}` });
  dialog.showModal();
}

const checklistStateLabels = { 'N/A': 'N/A', Checked: 'Complied', Unchecked: 'Not Complied' };
const booleanOptions = [['', 'Not recorded'], ['true', 'Yes'], ['false', 'No']];
const bacGroupLabels = {
  preparation: 'Preparation', evaluation: 'Evaluation', award: 'Contract',
  technical: 'Technical reqs', financial: 'Financial reqs', others: 'Others',
};
const shortChecklistNames = new Map([
  ['Construction Safety and Health Program approved by DOLE', 'CSHP received by DOLE'],
  ["List of Contractor's Key Personnel to be assigned to the Contract to be bid", "List of Contractor's Key Personnel"],
]);

function checklistDocumentName(item) {
  if (item.custom || !item.checklist_group) return item.label;
  return shortChecklistNames.get(item.label.replaceAll('’', "'")) ?? item.label;
}

function documentFieldValue(value) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return value ?? '—';
}

function documentFields(item) {
  return item.field_definitions.map(({ key, label, kind }) => {
    const value = item.document_fields[key];
    if (kind === 'boolean') return select(label, key, booleanOptions, value ?? '');
    if (kind === 'progress-percentage') {
      return field(label, key, parseProgressPercentage(value).value ?? value ?? '',
        'inputmode="decimal" class="progress-percentage" data-numeric="progress-percentage"');
    }
    let attributes = 'maxlength="240"';
    if (kind === 'amount') attributes = pesoAmountAttributes;
    if (kind === 'number' || kind === 'signed-number') {
      attributes = `inputmode="decimal" data-numeric="${kind}"`;
    }
    if (kind === 'date') attributes = 'min="0001-01-01" max="9999-12-31"';
    return field(label, key, value ?? '', attributes, kind === 'date' ? 'date' : 'text');
  }).join('');
}

function certificateFields(item, values, { prefix = 'certificate', editable = true } = {}) {
  return `<table class="checklist-table certificate-fields">
    <colgroup><col class="checklist-choice-column"><col class="checklist-name-column"><col></colgroup>
    <thead><tr><th scope="col" class="checklist-choice">N/A</th><th scope="col">Field</th><th scope="col">Amount</th></tr></thead>
    <tbody>${item.field_definitions.map(({ key, label, computed }) => {
    const override = certificateOverrideKey(key);
    const overridden = values[override] === true;
    const action = `${overridden ? 'Auto-compute' : 'Override'} ${label}`;
    const name = `${prefix}-${key}`;
    const notApplicable = values[paymentNAKey(key)] === true;
    return `<tr>
      <td class="checklist-choice"><input type="checkbox" name="${paymentNAKey(key)}" data-payment-na="${key}" value="N/A"
        aria-label="${escape(label)} N/A"${notApplicable ? ' checked' : ''}${editable ? '' : ' disabled'}></td>
      <th scope="row"><label for="${name}">${escape(label)}</label>
        ${computed ? `<span id="${name}-status" class="certificate-override-status"${overridden ? '' : ' hidden'}>Overridden</span>` : ''}
      </th>
      <td><div class="certificate-field-control">
        <input id="${name}" name="${key}" value="${escape(formatGroupedNumber(values[key] ?? ''))}" ${pesoAmountAttributes}
          ${computed ? `data-computed${overridden ? ` aria-describedby="${name}-status"` : ''}` : ''}
          ${!editable || (computed && !overridden) ? 'readonly' : ''}${notApplicable ? ' disabled' : ''}>
        ${editable && computed ? `<input type="hidden" name="${override}" value="${overridden}">
          <button type="button" class="certificate-override" data-override-for="${key}" data-field-label="${escape(label)}"
            aria-label="${escape(action)}" title="${escape(action)}"${notApplicable ? ' disabled' : ''}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
              stroke-linejoin="round" aria-hidden="true" data-edit-icon${overridden ? ' hidden' : ''}>
              <path d="m4 16-1 5 5-1L20 8l-4-4L4 16Zm10-10 4 4"/>
            </svg>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
              stroke-linejoin="round" aria-hidden="true" data-calculate-icon${overridden ? '' : ' hidden'}>
              <path d="M20 7a8 8 0 1 0 0 10M20 3v4h-4"/>
            </svg>
          </button>` : ''}
      </div></td>
    </tr>`;
  }).join('')}</tbody></table>`;
}

function documentBadges(item, values) {
  const details = item.field_definitions.map(({ key, label, kind, computed }) => {
    if (values.document_fields[paymentNAKey(key)]) return [label, null];
    const value = values.document_fields[key];
    if (kind === 'progress-percentage') return [label, parseProgressPercentage(value).value ?? value];
    if (kind === 'amount' || kind === 'number' || kind === 'signed-number') {
      const number = parseGroupedNumber(value, { signed: computed || kind === 'signed-number' });
      return [label, number === undefined ? value : formatGroupedNumber(number)];
    }
    return [label, value];
  });
  details.push(['Needing compliance', complianceDescription(values), ' compliance-badge'], ['Remarks', values.remarks]);
  return details.filter(([, value]) => value != null && String(value).trim() !== '').map(([label, value, style = '']) =>
    `<span class="badge${style}"><strong>${escape(label)}</strong> ${escape(documentFieldValue(value))}</span>`).join('');
}

function checklistRow(item, editable) {
  const name = `requirement-${item.id}`;
  const notApplicable = item.state === 'N/A';
  const complied = item.state === 'Checked';
  return `<tr class="checklist-row" data-state="${escape(item.state)}">
    <td class="checklist-choice"><input type="checkbox" name="not_applicable_${item.id}" value="N/A" aria-label="N/A"
      aria-describedby="${name}"${notApplicable ? ' checked' : ''}${editable ? '' : ' disabled'}></td>
    <th scope="row"><span id="${name}" class="requirement-name">
      <span>${escape(checklistDocumentName(item))}${item.custom ? ' <span class="muted">(custom)</span>' : ''}</span>
    </span></th>
    <td class="checklist-choice"><input type="checkbox" name="complied_${item.id}" value="Checked" aria-label="OK"
      aria-describedby="${name}"${complied ? ' checked' : ''}${editable ? '' : ' disabled'}></td>
    <td><div class="checklist-item-details">
      <button type="button" class="${editable ? 'checklist-details' : 'link'}" data-document="${item.id}" aria-haspopup="dialog"
        aria-controls="document-dialog"
        aria-label="${editable ? 'Add details' : 'View compliance history'}"
        aria-describedby="${name}">${editable ? '+' : 'History'}</button>
      <div class="document-badges">${documentBadges(item, item)}</div>
      ${item.amendments ? `<div class="document-badges" data-amendment-badges aria-live="polite">${amendmentBadges(item.amendments)}</div>` : ''}
    </div></td>
  </tr>`;
}

function checklistState(notApplicable, complied) {
  return notApplicable ? 'N/A' : complied ? 'Checked' : 'Unchecked';
}

function syncChecklistRow(row, changed) {
  const notApplicable = row.querySelector('input[value="N/A"]');
  const compliance = row.querySelector('input[value="Checked"]');
  if (changed === notApplicable && notApplicable.checked) compliance.checked = false;
  if (changed === compliance && compliance.checked) notApplicable.checked = false;
  row.dataset.state = checklistState(notApplicable.checked, compliance.checked);
}

function checklistRequirements(items, editable, type, activeGroup, payment) {
  const table = (rows) => rows.length ? `<table class="checklist-table">
    <colgroup><col class="checklist-choice-column"><col class="checklist-name-column"><col class="checklist-choice-column"><col></colgroup>
    <thead><tr><th scope="col" class="checklist-choice">N/A</th><th scope="col">Document</th>
      <th scope="col" class="checklist-choice">OK</th><th scope="col">Details</th></tr></thead>
    <tbody>${rows.map((item) => checklistRow(item, editable)).join('')}</tbody>
  </table>` : '<p class="muted">No requirements have been recorded.</p>';
  const labels = type === 'bac' ? bacGroupLabels
    : type === 'final' ? { documents: 'Documents', payment: 'Payment', completion: 'Completion' }
    : { documents: 'Documents', payment: 'Payment' };
  const groups = Object.entries(labels).map(([group, title]) => {
    if (group === 'payment') {
      return { group, title, markup: `<div class="payment-fields"${editable && payment.certificate_id !== null ? ' data-payment-editor' : ''}>
        ${certificateFields(payment, payment.document_fields, { prefix: 'payment', editable: editable && payment.certificate_id !== null })}
      </div>` };
    }
    const rows = items.filter((item) => (item.checklist_group ?? 'documents') === group);
    return { group, title, markup: table(rows), unchecked: rows.filter(({ state }) => state === 'Unchecked').length };
  });
  const tabs = groups.map(({ group, title, unchecked }) => {
    const selected = group === activeGroup;
    return `<button type="button" role="tab" id="checklist-tab-${group}" aria-controls="checklist-${group}"
      aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-group="${group}">
      ${title}${unchecked === undefined ? '' : ` (<span data-unchecked-count>${unchecked}</span>)`}
    </button>`;
  }).join('');
  const panels = groups.map(({ group, markup }) =>
    `<section class="checklist-group" data-group="${group}" role="tabpanel" id="checklist-${group}" aria-labelledby="checklist-tab-${group}"
      tabindex="0"${group === activeGroup ? '' : ' hidden'}>${markup}</section>`).join('');
  return `<div class="checklist-tabs" role="tablist" aria-label="Requirement groups">${tabs}</div>${panels}`;
}

function bindChecklistTabs(contents) {
  const tablist = contents.querySelector('.checklist-tabs');
  if (!tablist) return;
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];

  function selectTab(selectedTab) {
    for (const tab of tabs) {
      const selected = tab === selectedTab;
      tab.setAttribute('aria-selected', selected);
      tab.tabIndex = selected ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    }
  }

  tablist.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) selectTab(tab);
  });
  tablist.addEventListener('keydown', (event) => {
    const currentIndex = tabs.indexOf(event.target);
    let nextIndex;
    switch (event.key) {
      case 'ArrowLeft': nextIndex = (currentIndex + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': nextIndex = (currentIndex + 1) % tabs.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectTab(tabs[nextIndex]);
    tabs[nextIndex].focus();
  });
}

function checklistPanel(items, editable, { type, amendments }, activeGroup, payment) {
  const rows = amendments ? items.map((item) =>
    !item.custom && item.label.trim().toLowerCase() === 'amendments' ? { ...item, amendments } : item) : items;
  const requirements = checklistRequirements(rows, editable, type, activeGroup, payment);
  const contents = editable
    ? `<form id="checklist-form">
      ${requirements}
      <div class="checklist-add-requirement form-actions">
        ${field('Add a transaction-specific requirement', 'new_label', '', 'maxlength="240"')}
        <button id="add-checklist-requirement" class="primary" type="submit">ADD</button>
      </div>
      <p class="muted form-actions" data-draft-status role="status" hidden></p>
      <div class="notice warning form-actions" data-draft-review hidden></div>
      <div class="notice error form-actions" role="alert" tabindex="-1" hidden></div>
    </form>` : requirements;
  return `<section id="requirements-checklist" class="panel" aria-labelledby="requirements-checklist-heading">
    <h2 id="requirements-checklist-heading">Requirements Checklist</h2>
    <div class="checklist-content">${contents}</div>
    <dialog id="document-dialog" aria-labelledby="document-dialog-title"></dialog></section>`;
}

function fitChecklistNames(contents) {
  const groups = contents.querySelectorAll('.checklist-group');
  const widths = new Map();
  checklistNameObserver = new ResizeObserver((entries) => {
    for (const { target, contentRect: { width } } of entries) {
      if (widths.get(target) === width) continue;
      widths.set(target, width);
      if (!width) continue;
      requestAnimationFrame(() => {
        if (!target.isConnected || target.hidden) return;
        const names = [...target.querySelectorAll('.requirement-name')];
        names.forEach((name) => name.classList.remove('compact'));
        const wrapped = names.filter((name) => name.firstElementChild.getClientRects().length > 1);
        wrapped.forEach((name) => name.classList.add('compact'));
      });
    }
  });
  for (const group of groups.length ? groups : [contents]) checklistNameObserver.observe(group);
}

function renderHistoryList(container, entries, renderEntry, label, emptyMessage) {
  if (!entries.length) {
    container.innerHTML = `<p class="muted">${emptyMessage}</p>`;
    return;
  }

  const pageSize = 10;
  const pageCount = Math.ceil(entries.length / pageSize);
  let page = 1;
  container.innerHTML = `<ol class="history"></ol>${pageCount > 1
    ? `<nav class="actions history-pagination" aria-label="${label} pagination">
      <button type="button" data-previous-page>Previous</button>
      <span class="muted" role="status"></span>
      <button type="button" data-next-page>Next</button>
    </nav>` : ''}`;
  const list = container.querySelector('.history');
  const previous = container.querySelector('[data-previous-page]');
  const next = container.querySelector('[data-next-page]');
  const status = container.querySelector('[role="status"]');

  function renderPage() {
    const start = (page - 1) * pageSize;
    list.start = start + 1;
    list.innerHTML = entries.slice(start, start + pageSize).map(renderEntry).join('');
    if (!status) return;
    status.textContent = `Page ${page} of ${pageCount}`;
    previous.disabled = page === 1;
    next.disabled = page === pageCount;
  }

  previous?.addEventListener('click', () => {
    page -= 1;
    renderPage();
    if (previous.disabled) next.focus();
  });
  next?.addEventListener('click', () => {
    page += 1;
    renderPage();
    if (next.disabled) previous.focus();
  });
  renderPage();
}

function renderComplianceHistory(modal, history, documentId) {
  const snapshot = (values) => `<strong>${escape(checklistStateLabels[values.state] ?? '—')}</strong>
    ${values.compliance_reasons.length ? `<div>${escape(values.compliance_reasons.join(', '))}</div>` : ''}
    ${values.compliance_details ? `<div class="compliance-history-text">${escape(values.compliance_details)}</div>` : ''}
    ${complianceDescription(values) ? '' : '<div class="muted">No compliance values recorded.</div>'}`;
  const entries = documentComplianceHistory(history, documentId).reverse();
  renderHistoryList(modal.querySelector('[data-compliance-history-list]'), entries, (entry) => `<li>
    <div class="compliance-history-meta"><strong>Action date ${escape(entry.actual_on)}</strong>
      <span>${escape(entry.actor_name)}</span>
      <span>Recorded ${escape(manilaTime.format(new Date(entry.recorded_at)))} PHT</span></div>
    <dl class="definition-grid">
      <div><dt>Previous</dt><dd>${snapshot(entry.before)}</dd></div>
      <div><dt>Saved</dt><dd>${snapshot(entry.after)}</dd></div>
    </dl></li>`, 'Compliance history', 'No saved compliance changes.');
}

function bindChecklistAmendmentFields(form, projectId) {
  const { loadSuspensionOptions } = bindAmendmentFields(form);
  const type = form.elements.type;
  const suspensionOrder = form.elements.suspension_id;
  let loaded = false;
  let loading = false;
  type.addEventListener('change', async () => {
    if (type.value !== 'resume' || loaded || loading) return;
    loading = true;
    suspensionOrder.innerHTML = options([['', 'Loading suspension orders…']], '');
    try {
      const project = await api(`/projects/${projectId}`);
      loadSuspensionOptions(contractOrders(project.contract_details));
      loaded = true;
    } catch (error) {
      suspensionOrder.innerHTML = options([['', error.message]], '');
    } finally {
      loading = false;
    }
  });
}

async function saveChecklistAmendment(modal, form, values, amendment) {
  const version = navigationVersion;
  const names = Array.from(form.querySelector('.amendment-fields').elements, ({ name }) => name);
  const body = Object.fromEntries(names.filter((name) => values.has(name)).map((name) => [name, values.get(name)]));
  const errorNotice = form.querySelector('[data-amendment-error]');
  const preventCancel = (event) => event.preventDefault();
  const stillOpen = () => version === navigationVersion && modal.open && form.isConnected;
  form.inert = true;
  errorNotice.hidden = true;
  modal.addEventListener('cancel', preventCancel);
  try {
    const orders = await api(`/transactions/${amendment.transactionId}/amendments`, 'POST', { ...body, actor_id: user.id });
    if (!stillOpen()) return false;
    amendment.onSaved(orders);
    showNotice('Amendment saved.');
    return true;
  } catch (error) {
    if (stillOpen()) {
      errorNotice.textContent = error.message;
      errorNotice.hidden = false;
    }
    return false;
  } finally {
    modal.removeEventListener('cancel', preventCancel);
    form.inert = false;
    if (!errorNotice.hidden) errorNotice.focus();
  }
}

function bindCertificateAmounts(container, onChange) {
  const inputs = [...container.querySelectorAll('[data-numeric="amount"]')];
  const computedInputs = inputs.filter((input) => input.hasAttribute('data-computed'));
  const checkboxes = [...container.querySelectorAll('[data-payment-na]')];
  let lastAmounts;
  function updateApplicability() {
    for (const checkbox of checkboxes) {
      const key = checkbox.dataset.paymentNa;
      const input = inputs.find(({ name }) => name === key);
      input.disabled = checkbox.checked;
      if (checkbox.checked && !input.readOnly && numericInputValue(input).error) {
        input.value = formatGroupedNumber(lastAmounts?.[key] ?? '');
        validateNumericInput(input);
      }
      const override = container.querySelector(`[data-override-for="${key}"]`);
      if (override) override.disabled = checkbox.checked;
    }
  }
  const refresh = (notify = false) => {
    updateApplicability();
    const edited = inputs.filter((input) => !input.readOnly).map((input) => [input.name, numericInputValue(input).value]);
    const valid = edited.every(([, value]) => value !== undefined);
    const fields = Object.fromEntries(edited.map(([key, value]) => [key, value || null]));
    for (const checkbox of checkboxes) fields[checkbox.name] = checkbox.checked;
    for (const input of computedInputs) fields[certificateOverrideKey(input.name)] = !input.readOnly;
    const amounts = valid ? applyCertificateAmounts(fields) : {};
    for (const input of computedInputs) {
      if (input.readOnly) input.value = formatGroupedNumber(amounts[input.name] ?? '');
    }
    if (valid) {
      lastAmounts = amounts;
      if (notify) onChange?.(amounts);
    }
    return amounts;
  };
  const updateOverrides = [...container.querySelectorAll('[data-override-for]')].map((button) => {
    const key = button.dataset.overrideFor;
    const input = computedInputs.find(({ name }) => name === key);
    const override = container.querySelector(`[name="${certificateOverrideKey(key)}"]`);
    const status = container.querySelector(`#${input.id}-status`);
    const update = (overridden) => {
      input.readOnly = !overridden;
      override.value = String(overridden);
      status.hidden = !overridden;
      button.querySelector('[data-edit-icon]').toggleAttribute('hidden', overridden);
      button.querySelector('[data-calculate-icon]').toggleAttribute('hidden', !overridden);
      const action = `${overridden ? 'Auto-compute' : 'Override'} ${button.dataset.fieldLabel}`;
      button.setAttribute('aria-label', action);
      button.title = action;
      if (overridden) input.setAttribute('aria-describedby', status.id);
      else input.removeAttribute('aria-describedby');
      validateNumericInput(input);
    };
    button.addEventListener('click', () => {
      const overridden = input.readOnly;
      update(overridden);
      refresh(true);
      if (overridden) input.focus();
    });
    return (fields) => update(fields[certificateOverrideKey(key)] === true);
  });
  refresh();
  container.addEventListener('input', () => refresh(true));
  container.addEventListener('submit', () => refresh());
  const sync = (fields) => {
    for (const checkbox of checkboxes) checkbox.checked = fields[checkbox.name] === true;
    for (const input of inputs) {
      input.value = formatGroupedNumber(fields[input.name] ?? '');
      input.setCustomValidity('');
    }
    for (const update of updateOverrides) update(fields);
    refresh();
  };
  return { sync, read: refresh };
}

function openDocumentDetails(modal, item, { draft, history, trigger, confirm, amendment }) {
  const heading = `<h2 id="document-dialog-title">${escape(checklistDocumentName(item))}</h2>`;
  const historyMarkup = `<details class="compliance-history"${confirm ? '' : ' open'}>
    <summary>Compliance history</summary>
    <div data-compliance-history-list></div>
  </details>`;
  if (!confirm) {
    modal.innerHTML = `${heading}<form method="dialog" class="stack">${historyMarkup}
      <div class="actions"><button>Close</button></div></form>`;
    renderComplianceHistory(modal, history, item.id);
    trigger.focus();
    modal.showModal();
    return;
  }
  const hasCalculatedAmounts = item.field_definitions.some(({ computed }) => computed);
  modal.innerHTML = `${heading}
    <form class="stack">
      ${hasCalculatedAmounts ? certificateFields(item, draft.document_fields) : ''}
      ${item.state === 'Checked' ? '' : `<details class="compliance-details"${hasCalculatedAmounts ? '' : ' open'}>
        <summary>Needing compliance</summary>
        <div class="stack">
          ${complianceReasons.map((reason) => `<label class="compliance-reason">
            <input type="checkbox" name="compliance_reasons" value="${escape(reason)}"${draft.compliance_reasons?.includes(reason) ? ' checked' : ''}>
            ${escape(reason)}</label>`).join('')}
          ${remarks('Additional details', 'compliance_details', draft.compliance_details)}
        </div>
      </details>`}
      ${!hasCalculatedAmounts && item.field_definitions.length ? `<div class="grid">${documentFields({ ...item, ...draft })}</div>` : ''}
      ${amendment ? `
        <div class="notice error" role="alert" data-amendment-error tabindex="-1" hidden></div>
        ${amendmentFields()}` : ''}
      ${remarks('Remarks (optional)', 'remarks', draft.remarks)}
      ${historyMarkup}
      <div class="actions"><button type="submit" class="primary">OK</button>
        <button type="button" data-cancel-document>Cancel</button></div>
    </form>`;
  renderComplianceHistory(modal, history, item.id);
  const form = modal.querySelector('form');
  if (amendment) bindChecklistAmendmentFields(form, amendment.projectId);
  bindNumericInputs(form);
  const certificate = hasCalculatedAmounts ? bindCertificateAmounts(form) : null;
  const initial = JSON.stringify([...new FormData(form)]);
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !event.shiftKey &&
        (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (form.inert) return;
    const values = new FormData(form);
    if (amendment && values.get('type') && !await saveChecklistAmendment(modal, form, values, amendment)) return;
    if (JSON.stringify([...values]) !== initial) confirm({
      remarks: values.get('remarks').trim() || null,
      compliance_reasons: item.state === 'Checked' ? draft.compliance_reasons : values.getAll('compliance_reasons'),
      compliance_details: item.state === 'Checked' ? draft.compliance_details : values.get('compliance_details').trim() || null,
      document_fields: certificate?.read() ?? Object.fromEntries(item.field_definitions.flatMap(({ key, kind }) => {
        const value = values.get(key).trim();
        if (value === '') return [[key, null]];
        if (kind === 'boolean') return [[key, value === 'true']];
        if (kind === 'amount') return [[key, parsePesoAmount(value).value ?? value]];
        if (kind === 'progress-percentage') return [[key, parseProgressPercentage(value).value ?? value]];
        if (kind === 'number' || kind === 'signed-number') {
          return [[key, parseGroupedNumber(value, { signed: kind === 'signed-number' }) ?? value]];
        }
        return [[key, value]];
      })),
    });
    modal.close();
  });
  modal.querySelector('[data-cancel-document]').addEventListener('click', () => modal.close());
  trigger.focus();
  modal.showModal();
}

function copyField(label, value) {
  return `<div class="copy-field">${field(label, 'copy_value', value, 'readonly')}
    <button type="button" data-copy aria-label="Copy ${escape(label)}">Copy</button></div>`;
}

function checklistChangeFields(before, after) {
  const stateLabel = (item) => checklistStateLabels[item.state] ?? item.state;
  const fields = before?.state || after?.state ? [
    ['State', before && stateLabel(before), after && stateLabel(after)],
    ['Remarks', before?.remarks || '—', after?.remarks || '—'],
  ] : [];
  const beforeReasons = before?.compliance_reasons?.join(', ') || '—';
  const afterReasons = after?.compliance_reasons?.join(', ') || '—';
  if (beforeReasons !== afterReasons) fields.push(['Needing compliance reasons', beforeReasons, afterReasons]);
  const beforeDetails = before?.compliance_details ?? null;
  const afterDetails = after?.compliance_details ?? null;
  if (beforeDetails !== afterDetails) {
    fields.push(['Additional details', beforeDetails ?? '(empty)', afterDetails ?? '(empty)']);
  }
  for (const key of Object.keys({ ...before?.document_fields, ...after?.document_fields })) {
    const previous = before?.document_fields?.[key];
    const next = after?.document_fields?.[key];
    if (key.endsWith('_not_applicable')) {
      if (Boolean(previous) !== Boolean(next)) {
        fields.push([key.slice(0, -'_not_applicable'.length).replaceAll('_', ' '),
          previous ? 'N/A' : 'Applicable', next ? 'N/A' : 'Applicable']);
      }
      continue;
    }
    if (key.endsWith('_overridden')) {
      const mode = (value) => value ? 'Overridden' : 'Auto-computed';
      if (mode(previous) !== mode(next)) {
        fields.push([`${key.slice(0, -'_overridden'.length).replaceAll('_', ' ')} calculation`, mode(previous), mode(next)]);
      }
      continue;
    }
    if (previous !== next) fields.push([key.replaceAll('_', ' '), documentFieldValue(previous), documentFieldValue(next)]);
  }
  return fields;
}

function checklistChangeDetails(changes) {
  const rows = changes.map(({ before, after }) => {
    const fields = checklistChangeFields(before, after);
    const valuesFor = (side) => fields.map(([label, previous, next]) =>
      `<div><strong>${escape(label)}:</strong> ${escape(side === 'before' ? previous : next)}</div>`).join('');
    const addition = before ? '' : '<div><strong>Added requirement</strong></div>';
    return `<tr><th scope="row">${escape((after ?? before).label)}</th>
      <td>${before ? valuesFor('before') : '—'}</td>
      <td>${addition}${after ? valuesFor('after') : 'Removed requirement'}</td></tr>`;
  }).join('');
  return `<details><summary>View changes</summary><table class="checklist-changes">
    <thead><tr><th scope="col">Document</th><th scope="col">Previous</th><th scope="col">Change</th></tr></thead>
    <tbody>${rows}</tbody></table></details>`;
}

function changeDetails(changes, kind) {
  if (!changes) return '';
  if (kind === 'checklist' && Array.isArray(changes)) return checklistChangeDetails(changes);
  const lines = Array.isArray(changes)
    ? changes.map(({ before, after }) => [
      `${after.label}.`,
      ...checklistChangeFields(before, after).map(([label, previous, next]) => `${label}: ${previous} → ${next}.`),
    ].join(' '))
    : Object.entries(changes).map(([field, { before, after }]) => {
      const label = field === 'reference' && kind === 'project_correction' ? 'Project reference' : fieldLabels[field] ?? field;
      return `${label}: ${before ?? '—'} → ${after ?? '—'}`;
    });
  return `<details><summary>View changes</summary><ul class="changes">${lines.map((line) => `<li>${escape(line)}</li>`).join('')}</ul></details>`;
}

function renderTransactionHistory(record, audit) {
  const events = audit ? record.history.slice().reverse() : record.history;
  const label = audit ? 'Audit history' : 'Movement history';
  renderHistoryList(screen.querySelector('#transaction-history-list'), events, (event) => {
    const details = event.details ?? {};
    const status = event.new_status
      ? event.previous_status && event.previous_status !== event.new_status
        ? `${event.previous_status} → ${event.new_status}` : event.new_status
      : '';
    return `<li><div class="history-entry">
      <strong>${escape(actionLabels[event.kind])}</strong>
      <div class="history-context"><span>${escape(event.actor_name)}</span>
        <span>Action date ${escape(event.actual_on)}</span>
        <span>Recorded ${escape(manilaTime.format(new Date(event.recorded_at)))} PHT</span>
        ${status ? `<span>${escape(status)}</span>` : ''}</div>
      </div>
      ${details.remarks ? `<p>${escape(details.remarks)}</p>` : ''}
      ${details.justification ? `<p><strong>Justification</strong> ${escape(details.justification)}</p>` : ''}
      ${details.figures ? copyField('Certified amount in figures', details.figures) + copyField('Certified amount in words', details.words) : ''}
      ${event.has_slip ? `<p><a href="/api/transactions/${record.id}/slips/${event.id}" target="_blank" rel="noopener">Open printable suspension slip</a></p>` : ''}
      ${changeDetails(details.changes ?? details.checklist_removals, event.kind)}</li>`;
  }, label, 'No history recorded.');
}

function transactionActions(record) {
  if (record.voided) return '';
  const actions = [];
  if (record.status === 'Suspended') actions.push(['resubmit', 'Record resubmission']);
  if (isAuditRole()) {
    if (record.status === 'Pending') actions.push(['start', 'Start Audit']);
    if (record.status === 'Under Audit') actions.push(['suspend', 'Suspend', 'outline'], ['certify', 'Mark Audited', 'outline']);
    if (record.status === 'Resubmitted') actions.push(['resume', 'Resume Audit']);
    actions.push(['void', 'Void', 'danger']);
  }
  return actions.map(([value, label, style = 'primary']) => `<button class="${style}" data-action="${value}" type="button">${label}</button>`).join('');
}

function transactionProjectSummary(record, project = record.project_summary) {
  return projectSummary(project, { showVoucher: true, showPreviousPayments: true, voucher: record.voucher });
}

function refreshTransaction(record, checklistDraft) {
  const activeGroup = screen.querySelector('.checklist-tabs [aria-selected="true"]')?.dataset.group;
  displayTransaction(record, { checklistDraft, activeGroup });
}

function displayTransaction(record, {
  checklistDraft, savedChecklist = false, activeGroup = record.type === 'bac' ? 'preparation' : 'documents',
} = {}) {
  const audit = isAuditRole();
  const editable = audit && !record.voided && !savedChecklist;
  const accountId = user?.id;
  const store = editable ? checklistDraft?.store ?? checklistDraftStore(accountId, record.id) : null;
  let draft = store ? checklistDraft?.draft ?? null : null;
  let browserStorageFailed = false;
  if (store && !checklistDraft) {
    try {
      draft = store.read();
    } catch {
      browserStorageFailed = true;
    }
  }
  const checklistItems = audit ? applyChecklistEdits(record.checklist, draft?.items) : [];
  const certificate = checklistItems.find(({ id }) => id === record.payment?.certificate_id);
  const payment = record.payment && { ...record.payment,
    document_fields: certificate?.document_fields ?? (draft?.paymentFields
      ? applyCertificateAmounts({ ...record.payment.document_fields, ...draft.paymentFields }) : record.payment.document_fields),
  };
  const itemsNeedingCompliance = audit
    ? checklistItems.filter(({ state }) => state === 'Unchecked').length : record.items_needing_compliance;
  const transactionType = record.type === 'bac' ? 'BAC Documentation' : lookups.types[record.type];
  const actions = savedChecklist ? '' : transactionActions(record);
  const summary = `<section class="panel record-summary">
    <div id="transaction-project-summary">${transactionProjectSummary(record)}</div>
    <div class="transaction-badges">
      <span class="badge">${escape(transactionType)}</span>
      ${badge(record.status, record.voided)}
      <span class="badge${itemsNeedingCompliance > 0 ? ' has-unchecked-items' : ''}" aria-live="polite" aria-atomic="true">Unchecked items: <span id="compliance-count">${itemsNeedingCompliance}</span></span>
    </div>
    ${record.obligation_request_reference ? `<dl class="definition-grid">
      <div><dt>Obligation request reference</dt><dd>${escape(record.obligation_request_reference)}</dd></div>
    </dl>` : ''}
    ${audit ? `<div id="transaction-notes" class="form-actions"${record.notes ? '' : ' hidden'}>
      <strong>Notes</strong>
      <p class="transaction-note-text">${escape(record.notes)}</p>
    </div>` : ''}
    ${editable || actions ? `<div class="actions summary-actions">
      ${editable ? `<div${actions ? ' class="transaction-save-divider"' : ''}>
      <button id="save-checklist" class="primary icon-button" type="submit" form="checklist-form"
        aria-keyshortcuts="Control+S Meta+S">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M7 3v6h10V3 M7 21v-8h10v8"/>
        </svg>Save</button></div>
      <button type="button" id="edit-transaction-notes" aria-haspopup="dialog" aria-controls="action-dialog">Edit notes</button>` : ''}${actions}
    </div>` : ''}
  </section>`;
  const checklist = audit ? checklistPanel(checklistItems, editable, record, activeGroup, payment) : '';
  mount(`${backLink(`project/${record.project_id}`, record.project)}
    ${savedChecklist ? '<p class="muted">Latest saved checklist</p>' : ''}${summary}
    ${checklist}
    <section id="transaction-history" class="panel">
      <h2>${audit ? 'Audit history' : 'Movement history'}</h2>
      <div id="transaction-history-list"></div>
    </section>`);
  screen.querySelector('#transaction-project-summary').addEventListener('click', (event) => {
    if (event.target.closest('#previous-payments')) openPreviousPayments(record.project_id);
  });
  if (!editable) {
    screen.querySelector('#voucher-details')?.addEventListener('click', () => openVoucherDetails(record.voucher));
  }
  renderTransactionHistory(record, audit);
  if (audit) {
    const contents = screen.querySelector('.checklist-content');
    bindChecklistTabs(contents);
    fitChecklistNames(contents);
  }
  if (editable) {
    bindTransactionEditor(record, checklistItems, { draft, store, browserStorageFailed, payment });
  } else {
    if (audit) {
      const requirements = screen.querySelector('#requirements-checklist');
      const modal = requirements.querySelector('#document-dialog');
      requirements.addEventListener('click', (event) => {
        const trigger = event.target.closest('[data-document]');
        if (!trigger) return;
        const item = checklistItems.find(({ id }) => id === Number(trigger.dataset.document));
        openDocumentDetails(modal, item, { history: record.history, trigger });
      });
    }
    screen.querySelectorAll('[data-action]').forEach((button) => button.addEventListener('click', () =>
      openAction(record, button.dataset.action, button.textContent)));
  }
}

function bindTransactionEditor(record, checklistItems, { draft, store, browserStorageFailed, payment }) {
  const accountId = user.id;
  const link = `#transaction/${record.id}`;
  const latestLink = `${link}/latest`;
  const checklistForm = screen.querySelector('#checklist-form');
  const requirementInput = checklistForm.elements.new_label;
  checklistForm.querySelector('#add-checklist-requirement').addEventListener('click', (event) => {
    if (requirementInput.value.trim()) return;
    event.preventDefault();
    requirementInput.focus();
  });
  const checklistError = checklistForm.querySelector('[role="alert"]');
  const documentDialog = screen.querySelector('#document-dialog');
  const saveButton = screen.querySelector('#save-checklist');
  const editNotesButton = screen.querySelector('#edit-transaction-notes');
  const notes = screen.querySelector('#transaction-notes');
  const actionButtons = screen.querySelectorAll('[data-action]');
  const complianceCount = screen.querySelector('#compliance-count');
  const projectHeader = screen.querySelector('#transaction-project-summary');
  projectHeader.addEventListener('click', (event) => {
    if (event.target.closest('#voucher-details')) openVoucherDetails(record.voucher);
  });
  const draftStatus = checklistForm.querySelector('[data-draft-status]');
  const draftReview = checklistForm.querySelector('[data-draft-review]');
  const paymentEditor = checklistForm.querySelector('[data-payment-editor]');
  const paymentTab = screen.querySelector('#checklist-tab-payment');
  const certificateItem = record.checklist.find(({ id }) => id === payment?.certificate_id);
  let paymentFields = payment?.document_fields;
  const documentDrafts = new Map(checklistItems.map((item) => [item.id, item]));
  const removedEdits = draft?.items.filter(({ id }) => !documentDrafts.has(id)) ?? [];
  const pageVersion = navigationVersion;
  const currentPage = () => checklistForm.isConnected && pageVersion === navigationVersion && user?.id === accountId;
  let draftRevision = draft?.revision ?? record.revision;
  let saving = false;
  let reviewRequired = false;
  let reviewPending = Boolean(draft?.reviewPending || draftRevision !== record.revision);
  let autosavePaused = false;
  let autosaveDue = false;

  function latestChecklistLink() {
    const review = document.createElement('a');
    review.href = latestLink;
    review.target = '_blank';
    review.rel = 'noopener';
    review.textContent = 'Open latest saved checklist';
    return review;
  }

  function showDraftReview() {
    const applied = applyChecklistEdits(record.checklist, draft.items);
    const differences = record.checklist.flatMap((before, index) => {
      const after = applied[index];
      return before === after ? [] : [{ before, after }];
    });
    if (draft.paymentFields) {
      differences.push({
        before: { label: 'Payment', document_fields: record.payment.document_fields },
        after: { label: 'Payment', document_fields: paymentFields },
      });
    }
    draftReview.hidden = false;
    draftReview.textContent = 'The shared checklist changed while this draft was open. Review the saved and draft values before clicking Save.';
    draftReview.append(latestChecklistLink());
    if (differences.length) {
      draftReview.insertAdjacentHTML('beforeend', changeDetails(differences));
      draftReview.querySelector('details').open = true;
    }
    if (removedEdits.length) {
      const removed = document.createElement('p');
      removed.textContent = `Edits to removed requirements cannot be saved: ${removedEdits.map(({ label }) => label).join(', ')}.`;
      draftReview.append(removed);
    }
  }

  function cacheChecklist() {
    const items = record.checklist.map((item) => {
      const { id } = item;
      const state = checklistState(checklistForm.elements[`not_applicable_${id}`].checked,
        checklistForm.elements[`complied_${id}`].checked);
      return checklistItemEdit(item, state, documentDrafts.get(id));
    }).filter(Boolean);
    const paymentEdits = paymentEditor && !certificateItem ? documentFieldEdits(record.payment, paymentFields) : undefined;
    items.push(...removedEdits);
    const newLabel = checklistForm.elements.new_label.value.trim();
    const hasEdits = items.length > 0 || Boolean(paymentEdits || newLabel);
    draft = hasEdits || reviewPending
      ? { revision: draftRevision, items, paymentFields: paymentEdits, newLabel, reviewPending }
      : null;
    if (!draft) draftRevision = record.revision;
    try {
      store.write(draft);
      browserStorageFailed = false;
    } catch {
      browserStorageFailed = true;
    }
    draftStatus.hidden = !hasEdits && !browserStorageFailed;
    const message = browserStorageFailed
      ? 'The browser could not update this local draft. Click Save to keep these edits.'
      : 'Unsaved checklist edits are stored in this browser.';
    if (draftStatus.textContent !== message) draftStatus.textContent = message;
    if (reviewPending && !reviewRequired) showDraftReview();
  }

  if (draft) checklistForm.elements.new_label.value = draft.newLabel ?? '';
  const syncPaymentFields = paymentEditor && bindCertificateAmounts(paymentEditor, (fields) => {
    paymentFields = fields;
    if (certificateItem) {
      const details = { ...documentDrafts.get(certificateItem.id), document_fields: fields };
      documentDrafts.set(certificateItem.id, details);
      checklistForm.querySelector(`[data-document="${certificateItem.id}"]`).closest('.checklist-row')
        .querySelector('.document-badges').innerHTML = documentBadges(certificateItem, details);
    }
    cacheChecklist();
  });
  paymentEditor?.addEventListener('invalid', () => paymentTab.click(), true);
  paymentEditor?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || !event.target.matches('input')) return;
    event.preventDefault();
    checklistForm.requestSubmit(saveButton);
  });
  cacheChecklist();
  checklistForm.addEventListener('input', (event) => {
    if (paymentEditor?.contains(event.target)) return;
    const row = event.target.closest('.checklist-row');
    if (row) {
      syncChecklistRow(row, event.target);
      const uncheckedRows = '.checklist-row[data-state="Unchecked"]';
      const group = row.closest('.checklist-group');
      if (group) {
        const tab = document.getElementById(group.getAttribute('aria-labelledby'));
        tab.querySelector('[data-unchecked-count]').textContent = group.querySelectorAll(uncheckedRows).length;
      }
      const count = checklistForm.querySelectorAll(uncheckedRows).length;
      if (complianceCount.textContent !== String(count)) {
        complianceCount.textContent = String(count);
        complianceCount.parentElement.classList.toggle('has-unchecked-items', count > 0);
      }
    }
    cacheChecklist();
  });
  checklistForm.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-document]');
    if (!trigger) return;
    const row = trigger.closest('.checklist-row');
    const item = record.checklist.find(({ id }) => id === Number(trigger.dataset.document));
    const invalidPayment = item === certificateItem && paymentEditor?.querySelector(':invalid');
    if (invalidPayment) {
      invalidPayment.reportValidity();
      return;
    }
    const confirm = (details) => {
      documentDrafts.set(item.id, details);
      row.querySelector('.document-badges').innerHTML = documentBadges(item, details);
      if (item === certificateItem) syncPaymentFields.sync(details.document_fields);
      cacheChecklist();
    };
    const amendmentBadgesContainer = row.querySelector('[data-amendment-badges]');
    openDocumentDetails(documentDialog, { ...item, state: row.dataset.state }, {
      draft: documentDrafts.get(item.id), history: record.history, trigger, confirm,
      amendment: amendmentBadgesContainer ? {
        projectId: record.project_id, transactionId: record.id,
        onSaved: (orders) => {
          amendmentBadgesContainer.innerHTML = amendmentBadges(orders);
          api(`/projects/${record.project_id}`).then((project) => {
            if (currentPage()) projectHeader.innerHTML = transactionProjectSummary(record, project);
          }).catch(() => {
            if (currentPage()) showNotice('Amendment saved. Reopen the transaction to refresh the project summary.', true);
          });
        },
      } : undefined,
    });
  });

  async function saveTransactionForm(path, body, signal) {
    const focused = document.activeElement;
    saving = true;
    checklistForm.inert = true;
    actionButtons.forEach((button) => { button.disabled = true; });
    saveButton.disabled = true;
    editNotesButton.disabled = true;
    try {
      return await api(path, 'PATCH', { ...body, revision: record.revision }, signal);
    } finally {
      saving = false;
      checklistForm.inert = false;
      actionButtons.forEach((button) => { button.disabled = false; });
      saveButton.disabled = false;
      editNotesButton.disabled = false;
      if (currentPage() && document.activeElement === document.body && focused?.isConnected) {
        focused.focus({ preventScroll: true });
      }
    }
  }

  editNotesButton.addEventListener('click', () => {
    dialog.innerHTML = `<h2 id="dialog-title">Edit transaction notes</h2>
      <form id="transaction-notes-form" class="stack">
        <div class="notice error" role="alert" tabindex="-1" hidden></div>
        ${remarks('Notes', 'notes', record.notes, 2500)}
        <div class="actions">
          <button type="submit" class="primary">Save notes</button>
          <button type="button" data-cancel-notes>Cancel</button>
        </div>
      </form>`;
    const form = dialog.querySelector('form');
    form.querySelector('[data-cancel-notes]').addEventListener('click', () => dialog.close());
    submit(form, async (body) => {
      const updated = await saveTransactionForm(`/transactions/${record.id}`, { ...body, actor_id: accountId });
      if (!currentPage()) return;
      record = updated;
      if (!reviewPending && !reviewRequired) draftRevision = record.revision;
      cacheChecklist();
      notes.hidden = !record.notes;
      notes.querySelector('p').textContent = record.notes ?? '';
      renderTransactionHistory(record, true);
      if (form.isConnected && dialog.open) dialog.close();
      showNotice('Notes saved.');
    }, { localError: form.querySelector('.notice'), conflict: link });
    dialog.showModal();
  });

  function showChecklistError(error, automatic) {
    reviewRequired = error.code === 'revision';
    autosavePaused = error.status === 401 || error.status === 403;
    checklistError.hidden = false;
    checklistError.textContent = automatic ? `Autosave failed. ${error.message}` : error.message;
    if (reviewRequired) {
      reviewPending = true;
      cacheChecklist();
      const review = document.createElement('button');
      review.type = 'button';
      review.className = 'link';
      review.textContent = 'Load latest checklist for review';
      review.addEventListener('click', async () => {
        review.disabled = true;
        try {
          const latest = await api(`/transactions/${record.id}?account_id=${accountId}`);
          if (currentPage()) refreshTransaction(latest, { store, draft });
        } catch (loadError) {
          if (!currentPage()) return;
          if (loadError.code === 'session_account') location.reload();
          else showNotice(loadError.message, true);
        } finally {
          review.disabled = false;
        }
      });
      checklistError.append(' ', review, latestChecklistLink());
    }
    if (automatic) {
      showNotice(`Autosave failed. ${error.message}`, true);
    } else {
      checklistError.focus();
    }
  }

  async function saveChecklist(automatic) {
    if (saving || !currentPage()) return;
    if (reviewRequired) {
      if (!automatic) checklistError.focus();
      return;
    }
    checklistError.hidden = true;
    const items = checklistSaveItems(record.checklist, draft?.items);
    const newLabel = checklistForm.elements.new_label.value;
    let updated;
    try {
      updated = await saveTransactionForm(`/transactions/${record.id}/checklist`, {
        actor_id: accountId, items, payment_fields: draft?.paymentFields, new_label: automatic ? undefined : newLabel,
      }, automatic ? AbortSignal.timeout(15_000) : undefined);
    } catch (error) {
      if (currentPage()) showChecklistError(error, automatic);
      return;
    }
    const remainingDraft = automatic && draft?.newLabel
      ? { ...draft, revision: updated.revision, items: [], paymentFields: undefined } : null;
    try {
      store.write(remainingDraft);
    } catch {
      // Another tab may have updated the stored draft while this request was pending.
    }
    if (!currentPage()) return;
    if (automatic) {
      record = updated;
      projectHeader.innerHTML = transactionProjectSummary(record);
      draftRevision = updated.revision;
      draft = remainingDraft;
      for (const item of record.checklist) documentDrafts.set(item.id, item);
      if (paymentEditor) paymentFields = record.payment.document_fields;
      cacheChecklist();
      renderTransactionHistory(record, true);
      showNotice('Checklist autosaved.');
    } else {
      refreshTransaction(updated, { store, draft: null });
      showNotice('Checklist saved.');
    }
  }

  function autosaveChecklist() {
    if (!currentPage() || !(draft?.items.length || draft?.paymentFields) || autosavePaused || reviewPending) return;
    if (paymentEditor?.querySelector(':invalid')) return;
    if (dialog.open && dialog.querySelector('#transaction-notes-form')) return;
    if (documentDialog.open) {
      autosaveDue = true;
    } else {
      autosaveDue = false;
      void saveChecklist(true);
    }
  }

  documentDialog.addEventListener('close', () => {
    if (autosaveDue) autosaveChecklist();
  });
  checklistAutosaveTimer = setInterval(autosaveChecklist, checklistAutosaveInterval);
  submit(checklistForm, () => saveChecklist(false));
  actionButtons.forEach((button) => button.addEventListener('click', () => {
    if (draft) {
      showNotice('Save your checklist edits before recording an action.', true);
    } else {
      openAction(record, button.dataset.action, button.textContent);
    }
  }));
}

function uncheckedRequirements(record) {
  return record.checklist?.filter((item) => item.state === 'Unchecked') ?? [];
}

function openAction(record, action, label) {
  const unchecked = uncheckedRequirements(record);
  const suspend = action === 'suspend';
  const certify = action === 'certify';
  if (suspend && !unchecked.length) {
    showNotice('There are no unchecked applicable requirements to include on a suspension slip.', true);
    return;
  }
  dialog.innerHTML = `<h2 id="dialog-title">${escape(label)}</h2>
    <form class="stack">
      <div class="notice error" role="alert" tabindex="-1" hidden></div>
      ${field('Actual action date', 'actual_on', today(), 'required', 'date')}
      ${suspend ? `<h3>Unchecked applicable requirements</h3>
        <ol class="slip-items">${unchecked.map((item) => {
          const description = complianceDescription(item);
          return `<li><strong>${escape(item.label)}</strong>${description ? `<p>${escape(description)}</p>` : ''}</li>`;
        }).join('')}</ol>` : ''}
      ${certify && unchecked.length ? `<p class="warning">${unchecked.length} applicable ${unchecked.length === 1 ? 'requirement is' : 'requirements are'} unchecked. Enter a justification to certify.</p>
        <label>Justification<textarea name="justification" required maxlength="2500"></textarea></label>` : ''}
      ${certify && record.type !== 'bac' ? `<div class="stack">
        ${field('Certified amount (₱, optional)', 'certified_amount', '', pesoAmountAttributes)}
        <div class="actions"><button type="button" id="preview-amount">Show figures and words</button></div>
        <div id="amount-preview" aria-live="polite"></div></div>` : ''}
      ${action === 'void'
        ? '<label>Reason for voiding duplicate<textarea name="remarks" required maxlength="1000"></textarea></label>'
        : isAuditRole() ? remarks('Action remarks (optional)', 'remarks') : ''}
      <div class="actions"><button class="${action === 'void' ? 'danger' : 'primary'}" type="submit">${escape(label)}</button>
        <button id="cancel-action" type="button">Cancel</button></div>
    </form>`;
  const form = dialog.querySelector('form');
  const localError = dialog.querySelector('.notice');
  dialog.querySelector('#cancel-action').addEventListener('click', () => dialog.close());
  const amountPreview = dialog.querySelector('#amount-preview');
  const amountInput = form.elements.certified_amount;
  amountInput?.addEventListener('input', () => { amountPreview.textContent = ''; });
  dialog.querySelector('#preview-amount')?.addEventListener('click', async () => {
    const enteredAmount = amountInput.value;
    localError.hidden = true;
    try {
      const preview = await api('/amount-in-words', 'POST', { amount: enteredAmount });
      if (dialog.open && amountInput.value === enteredAmount) {
        amountPreview.innerHTML = preview.figures
          ? copyField('Amount in figures', preview.figures) + copyField('Amount in words', preview.words)
          : '<p>Enter an amount to preview.</p>';
      }
    } catch (error) {
      localError.textContent = error.message;
      localError.hidden = false;
    }
  });
  submit(form, async (body) => {
    const request = {
      revision: record.revision, actual_on: body.actual_on, remarks: body.remarks,
      certified_amount: body.certified_amount, justification: body.justification,
    };
    const result = await api(`/transactions/${record.id}/actions/${action}`, 'POST', request);
    dialog.close();
    refreshTransaction(result.record);
    showNotice(`${actionLabels[action]}.`);
    if (suspend) {
      const link = document.createElement('a');
      link.href = `/api/transactions/${record.id}/slips/${result.event_id}`;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Open printable suspension slip';
      notice.append(link);
      screen.querySelector(`a[href="${link.getAttribute('href')}"]`)?.focus();
    }
  }, { localError, conflict: `#transaction/${record.id}` });
  dialog.showModal();
}

async function displayRoute() {
  clearInterval(checklistAutosaveTimer);
  const version = ++navigationVersion;
  if (!user) {
    displayLogin();
    return;
  }
  const [page, id, view] = route().split('/');
  updateHeader(page === 'projects');
  if (user.role === 'system-admin') {
    mount(`${heading('System administration')}<section class="panel"><p>Manage user accounts and database recovery using the local administrator commands.</p></section>`);
    return;
  }
  try {
    if (page === 'projects') {
      const projects = await api('/projects');
      if (version === navigationVersion) displayProjects(projects);
      return;
    }
    const referenceData = await api('/lookups');
    if (version !== navigationVersion) return;
    lookups = referenceData;
    if (page === 'new-project') displayNewProject();
    else if (page === 'new-transaction') {
      const selected = lookups.projects.find((project) => String(project.id) === id);
      const details = selected ? await api(`/projects/${selected.id}`) : null;
      if (version === navigationVersion) displayNewTransaction(details ? { barangay: selected.barangay, municipality: selected.municipality, ...details } : null);
    } else if (page === 'amendments' && isAuditRole()) {
      const record = await api(`/projects/${encodeURIComponent(id ?? '')}`);
      if (version === navigationVersion) displayAmendments(record);
    } else if (page === 'project' || page === 'transaction') {
      const expectedAccount = page === 'transaction' ? `?account_id=${user.id}` : '';
      const record = await api(`/${page}s/${encodeURIComponent(id ?? '')}${expectedAccount}`);
      if (version === navigationVersion) {
        if (page === 'project') displayProject(record);
        else displayTransaction(record, { savedChecklist: view === 'latest' });
      }
    } else {
      location.hash = 'projects';
    }
  } catch (error) {
    if (version !== navigationVersion) return;
    if (error.code === 'session_account') {
      location.reload();
      return;
    }
    if (error.status === 401) {
      user = null;
      displayLogin();
    }
    showNotice(error.message, true);
  }
}

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey
    || (!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 's') return;

  const saveButton = screen.querySelector('#save-checklist');
  if (!saveButton) return;
  event.preventDefault();
  if (!event.repeat && !saveButton.disabled && !document.querySelector('dialog[open]')) {
    saveButton.click();
  }
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  const input = button.closest('.copy-field').querySelector('input');
  input.select();
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(input.value);
    else if (!document.execCommand('copy')) throw new Error();
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Press Ctrl+C';
    input.focus();
    input.select();
  }
});
document.querySelector('.skip').addEventListener('click', (event) => {
  event.preventDefault();
  document.querySelector('#main').focus();
});
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  showNotice('');
  void displayRoute();
});

try {
  user = await api('/session');
  await displayRoute();
} catch (error) {
  displayLogin();
  if (error.status !== 401) showNotice(error.message, true);
}
