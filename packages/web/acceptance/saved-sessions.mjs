// The New session dialog reopening a saved session: real daemon, real client, and the Bridge's
// sample harness standing in for an agent. Everything it starts is disposable.
// Run from the repo root: npm run accept:saved -w @switchboard/web
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { build, preview } from 'vite';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = fs.mkdtempSync('/tmp/sw-saved-accept-');
const repo = path.join(dir, 'repo'); fs.mkdirSync(path.join(repo, '.git'), {recursive:true});
fs.mkdirSync(path.join(dir, 'run'), {mode:0o700});
Object.assign(process.env, {SWITCHBOARD_DIR:dir, XDG_RUNTIME_DIR:path.join(dir, 'run')});
const { buildServer } = await import('../../host/src/server.ts');
const { SessionManager } = await import('../../host/src/sessions.ts');
const { ClaimRegistry } = await import('../../host/src/claim.ts');
const { BridgeAdapters, bundledAdapterRoot } = await import('../../host/src/bridge/adapters.ts');
const harness = path.join(bundledAdapterRoot(), 'sample', 'fake-harness', 'sample-harness');

const config = {token:'saved-test',hostLabel:'test',scrollbackBytes:65536,workspaceRoots:[dir],bridge:{enabled:true}};
const names = ['sample','other'];
const registry = {list:() => names.map(name => ({name,available:true})),resolved:() => ({args:[]}),executablePath:() => harness,env:process.env,
  availability:{sample:true,other:true},config:{updatedAt:0,agents:{sample:{cmd:'sample'},other:{cmd:'other'}}}};
const sessions = new SessionManager(config, registry, {add() {},remove() {},orphans:() => []});
const bridge = new BridgeAdapters(() => process.env);
sessions.useBridge(bridge);
const until = async (fn, what) => {
  for (const end = Date.now()+8000; Date.now() < end; await new Promise(r => setTimeout(r,50))) { const v = await fn(); if (v) return v; }
  throw new Error('timed out: '+what);
};
let host, vite, browser;
try {
  // One named conversation with a turn in it, then closed.
  const first = await sessions.createSession({agent:'sample',cwd:repo});
  await until(() => sessions.get(first.id)?.delivery, 'binding');
  sessions.write(first.id, 'hello\r');
  const conversation = await until(() => sessions.get(first.id)?.conversation, 'conversation');
  sessions.setCustomTitle(first.id, 'Build review');
  await sessions.kill(first.id);
  await until(() => sessions.savedSessions().length === 1, 'saved');

  host = await buildServer({hostConfig:config,registry,sessions,bridge,ledger:{orphans:() => [],list:() => []},claims:new ClaimRegistry(),version:'test'});
  const address = await host.listen({host:'127.0.0.1',port:0});
  // The production build: React's development mode mounts every terminal twice.
  const web = {root:path.join(root,'packages/web'),logLevel:'error',build:{outDir:path.join(dir,'dist')}};
  await build(web);
  vite = await preview({...web,preview:{host:'127.0.0.1',port:0}});
  const url = `http://127.0.0.1:${vite.httpServer.address().port}/`;
  browser = await puppeteer.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.setViewport({width:1200,height:800});
  await page.goto(url);
  await page.type('input[placeholder="desktop1"]', 'test');
  await page.type('input[placeholder="http://desktop1:7777"]', address);
  await page.type('input[type="password"]', config.token);
  const press = text => page.evaluate(text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text).click(), text);
  await press('Save');
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'New session'));
  await until(async () => { await press('New session'); return page.evaluate(() => document.body.innerText.toLowerCase().includes('saved session')); }, 'the saved session field');
  // The dialog as the operator sees it.
  const field = label => `//label[span[text()="${label}"]]//`;
  const select = label => page.waitForSelector(`xpath/${field(label)}select`);
  const directory = () => page.$eval('input[placeholder="or type a path"]', el => ({value:el.value,disabled:el.disabled}));
  assert.deepEqual(await (await select('Saved session')).evaluate(el => [...el.options].map(o => o.text)), ['— start a new one —','Build review']);
  assert.deepEqual(await directory(), {value:'',disabled:false});
  await (await select('Agent')).select('other');
  await until(async () => !(await page.evaluate(() => document.body.innerText.toLowerCase().includes('saved session'))), 'other agents do not offer it');
  await (await select('Agent')).select('sample');
  await (await select('Saved session')).select(conversation.id);
  assert.deepEqual(await directory(), {value:repo,disabled:true});
  assert.ok(await (await select('Directory')).evaluate(el => el.disabled));
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT});
  await (await select('Saved session')).select('');
  assert.deepEqual(await directory(), {value:'',disabled:false}, 'blank works as before');
  await (await select('Saved session')).select(conversation.id);
  await press('Start');
  const again = await until(() => sessions.list().find(s => s.status === 'running' && s.conversation), 'the reopened session');
  assert.equal(again.conversation.id, conversation.id);
  assert.equal(again.cwd, repo);
  await page.waitForFunction(() => document.querySelector('.xterm') && document.querySelector('main header')?.textContent.includes('Build review'));
  assert.deepEqual(errors, []);
  console.log('PASS a saved session is offered for its agent, fixes the directory, and reopens under its name');
} finally {
  await browser?.close(); await vite?.close();
  for (const s of sessions.list()) if (s.status === 'running') await sessions.kill(s.id);
  await host?.close();
  fs.rmSync(dir, {recursive:true,force:true});
}
process.exit(0);
