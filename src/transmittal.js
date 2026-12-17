// The COA form combines several checklist entries into one compliance mark.
function shortDate(value) {
  if (!value) return '';
  const [year, month, day] = value.split('-');
  return `${month}/${day}/${year.slice(-2)}`;
}

function noticeDates({ issue_date, received_date }) {
  if (!issue_date && !received_date) return '';
  return `${shortDate(issue_date) || '—'} <> ${shortDate(received_date) || '—'}`;
}

export function transmittalData(record, project, items) {
  const standard = items.filter(item => !item.custom);
  const byName = new Map(standard.map(item => [item.label.trim().toLowerCase(), item]));
  const find = (...labels) => labels.map(label => byName.get(label.toLowerCase())).find(Boolean);
  const fields = item => item?.state === 'N/A' ? {} : item?.document_fields ?? {};
  const contract = find('Duly notarized contract', 'Contract');
  const insurance = find("Contractor's All Risk Insurance (CARI)", 'CARI');
  const obr = find('OBR');
  const award = find('Notice of Award');
  const proceed = find('Notice to Proceed');
  const security = find('Performance Security');
  const postQualification = ['Latest Income Tax Return', 'SEC/DTI/CDA', "Mayor's/Business Permit"].map(label => find(label));
  const components = standard.filter(item => ['technical', 'financial'].includes(item.checklist_group)
    && !postQualification.includes(item));

  function row(label, sources, remarks = '') {
    const matched = sources.map(source => typeof source === 'string' ? find(source) : source);
    const applicable = matched.filter(item => item && item.state !== 'N/A');
    const state = applicable.some(item => item.state === 'Unchecked') ? 'No'
      : !matched.length || matched.includes(undefined) ? ''
        : applicable.length ? 'Yes' : 'N/A';
    return { label, state, remarks: state === 'N/A' ? 'N/A' : remarks };
  }

  const annex = { technical: [], financial: [], others: [] };
  for (const item of items) {
    annex[item.checklist_group]?.push(item.label);
  }
  const duration = fields(contract).duration ?? project.contract_duration;
  return {
    project: project.title,
    reference: project.reference,
    location: [project.barangay, project.municipality].filter(Boolean).join(', '),
    budget: fields(find('ABC')).amount ?? null,
    amount: fields(contract).amount ?? project.contract_amount,
    contractor: project.contractor,
    duration: duration && /^[\d,.]+$/.test(duration) ? duration + ' CD' : duration,
    annex,
    rows: [
      row('Annual Procurement Plan/Supplemental Procurement Plan', ['APP/SPP']),
      row('Financial Plan/Approved Budget for the Contract', ['ABC']),
      row('Purchase Request', ['PR']),
      row('Project Procurement Management Plan', ['PPMP']),
      row('Annual Investment Plan Certification', ['AIP Certification']),
      row('Program of Works and Detailed Unit Price Analysis', ['POW', 'DUPA']),
      row('Certification from the BAC Secretariat re: posting/advertisement in conspicuous place and Philgeps with Copy of Advertisement of Invitation to Bid/RFQ',
        ['Certificate of Posting (Conspicuous Places)', 'Certificate of Posting (PhilGEPS)', 'Invitation to Bid', 'RFQ at least 3 suppliers']),
      row('Invitation to Observers - Opening of Bids/Quotations', ['Invitation to Observers']),
      row('BAC Minutes - Opening of Bids/Quotations', ['Minutes of Bid Opening']),
      row('Checklist of Requirements', ['Checklist of Requirements']),
      row('Abstract of Bids/Quotations as Read', ['Abstract of Bids as Read']),
      row('Abstract of Bids as Calculated', ['Abstract of Bids as Calculated for Bidding']),
      row('Bid Evaluation Report', ['Bid Evaluation Report']),
      row('Bidding Documents acquired by bidder', ['Philippine Bidding Documents']),
      row('Bidding Financial and Technical Component', components),
      row('Post Qualification and Evaluation Report', ['Post Qualification and Evaluation Report']),
      row('Post Qualification and Evaluation Requirements', postQualification),
      row('Result of Bid/Quotation Evaluation and Post Qualification', ['Result of Bid Evaluation and Post Qualification']),
      row('Notice of Post-Qualification', ['Notice of Post-Qualification']),
      row('BAC Resolution', ['BAC Resolution']),
      row('Notice of Award', [award], noticeDates(fields(award))),
      row('Obligation Request', [obr], fields(obr).reference_number ?? record.obligation_request_reference ?? ''),
      row('Performance Bond/Bank Guaranty', [security], shortDate(fields(security).effectivity_date)),
      row("Contractor's All Risk Insurance (CARI)", [insurance], shortDate(fields(insurance).effectivity_date)),
      row('Contract Agreement', [contract], shortDate(fields(contract).issue_date)),
      row('Notice to Proceed', [proceed], noticeDates(fields(proceed))),
      row('PhilGEPs Posting and printout copies', ['PhilGEPS Bid Notice Abstract', 'Certificate of PhilGEPS Award Notice Abstract']),
    ],
  };
}
