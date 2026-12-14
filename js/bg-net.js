// 动态星座/粒子连线背景（参考 wanglab-website 的 NetCanvas 效果）
// 支持 dark（深蓝导航/登录背景）与 light（浅色学术网格底纹背景），自动适配 DPR、省电休眠与减弱动态偏好。

const instances = new Map(); // HTMLCanvasElement -> controller
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

const THEMES = {
  dark: {
    node: 'rgba(186, 224, 255, ',
    bright: 'rgba(103, 195, 255, ',
    warm: 'rgba(255, 163, 94, ',
    line: 'rgba(125, 195, 255, ',
    mouseLine: 'rgba(103, 200, 255, ',
    maxLineAlpha: 0.24,
    mouseAlpha: 0.38,
    linkDist: 145,
    mouseDist: 175,
    speed: 0.28,
    baseCount: 44,
    interactive: true,
  },
  light: {
    node: 'rgba(11, 94, 178, ',
    bright: 'rgba(34, 139, 230, ',
    warm: 'rgba(245, 124, 64, ',
    line: 'rgba(11, 94, 178, ',
    mouseLine: 'rgba(11, 94, 178, ',
    maxLineAlpha: 0.085,
    mouseAlpha: 0.14,
    linkDist: 155,
    mouseDist: 150,
    speed: 0.16,
    baseCount: 34,
    interactive: false,
  },
};

function createController(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const themeName = canvas.dataset.theme === 'dark' ? 'dark' : 'light';
  const cfg = THEMES[themeName];
  const density = Math.max(0.2, Math.min(1.5, parseFloat(canvas.dataset.density) || 0.6));

  let w = 0;
  let h = 0;
  let dpr = 1;
  let nodes = [];
  let raf = 0;
  let destroyed = false;
  const pointer = { x: -9999, y: -9999, active: false };

  function seedNodes() {
    const area = Math.max(1, w * h);
    const target = Math.max(14, Math.min(90, Math.round((area / 28000) * density * (cfg.baseCount / 36))));
    const next = [];
    for (let i = 0; i < target; i++) {
      const prev = nodes[i];
      const angle = Math.random() * Math.PI * 2;
      const spd = (0.35 + Math.random() * 0.65) * cfg.speed;
      const roll = Math.random();
      const kind = roll < 0.12 ? 'warm' : roll < 0.34 ? 'bright' : 'node';
      next.push(prev ? {
        ...prev,
        x: Math.min(w, Math.max(0, prev.x)),
        y: Math.min(h, Math.max(0, prev.y)),
      } : {
        x: Math.random() * w,
        y: Math.random() * h,
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd,
        r: kind === 'node' ? 1.1 + Math.random() * 1.3 : 1.7 + Math.random() * 1.5,
        a: themeName === 'dark' ? (kind === 'node' ? 0.32 + Math.random() * 0.35 : 0.62 + Math.random() * 0.3)
          : (kind === 'node' ? 0.13 + Math.random() * 0.14 : 0.22 + Math.random() * 0.16),
        kind,
        phase: Math.random() * Math.PI * 2,
      });
    }
    nodes = next;
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    w = Math.max(1, Math.round(rect.width));
    h = Math.max(1, Math.round(rect.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seedNodes();
    draw(0, true);
  }

  function draw(now = 0, staticFrame = false) {
    ctx.clearRect(0, 0, w, h);
    const linkDist2 = cfg.linkDist * cfg.linkDist;
    const mouseDist2 = cfg.mouseDist * cfg.mouseDist;

    if (!staticFrame) {
      for (const p of nodes) {
        p.x += p.vx;
        p.y += p.vy;
        if (p.x < -12) p.x = w + 12;
        else if (p.x > w + 12) p.x = -12;
        if (p.y < -12) p.y = h + 12;
        else if (p.y > h + 12) p.y = -12;
      }
    }

    // 节点间连线
    ctx.lineWidth = themeName === 'dark' ? 0.85 : 0.75;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < linkDist2) {
          const ratio = 1 - Math.sqrt(d2) / cfg.linkDist;
          const alpha = ratio * ratio * cfg.maxLineAlpha;
          ctx.strokeStyle = `${cfg.line}${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      if (cfg.interactive && pointer.active) {
        const dx = a.x - pointer.x;
        const dy = a.y - pointer.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < mouseDist2) {
          const ratio = 1 - Math.sqrt(d2) / cfg.mouseDist;
          const alpha = ratio * cfg.mouseAlpha;
          ctx.strokeStyle = `${cfg.mouseLine}${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }
      }
    }

    // 节点与柔光晕
    const pulseT = now * 0.0014;
    for (const p of nodes) {
      const pulse = staticFrame ? 1 : (0.85 + 0.15 * Math.sin(pulseT + p.phase));
      const alpha = Math.min(1, p.a * pulse);
      const prefix = cfg[p.kind];
      if (p.kind !== 'node' && themeName === 'dark') {
        const glow = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 4.5);
        glow.addColorStop(0, `${prefix}${(alpha * 0.42).toFixed(3)})`);
        glow.addColorStop(1, `${prefix}0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = `${prefix}${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function tick(now) {
    if (destroyed || !canvas.isConnected) { destroy(); return; }
    if (!document.hidden && !reducedMotion?.matches) draw(now, false);
    raf = requestAnimationFrame(tick);
  }

  const host = canvas.parentElement;
  const onMove = (e) => {
    const r = canvas.getBoundingClientRect();
    pointer.x = e.clientX - r.left;
    pointer.y = e.clientY - r.top;
    pointer.active = pointer.x >= 0 && pointer.y >= 0 && pointer.x <= r.width && pointer.y <= r.height;
  };
  const onLeave = () => { pointer.active = false; };
  if (cfg.interactive && host) {
    host.addEventListener('pointermove', onMove, { passive: true });
    host.addEventListener('pointerleave', onLeave);
  }

  const ro = new ResizeObserver(() => { if (!destroyed) resize(); });
  ro.observe(canvas);
  resize();
  if (!reducedMotion?.matches) raf = requestAnimationFrame(tick);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cancelAnimationFrame(raf);
    ro.disconnect();
    if (cfg.interactive && host) {
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
    }
    instances.delete(canvas);
  }

  return { destroy };
}

export function mountNetCanvases(scope = document) {
  for (const [el, ctrl] of [...instances.entries()]) {
    if (!el.isConnected) ctrl.destroy();
  }
  scope.querySelectorAll('canvas[data-net]').forEach((canvas) => {
    if (!instances.has(canvas)) {
      const ctrl = createController(canvas);
      if (ctrl) instances.set(canvas, ctrl);
    }
  });
}
