/*
 * Custom dropdown popup for native <select> elements.
 * The closed field stays the native (already styled) <select>, so values,
 * form.reset(), programmatic .value assignment and FormData keep working.
 * Only the browser's native option popup is replaced by a styled menu.
 * Touch devices keep the native picker.
 */
(function () {
  "use strict";

  var CHECK_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

  var openState = null; // { select, menu, items, active }
  var lastPointerType = "mouse";

  function isEnhanceable(el) {
    return el && el.tagName === "SELECT" && !el.multiple && !(el.size > 1) && !el.hasAttribute("data-native");
  }

  function closeMenu(restoreFocus) {
    if (!openState) return;
    var st = openState;
    openState = null;
    st.select.classList.remove("cselect-open");
    st.select.removeAttribute("aria-expanded");
    st.menu.classList.remove("cselect-menu-in");
    var menu = st.menu;
    setTimeout(function () {
      if (menu.parentNode) menu.parentNode.removeChild(menu);
    }, 120);
    if (restoreFocus) {
      try {
        st.select.focus({ preventScroll: true });
      } catch (_) {
        st.select.focus();
      }
    }
  }

  function setActive(idx, scroll, dir) {
    if (!openState) return;
    var items = openState.items;
    var n = items.length;
    if (n === 0) return;
    var step = dir === -1 ? -1 : 1;
    var i = ((idx % n) + n) % n;
    for (var guard = 0; guard < n && items[i].disabled; guard++) {
      i = (i + step + n) % n;
    }
    if (openState.active >= 0 && items[openState.active]) {
      items[openState.active].el.classList.remove("is-active");
    }
    openState.active = i;
    items[i].el.classList.add("is-active");
    if (scroll) items[i].el.scrollIntoView({ block: "nearest" });
  }

  function choose(idx) {
    if (!openState) return;
    var item = openState.items[idx];
    if (!item || item.disabled) return;
    var select = openState.select;
    var changed = select.selectedIndex !== item.index;
    select.selectedIndex = item.index;
    closeMenu(true);
    if (changed) {
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function positionMenu(select, menu) {
    var rect = select.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var width = Math.max(rect.width, 160);
    menu.style.minWidth = width + "px";
    menu.style.maxWidth = Math.max(width, Math.min(420, vw - 16)) + "px";
    var left = Math.min(rect.left, vw - menu.offsetWidth - 8);
    menu.style.left = Math.max(8, left) + "px";

    var spaceBelow = vh - rect.bottom - 8;
    var spaceAbove = rect.top - 8;
    var desired = Math.min(menu.scrollHeight, 300);
    if (spaceBelow < desired && spaceAbove > spaceBelow) {
      var h = Math.min(desired, spaceAbove - 6);
      menu.style.maxHeight = h + "px";
      menu.style.top = rect.top - 6 - Math.min(menu.scrollHeight, h) + "px";
      menu.classList.add("cselect-menu-up");
    } else {
      menu.style.maxHeight = Math.max(120, Math.min(300, spaceBelow - 6)) + "px";
      menu.style.top = rect.bottom + 6 + "px";
      menu.classList.remove("cselect-menu-up");
    }
  }

  function openMenu(select) {
    if (openState && openState.select === select) {
      closeMenu(true);
      return;
    }
    closeMenu(false);
    if (select.disabled) return;

    var menu = document.createElement("div");
    menu.className = "cselect-menu";
    menu.setAttribute("role", "listbox");
    var items = [];
    var opts = select.options;
    for (var i = 0; i < opts.length; i++) {
      var opt = opts[i];
      if (opt.hidden) continue;
      var el = document.createElement("div");
      el.className = "cselect-option";
      el.setAttribute("role", "option");
      if (opt.disabled) el.classList.add("is-disabled");
      if (i === select.selectedIndex) {
        el.classList.add("is-selected");
        el.setAttribute("aria-selected", "true");
      }
      var label = document.createElement("span");
      label.className = "cselect-label";
      label.textContent = opt.textContent;
      el.appendChild(label);
      var check = document.createElement("span");
      check.className = "cselect-check";
      check.innerHTML = CHECK_SVG;
      el.appendChild(check);
      (function (itemIdx) {
        el.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
        });
        el.addEventListener("click", function () {
          choose(itemIdx);
        });
        el.addEventListener("mousemove", function () {
          if (openState && openState.active !== itemIdx) setActive(itemIdx, false);
        });
      })(items.length);
      menu.appendChild(el);
      items.push({ el: el, index: i, disabled: opt.disabled });
    }
    if (items.length === 0) {
      var empty = document.createElement("div");
      empty.className = "cselect-empty";
      empty.textContent = "暂无可选项";
      menu.appendChild(empty);
    }

    document.body.appendChild(menu);
    openState = { select: select, menu: menu, items: items, active: -1 };
    select.classList.add("cselect-open");
    select.setAttribute("aria-expanded", "true");
    positionMenu(select, menu);

    var selIdx = 0;
    for (var k = 0; k < items.length; k++) {
      if (items[k].index === select.selectedIndex) {
        selIdx = k;
        break;
      }
    }
    if (items.length > 0) setActive(selIdx, true);
    requestAnimationFrame(function () {
      menu.classList.add("cselect-menu-in");
    });
  }

  document.addEventListener(
    "pointerdown",
    function (ev) {
      lastPointerType = ev.pointerType || "mouse";
    },
    true
  );

  document.addEventListener(
    "mousedown",
    function (ev) {
      var target = ev.target;
      if (openState && openState.menu.contains(target)) return;
      if (isEnhanceable(target) && lastPointerType !== "touch" && ev.button === 0) {
        ev.preventDefault();
        try {
          target.focus({ preventScroll: true });
        } catch (_) {
          target.focus();
        }
        openMenu(target);
        return;
      }
      if (openState) closeMenu(false);
    },
    true
  );

  document.addEventListener(
    "keydown",
    function (ev) {
      var target = ev.target;
      if (openState) {
        var key = ev.key;
        if (key === "ArrowDown" || key === "ArrowUp") {
          ev.preventDefault();
          var d = key === "ArrowDown" ? 1 : -1;
          setActive(openState.active + d, true, d);
        } else if (key === "Home" || key === "End") {
          ev.preventDefault();
          setActive(key === "Home" ? 0 : openState.items.length - 1, true, key === "Home" ? 1 : -1);
        } else if (key === "Enter" || key === " ") {
          ev.preventDefault();
          choose(openState.active);
        } else if (key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closeMenu(true);
        } else if (key === "Tab") {
          closeMenu(false);
        }
        return;
      }
      if (!isEnhanceable(target)) return;
      if (ev.key === "Enter" || ev.key === " " || ev.key === "F4" || (ev.altKey && ev.key === "ArrowDown")) {
        ev.preventDefault();
        openMenu(target);
      }
    },
    true
  );

  window.addEventListener(
    "scroll",
    function (ev) {
      if (openState && !(ev.target && ev.target.nodeType === 1 && openState.menu.contains(ev.target))) {
        closeMenu(false);
      }
    },
    true
  );
  window.addEventListener("resize", function () {
    closeMenu(false);
  });
  window.addEventListener("blur", function () {
    closeMenu(false);
  });
})();

