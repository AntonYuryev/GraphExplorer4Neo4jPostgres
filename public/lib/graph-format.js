/**
 * graph-format.js — THE graph JSON format of GraphExplorer (one format, one reader, one writer rule)
 *
 * Used by server.js (require) and the browser (<script src="/lib/graph-format.js">, global GraphFormat).
 * Python mirror: Indications4targets._json_props() (TargetIndicationsNeo4j.py) writes graph.json in this format.
 *
 * FORMAT
 *   { nodes: [ { id, elementId?, labels: [..], properties: {..} } ],
 *     edges: [ { id, elementId?, type, startNodeId, endNodeId, properties: {..} } ] }
 *
 *   - id, startNodeId, endNodeId: text (Neo4j internal ids).
 *   - properties: a scalar for a single value, a list otherwise (as Neo4j stores them).
 *   - NodeID, RelationID and RelationIDs (properties) are 64-bit integers in Neo4j and Postgres. In this format they are
 *     ALWAYS TEXT, whatever the source gave (JavaScript numbers lose the last digits above 2^53, and a number from one
 *     source and a string from another make "a.NodeID = $id" silently match nothing).
 *
 * RULES
 *   - Anything that PRODUCES this format (Neo4j serializers in server.js via toPlain/nodeToJson/relToJson, the ranking runner,
 *     File -> Save subgraph) writes the IDs as text.
 *   - Anything that READS it (File -> Load subgraph, mergeGraphData, renderGraph) calls GraphFormat.normalizeGraph() first, so
 *     files written by older versions (numbers) load the same way.
 *   - Anything that sends such an id BACK to Neo4j turns it into an integer with neo4jId() in server.js (one helper).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GraphFormat = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  var ID_PROPS = ['NodeID', 'RelationID', 'RelationIDs'];

  function idText(v) {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) return v.map(idText);
    return String(v);
  }

  // properties with the ID properties as text (in place; returns the same object)
  function canonProps(props) {
    if (!props || typeof props !== 'object') return props;
    for (var i = 0; i < ID_PROPS.length; i++) {
      var k = ID_PROPS[i];
      if (props[k] !== undefined && props[k] !== null) props[k] = idText(props[k]);
    }
    return props;
  }

  // brings a { nodes, edges } object (from any source) to the format above, in place
  function normalizeGraph(data) {
    if (!data || typeof data !== 'object') return data;
    (data.nodes || []).forEach(function (n) {
      if (n.id !== undefined && n.id !== null) n.id = String(n.id);
      canonProps(n.properties);
    });
    (data.edges || []).forEach(function (e) {
      ['id', 'startNodeId', 'endNodeId'].forEach(function (k) { if (e[k] !== undefined && e[k] !== null) e[k] = String(e[k]); });
      canonProps(e.properties);
    });
    return data;
  }

  return { ID_PROPS: ID_PROPS, idText: idText, canonProps: canonProps, normalizeGraph: normalizeGraph };
}));
