/*************************************************************
 * hldsyv.cc 全站去广告脚本
 * 适用：Quantumult X
 * 类型：script-response-body（HTML 响应改写）
 *
 * 处理内容：
 *   1. 删除服务端渲染的横向广告条（.horizontal-banner）
 *   2. 删除弹窗广告 / 应用中心脚本（POP_AD_CACHE_MS）
 *   3. 删除所有 rel="sponsored nofollow" 推广链接
 *      （列表广告卡、下载APP、福利应用、底部菜单广告等）
 *   4. 共用 CDN 兜底：只把广告目录 /system/ 的图片换成 1x1 透明图，
 *      正文图 /image/、视频 /video/、文章数据 /article/ 不受影响
 *   5. 注入 CSS + 运行时清理，兜底动态插入的广告
 *************************************************************/

var BODY = $response.body;

if (typeof BODY !== 'string' || !/<html[\s>]/i.test(BODY)) {
  // 只处理 HTML 文档，其余资源原样放行
  $done({});
} else {
  var html = BODY;

  // 1. 删除 class 含 horizontal-banner 的整个 div（按标签深度配对）
  html = removeDivByClass(html, 'horizontal-banner');

  // 2. 删除弹窗广告脚本
  html = removeScriptContaining(html, 'POP_AD_CACHE_MS');
  html = removeScriptContaining(html, 'adspop');

  // 3. 删除所有推广/赞助链接（整段 <a>，含内部广告卡）
  html = html.replace(
    /<a\b[^>]*\brel\s*=\s*(["'])[^"']*\bsponsored\b[^"']*\1[^>]*>[\s\S]*?<\/a>/gi,
    ''
  );

  // 4. 共用 CDN 兜底：广告图和正文图都在 hkyy0833.com，这里按目录区分。
  //    广告图：/system/<yyyymm>/<32位>，正文图：/image/，视频：/video/，文章：/article/。
  //    把 /system/ 图片地址直接换成 1x1 透明图，浏览器就不会再去 CDN 拉广告图。
  var BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  html = html.replace(
    /https?:\/\/(?:[a-z0-9-]+\.)*hkyy0833\.com\/system\/[^"'\s<>&]*/gi,
    BLANK_IMG
  );
  // 兼容 JSON / HTML 实体里被转义的写法 https:\/\/...\/system\/...
  html = html.replace(
    /https?:\\\/\\\/(?:[a-z0-9-]+\.)*hkyy0833\.com\\\/system\\\/[^"'\s<>&]*/gi,
    BLANK_IMG
  );

  // 5. 注入兜底样式和运行时清理
  var shield = ''
    + '<style id="hldsyv-adblock-style">'
    + '.horizontal-banner,.post-card-ads,.adspop,'
    + '#nav-side-toolbar-download,#nav-side-toolbar-github,#foot-menu{display:none!important}'
    + '</style>'
    + '<script id="hldsyv-adblock-js">'
    + '(function(){'
    + 'if(window.__hldsyvAdblock)return;window.__hldsyvAdblock=1;'
    + 'var ADLINK=/(cloudfront\\.net|1122crcr\\.com|79093725\\.com|r3d02f1a\\.com|wtxca1ol\\.work|ysdmkni\\.cn|7w5rs\\.cn|seseai\\.com|nssy7yce3q\\.cc|guancangp\\.com|qapjmk5\\.xyz)/i;'
    + 'function drop(el){if(el&&el.parentNode)el.parentNode.removeChild(el);}'
    + 'function clean(){'
    + 'var i,els;'
    + 'els=document.querySelectorAll(".adspop,.horizontal-banner,.post-card-ads,#nav-side-toolbar-download,#nav-side-toolbar-github");'
    + 'for(i=0;i<els.length;i++){drop(els[i].closest&&els[i].closest(\'a[rel*="sponsored"]\')||els[i]);}'
    + 'els=document.querySelectorAll(\'a[rel*="sponsored"]\');'
    + 'for(i=0;i<els.length;i++){(function(a){'
    + 'if(ADLINK.test(a.href)||/Ad Click/.test(a.getAttribute("onclick")||"")){'
    + 'var art=a.closest("article");'
    + 'drop(art&&a.querySelector(".post-card-ads")?art:a);'
    + '}})(els[i]);}'
    + 'els=document.querySelectorAll("#navbar .navbar-nav>li,#nav .menu>li");'
    + 'for(i=0;i<els.length;i++){if((els[i].textContent||"").indexOf("\u7cbe\u54c1\u5e94\u7528")>-1)drop(els[i]);}'
    + '}'
    + 'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",clean);}else{clean();}'
    + 'if(window.MutationObserver){var t;new MutationObserver(function(){'
    + 'clearTimeout(t);t=setTimeout(clean,80);'
    + '}).observe(document.documentElement,{childList:true,subtree:true});}'
    + '})();'
    + '</script>';

  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, shield + '</body>');
  } else {
    html += shield;
  }

  $done({ body: html });
}

/**
 * 删除 class 中包含指定类名的整个 <div>…</div>（正确处理嵌套 div，
 * 并跳过 <script>/<style> 内容，避免被其中的 </div> 干扰）
 */
function removeDivByClass(html, cls) {
  var openRe = new RegExp(
    '<div\\b[^>]*\\bclass\\s*=\\s*(["\\\'])[^"\\\']*\\b' + cls + '\\b[^"\\\']*\\1[^>]*>',
    'ig'
  );
  var out = html;
  var m;

  while ((m = openRe.exec(out))) {
    var start = m.index;
    var i = start + m[0].length;
    var depth = 1;

    while (i < out.length && depth > 0) {
      var lt = out.indexOf('<', i);
      if (lt === -1) break;

      var lower = out.toLowerCase();
      var head = lower.slice(lt, lt + 8);
      var gt;

      // 跳过脚本/样式块
      if (head.indexOf('<script') === 0 || head.indexOf('<style') === 0) {
        var isScript = head.indexOf('<script') === 0;
        var closeTag = isScript ? '</script>' : '</style>';
        var closeAt = lower.indexOf(closeTag, lt);
        if (closeAt === -1) { i = out.length; break; }
        gt = out.indexOf('>', closeAt);
        if (gt === -1) { i = out.length; break; }
        i = gt + 1;
        continue;
      }

      if (head.indexOf('</div') === 0) {
        depth--;
      } else if (head.indexOf('<div') === 0) {
        depth++;
      }

      gt = out.indexOf('>', lt);
      if (gt === -1) { i = out.length; break; }
      i = gt + 1;
    }

    out = out.slice(0, start) + out.slice(i);
    openRe.lastIndex = start; // 从头继续，避免索引错位
  }

  return out;
}

/**
 * 删除内容中包含指定标记的全部 <script> 块
 */
function removeScriptContaining(html, marker) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, function (block) {
    return block.indexOf(marker) > -1 ? '' : block;
  });
}