(function () {
  "use strict";

  var API = "/api/ali-cdt/admin";
  var state = {
    overview: null,
    config: null,
    activeTab: "instances",
    discoverAccountId: "",
    discoverSeq: 0,
    discovered: [],
  };

  // Sync dark/light theme with parent Komari admin iframe if accessible
  function syncThemeWithParent() {
    try {
      var parentHtml = window.parent && window.parent.document && window.parent.document.documentElement;
      if (!parentHtml) return;
      if (parentHtml.classList.contains("dark") || parentHtml.getAttribute("data-theme") === "dark") {
        document.documentElement.classList.add("dark");
        document.documentElement.classList.remove("light");
      } else if (parentHtml.classList.contains("light") || parentHtml.getAttribute("data-theme") === "light") {
        document.documentElement.classList.add("light");
        document.documentElement.classList.remove("dark");
      }
    } catch (_) {}
  }

  function esc(val) {
    return String(val === undefined || val === null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function toast(message, type) {
    var box = document.getElementById("toast-container");
    var el = document.createElement("div");
    el.className = "toast " + (type || "");
    el.textContent = message;
    box.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3600);
  }

  function formatTime(iso) {
    if (!iso) return "尚未刷新";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString();
  }

  async function apiFetch(path, options) {
    var resp = await fetch(API + path, Object.assign({ credentials: "same-origin" }, options || {}));
    var data = null;
    try {
      data = await resp.json();
    } catch (_) {
      throw new Error("服务器返回异常 (HTTP " + resp.status + ")");
    }
    if (!resp.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || "请求失败 (HTTP " + resp.status + ")");
    }
    return data;
  }

  async function loadOverview() {
    var banner = document.getElementById("error-banner");
    try {
      var res = await apiFetch("/overview");
      state.overview = res.data;
      state.config = res.config || {};
      banner.classList.add("hidden");
      renderAll();
    } catch (err) {
      banner.textContent = "加载失败: " + err.message;
      banner.classList.remove("hidden");
    }
  }

  function renderAll() {
    if (!state.overview) return;
    renderSummary();
    renderPools();
    renderInstances();
    renderAccounts();
    renderHistorySelect();
    renderLogs();
    renderSettings();
  }

  function renderSummary() {
    var s = state.overview.summary;
    document.getElementById("kpi-total-gb").textContent = s.totalUsedGb.toFixed(2) + " GB";
    document.getElementById("kpi-total-sub").textContent =
      s.poolCount + " 个独立流量池" + (s.totalLimitGb > 0 ? " · 合计上限 " + s.totalLimitGb.toFixed(0) + " GB" : "");
    document.getElementById("kpi-china-gb").textContent = s.chinaUsedGb.toFixed(2) + " GB";
    document.getElementById("kpi-intl-gb").textContent = s.internationalUsedGb.toFixed(2) + " GB";
    document.getElementById("kpi-instances").textContent = s.instanceCount + " 台 / " + s.boundCount + " 已绑";
    document.getElementById("kpi-instances-sub").textContent =
      "运行中 " + s.runningCount + " 台 · 账号 " + s.accountCount + " 个";
  }

  function renderSettings() {
    var form = document.getElementById("form-settings");
    if (!form || !state.config) return;
    var cfg = state.config;
    form.elements.history_retention_days.value = cfg.history_retention_days || 35;
    form.elements.enable_alert_notification.checked = cfg.enable_alert_notification !== false;
    form.elements.default_alert_percent.value = cfg.default_alert_percent || 90;
    form.elements.enable_frontend_inject.checked = cfg.enable_frontend_inject !== false;
    form.elements.threshold_action.value = cfg.threshold_action === "stop_notify" ? "stop_notify" : "notify";
    form.elements.stop_mode.value = cfg.stop_mode === "StopCharging" ? "StopCharging" : "KeepCharging";
    form.elements.enable_billing.checked = cfg.enable_billing === true;
  }

  function stopModeLabel(mode) {
    return mode === "StopCharging" ? "节省停机" : "普通停机";
  }

  function breakerBadges(inst) {
    var html = "";
    if (inst.effectiveAction === "stop_notify") {
      html += '<span class="badge badge-amber">超阈值自动' + esc(stopModeLabel(inst.effectiveStopMode)) + "</span>";
    }
    var b = inst.breakerStop;
    if (b && b.ok) {
      html += '<span class="badge badge-red" title="' + esc(formatTime(b.at)) + '">已熔断停机</span>';
    } else if (b && b.error) {
      html += '<span class="badge badge-red" title="' + esc(b.error) + '">熔断停机失败</span>';
    }
    return html;
  }

  function formatMoney(value, currency) {
    if (value === null || value === undefined || !isFinite(Number(value))) return "-";
    var symbol = currency === "USD" ? "$" : currency === "CNY" ? "¥" : "";
    return symbol + Number(value).toFixed(2) + (symbol ? "" : currency ? " " + currency : "");
  }

  function billingCell(acc) {
    var b = acc.billing;
    if (!b) return '<span class="muted">待查询</span>';
    var noData =
      (b.balance === null || b.balance === undefined) &&
      (b.monthCost === null || b.monthCost === undefined);
    if (b.error && noData) {
      return (
        '<span style="color:var(--danger);" title="' + esc(b.error) + '">' +
        (b.authError ? "无费用中心权限" : "查询失败") +
        "</span>" +
        (b.authError ? '<div class="muted">需授予 AliyunBSSReadOnlyAccess</div>' : "")
      );
    }
    var html =
      "余额 " + esc(formatMoney(b.balance, b.currency)) +
      '<div class="muted">本月 ' + esc(formatMoney(b.monthCost, b.currency)) + "</div>";
    if (b.error) {
      html += '<div class="muted" style="color:var(--danger);" title="' + esc(b.error) + '">查询失败</div>';
    }
    return html;
  }

  function progressLevel(percent, threshold) {
    if (percent >= threshold) return "danger";
    if (percent >= Math.max(60, threshold - 15)) return "warn";
    return "";
  }

  function renderPools() {
    var pools = state.overview.pools || [];
    var wrap = document.getElementById("pools-container");
    if (pools.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state">暂无 CDT 流量池。请先在「阿里云账号」中添加账号并导入 ECS 实例。</div>';
      return;
    }
    wrap.innerHTML = pools
      .map(function (p) {
        var width = p.limitGb > 0 ? Math.min(100, Math.max(0, p.percent)) : 0;
        var level = progressLevel(p.percent, (state.config && state.config.default_alert_percent) || 90);
        return (
          '<div class="pool-card">' +
          '<div class="card-head">' +
          '<div><div class="card-title">' +
          esc(p.accountName) +
          '</div><div class="badges">' +
          '<span class="badge badge-blue">' +
          esc(p.poolLabel) +
          "</span>" +
          (p.sharedPool
            ? '<span class="badge badge-purple">账号共享 · ' + esc(p.instanceCount) + " 台</span>"
            : '<span class="badge">' + esc(p.instanceCount) + " 台实例</span>") +
          '<span class="badge">' +
          esc(p.billingMonth) +
          "</span>" +
          "</div></div>" +
          '<button class="btn btn-sm" data-view-history="' +
          esc(p.poolKey) +
          '">趋势图</button>' +
          "</div>" +
          '<div class="progress-row"><span>' +
          p.usedGb.toFixed(2) +
          " GB" +
          (p.limitGb > 0 ? " / " + p.limitGb.toFixed(0) + " GB" : "") +
          "</span><span>" +
          (p.limitGb > 0 ? p.percent.toFixed(1) + "%" : "-") +
          "</span></div>" +
          '<div class="progress-bar"><div class="progress-fill ' +
          level +
          '" style="width:' +
          width +
          '%"></div></div>' +
          (p.error
            ? '<div class="muted" style="color:var(--danger);margin-top:6px;">错误: ' + esc(p.error) + "</div>"
            : '<div class="muted" style="margin-top:6px;">更新: ' + esc(formatTime(p.updatedAt)) + "</div>") +
          "</div>"
        );
      })
      .join("");
  }

  function statusBadge(status) {
    if (status === "Running") return '<span class="badge badge-green">Running</span>';
    if (status === "Stopped") return '<span class="badge badge-red">Stopped</span>';
    if (status === "Starting" || status === "Stopping") return '<span class="badge badge-amber">' + esc(status) + "</span>";
    return '<span class="badge">' + esc(status || "Unknown") + "</span>";
  }

  function renderInstances() {
    var list = state.overview.instances || [];
    var wrap = document.getElementById("instances-container");
    if (list.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state">尚未添加 ECS 实例。可在「阿里云账号」一键扫描导入，或点击右上角「手动添加实例」。</div>';
      return;
    }

    wrap.innerHTML = list
      .map(function (inst) {
        var width = inst.limitGb > 0 ? Math.min(100, Math.max(0, inst.percent)) : 0;
        var level = progressLevel(inst.percent, inst.alertPercent || 90);
        var suggestHtml = "";
        if (!inst.komariClientUuid && inst.suggestedClientUuid) {
          suggestHtml =
            '<div class="suggest-box">' +
            "<span>按 " +
            esc(inst.suggestedMatchType.toUpperCase()) +
            " 匹配到节点: <strong>" +
            esc(inst.suggestedClientName) +
            "</strong></span>" +
            '<button class="btn btn-primary btn-sm" data-bind-inst="' +
            esc(inst.id) +
            '" data-bind-uuid="' +
            esc(inst.suggestedClientUuid) +
            '">一键绑定</button>' +
            "</div>";
        }
        return (
          '<div class="instance-card">' +
          '<div class="card-head">' +
          '<div><div class="card-title">' +
          esc(inst.name) +
          '</div><div class="muted">' +
          esc(inst.accountName) +
          " · " +
          esc(inst.regionId) +
          " · " +
          esc(inst.instanceId) +
          "</div></div>" +
          statusBadge(inst.status) +
          "</div>" +
          '<div class="badges">' +
          (inst.usesCdt
            ? '<span class="badge badge-blue">' + esc(inst.poolLabel) + "</span>"
            : '<span class="badge">固定带宽</span>') +
          (inst.sharedPool
            ? '<span class="badge badge-purple">账号共享 (' + esc(inst.sharedCount) + " 台)</span>"
            : "") +
          (inst.komariClientUuid
            ? '<span class="badge badge-green">Komari: ' + esc(inst.komariClientName || inst.komariClientUuid) + "</span>"
            : '<span class="badge">未绑定 Komari 节点</span>') +
          (inst.isOverThreshold ? '<span class="badge badge-red">已达阈值</span>' : "") +
          (inst.usesCdt ? breakerBadges(inst) : "") +
          "</div>" +
          (inst.usesCdt
            ? '<div class="progress-row"><span>CDT: ' +
              inst.usedGb.toFixed(2) +
              " GB" +
              (inst.limitGb > 0 ? " / " + inst.limitGb.toFixed(0) + " GB" : "") +
              "</span><span>" +
              (inst.limitGb > 0 ? inst.percent.toFixed(1) + "%" : "-") +
              "</span></div>" +
              '<div class="progress-bar"><div class="progress-fill ' +
              level +
              '" style="width:' +
              width +
              '%"></div></div>'
            : "") +
          '<div class="kv-list">' +
          "<span>公网 IPv4</span><strong>" +
          esc(inst.publicIp || "-") +
          "</strong>" +
          "<span>公网 IPv6</span><strong>" +
          esc(inst.publicIpv6 || "-") +
          "</strong>" +
          "<span>上次检查</span><strong>" +
          esc(formatTime(inst.lastCheckedAt)) +
          "</strong>" +
          "</div>" +
          suggestHtml +
          (inst.lastError
            ? '<div class="muted" style="color:var(--danger);margin-top:6px;">错误: ' + esc(inst.lastError) + "</div>"
            : "") +
          '<div class="card-actions">' +
          '<button class="btn btn-sm" data-refresh-inst="' +
          esc(inst.id) +
          '">刷新</button>' +
          (inst.usesCdt
            ? '<button class="btn btn-sm" data-view-history="' + esc(inst.poolKey) + '">历史趋势</button>'
            : "") +
          '<button class="btn btn-sm" data-edit-inst="' +
          esc(inst.id) +
          '">编辑 / 绑定</button>' +
          '<button class="btn btn-sm btn-danger" data-delete-inst="' +
          esc(inst.id) +
          '">删除</button>' +
          "</div>" +
          "</div>"
        );
      })
      .join("");
  }

  function renderAccounts() {
    var list = state.overview.accounts || [];
    var wrap = document.getElementById("accounts-container");
    if (list.length === 0) {
      wrap.innerHTML = '<div class="empty-state">还没有阿里云账号，请点击「新增阿里云账号」。</div>';
      return;
    }
    var showBilling = Boolean(state.config && state.config.enable_billing);
    var rows = list
      .map(function (acc) {
        return (
          "<tr>" +
          "<td><strong>" +
          esc(acc.name) +
          "</strong>" +
          (acc.remark ? '<div class="muted">' + esc(acc.remark) + "</div>" : "") +
          "</td>" +
          "<td><code>" +
          esc(acc.accessKeyIdMasked) +
          "</code></td>" +
          "<td>" +
          (acc.siteType === "international" ? "国际站" : "中国站") +
          "</td>" +
          "<td>" +
          acc.chinaUsedGb.toFixed(2) +
          " GB / " +
          acc.internationalUsedGb.toFixed(2) +
          " GB</td>" +
          "<td>" +
          esc(acc.instanceCount) +
          " 台</td>" +
          (showBilling ? "<td>" + billingCell(acc) + "</td>" : "") +
          '<td><div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '<button class="btn btn-primary btn-sm" data-discover-acc="' +
          esc(acc.id) +
          '">扫描 ECS</button>' +
          '<button class="btn btn-sm" data-refresh-acc="' +
          esc(acc.id) +
          '">刷新</button>' +
          '<button class="btn btn-sm" data-edit-acc="' +
          esc(acc.id) +
          '">编辑</button>' +
          '<button class="btn btn-sm btn-danger" data-delete-acc="' +
          esc(acc.id) +
          '">删除</button>' +
          "</div></td>" +
          "</tr>"
        );
      })
      .join("");
    wrap.innerHTML =
      "<table><thead><tr><th>账号</th><th>AccessKey ID</th><th>站点</th><th>国内 / 海外已用</th><th>实例数</th>" +
      (showBilling ? "<th>余额 / 本月费用</th>" : "") +
      "<th>操作</th></tr></thead><tbody>" +
      rows +
      "</tbody></table>";
  }

  function renderHistorySelect() {
    var select = document.getElementById("history-pool-select");
    var pools = state.overview.pools || [];
    var current = select.value;
    select.innerHTML = "";
    if (pools.length === 0) {
      var opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "暂无流量池";
      select.appendChild(opt);
      return;
    }
    pools.forEach(function (p) {
      var opt = document.createElement("option");
      opt.value = p.poolKey;
      opt.textContent = p.accountName + " - " + p.poolLabel + " (" + p.usedGb.toFixed(2) + " GB)";
      select.appendChild(opt);
    });
    if (current && pools.some(function (p) { return p.poolKey === current; })) {
      select.value = current;
    }
  }

  async function loadHistoryChart() {
    var poolKey = document.getElementById("history-pool-select").value;
    var hours = document.getElementById("history-range-select").value;
    var wrap = document.getElementById("chart-wrap");
    var meta = document.getElementById("chart-meta");
    if (!poolKey) {
      meta.textContent = "暂无可查看的流量池";
      wrap.innerHTML = '<div class="empty-state">请先添加账号并刷新流量数据。</div>';
      return;
    }
    try {
      var res = await apiFetch(
        "/history?pool_key=" + encodeURIComponent(poolKey) + "&hours=" + encodeURIComponent(hours)
      );
      var points = (res.data && res.data.points) || [];
      renderSvgChart(wrap, meta, points);
    } catch (err) {
      meta.textContent = "加载历史失败: " + err.message;
      wrap.innerHTML = "";
    }
  }

  function renderSvgChart(wrap, meta, points) {
    if (!points || points.length === 0) {
      meta.textContent = "当前时间范围内暂无历史快照";
      wrap.innerHTML = '<div class="empty-state">点击「立即刷新」或等待定时轮询采集后将生成趋势曲线。</div>';
      return;
    }
    var latest = points[points.length - 1];
    var earliest = points[0];
    var delta = latest.usedGb - earliest.usedGb;
    meta.textContent =
      "共 " +
      points.length +
      " 个采样点 · 起始 " +
      earliest.usedGb.toFixed(2) +
      " GB → 最新 " +
      latest.usedGb.toFixed(2) +
      " GB" +
      (delta >= 0 ? "（区间增量 +" + delta.toFixed(2) + " GB）" : "（跨月重置）");

    var W = 880;
    var H = 260;
    var padL = 56;
    var padR = 20;
    var padT = 18;
    var padB = 34;
    var innerW = W - padL - padR;
    var innerH = H - padT - padB;

    var vals = points.map(function (p) { return Number(p.usedGb || 0); });
    var minV = Math.min.apply(null, vals);
    var maxV = Math.max.apply(null, vals);
    if (maxV === minV) {
      maxV = minV + Math.max(1, minV * 0.1);
      minV = Math.max(0, minV - 1);
    } else {
      var margin = (maxV - minV) * 0.1;
      maxV += margin;
      minV = Math.max(0, minV - margin);
    }

    var times = points.map(function (p) { return Date.parse(p.ts); });
    var minT = times[0];
    var maxT = times[times.length - 1];
    if (maxT === minT) maxT = minT + 1000;

    function xOf(t) {
      return padL + ((t - minT) / (maxT - minT)) * innerW;
    }
    function yOf(v) {
      return padT + innerH - ((v - minV) / (maxV - minV)) * innerH;
    }

    var coords = points.map(function (p, i) {
      return {
        x: xOf(times[i]),
        y: yOf(vals[i]),
        p: p,
      };
    });

    var linePath = coords
      .map(function (c, i) { return (i === 0 ? "M" : "L") + c.x.toFixed(1) + "," + c.y.toFixed(1); })
      .join(" ");
    var areaPath =
      linePath +
      " L" +
      coords[coords.length - 1].x.toFixed(1) +
      "," +
      (padT + innerH).toFixed(1) +
      " L" +
      coords[0].x.toFixed(1) +
      "," +
      (padT + innerH).toFixed(1) +
      " Z";

    var gridHtml = "";
    for (var g = 0; g <= 4; g++) {
      var gv = minV + ((maxV - minV) * g) / 4;
      var gy = yOf(gv);
      gridHtml +=
        '<line x1="' +
        padL +
        '" y1="' +
        gy.toFixed(1) +
        '" x2="' +
        (W - padR) +
        '" y2="' +
        gy.toFixed(1) +
        '" stroke="currentColor" stroke-opacity="0.12" />' +
        '<text x="' +
        (padL - 8) +
        '" y="' +
        (gy + 4).toFixed(1) +
        '" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.6">' +
        gv.toFixed(1) +
        "G</text>";
    }

    var xLabels = [0, Math.floor(coords.length / 2), coords.length - 1];
    var seenX = {};
    var xAxisHtml = "";
    xLabels.forEach(function (idx) {
      if (seenX[idx] || !coords[idx]) return;
      seenX[idx] = true;
      var d = new Date(coords[idx].p.ts);
      var label =
        String(d.getMonth() + 1).padStart(2, "0") +
        "-" +
        String(d.getDate()).padStart(2, "0") +
        " " +
        String(d.getHours()).padStart(2, "0") +
        ":" +
        String(d.getMinutes()).padStart(2, "0");
      xAxisHtml +=
        '<text x="' +
        coords[idx].x.toFixed(1) +
        '" y="' +
        (H - 10) +
        '" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.6">' +
        label +
        "</text>";
    });

    var dotsHtml = coords
      .map(function (c, i) {
        return (
          '<circle class="chart-dot" data-idx="' +
          i +
          '" cx="' +
          c.x.toFixed(1) +
          '" cy="' +
          c.y.toFixed(1) +
          '" r="' +
          (coords.length > 80 ? "2.5" : "4") +
          '" fill="#3b82f6" fill-opacity="0.85" style="cursor:pointer;" />'
        );
      })
      .join("");

    wrap.innerHTML =
      '<svg viewBox="0 0 ' +
      W +
      " " +
      H +
      '" style="width:100%;height:260px;display:block;">' +
      '<defs><linearGradient id="cdtGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#3b82f6" stop-opacity="0.28"/>' +
      '<stop offset="100%" stop-color="#3b82f6" stop-opacity="0.02"/>' +
      "</linearGradient></defs>" +
      gridHtml +
      '<path d="' +
      areaPath +
      '" fill="url(#cdtGrad)"/>' +
      '<path d="' +
      linePath +
      '" fill="none" stroke="#3b82f6" stroke-width="2.2" stroke-linejoin="round"/>' +
      dotsHtml +
      xAxisHtml +
      '</svg><div class="chart-tooltip hidden" id="chart-tooltip"></div>';

    var tooltip = document.getElementById("chart-tooltip");
    wrap.querySelectorAll(".chart-dot").forEach(function (dot) {
      dot.addEventListener("mouseenter", function (ev) {
        var idx = Number(dot.getAttribute("data-idx"));
        var pt = points[idx];
        tooltip.innerHTML =
          "<strong>" + Number(pt.usedGb).toFixed(3) + " GB</strong><br/>" + esc(formatTime(pt.ts));
        tooltip.classList.remove("hidden");
        var rect = wrap.getBoundingClientRect();
        tooltip.style.left = Math.min(rect.width - 160, Math.max(8, ev.clientX - rect.left + 10)) + "px";
        tooltip.style.top = Math.max(8, ev.clientY - rect.top - 42) + "px";
      });
      dot.addEventListener("mouseleave", function () {
        tooltip.classList.add("hidden");
      });
    });
  }

  function renderLogs() {
    var logs = state.overview.logs || [];
    var wrap = document.getElementById("logs-container");
    if (logs.length === 0) {
      wrap.innerHTML = '<div class="muted" style="padding:12px;">暂无日志记录</div>';
      return;
    }
    wrap.innerHTML = logs
      .map(function (item) {
        var color =
          item.level === "error"
            ? "var(--danger)"
            : item.level === "warn"
              ? "var(--warn)"
              : "var(--muted)";
        return (
          '<div class="log-item">' +
          '<span style="color:var(--muted);white-space:nowrap;">' +
          esc(formatTime(item.ts)) +
          "</span>" +
          '<span style="color:' +
          color +
          ';font-weight:600;text-transform:uppercase;min-width:44px;">' +
          esc(item.level) +
          "</span>" +
          "<span>" +
          esc(item.message) +
          "</span>" +
          "</div>"
        );
      })
      .join("");
  }

  // ---- Modals & Forms ----

  function openModal(id) {
    document.getElementById(id).classList.remove("hidden");
  }
  function closeModal(id) {
    document.getElementById(id).classList.add("hidden");
  }

  function openAccountModal(acc) {
    var form = document.getElementById("form-account");
    form.reset();
    document.getElementById("modal-account-title").textContent = acc ? "编辑阿里云账号" : "添加阿里云账号";
    document.getElementById("secret-edit-hint").textContent = acc ? "（已配置，留空保持不变）" : "（必填）";
    form.elements.id.value = acc ? acc.id : "";
    form.elements.name.value = acc ? acc.name : "";
    form.elements.accessKeyId.value = acc ? acc.accessKeyId : "";
    form.elements.accessKeySecret.required = !acc;
    form.elements.siteType.value = acc ? acc.siteType : "china";
    form.elements.enabled.value = acc && acc.enabled === false ? "false" : "true";
    form.elements.remark.value = acc ? acc.remark || "" : "";
    openModal("modal-account");
  }

  function populateAccountSelect(selectEl, selectedId) {
    var accounts = (state.overview && state.overview.accounts) || [];
    selectEl.innerHTML = accounts
      .map(function (a) {
        return '<option value="' + esc(a.id) + '">' + esc(a.name) + "</option>";
      })
      .join("");
    if (selectedId) selectEl.value = selectedId;
  }

  function populateClientSelect(selectEl, selectedUuid) {
    var clients = (state.overview && state.overview.komariClients) || [];
    var html = '<option value="">-- 不绑定 Komari 节点 --</option>';
    html += clients
      .map(function (c) {
        var ipText = c.ipv4 || c.ipv6 ? " (" + (c.ipv4 || c.ipv6) + ")" : "";
        return '<option value="' + esc(c.uuid) + '">' + esc(c.name) + esc(ipText) + "</option>";
      })
      .join("");
    selectEl.innerHTML = html;
    selectEl.value = selectedUuid || "";
  }

  function defaultLimitForRegion(regionId) {
    var r = String(regionId || "").trim().toLowerCase();
    return r.indexOf("cn-") === 0 && r !== "cn-hongkong" ? 20 : 200;
  }

  function openInstanceModal(inst) {
    var accounts = (state.overview && state.overview.accounts) || [];
    if (accounts.length === 0) {
      toast("请先添加至少一个阿里云账号", "error");
      openAccountModal(null);
      return;
    }
    var form = document.getElementById("form-instance");
    form.reset();
    document.getElementById("modal-instance-title").textContent = inst ? "编辑 ECS 实例" : "手动添加 ECS 实例";
    populateAccountSelect(form.elements.accountId, inst ? inst.accountId : accounts[0].id);
    populateClientSelect(form.elements.komariClientUuid, inst ? inst.komariClientUuid : "");
    var initialRegion = inst ? inst.regionId : "cn-hongkong";
    form.elements.id.value = inst ? inst.id : "";
    form.elements.regionId.value = initialRegion;
    form.elements.instanceId.value = inst ? inst.instanceId : "";
    form.elements.name.value = inst ? inst.name : "";
    form.elements.maxTrafficGb.value = inst ? inst.limitGb : defaultLimitForRegion(initialRegion);
    form.elements.maxTrafficGb.dataset.userEdited = inst ? "1" : "0";
    form.elements.alertPercent.value = inst && inst.alertPercentOverride ? inst.alertPercentOverride : "";
    form.elements.cdtMode.value = inst && inst.cdtMode ? inst.cdtMode : "auto";
    form.elements.thresholdAction.value = inst && inst.thresholdAction ? inst.thresholdAction : "";
    form.elements.stopMode.value = inst && inst.stopMode ? inst.stopMode : "";
    form.elements.remark.value = inst ? inst.remark || "" : "";
    openModal("modal-instance");
  }

  function openDiscoverModal(accountId) {
    var acc = (state.overview.accounts || []).find(function (a) { return a.id === accountId; });
    state.discoverAccountId = accountId;
    state.discovered = [];
    document.getElementById("modal-discover-title").textContent =
      "扫描 ECS - " + (acc ? acc.name : accountId);
    document.getElementById("discover-results").innerHTML = "";
    document.getElementById("btn-import-discovered").disabled = true;
    openModal("modal-discover");
    runDiscover();
  }

  async function runDiscover() {
    var seq = ++state.discoverSeq;
    var statusEl = document.getElementById("discover-status");
    var resultsEl = document.getElementById("discover-results");
    var importBtn = document.getElementById("btn-import-discovered");
    importBtn.disabled = true;
    statusEl.textContent = "正在扫描阿里云 ECS 实例，请稍候...";
    resultsEl.innerHTML = "";
    try {
      var res = await apiFetch("/accounts/discover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: state.discoverAccountId,
        }),
      });
      if (seq !== state.discoverSeq) return;
      var data = res.data;
      state.discovered = data.instances || [];
      statusEl.textContent =
        "扫描完成：覆盖 " +
        data.regionsScanned +
        " 个地域，发现 " +
        state.discovered.length +
        " 台 ECS" +
        (data.errors && data.errors.length ? "（" + data.errors.length + " 个地域查询失败）" : "");
      renderDiscoverTable();
    } catch (err) {
      if (seq !== state.discoverSeq) return;
      statusEl.textContent = "扫描失败: " + err.message;
      toast(err.message, "error");
    }
  }

  function renderDiscoverTable() {
    var wrap = document.getElementById("discover-results");
    var importBtn = document.getElementById("btn-import-discovered");
    if (state.discovered.length === 0) {
      wrap.innerHTML = '<div class="empty-state">未发现任何 ECS 实例。</div>';
      importBtn.disabled = true;
      return;
    }
    var clients = (state.overview && state.overview.komariClients) || [];
    var rows = state.discovered
      .map(function (item, idx) {
        var defaultBind = item.existingKomariClientUuid || item.suggestedClientUuid || "";
        var options =
          '<option value="">不绑定</option>' +
          clients
            .map(function (c) {
              var sel = c.uuid === defaultBind ? " selected" : "";
              return '<option value="' + esc(c.uuid) + '"' + sel + ">" + esc(c.name) + "</option>";
            })
            .join("");
        var matchTag = item.suggestedClientName
          ? '<div class="muted">自动匹配 (' + esc(item.suggestedMatchType) + ")</div>"
          : "";
        var defaultLimit =
          item.existingMaxTrafficGb !== null && item.existingMaxTrafficGb !== undefined
            ? item.existingMaxTrafficGb
            : item.defaultMaxTrafficGb !== undefined
              ? item.defaultMaxTrafficGb
              : defaultLimitForRegion(item.regionId);
        return (
          "<tr>" +
          '<td><input type="checkbox" class="disc-check" data-idx="' +
          idx +
          '" ' +
          (item.alreadyAdded ? "" : "checked") +
          " /></td>" +
          "<td><strong>" +
          esc(item.name) +
          '</strong><div class="muted">' +
          esc(item.instanceId) +
          (item.alreadyAdded ? " · 已导入" : "") +
          "</div></td>" +
          "<td>" +
          esc(item.regionId) +
          '<div class="muted">' +
          (item.trafficClass === "china" ? "中国内地" : "香港及海外") +
          (item.internetChargeType === "PayByBandwidth" ? " · 固定带宽" : "") +
          "</div></td>" +
          "<td>" +
          statusBadge(item.status) +
          "</td>" +
          "<td>" +
          esc(item.publicIp || "-") +
          (item.publicIpv6 ? '<div class="muted">' + esc(item.publicIpv6) + "</div>" : "") +
          "</td>" +
          '<td><input type="number" class="disc-limit" data-idx="' +
          idx +
          '" value="' +
          esc(defaultLimit) +
          '" min="0" style="width:82px;" /></td>' +
          '<td><select class="disc-bind" data-idx="' +
          idx +
          '">' +
          options +
          "</select>" +
          matchTag +
          "</td>" +
          "</tr>"
        );
      })
      .join("");
    wrap.innerHTML =
      "<table><thead><tr><th>选</th><th>实例</th><th>地域/池</th><th>状态</th><th>公网 IP</th><th>上限(GB)</th><th>绑定 Komari 节点</th></tr></thead><tbody>" +
      rows +
      "</tbody></table>";
    importBtn.disabled = false;
  }

  async function importSelectedDiscovered() {
    var checks = document.querySelectorAll(".disc-check:checked");
    if (checks.length === 0) {
      toast("请至少勾选一台实例", "error");
      return;
    }
    var payload = [];
    checks.forEach(function (cb) {
      var idx = Number(cb.getAttribute("data-idx"));
      var item = state.discovered[idx];
      var limitInput = document.querySelector('.disc-limit[data-idx="' + idx + '"]');
      var bindSelect = document.querySelector('.disc-bind[data-idx="' + idx + '"]');
      var rawLimit = limitInput ? limitInput.value : "";
      var parsedLimit = rawLimit === "" ? defaultLimitForRegion(item.regionId) : Number(rawLimit);
      payload.push({
        regionId: item.regionId,
        instanceId: item.instanceId,
        name: item.name,
        status: item.status,
        publicIp: item.publicIp,
        publicIpv6: item.publicIpv6,
        internetChargeType: item.internetChargeType || "",
        maxTrafficGb: Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : defaultLimitForRegion(item.regionId),
        komariClientUuid: bindSelect ? bindSelect.value : "",
      });
    });

    var btn = document.getElementById("btn-import-discovered");
    btn.disabled = true;
    try {
      await apiFetch("/instances/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: state.discoverAccountId,
          instances: payload,
        }),
      });
      toast("成功导入 " + payload.length + " 台 ECS 实例", "success");
      closeModal("modal-discover");
      await loadOverview();
    } catch (err) {
      toast("导入失败: " + err.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll(".tab").forEach(function (t) {
      t.classList.toggle("active", t.getAttribute("data-tab") === name);
    });
    document.querySelectorAll(".panel").forEach(function (p) {
      p.classList.toggle("hidden", p.id !== "tab-" + name);
    });
    if (name === "history") {
      loadHistoryChart();
    } else if (name === "settings") {
      renderSettings();
    }
  }

  // ---- Event Bindings ----

  function bindEvents() {
    document.querySelectorAll(".tab").forEach(function (btn) {
      btn.addEventListener("click", function () {
        switchTab(btn.getAttribute("data-tab"));
      });
    });

    document.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        closeModal(btn.getAttribute("data-close"));
      });
    });

    document.getElementById("btn-add-account").addEventListener("click", function () {
      openAccountModal(null);
    });
    document.getElementById("btn-add-account-2").addEventListener("click", function () {
      openAccountModal(null);
    });
    document.getElementById("btn-add-instance").addEventListener("click", function () {
      openInstanceModal(null);
    });

    document.getElementById("btn-refresh-all").addEventListener("click", async function () {
      var btn = this;
      btn.disabled = true;
      btn.textContent = "刷新中...";
      try {
        var res = await apiFetch("/refresh", { method: "POST", body: "{}" });
        var errs = (res.data && res.data.errors) || [];
        toast(errs.length ? "刷新完成（存在 " + errs.length + " 项错误，详见日志）" : "刷新完成", errs.length ? "error" : "success");
        await loadOverview();
      } catch (err) {
        toast("刷新失败: " + err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "立即刷新";
      }
    });

    document.getElementById("form-settings").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var form = this;
      var btn = document.getElementById("btn-save-settings");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "保存中...";
      }
      try {
        var res = await apiFetch("/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            history_retention_days: Number(form.elements.history_retention_days.value || 35),
            enable_alert_notification: Boolean(form.elements.enable_alert_notification.checked),
            default_alert_percent: Number(form.elements.default_alert_percent.value || 90),
            enable_frontend_inject: Boolean(form.elements.enable_frontend_inject.checked),
            threshold_action: form.elements.threshold_action.value,
            stop_mode: form.elements.stop_mode.value,
            enable_billing: Boolean(form.elements.enable_billing.checked),
          }),
        });
        state.config = res.config || state.config;
        renderSettings();
        if (state.overview) renderAccounts();
        toast("设置已保存", "success");
      } catch (err) {
        toast("保存失败: " + err.message, "error");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "保存设置";
        }
      }
    });

    document.getElementById("form-account").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var fd = new FormData(this);
      var submitBtn = this.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "保存中...";
      }
      try {
        var res = await apiFetch("/accounts/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: fd.get("id") || "",
            name: fd.get("name"),
            accessKeyId: fd.get("accessKeyId"),
            accessKeySecret: fd.get("accessKeySecret"),
            siteType: fd.get("siteType"),
            enabled: fd.get("enabled") !== "false",
            remark: fd.get("remark"),
          }),
        });
        var syncErrors = (res.data && res.data.syncErrors) || [];
        if (syncErrors.length > 0) {
          toast("账号已保存，但 CDT 同步失败: " + syncErrors[0], "error");
        } else if (res.data && res.data.synced) {
          toast("账号已保存并同步阿里云 CDT 用量", "success");
        } else {
          toast("账号已保存", "success");
        }
        closeModal("modal-account");
        await loadOverview();
      } catch (err) {
        toast("保存失败: " + err.message, "error");
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "保存账号";
        }
      }
    });

    var instanceForm = document.getElementById("form-instance");
    instanceForm.elements.maxTrafficGb.addEventListener("input", function () {
      this.dataset.userEdited = "1";
    });
    instanceForm.elements.regionId.addEventListener("input", function () {
      if (instanceForm.elements.maxTrafficGb.dataset.userEdited !== "1") {
        instanceForm.elements.maxTrafficGb.value = defaultLimitForRegion(this.value);
      }
    });

    instanceForm.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var fd = new FormData(this);
      var rawLimit = fd.get("maxTrafficGb");
      var maxTrafficGb =
        rawLimit === "" || rawLimit === null
          ? defaultLimitForRegion(fd.get("regionId"))
          : Number(rawLimit);
      try {
        await apiFetch("/instances/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: fd.get("id") || "",
            accountId: fd.get("accountId"),
            regionId: fd.get("regionId"),
            instanceId: fd.get("instanceId"),
            name: fd.get("name"),
            maxTrafficGb: Number.isFinite(maxTrafficGb) && maxTrafficGb >= 0 ? maxTrafficGb : 0,
            alertPercent: fd.get("alertPercent") === "" ? null : Number(fd.get("alertPercent")),
            cdtMode: fd.get("cdtMode") || "auto",
            thresholdAction: fd.get("thresholdAction") || null,
            stopMode: fd.get("stopMode") || null,
            komariClientUuid: fd.get("komariClientUuid") || "",
            remark: fd.get("remark"),
          }),
        });
        toast("实例已保存", "success");
        closeModal("modal-instance");
        await loadOverview();
      } catch (err) {
        toast("保存失败: " + err.message, "error");
      }
    });

    document.getElementById("btn-import-discovered").addEventListener("click", importSelectedDiscovered);
    document.getElementById("btn-reload-history").addEventListener("click", loadHistoryChart);
    document.getElementById("history-pool-select").addEventListener("change", loadHistoryChart);
    document.getElementById("history-range-select").addEventListener("change", loadHistoryChart);

    // Delegated click handlers for dynamic cards and tables
    document.addEventListener("click", async function (ev) {
      var target = ev.target;
      if (!target || !target.getAttribute) return;

      var historyKey = target.getAttribute("data-view-history");
      if (historyKey) {
        document.getElementById("history-pool-select").value = historyKey;
        switchTab("history");
        return;
      }

      var discoverAcc = target.getAttribute("data-discover-acc");
      if (discoverAcc) {
        openDiscoverModal(discoverAcc);
        return;
      }

      var editAcc = target.getAttribute("data-edit-acc");
      if (editAcc) {
        var acc = (state.overview.accounts || []).find(function (a) { return a.id === editAcc; });
        if (acc) openAccountModal(acc);
        return;
      }

      var delAcc = target.getAttribute("data-delete-acc");
      if (delAcc) {
        if (!window.confirm("确定删除该阿里云账号及其下所有受管 ECS 实例和历史记录吗？")) return;
        try {
          await apiFetch("/accounts/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: delAcc }),
          });
          toast("账号已删除", "success");
          await loadOverview();
        } catch (err) {
          toast(err.message, "error");
        }
        return;
      }

      var refreshAcc = target.getAttribute("data-refresh-acc");
      if (refreshAcc) {
        target.disabled = true;
        try {
          await apiFetch("/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ accountId: refreshAcc }),
          });
          toast("账号刷新完成", "success");
          await loadOverview();
        } catch (err) {
          toast(err.message, "error");
        } finally {
          target.disabled = false;
        }
        return;
      }

      var editInst = target.getAttribute("data-edit-inst");
      if (editInst) {
        var inst = (state.overview.instances || []).find(function (i) { return i.id === editInst; });
        if (inst) openInstanceModal(inst);
        return;
      }

      var delInst = target.getAttribute("data-delete-inst");
      if (delInst) {
        if (!window.confirm("确定删除该 ECS 实例记录吗？")) return;
        try {
          await apiFetch("/instances/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: delInst }),
          });
          toast("实例已删除", "success");
          await loadOverview();
        } catch (err) {
          toast(err.message, "error");
        }
        return;
      }

      var refreshInst = target.getAttribute("data-refresh-inst");
      if (refreshInst) {
        target.disabled = true;
        try {
          await apiFetch("/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ instanceId: refreshInst }),
          });
          toast("实例刷新完成", "success");
          await loadOverview();
        } catch (err) {
          toast(err.message, "error");
        } finally {
          target.disabled = false;
        }
        return;
      }

      var bindInst = target.getAttribute("data-bind-inst");
      var bindUuid = target.getAttribute("data-bind-uuid");
      if (bindInst && bindUuid) {
        var found = (state.overview.instances || []).find(function (i) { return i.id === bindInst; });
        if (!found) return;
        try {
          await apiFetch("/instances/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: found.id,
              accountId: found.accountId,
              regionId: found.regionId,
              instanceId: found.instanceId,
              name: found.name,
              maxTrafficGb: found.limitGb,
              alertPercent: found.alertPercentOverride,
              komariClientUuid: bindUuid,
              remark: found.remark,
            }),
          });
          toast("已自动绑定 Komari 节点", "success");
          await loadOverview();
        } catch (err) {
          toast(err.message, "error");
        }
      }
    });
  }

  syncThemeWithParent();
  bindEvents();
  loadOverview();
})();
