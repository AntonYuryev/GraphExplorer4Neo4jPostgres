// Text-to-node linking shared by the AI agents (the LLM chat's literature answers and the Summarize agent):
// a name in an AI answer becomes a link that selects the node it stands for on the graph that is open now.
//
//   GraphNodeLink.collect(cy)                 -> [{label, id, urn}] of the nodes of a graph (no clones, names longer than 2 characters, longest name first):
//                                                what an agent matches the names of its answer against
//   GraphNodeLink.makeLink(text, ref)         -> a <span> that selects the node when clicked; ref = {id, urn, label}
//   GraphNodeLink.select(cy, ref)             -> selects the node(s) of ref; true when something was selected
//
// A reference keeps the node's URN beside its id, because the same node has another id in another subgraph tab (and the same id may be another node there).
// Lookup order: URN (the same node in any tab; also all its clones) -> id (only for a node without URN) -> node name. The graph is the one that is open at the click.
(function (root) {
  'use strict';
  var LINK_STYLE = 'color:#a8e6a8;border-bottom:1px dotted #6ab88a;cursor:pointer;font-weight:500';

  function labelOf(n) { return String(n.data('label') || n.data('Name') || n.data('name') || ''); }
  function openGraph() { return (typeof cy !== 'undefined' && cy && typeof cy.nodes === 'function') ? cy : null; }

  function collect(graph) {
    var out = [];
    if (!graph || typeof graph.nodes !== 'function') return out;
    graph.nodes().not('[?isClone]').forEach(function (n) {
      var lbl = labelOf(n);
      if (lbl.length > 2) out.push({ label: lbl, id: n.id(), urn: String(n.data('URN') || '') });
    });
    out.sort(function (a, b) { return b.label.length - a.label.length; });      // longer names first, so they match before their substrings
    return out;
  }

  function find(graph, ref) {
    var urn = String((ref && ref.urn) || ''), targets = null;
    if (urn) targets = graph.nodes().filter(function (n) { return String(n.data('URN') || '') === urn; });
    else if (ref && ref.id !== undefined && ref.id !== null && ref.id !== '') targets = graph.$id(String(ref.id));
    if (!targets || !targets.length) {                                              // the name: the node has another URN/id here, or none
      var want = String((ref && ref.label) || '').toLowerCase();
      targets = want ? graph.nodes().filter(function (n) { return labelOf(n).toLowerCase() === want; }) : graph.collection();
    }
    if (targets.length && !urn) {                                                   // found without URN: take the clones that share the URN of what was found
      var u2 = String(targets.first().data('URN') || '');
      if (u2) targets = graph.nodes().filter(function (n) { return String(n.data('URN') || '') === u2; });
    }
    return targets;
  }

  function select(graph, ref) {
    graph = graph || openGraph();
    if (!graph) return false;
    var targets = find(graph, ref);
    if (!targets || !targets.length) return false;
    graph.elements().unselect();
    targets.select();
    if (typeof updateSelectionInfo === 'function') updateSelectionInfo();
    return true;
  }

  function makeLink(text, ref) {
    var el = document.createElement('span');
    var base = 'Click to select "' + text + '" on the graph';
    el.textContent = text; el.title = base; el.style.cssText = LINK_STYLE;
    el.dataset.nodeId = (ref && ref.id) || ''; el.dataset.nodeUrn = (ref && ref.urn) || '';
    ref = { id: ref && ref.id, urn: ref && ref.urn, label: (ref && ref.label) || text };
    el.onclick = function (ev) {
      ev.stopPropagation();
      el.title = select(null, ref) ? base : '"' + text + '" is not in the graph that is open now';
    };
    return el;
  }

  root.GraphNodeLink = { collect: collect, select: select, makeLink: makeLink };
}(typeof window !== 'undefined' ? window : this));
