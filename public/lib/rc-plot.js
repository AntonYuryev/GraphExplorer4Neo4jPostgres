// Database → Relation citation enrichment → Plot distribution.
// Overlays the CitationEnrichement distributions of the ticked relation types, each normalised to probability density
// (area under the curve = 1), in the colour getTypeColor() gives the type in the graph (app.js).
'use strict';

async function openRcPlotDialog() {
  var modal = document.getElementById('rc-plot-modal');
  modal.style.display = 'flex';
  var errEl = document.getElementById('rcp2-error');
  errEl.style.display = 'none';
  var box = document.getElementById('rcp2-types');
  if (box.querySelector('.rcp2-type')) return;   // already listed
  try {
    var data = await api('/api/relation-citation/reltypes', null, 'GET');
    var types = (data.relTypes || []).slice().sort(function (x, y) { return String(x).toLowerCase().localeCompare(String(y).toLowerCase()); });
    box.innerHTML = types.map(function (t) {
      return '<label style="display:flex;align-items:center;gap:6px;padding:2px 0;break-inside:avoid;cursor:pointer">' +
        '<input type="checkbox" style="display:inline-block;width:auto;margin:0;padding:0" class="rcp2-type" value="' + escHtml(t) + '" onchange="_rcpUpdateCount()">' +
        '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:' + getTypeColor(t) + '"></span> ' + escHtml(t) + '</label>';
    }).join('') || '<span style="color:#7a8099">No relation types in the schema.</span>';
    _rcpUpdateCount();
  } catch (e) {
    errEl.textContent = e.message || String(e);
    errEl.style.display = '';
  }
}

function _rcpChecked() { return Array.prototype.map.call(document.querySelectorAll('#rcp2-types .rcp2-type:checked'), function (c) { return c.value; }); }
function _rcpSelectAll(on) { document.querySelectorAll('#rcp2-types .rcp2-type').forEach(function (c) { c.checked = on; }); _rcpUpdateCount(); }
function _rcpUpdateCount() {
  var all = document.querySelectorAll('#rcp2-types .rcp2-type').length, n = _rcpChecked().length;
  document.getElementById('rcp2-count').textContent = n + ' of ' + all + ' relation types selected';
  document.getElementById('rcp2-run-btn').disabled = !n;
}

async function runRcPlot() {
  var types = _rcpChecked();
  if (!types.length) return;
  var errEl = document.getElementById('rcp2-error'), st = document.getElementById('rcp2-status'), btn = document.getElementById('rcp2-run-btn');
  errEl.style.display = 'none';
  st.textContent = '⏳ Reading Citation enrichment of ' + types.length + ' relation type(s) from Neo4j…';
  btn.disabled = true;
  try {
    var d = await api('/api/relation-citation/distribution', { relTypes: types, bins: 100 });
    st.textContent = '';
    _rcpInit(d, types);
  } catch (e) {
    st.textContent = '';
    errEl.textContent = e.message || String(e);
    errEl.style.display = '';
  } finally { _rcpUpdateCount(); }
}

