import { store, dependsOnOf } from './store.js';
import { esc } from './ui.js';

/*
 * The graph is drawn by Cytoscape.js with the Klay layout
 * (https://js.cytoscape.org, https://cytoscape.org/cytoscape.js-klay/).
 * The three files live in public/vendor and load only when this page opens.
 */
const VENDOR = ['/vendor/cytoscape.min.js', '/vendor/klay.js', '/vendor/cytoscape-klay.js'];

let libsReady = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Could not load ${src}.`));
    document.head.appendChild(s);
  });
}

function ensureLibs() {
  if (!libsReady) {
    libsReady = VENDOR.reduce((p, src) => p.then(() => loadScript(src)), Promise.resolve())
      .catch((err) => { libsReady = null; throw err; });
  }
  return libsReady;
}

function css(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/* One node per field, one per task, one edge per "depends on" link. */
function buildElements() {
  const ownFields = (store.fields || []).filter((f) => !f.readOnly);
  const color = new Map(ownFields.map((f) => [f.id, f.color || '#9aa3b2']));
  const elements = [];
  for (const f of ownFields) {
    elements.push({ data: { id: `f:${f.id}`, name: `${f.emoji ? `${f.emoji} ` : ''}${f.name}`, color: color.get(f.id), tone: 'field', fieldId: f.id } });
  }
  const taskIds = new Set();
  for (const t of store.tasks || []) {
    if (!color.has(t.fieldId)) continue;
    taskIds.add(t.id);
    elements.push({
      data: {
        id: `t:${t.id}`, parent: `f:${t.fieldId}`, name: t.title, color: color.get(t.fieldId),
        tone: 'task', done: t.completedAt ? 1 : 0, taskId: t.id,
      },
    });
  }
  let links = 0;
  for (const t of store.tasks || []) {
    for (const dep of dependsOnOf(t.id)) {
      if (!taskIds.has(dep)) continue;
      elements.push({ data: { id: `e:${dep}:${t.id}`, source: `t:${dep}`, target: `t:${t.id}` } });
      links++;
    }
  }
  return { elements, links };
}

function styleSheet() {
  const surface = css('--surface', '#ffffff');
  const alt = css('--surface-alt', '#f2f4f7');
  const text = css('--text', '#131a24');
  const muted = css('--muted', '#5b6472');
  const primary = css('--primary', '#2f4fd0');
  return [
    { selector: 'node', style: {
      'label': 'data(name)',
      'shape': 'round-rectangle',
      'background-color': surface,
      'border-width': 1.5,
      'border-color': 'data(color)',
      'color': text,
      'font-size': 9.5,
      'text-wrap': 'wrap',
      'text-max-width': 80,
      'width': 92,
      'height': 34,
      'padding': 4,
    } },
    { selector: 'node[tone = "field"]', style: {
      'background-color': alt,
      'background-opacity': 0.55,
      'border-width': 2,
      'font-size': 13,
      'font-weight': 600,
      'text-valign': 'top',
      'text-margin-y': -9,
      'text-max-width': 200,
      'padding': 16,
    } },
    { selector: 'node[tone = "task"]', style: { 'background-color': surface } },
    { selector: 'node[done = 1]', style: { 'opacity': 0.5, 'border-style': 'dashed' } },
    { selector: 'edge', style: {
      'width': 1.4,
      'line-color': muted,
      'opacity': 0.65,
      'target-arrow-color': muted,
      'target-arrow-shape': 'triangle',
      'arrow-scale': 0.8,
      'curve-style': 'bezier',
    } },
    { selector: 'node:selected', style: { 'border-color': primary, 'border-width': 3 } },
    /* Hover marks what belongs together. Nothing is dimmed, because the rest of
     * the drawing stays readable in both themes. */
    { selector: 'node.is-hovered', style: {
      'border-width': 3, 'underlay-color': primary, 'underlay-opacity': 0.16, 'underlay-padding': 6, 'z-index': 20,
    } },
    { selector: 'node.is-link', style: { 'border-width': 2.6, 'z-index': 15 } },
    { selector: 'edge.is-link', style: {
      'line-color': primary, 'target-arrow-color': primary, 'width': 2.2, 'opacity': 1, 'z-index': 15,
    } },
  ];
}

let current = null;
let onResize = null;

/** Drop the drawing when the page goes, so it stops listening and stops memory use. */
export function destroyGraph() {
  if (onResize) { window.removeEventListener('resize', onResize); onResize = null; }
  if (current) { current.destroy(); current = null; }
}

export async function bindGraph({ openTask } = {}) {
  const root = document.getElementById('graph-root');
  if (!root) return;
  destroyGraph();
  root.innerHTML = '<p class="small muted" style="padding:14px;margin:0">Loading the graph…</p>';

  try {
    await ensureLibs();
  } catch (err) {
    root.innerHTML = `<p class="small" style="padding:14px;margin:0">${esc(err.message)}</p>`;
    return;
  }
  // The person may have left while the library loaded.
  if (document.getElementById('graph-root') !== root) return;
  const cytoscape = window.cytoscape;
  if (!cytoscape) {
    root.innerHTML = '<p class="small" style="padding:14px;margin:0">The graph library did not load.</p>';
    return;
  }

  root.innerHTML = '';
  const { elements, links } = buildElements();
  if (!elements.some((e) => e.data.tone === 'task')) {
    root.innerHTML = '<p class="small muted" style="padding:14px;margin:0">No tasks to draw yet. Add a task to a field to see its links.</p>';
    return;
  }

  const cy = cytoscape({
    container: root,
    elements,
    style: styleSheet(),
    // One wheel notch should change the zoom by a clear step; 0.2 was too slow.
    wheelSensitivity: 2,
    minZoom: 0.12,
    maxZoom: 2.5,
    boxSelectionEnabled: false,
    layout: {
      name: 'klay',
      animate: false,
      fit: true,
      padding: 24,
      klay: {
        direction: 'RIGHT',
        spacing: 18,
        borderSpacing: 14,
        edgeRouting: 'ORTHOGONAL',
        // Pack the fields next to each other instead of one long column.
        aspectRatio: 1.8,
      },
    },
  });

  current = cy;
  onResize = () => { cy.resize(); cy.fit(undefined, 24); };
  window.addEventListener('resize', onResize);

  cy.on('tap', 'node[tone = "task"]', (ev) => {
    const id = ev.target.data('taskId');
    if (id && openTask) openTask(id);
  });
  cy.on('tap', 'node[tone = "field"]', (ev) => {
    cy.animate({ fit: { eles: ev.target, padding: 40 } }, { duration: 300 });
  });
  /*
   * Hover: mark the node and its links, once per frame. Moving from one node to
   * the next fires mouseout and then mouseover, so the paint waits for the node
   * under the pointer at the end of the frame, in one batch. The rest of the
   * drawing is not faded: a dimmed graph was hard to read, and a task with no
   * links left nothing clear at all.
   */
  let hovered = null;
  let hoverFrame = 0;
  let painted = null;
  const paintHover = () => {
    hoverFrame = 0;
    if (current !== cy) return;
    cy.batch(() => {
      if (painted) painted.removeClass('is-hovered is-link');
      painted = null;
      if (!hovered) return;
      const links = hovered.connectedEdges();
      const neighbours = hovered.neighborhood();
      painted = hovered.union(links).union(neighbours);
      hovered.addClass('is-hovered');
      links.addClass('is-link');
      neighbours.addClass('is-link');
    });
  };
  const queueHover = () => {
    if (!hoverFrame) hoverFrame = requestAnimationFrame(paintHover);
  };
  cy.on('mouseover', 'node', (ev) => {
    if (hovered === ev.target) return;
    hovered = ev.target;
    queueHover();
  });
  cy.on('mouseout', 'node', () => {
    if (!hovered) return;
    hovered = null;
    queueHover();
  });

  const center = () => ({ x: root.clientWidth / 2, y: root.clientHeight / 2 });
  document.querySelectorAll('[data-graph-zoom]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.graphZoom;
      if (act === 'in') cy.zoom({ level: cy.zoom() * 1.25, renderedPosition: center() });
      else if (act === 'out') cy.zoom({ level: cy.zoom() / 1.25, renderedPosition: center() });
      else cy.animate({ fit: { eles: cy.elements(), padding: 26 } }, { duration: 250 });
    });
  });

  const zoomLabel = document.getElementById('graph-zoom-label');
  const showZoom = () => { if (zoomLabel) zoomLabel.textContent = Math.round(cy.zoom() * 100) + '%'; };
  cy.on('zoom', showZoom);
  showZoom();

  const granLabel = document.getElementById('graph-gran-label');
  if (granLabel) granLabel.textContent = `${store.tasks.length} tasks · ${links} links · drag to pan`;
}
