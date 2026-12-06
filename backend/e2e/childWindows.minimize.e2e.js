// Child windows follow the main window (per the user, 2026-12-06): minimizing the main window
// minimizes every open child window, and restoring it brings them back — except a child the user
// had already minimized on its own, which stays minimized.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { execFileSync } = require('node:child_process');
const { closePool } = require('../src/db/pool');

function appWindows(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter((w) => !w.webContents.getURL().includes('menuPopup=1'))
    .map((w) => ({ id: w.id, child: w.webContents.getURL().includes('child=1'), minimized: w.isMinimized() })));
}

// Minimize/restore reach the window manager asynchronously — poll until the windows agree.
async function waitFor(app, check, label) {
  const deadline = Date.now() + 5000;
  let state;
  while (Date.now() < deadline) {
    state = await appWindows(app);
    if (check(state)) return state;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`${label} — last state: ${JSON.stringify(state)}`);
}

test('minimizing / restoring the main window takes the child windows with it', async (t) => {
  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);

  await h.openInNewWindow(app, () => h.quickMenu(win, 'Sale Bill').click());
  await h.openInNewWindow(app, async () => (await h.menuItem(win, '2.DATA ENTRY', 'PURCHASE')).click());
  let state = await appWindows(app);
  const main = state.find((w) => !w.child);
  const [first, second] = state.filter((w) => w.child);
  assert.ok(first && second, 'two child windows opened');

  // Minimize the main window: both children go with it.
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).minimize(), main.id);
  await waitFor(app, (s) => s.every((w) => w.minimized), 'every window minimized with the main window');

  // Restore it: both come back.
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).restore(), main.id);
  await waitFor(app, (s) => s.every((w) => !w.minimized), 'every child restored with the main window');

  // A child minimized on its own stays minimized through a main minimize → restore.
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).minimize(), first.id);
  await waitFor(app, (s) => s.find((w) => w.id === first.id).minimized, 'first child minimized on its own');
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).minimize(), main.id);
  await waitFor(app, (s) => s.every((w) => w.minimized), 'all minimized again');
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).restore(), main.id);
  state = await waitFor(app, (s) => !s.find((w) => w.id === second.id).minimized, 'second child restored');
  assert.equal(state.find((w) => w.id === first.id).minimized, true, 'a child the user minimized itself stays minimized');
});

// The same through the real window manager, as the user does it (2026-12-06: "maximize doesnt
// work"): the main window's minimize button, then the dock / Alt+Tab — which may bring back a CHILD
// first. Either way the whole group must come back, the main window still maximized.
test('the window manager bringing back the main window or a child restores the whole group', async (t) => {
  if (process.platform !== 'linux') return t.skip('drives the X11 window manager with xdotool');
  try { execFileSync('xdotool', ['version']); } catch { return t.skip('xdotool not installed'); }
  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);

  await h.openInNewWindow(app, () => h.quickMenu(win, 'Sale Bill').click());
  await h.openInNewWindow(app, async () => (await h.menuItem(win, '2.DATA ENTRY', 'PURCHASE')).click());
  const xids = await app.evaluate(({ BrowserWindow }) => Object.fromEntries(BrowserWindow.getAllWindows()
    .filter((w) => !w.webContents.getURL().includes('menuPopup=1'))
    .map((w) => [w.id, w.getNativeWindowHandle().readUInt32LE(0)])));
  const state = await appWindows(app);
  const main = state.find((w) => !w.child);
  const child = state.find((w) => w.child);
  const xdo = (cmd, id) => execFileSync('xdotool', [cmd, String(xids[id])]);
  const mainMaximized = () => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isMaximized(), main.id);

  for (const bringBack of [main, child]) {
    xdo('windowminimize', main.id);
    await waitFor(app, (s) => s.every((w) => w.minimized), 'every window minimized through the window manager');
    xdo('windowactivate', bringBack.id);
    await waitFor(app, (s) => s.every((w) => !w.minimized), `every window back after activating the ${bringBack.child ? 'child' : 'main'} window`);
    assert.equal(await mainMaximized(), true, 'the main window comes back maximized');
  }
});

test.after(() => closePool());
