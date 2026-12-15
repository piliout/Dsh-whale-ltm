// lib/graph.js —— 纯函数记忆网络 HTML 生成器（直接读取真实 entity / memory_edge / memory_item）。

export function buildGraphHtml(db, { limitNodes = 200, now = Date.now() } = {}) {
  const entities = db.prepare('SELECT id, kind, name, is_owner, interaction_count FROM entity ORDER BY interaction_count DESC LIMIT ?').all(limitNodes);
  const edges = db.prepare('SELECT src, dst, kind, weight FROM memory_edge ORDER BY weight DESC LIMIT ?').all(limitNodes * 2);
  const items = db.prepare(`
    SELECT id, kind, domain, content, anchor, importance
    FROM memory_item
    WHERE status = 'active'
      AND entrusted = 0
      AND confidentiality <= 2
      AND (secret_tags = '[]' OR secret_tags = '')
      AND (valid_to IS NULL OR valid_to > ?)
    ORDER BY anchor DESC, importance DESC
    LIMIT 80
  `).all(now);

  const dataJson = JSON.stringify({ entities, edges, items }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Whale LTM v2 记忆网络</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; }
  header { padding: 12px 16px; border-bottom: 1px solid #334155; display: flex; gap: 16px; align-items: baseline; }
  canvas { width: 100vw; height: calc(100vh - 52px); display: block; }
  .meta { color: #94a3b8; font-size: 13px; }
</style>
</head>
<body>
<header>
  <strong>Whale LTM v2 记忆网络</strong>
  <span class="meta">实体 ${entities.length} · 边 ${edges.length} · 记忆 ${items.length}</span>
</header>
<canvas id="c"></canvas>
<script>
const DATA = ${dataJson};
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');

const nodes = [
  ...DATA.entities.map((e) => ({ id: e.id, label: e.name || e.id, color: e.is_owner ? '#f59e0b' : '#38bdf8', r: 6 + Math.min(10, Math.log1p(e.interaction_count || 0) * 2) })),
  ...DATA.items.map((m) => ({ id: 'mem:' + m.id, label: m.content.slice(0, 14), color: m.anchor ? '#ef4444' : '#a78bfa', r: m.anchor ? 7 : 4 })),
];

function render() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight - 52;
  const pos = new Map();
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  nodes.forEach((n, i) => {
    const a = (i / Math.max(1, nodes.length)) * Math.PI * 2;
    const rad = Math.min(canvas.width, canvas.height) * (0.18 + (i % 5) * 0.06);
    pos.set(n.id, { x: cx + Math.cos(a) * rad, y: cy + Math.sin(a) * rad });
  });
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(148,163,184,0.28)';
  ctx.lineWidth = 1;
  for (const e of DATA.edges) {
    const a = pos.get(e.src), b = pos.get(e.dst);
    if (!a || !b) continue;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  ctx.font = '11px system-ui, sans-serif';
  for (const n of nodes) {
    const p = pos.get(n.id);
    ctx.fillStyle = n.color;
    ctx.beginPath(); ctx.arc(p.x, p.y, n.r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(n.label, p.x + n.r + 3, p.y + 4);
  }
}
render();
window.addEventListener('resize', render);
</script>
</body>
</html>`;
}
