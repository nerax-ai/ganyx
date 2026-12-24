import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useState } from "react";
import type { Run } from "@ganyx/contracts";
import { Action, Button } from "./ui";
import { downloadFile } from "./download";
import { useLanguage } from "./language";
import { LocalizedError } from "./i18n";

function webSource(text: string) {
  // Unwrap only a single fenced document, not a tutorial or several files.
  const fence = /^\s*```(?:html)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
  const source = fence?.[1] ?? text;
  if (fence && /^[ \t]*```/m.test(source)) return;
  if (/^\s*<(?:!doctype\s+html|html)(?=[\s>]|$)/i.test(source)) return source;
}

function WebSource({
  source,
  succeeded,
}: {
  source: string;
  succeeded: boolean;
}) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  const downloadable =
    succeeded && /<html[\s>]/i.test(source) && /<\/html>\s*$/i.test(source);
  return (
    <div className="markdown-message web-source">
      <div className="actions">
        <strong>{downloadable ? "index.html" : t("markdown.source")}</strong>
        {succeeded && (
          <Action
            onClick={async () => {
              if (!navigator.clipboard)
                throw new LocalizedError("markdown.copyError");
              await navigator.clipboard.writeText(source);
              setCopied(true);
            }}
          >
            {copied ? t("markdown.copied") : t("markdown.copy")}
          </Action>
        )}
        {downloadable && (
          <Button
            type="button"
            className="button primary"
            onClick={() => downloadFile(source, "index.html")}
          >
            {t("markdown.download")}
          </Button>
        )}
      </div>
      {downloadable && (
        <small>{t("markdown.hint")}</small>
      )}
      <pre tabIndex={0}>
        <code>{source}</code>
      </pre>
    </div>
  );
}

export function MarkdownMessage({
  children,
  replyStatus,
}: {
  children: string;
  replyStatus?: Run["status"];
}) {
  const { t } = useLanguage();
  const source = replyStatus && webSource(children);
  if (source)
    return (
      <WebSource source={source} succeeded={replyStatus === "succeeded"} />
    );
  return (
    <div className="markdown-message">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        // ReactMarkdown converts raw nodes to text; never install a raw HTML parser.
        skipHtml={replyStatus === undefined}
        components={{
          a: ({ children, href, title }) => (
            <a
              href={href}
              title={title}
              target="_blank"
              rel="noopener noreferrer"
            >
              {children}
            </a>
          ),
          // Model output must not automatically load remote tracking images.
          img: ({ alt }) => <span>{alt || t("markdown.image")}</span>,
          table: ({ children }) => (
            <div className="markdown-table">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