function _rcpDraw(d) {
  var W = 1060, H = 360, L = 56, R = 14, T = 12, B = 34, pw = W - L - R, ph = H - T - B;
  var w = (d.hi - d.lo) / d.bins;
  // 3-bin moving average smooths the histogram; counts -> density so that the area under the curve is 1
  var curves = d.series.filter(function (s) { return s.n > 0; }).map(function (s) {
    var c = s.counts, sm = c.map(function (_, i) {
      var a = c[Math.max(0, i - 1)], b = c[i], e = c[Math.min(c.length - 1, i + 1)];
      return (a + b + e) / 3;
    });
    var tot = _rcp.norm[s.type] || sm.reduce(function (x, y) { return x + y; }, 0);   // zoomed windows keep the normalisation of the full view
    return { s: s, dens: sm.map(function (v) { return tot > 0 ? v / (tot * w) : 0; }) };
  });
  if (!curves.length) { document.getElementById('rcp2-svg').innerHTML = '<span style="color:#7a8099;font-size:12px">No data.</span>'; return; }
  var ymax = Math.max.apply(null, curves.map(function (c) { return Math.max.apply(null, c.dens); })) * 1.05 || 1;
  function X(v) { return L + (v - d.lo) / (d.hi - d.lo) * pw; }
  function Y(v) { return T + ph - v / ymax * ph; }
  var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="display:block;font-family:inherit">';
  for (var i = 0; i <= 5; i++) {   // grid + ticks
    var yv = ymax * i / 5, xv = d.lo + (d.hi - d.lo) * i / 5;
    svg += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(yv) + '" y2="' + Y(yv) + '" stroke="#2d3147" stroke-width="1"/>';
    svg += '<text x="' + (L - 6) + '" y="' + (Y(yv) + 4) + '" text-anchor="end" font-size="11" fill="#9aa0b8">' + _rcpFmt(yv) + '</text>';
    svg += '<text x="' + X(xv) + '" y="' + (H - B + 16) + '" text-anchor="middle" font-size="11" fill="#9aa0b8">' + _rcpFmt(xv) + '</text>';
  }
  svg += '<line x1="' + L + '" x2="' + L + '" y1="' + T + '" y2="' + (T + ph) + '" stroke="#5a6080"/><line x1="' + L + '" x2="' + (W - R) + '" y1="' + (T + ph) + '" y2="' + (T + ph) + '" stroke="#5a6080"/>';
  svg += '<text x="' + (L + pw / 2) + '" y="' + (H - 4) + '" text-anchor="middle" font-size="12" fill="#c0c4d4">CitationEnrichement</text>';
  svg += '<text transform="translate(12 ' + (T + ph / 2) + ') rotate(-90)" text-anchor="middle" font-size="12" fill="#c0c4d4">Probability density</text>';
  _rcp.cur = { d: d, curves: curves, W: W, L: L, pw: pw };
  // the highlighted curve (picked in the legend) is drawn last, on top, in yellow
  var ordered = curves.filter(function (c) { return c.s.type !== _rcp.hl; }).concat(curves.filter(function (c) { return c.s.type === _rcp.hl; }));
  ordered.forEach(function (c) {
    var hl = c.s.type === _rcp.hl, col = hl ? '#ffd400' : getTypeColor(c.s.type), pts = c.dens.map(function (v, i) { return X(d.lo + (i + 0.5) * w).toFixed(1) + ',' + Y(v).toFixed(1); });
    svg += '<polygon points="' + X(d.lo + 0.5 * w).toFixed(1) + ',' + Y(0) + ' ' + pts.join(' ') + ' ' + X(d.lo + (d.bins - 0.5) * w).toFixed(1) + ',' + Y(0) + '" fill="' + col + '" fill-opacity="' + (hl ? 0.22 : 0.15) + '"/>';
    svg += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + col + '" stroke-width="' + (hl ? 3.5 : 2) + '" stroke-linejoin="round"' + (_rcpDashed(c.s.type) ? ' stroke-dasharray="7 5"' : '') + '/>';
    // wide invisible stroke: easy to hit with the mouse; data-t is the index of the curve
    svg += '<polyline class="rcp2-hit" data-t="' + curves.indexOf(c) + '" points="' + pts.join(' ') + '" fill="none" stroke="transparent" stroke-width="14" style="cursor:pointer;pointer-events:stroke"/>';
  });
  svg += '</svg>';
  document.getElementById('rcp2-svg').innerHTML = svg;
  _rcpMarkLegend();
}

