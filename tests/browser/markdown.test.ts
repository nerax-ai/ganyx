import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownMessage } from "../../apps/web/src/markdown-message";
import { chinese } from "../../apps/web/src/i18n";

const sample = chinese["shell.platformOverview"];

const render = (children: string) =>
  renderToStaticMarkup(createElement(MarkdownMessage, { children }));

test("messages render Markdown and GFM rather than literal formatting", () => {
  const html = render(`## ${sample}\n\n- **${sample}**\n\n` + "`kubectl get pods`\n\n```sh\nkubectl version\n```\n\n| Item | Value |\n| --- | --- |\n| Version | v1 |\n");
  for (const tag of ["h2", "ul", "strong", "code", "pre", "table"])
    assert.match(html, new RegExp(`<${tag}[ >]`));
  assert.ok(html.includes(`<strong>${sample}</strong>`));
  assert.ok(render("**" + sample).includes(sample));
});

test("model Markdown cannot execute HTML, script links, or fetch remote images", () => {
  const html = render('<script>alert(1)</script>\n\n<img src="https://evil.example/track">\n\n[bad](javascript:alert%281%29)\n\n![Illustration](https://evil.example/track.png)\n\n[Documentation](https://example.com/docs)');
  assert.doesNotMatch(html, /<script|<img|javascript:|src=|evil\.example/);
  assert.match(html, /Illustration/);
  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  assert.match(html, /rel="noopener noreferrer"/);
});

const reply = (children: string, completed = true) =>
  renderToStaticMarkup(createElement(MarkdownMessage, { children, replyStatus: completed ? "succeeded" : "running" }));

test("standalone web replies expose escaped source and a download, never a live page", () => {
  const doc = `<!doctype html>\n<html><body>${sample}<script>run()</script><img src="/pixel"></body></html>`;
  for (const content of [doc, "\n```html\r\n" + doc + "\r\n```\n"]) {
    const html = reply(content);
    assert.match(html, /&lt;!doctype html&gt;/);
    assert.ok(html.includes(`${sample}&lt;script&gt;run`));
    assert.doesNotMatch(html, /<script|<img|<iframe|```/);
    assert.match(html, /Download HTML/);
    assert.match(html, /Copy source/);
  }
  assert.doesNotMatch(render(doc), /Download HTML/);
  assert.doesNotMatch(reply(doc, false), /Download HTML/);
  assert.ok(reply("<html><body>" + sample, false).includes(sample));
  assert.doesNotMatch(reply("<html><body>truncated"), /Download HTML/);
  assert.doesNotMatch(reply("Notes\n\n" + doc), /Download HTML/);
  assert.doesNotMatch(reply("```html\n"+doc+"\n```\n```html\n"+doc+"\n```"), /Download HTML/);
});

test("markup fragments do not disappear from assistant messages", () => {
  const html = reply(`<div>${sample}</div>\n\n**${sample}**`);
  assert.ok(html.includes(`&lt;div&gt;${sample}&lt;/div&gt;`));
  assert.ok(html.includes(`<strong>${sample}</strong>`));
  assert.doesNotMatch(html, /Download HTML/);
});
