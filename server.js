'use strict';
// Reading list, local app. No dependencies: run with `node server.js --open`.
// Serves index.html, keeps the list in papers.json, and looks up paper
// details (arXiv, IACR ePrint, DOIs, other links) on the page's behalf.
// The same page also runs as a GitHub Pages site without this server.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { lookup } = require('./lookup');

const PORT = Number(process.env.PORT) || 4311;
const DIR = __dirname;
const DATA = path.join(DIR, 'papers.json');
const BACKUP = path.join(DIR, 'papers.backup.json');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/lookup.js': ['lookup.js', 'text/javascript; charset=utf-8'],
  '/papers.json': ['papers.json', 'application/json; charset=utf-8'], // only used by the ?site preview
};
let backedUp = false;

// ---------- storage ----------

function readState() {
  try {
    const stat = fs.statSync(DATA);
    const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    return {
      rev: `${stat.mtimeMs}-${stat.size}`,
      papers: Array.isArray(data) ? data : Array.isArray(data.papers) ? data.papers : [],
      categories: Array.isArray(data.categories) ? data.categories : null,
      topics: data.topics && typeof data.topics === 'object' ? data.topics : {},
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { rev: '0', papers: [], categories: null, topics: {} };
    throw err;
  }
}

function writeState(papers, categories, topics) {
  if (!backedUp && fs.existsSync(DATA)) fs.copyFileSync(DATA, BACKUP);
  backedUp = true;
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ categories, topics, papers }, null, 2) + '\n');
  fs.renameSync(tmp, DATA);
  return readState().rev;
}

// ---------- http ----------

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 30_000_000) reject(new Error('Too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // Only this machine's own page may talk to the server.
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    const site = req.headers['sec-fetch-site'];
    if (!['localhost', '127.0.0.1'].includes(host) || (site && site !== 'same-origin' && site !== 'none')) {
      return send(res, 403, { error: 'Forbidden' });
    }
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(DIR, file)), type);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return send(res, 200, readState());
    }
    if (req.method === 'PUT' && url.pathname === '/api/state') {
      if (!/application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON only' });
      const body = JSON.parse(await readBody(req));
      if (!Array.isArray(body.papers)) return send(res, 400, { error: 'Missing papers' });
      const current = readState();
      if (body.rev !== current.rev) return send(res, 409, current);
      const categories = Array.isArray(body.categories) ? body.categories.map(String) : current.categories || [];
      const topics = body.topics && typeof body.topics === 'object' ? body.topics : current.topics;
      return send(res, 200, { rev: writeState(body.papers, categories, topics) });
    }
    if (req.method === 'GET' && url.pathname === '/api/lookup') {
      try {
        return send(res, 200, await lookup(url.searchParams.get('q') || ''));
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Something went wrong on the server. See its window for details.' });
  }
});

function openBrowser() {
  const url = `http://localhost:${PORT}`;
  if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url]);
  else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
}

const wantOpen = process.argv.includes('--open');

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Reading list is already running at http://localhost:${PORT}`);
    if (wantOpen) openBrowser();
    setTimeout(() => process.exit(0), 500);
  } else {
    throw err;
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Reading list: http://localhost:${PORT}  (close this window to stop it)`);
  if (wantOpen) openBrowser();
});