function _rcpToggleHl(type) { _rcp.hl = (_rcp.hl === type) ? null : type; _rcpTipHide(); if (_rcp.cur) _rcpDraw(_rcp.cur.d); else _rcpMarkLegend(); }
// "N relations, M (x%) out-of-range": out-of-range = relations outside the x window now shown (the server counts them for the window)
function _rcpLegendText(s) {
  if (s.n === 0) return ' — no values';
  return ' (' + s.n.toLocaleString() + ' relations' + (s.above ? ', ' + s.above.toLocaleString() + ' (' + (s.above / s.n * 100).toFixed(s.above / s.n < 0.001 ? 3 : 1) + '%) out-of-range' : ', 0 out-of-range') + ')';
}
function _rcpMarkLegend() {
  if (_rcp.cur) _rcp.cur.d.series.forEach(function (s) {
    document.querySelectorAll('#rcp2-chart .rcp2-leg').forEach(function (el) {
      if (el.getAttribute('data-type') === s.type) el.querySelector('.rcp2-extra').textContent = _rcpLegendText(s);
    });
  });
  document.querySelectorAll('#rcp2-chart .rcp2-leg').forEach(function (el) {
    var on = el.getAttribute('data-type') === _rcp.hl;
    el.style.outline = on ? '1px solid #ffd400' : 'none'; el.style.color = on ? '#ffd400' : ''; el.style.background = on ? 'rgba(255,212,0,0.10)' : 'transparent';
  });
}
function _rcpTip() {
  var t = document.getElementById('rcp2-tip');
  if (!t) { t = document.createElement('div'); t.id = 'rcp2-tip'; t.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;display:none;background:#1a1d2e;border:1px solid #3a3f5c;border-radius:6px;padding:5px 9px;font-size:12px;color:#e0e4f4;box-shadow:0 2px 8px rgba(0,0,0,.5)'; document.body.appendChild(t); }
  return t;
}
function _rcpTipHide() { var t = document.getElementById('rcp2-tip'); if (t) t.style.display = 'none'; }
function _rcpWirePlot() {
  var host = document.getElementById('rcp2-svg');
  host.addEventListener('mousemove', function (e) {
    var el = e.target.closest ? e.target.closest('.rcp2-hit') : null, cur = _rcp.cur;
    if (!el || !cur) { _rcpTipHide(); return; }
    var c = cur.curves[+el.getAttribute('data-t')], svg = host.querySelector('svg'), r = svg.getBoundingClientRect();
    var px = (e.clientX - r.left) / r.width * cur.W, x = cur.d.lo + (px - cur.L) / cur.pw * (cur.d.hi - cur.d.lo);
    var bin = Math.max(0, Math.min(cur.d.bins - 1, Math.floor((x - cur.d.lo) / ((cur.d.hi - cur.d.lo) / cur.d.bins))));
    var t = _rcpTip();
    t.innerHTML = '<b style="color:' + getTypeColor(c.s.type) + '">' + escHtml(c.s.type) + '</b> (' + (_rcpDashed(c.s.type) ? 'indirect' : 'direct') + ')<br>CitationEnrichement ' + _rcpFmt(x) + '<br>density ' + _rcpFmt(c.dens[bin]);
    t.style.display = 'block'; t.style.left = Math.min(window.innerWidth - t.offsetWidth - 8, e.clientX + 14) + 'px'; t.style.top = (e.clientY + 14) + 'px';
  });
  host.addEventListener('mouseleave', _rcpTipHide);
  host.addEventListener('click', function (e) { var el = e.target.closest ? e.target.closest('.rcp2-hit') : null; if (el && _rcp.cur) _rcpToggleHl(_rcp.cur.curves[+el.getAttribute('data-t')].s.type); });
}

var _rcp = { hl: null, cur: null, base: null, types: [], norm: {}, a: 0, b: 0, tok: 0 };
var _RCP_PL = 56 / 1060 * 100, _RCP_PR = 14 / 1060 * 100;   // plot area inside the svg, in %, so that the slider lines up with the x axis

function _rcpInit(d, types) {
  _rcp.base = d; _rcp.types = types; _rcp.hl = null; _rcp.a = d.lo; _rcp.b = d.hi; _rcp.norm = {};
  d.series.forEach(function (s) { _rcp.norm[s.type] = s.counts.reduce(function (x, y) { return x + y; }, 0); });
  var legend = '<div style="display:flex;flex-wrap:wrap;gap:4px 18px;margin:6px 4px 2px;font-size:12px;color:#c0c4d4">' + d.series.map(function (s) {
    return '<span class="rcp2-leg" data-type="' + escHtml(s.type) + '" onclick="_rcpToggleHl(this.getAttribute(\'data-type\'))" title="Click to highlight this curve in yellow" style="cursor:pointer;padding:1px 6px;border-radius:4px"><span style="display:inline-block;width:26px;height:0;vertical-align:middle;margin-right:5px;border-top:3px ' + (_rcpDashed(s.type) ? 'dashed' : 'solid') + ' ' + getTypeColor(s.type) + '"></span>' + escHtml(s.type) + '<span class="rcp2-extra"></span></span>';
  }).join('') + '</div>';
  document.getElementById('rcp2-chart').innerHTML = '<div id="rcp2-svg"></div>' + legend +
    '<div style="margin:10px 0 2px;font-size:11px;color:#9aa0b8;display:flex;align-items:center;gap:8px"><span>Zoom: drag the left and right handles; the axis follows them.</span>' +
    '<span id="rcp2-zoomlbl" style="color:#4cd964"></span><button type="button" class="btn-ghost" style="margin-left:auto;padding:1px 8px;font-size:11px" onclick="_rcpResetZoom()">Reset zoom</button></div>' +
    '<div id="rcp2-slider" style="position:relative;height:26px;margin-left:' + _RCP_PL + '%;margin-right:' + _RCP_PR + '%;touch-action:none">' +
      '<div style="position:absolute;left:0;right:0;top:11px;height:4px;border-radius:2px;background:#2d3147"></div>' +
      '<div id="rcp2-sel" style="position:absolute;top:11px;height:4px;background:#4a7cf0"></div>' +
      '<div id="rcp2-h1" class="rcp2-h" style="position:absolute;top:3px;width:14px;height:20px;margin-left:-7px;border-radius:4px;background:#c0c4d4;cursor:ew-resize"></div>' +
      '<div id="rcp2-h2" class="rcp2-h" style="position:absolute;top:3px;width:14px;height:20px;margin-left:-7px;border-radius:4px;background:#c0c4d4;cursor:ew-resize"></div></div>';
  _rcpWireSlider();
  _rcpWirePlot();
  _rcpPlaceHandles();
  _rcpDraw(d);
}

function _rcpFrac(v) { return (v - _rcp.base.lo) / (_rcp.base.hi - _rcp.base.lo); }
function _rcpPlaceHandles() {
  var f1 = _rcpFrac(_rcp.a) * 100, f2 = _rcpFrac(_rcp.b) * 100;
  document.getElementById('rcp2-h1').style.left = f1 + '%';
  document.getElementById('rcp2-h2').style.left = f2 + '%';
  var sel = document.getElementById('rcp2-sel'); sel.style.left = f1 + '%'; sel.style.width = (f2 - f1) + '%';
  document.getElementById('rcp2-zoomlbl').textContent = (_rcp.a > _rcp.base.lo || _rcp.b < _rcp.base.hi) ? 'x from ' + _rcpFmt(_rcp.a) + ' to ' + _rcpFmt(_rcp.b) : '';
}
function _rcpWireSlider() {
  var track = document.getElementById('rcp2-slider');
  ['rcp2-h1', 'rcp2-h2'].forEach(function (id, k) {
    var h = document.getElementById(id);
    h.addEventListener('pointerdown', function (ev) {
      ev.preventDefault(); h.setPointerCapture(ev.pointerId);
      var minGap = (_rcp.base.hi - _rcp.base.lo) * 0.01;
      function move(e) {
        var r = track.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), v = _rcp.base.lo + f * (_rcp.base.hi - _rcp.base.lo);
        if (k === 0) _rcp.a = Math.min(v, _rcp.b - minGap); else _rcp.b = Math.max(v, _rcp.a + minGap);
        _rcp.a = Math.max(_rcp.base.lo, _rcp.a); _rcp.b = Math.min(_rcp.base.hi, _rcp.b);
        _rcpPlaceHandles();
      }
      function up() { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); _rcpZoomFetch(); }
      h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
    });
  });
}
function _rcpResetZoom() { if (!_rcp.base) return; _rcp.a = _rcp.base.lo; _rcp.b = _rcp.base.hi; _rcpPlaceHandles(); _rcpDraw(_rcp.base); }

// after the handles are released the window is read again with the same number of bins, so a narrow window has finer resolution
async function _rcpZoomFetch() {
  var base = _rcp.base, a = _rcp.a, b = _rcp.b, tok = ++_rcp.tok;
  if (a <= base.lo && b >= base.hi) { _rcpDraw(base); return; }
  var st = document.getElementById('rcp2-status');
  st.textContent = '⏳ Zooming…';
  try {
    var d = await api('/api/relation-citation/distribution', { relTypes: _rcp.types, bins: base.bins, lo: a, hi: b });
    if (tok !== _rcp.tok) return;   // a newer zoom superseded this one
    _rcpDraw(d);
  } catch (e) {
    var errEl = document.getElementById('rcp2-error'); errEl.textContent = e.message || String(e); errEl.style.display = '';
  } finally { if (tok === _rcp.tok) st.textContent = ''; }
}

// the graph draws direct relation types (DIRECT_TYPES in app.js) with a solid line and all others dashed; the curves follow it
function _rcpDashed(type) { return !DIRECT_TYPES.has(type); }

function _rcpFmt(v) {
  var a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 100) return v.toFixed(0);
  if (a >= 1) return v.toFixed(2);
  return v.toPrecision(2);
}
