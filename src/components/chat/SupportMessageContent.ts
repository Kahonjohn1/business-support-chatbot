"use client";

import { createElement } from "react";
import ReactMarkdown, { type Components } from "react-markdown";

const ALLOWED_ELEMENTS = [
  "a",
  "blockquote",
  "br",
  "code",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "strong",
  "ul",
];

const headingClass = (size: string, muted = false) =>
  `mb-1.5 mt-3 ${size} font-semibold leading-snug ${
    muted ? "text-muted-foreground" : "text-foreground"
  } first:mt-0`;

const components: Components = {
  p: ({ children }) =>
    createElement("p", { className: "mb-2 break-words last:mb-0" }, children),
  h1: ({ children }) =>
    createElement("h1", { className: headingClass("text-[15px]") }, children),
  h2: ({ children }) =>
    createElement("h2", { className: headingClass("text-[15px]") }, children),
  h3: ({ children }) =>
    createElement("h3", { className: headingClass("text-sm") }, children),
  h4: ({ children }) =>
    createElement("h4", { className: headingClass("text-sm") }, children),
  h5: ({ children }) =>
    createElement("h5", { className: headingClass("text-sm") }, children),
  h6: ({ children }) =>
    createElement("h6", { className: headingClass("text-sm", true) }, children),
  strong: ({ children }) =>
    createElement("strong", { className: "font-semibold text-foreground" }, children),
  em: ({ children }) => createElement("em", { className: "italic" }, children),
  ul: ({ children }) =>
    createElement(
      "ul",
      {
        className:
          "mb-2 ml-4 list-disc space-y-1 pl-1 last:mb-0 marker:text-primary",
      },
      children
    ),
  ol: ({ children }) =>
    createElement(
      "ol",
      {
        className:
          "mb-2 ml-4 list-decimal space-y-1 pl-1 last:mb-0 marker:text-primary",
      },
      children
    ),
  li: ({ children }) =>
    createElement("li", { className: "break-words" }, children),
  blockquote: ({ children }) =>
    createElement(
      "blockquote",
      {
        className:
          "mb-2 border-l-2 border-primary/50 pl-2.5 text-muted-foreground last:mb-0",
      },
      children
    ),
  pre: ({ children }) =>
    createElement(
      "pre",
      {
        className:
          "mb-2 overflow-x-auto rounded-lg bg-muted/60 p-2.5 text-xs last:mb-0 [&_code]:bg-transparent [&_code]:p-0 [&_code]:font-normal",
      },
      children
    ),
  code: ({ children }) =>
    createElement(
      "code",
      { className: "rounded bg-muted px-1 py-0.5 font-mono text-[13px]" },
      children
    ),
  a: (props) => {
    const { node, href, ...anchorProps } = props;
    void node;
    const isExternal =
      typeof href === "string" && /^https?:\/\//i.test(href);
    return createElement("a", {
      ...anchorProps,
      href,
      ...(isExternal ? { target: "_blank", rel: "noopener noreferrer" } : {}),
      className: "font-medium text-primary underline underline-offset-2",
    });
  },
  hr: () =>
    createElement("hr", { className: "my-3 border-t border-border" }),
};

/** Renders public assistant replies from Markdown using a strict element allowlist. */
export function SupportMessageContent({ value }: { value: string }) {
  return createElement(
    ReactMarkdown,
    { allowedElements: ALLOWED_ELEMENTS, skipHtml: true, components },
    value
  );
}
