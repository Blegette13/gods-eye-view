import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

export async function exerciseCountyScreens({
  origin,
  request,
  memberAccount,
  memberDevice,
  countyActors,
  executablePath,
  exerciseParcelScreen,
  exerciseBexarScreen,
}) {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  async function pageAt(path) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(origin + path);
    return page;
  }
  async function managerLogin(account, device) {
    const page = await pageAt('/pilot/county-access');
    await page.type('#email', account.credentials.email);
    await page.type('#password', account.credentials.password);
    await page.click('#login button');
    await page.waitForSelector('#mfa:not([hidden])');
    await page.type('#code', await device.nextCode());
    await page.click('#mfa button');
    await page.waitForSelector('#members:not([hidden])');
    return page;
  }
  const clickCounty = async (page, action) =>
    page.click('button[aria-label="' + action + ' · Dallas County"]');
  async function signInMember(page) {
    await page.waitForSelector('#login:not([hidden])');
    await page.type('#email', memberAccount.credentials.email);
    await page.type('#password', memberAccount.credentials.password);
    await page.click('#login-form button');
    await page.waitForSelector('dialog form:not([hidden])');
    await page.select('dialog select', memberDevice.path.split('/').at(-1));
    await page.type('dialog input', await memberDevice.nextCode());
    await page.click('dialog button[type="submit"]');
    await page.waitForSelector('#member:not([hidden])');
  }
  try {
    const { owner, ownerDevice, sponsor, teamDevice } = countyActors;
    const ownerPage = await managerLogin(owner, ownerDevice);
    await ownerPage.waitForSelector('#managers:not([hidden])');
    await ownerPage.type('#subject', sponsor.subject);
    await ownerPage.click('#find-manager button');
    await ownerPage.waitForSelector('#manager-result:not([hidden])');
    await ownerPage.click('#toggle-manager');
    await ownerPage.waitForFunction(
      () => document.querySelector('#toggle-manager').textContent === 'Remove manager',
    );

    const managerPage = await managerLogin(sponsor, teamDevice);
    assert.equal(await managerPage.$eval('#managers', (e) => e.hidden), true);
    await managerPage.type('#reference', request);
    await managerPage.click('#find-member button');
    await managerPage.waitForSelector('#member-result:not([hidden])');
    assert.equal(await managerPage.$$eval('#counties li', (rows) => rows.length), 6);

    const memberPage = await pageAt('/pilot/workspace');
    await signInMember(memberPage);
    assert.equal(await memberPage.$eval('#assigned', (e) => e.textContent), 'No counties assigned');

    // Interrupt the reply only after the actual assign request commits.
    await managerPage.evaluate(() => {
      const original = window.fetch.bind(window);
      let pending = true;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (pending && response.ok && new URL(response.url).pathname.endsWith('/assign')) {
          pending = false;
          await response.arrayBuffer();
          throw new TypeError('Fixture interrupted the committed response');
        }
        return response;
      };
    });
    await clickCounty(managerPage, 'Assign');
    await managerPage.waitForSelector('#retry:not([hidden])');
    await managerPage.click('#retry');
    await managerPage.waitForSelector('button[aria-label="Remove access · Dallas County"]', {
      visible: true,
    });
    await memberPage.click('#refresh');
    await memberPage.waitForFunction(
      () => document.querySelector('#assigned li')?.textContent === 'Dallas County (48113)',
    );
    const checkRemoved = exerciseParcelScreen && (await exerciseParcelScreen(memberPage));

    await ownerPage.click('#toggle-manager');
    await ownerPage.waitForFunction(
      () => document.querySelector('#toggle-manager').textContent === 'Designate manager',
    );
    await clickCounty(managerPage, 'Remove access');
    await managerPage.waitForSelector('#signin:not([hidden])');
    await ownerPage.type('#reference', request);
    await ownerPage.click('#find-member button');
    await ownerPage.waitForSelector('#member-result:not([hidden])');
    await clickCounty(ownerPage, 'Remove access');
    await ownerPage.waitForSelector('button[aria-label="Assign · Dallas County"]', { visible: true });
    if (checkRemoved) await checkRemoved();
    await memberPage.click('#refresh');
    await memberPage.waitForFunction(
      () => document.querySelector('#assigned').textContent === 'No counties assigned',
    );
    assert.equal(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (exerciseBexarScreen)
      await exerciseBexarScreen(ownerPage, memberPage, async () => {
        await memberPage.click('#logout');
        await memberPage.waitForSelector('#login:not([hidden])');
        assert.equal(await memberPage.$eval('#saved-panel', (e) => e.hidden), true);
        await signInMember(memberPage);
      });
    await memberPage.click('#logout');
    await memberPage.waitForSelector('#login:not([hidden])');
    await ownerPage.click('#signout');
    await ownerPage.waitForSelector('#signin:not([hidden])');
  } finally {
    await browser.close();
  }
}
