# 01: Require four fields for new projects

**What to build:** Let administrative staff, auditors, and supervisors register a project with a distinct project reference, project name, contract amount, and contractor. Keep existing projects usable as the register adopts separate references and names.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The four fields are required in the new-project form and validated by the server for every role that can create a project. Reject missing values, whitespace-only text, and invalid amounts. Contract date and duration are optional.
- [ ] Each field is saved to the project record. Authorized project corrections can update the new reference and name independently, with revision checks and attributed before/after history.
- [ ] Retain existing project IDs, labels, linked transactions, and history. Existing projects remain viewable and usable for new transactions even when some newly required fields are absent. Keep existing labels as project names and leave unknown references, contractors, and amounts unset.
- [ ] A likely duplicate still presents a warning and can be created on explicit confirmation. Cover duplicate references and preserve the useful duplicate-name warning for existing records that lack references.
- [ ] Expose the distinct project reference to authorized project summaries and the project browser if ticket 02 has landed. The browser matches the reference independently of the name when both tickets are complete, in either landing order.
- [ ] Update the Lean MVP's §4.3 project minimum data, FR-01, and the project-entry portion of AC-01 to reflect these requirements. Verify creation with only the four fields for administrative staff and an audit role, rejection when each field is omitted, and continued use of an older project.
