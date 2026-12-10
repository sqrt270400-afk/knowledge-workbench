import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useState } from "react";
import { CopyButton, Modal } from "./ui";

type MarkupNode = { type: string; tagName?: string; position?: { start: { line: number }; end: { line: number } }; children?: MarkupNode[]; properties?: Record<string, unknown> };
function prepareMarkup(options: { highlight?: { start: number; end: number }; pageTitle?: string }) {
  return (tree: MarkupNode) => {
    const first = tree.children?.find(block => block.type === "element");
    const firstText = first?.children?.map(child => (child as MarkupNode & { value?: string }).value || "").join("").trim();
    if (options.pageTitle && first?.tagName === "h1" && firstText === options.pageTitle.trim()) {
      first.properties = { ...first.properties, className: ["repeated-heading"] };
    }
    for (const block of tree.children || []) {
      if (block.type !== "element") continue;
      if (options.pageTitle && block.tagName && /^h[1-5]$/i.test(block.tagName)) block.tagName = "h" + (Number(block.tagName[1]) + 1);
      if (options.highlight && block.position && block.position.end.line >= options.highlight.start && block.position.start.line <= options.highlight.end) {
        const originalClass = block.properties?.className;
        block.properties = { ...block.properties, className: [...Array.isArray(originalClass) ? originalClass.filter(value => value !== "repeated-heading") : [], "citation-target"] };
      }
    }
  };
}

export function Markdown({ children, highlight, pageTitle, attachmentPreviews = false }: { children?: string; highlight?: { start: number; end: number }; pageTitle?: string; attachmentPreviews?: boolean }) {
  const [preview, setPreview] = useState<{ src: string; alt: string }>();
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={highlight || pageTitle ? [[prepareMarkup, { highlight, pageTitle }]] : []} components={{
    a: ({ href, children: text }) => <a href={href} target={href?.startsWith("http") ? "_blank" : undefined} rel="noreferrer">{text}</a>,
    ...(attachmentPreviews ? { img: ({ src, alt, title }) => {
      if (!src || !/^\/api\/v1\/attachments\/[a-zA-Z0-9_-]+\?inline=1$/.test(src)) return <img src={src} alt={alt} title={title} />;
      const description = alt || "笔记图片";
      return <button className="markdown-image-zoom" type="button" aria-label={`查看原图：${description}`} onClick={() => setPreview({ src, alt: description })}><img src={src} alt={description} title={title} loading="lazy" decoding="async" /></button>;
    } } : {}),
    pre: ({ children: code, node, className }) => {
      const child = node?.children.find(value => value.type === "element");
      const text = child && child.type === "element" ? child.children.filter(value => value.type === "text").map(value => value.value).join("") : "";
      const lang = child && child.type === "element" && Array.isArray(child.properties.className) ? String(child.properties.className[0]).replace("language-", "") : "代码";
      return <div className={["code-block", className].filter(Boolean).join(" ")}><div className="code-header"><span>{lang}</span><CopyButton text={text} /></div><pre>{code}</pre></div>;
    },
  }}>{children || ""}</ReactMarkdown>{preview && <Modal title="查看原图" onClose={() => setPreview(undefined)}><img className="markdown-image-full" src={preview.src} alt={preview.alt} /></Modal>}</div>;
}
