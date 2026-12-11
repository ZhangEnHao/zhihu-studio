/** EPUB 样式表（与 zhihu-spyder 的排版一致，另加封面页样式）。 */
export const DEFAULT_CSS = `@charset "utf-8";
html, body { margin: 0; padding: 0; }
body {
  font-family: "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "Songti TC", serif;
  line-height: 1.75; font-size: 1em; color: #222; padding: 0.6em 0.9em;
}
h1 { font-size: 1.5em; line-height: 1.4; margin: 0.8em 0 0.5em; font-weight: 700; }
h2 { font-size: 1.25em; margin: 1em 0 0.5em; }
h3 { font-size: 1.1em; margin: 0.9em 0 0.4em; }
p { margin: 0.55em 0; text-align: justify; text-indent: 2em; }
p.meta, p.source { text-indent: 0; font-size: 0.86em; color: #7a7a7a; margin: 0.2em 0; }
p.source a, a { color: #1e5c96; text-decoration: none; }
blockquote {
  margin: 0.8em 0.6em; padding: 0.2em 0.8em; border-left: 3px solid #cfd6dd;
  color: #4a4a4a; background: #f7f8fa;
}
blockquote p { text-indent: 0; }
img { max-width: 100%; height: auto; display: block; margin: 0.8em auto; }
ul, ol { margin: 0.5em 0 0.5em 1.4em; padding: 0; }
li { margin: 0.25em 0; }
pre { background: #f5f6f8; padding: 0.6em; overflow: auto; font-size: 0.85em;
      white-space: pre-wrap; word-break: break-all; }
code { font-family: Menlo, Consolas, monospace; font-size: 0.9em; }
table { border-collapse: collapse; margin: 0.8em 0; width: 100%; }
th, td { border: 1px solid #dcdfe4; padding: 0.3em 0.5em; font-size: 0.92em; }
hr { border: none; border-top: 1px solid #dcdfe4; margin: 1.2em 0; }
.preface-title { text-align: center; margin-top: 1em; }
.preface-meta { text-indent: 0; color: #666; }
.topic-list { margin-top: 1em; }
.topic-toc li { margin: 0.2em 0; }

/* 封面页：整幅封面图（有图时） */
.cover-page {
  margin: 0; padding: 0; height: 100%; width: 100%; text-align: center;
  background: #f4f1ea;
}
.cover-image { display: block; width: 100%; height: auto; max-width: 100%; margin: 0 auto; }

/* 主题页（分类页）：一页只出一个标题 */
.cat-title { font-size: 1.6em; margin: 1.4em 0 0.6em; text-align: center; font-weight: 700; }

/* 篇：篇名 h2，正文小节从 h3 起 */
.art-title { font-size: 1.35em; line-height: 1.45; margin: 0.6em 0 0.4em; font-weight: 700; }
.content h3 { font-size: 1.12em; margin: 1em 0 0.4em; }
.content h4 { font-size: 1.02em; margin: 0.9em 0 0.35em; }

/* 封面页：文字兜底（没有封面图时） */
.cover {
  margin: 0; padding: 0; height: 100%; text-align: center;
  background: #f4f1ea;
}
.cover-band { height: 0.6em; background: #1e5c96; }
.cover-avatar {
  width: 38%; max-width: 12em; margin: 2.4em auto 1.2em; border-radius: 50%;
  border: 0.18em solid #ffffff; box-shadow: 0 0.2em 0.6em rgba(0,0,0,0.18);
}
.cover-title { font-size: 1.9em; line-height: 1.35; margin: 0.6em 1em 0.4em; text-indent: 0; }
.cover-author { font-size: 1.1em; color: #445; margin: 0.2em 0; text-indent: 0; }
.cover-latest { font-size: 0.9em; color: #6a6a6a; margin: 1.6em 0 0.2em; text-indent: 0; }
.cover-count { font-size: 0.9em; color: #6a6a6a; margin: 0.2em 0; text-indent: 0; }
.cover-sort { font-size: 0.85em; color: #8a8a8a; margin-top: 1.4em; text-indent: 0; }
`;
