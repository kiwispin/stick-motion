import { expect, test } from '@playwright/test';

async function openEditor(page) {
  await page.goto('/index.html');
  await page.waitForFunction(() => window.app?.frames?.length > 0);
  const welcome = page.locator('#welcome-modal');
  if (await welcome.isVisible()) await page.getByRole('button', { name: 'Start animating' }).click();
}

// A fresh project, renamed and changed the way a student's edit would change it.
async function editedProject(page, name) {
  await page.evaluate(async name => {
    app.newProject(); app.setProjectName(name);
    app.saveState(); app.figures[0].x = 111; app.render();
    await app.saveLocal();
  }, name);
}

async function clickNewFromFileMenu(page) {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New animation…' }).click();
}

test('New offers inline saving and lets students pick a stage size immediately after saving', async ({ page }) => {
  await openEditor(page);
  await editedProject(page, 'Robot dance');
  await clickNewFromFileMenu(page);
  const dialog = page.locator('#new-project-modal');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#new-unsaved')).toBeVisible();
  await expect(page.locator('#new-unsaved-title')).toContainText('“Robot dance” isn’t saved as a project file yet');
  await expect(page.locator('#new-saved')).toBeHidden();

  // Saving from inside the dialog downloads the file, keeps the modal open, and updates status in place.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#new-save-file').click()]);
  expect(download.suggestedFilename()).toBe('robot-dance.stm');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#new-unsaved')).toBeHidden();
  await expect(page.locator('#new-saved')).toHaveText('Saved as a file. You can start a new animation.');
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.frames[0][0].x }))).toEqual({ name: 'Robot dance', x: 111 });

  // Clicking a preset inside the same still-open modal starts the new animation at that size.
  await dialog.locator('[data-new-preset="wide"]').click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => ({
    name: app.projectName,
    width: app.docWidth,
    height: app.docHeight,
    x: app.figures[0].x,
    fileSaved: app.fileSaved
  }))).toEqual({ name: 'Untitled animation', width: 1280, height: 720, x: 640, fileSaved: true });
});

test('cancelling New keeps the work, and a blank project needs no saving warning', async ({ page }) => {
  await openEditor(page);
  await editedProject(page, 'Keep me');
  await clickNewFromFileMenu(page);
  await page.locator('#new-project-cancel').click();
  await expect(page.locator('#new-project-modal')).toBeHidden();
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.frames[0][0].x }))).toEqual({ name: 'Keep me', x: 111 });
  await page.evaluate(() => app.newProject());
  await clickNewFromFileMenu(page);
  await expect(page.locator('#new-project-modal')).toBeVisible();
  await expect(page.locator('#new-unsaved')).toBeHidden();
  await expect(page.locator('#new-saved')).toBeHidden();
});

test('the browser remembers across a reload that the animation is saved as a file', async ({ page }) => {
  await openEditor(page);
  await editedProject(page, 'Saved one');
  await Promise.all([page.waitForEvent('download'), page.evaluate(() => app.saveProject())]);
  await page.evaluate(() => app.localSaveQueue);
  await page.reload();
  await page.waitForFunction(() => window.app?.frames?.length > 0);
  await clickNewFromFileMenu(page);
  await expect(page.locator('#new-unsaved')).toBeHidden();
  await page.locator('#new-project-cancel').click();
  // Any change after saving counts as unsaved again.
  await page.evaluate(() => { app.saveState(); app.figures[0].x = 5; app.render(); });
  await clickNewFromFileMenu(page);
  await expect(page.locator('#new-unsaved')).toBeVisible();
});

test('Undo after saving a file counts as a change', async ({ page }) => {
  await openEditor(page);
  await editedProject(page, 'Undo me');
  await Promise.all([page.waitForEvent('download'), page.evaluate(() => app.saveProject())]);
  await page.evaluate(() => app.undo());
  await clickNewFromFileMenu(page);
  await expect(page.locator('#new-unsaved')).toBeVisible();
});

test('Open offers to save the current animation first, then opens the chosen one', async ({ page }) => {
  await openEditor(page);
  await editedProject(page, 'Current work');
  const incoming = await page.evaluate(() => { const data = JSON.parse(JSON.stringify(app.serializeProject())); data.name = 'Incoming project'; data.frames[0][0].x = 222; return data; });
  await page.locator('#load-input').setInputFiles({ name: 'incoming.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(incoming)) });
  await expect(page.locator('#confirm-alt')).toHaveText('Save mine, then open');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-alt').click()]);
  expect(download.suggestedFilename()).toBe('current-work.stm');
  await expect(page.locator('#sm-toast')).toContainText('Opened Incoming project');
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.frames[0][0].x }))).toEqual({ name: 'Incoming project', x: 222 });
});
