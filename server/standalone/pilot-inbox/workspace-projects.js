import { element, button, field, editor, projectCard, historyPanel } from './workspace-project-cards.js';

import { packetPanel, parcelWorkbook } from './acquisition/workbook.js';

export function connectProjectBoards(request, refreshAccess, openBexar) {
  const el = (id) => document.getElementById(id);
  const panel = el('project-panel'),
    message = el('project-message'),
    list = el('project-cards'),
    tabs = el('project-tabs');
  const orgSelect = el('project-org'),
    selector = el('project-select'),
    settings = el('project-settings'),
    controls = el('project-controls');
  const dialog = el('project-share-template').content.querySelector('dialog'),
    shareForm = dialog.querySelector('form'),
    bridge = el('my-project-work');
  const shareAudience = dialog.querySelector('#project-share-audience'),
    sharePreview = dialog.querySelector('#project-share-preview');
  const previous = el('project-prev'),
    next = el('project-next');
  let session,
    reading,
    home,
    context,
    org = '',
    selected = '',
    tab = 'project',
    queue = 'decisions',
    owner = '',
    archived = false;
  let openedFile = '', openedTab = '', openedPackets = '';
  let pages = [''],
    after = null,
    sharing = null,
    busy = false,
    retry = null;
  const text = (s) => {
    message.textContent = s;
  };
  function clearResults() {
    list.replaceChildren();
    settings.replaceChildren();
    controls.replaceChildren();
    previous.hidden = next.hidden = true;
    el('project-view-title').textContent = '';
    selector.replaceChildren();
    orgSelect.replaceChildren();
    tabs.hidden = true;
    el('project-select-label').hidden = true;
    el('board-shortcuts').hidden = true;
    bridge.hidden = true;
    home = context = null;
  }
  function reset() {
    session?.abort();
    reading?.abort();
    session = reading = null;
    busy = false;
    retry = sharing = null;
    if (dialog.open) dialog.close();
    shareForm.reset();
    shareForm.elements.project.replaceChildren();
    sharePreview.textContent = shareAudience.textContent = '';
    org = selected = owner = openedFile = openedTab = openedPackets = '';
    tab = 'project';
    queue = 'decisions';
    archived = false;
    pages = [''];
    after = null;
    clearResults();
    text('');
    panel.inert = false;
    panel.hidden = bridge.hidden = true;
    tabs.querySelector('[data-tab="supervisor"]').hidden = true;
  }
  async function api(command, data = {}, signal = session?.signal) {
    if (!signal) throw new Error('Expired');
    const response = await request('projects/' + command, {
      signal,
      ...(Object.keys(data).length && { body: data }),
    });
    if (signal.aborted) throw new DOMException('Expired', 'AbortError');
    if (response.status === 401 || response.status === 403) {
      await refreshAccess(response.status);
      throw new DOMException('Access changed', 'AbortError');
    }
    return response;
  }
  async function read(command, data, signal) {
    const reply = await api(command, data, signal);
    if (reply.status !== 200) throw new Error('Read unavailable');
    return reply.data;
  }
  function gotoProject(id) {
    selected = id;
    tab = 'project';
    archived = false;
    owner = '';
    pages = [''];
    void load();
    panel.focus();
  }
  function addTeamControls() {
    if (home.canCreate)
      settings.append(
        editor(
          'Create project',
          [field('Project name', 'name', { required: true, max: 100 })],
          'Create project',
          (v) => change('create', { project: crypto.randomUUID(), ...v }),
        ),
      );
    if (tab !== 'project' || !context) return;
    const people = element('details');
    people.append(element('summary', 'Project team · ' + context.members.length));
    const roster = element('ul');
    for (const m of context.members)
      roster.append(element('li', m.name + ' · ' + m.role + (m.active ? '' : ' · Inactive')));
    people.append(roster);
    settings.append(people);
    if (context.lead) {
      if (!context.archived) {
        const existing = new Set(context.members.map((m) => m.id));
        const directory = context.directory.filter((m) => !existing.has(m.id));
        if (directory.length)
          people.append(
            editor(
              'Add teammate',
              [
                field('Organization teammate', 'member', {
                  options: [['', 'Choose teammate'], ...directory.map((m) => [m.id, m.name])],
                  required: true,
                }),
                field('Project role', 'role', {
                  options: [
                    ['Member', 'Member'],
                    ['Lead', 'Project lead'],
                  ],
                  value: 'Member',
                }),
              ],
              'Add teammate',
              (v) => change('team', { project: selected, version: context.version, replacement: '', ...v }),
            ),
          );
        people.append(
          editor(
            'Change role or remove teammate',
            [
              field('Current teammate', 'member', {
                options: [['', 'Choose teammate'], ...context.members.map((m) => [m.id, m.name])],
                required: true,
              }),
              field('New role', 'role', {
                options: [
                  ['Member', 'Member'],
                  ['Lead', 'Project lead'],
                  ['Removed', 'Remove from project'],
                ],
                value: 'Member',
              }),
              field('Transfer work on removal', 'replacement', {
                options: [
                  ['', 'Choose if they own parcels'],
                  ...context.members.filter((m) => m.active).map((m) => [m.id, m.name]),
                ],
              }),
            ],
            'Update teammate',
            (v) => change('team', { project: selected, version: context.version, ...v }),
          ),
        );
      }
      people.append(
        button(context.archived ? 'Restore project' : 'Archive project', () =>
          change('archive', {
            project: selected,
            version: context.version,
            state: context.archived ? 'active' : 'archived',
          }),
        ),
      );
    }
    settings.append(historyPanel(selected, '', history));
  }
  function bookPanel(card) {
    const scope = { org, project: card.project, accountId: card.accountId };
    const key = [org,card.project,card.accountId].join('/');
    const box = element('details'), body = element('div');
    box.append(element('summary','Open parcel workspace'), body);
    const signal = AbortSignal.any([reading.signal, session.signal]);
    const editable = !card.archived && !card.projectArchived;
    let loaded = false;
    box.ontoggle = async () => {
      if (signal.aborted) return;
      if (!box.open) { if (openedFile === key) openedFile = openedTab = ''; return; }
      if (openedFile !== key) openedTab = '';
      openedFile = key;
      if (loaded) return;
      loaded = true; body.textContent = 'Loading parcel work…';
      try {
        const record = await read('workbook',scope,signal);
        if (signal.aborted || !body.isConnected) return;
        body.replaceChildren(parcelWorkbook({
          entry: { key: 'Bexar:' + card.accountId, county: 'Bexar', stage: card.stage, work: record.work },
          initialTab: openedTab, onTab: name => { openedFile = key; openedTab = name; },
          getScreening: async () => (await read('screen',scope,signal)).screening,
          shared: true, canNote: editable, editable: editable && (card.lead || card.owner === home.me),
          save: (section,value) => change('work',{...scope,version: record.version,section,value: JSON.stringify(value)}),
          addNote: note => change('comment',{...scope,note,evidence:''}),
          readNotes: async before => {
            const data = await read('notes',{...scope,before: before || ''},signal);
            return {next: data.next, notes: data.events.map(e => ({author:e.actor,at:e.at,text:e.detail.note}))};
          },
        }));
      } catch { if (!signal.aborted) { loaded = false; body.textContent = 'Parcel work unavailable. Reopen to try again.'; } }
    };
    box.open = openedFile === key;
    return box;
  }
  function projectPackets() {
    const key = org + '/' + selected, scope = {org,project: selected};
    const box = element('details'), body = element('div');
    const canEdit = context.lead && !context.archived;
    const signal = AbortSignal.any([reading.signal, session.signal]);
    box.append(element('summary','Project acquisition packets'),body);
    let loaded = false;
    box.ontoggle = async () => {
      if (signal.aborted) return;
      if (!box.open) { if (openedPackets === key) openedPackets = ''; return; }
      openedPackets = key;
      if (loaded) return;
      loaded = true; body.textContent = 'Loading packets…';
      try {
        const data = await read('packets',scope,signal);
        if (signal.aborted || !body.isConnected) return;
        body.replaceChildren(packetPanel({
          entries:data.entries.map(row => ({...row, address:'Bexar parcel ' + row.key})), packets:data.packets,
          shared:true, editable:canEdit,
          save: p => change('packet',{...scope,packetId:p.id || crypto.randomUUID(),version:p.version || '',
            name:p.name,budget:p.budget,members:p.members.join(',')}),
          dissolve: p => change('dissolve',{...scope,packetId:p.id,version:p.version}),
        }));
      } catch { if (!signal.aborted) { loaded = false; body.textContent = 'Packets unavailable. Reopen to try again.'; } }
    };
    box.open = openedPackets === key;
    return box;
  }
  function selectFilter(label, options, value, apply) {
    const wrapper = field(label, 'filter', { options, value });
    wrapper.querySelector('select').onchange = (event) => {
      apply(event.target.value);
      pages = [''];
      void load();
    };
    controls.append(wrapper);
  }
  async function history(project, accountId, before) {
    const active = session;
    try {
      return await read('history', { org, project, accountId, before: before ?? '' }, active.signal);
    } catch (error) {
      if (session === active && error.name !== 'AbortError') void load();
      throw error;
    }
  }
  async function load(confirmation = '') {
    if (!session) return;
    reading?.abort();
    const current = new AbortController();
    reading = current;
    const signal = AbortSignal.any([current.signal, session.signal]);
    if (dialog.open) dialog.close();
    clearResults();
    text('Loading project work…');
    panel.hidden = false;
    try {
      const { organizations } = await read('organizations', {}, signal);
      if (!organizations.length) {
        org = '';
        text('Project access has not been assigned to this account.');
        return;
      }
      if (!organizations.some((o) => o.id === org)) {
        org = organizations[0].id;
        selected = owner = '';
        pages = [''];
      }
      orgSelect.replaceChildren(...organizations.map((o) => new Option(o.name, o.id)));
      orgSelect.value = org;
      const fresh = await read('home', { org }, signal);
      home = fresh;
      if (!home.projects.some((p) => p.id === selected)) {
        selected = home.projects[0]?.id ?? '';
        owner = '';
        pages = [''];
      }
      selector.replaceChildren(
        ...home.projects.map((p) => new Option(p.name + (p.archived ? ' (archived)' : ''), p.id)),
      );
      selector.value = selected;
      const manages = home.projects.some((p) => p.lead);
      tabs.hidden = el('board-shortcuts').hidden = bridge.hidden = false;
      el('supervisor-shortcut').hidden = !manages;
      if (tab === 'supervisor' && !manages) tab = 'mine';
      for (const b of tabs.querySelectorAll('button')) {
        b.hidden = b.dataset.tab === 'supervisor' && !manages;
        b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
      }
      el('project-select-label').hidden = tab !== 'project';
      if (!selected && tab === 'project') {
        addTeamControls();
        text(confirmation || 'No projects yet.');
        return;
      }
      const view = tab === 'project' ? (archived ? 'archived' : 'project') : tab === 'mine' ? 'mine' : queue;
      const requestData = {
        org,
        view,
        project: tab === 'project' ? selected : '',
        owner: tab === 'project' ? owner : '',
        after: pages.at(-1),
      };
      const [info, data] = await Promise.all([
        tab === 'project' ? read('context', { org, project: selected }, signal) : null,
        read('cards', requestData, signal),
      ]);
      if (signal.aborted) return;
      context = info;
      addTeamControls();
      if (tab === 'project') {
        settings.append(projectPackets());
        selectFilter(
          'Accountable owner',
          [['', 'All owners'], ...context.members.map((m) => [m.id, m.name])],
          owner,
          (v) => {
            owner = v;
          },
        );
        selectFilter(
          'Parcels',
          [
            ['active', 'Current'],
            ['archived', 'Archived'],
          ],
          archived ? 'archived' : 'active',
          (v) => {
            archived = v === 'archived';
          },
        );
      } else if (tab === 'supervisor')
        selectFilter(
          'Show',
          [
            ['decisions', 'Decisions needed'],
            ['blocked', 'Blocked'],
            ['overdue', 'Overdue'],
            ['managed', 'All managed parcels'],
          ],
          queue,
          (v) => {
            queue = v;
          },
        );
      const names = {
        mine: 'My project assignments',
        decisions: 'Decisions needed',
        blocked: 'Blocked parcels',
        overdue: 'Overdue follow-ups',
        managed: 'Managed parcels',
      };
      el('project-view-title').textContent =
        names[view] ?? selector.selectedOptions[0]?.textContent ?? 'Project parcels';
      if (!data.cards.length && pages.length > 1) {
        pages = [''];
        return load(confirmation);
      }
      list.replaceChildren(
        ...data.cards.map((card) =>
          projectCard(card, {
            me: home.me,
            projectView: tab === 'project',
            members: context?.members ?? [],
            act: change,
            open: gotoProject,
            openBexar,
            workPanel: bookPanel,
            history,
          }),
        ),
      );
      after = data.next;
      next.hidden = !after;
      previous.hidden = pages.length <= 1;
      text(
        confirmation ||
          (data.cards.length
            ? ''
            : view === 'decisions'
              ? 'No decisions waiting for you.'
              : view === 'mine'
                ? 'No project parcels assigned to you.'
                : 'No parcels in this view.'),
      );
      if (retry)
        message.append(
          ' ',
          button('Retry last change', () => execute(retry)),
        );
    } catch (error) {
      if (!signal.aborted && error.name !== 'AbortError') {
        clearResults();
        text('Project work is unavailable. Refresh projects to try again.');
      }
    }
  }
  const conflicts = {
    archived: 'This project or parcel is archived.',
    replacement: 'Choose another project teammate to take over the assigned parcels.',
    last_lead: 'Keep one active lead on the project. Promote another teammate first.',
    conflict: 'This record changed. Review the latest version before editing.',
  };
  const confirmations = {
    work: 'Parcel workspace saved.',
    packet: 'Acquisition packet saved.',
    dissolve: 'Packet dissolved.',
    create: 'Project created.',
    team: 'Project team updated.',
    share: 'Parcel is on the project board.',
    request: 'Decision sent to project leads.',
    resolve: 'Decision recorded for the team.',
    plan: 'Project work saved.',
    assign: 'Accountable owner updated.',
    comment: 'Comment added to parcel activity.',
    archive: 'Project archive updated.',
    cardArchive: 'Parcel archive updated.',
    reopen: 'Pursuit reopened.',
  };
  function change(command, values) {
    return execute({ command, data: { ...values, org, operationId: crypto.randomUUID() } });
  }
  async function execute(action) {
    if (busy || !session || !action || action.data.org !== org) return false;
    const active = session;
    busy = true;
    panel.inert = true;
    reading?.abort();
    text('Saving…');
    try {
      const reply = await api(action.command, action.data, active.signal);
      if (session !== active) return false;
      if (reply.status === 400) {
        retry = null;
        text('Check the required fields and use a complete HTTPS evidence link.');
        return false;
      }
      if (reply.status === 404 || reply.status === 409) {
        retry = null;
        await load(conflicts[reply.data.problem] ?? 'This parcel is no longer available.');
        return false;
      }
      if (reply.status !== 200) throw new Error('Confirmation unavailable');
      retry = null;
      if (action.command === 'create' || action.command === 'share') {
        selected = action.data.project;
        tab = 'project';
        owner = '';
        archived = false;
        pages = [''];
      }
      await load(confirmations[action.command]);
      return true;
    } catch (error) {
      if (active === session && error.name !== 'AbortError') {
        retry = action;
        await load('Could not confirm the change. Check the board before retrying.');
      }
      return false;
    } finally {
      if (active === session) {
        busy = false;
        panel.inert = false;
      }
    }
  }
  function share(parcel) {
    if (!session) return;
    const available = home?.projects.filter((p) => !p.archived) ?? [];
    if (!available.length) {
      panel.hidden = false;
      panel.focus();
      text('Choose an organization with an active project, or ask a project lead to add you.');
      return;
    }
    sharing = parcel;
    shareForm.reset();
    const f = shareForm.elements;
    f.project.replaceChildren(...available.map((p) => new Option(p.name, p.id)));
    if (available.some((p) => p.id === selected)) f.project.value = selected;
    f.includeAction.checked = f.includeNote.checked = false;
    f.includeAction.disabled = !parcel.nextAction;
    f.includeNote.disabled = !parcel.reason;
    updateAudience();
    const previews = [
      parcel.nextAction && 'Follow-up · ' + parcel.nextAction + ' · ' + parcel.dueOn,
      parcel.reason && 'Decision note · ' + parcel.reason,
    ].filter(Boolean);
    sharePreview.replaceChildren(...previews.map((value) => element('p', value)));
    document.body.append(dialog);
    dialog.showModal();
  }
  function updateAudience() {
    if (!sharing) return;
    const projectName = shareForm.elements.project.selectedOptions[0]?.textContent;
    const orgName = orgSelect.selectedOptions[0]?.textContent;
    shareAudience.textContent =
      'Members of ' +
      projectName +
      ' at ' +
      orgName +
      ' will see parcel ' +
      sharing.accountId +
      ' and its ' +
      sharing.stage +
      ' stage. Your original stays on your private board.';
  }
  shareForm.elements.project.onchange = updateAudience;
  shareForm.onsubmit = (e) => {
    e.preventDefault();
    if (!sharing) return;
    const f = shareForm.elements,
      values = {
        project: f.project.value,
        accountId: sharing.accountId,
        version: sharing.version,
        includeAction: f.includeAction.checked ? 'yes' : 'no',
        includeNote: f.includeNote.checked ? 'yes' : 'no',
      };
    dialog.close();
    panel.focus();
    void change('share', values);
  };
  dialog.onclose = () => {
    dialog.remove();
    sharing = null;
    shareForm.reset();
    sharePreview.textContent = shareAudience.textContent = '';
  };
  dialog.querySelector('#project-share-cancel').onclick = () => dialog.close();
  orgSelect.onchange = () => {
    org = orgSelect.value;
    selected = owner = '';
    retry = null;
    pages = [''];
    void load();
  };
  selector.onchange = () => gotoProject(selector.value);
  function chooseTab(value) {
    tab = value;
    pages = [''];
    owner = '';
    void load();
  }
  tabs.onclick = (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) chooseTab(b.dataset.tab);
  };
  el('private-shortcut').onclick = () => el('saved-panel').focus();
  el('project-shortcut').onclick = () => {
    chooseTab('project');
    panel.focus();
  };
  el('supervisor-shortcut').onclick = () => {
    queue = 'decisions';
    chooseTab('supervisor');
    panel.focus();
  };
  bridge.onclick = () => {
    chooseTab('mine');
    panel.focus();
  };
  next.onclick = () => {
    if (after) {
      pages.push(after);
      void load();
    }
  };
  previous.onclick = () => {
    if (pages.length > 1) {
      pages.pop();
      void load();
    }
  };
  el('project-refresh').onclick = () => {
    pages = [''];
    void load();
  };
  return {
    reset,
    share,
    show() {
      reset();
      session = new AbortController();
      bridge.hidden = panel.hidden = false;
      void load();
    },
  };
}
