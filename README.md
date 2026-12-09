# Reading list

A personal reading list for papers: add by arXiv or ePrint link, DOI or title; track what is queued, in progress and read; sort into categories and topics; keep tags and notes.

Everything lives in `papers.json`.

## Two ways to use it

**On the web (GitHub Pages).** Open the site, choose "Connect GitHub to edit" at the bottom, and paste a fine-grained access token limited to this repository with Contents set to "Read and write". The token stays in that browser. Each save is a commit to `papers.json`.

arXiv links, DOIs and title searches resolve in the browser. ePrint links and other web pages cannot be read from a browser, so they are saved as pending and the "Fill in paper details" workflow completes them about a minute later.

**Locally.** Run `Reading List.cmd` (or `node server.js --open`) and use http://localhost:4311. This edits the `papers.json` in this folder, so pull before and push after to stay in step with the site.

## Files

- `index.html`: the whole page.
- `lookup.js`: paper lookup, shared by the page, the local server and the workflow.
- `server.js`: the local app. No dependencies beyond Node.
- `scripts/resolve-pending.js` and `.github/workflows/fill-in-papers.yml`: fill in pending papers after a save.
