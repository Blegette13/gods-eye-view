export function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
export function button(text, action) {
  const node = element('button', text);
  node.type = 'button';
  node.className = 'secondary';
  node.onclick = action;
  return node;
}
export function field(title, name, { options, value = '', required = false, max = 200, type = 'text' } = {}) {
  const label = element('label', title);
  const control = element(options ? 'select' : 'input');
  if (options) for (const [id, text] of options) control.append(new Option(text, id));
  else {
    control.type = type;
    control.maxLength = max;
  }
  control.name = name;
  control.value = value ?? '';
  control.required = required;
  if (type === 'date') {
    control.min = '0001-01-01';
    control.max = '9999-12-31';
  }
  label.append(control);
  return label;
}
export function editor(title, fields, submit, action) {
  const details = element('details'),
    summary = element('summary', title),
    form = element('form');
  form.autocomplete = 'off';
  const save = element('button', submit);
  save.type = 'submit';
  form.append(...fields, save);
  details.append(summary, form);
  form.onsubmit = (event) => {
    event.preventDefault();
    const values = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.trim()]));
    const error = form.querySelector('.project-form-error');
    if (error) error.remove();
    if ('nextAction' in values && Boolean(values.nextAction) !== Boolean(values.dueOn)) {
      const note = element('p', 'Enter a next action and its due date together.');
      note.className = 'project-form-error';
      note.setAttribute('role', 'alert');
      form.append(note);
      return;
    }
    if ([...form.elements].some((c) => c.required && !String(c.value).trim())) return;
    void action(values);
  };
  return details;
}
const pairs = (values) => values.map((v) => [v, v]);
const stages = ['Identified', 'Screening', 'Due Diligence', 'Deal', 'Acquired'];
const eventNames = {
  work: 'Parcel workspace updated',
  packet: 'Acquisition packet saved',
  dissolve: 'Packet dissolved',
  create: 'Project created',
  team: 'Project membership changed',
  archive: 'Project archive changed',
  share: 'Parcel added',
  plan: 'Work updated',
  assign: 'Owner changed',
  Reassigned: 'Owner reassigned',
  comment: 'Comment',
  request: 'Decision requested',
  resolve: 'Decision recorded',
  cardArchive: 'Parcel archive changed',
  reopen: 'Parcel reopened',
};
const labels = {
  nextAction: 'Next action',
  dueOn: 'Due',
  decisionNoteIncluded: 'Decision note included',
  followUpIncluded: 'Follow-up included',
  askedBy: 'Requested by',
  at: 'Requested at',
};
function evidenceLink(value) {
  if (!value) return null;
  try {
    const link = element('a', 'Open supporting evidence'),
      url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  } catch {
    return null;
  }
}
export function historyPanel(project, accountId, history) {
  const details = element('details'),
    list = element('ol'),
    status = element('p');
  details.append(element('summary', accountId ? 'Parcel activity' : 'Project activity'), list, status);
  status.setAttribute('role', 'status');
  let before = '',
    busy = false,
    loaded = false;
  const more = button('Earlier activity', () => read());
  more.hidden = true;
  details.append(more);
  async function read() {
    if (busy) return;
    busy = true;
    more.disabled = true;
    try {
      const data = await history(project, accountId, before);
      if (!details.isConnected || !data) return;
      for (const e of data.events) {
        const li = element('li');
        li.append(
          element('strong', eventNames[e.event] ?? e.event),
          element(
            'p',
            e.actor +
              ' · ' +
              new Date(e.at).toLocaleString() +
              (e.accountId && !accountId ? ' · Parcel ' + e.accountId : ''),
          ),
        );
        for (const [key, value] of Object.entries(e.detail)) {
          if (value === null || value === '') continue;
          if (key === 'evidence') {
            const link = evidenceLink(value);
            if (link) li.append(link);
          } else
            li.append(
              element(
                'p',
                (labels[key] ?? key[0].toUpperCase() + key.slice(1)) +
                  ' · ' +
                  (typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value),
              ),
            );
        }
        list.append(li);
      }
      before = data.next;
      more.hidden = !before;
      loaded = true;
      status.textContent = list.children.length ? '' : 'No activity yet.';
    } catch {
      status.textContent = 'Activity is unavailable. Open again to retry.';
    } finally {
      busy = false;
      more.disabled = false;
    }
  }
  details.ontoggle = () => {
    if (details.open && !loaded) void read();
  };
  return details;
}
export function projectCard(card, { me, projectView, members, act, open, openBexar, history, workPanel }) {
  const li = element('li');
  li.className = 'project-card';
  li.dataset.parcel = card.accountId;
  li.dataset.project = card.project;
  li.append(
    element('strong', card.projectName + ' · Parcel ' + card.accountId),
    element(
      'p',
      card.ownerName + ' · ' + card.stage + ' · ' + card.disposition + (card.archived ? ' · Archived' : ''),
    ),
  );
  if (card.nextAction) li.append(element('p', card.nextAction + ' · Due ' + card.dueOn));
  if (card.blocker) li.append(element('p', 'Blocked · ' + card.blocker));
  if (card.reason) li.append(element('p', 'Decision note · ' + card.reason));
  const call = (cmd, values = {}) =>
    act(cmd, {
      project: card.project,
      accountId: card.accountId,
      ...(cmd !== 'comment' && { version: card.version }),
      ...values,
    });
  const editable = !card.archived && !card.projectArchived;
  if (card.decision) {
    const d = card.decision,
      box = element('div');
    box.className = 'project-decision';
    box.append(
      element('strong', 'Decision needed'),
      element('p', d.question),
      element('p', 'Recommendation · ' + d.recommendation),
      element('small', 'Requested by ' + d.askedBy + ' · ' + new Date(d.at).toLocaleDateString()),
    );
    const link = evidenceLink(d.evidence);
    if (link) box.append(link);
    if (card.lead && editable)
      box.append(
        editor(
          'Record decision',
          [
            field('Decision', 'outcome', {
              options: pairs(['Proceed', 'Park', 'Pass', 'Request follow-up']),
              value: 'Proceed',
              required: true,
            }),
            field('Reason or direction', 'reason', { max: 600, required: true }),
          ],
          'Record decision',
          (v) => call('resolve', v),
        ),
      );
    li.append(box);
  }
  if (!projectView) li.append(button('Open project', () => open(card.project)));
  li.append(button('Open latest parcel record', () => openBexar(card.accountId)));
  if (!projectView) return li;
  li.append(workPanel(card));
  if (editable) {
    if (card.lead || card.owner === me)
      li.append(
        editor(
          'Edit assigned work',
          [
            field('Acquisition stage', 'stage', {
              options: pairs(stages),
              value: ['Negotiation','Under Contract'].includes(card.stage) ? 'Deal' : card.stage,
              required: true,
            }),
            field('Next action', 'nextAction', { value: card.nextAction }),
            field('Due date', 'dueOn', { type: 'date', value: card.dueOn }),
            field('Blocker', 'blocker', { max: 300, value: card.blocker }),
          ],
          'Save work',
          (v) => call('plan', { ...v, stage: v.stage === 'Deal' ? (card.stage === 'Under Contract' ? card.stage : 'Negotiation') : v.stage }),
        ),
      );
    li.append(
      editor(
        'Comment or add evidence',
        [
          field('Comment', 'note', { max: 600, required: true }),
          field('Evidence link (HTTPS, optional)', 'evidence', { type: 'url', max: 800 }),
        ],
        'Add comment',
        (v) => call('comment', v),
      ),
    );
    if (!card.decision)
      li.append(
        editor(
          'Request supervisor decision',
          [
            field('What needs a decision?', 'question', { max: 300, required: true }),
            field('Your recommendation', 'recommendation', { max: 300, required: true }),
            field('Evidence link (HTTPS, optional)', 'evidence', { type: 'url', max: 800 }),
          ],
          'Send for decision',
          (v) => call('request', v),
        ),
      );
    if (card.lead) {
      li.append(
        editor(
          'Reassign parcel',
          [
            field('Accountable owner', 'member', {
              options: members.filter((m) => m.active).map((m) => [m.id, m.name]),
              value: card.owner,
              required: true,
            }),
          ],
          'Assign owner',
          (v) => call('assign', v),
        ),
      );
      if (card.disposition !== 'Active') li.append(button('Reopen pursuit', () => call('reopen')));
    }
  }
  li.append(historyPanel(card.project, card.accountId, history));
  if (card.lead && !card.projectArchived)
    li.append(
      button(card.archived ? 'Restore parcel' : 'Archive parcel', () =>
        call('cardArchive', { state: card.archived ? 'active' : 'archived' }),
      ),
    );
  return li;
}
