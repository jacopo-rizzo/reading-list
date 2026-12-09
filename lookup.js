// Paper lookup, shared by three callers:
//   - server.js (the local app), which can reach every source;
//   - scripts/resolve-pending.js (the GitHub job), same;
//   - index.html on the GitHub site, which passes { browser: true } and is
//     limited to sources that allow cross-site requests (DataCite, Crossref).
//     For anything else it returns a stub marked `pending`, and the GitHub job
//     fills in the details after the list is saved.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(false);
  else root.ReadingListLookup = factory(true);
})(typeof self !== 'undefined' ? self : this, function (inBrowser) {
  'use strict';

  const UA = 'reading-list/1.0';

  // ---------- text helpers ----------

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  function decode(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(n); } catch { return m; }
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  }

  const clean = (s) => decode(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

  const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'in', 'on', 'and', 'to', 'with', 'from', 'via', 'is', 'are', 'by']);
  const tokens = (s) =>
    (String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) || []).filter((t) => !STOP.has(t));
  const normTitle = (s) => tokens(s).join(' ');
  const flipName = (n) => (n.includes(',') ? n.split(',').map((x) => x.trim()).reverse().join(' ') : n);

  async function get(url, accept) {
    const headers = { Accept: accept || '*/*' };
    if (!inBrowser) headers['User-Agent'] = UA;
    const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(12000) });
    if (!res.ok) {
      const err = new Error(`${new URL(url).hostname} answered ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  // ---------- identifiers ----------

  function arxivIdFrom(q) {
    let m = /^(?:arxiv:)?\s*(\d{4}\.\d{4,5})(?:v\d+)?$/i.exec(q);
    if (m) return m[1];
    m = /^(?:arxiv:)?\s*([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i.exec(q);
    if (m) return m[1];
    if (/arxiv/i.test(q)) {
      m = /(\d{4}\.\d{4,5})(?:v\d+)?/.exec(q) || /(?:abs|pdf|html)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7})/i.exec(q);
      if (m) return m[1];
    }
    m = /huggingface\.co\/papers\/(\d{4}\.\d{4,5})/i.exec(q);
    return m ? m[1] : null;
  }

  function eprintIdFrom(q) {
    const m =
      /(?:eprint\.iacr\.org|ia\.cr)\/(\d{4})\/(\d{1,5})/i.exec(q) || /^(?:eprint:)?\s*(\d{4})\/(\d{1,5})$/i.exec(q);
    return m ? `${m[1]}/${m[2]}` : null;
  }

  // ---------- arXiv's own API (no cross-site access, so not from a browser) ----------

  function parseArxiv(xml) {
    const out = [];
    for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
      const e = m[1];
      const idm = /<id>\s*https?:\/\/arxiv\.org\/abs\/([^<\s]+?)(?:v\d+)?\s*<\/id>/.exec(e);
      if (!idm) continue;
      const id = idm[1];
      const tag = (n) => {
        const r = new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`).exec(e);
        return r ? clean(r[1]) : '';
      };
      const primary = (/<arxiv:primary_category[^>]*term="([^"]+)"/.exec(e) || [])[1];
      const cats = [...e.matchAll(/<category[^>]*term="([^"]+)"/g)].map((c) => c[1]);
      out.push({
        title: tag('title'),
        authors: [...e.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((a) => clean(a[1])),
        year: Number(tag('published').slice(0, 4)) || null,
        venue: tag('arxiv:journal_ref') || 'arXiv',
        source: { type: 'arxiv', id },
        url: `https://arxiv.org/abs/${id}`,
        pdf: `https://arxiv.org/pdf/${id}`,
        abstract: tag('summary'),
        categories: primary ? [primary, ...cats.filter((c) => c !== primary)] : cats,
      });
    }
    return out;
  }

  async function arxivById(id) {
    const res = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`);
    const found = parseArxiv(await res.text());
    if (!found.length) throw new Error(`arXiv has no paper with the ID ${id}.`);
    return found[0];
  }

  async function arxivSearch(q) {
    const expr = tokens(q).map((t) => `all:${t}`).join(' AND ') || `all:${q}`;
    const res = await get(
      `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(expr)}&max_results=8&sortBy=relevance`
    );
    return parseArxiv(await res.text());
  }

  // ---------- DataCite: arXiv records and non-Crossref DOIs, reachable from a browser ----------

  function fromDatacite(a) {
    const title = clean(((a.titles || [])[0] || {}).title);
    const authors = (a.creators || [])
      .map((c) => clean(c.givenName && c.familyName ? `${c.givenName} ${c.familyName}` : flipName(c.name || '')))
      .filter(Boolean);
    const abstract = clean(((a.descriptions || []).find((d) => d.descriptionType === 'Abstract') || {}).description);
    const arxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(a.doi || '');
    if (arxiv) {
      const id = arxiv[1];
      return {
        title,
        authors,
        year: a.publicationYear || null,
        venue: 'arXiv',
        source: { type: 'arxiv', id },
        url: `https://arxiv.org/abs/${id}`,
        pdf: `https://arxiv.org/pdf/${id}`,
        abstract,
        categories: (a.subjects || [])
          .filter((s) => s.subjectScheme === 'arXiv')
          .map((s) => (/\(([^)]+)\)\s*$/.exec(s.subject || '') || [])[1])
          .filter(Boolean),
      };
    }
    const container = clean((a.container || {}).title);
    const short = /([A-Z][A-Za-z&]+ \d{4})\s*$/.exec(container);
    return {
      title,
      authors,
      year: a.publicationYear || null,
      venue: short ? short[1] : container || clean(a.publisher && a.publisher.name ? a.publisher.name : a.publisher),
      source: { type: 'doi', id: a.doi },
      url: `https://doi.org/${a.doi}`,
      pdf: '',
      abstract,
      categories: [],
    };
  }

  async function dataciteByDoi(doi, missing) {
    let res;
    try {
      res = await get(`https://api.datacite.org/dois/${encodeURIComponent(doi)}`);
    } catch (err) {
      if (err.status === 404) throw new Error(missing);
      throw err;
    }
    return fromDatacite((await res.json()).data.attributes);
  }

  const dataciteArxiv = (id) => dataciteByDoi(`10.48550/arXiv.${id}`, `arXiv has no paper with the ID ${id}.`);

  async function dataciteSearch(q) {
    const words = tokens(q);
    if (!words.length) return [];
    const query = `titles.title:(${words.join(' AND ')})`;
    const res = await get(
      `https://api.datacite.org/dois?query=${encodeURIComponent(query)}&client-id=arxiv.content&page%5Bsize%5D=8`
    );
    return ((await res.json()).data || []).map((d) => fromDatacite(d.attributes)).filter((p) => p.title);
  }

  // ---------- IACR ePrint and other pages with citation tags (not from a browser) ----------

  function metaTags(html) {
    const tags = [];
    for (const m of html.matchAll(/<meta\s+([^>]*?)\/?>/gi)) {
      const attrs = {};
      for (const a of m[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3];
      const key = (attrs.name || attrs.property || '').toLowerCase();
      if (key && attrs.content) tags.push([key, clean(attrs.content)]);
    }
    const first = (...keys) => {
      for (const k of keys) {
        const t = tags.find(([key]) => key === k);
        if (t) return t[1];
      }
      return '';
    };
    const all = (k) => tags.filter(([key]) => key === k).map((t) => t[1]);
    return { first, all };
  }

  async function eprintById(id) {
    const url = `https://eprint.iacr.org/${id}`;
    const html = await (await get(url, 'text/html')).text();
    const { first, all } = metaTags(html);
    const title = first('citation_title', 'og:title');
    if (!title) throw new Error(`ePrint has no paper numbered ${id}.`);
    return {
      title,
      authors: all('citation_author').map(flipName),
      year: Number(first('citation_publication_date').slice(0, 4)) || Number(id.slice(0, 4)),
      venue: 'ePrint',
      source: { type: 'eprint', id },
      url,
      pdf: first('citation_pdf_url') || `${url}.pdf`,
      abstract: first('og:description', 'description'),
      categories: [],
    };
  }

  async function eprintSearch(q) {
    const html = await (await get(`https://eprint.iacr.org/search?q=${encodeURIComponent(q)}`, 'text/html')).text();
    const out = [];
    for (const block of html.split('<div class="mb-4">').slice(1, 9)) {
      const id = (/class="paperlink" href="\/(\d{4}\/\d+)"/.exec(block) || [])[1];
      const title = clean((/<strong>([\s\S]*?)<\/strong>/.exec(block) || [])[1]);
      if (!id || !title) continue;
      const url = `https://eprint.iacr.org/${id}`;
      out.push({
        title,
        authors: clean((/class="fst-italic">([\s\S]*?)<\/span>/.exec(block) || [])[1]).split(/,\s*/).filter(Boolean),
        year: Number(id.slice(0, 4)),
        venue: 'ePrint',
        source: { type: 'eprint', id },
        url,
        pdf: `${url}.pdf`,
        abstract: '',
        categories: [],
        resolve: url, // the search page truncates abstracts; fetch the full record when picked
      });
    }
    return out;
  }

  function isPrivateHost(host) {
    return /^(localhost|.*\.local|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i.test(host);
  }

  async function scrape(link) {
    const u = new URL(link);
    if (!/^https?:$/.test(u.protocol) || isPrivateHost(u.hostname)) throw new Error('That link cannot be opened.');
    const res = await get(u.href, 'text/html');
    if (!/html/i.test(res.headers.get('content-type') || '')) {
      throw new Error('That link is not a web page with paper details. Link to the abstract page, or add it by hand.');
    }
    const html = (await res.text()).slice(0, 2_000_000);
    const { first, all } = metaTags(html);
    const arxiv = first('citation_arxiv_id');
    if (arxiv) return arxivById(arxiv);
    const title =
      first('citation_title', 'og:title', 'dc.title') || clean((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1]);
    if (!title) throw new Error('No paper details found at that link. Add it by hand instead.');
    const doi = first('citation_doi');
    return {
      title,
      authors: all('citation_author').map(flipName),
      year:
        Number(first('citation_publication_date', 'citation_date', 'citation_online_date', 'article:published_time').slice(0, 4)) ||
        null,
      venue: first('citation_conference_title', 'citation_journal_title', 'og:site_name') || u.hostname.replace(/^www\./, ''),
      source: doi ? { type: 'doi', id: doi } : { type: 'url', id: u.href },
      url: u.href,
      pdf: first('citation_pdf_url'),
      abstract: first('citation_abstract', 'og:description', 'description'),
      categories: [],
    };
  }

  // Placeholders for what a browser cannot fetch. The GitHub job replaces them.
  function pendingEprint(id) {
    const url = `https://eprint.iacr.org/${id}`;
    return {
      title: `ePrint ${id}`,
      authors: [],
      year: Number(id.slice(0, 4)),
      venue: 'ePrint',
      source: { type: 'eprint', id },
      url,
      pdf: `${url}.pdf`,
      abstract: '',
      categories: [],
      pending: true,
    };
  }

  function pendingLink(link) {
    const u = new URL(link);
    const isPdf = /\.pdf$/i.test(u.pathname);
    return {
      title: u.hostname.replace(/^www\./, '') + u.pathname,
      authors: [],
      year: null,
      venue: '',
      source: { type: 'url', id: u.href },
      url: u.href,
      pdf: isPdf ? u.href : '',
      abstract: '',
      categories: [],
      pending: !isPdf, // a bare PDF has no details to fetch: fill them in by hand
      unresolved: isPdf,
    };
  }

  // ---------- Crossref (DOIs and published versions), reachable from a browser ----------

  function fromCrossref(w) {
    const year = ((w.issued || {})['date-parts'] || [[]])[0][0] || null;
    let venue = clean((w['container-title'] || [])[0] || w.publisher || '');
    const acronym = /\(([A-Z][A-Za-z&]{1,11})\)\s*$/.exec(venue);
    if (acronym) venue = year ? `${acronym[1]} ${year}` : acronym[1];
    return {
      title: clean((w.title || [])[0]),
      authors: (w.author || []).map((a) => clean([a.given, a.family].filter(Boolean).join(' ') || a.name)).filter(Boolean),
      year,
      venue,
      source: { type: 'doi', id: w.DOI },
      url: `https://doi.org/${w.DOI}`,
      pdf: '',
      abstract: clean(w.abstract).replace(/^abstract\s*/i, ''),
      categories: [],
    };
  }

  async function byDoi(doi) {
    try {
      const res = await get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
      return fromCrossref((await res.json()).message);
    } catch (err) {
      if (err.status !== 404) throw err;
      return dataciteByDoi(doi, `No paper found for the DOI ${doi}.`); // e.g. LIPIcs, Zenodo
    }
  }

  async function crossrefSearch(q) {
    const res = await get(
      `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=6` +
        '&select=DOI,title,author,issued,container-title,publisher,abstract'
    );
    return ((await res.json()).message.items || []).map(fromCrossref).filter((p) => p.title);
  }

  // ---------- lookup ----------

  function matchScore(q, paper) {
    const want = tokens(q);
    if (!want.length) return 0;
    const have = tokens(`${paper.title} ${paper.authors.join(' ')}`);
    const hit = want.filter((t) => have.some((h) => h === t || (t.length >= 3 && h.startsWith(t))));
    return hit.length / want.length;
  }

  async function search(q, browser) {
    const sources = await Promise.allSettled(
      browser ? [dataciteSearch(q), crossrefSearch(q)] : [arxivSearch(q), eprintSearch(q), crossrefSearch(q)]
    );
    if (sources.every((s) => s.status === 'rejected')) {
      throw new Error('Could not reach the paper databases. Check your connection and try again.');
    }
    const seen = new Set();
    const exact = (r) => (normTitle(r.p.title) === normTitle(q) ? 1 : 0);
    const results = sources
      .flatMap((s, rank) => (s.status === 'fulfilled' ? s.value.map((p) => ({ p, rank, score: matchScore(q, p) })) : []))
      .filter((r) => r.score >= 0.6)
      .sort((a, b) => b.score - a.score || exact(b) - exact(a) || a.rank - b.rank)
      .filter((r) => {
        const key = normTitle(r.p.title);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 8)
      .map((r) => r.p);
    return { exact: false, results };
  }

  async function find(q, browser) {
    if (!q) throw new Error('Type a link or a title first.');
    const arxiv = arxivIdFrom(q);
    if (arxiv) return { exact: true, results: [browser ? await dataciteArxiv(arxiv) : await arxivById(arxiv)] };
    const eprint = eprintIdFrom(q);
    if (eprint) return { exact: true, results: [browser ? pendingEprint(eprint) : await eprintById(eprint)] };
    const doi = /\b(10\.\d{4,9}\/[^\s"<>]+)/.exec(q);
    if (doi && (/^https?:\/\/(dx\.)?doi\.org\//i.test(q) || !/^https?:/i.test(q))) {
      return { exact: true, results: [await byDoi(doi[1].replace(/[.,;)]+$/, ''))] };
    }
    if (/^https?:\/\//i.test(q)) return { exact: true, results: [browser ? pendingLink(q) : await scrape(q)] };
    return search(q, browser);
  }

  // Looks up a link, an identifier or a title. Errors carry a message fit to show as is.
  async function lookup(raw, options) {
    const browser = !!(options && options.browser);
    try {
      return await find(String(raw || '').trim().slice(0, 500), browser);
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error('The lookup timed out. Try again in a few seconds.');
      }
      if (err instanceof TypeError) throw new Error('Could not reach the site. Check your connection and try again.');
      throw err;
    }
  }

  return { lookup };
});
