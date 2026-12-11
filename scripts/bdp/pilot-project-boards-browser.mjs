import assert from 'node:assert/strict';

async function openEditor(page, text) {
  const locator = page.locator('::-p-text(' + text + ')').filter((el) => el.tagName === 'SUMMARY');
  await locator.click();
}
async function submit(page, scope, values, confirmation) {
  const select = scope + ' details[open] > form';
  for (const [name, value] of Object.entries(values)) {
    const input = select + ' [name="' + name + '"]';
    const tag = await page.$eval(input, (el) => el.tagName);
    if (tag === 'SELECT') await page.select(input, value);
    else await page.type(input, value);
  }
  await page.locator(select + ' button[type=submit]').click();
  await page.waitForFunction(
    (value) => document.querySelector('#project-message').textContent === value,
    {},
    confirmation,
  );
}
async function see(page, selector, fragment) {
  await page.waitForFunction(
    (selector, fragment) => document.querySelector(selector)?.textContent.includes(fragment),
    {},
    selector,
    fragment,
  );
}

export async function exerciseBrowser({ origin, cookies, people, executablePath }) {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  const errors = [];
  const frames = process.env.LDOS_PROJECT_DEMO_FRAMES;
  async function open(i, width = 1050) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width, height: 860, deviceScaleFactor: frames ? 2 : 1 });
    page.on('pageerror', (error) => errors.push(error.message));
    await ctx.setCookie({
      name: '__Host-ldos_pilot',
      value: cookies[i].split('=')[1],
      domain: new URL(origin).hostname,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
    });
    await page.goto(origin + '/pilot/workspace');
    await page.waitForSelector('#member:not([hidden])');
    await page.waitForSelector('#project-org option');
    return page;
  }
  async function capture(page, name, selector) {
    if (!frames) return;
    const part = await page.$(selector);
    await part.screenshot({ path: frames + '/' + name + '.png' });
  }
  try {
    const lead = await open(1);
    await see(lead, '#project-settings', 'Create project');
    await openEditor(lead, 'Create project');
    await submit(lead, '#project-settings', { name: 'Military Plaza feasibility' }, 'Project created.');
    const id = await lead.$eval('#project-select', (el) => el.value);
    const add = async (member) => {
      await lead
        .locator('::-p-text(Project team)')
        .filter((el) => el.tagName === 'SUMMARY')
        .click();
      await openEditor(lead, 'Add teammate');
      await submit(lead, '#project-settings', { member, role: 'Member' }, 'Project team updated.');
    };
    await add(people[0]);
    await add(people[2]);
    const analyst = await open(0);
    await see(analyst, '#project-select', 'Military Plaza feasibility');
    await analyst.locator('#saved-parcels button[aria-label="Add parcel 109766 to project"]').click();
    await analyst.waitForSelector('#project-share[open]');
    assert.deepEqual(
      await analyst.$$eval('#project-share input[type=checkbox]', (fields) => fields.map((f) => f.checked)),
      [false, false],
    );
    await analyst.select('#project-share-form [name=project]', id);
    await see(analyst, '#project-share-audience', 'Military Plaza feasibility');
    await capture(analyst, '01-share', '#project-share');
    await analyst.locator('#project-share-form button[type=submit]').click();
    await see(analyst, '#project-message', 'Parcel is on the project board.');
    assert.ok(!(await analyst.$eval('#project-cards', (el) => el.innerText)).includes('Private draft'));
    await analyst.locator('#my-project-work').click();
    await see(analyst, '#project-view-title', 'My project assignments');
    await see(analyst, '#project-cards', 'Military Plaza feasibility');
    await analyst.locator('#project-cards .project-card[data-project="' + id + '"] button').click();
    await see(analyst, '#project-view-title', 'Military Plaza feasibility');
    await openEditor(analyst, 'Request supervisor decision');
    await submit(
      analyst,
      '#project-cards',
      {
        question: 'Commission a utility capacity review?',
        recommendation: 'Confirm capacity before authorizing an offer.',
      },
      'Decision sent to project leads.',
    );
    await lead.bringToFront();
    await lead.waitForSelector('#supervisor-shortcut', { visible: true });
    await lead.locator('#supervisor-shortcut').click();
    await see(lead, '#project-view-title', 'Decisions needed');
    await see(lead, '#project-cards', 'Commission a utility capacity review?');
    await capture(lead, '02-decision', '#project-panel');
    await openEditor(lead, 'Record decision');
    await submit(
      lead,
      '#project-cards',
      { outcome: 'Park', reason: 'Wait for the written utility response.' },
      'Decision recorded for the team.',
    );
    assert.equal(await lead.$$eval('#project-cards li', (rows) => rows.length), 0);
    await lead.locator('[data-tab=project]').click();
    await lead.waitForSelector('#project-select option');
    await lead.select('#project-select', id);
    await see(lead, '#project-cards', 'Wait for the written utility response.');
    await openEditor(lead, 'Reassign parcel');
    await submit(lead, '#project-cards', { member: people[2] }, 'Accountable owner updated.');
    await see(lead, '#project-cards', 'Site specialist');
    await capture(lead, '03-result', '.project-card[data-project="' + id + '"]');
    const teammate = await open(2, 390);
    await see(teammate, '#project-select', 'Military Plaza feasibility');
    await teammate.locator('#my-project-work').click();
    await see(teammate, '#project-cards', 'Wait for the written utility response.');
    await capture(teammate, '04-assignment', '.project-card[data-project="' + id + '"]');
    assert.equal(await teammate.$eval('[data-tab=supervisor]', (e) => e.hidden), true);
    assert.ok(await teammate.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await teammate.locator('.project-card[data-project="' + id + '"] button').click();
    await see(teammate, '#project-view-title', 'Military Plaza feasibility');
    await openEditor(teammate, 'Parcel activity');
    await see(teammate, '#project-cards', 'Decision recorded');
    await openEditor(teammate, 'Open parcel workspace');
    await teammate.locator('.acq-tabs button::-p-text(Notes)').click();
    await teammate.locator('.acq-workbook [name=note]').fill('Owner will review our revised price.');
    await teammate.locator('.acq-workbook button::-p-text(Save note)').click();
    await see(teammate, '#project-message', 'Comment added to parcel activity.');
    await see(teammate, '.acq-notes', 'Owner will review our revised price.');
    await analyst.bringToFront();
    await analyst.locator('#project-refresh').click();
    await openEditor(analyst,'Open parcel workspace');
    await analyst.locator('.acq-tabs button::-p-text(Notes)').click();
    await see(analyst,'.acq-notes','Owner will review our revised price.');
    const outsider = await open(3);
    await see(outsider, '#project-select', 'Independent project');
    assert.ok(!(await outsider.$eval('#project-panel', (el) => el.innerText)).includes('Military Plaza'));
    await lead.bringToFront();
    await lead.locator('#project-shortcut').click();
    await see(lead, '#project-cards', 'Military Plaza feasibility');
    await lead.locator('::-p-text(Open latest parcel record)').click();
    await see(lead, '#parcel-results', '100 MILITARY PLAZA');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
