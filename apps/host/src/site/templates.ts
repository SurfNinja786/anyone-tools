import { posix } from "node:path";
import type { Sys } from "../sys";

export type TemplateName = "personal" | "blog" | "links";
export const TEMPLATE_NAMES: readonly TemplateName[] = ["personal", "blog", "links"];

/** Only this site's own stylesheet and images may load; no scripts, frames, forms or fonts. */
export const TEMPLATE_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'";

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function head(title: string, css: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${TEMPLATE_CSP}">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<link rel="stylesheet" href="${css}">
</head>`;
}

const FOOTER = `<footer>Hosted on the Anyone network. Edit these files, then run <code>sudo anyone-host publish</code> with this folder.</footer>`;

const BASE_CSS = `:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #fbfbf8; --muted: #6b6b6b; --accent: #0a7ea4; --line: #d9d9d4; }
@media (prefers-color-scheme: dark) {
  :root { --fg: #ececec; --bg: #16171a; --muted: #a0a0a0; --accent: #5cc4e6; --line: #33353a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 3rem 1.25rem; }
h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 0.5rem; }
h2 { font-size: 1.25rem; margin: 2rem 0 0.25rem; }
a { color: var(--accent); }
.muted { color: var(--muted); }
code { font-size: 0.9em; }
footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.9rem; }
`;

const LINKS_CSS = `${BASE_CSS}.links { list-style: none; padding: 0; }
.links a { display: block; padding: 0.8rem 1rem; margin: 0.6rem 0; border: 1px solid var(--line); border-radius: 0.6rem; text-decoration: none; }
.links a:hover { border-color: var(--accent); }
`;

const BUILDERS: Record<TemplateName, (title: string) => Record<string, string>> = {
  personal: (t) => ({
    "index.html": `${head(t, "style.css")}
<body>
<main>
<h1>${t}</h1>
<p class="muted">A personal page on the Anyone network.</p>
<h2>About me</h2>
<p>Write a few lines about yourself here. Keep in mind that anything you put on this page is public.</p>
<h2>What I'm working on</h2>
<p>Replace this paragraph with your own news.</p>
${FOOTER}
</main>
</body>
</html>
`,
    "style.css": BASE_CSS,
  }),
  blog: (t) => ({
    "index.html": `${head(t, "style.css")}
<body>
<main>
<h1>${t}</h1>
<p class="muted">Notes and posts.</p>
<h2><a href="posts/hello.html">Hello, Anyone network</a></h2>
<p class="muted">Your first post. Copy posts/hello.html to add more, and link them here.</p>
${FOOTER}
</main>
</body>
</html>
`,
    "posts/hello.html": `${head(`Hello, Anyone network · ${t}`, "../style.css")}
<body>
<main>
<p><a href="../index.html">← ${t}</a></p>
<h1>Hello, Anyone network</h1>
<p>This is your first post. Edit this file, or copy it to start a new one.</p>
<p>Images go next to the page that uses them. Remove location data from photos before you publish; anyone-host warns you if it finds any.</p>
${FOOTER}
</main>
</body>
</html>
`,
    "style.css": BASE_CSS,
  }),
  links: (t) => ({
    "index.html": `${head(t, "style.css")}
<body>
<main>
<h1>${t}</h1>
<p class="muted">Where to find me.</p>
<ul class="links">
<li><a href="#">Your first link (edit index.html)</a></li>
<li><a href="#">Another link</a></li>
<li><a href="#">One more</a></li>
</ul>
<p class="muted">Links to normal websites take visitors off the Anyone network. Links to other .anyone sites keep them on it.</p>
${FOOTER}
</main>
</body>
</html>
`,
    "style.css": LINKS_CSS,
  }),
};

/** path → file content, with the title HTML-escaped. */
export function renderTemplate(name: TemplateName, title: string): Record<string, string> {
  return BUILDERS[name](escapeHtml(title));
}

/** Writes a template into `dir`, which must be missing or empty. */
export async function writeTemplate(sys: Sys, name: TemplateName, title: string, dir: string): Promise<void> {
  if ((await sys.exists(dir)) && (await sys.readdir(dir)).length > 0) {
    throw new TemplateError(`${dir} already has files; anyone-host will not overwrite them.`);
  }
  await sys.mkdir(dir, 0o755);
  for (const [rel, content] of Object.entries(renderTemplate(name, title))) {
    const path = posix.join(dir, rel);
    await sys.mkdir(posix.dirname(path), 0o755);
    await sys.writeFile(path, content, 0o644, { exclusive: true }); // never replaces a file that appeared meanwhile
  }
}
