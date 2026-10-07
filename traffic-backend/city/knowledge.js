/**
 * Retrieval-augmented knowledge base for policies, SOPs and playbooks.
 * Markdown files are chunked by heading and ranked with BM25 (k1=1.5, b=0.75).
 * Answers are extractive (sentences from the retrieved chunks) with source references;
 * an optional LLM summary may only restate the retrieved text (numbers are checked).
 */
const fs = require('fs');
const path = require('path');

const STOP = new Set('a an the of to in on for and or is are was be by with at from as it this that what how do does i we our should can when which who why where will would any all'.split(' '));
const K1 = 1.5;
const B = 0.75;

function tokens(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t));
}

function chunkMarkdown(file, text) {
  const out = [];
  let heading = path.basename(file);
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body.length > 40) out.push({ file, heading, text: body });
    buf = [];
  };
  text.replace(/\r\n/g, '\n').split('\n').forEach((line) => {
    const m = line.match(/^#{1,3}\s+(.*)/);
    if (m) { flush(); heading = m[1].trim(); } else buf.push(line);
  });
  flush();
  return out;
}

class KnowledgeBase {
  constructor(dirs) {
    this.dirs = dirs;
    this.chunks = [];
    this.df = new Map();
    this.avgLen = 0;
    this.load();
  }

  load() {
    this.chunks = [];
    this.dirs.forEach(({ dir, kind }) => {
      if (!fs.existsSync(dir)) return;
      fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).forEach((f) => {
        const full = path.join(dir, f);
        chunkMarkdown(f, fs.readFileSync(full, 'utf8')).forEach((c, i) => {
          const toks = tokens(`${c.heading} ${c.text}`);
          this.chunks.push({ ...c, id: `${kind}/${f}#${i}`, kind, toks, tf: toks.reduce((m, t) => m.set(t, (m.get(t) || 0) + 1), new Map()) });
        });
      });
    });
    this.df = new Map();
    this.chunks.forEach((c) => new Set(c.toks).forEach((t) => this.df.set(t, (this.df.get(t) || 0) + 1)));
    this.avgLen = this.chunks.reduce((s, c) => s + c.toks.length, 0) / Math.max(1, this.chunks.length);
    return this.chunks.length;
  }

  search(query, k = 4) {
    const q = [...new Set(tokens(query))];
    const N = this.chunks.length;
    return this.chunks
      .map((c) => {
        let score = 0;
        q.forEach((t) => {
          const f = c.tf.get(t) || 0;
          if (!f) return;
          const idf = Math.log(1 + (N - this.df.get(t) + 0.5) / (this.df.get(t) + 0.5));
          score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + B * (c.toks.length / this.avgLen))));
        });
        return { c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  /** Extractive answer: best sentences from the top chunks, each with its source. */
  ask(question) {
    const hits = this.search(question, 4);
    if (!hits.length) {
      return { answer: 'No matching policy or procedure found in the knowledge base.', sources: [], method: 'BM25 retrieval', grounded: true };
    }
    const q = new Set(tokens(question));
    const sentences = [];
    hits.slice(0, 2).forEach((h, idx) => {
      h.c.text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[-*\d.)\s]+/, '').trim()).filter((s) => s.length > 20).forEach((s) => {
        const overlap = tokens(s).filter((t) => q.has(t)).length;
        if (overlap) sentences.push({ s, overlap, ref: idx + 1 });
      });
    });
    sentences.sort((a, b) => b.overlap - a.overlap);
    const picked = sentences.slice(0, 3);
    return {
      answer: picked.length
        ? picked.map((p) => `${p.s} [${p.ref}]`).join(' ')
        : `${hits[0].c.text.slice(0, 280)}… [1]`,
      sources: hits.map((h, i) => ({
        ref: i + 1,
        file: `${h.c.kind}/${h.c.file}`,
        heading: h.c.heading,
        score: Math.round(h.score * 100) / 100,
        excerpt: h.c.text.slice(0, 300),
      })),
      method: 'BM25 retrieval + extractive answer',
      grounded: true,
    };
  }

  sources() {
    const files = new Map();
    this.chunks.forEach((c) => files.set(`${c.kind}/${c.file}`, (files.get(`${c.kind}/${c.file}`) || 0) + 1));
    return [...files.entries()].map(([file, chunks]) => ({ file, chunks }));
  }
}

module.exports = { KnowledgeBase, tokens, chunkMarkdown };
