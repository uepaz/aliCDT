(function () {
  "use strict";

  // Never inject inside plugin/API iframes
  var initialPath = window.location.pathname || "";
  if (initialPath.indexOf("/api/") === 0) {
    return;
  }

  if (window.__ALI_CDT_INJECTED__) return;
  window.__ALI_CDT_INJECTED__ = true;

  var API_URL = "/api/ali-cdt/public/bindings";
  var STYLE_ID = "ali-cdt-inject-style";
  var DETAIL_INLINE_ID = "ali-cdt-detail-inline";
  var HOST_CLASS = "ali-cdt-header-host";
  var CARD_SUFFIX_CLASS = "ali-cdt-card-suffix";
  var bindingsMap = {};
  var injectEnabled = false;
  var hasFetched = false;
  var fetching = false;
  var renderTimer = null;

  function isAdminOrInternalPath(pathname) {
    var p = pathname || window.location.pathname || "";
    return (
      p.indexOf("/admin") === 0 ||
      p.indexOf("/manage") === 0 ||
      p.indexOf("/terminal") === 0 ||
      p.indexOf("/install") === 0 ||
      p.indexOf("/api/") === 0
    );
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      "." + HOST_CLASS + " {",
      "  display: flex !important;",
      "  flex-wrap: wrap;",
      "  align-items: center;",
      "  gap: 12px;",
      "}",
      ".ali-cdt-detail-inline {",
      "  display: flex;",
      "  flex-direction: column;",
      "  justify-content: center;",
      "  gap: 4px;",
      "  padding: 7px 12px;",
      "  border-radius: 8px;",
      "  border: 1px solid rgba(128, 128, 128, 0.22);",
      "  background: rgba(128, 128, 128, 0.05);",
      "  font-size: 12px;",
      "  line-height: 1.3;",
      "  font-weight: 400;",
      "  flex: 0 1 420px;",
      "  min-width: 240px;",
      "  max-width: 480px;",
      "  margin-left: 16px;",
      "  margin-right: auto;",
      "  box-sizing: border-box;",
      "}",
      "@media (max-width: 768px) {",
      "  .ali-cdt-detail-inline {",
      "    flex: 1 1 100%;",
      "    max-width: 100%;",
      "    margin-left: 0;",
      "    margin-top: 8px;",
      "  }",
      "}",
      ".ali-cdt-row {",
      "  display: flex;",
      "  align-items: center;",
      "  justify-content: space-between;",
      "  gap: 10px;",
      "  flex-wrap: wrap;",
      "}",
      ".ali-cdt-title {",
      "  display: inline-flex;",
      "  align-items: center;",
      "  gap: 5px;",
      "  font-weight: 600;",
      "}",
      ".ali-cdt-tag {",
      "  display: inline-block;",
      "  padding: 1px 6px;",
      "  border-radius: 4px;",
      "  font-size: 10px;",
      "  font-weight: 500;",
      "  background: rgba(59, 130, 246, 0.14);",
      "  color: #3b82f6;",
      "}",
      ".ali-cdt-tag.shared {",
      "  background: rgba(168, 85, 247, 0.14);",
      "  color: #9333ea;",
      "}",
      ".ali-cdt-bar {",
      "  width: 100%;",
      "  height: 4px;",
      "  border-radius: 999px;",
      "  background: rgba(128, 128, 128, 0.2);",
      "  overflow: hidden;",
      "}",
      ".ali-cdt-bar-fill {",
      "  height: 100%;",
      "  border-radius: 999px;",
      "  background: #10b981;",
      "  transition: width 0.25s ease;",
      "}",
      ".ali-cdt-bar-fill.warn { background: #f59e0b; }",
      ".ali-cdt-bar-fill.danger { background: #ef4444; }",
      ".ali-cdt-meta {",
      "  font-size: 11px;",
      "  opacity: 0.72;",
      "  display: flex;",
      "  flex-wrap: wrap;",
      "  gap: 10px;",
      "}",
      "." + CARD_SUFFIX_CLASS + " {",
      "  color: inherit;",
      "  font-weight: inherit;",
      "  opacity: 0.85;",
      "}"
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function barLevel(percent, alertPercent) {
    if (percent >= alertPercent) return "danger";
    if (percent >= Math.max(60, alertPercent - 15)) return "warn";
    return "";
  }

  function formatBytesCompact(bytes) {
    var b = Number(bytes || 0);
    if (!isFinite(b) || b <= 0) return "0 B";
    var units = ["B", "KB", "MB", "GB", "TB"];
    var idx = 0;
    while (b >= 1024 && idx < units.length - 1) {
      b /= 1024;
      idx++;
    }
    return b.toFixed(idx >= 2 ? 2 : 0) + " " + units[idx];
  }

  function formatUsageText(info) {
    var usedText =
      typeof info.usedBytes === "number" && info.usedBytes > 0 && info.usedBytes < 1024 * 1024 * 1024
        ? formatBytesCompact(info.usedBytes)
        : Number(info.usedGb || 0).toFixed(2) + " GB";
    if (info.limitGb > 0) {
      return (
        usedText +
        " / " +
        Number(info.limitGb).toFixed(0) +
        " GB (" +
        Number(info.percent || 0).toFixed(1) +
        "%)"
      );
    }
    return usedText;
  }

  function extractUuidFromPath(pathname) {
    if (!pathname) return "";
    var m = pathname.match(/\/(?:server|instance)\/([a-zA-Z0-9_-]{8,64})(?:[/?#]|$)/);
    return m ? m[1] : "";
  }

  function buildInlineHtml(info) {
    var width = info.limitGb > 0 ? Math.min(100, Math.max(0, Number(info.percent || 0))) : 0;
    var level = barLevel(Number(info.percent || 0), Number(info.alertPercent || 90));
    var poolText = info.poolLabel || (info.trafficClass === "china" ? "中国内地" : "中国香港及海外");
    var sharedBadge = info.sharedPool
      ? '<span class="ali-cdt-tag shared">账号共享 (' + escapeHtml(info.sharedCount) + ")</span>"
      : "";
    var barHtml =
      info.limitGb > 0
        ? '<div class="ali-cdt-bar"><div class="ali-cdt-bar-fill ' +
          level +
          '" style="width:' +
          width +
          '%"></div></div>'
        : "";
    var updated = info.updatedAt ? new Date(info.updatedAt).toLocaleString() : "-";
    return (
      '<div class="ali-cdt-row">' +
      '<span class="ali-cdt-title"><span>CDT</span><span class="ali-cdt-tag">' +
      escapeHtml(poolText) +
      "</span>" +
      sharedBadge +
      "</span>" +
      "<span>" +
      escapeHtml(formatUsageText(info)) +
      "</span>" +
      "</div>" +
      barHtml +
      '<div class="ali-cdt-meta">' +
      "<span>账单月: " +
      escapeHtml(info.billingMonth || "-") +
      "</span>" +
      "<span>ECS: " +
      escapeHtml(info.status || "Unknown") +
      "</span>" +
      "<span>更新: " +
      escapeHtml(updated) +
      "</span>" +
      "</div>"
    );
  }

  function removeCardSuffixes(keepSet) {
    var existing = document.querySelectorAll("." + CARD_SUFFIX_CLASS);
    for (var i = 0; i < existing.length; i++) {
      var node = existing[i];
      if (!keepSet || !node.parentElement || keepSet.indexOf(node.parentElement) === -1) {
        if (node.parentNode) node.parentNode.removeChild(node);
      }
    }
  }

  function removeDetailUI() {
    var el = document.getElementById(DETAIL_INLINE_ID);
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
    var hosts = document.querySelectorAll("." + HOST_CLASS);
    for (var i = 0; i < hosts.length; i++) {
      hosts[i].classList.remove(HOST_CLASS);
    }
  }

  function removeInjectedUI() {
    removeDetailUI();
    removeCardSuffixes(null);
  }

  function getBaseLabelText(el) {
    if (!el) return "";
    var text = "";
    for (var i = 0; i < el.childNodes.length; i++) {
      var node = el.childNodes[i];
      if (node.nodeType === 3) {
        text += node.nodeValue || "";
      } else if (node.nodeType === 1) {
        if (node.classList && node.classList.contains(CARD_SUFFIX_CLASS)) continue;
        var tag = (node.tagName || "").toUpperCase();
        if (tag === "SVG" || tag === "STYLE" || tag === "SCRIPT") continue;
        text += getBaseLabelText(node);
      }
    }
    return text.trim();
  }

  function isTrafficLabelText(text) {
    if (!text) return false;
    var t = text.trim();
    if (t === "流量" || t === "流量阈值" || t === "流量:" || t === "流量：") return true;
    var lower = t.toLowerCase();
    return lower === "traffic" || lower === "traffic:" || lower === "traffic limit";
  }

  function isCpuLabelText(text) {
    if (!text) return false;
    var lower = text.trim().toLowerCase();
    return lower === "cpu" || lower === "cpu:" || lower === "cpu：";
  }

  function findInnermostMatchingElements(container, predicate) {
    var result = [];
    if (!container) return result;
    var nodes = container.querySelectorAll("span, div, p, dt, th, label, strong, b, small");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el || el.classList.contains(CARD_SUFFIX_CLASS)) continue;
      if (el.id === DETAIL_INLINE_ID || (el.closest && el.closest("#" + DETAIL_INLINE_ID))) continue;
      var text = getBaseLabelText(el);
      if (!predicate(text)) continue;
      var childMatches = false;
      for (var c = 0; c < el.children.length; c++) {
        var ch = el.children[c];
        if (ch.classList && ch.classList.contains(CARD_SUFFIX_CLASS)) continue;
        if (predicate(getBaseLabelText(ch))) {
          childMatches = true;
          break;
        }
      }
      if (!childMatches) {
        result.push(el);
      }
    }
    return result;
  }

  function countDistinctNodeLinks(container) {
    if (!container) return 0;
    var links = container.querySelectorAll("a[href]");
    var seen = {};
    var count = 0;
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute("href") || "";
      var u = extractUuidFromPath(href);
      if (u && !seen[u]) {
        seen[u] = true;
        count++;
      }
    }
    return count;
  }

  function findCardTrafficLabelFromStart(startEl, root) {
    var cur = startEl;
    var hops = 0;
    while (
      cur &&
      cur !== root &&
      cur !== document.body &&
      cur !== document.documentElement &&
      hops < 8
    ) {
      hops++;
      if (countDistinctNodeLinks(cur) > 1) return null;
      var cpus = findInnermostMatchingElements(cur, isCpuLabelText);
      if (cpus.length > 1) return null;
      var labels = findInnermostMatchingElements(cur, isTrafficLabelText);
      if (labels.length > 1) return null;
      if (labels.length === 1) return labels[0];
      cur = cur.parentElement;
    }
    return null;
  }

  function renderCardSuffixes() {
    // Only decorate cards on list/home views, not on detail pages
    if (extractUuidFromPath(window.location.pathname || "")) {
      removeCardSuffixes(null);
      return;
    }

    var uuids = Object.keys(bindingsMap || {});
    var activeBindings = [];
    for (var i = 0; i < uuids.length; i++) {
      var info = bindingsMap[uuids[i]];
      if (info && Number(info.limitBytes || 0) > 0) {
        activeBindings.push({ uuid: uuids[i], info: info });
      }
    }
    if (activeBindings.length === 0) {
      removeCardSuffixes(null);
      return;
    }

    var root = document.querySelector("main") || document.getElementById("root") || document.body;
    if (!root) return;

    // Index links by extracted UUID for fast exact matching
    var linksByUuid = {};
    var allLinks = root.querySelectorAll("a[href]");
    for (var l = 0; l < allLinks.length; l++) {
      var a = allLinks[l];
      var u = extractUuidFromPath(a.getAttribute("href") || "");
      if (u) {
        if (!linksByUuid[u]) linksByUuid[u] = [];
        linksByUuid[u].push(a);
      }
    }

    var activeLabels = [];
    var nameCandidates = null;

    for (var b = 0; b < activeBindings.length; b++) {
      var entry = activeBindings[b];
      var foundForBinding = false;

      // Strategy A: exact link / data-uuid match
      var anchors = (linksByUuid[entry.uuid] || []).slice();
      var attrNodes = root.querySelectorAll(
        '[data-uuid="' + entry.uuid + '"], [data-client-uuid="' + entry.uuid + '"]'
      );
      for (var k = 0; k < attrNodes.length; k++) {
        anchors.push(attrNodes[k]);
      }

      for (var aIdx = 0; aIdx < anchors.length; aIdx++) {
        var lbl = findCardTrafficLabelFromStart(anchors[aIdx], root);
        if (lbl) {
          if (activeLabels.indexOf(lbl) === -1) activeLabels.push(lbl);
          foundForBinding = true;
        }
      }

      // Strategy B: match by node display name (for themes using onClick cards without <a>)
      var clientName = String((entry.info && entry.info.clientName) || "").trim();
      if (!foundForBinding && clientName) {
        if (!nameCandidates) {
          nameCandidates = root.querySelectorAll("h1, h2, h3, h4, span, div, p, a, strong");
        }
        for (var n = 0; n < nameCandidates.length; n++) {
          var el = nameCandidates[n];
          if (!el || isInsideTopNav(el)) continue;
          if (el.id === DETAIL_INLINE_ID || (el.closest && el.closest("#" + DETAIL_INLINE_ID))) continue;
          if (getBaseLabelText(el) !== clientName) continue;
          var childSame = false;
          for (var c = 0; c < el.children.length; c++) {
            if (getBaseLabelText(el.children[c]) === clientName) {
              childSame = true;
              break;
            }
          }
          if (childSame) continue;
          var rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          var lblByName = findCardTrafficLabelFromStart(el, root);
          if (lblByName && activeLabels.indexOf(lblByName) === -1) {
            activeLabels.push(lblByName);
          }
        }
      }
    }

    for (var s = 0; s < activeLabels.length; s++) {
      var targetLabel = activeLabels[s];
      if (!targetLabel.querySelector("." + CARD_SUFFIX_CLASS)) {
        var suffix = document.createElement("span");
        suffix.className = CARD_SUFFIX_CLASS;
        suffix.textContent = "/CDT";
        targetLabel.appendChild(suffix);
      }
    }

    removeCardSuffixes(activeLabels);
  }

  function isInsideTopNav(el) {
    var cur = el;
    while (cur && cur !== document.body) {
      var tag = cur.tagName;
      if (tag === "NAV" || tag === "HEADER") {
        // Distinguish site navbar from an instance header inside <main>
        if (!cur.closest || !cur.closest("main")) return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function findTitleElement(root, clientName) {
    var targetName = String(clientName || "").trim();
    var candidates = root.querySelectorAll("h1, h2, h3, span, div, p");
    var matchedByName = null;
    var firstHeading = null;

    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (!el || el.id === DETAIL_INLINE_ID || (el.closest && el.closest("#" + DETAIL_INLINE_ID))) {
        continue;
      }
      if (isInsideTopNav(el)) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.height > 90 || rect.top > 380) {
        continue;
      }

      if (targetName) {
        var text = (el.textContent || "").trim();
        if (text === targetName) {
          // Prefer innermost element whose text equals clientName
          var childHasSame = false;
          for (var c = 0; c < el.children.length; c++) {
            if ((el.children[c].textContent || "").trim() === targetName) {
              childHasSame = true;
              break;
            }
          }
          if (!childHasSame) {
            matchedByName = el;
            break;
          }
        }
      }

      if (!firstHeading && (el.tagName === "H1" || el.tagName === "H2")) {
        var hText = (el.textContent || "").trim();
        if (hText.length > 0 && hText.length < 120) {
          firstHeading = el;
        }
      }
    }

    return matchedByName || firstHeading;
  }

  /**
   * Locate the detail page header bar/card and the direct child representing the
   * title block so we can insert our CDT widget directly after it on the same row.
   */
  function findDetailHeaderPlacement(info) {
    // 1. Komari 1.6.x default theme
    var kmTitle = document.querySelector(".km-instance-title");
    if (kmTitle) {
      return { host: kmTitle, afterChild: null, ensureFlex: false };
    }

    // 2. Third-party themes: locate the compact top header card containing the node title
    var root = document.querySelector("main") || document.getElementById("root") || document.body;
    if (!root) return null;

    var titleEl = findTitleElement(root, info && info.clientName);
    if (!titleEl) return null;

    var headerCard = null;
    var cur = titleEl.parentElement;
    var hops = 0;
    while (cur && cur !== root && cur !== document.body && cur !== document.documentElement && hops < 7) {
      hops++;
      var rect = cur.getBoundingClientRect();
      if (
        rect.width >= 320 &&
        rect.height >= 40 &&
        rect.height <= 180 &&
        !cur.querySelector("canvas, .recharts-wrapper, table")
      ) {
        headerCard = cur;
      } else if (rect.height > 200) {
        break;
      }
      cur = cur.parentElement;
    }

    if (!headerCard) return null;

    var targetHost = headerCard;
    var cs = window.getComputedStyle(headerCard);
    var isFlexRow =
      (cs.display === "flex" || cs.display === "inline-flex") &&
      (cs.flexDirection === "row" || cs.flexDirection === "row-reverse");

    // If headerCard wraps a single full-width flex row, place inside that row
    if (!isFlexRow && headerCard.children.length === 1) {
      var onlyChild = headerCard.firstElementChild;
      if (onlyChild && onlyChild.id !== DETAIL_INLINE_ID) {
        var ics = window.getComputedStyle(onlyChild);
        if (
          (ics.display === "flex" || ics.display === "inline-flex") &&
          (ics.flexDirection === "row" || ics.flexDirection === "row-reverse")
        ) {
          targetHost = onlyChild;
          isFlexRow = true;
        }
      }
    }

    // Find the direct child of targetHost that contains titleEl
    var afterChild = null;
    for (var j = 0; j < targetHost.children.length; j++) {
      var child = targetHost.children[j];
      if (child.id === DETAIL_INLINE_ID) continue;
      if (child === titleEl || child.contains(titleEl)) {
        afterChild = child;
        break;
      }
    }

    return {
      host: targetHost,
      afterChild: afterChild,
      ensureFlex: !isFlexRow,
    };
  }

  function renderDetailInline() {
    var uuid = extractUuidFromPath(window.location.pathname || "");
    if (!uuid || !bindingsMap[uuid]) {
      removeDetailUI();
      return;
    }

    var info = bindingsMap[uuid];
    var placement = findDetailHeaderPlacement(info);
    if (!placement || !placement.host) {
      // Wait for SPA header card to mount rather than placing above the page
      return;
    }

    if (placement.ensureFlex) {
      placement.host.classList.add(HOST_CLASS);
    }

    var el = document.getElementById(DETAIL_INLINE_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = DETAIL_INLINE_ID;
      el.className = "ali-cdt-detail-inline";
    }

    // Place directly after the title block inside the header card
    if (placement.afterChild && placement.afterChild.parentNode === placement.host) {
      if (el.parentNode !== placement.host || el.previousSibling !== placement.afterChild) {
        if (placement.afterChild.nextSibling) {
          placement.host.insertBefore(el, placement.afterChild.nextSibling);
        } else {
          placement.host.appendChild(el);
        }
      }
    } else if (el.parentNode !== placement.host) {
      placement.host.appendChild(el);
    }

    var html = buildInlineHtml(info);
    if (el.innerHTML !== html) {
      el.innerHTML = html;
    }
  }

  function renderAll() {
    if (isAdminOrInternalPath()) {
      removeInjectedUI();
      return;
    }
    if (!hasFetched && !fetching) {
      fetchBindings();
      return;
    }
    if (!injectEnabled) {
      removeInjectedUI();
      return;
    }
    ensureStyles();
    renderDetailInline();
    renderCardSuffixes();
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(function () {
      renderTimer = null;
      renderAll();
    }, 120);
  }

  function fetchBindings() {
    if (isAdminOrInternalPath() || fetching) return;
    fetching = true;
    fetch(API_URL, { credentials: "same-origin" })
      .then(function (r) {
        if (!r.ok) return null;
        return r.json();
      })
      .then(function (payload) {
        hasFetched = true;
        if (!payload || !payload.ok) return;
        injectEnabled = payload.enabled !== false;
        bindingsMap = payload.bindings || {};
        renderAll();
      })
      .catch(function () {})
      .finally(function () {
        fetching = false;
      });
  }

  function onRouteChange() {
    if (!isAdminOrInternalPath()) {
      fetchBindings();
    }
    scheduleRender();
  }

  // Observe SPA route transitions & dynamic DOM updates
  var origPush = history.pushState;
  if (typeof origPush === "function") {
    history.pushState = function () {
      var res = origPush.apply(this, arguments);
      onRouteChange();
      return res;
    };
  }
  var origReplace = history.replaceState;
  if (typeof origReplace === "function") {
    history.replaceState = function () {
      var res = origReplace.apply(this, arguments);
      onRouteChange();
      return res;
    };
  }
  window.addEventListener("popstate", onRouteChange);

  function startObserver() {
    if (!document.body) return;
    var observer = new MutationObserver(scheduleRender);
    observer.observe(document.body, { childList: true, subtree: true });
    renderAll();
  }

  if (document.body) {
    startObserver();
  } else {
    window.addEventListener("DOMContentLoaded", startObserver);
  }

  setInterval(function () {
    if (!isAdminOrInternalPath()) {
      fetchBindings();
    }
  }, 60000);
})();
