// 原版 MdPreview；私有消息不允许按正文自动加载远程图片、脚本或本机资源。
import { MdPreview as Preview, config } from 'md-editor-rt';
import { installMarkdownRawHtmlFence } from '../../frontend/src/utils/markdownRawHtmlFence';

config({markdownItConfig(md) {
  md.set({html:false});
  installMarkdownRawHtmlFence(md);
  md.linkify.set({fuzzyLink:false});
  md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content || '[图片]');
  md.renderer.rules.link_open = (tokens, i) => {
    const href = tokens[i].attrGet('href') || '';
    return /^https?:\/\//i.test(href)
      ? `<a href="${md.utils.escapeHtml(href)}" target="_blank" rel="noopener noreferrer">` : '<a>';
  };
}});
export function MdPreview(props: React.ComponentProps<typeof Preview>) {
  return <Preview {...props} noMermaid noKatex noEcharts noHighlight noImgZoomIn />;
}
