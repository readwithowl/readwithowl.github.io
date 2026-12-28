// "Your books": open a DRM-free EPUB from the phone and keep it on the phone (IndexedDB).
// No dependencies: the zip is read here and inflated with the browser's DecompressionStream.
// The book never leaves the device. Copy-protected (DRM) books are refused, never worked around.

export const canImport = () => typeof DecompressionStream !== "undefined" && typeof DOMParser !== "undefined" && typeof indexedDB !== "undefined";

// ---------- zip ----------
async function unzip(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("That file isn't an EPUB.");
  const count = dv.getUint16(eocd + 10, true), files = {};
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    files[name] = { method, data: u8.subarray(start, start + csize) };
    p += 46 + nlen + xlen + clen;
  }
  return async name => {
    const f = files[name]; if (!f) return null;
    if (f.method === 0) return dec.decode(f.data);
    const s = new Blob([f.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(s).text();
  };
}

// ---------- epub -> OWL chapters ----------
const BLOCK = "p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,dd,dt";
const clean = s => s.replace(/\s+/g, " ").replace(/[{}]/g, m => m === "{" ? "(" : ")").replace(/[*_]/g, "").trim();   // braces/stars are reader markup
const xml = s => new DOMParser().parseFromString(s, "application/xml");
const resolve = (base, href) => { const parts = (base.replace(/[^/]*$/, "") + decodeURIComponent(href.split("#")[0])).split("/"), out = [];
  for (const x of parts) { if (x === "..") out.pop(); else if (x !== ".") out.push(x); } return out.join("/"); };

export async function parseEpub(buf) {
  const read = await unzip(buf);
  const enc = await read("META-INF/encryption.xml");
  // DRM-free EPUBs may obfuscate fonts; any other encrypted file means copy protection
  const locked = enc ? [...enc.matchAll(/CipherReference[^>]*URI="([^"]+)"/g)].map(m => m[1]).filter(u => !/\.(otf|ttf|woff2?)$/i.test(u)) : [];
  if (locked.length) throw new Error("This book is copy-protected (DRM), so OWL can't open it. DRM-free EPUBs work.");
  const container = await read("META-INF/container.xml");
  if (!container) throw new Error("That file isn't an EPUB.");
  const opfPath = xml(container).querySelector("rootfile").getAttribute("full-path");
  const opf = xml(await read(opfPath));
  const meta = tag => (opf.getElementsByTagNameNS("*", tag)[0] || {}).textContent || "";
  const items = {}; for (const it of opf.getElementsByTagNameNS("*", "item")) items[it.getAttribute("id")] = it.getAttribute("href");
  const chapters = [];
  let carry = "";
  for (const ref of opf.getElementsByTagNameNS("*", "itemref")) {
    const href = items[ref.getAttribute("idref")]; if (!href) continue;
    const html = await read(resolve(opfPath, href)); if (!html) continue;
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script,style,noscript").forEach(el => el.remove());
    const head = doc.querySelector("h1,h2,h3");
    const paras = [...doc.body.querySelectorAll(BLOCK)].filter(el => !el.querySelector(BLOCK)).map(el => clean(el.textContent)).filter(Boolean);
    const src = (carry ? carry + "\n\n" : "") + paras.join("\n\n");
    const words = src.split(/\s+/).filter(w => /\w/.test(w)).length;
    if (words < 150) { carry = src; continue; }   // cover, title page, a part heading: fold into the next chapter
    chapters.push({ title: head ? clean(head.textContent).slice(0, 60) : `Part ${chapters.length + 1}`, words, src }); carry = "";
  }
  if (carry && chapters.length) { const c = chapters[chapters.length - 1]; c.src += "\n\n" + carry; }
  if (!chapters.length) throw new Error("OWL couldn't find any text in that book.");
  return { title: clean(meta("title")) || "Untitled", author: clean(meta("creator")) || "Unknown author", chapters };
}

// ---------- storage on this phone ----------
function db() {
  return new Promise((ok, bad) => { const r = indexedDB.open("owl-own", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
}
async function tx(mode, fn) { const d = await db(); return new Promise((ok, bad) => { const t = d.transaction("kv", mode), s = t.objectStore("kv"); const r = fn(s); t.oncomplete = () => ok(r && r.result); t.onerror = () => bad(t.error); }); }
export const ownGet = k => tx("readonly", s => s.get(k));
export async function ownList() { return (await ownGet("index")) || []; }
export async function ownAdd(book) {
  const id = "own-" + Date.now().toString(36);
  const index = await ownList();
  await tx("readwrite", s => {
    book.chapters.forEach((c, i) => s.put({ src: c.src }, `${id}/${i + 1}`));
    s.put({ id, title: book.title, author: book.author, own: true, chapters: book.chapters.map(c => ({ title: c.title, words: c.words })) }, id);
    s.put([...index, { id, title: book.title, author: book.author, words: book.chapters.reduce((a, c) => a + c.words, 0), chapters: book.chapters.length, own: true }], "index");
  });
  return id;
}
export async function ownRemove(id) {
  const index = await ownList(), b = await ownGet(id);
  await tx("readwrite", s => { if (b) for (let n = 1; n <= b.chapters.length; n++) s.delete(`${id}/${n}`); s.delete(id); s.put(index.filter(x => x.id !== id), "index"); });
}
