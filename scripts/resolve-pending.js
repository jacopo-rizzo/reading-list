'use strict';
// Run by the GitHub job after papers.json changes. Papers added on the site
// from a link the browser could not read (ePrint, other web pages) are saved
// with `pending: true`; this fills in their details.

const fs = require('fs');
const path = require('path');
const { lookup } = require('../lookup');

const FILE = path.join(__dirname, '..', 'papers.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function details(paper) {
  const link = paper.source && paper.source.type === 'eprint' ? `https://eprint.iacr.org/${paper.source.id}` : paper.url;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(5000);
    try {
      const found = (await lookup(link)).results[0];
      if (found) return found;
      lastError = new Error('nothing found');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

(async () => {
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  let changed = false;
  for (const paper of data.papers || []) {
    if (!paper.pending) continue;
    try {
      const found = await details(paper);
      for (const key of ['title', 'authors', 'year', 'venue', 'source', 'url', 'categories']) paper[key] = found[key];
      if (found.pdf) paper.pdf = found.pdf;
      console.log(`Filled in: ${paper.title}`);
    } catch (err) {
      paper.unresolved = true; // the site then asks for the details by hand
      console.log(`Could not fill in ${paper.url}: ${err.message}`);
    }
    delete paper.pending;
    changed = true;
    await sleep(3000);
  }
  if (changed) fs.writeFileSync(FILE, JSON.stringify(data, null, 2) + '\n');
  else console.log('Nothing pending.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
