import { applyCertificateAmounts, certificateOverrideKey } from './certificate-of-payment.js';

export function checklistDraftStore(accountId, transactionId, database = '') {
  // Preview and live rows can have identical IDs on the same Dev hostname.
  const scope = database ? database + ':' : '';
  const key = `pacco:checklist-draft:${scope}${accountId}:${transactionId}`;
  let stored;

  return {
    read() {
      stored = localStorage.getItem(key);
      if (stored === null) return null;
      const draft = JSON.parse(stored);
      if (!Number.isInteger(draft?.revision) || !Array.isArray(draft.items) ||
          draft.items.some((item) => !Number.isInteger(item?.id))) {
        throw new Error('Invalid checklist draft.');
      }
      return draft;
    },

    write(draft) {
      const next = draft ? JSON.stringify(draft) : null;
      if (localStorage.getItem(key) !== stored) {
        throw new Error('The checklist draft changed in another tab.');
      }
      if (next === stored) return;
      if (next === null) localStorage.removeItem(key);
      else localStorage.setItem(key, next);
      stored = next;
    },
  };
}

export function applyChecklistEdits(items, edits = []) {
  const byId = new Map(edits.map((edit) => [edit.id, edit]));
  return items.map((item) => {
    const edit = byId.get(item.id);
    if (!edit) return item;
    const documentFields = { ...item.document_fields, ...edit.document_fields };
    if (!edit.document_fields || !item.field_definitions.some(({ computed }) => computed)) {
      return { ...item, ...edit, document_fields: documentFields };
    }
    // Older drafts stored manually entered adjusted gross without an override flag.
    if (edit.document_fields.adjusted_gross && !Object.hasOwn(edit.document_fields, 'adjusted_gross_overridden')) {
      documentFields.adjusted_gross_overridden = true;
    }
    return { ...item, ...edit, document_fields: applyCertificateAmounts(documentFields) };
  });
}

export function checklistItemEdit(item, state, details) {
  const edit = {};
  if (state !== item.state) edit.state = state;
  if ((details.remarks ?? null) !== (item.remarks ?? null)) edit.remarks = details.remarks;
  if ((details.compliance_reasons ?? []).join() !== (item.compliance_reasons ?? []).join()) {
    edit.compliance_reasons = details.compliance_reasons;
  }
  if ((details.compliance_details ?? null) !== (item.compliance_details ?? null)) {
    edit.compliance_details = details.compliance_details;
  }
  const fields = item.field_definitions.flatMap(({ key, computed }) => {
    const value = details.document_fields[key] ?? null;
    const saved = item.document_fields[key] ?? null;
    if (computed) {
      const override = certificateOverrideKey(key);
      const overridden = details.document_fields[override] === true;
      const wasOverridden = item.document_fields[override] === true;
      if (overridden && (!wasOverridden || value !== saved)) return [[override, true], [key, value]];
      return !overridden && wasOverridden ? [[override, false]] : [];
    }
    return value === saved ? [] : [[key, value]];
  });
  if (fields.length) edit.document_fields = Object.fromEntries(fields);
  return Object.keys(edit).length ? { id: item.id, label: item.label, ...edit } : null;
}

export function checklistSaveItems(items, edits = []) {
  const byId = new Map(edits.map((edit) => [edit.id, edit]));
  return items.flatMap((item) => {
    const edit = byId.get(item.id);
    if (!edit) return [];
    const { state = item.state, remarks = item.remarks, document_fields, compliance_reasons, compliance_details } = edit;
    return [{ id: item.id, state, remarks, document_fields, compliance_reasons, compliance_details }];
  });
}
