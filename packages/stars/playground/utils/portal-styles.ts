import portalCss from '../styles.css?inline';

let sharedSheet: CSSStyleSheet | null = null;

/**
 * 将门户共享样式表零拷贝挂载到 `<star-anchor>` 的 ShadowRoot（基于原生 Constructable Stylesheets），
 * 让 `kind: 'element'` 插件天然复用门户设计系统与亮暗 CSS 变量，同时保持 Shadow 封装。
 */
export function attachPortalStyles(anchorElement: HTMLElement): void {
  const shadow = anchorElement.shadowRoot;
  if (!shadow) return;
  if (typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in shadow) {
    if (!sharedSheet) {
      sharedSheet = new CSSStyleSheet();
      sharedSheet.replaceSync(portalCss);
    }
    if (!shadow.adoptedStyleSheets.includes(sharedSheet)) {
      shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sharedSheet];
    }
    return;
  }
  if (!shadow.querySelector('style[data-portal-shared-css]')) {
    const style = document.createElement('style');
    style.setAttribute('data-portal-shared-css', 'true');
    style.textContent = portalCss;
    shadow.prepend(style);
  }
}
