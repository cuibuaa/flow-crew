import { observeStatus } from '../rewrite-src/host/identity.mjs';
import { withDelivery } from '../rewrite-src/host/session-push.mjs';
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { RUN_STATUS_LAYOUT, parseRunStatusFile, type RunStatusFile } from '../rewrite-src/contract/runtime.js';
import { styles, symbols, script, icon, runCard, summary, needsYou, ended, type Changes } from './view.js';

export interface MonitorConfig {
  readonly storeRoots: readonly string[];
  readonly host?: string;
  readonly port: number;
}
async function readStatus(directory: string, run: string): Promise<RunStatusFile | string | null> {
  try {
    const file = join(directory,run,RUN_STATUS_LAYOUT.fileName);
    if (!lstatSync(file).isFile()) return null;
    const parsed = parseRunStatusFile(JSON.parse(readFileSync(file,'utf8')));
    return parsed.ok ? parsed.value.run === run ? withDelivery(await observeStatus(parsed.value), join(directory,run)) : null : parsed.kind === 'unavailable' ? parsed.detail : null;
  } catch { return null; }
}
const read = new Map<string, Promise<Changes | undefined>>();
/** What a written delivery changed. It never changes once written, so each one is read once. */
function changes(directory: string): Promise<Changes | undefined> {
  const load = async () => {
    try {
      const patch = join(directory,'changes.patch');
      const manifest = JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8')) as { outputs: { path: string; archive: string }[] };
      const {stdout} = statSync(patch).size ? await promisify(execFile)('git',['apply','--numstat','-z',patch],{cwd:'/',maxBuffer:64*1024*1024}) : {stdout:''};
      return { outside: manifest.outputs.filter(item => item.archive.startsWith('external/')).map(item => item.path),
        files: stdout.split('\0').filter(Boolean).map(line => { const [added,deleted,...path] = line.split('\t'); return {added:Number(added) || 0,deleted:Number(deleted) || 0,path:path.join('\t')}; }) };
    } catch { return undefined; }
  };
  if (!read.has(directory)) read.set(directory,load());
  return read.get(directory)!;
}
const time = (s: RunStatusFile | string | null) => !s || typeof s === 'string' ? '' : s.endedAt ?? s.lastActivityAt ?? s.startedAt ?? '';
async function page(roots: readonly string[]): Promise<string> {
  const now = Date.now();
  let unavailable = '';
  const runs = (await Promise.all(roots.map(async (root,index) => {
    try {
      const directory = join(root,RUN_STATUS_LAYOUT.runsDirectory);
      return await Promise.all(readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(async ({name}) => {
        const status = await readStatus(directory,name);
        const written = status && typeof status !== 'string' ? status.deliveryPaths?.directory ?? status.reclaimed?.delivery : undefined;
        return {run:name,status,key:index+'-'+name,changes:written ? await changes(written) : undefined};
      }));
    } catch { unavailable += `<p class="quiet">Store ${index + 1} is unavailable.</p>`; return []; }
  }))).flat().sort((a,b) => time(b.status).localeCompare(time(a.status)) || a.run.localeCompare(b.run));
  const statuses = runs.map(({status}) => status).filter(status => status !== null && typeof status !== 'string');
  const group = (s: RunStatusFile | string | null) => !s || typeof s === 'string' || ended(s) ? 'ended' : needsYou(s) ? 'needs' : 'running';
  const cards = ([['needs','Needs you'],['running','Running'],['ended','Ended, newest first']] as const).map(([id,label]) => {
    const own = runs.filter(({status}) => group(status) === id);
    return own.length ? `<h2 id="${id}" data-key="${id}">${label}</h2>${own.map(item => runCard(item.run,item.status,now,item.key,item.changes)).join('')}` : '';
  }).join('') || (unavailable ? '' : '<p class="quiet">No runs yet.</p>');
  const need = statuses.filter(needsYou).length;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${need ? '('+need+') ' : ''}FlowCrew</title><style>${styles}</style></head><body>${symbols}<div class="backdrop" aria-hidden="true"></div><div class="wrap"><header class="top"><div class="brand"><div class="logo" aria-hidden="true">${icon('logo')}</div><h1>FlowCrew</h1></div><nav class="sum" id="sum" aria-label="Runs by state">${summary(statuses)}</nav><div class="tools"><span class="snap" id="poll-health">Updated <time datetime="${new Date(now).toISOString()}"></time></span><button type="button" class="iconbtn" id="theme">${icon('sun')}</button></div></header><main id="runs">${unavailable}${cards}</main></div><script>${script}</script></body></html>`;
}

export const validMonitorPort = (port: number) => Number.isInteger(port) && port >= 0 && port <= 65535;

/** Every answer names what its dashboard serves (this computer, the listening host, the stores), so a second monitor can ask without rendering the page. */
const SERVES = 'x-flowcrew-serves';
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
const served = (roots: readonly string[], host: string) => createHash('sha256').update(JSON.stringify([hostname(), host, ...[...new Set(roots.map(real))].sort()])).digest('hex');
const address = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
/** A listener that answers anything else, or nothing, is not that dashboard. */
const answersAs = (url: string, identity: string) => new Promise<boolean>(answer => {
  get(url + '/serves', { agent: false, signal: AbortSignal.timeout(2000) }, response => { answer(response.headers[SERVES] === identity); response.destroy(); })
    .on('error', () => answer(false));
});

/** The one answer to whether these stores have a dashboard: the URL of the one already serving them, or a new server. Without a port it goes
 * from `first` upward past whatever else holds one, so that the same stores find their dashboard again. The caller owns closing a returned server. */
export async function openMonitor(config: Omit<MonitorConfig, 'port'> & { readonly port?: number }, first = 8795): Promise<{ url: string; server?: Server }> {
  const host = config.host ?? '127.0.0.1';
  for (let port = config.port ?? first; ; port++) {
    try {
      const server = await startMonitor({ ...config, port });
      const bound = server.address() as import('node:net').AddressInfo;
      return { url: address(bound.address, bound.port), server };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      if (await answersAs(address(host, port), served(config.storeRoots, host))) return { url: address(host, port) };
      if (config.port !== undefined || !validMonitorPort(port + 1)) throw error;
    }
  }
}

/** Start the independent snapshot reader. The caller owns closing the returned server. */
export async function startMonitor(config: MonitorConfig): Promise<Server> {
  if (!config.storeRoots.length || config.storeRoots.some(root => !root.trim())) throw new Error('Supply at least one store root');
  if (!validMonitorPort(config.port)) throw new Error('Invalid port');
  const host = config.host ?? '127.0.0.1';
  if (!host.trim()) throw new Error('Invalid host');
  const roots = [...new Set(config.storeRoots.map(root => resolve(root)))];
  const server = createServer(async (request, response) => {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', [SERVES]: served(roots, host),
      'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${createHash('sha256').update(styles).digest('base64')}'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'` };
    if (request.method !== 'GET') {
      response.writeHead(405, { ...headers, Allow: 'GET' }).end();
      return;
    }
    if (request.url?.split('?')[0] !== '/') {
      response.writeHead(404, headers).end();
      return;
    }
    const html = await page(roots);
    response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
    response.end(html);
  });
  // Node routes tunnelling and protocol upgrades outside the request callback.
  for (const event of ['connect', 'upgrade'] as const) server.on(event, (request, socket) => {
    const code = request.method === 'GET' ? '404 Not Found' : '405 Method Not Allowed';
    socket.end(`HTTP/1.1 ${code}\r\nAllow: GET\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(config.port, host, () => {
      server.off('error', reject);
      resolveListening();
    });
  });
  return server;
}
