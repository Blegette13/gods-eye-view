const dateLabel = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

export function parcelFollowup(parcel, today, save) {
  const root = document.getElementById('followup-template').content.firstElementChild.cloneNode(true);
  const { accountId, nextAction, dueOn, disposition, reason } = parcel;
  const summary = root.querySelector('summary');
  summary.id = 'followup-' + accountId;
  if (nextAction || reason) summary.textContent = 'Edit follow-up or decision';
  if (nextAction) {
    const action = root.querySelector('.followup-action'),
      due = root.querySelector('.followup-date');
    action.textContent = nextAction;
    let prefix = 'Due',
      urgency = 'upcoming';
    if (disposition !== 'Active') {
      prefix = 'On hold';
      urgency = 'paused';
    } else if (dueOn < today) {
      prefix = 'Overdue';
      urgency = 'overdue';
    } else if (dueOn === today) {
      prefix = 'Due today';
      urgency = 'today';
    }
    due.textContent = prefix + ' · ' + dateLabel.format(new Date(dueOn + 'T00:00:00Z'));
    due.dataset.urgency = urgency;
    action.hidden = due.hidden = false;
    if (disposition === 'Active') {
      const done = root.querySelector('.followup-done');
      done.hidden = false;
      done.setAttribute('aria-label', 'Complete next action for parcel ' + accountId);
      done.onclick = () =>
        save(
          { nextAction: '', dueOn: '', disposition, reason: reason ?? '' },
          summary,
          'Next action completed for parcel ' + accountId + '.',
        );
    }
  }
  if (reason) {
    const decision = root.querySelector('.followup-decision');
    decision.textContent = (disposition === 'Active' ? 'Decision note' : disposition) + ' · ' + reason;
    decision.hidden = false;
  }

  const form = root.querySelector('form');
  form.setAttribute('aria-label', 'Follow-up and decision for parcel ' + accountId);
  const fields = form.elements;
  fields.nextAction.value = nextAction ?? '';
  fields.dueOn.value = dueOn ?? '';
  fields.disposition.value = disposition;
  fields.reason.value = reason ?? '';
  function validate() {
    const action = fields.nextAction.value.trim();
    fields.nextAction.setCustomValidity(
      fields.dueOn.value && !action ? 'Enter the next action for this due date.' : '',
    );
    fields.dueOn.required = Boolean(action);
    const needsReason = fields.disposition.value !== 'Active';
    fields.reason.required = needsReason;
    fields.reason.setCustomValidity(
      needsReason && !fields.reason.value.trim() ? 'Enter the reason for this decision.' : '',
    );
  }
  form.oninput = form.onchange = validate;
  validate();
  form.onsubmit = (event) => {
    event.preventDefault();
    validate();
    if (form.reportValidity()) {
      save(
        {
          nextAction: fields.nextAction.value.trim(),
          dueOn: fields.dueOn.value,
          disposition: fields.disposition.value,
          reason: fields.reason.value.trim(),
        },
        summary,
        'Changes saved for parcel ' + accountId + '.',
      );
    }
  };
  return root;
}
