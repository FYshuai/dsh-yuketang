/**
 * dsh-yuketang —— 浏览器半端：雨课堂可视化操控面板 + 操作过程日志。
 *
 * 挂在 DSH 设置页的「雨课堂」一节。所有动作打到宿主那几条 /dsh-yuketang/* 路由上，
 * 真正的逻辑在宿主半边（index.js + lib/）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-yuketang',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const B = '/dsh-yuketang'

    const getState = (since) =>
      fetch(B + '/state' + (since ? `?since=${encodeURIComponent(since)}` : ''), { cache: 'no-store' })
        .then((r) => r.json())
        .catch(() => null)

    const act = (body) =>
      fetch(B + '/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
        .then((r) => r.json())
        .catch((e) => ({ ok: false, error: String(e) }))

    /* dshmarket 的公开更新 API（同源，自带 DSH 登录 cookie） */
    const MK = '/dsh-market/api/v1'
    const PKG = 'dsh-yuketang'
    const mget = (url) =>
      fetch(url, { cache: 'no-store', headers: { accept: 'application/json' } })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
        .catch((e) => ({ status: 0, body: null, error: String((e && e.message) || e) }))
    const mpost = (url, body) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body || {}),
      })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
        .catch((e) => ({ status: 0, body: null, error: String((e && e.message) || e) }))

    function fmtTime(t) {
      if (!t) return '—'
      const n = Number(t)
      if (!n) return '—'
      return new Date(n < 1e12 ? n * 1000 : n).toLocaleString('zh-CN')
    }

    /** 只比较 major.minor.patch，够用来判断「npm 上有更新」 */
    function cmpVer(a, b) {
      const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
      const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
      for (let i = 0; i < 3; i++) {
        const x = pa[i] || 0
        const y = pb[i] || 0
        if (x !== y) return x > y ? 1 : -1
      }
      return 0
    }

    function fmtShort(t) {
      if (!t) return ''
      const n = Number(t)
      if (!n) return ''
      const d = new Date(n < 1e12 ? n * 1000 : n)
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      const hh = String(d.getHours()).padStart(2, '0')
      const mi = String(d.getMinutes()).padStart(2, '0')
      return `${mm}-${dd} ${hh}:${mi}`
    }

    function dueTs(t) {
      const n = Number(t)
      if (!n) return Infinity
      return n < 1e12 ? n * 1000 : n
    }

    function dueInfo(t) {
      const ts = dueTs(t)
      if (ts === Infinity) return { text: '无截止', tone: 'dim', ts }
      const diff = ts - Date.now()
      if (diff < 0) return { text: '已过期', tone: 'err', ts }
      const h = diff / 3600000
      if (h < 24) return { text: `剩 ${Math.max(1, Math.round(h))} 小时`, tone: 'err', ts }
      const d = diff / 86400000
      if (d < 3) return { text: `剩 ${Math.ceil(d)} 天`, tone: 'warn', ts }
      return { text: fmtShort(ts), tone: 'dim', ts }
    }

    const byDue = (a, b) => {
      const x = dueTs(a.deadline)
      const y = dueTs(b.deadline)
      if (x === y) return 0
      return x - y
    }

    function qKind(p) {
      const s = `${p.type || ''} ${p.typeText || ''}`
      if (/FillBlank|填空/.test(s)) return 'fill'
      if (/Judg|判断/.test(s)) return 'judge'
      if (/Multiple|多选/.test(s)) return 'multi'
      if (/ShortAnswer|主观|简答|问答|论述|计算|解答|证明|程序|实验|设计/.test(s)) return 'essay'
      return 'single'
    }

    /** 把文本里的 [[IMG:url]] 标记渲染成图片，其余按文本原样 */
    function richNodes(text, keyPrefix) {
      const s = String(text || '')
      const parts = s.split(/(\[\[IMG:[^\]]+\]\])/g)
      const out = []
      parts.forEach((part, i) => {
        const m = /^\[\[IMG:([^\]]+)\]\]$/.exec(part)
        if (m) {
          out.push(h('img', { key: `${keyPrefix}-${i}`, className: 'ykt-img', src: m[1], alt: '题目图片', title: '点击放大查看' }))
        } else if (part) {
          out.push(part)
        }
      })
      return out
    }

    const CSS = `
.ykt-root{
  --ykt-fg:var(--dsw-alias-label-primary,#1f2328);
  --ykt-fg2:var(--dsw-alias-label-secondary,#6b7280);
  --ykt-fg3:var(--dsw-alias-label-tertiary,#9aa0a6);
  --ykt-bg:var(--dsw-alias-bg-base,#f5f6f8);
  --ykt-card:var(--dsw-alias-bg-layer-1,#ffffff);
  --ykt-border:var(--dsw-alias-border-l2,rgba(0,0,0,.10));
  --ykt-border-strong:var(--dsw-alias-border-l4,rgba(0,0,0,.2));
  --ykt-hover:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));
  --ykt-accent:var(--dsw-alias-button-info-fill,#247bbf);
  --ykt-accent-hover:var(--dsw-alias-button-info-hover,#1d6aa5);
  --ykt-ok:var(--dsw-alias-state-success-primary,#15803d);
  --ykt-err:var(--dsw-alias-state-error-primary,#c0392b);
  --ykt-warn:#b45309;
  --ykt-info:var(--dsw-alias-state-business-primary,#247bbf);
  --ykt-on-accent:var(--dsw-alias-label-on-color,#fff);
  --ykt-shadow:0 2px 4px rgba(0,0,0,.05),0 10px 28px rgba(0,0,0,.06);
  --ykt-grad:linear-gradient(90deg,var(--ykt-accent),#8b5cf6 60%,#ec4899);
  --ykt-radius:14px;
  position:relative;max-width:1320px;margin:0 auto;padding:18px 22px 48px;font-size:13.5px;line-height:1.68;
  color:var(--ykt-fg);background:var(--ykt-bg);border-radius:16px;overflow:hidden;
  transition:background .4s,color .4s;
}
.ykt-root[data-theme="dark"]{
  --ykt-fg:#e6e8eb;--ykt-fg2:#9aa0a6;--ykt-fg3:#6b7280;
  --ykt-bg:#151517;--ykt-card:#1f1f21;
  --ykt-border:rgba(255,255,255,.12);--ykt-border-strong:rgba(255,255,255,.22);
  --ykt-hover:rgba(255,255,255,.08);
  --ykt-accent:#7aaaff;--ykt-accent-hover:#5f8fe0;
  --ykt-ok:#4ade80;--ykt-err:#f87171;--ykt-warn:#fbbf24;--ykt-info:#7aaaff;
  --ykt-on-accent:#0d1117;
  --ykt-shadow:0 1px 2px rgba(0,0,0,.4),0 8px 26px rgba(0,0,0,.35);
  --ykt-grad:linear-gradient(90deg,#7aaaff,#a78bfa 60%,#f0a8d0);
}
/* ---------- 八重樱 · 樱白巫女：樱粉 / 绯红 / 樱白 ---------- */
.ykt-root[data-theme="yae"]{
  --ykt-fg:#3a1c28;--ykt-fg2:#77505f;--ykt-fg3:#8d6474;
  --ykt-bg:radial-gradient(640px 380px at 86% -10%,rgba(255,208,229,.95),transparent 70%),radial-gradient(520px 360px at -8% 38%,rgba(255,224,238,.85),transparent 72%),linear-gradient(168deg,#fffbfc 0%,#ffeff6 40%,#ffe2ee 76%,#ffd7e8 100%);
  --ykt-card:rgba(255,255,255,.90);--ykt-card-solid:#fffdfe;
  --ykt-border:rgba(196,86,124,.22);--ykt-border-strong:rgba(184,66,108,.45);
  --ykt-hover:rgba(201,61,104,.09);
  --ykt-accent:#c93d68;--ykt-accent-hover:#ab2f57;
  --ykt-ok:#1c8557;--ykt-err:#bd2c3d;--ykt-warn:#9a570e;--ykt-info:#a03a6a;
  --ykt-on-accent:#fff;
  --ykt-shadow:0 1px 2px rgba(160,80,110,.08),0 12px 30px rgba(200,110,145,.16);
  --ykt-grad:linear-gradient(90deg,#c93d68,#9c4bb8 52%,#e07a9e);
  --ykt-focus:0 0 0 2px rgba(201,61,104,.30);
  --ykt-title-grad:linear-gradient(90deg,#b9305a,#8f3d7b 52%,#c9557f);
  --ykt-chip-bg:rgba(255,255,255,.55);
}
.ykt-root[data-theme="yae"] .ykt-card,
.ykt-root[data-theme="yae"] .ykt-fold{
  background:linear-gradient(180deg,rgba(255,255,255,.95) 0%,rgba(255,245,250,.88) 100%);
  border-color:rgba(196,86,124,.26);
}
.ykt-root[data-theme="yae"] .ykt-tabs{background:rgba(255,255,255,.86)}
.ykt-root[data-theme="yae"] .ykt-tab.on{background:linear-gradient(135deg,#c93d68,#9c4bb8);color:#fff}
.ykt-root[data-theme="yae"] .ykt-btn.primary{background:linear-gradient(135deg,#c93d68,#a8355c);border-color:transparent}
.ykt-root[data-theme="yae"] .ykt-btn.primary:hover:not(:disabled){background:linear-gradient(135deg,#b02f59,#93284d)}
.ykt-root[data-theme="yae"] .ykt-crest{background:rgba(255,255,255,.88);color:#c93d68}
.ykt-root[data-theme="yae"] .ykt-deco{
  background:radial-gradient(360px 360px at 92% -6%,rgba(255,255,255,.9),rgba(255,214,232,.35) 46%,transparent 70%),radial-gradient(260px 260px at 8% 82%,rgba(255,214,232,.42),transparent 70%);
}
/* ---------- 大月下 · 月下誓约：血月夜色 / 绯红 / 金 ---------- */
.ykt-root[data-theme="luna"]{
  --ykt-fg:#f4e9ee;--ykt-fg2:#c4abb9;--ykt-fg3:#b79bab;
  --ykt-bg:radial-gradient(900px 460px at 84% -12%,rgba(214,70,110,.34),transparent 62%),radial-gradient(620px 440px at 6% 108%,rgba(118,58,150,.32),transparent 70%),linear-gradient(165deg,#120a16 0%,#1a0d1c 46%,#24101f 78%,#2a0f1c 100%);
  --ykt-card:rgba(30,17,32,.86);--ykt-card-solid:#1d1120;
  --ykt-border:rgba(232,190,150,.22);--ykt-border-strong:rgba(232,190,150,.46);
  --ykt-hover:rgba(240,170,200,.10);
  --ykt-accent:#e8567f;--ykt-accent-hover:#f06d92;
  --ykt-ok:#5fe0b4;--ykt-err:#ff7b8a;--ykt-warn:#f0c674;--ykt-info:#c8a8ff;
  --ykt-on-accent:#210814;
  --ykt-shadow:0 2px 6px rgba(0,0,0,.5),0 18px 40px rgba(120,30,70,.35);
  --ykt-grad:linear-gradient(90deg,#f8ecf2,#e9b3c8 48%,#d9a45c);
  --ykt-focus:0 0 0 2px rgba(232,86,127,.35);
  --ykt-title-grad:linear-gradient(90deg,#f8ecf2,#e9b3c8 48%,#d9a45c);
  --ykt-chip-bg:rgba(18,9,20,.5);
}
.ykt-root[data-theme="luna"] .ykt-card,
.ykt-root[data-theme="luna"] .ykt-fold{
  background:linear-gradient(180deg,rgba(40,22,44,.88) 0%,rgba(24,13,26,.90) 100%);
  border-color:rgba(232,190,150,.24);
  backdrop-filter:blur(6px) saturate(120%);
}
.ykt-root[data-theme="luna"] .ykt-tabs{background:rgba(26,14,28,.72)}
.ykt-root[data-theme="luna"] .ykt-tab.on{background:linear-gradient(135deg,#e8567f,#b3325a);color:#210814}
.ykt-root[data-theme="luna"] .ykt-btn.primary{background:linear-gradient(135deg,#e8567f,#b3325a);border-color:transparent}
.ykt-root[data-theme="luna"] .ykt-btn.primary:hover:not(:disabled){background:linear-gradient(135deg,#f06d92,#c53c66)}
.ykt-root[data-theme="luna"] .ykt-crest{background:rgba(22,11,24,.72);color:#e9c48c}
.ykt-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.ykt-title{font-size:19px;font-weight:700;letter-spacing:.2px;background:var(--ykt-title-grad,linear-gradient(90deg,var(--ykt-accent),#8b5cf6 60%,#ec4899));-webkit-background-clip:text;background-clip:text;color:transparent}
.ykt-sub{font-size:12px;color:var(--ykt-fg2);margin-top:2px}
.ykt-pill{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid var(--ykt-border);background:var(--ykt-chip-bg,transparent);white-space:nowrap}
.ykt-pill.ok{color:var(--ykt-ok);border-color:currentColor}
.ykt-pill.warn{color:var(--ykt-warn);border-color:currentColor}
.ykt-pill.err{color:var(--ykt-err);border-color:currentColor}
.ykt-pill.dim{color:var(--ykt-fg2)}
.ykt-steps{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}
.ykt-step{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:2px 9px;border-radius:999px;border:1px solid var(--ykt-border);color:var(--ykt-fg2)}
.ykt-step .n{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;font-size:10px;background:var(--ykt-border)}
.ykt-step.done{color:var(--ykt-ok);border-color:currentColor}
.ykt-step.done .n{background:currentColor;color:var(--ykt-on-accent)}
.ykt-step.now{color:var(--ykt-fg);border-color:var(--ykt-fg);font-weight:600}
.ykt-card{border:1px solid var(--ykt-border);border-radius:10px;padding:12px 14px;margin-bottom:12px;background:var(--ykt-card);box-shadow:var(--ykt-shadow)}
.ykt-card-h{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.ykt-card-t{font-size:13.5px;font-weight:650}
.ykt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ykt-btn{border:1px solid var(--ykt-border-strong);border-radius:7px;padding:4px 11px;font-size:12.5px;line-height:1.6;cursor:pointer;background:transparent;color:var(--ykt-fg);transition:background .12s,border-color .12s}
.ykt-btn:hover:not(:disabled){background:var(--ykt-hover)}
.ykt-btn:disabled{opacity:.45;cursor:not-allowed}
.ykt-btn.primary{background:var(--ykt-accent);color:var(--ykt-on-accent);border-color:transparent}
.ykt-btn.primary:hover:not(:disabled){background:var(--ykt-accent-hover)}
.ykt-btn.danger{color:var(--ykt-err);border-color:currentColor}
.ykt-select{border:1px solid var(--ykt-border-strong);border-radius:7px;padding:4px 8px;font-size:12.5px;background:var(--ykt-card-solid,var(--ykt-card));color:var(--ykt-fg);max-width:100%;flex:1 1 260px;min-width:180px}
.ykt-input{border:1px solid var(--ykt-border-strong);border-radius:7px;padding:5px 9px;font-size:12.5px;background:var(--ykt-card-solid,transparent);color:var(--ykt-fg);flex:1 1 220px;min-width:150px;outline:none}
.ykt-input:focus,.ykt-select:focus{border-color:var(--ykt-accent);box-shadow:var(--ykt-focus,0 0 0 2px rgba(36,123,191,.28))}
.ykt-root input[type="checkbox"]{accent-color:var(--ykt-accent)}
.ykt-root ::selection{background:var(--ykt-accent);color:var(--ykt-on-accent)}
.ykt-area{width:100%;box-sizing:border-box;resize:vertical;font-family:inherit;line-height:1.6;min-height:70px}
.ykt-pic{position:relative;display:inline-flex;align-items:center;border:1px solid var(--ykt-border);border-radius:7px;padding:2px;background:var(--ykt-card)}
.ykt-pic img{width:56px;height:56px;object-fit:cover;border-radius:5px;display:block}
.ykt-pic-x{position:absolute;top:-6px;right:-6px;width:18px;height:18px;line-height:16px;padding:0;border-radius:50%;border:1px solid var(--ykt-border-strong);background:var(--ykt-card);color:var(--ykt-err);font-size:12px;cursor:pointer}
.ykt-btn-lite{display:inline-flex;align-items:center;border:1px solid var(--ykt-border-strong);border-radius:7px;padding:4px 11px;font-size:12.5px;line-height:1.6;cursor:pointer;color:var(--ykt-fg);transition:background .12s}
.ykt-btn-lite:hover{background:var(--ykt-hover)}
.ykt-dim{color:var(--ykt-fg2);font-size:12px}
.ykt-update{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}
.ykt-update-btn{font-size:11.5px;padding:2px 8px;border-radius:999px}
.ykt-err{color:var(--ykt-err);font-size:12px}
.ykt-item{border:1px solid var(--ykt-border);border-radius:8px;padding:8px 10px;margin-bottom:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ykt-item.sel{border-color:var(--ykt-accent)}
.ykt-item.urgent{border-color:var(--ykt-err);background:color-mix(in srgb,var(--ykt-err) 6%,transparent)}
.ykt-item-tag{font-size:11px;color:var(--ykt-fg2);white-space:nowrap}
.ykt-item-t{font-weight:600;flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.ykt-bar{height:4px;border-radius:999px;background:var(--ykt-border);overflow:hidden;flex:1 1 80px;min-width:60px;max-width:120px}
.ykt-bar>i{display:block;height:100%;background:var(--ykt-ok);border-radius:999px}
.ykt-q{padding:10px 0;border-bottom:1px dashed var(--ykt-border)}
.ykt-q:last-child{border-bottom:none}
.ykt-q-h{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px}
.ykt-q-n{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;border-radius:6px;font-size:11px;font-weight:700;background:var(--ykt-border)}
.ykt-q-body{white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:6px}
.ykt-img{display:inline-block;max-width:100%;height:auto;vertical-align:middle;margin:2px 0;border-radius:4px;background:#fff;padding:1px;cursor:zoom-in}
.ykt-pic img,.ykt-qr-big{cursor:zoom-in}
.ykt-lightbox{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.86);display:flex;align-items:center;justify-content:center;padding:24px;cursor:zoom-out}
.ykt-lightbox img{max-width:96vw;max-height:92vh;object-fit:contain;border-radius:6px;background:#fff;box-shadow:0 10px 48px rgba(0,0,0,.6)}
.ykt-lightbox-x{position:fixed;top:14px;right:20px;width:36px;height:36px;border-radius:50%;border:none;background:rgba(255,255,255,.16);color:#fff;font-size:20px;line-height:1;cursor:pointer}
.ykt-lightbox-x:hover{background:rgba(255,255,255,.3)}
.ykt-lightbox-hint{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);color:rgba(255,255,255,.75);font-size:12px;pointer-events:none}
.ykt-opts{display:flex;flex-direction:column;gap:4px;margin-bottom:6px}
.ykt-opt{display:flex;gap:7px;align-items:flex-start;text-align:left;border:1px solid var(--ykt-border);border-radius:7px;padding:5px 9px;font-size:12.5px;line-height:1.55;cursor:pointer;background:transparent;color:var(--ykt-fg);transition:background .12s,border-color .12s}
.ykt-opt:hover{background:var(--ykt-hover)}
.ykt-opt.on{border-color:var(--ykt-accent);background:var(--ykt-hover)}
.ykt-opt .k{font-weight:700;flex:0 0 auto}
.ykt-opt .v{overflow-wrap:anywhere}
.ykt-log{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.7;white-space:pre-wrap;word-break:break-all;max-height:320px;overflow:auto}
.ykt-log .ln{display:flex;gap:8px}
.ykt-log .tm{color:var(--ykt-fg2);flex:0 0 auto}
.ykt-log .kd{flex:0 0 auto;color:var(--ykt-fg2)}
.ykt-log .tx{flex:1 1 auto;min-width:0}
.ykt-empty{color:var(--ykt-fg2);font-size:12px;padding:4px 0}
.ykt-qr{width:170px;height:170px;border:1px solid var(--ykt-border);border-radius:8px;background:#fff;padding:4px}
.ykt-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto}
.ykt-dot.c0{background:#3b82f6}.ykt-dot.c1{background:#8b5cf6}.ykt-dot.c2{background:#ec4899}.ykt-dot.c3{background:#f59e0b}
.ykt-dot.c4{background:#10b981}.ykt-dot.c5{background:#06b6d4}.ykt-dot.c6{background:#ef4444}.ykt-dot.c7{background:#84cc16}
.ykt-details{border:1px solid var(--ykt-border);border-radius:8px;margin-bottom:6px;overflow:hidden}
.ykt-details>summary{cursor:pointer;padding:7px 10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;list-style:none;font-size:12.5px}
.ykt-details>summary::-webkit-details-marker{display:none}
.ykt-details[open]>summary{border-bottom:1px solid var(--ykt-border)}
.ykt-details-body{padding:6px 10px}
.ykt-fold{border:1px solid var(--ykt-border);border-radius:10px;margin-bottom:12px;background:var(--ykt-card);box-shadow:var(--ykt-shadow);overflow:hidden}
.ykt-fold>summary{cursor:pointer;list-style:none;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;font-size:13.5px;font-weight:650}
.ykt-fold>summary::-webkit-details-marker{display:none}
.ykt-fold>summary::before{content:'▸';font-size:12px;color:var(--ykt-fg2);transition:transform .15s;display:inline-block}
.ykt-fold[open]>summary::before{transform:rotate(90deg)}
.ykt-fold[open]>summary{border-bottom:1px solid var(--ykt-border)}
.ykt-fold-body{padding:10px 14px;animation:ykt-in .28s cubic-bezier(.2,.7,.3,1) both}
.ykt-fold-extra{margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-weight:400}

/* ---------- 主题装饰 & 动画 ---------- */
.ykt-deco{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:0;border-radius:16px}
.ykt-inner{position:relative;z-index:1}
.ykt-petal{position:absolute;top:-24px;width:10px;height:12px;border-radius:70% 30% 65% 35%;opacity:.55;
  background:linear-gradient(140deg,#f7a8c4,#e0648e);animation:ykt-fall linear infinite;will-change:top,transform,opacity}
@keyframes ykt-fall{
  0%{top:-24px;transform:translate3d(0,0,0) rotate(0deg);opacity:0}
  10%{opacity:.6}
  100%{top:100%;transform:translate3d(var(--ykt-drift,60px),0,0) rotate(420deg);opacity:0}
}
.ykt-star{position:absolute;width:2px;height:2px;border-radius:50%;background:#f6e6d8;opacity:.5;animation:ykt-twinkle 3.4s ease-in-out infinite}
@keyframes ykt-twinkle{0%,100%{opacity:.15;transform:scale(.8)}50%{opacity:.85;transform:scale(1.25)}}
.ykt-moon{position:absolute;right:5%;top:-64px;width:214px;height:214px;border-radius:50%;
  background:radial-gradient(circle at 36% 32%,#fff6f8 0%,#f6d3dd 30%,#d6587a 56%,#a12b52 66%,rgba(150,30,70,.14) 69%,transparent 70%);
  filter:drop-shadow(0 0 46px rgba(232,70,110,.45));opacity:.62;animation:ykt-breathe 9s ease-in-out infinite}
@keyframes ykt-breathe{0%,100%{transform:scale(1);opacity:.54}50%{transform:scale(1.05);opacity:.68}}
.ykt-branch{position:absolute;right:-18px;top:-18px;width:min(360px,44%);height:auto;opacity:.62;pointer-events:none}
.ykt-root[data-theme="luna"] .ykt-petal{background:linear-gradient(140deg,#c23a5e,#5d1229);opacity:.42}
.ykt-root[data-theme="luna"] .ykt-star{background:#f6e6d8}
.ykt-root[data-theme="luna"] .ykt-deco{background:radial-gradient(420px 420px at 88% 0%,rgba(210,60,100,.20),transparent 70%),radial-gradient(300px 300px at 4% 96%,rgba(110,50,140,.20),transparent 70%)}
.ykt-anim-in{animation:ykt-in .34s cubic-bezier(.2,.7,.3,1) both}
@keyframes ykt-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.ykt-bar>i{transition:width .5s cubic-bezier(.2,.7,.3,1);position:relative}
.ykt-bar>i::after{content:'';position:absolute;inset:0;border-radius:999px;
  background:linear-gradient(90deg,transparent,rgba(255,255,255,.5),transparent);
  animation:ykt-shimmer 1.6s linear infinite}
@keyframes ykt-shimmer{from{transform:translateX(-100%)}to{transform:translateX(100%)}}
.ykt-spin{display:inline-block;width:12px;height:12px;border-radius:50%;border:2px solid var(--ykt-border);border-top-color:var(--ykt-accent);animation:ykt-rot .8s linear infinite;vertical-align:-2px}
@keyframes ykt-rot{to{transform:rotate(360deg)}}
.ykt-toast{position:fixed;right:22px;bottom:22px;z-index:9999;padding:10px 16px;border-radius:12px;
  background:var(--ykt-card);color:var(--ykt-fg);border:1px solid var(--ykt-border-strong);box-shadow:var(--ykt-shadow);
  font-size:13px;animation:ykt-toast-in .3s cubic-bezier(.2,.7,.3,1) both;max-width:420px}
@keyframes ykt-toast-in{from{opacity:0;transform:translateY(14px) scale(.97)}to{opacity:1;transform:none}}
.ykt-theme-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.ykt-theme-btn{border:1px solid var(--ykt-border-strong);border-radius:999px;padding:2px 10px;font-size:11.5px;
  cursor:pointer;background:transparent;color:var(--ykt-fg2);transition:all .15s}
.ykt-theme-btn:hover{background:var(--ykt-hover);color:var(--ykt-fg)}
.ykt-theme-btn.on{background:var(--ykt-accent);color:var(--ykt-on-accent);border-color:transparent}
.ykt-title{background-image:var(--ykt-grad);-webkit-background-clip:text;background-clip:text;color:transparent}
.ykt-root[data-theme="yae"] .ykt-title,
.ykt-root[data-theme="luna"] .ykt-title{font-family:"Songti SC","Noto Serif SC","Source Han Serif SC",serif;letter-spacing:.6px}
.ykt-root[data-theme="yae"] .ykt-emblem{color:#c93d68}
.ykt-root[data-theme="luna"] .ykt-emblem{color:#e9c48c}

/* ---------- 简化导航 / 角色徽记 ---------- */
.ykt-tabs{display:flex;gap:4px;margin:0 0 14px;padding:4px;border-radius:12px;background:var(--ykt-card);
  border:1px solid var(--ykt-border);box-shadow:var(--ykt-shadow);width:fit-content;max-width:100%;overflow:auto}
.ykt-tab{border:none;background:transparent;color:var(--ykt-fg2);font-size:13px;line-height:1.6;padding:5px 16px;
  border-radius:9px;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s}
.ykt-tab:hover{background:var(--ykt-hover);color:var(--ykt-fg)}
.ykt-tab.on{background:var(--ykt-accent);color:var(--ykt-on-accent);font-weight:600}
.ykt-tab .badge{display:inline-block;min-width:16px;padding:0 4px;margin-left:4px;border-radius:999px;font-size:10px;
  line-height:16px;background:var(--ykt-err);color:#fff;vertical-align:1px}
.ykt-tab.on .badge{background:var(--ykt-on-accent);color:var(--ykt-accent)}
.ykt-root[data-tab="login"] .sec:not(.sec-login),
.ykt-root[data-tab="auto"] .sec:not(.sec-auto),
.ykt-root[data-tab="video"] .sec:not(.sec-video),
.ykt-root[data-tab="log"] .sec:not(.sec-log){display:none}
.ykt-qr-wrap{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap;margin-top:10px}
.ykt-qr-big{width:200px;height:200px;border:1px solid var(--ykt-border);border-radius:10px;background:#fff;padding:6px}
.ykt-site-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:4px}
.ykt-site-btn{border:1px solid var(--ykt-border-strong);border-radius:8px;padding:4px 10px;font-size:12.5px;
  cursor:pointer;background:transparent;color:var(--ykt-fg2);transition:all .15s;display:inline-flex;gap:4px;align-items:center}
.ykt-site-btn:hover{background:var(--ykt-hover);color:var(--ykt-fg)}
.ykt-site-btn.on{background:var(--ykt-accent);color:var(--ykt-on-accent);border-color:transparent;font-weight:600}
.ykt-site-tag{font-size:10px;padding:0 4px;border-radius:4px;border:1px solid currentColor;opacity:.8}
.ykt-hint{font-size:12px;color:var(--ykt-fg2);margin-top:6px;line-height:1.7}
.ykt-crest{display:inline-flex;align-items:center;gap:6px;padding:2px 10px 2px 5px;border-radius:999px;
  border:1px solid var(--ykt-border);background:var(--ykt-card);font-size:11.5px;color:var(--ykt-fg2);white-space:nowrap}
.ykt-crest svg{width:20px;height:20px;display:block}
.ykt-motto{font-size:11.5px;color:var(--ykt-fg2);font-style:italic;margin-top:2px}
.ykt-emblem{position:absolute;right:-28px;top:-30px;width:230px;height:230px;opacity:.14;pointer-events:none;
  animation:ykt-slow-spin 70s linear infinite}
.ykt-root[data-theme="yae"] .ykt-emblem,.ykt-root[data-theme="luna"] .ykt-emblem{opacity:.2}
@keyframes ykt-slow-spin{to{transform:rotate(360deg)}}
.ykt-vid{border:1px solid var(--ykt-border);border-radius:8px;padding:7px 10px;margin-bottom:6px;display:flex;
  gap:8px;align-items:center;flex-wrap:wrap}
.ykt-vid.done{border-color:color-mix(in srgb,var(--ykt-ok) 45%,transparent)}
.ykt-vid-t{font-weight:600;flex:1 1 200px;min-width:0;overflow-wrap:anywhere}
.ykt-vid-n{font-size:11.5px;color:var(--ykt-fg2);flex:0 0 auto}
.ykt-bigbar{height:8px;border-radius:999px;background:var(--ykt-border);overflow:hidden;flex:1 1 120px;min-width:80px}
.ykt-bigbar>i{display:block;height:100%;background:var(--ykt-accent);border-radius:999px;transition:width .5s cubic-bezier(.2,.7,.3,1)}
`

    /* ---------------- 主题 / 音效 / 通知：本地偏好 ---------------- */
    const THEMES = [
      { id: 'light', label: '浅色' },
      { id: 'dark', label: '深色' },
      { id: 'yae', label: '八重樱' },
      { id: 'luna', label: '大月下' },
    ]
    const PREF_KEY = 'dsh-yuketang.prefs.v1'
    const defaultPrefs = { theme: 'light', sound: true, notify: false, autoLogin: true }

    function loadPrefs() {
      try {
        const raw = localStorage.getItem(PREF_KEY)
        const v = raw ? JSON.parse(raw) : null
        if (!v || typeof v !== 'object') {
          const sysDark = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          return { ...defaultPrefs, theme: sysDark ? 'dark' : 'light' }
        }
        return { ...defaultPrefs, ...v }
      } catch {
        return { ...defaultPrefs }
      }
    }
    function savePrefs(p) {
      try { localStorage.setItem(PREF_KEY, JSON.stringify(p)) } catch {}
    }

    /** 完成任务提示音：用 WebAudio 现场合成，不用外部音频文件 */
    function playDoneSound() {
      try {
        const AC = window.AudioContext || window.webkitAudioContext
        if (!AC) return
        if (!playDoneSound.ctx) playDoneSound.ctx = new AC()
        const ctx = playDoneSound.ctx
        if (ctx.state === 'suspended') ctx.resume()
        const now = ctx.currentTime
        const notes = [523.25, 659.25, 783.99, 1046.5]
        notes.forEach((f, i) => {
          const t = now + i * 0.09
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.setValueAtTime(f, t)
          gain.gain.setValueAtTime(0.0001, t)
          gain.gain.exponentialRampToValueAtTime(0.12, t + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.42)
          osc.connect(gain).connect(ctx.destination)
          osc.start(t)
          osc.stop(t + 0.45)
        })
      } catch {}
    }

    /** 浏览器桌面通知：需用户授权；不可用就静默跳过 */
    function canNotify() {
      try {
        return typeof window.Notification === 'function' && window.Notification.permission === 'granted'
      } catch {
        return false
      }
    }
    async function ensureNotifyPermission() {
      try {
        if (typeof window.Notification !== 'function') return false
        if (window.Notification.permission === 'granted') return true
        if (window.Notification.permission === 'denied') return false
        const p = await window.Notification.requestPermission()
        return p === 'granted'
      } catch {
        return false
      }
    }
    function notifyDone(title, body) {
      if (!canNotify()) return
      try {
        const n = new window.Notification(title, { body, tag: 'dsh-yuketang' })
        setTimeout(() => { try { n.close() } catch {} }, 6000)
      } catch {}
    }

    /** 主题装饰层：八重樱樱枝落樱 / 大月下血月星屑红瓣 / 深色微星 */
    function Deco(props) {
      const theme = props.theme
      if (theme !== 'yae' && theme !== 'luna' && theme !== 'dark') return null
      const items = []
      if (theme === 'yae') {
        const xs = [[46, 30, 0.8, 0.8], [96, 18, 0.65, 0.62], [150, 32, 0.9, 0.85], [206, 22, 0.7, 0.68], [258, 44, 0.8, 0.72], [302, 52, 0.55, 0.55], [18, 64, 0.55, 0.5]]
        items.push(h('svg', { key: 'br', className: 'ykt-branch', viewBox: '0 0 320 120', 'aria-hidden': 'true' },
          h('path', { d: 'M-6 42 C 52 40 92 14 150 34 C 196 50 244 40 300 58', fill: 'none', stroke: '#a44d6e', strokeWidth: 2.6, strokeLinecap: 'round', opacity: 0.55 }),
          h('path', { d: 'M118 26 C 134 14 150 10 168 6', fill: 'none', stroke: '#a44d6e', strokeWidth: 1.8, strokeLinecap: 'round', opacity: 0.45 }),
          h('path', { d: 'M222 46 C 236 58 250 62 266 62', fill: 'none', stroke: '#a44d6e', strokeWidth: 1.8, strokeLinecap: 'round', opacity: 0.45 }),
          xs.map(([x, y, s, op], k) => h('g', { key: 'f' + k, transform: `translate(${x} ${y}) scale(${s})`, opacity: op },
            [0, 1, 2, 3, 4].map((i) => h('ellipse', { key: i, cx: 0, cy: -10, rx: 5.2, ry: 9.6, fill: '#f8b9d1', stroke: '#d76b94', strokeWidth: 0.7, transform: `rotate(${i * 72})` })),
            h('circle', { key: 'c', cx: 0, cy: 0, r: 3.2, fill: '#c93d68' }),
          )),
        ))
      }
      const petalN = theme === 'luna' ? 9 : theme === 'yae' ? 20 : 0
      for (let i = 0; i < petalN; i++) {
        const left = (i * 11.3 + 4) % 98
        const dur = 9 + ((i * 13) % 10)
        const delay = -((i * 2.7) % 14)
        const w = 7 + ((i * 5) % 7)
        items.push(h('i', {
          key: 'p' + i,
          className: 'ykt-petal',
          style: {
            left: left + '%',
            width: w + 'px',
            height: Math.round(w * 1.18) + 'px',
            animationDuration: dur + 's',
            animationDelay: delay + 's',
            ['--ykt-drift']: ((i % 5) - 2) * 42 + 'px',
          },
        }))
      }
      if (theme === 'luna' || theme === 'dark') {
        for (let i = 0; i < 30; i++) {
          const left = (i * 7.3 + 1) % 100
          const top = (i * 17.1 + 4) % 92
          items.push(h('i', {
            key: 's' + i,
            className: 'ykt-star',
            style: {
              left: left + '%',
              top: top + '%',
              animationDelay: -(i * 0.37).toFixed(2) + 's',
            },
          }))
        }
      }
      if (theme === 'luna') items.push(h('div', { key: 'moon', className: 'ykt-moon' }))
      return h('div', { className: 'ykt-deco', 'aria-hidden': 'true' }, items)
    }

    /* ---------------- 角色要素：徽记 / 签名 ---------------- */
    const THEME_ROLE = {
      yae: {
        name: '八重樱',
        title: '八重鸣神 · 樱',
        motto: '樱色之下，皆为归处。',
        svg: [
          ...[0, 1, 2, 3, 4].map((i) => h('path', {
            key: 'p' + i,
            d: 'M12 12 C 8.6 8.8 8.6 4.4 12 1.4 C 15.4 4.4 15.4 8.8 12 12 Z',
            fill: 'currentColor',
            transform: `rotate(${i * 72} 12 12)`,
          })),
          h('circle', { key: 'c', cx: 12, cy: 12, r: 2.2, fill: 'var(--ykt-accent)' }),
        ],
      },
      luna: {
        name: '月下誓约',
        title: '予爱以心 · 月痕',
        motto: '此身即誓约，月下不独行。',
        svg: [
          h('path', { key: 'm', d: 'M15.6 3.2a8.6 8.6 0 1 0 4.9 11.4A7 7 0 0 1 15.6 3.2z', fill: 'currentColor' }),
          h('path', { key: 's', d: 'M18.2 5.8l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9z', fill: 'var(--ykt-accent)' }),
        ],
      },
    }

    function Crest(props) {
      const r = THEME_ROLE[props.theme]
      if (!r) return null
      return h('span', { className: 'ykt-crest', title: `${r.name} · ${r.title}` },
        h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, r.svg),
        h('span', null, r.name),
      )
    }

    function Emblem(props) {
      const r = THEME_ROLE[props.theme]
      if (!r) return null
      return h('svg', { className: 'ykt-emblem', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, r.svg)
    }

    function Pill(props) {
      return h('span', { className: 'ykt-pill ' + (props.tone || 'dim') }, props.children)
    }

    function Btn(props) {
      const { primary, danger, className, ...rest } = props
      const cls = 'ykt-btn' + (primary ? ' primary' : '') + (danger ? ' danger' : '') + (className ? ' ' + className : '')
      return h('button', { ...rest, className: cls })
    }

    function Card(props) {
      return h('div', { className: 'ykt-card ykt-anim-in' },
        props.title || props.extra
          ? h('div', { className: 'ykt-card-h' },
              h('div', { className: 'ykt-card-t' }, props.title),
              props.extra ? h('div', { className: 'ykt-row' }, props.extra) : null,
            )
          : null,
        props.children,
      )
    }

    /** 可折叠卡片：标题栏永远是单行，点开才渲染内容 */
    function Fold(props) {
      const [open, setOpen] = React.useState(!!props.defaultOpen)
      React.useEffect(() => {
        if (props.forceOpen && !open) setOpen(true)
      }, [props.forceOpen])
      return h('details', {
        className: 'ykt-fold',
        open,
        onToggle: (e) => setOpen(e.currentTarget.open),
      },
        h('summary', null,
          h('span', { className: 'ykt-card-t' }, props.title),
          props.extra
            ? h('span', {
                className: 'ykt-fold-extra',
                onClick: (e) => e.stopPropagation(),
                onMouseDown: (e) => e.stopPropagation(),
              }, props.extra)
            : null,
        ),
        open ? h('div', { className: 'ykt-fold-body' }, props.children) : null,
      )
    }

    /** 版本 + 自助更新：优先用 dshmarket 公开更新 API；市场不在时只比 npm 版本给提示 */
    function UpdateBar() {
      const [st, setSt] = React.useState({ phase: 'init' })
      const timerRef = React.useRef(null)
      const aliveRef = React.useRef(true)

      const pollOp = async (opId) => {
        if (!aliveRef.current || !opId) return
        const r = await mget(`${MK}/operations?operationId=${encodeURIComponent(opId)}`)
        if (!aliveRef.current) return
        const op = r.body && r.body.operation
        if (r.status !== 200 || !op) {
          setSt((s) => ({ ...s, phase: 'failed', failure: { code: 'OPERATION_LOST', message: (r.body && r.body.error) || r.error || `HTTP ${r.status}`, retryable: true } }))
          return
        }
        if (op.state === 'succeeded' || op.state === 'failed' || op.state === 'cancelled' || op.state === 'rolled-back') {
          setSt((s) => ({ ...s, phase: op.state === 'succeeded' ? 'done' : 'failed', op, failure: op.failure || null }))
          return
        }
        setSt((s) => ({ ...s, phase: 'running', op }))
        timerRef.current = setTimeout(() => pollOp(opId), 1500)
      }

      const load = async (force) => {
        const capRes = await mget(`${MK}/capabilities`)
        if (!aliveRef.current) return
        const selfRes = await fetch(B + '/update?npm=1').then((r) => r.json()).catch(() => null)
        if (!aliveRef.current) return
        const self = (selfRes && selfRes.self) || { name: PKG, version: '0.0.0' }
        const npm = selfRes && selfRes.npm
        const native = !!(selfRes && selfRes.native)
        const caps = capRes.status === 200 && capRes.body && capRes.body.schema === 'dsh-market/update-api/v1' ? capRes.body : null
        if (!caps || !caps.features || caps.features.update !== true) {
          setSt({ phase: 'fallback', self, npm, native, caps: null })
          return
        }
        const u = await mget(`${MK}/updates?name=${PKG}${force ? '&force=1' : ''}`)
        if (!aliveRef.current) return
        const pkg = u.status === 200 && u.body && u.body.package ? u.body.package : null
        if (!pkg) {
          setSt({ phase: 'error', self, caps, npm, error: (u.body && u.body.error) || u.error || `HTTP ${u.status}` })
          return
        }
        setSt({ phase: 'idle', self, caps, npm, pkg })
      }

      const start = async (force) => {
        setSt((s) => ({ ...s, phase: 'starting', failure: null }))
        const r = await mpost(`${MK}/updates`, { packageName: PKG, ...(force ? { force: true } : {}) })
        if (!aliveRef.current) return
        if (r.status === 202 && r.body && r.body.operation) {
          const op = r.body.operation
          setSt((s) => ({ ...s, phase: 'running', op }))
          timerRef.current = setTimeout(() => pollOp(op.operationId), 1200)
          return
        }
        const f = (r.body && r.body.failure) || null
        setSt((s) => ({
          ...s,
          phase: 'failed',
          failure: f || { code: r.status === 0 ? 'NETWORK' : `HTTP_${r.status}`, message: (r.body && r.body.error) || r.error || '请求失败', retryable: true },
        }))
      }

      /* 不依赖 dshmarket 的更新：调宿主 /native-update，宿主走 DSH 自己的 pluginManager.updateBundle。
       * 插件被换掉期间请求可能断线、路由短暂 404，所以不看单个响应，而是轮询已装版本直到等于目标版本。 */
      const nativePoll = async (target, tries) => {
        if (!aliveRef.current) return
        let json = null
        try {
          json = await fetch(B + '/update?npm=1', { cache: 'no-store' }).then((r) => r.json())
        } catch {}
        if (!aliveRef.current) return
        const cur = (json && json.self && json.self.version) || ''
        if (cur && cmpVer(cur, target) >= 0) {
          setSt((s) => ({ ...s, phase: 'native-done', target, self: json.self, npm: json.npm || s.npm, native: !!json.native }))
          return
        }
        if (tries <= 0) {
          setSt((s) => ({ ...s, phase: 'failed', failure: { code: 'UPDATE_TIMEOUT', message: '两分钟内没等到新版本生效，请刷新页面后再点「重新检查」' } }))
          return
        }
        timerRef.current = setTimeout(() => nativePoll(target, tries - 1), 2000)
      }

      const startNative = async () => {
        const target = st.npm && st.npm.latest
        if (!target) return
        setSt((s) => ({ ...s, phase: 'native-starting', target, failure: null }))
        const r = await mpost(B + '/native-update', { version: target })
        if (!aliveRef.current) return
        if (r.status !== 0 && r.body && r.body.ok === false) {
          setSt((s) => ({
            ...s,
            phase: 'failed',
            failure: { code: r.status === 409 ? 'BUSY' : 'UPDATE_FAILED', message: String((r.body && r.body.error) || '更新失败').slice(0, 200) },
          }))
          return
        }
        setSt((s) => ({ ...s, phase: 'native-running', target }))
        timerRef.current = setTimeout(() => nativePoll(target, 60), 1500)
      }

      React.useEffect(() => {
        aliveRef.current = true
        load(true)
        return () => {
          aliveRef.current = false
          if (timerRef.current) clearTimeout(timerRef.current)
        }
      }, [])

      const ver = (s) => (s && s.pkg && s.pkg.installedVersion) || (s && s.self && s.self.version) || ''

      if (st.phase === 'init' || st.phase === 'fallback') {
        const npmNew = st.phase === 'fallback' && st.npm && st.npm.ok && cmpVer(st.npm.latest, ver(st)) > 0
        if (!npmNew) return null
        if (st.native) {
          return h('span', { className: 'ykt-update' },
            h('span', { className: 'ykt-dim' }, `v${ver(st)} → v${st.npm.latest}`),
            h('button', { className: 'ykt-btn primary ykt-update-btn', onClick: startNative }, '更新'),
          )
        }
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `v${ver(st)} · npm 上有 v${st.npm.latest}（请到「插件市场」更新）`),
        )
      }

      if (st.phase === 'error') {
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `v${ver(st)} · 检查更新失败`),
          h('button', { className: 'ykt-btn ykt-update-btn', onClick: () => load(true) }, '重试'),
        )
      }

      if (st.phase === 'idle' && st.pkg) {
        const p = st.pkg
        if (p.source === 'linked') {
          return h('span', { className: 'ykt-update' },
            h('span', { className: 'ykt-dim' }, `v${p.installedVersion || ver(st)} · 本地链接开发版`),
            h('span', { className: 'ykt-dim' }, '（git pull 更新）'),
          )
        }
        if (!p.updateAvailable) {
          return h('span', { className: 'ykt-update' },
            h('span', { className: 'ykt-dim' }, `v${p.installedVersion || ver(st)} · 已是最新`),
            h('button', { className: 'ykt-btn ykt-update-btn', onClick: () => load(true) }, '检查'),
          )
        }
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `v${p.installedVersion} → v${p.latestVersion}`),
          h('button', { className: 'ykt-btn primary ykt-update-btn', onClick: () => start(false), disabled: st.phase !== 'idle' }, '更新'),
        )
      }

      if (st.phase === 'starting') {
        return h('span', { className: 'ykt-update' }, h('span', { className: 'ykt-dim' }, '正在提交更新请求…'))
      }

      if (st.phase === 'running') {
        const op = st.op || {}
        const pg = op.progress || {}
        const pct = pg.percent != null ? `${pg.percent}%` : ''
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `更新中 ${pct}${pg.detail ? ' · ' + pg.detail : ''}`.slice(0, 120)),
        )
      }

      if (st.phase === 'done') {
        const op = st.op || {}
        const now = op.installedVersion || ''
        const needRestart = !!(op.outcome && op.outcome.restartRequired)
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `已更新到 v${now}${needRestart ? ' · 请重启 DSH 生效' : ''}`),
        )
      }

      if (st.phase === 'native-starting' || st.phase === 'native-running') {
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `正在更新到 v${st.target}…`),
        )
      }

      if (st.phase === 'native-done') {
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-dim' }, `已更新到 v${st.target} · 刷新页面生效`),
        )
      }

      if (st.phase === 'failed') {
        const f = st.failure || {}
        const code = f.code || ''
        const forceable = code === 'RELEASE_TOO_FRESH' || code === 'VERSION_UNCHANGED'
        const msg = String(f.message || '').slice(0, 120)
        return h('span', { className: 'ykt-update' },
          h('span', { className: 'ykt-err' }, `更新失败${code ? '（' + code + '）' : ''}${msg ? '：' + msg : ''}`),
          forceable ? h('button', { className: 'ykt-btn ykt-update-btn', onClick: () => start(true) }, '强制更新') : null,
          h('button', { className: 'ykt-btn ykt-update-btn', onClick: () => load(true) }, '重新检查'),
        )
      }

      return null
    }

    function Panel() {
      const [st, setSt] = React.useState(null)
      const [loadErr, setLoadErr] = React.useState('')
      const [courseId, setCourseId] = React.useState('')
      const [leafId, setLeafId] = React.useState('')
      const [draft, setDraft] = React.useState({})
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [auto, setAuto] = React.useState(true)
      const [logKind, setLogKind] = React.useState('all')
      const [onlyTodo, setOnlyTodo] = React.useState(false)
      const [showQ, setShowQ] = React.useState(true)
      const [autoAns, setAutoAns] = React.useState(true)
      const [autoNext, setAutoNext] = React.useState(true)
      const [prefs, setPrefs] = React.useState(loadPrefs)
      const [tab, setTab] = React.useState('login')
      const [vidCid, setVidCid] = React.useState('')
      const [allTerms, setAllTerms] = React.useState(false)
      const [toast, setToast] = React.useState('')
      const [lightbox, setLightbox] = React.useState(null)
      const [notifyOk, setNotifyOk] = React.useState(typeof window !== 'undefined' && canNotify())
      const loadedKey = React.useRef('')
      const advancedJob = React.useRef('')
      const rootRef = React.useRef(null)
      const seenJobs = React.useRef(new Set())

      const updPrefs = (patch) => {
        const next = { ...prefs, ...patch }
        setPrefs(next)
        savePrefs(next)
      }

      /* 把主题写到根节点上（CSS 用 .ykt-root[data-theme=...]） */
      React.useEffect(() => {
        if (rootRef.current) rootRef.current.setAttribute('data-theme', prefs.theme)
      }, [prefs.theme])

      /* 图片放大：点面板里任意一张图打开，点空白处或按 Esc 关闭 */
      React.useEffect(() => {
        if (!lightbox) return
        const onKey = (e) => { if (e.key === 'Escape') setLightbox(null) }
        window.addEventListener('keydown', onKey)
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        return () => {
          window.removeEventListener('keydown', onKey)
          document.body.style.overflow = prevOverflow
        }
      }, [lightbox])

      const onRootClick = (e) => {
        const t = e.target
        if (!t || t.tagName !== 'IMG') return
        const src = t.currentSrc || t.src
        if (!src || String(src).startsWith('data:image/svg')) return
        e.preventDefault()
        e.stopPropagation()
        setLightbox({ src, alt: t.alt || '' })
      }

      /* 宿主页面配色跟着切：浅色/深色用原样，两个角色主题保留自己的底色 */
      React.useEffect(() => {
        const root = rootRef.current
        if (!root) return
        root.style.setProperty('color-scheme', prefs.theme === 'light' || prefs.theme === 'yae' ? 'light' : 'dark')
      }, [prefs.theme])

      /* 后台任务完成任务 → 提示音 + 可选系统通知 + 小 toast */
      React.useEffect(() => {
        if (!st) return
        const list = (st && st.jobs) || []
        /* 首次拿到状态时，把历史已结束的任务记成「看过」，不要一打开面板就响 */
        if (!seenJobs.current.seeded) {
          seenJobs.current.seeded = true
          for (const j of list) if (j && (j.status === 'done' || j.status === 'error')) seenJobs.current.add(j.id)
          return
        }
        const ready = list.filter((j) => j && (j.status === 'done' || j.status === 'error'))
        for (const j of ready) {
          if (seenJobs.current.has(j.id)) continue
          seenJobs.current.add(j.id)
          if (j.status !== 'done') continue
          let detail = ''
          const r = j.result
          if (r && typeof r === 'object') {
            if (r.title && r.answers != null) detail = `《${r.title}》${r.answers} 题`
            else if (typeof r.text === 'string') detail = String(r.text).slice(0, 120)
            else if (j.kind === 'autoRun') detail = `处理 ${r.processed || 0} 份，跳过 ${r.skipped || 0} 份`
          }
          const line = `✅ ${j.label} 完成${detail ? ' · ' + detail : ''}`
          setToast(line)
          clearTimeout(Panel._toastTimer)
          Panel._toastTimer = setTimeout(() => setToast(''), 5200)
          if (prefs.sound) playDoneSound()
          if (prefs.notify) notifyDone('雨课堂任务完成', line)
        }
      }, [st && st.jobs, prefs.sound, prefs.notify])

      React.useEffect(() => {
        const id = 'ykt-style'
        if (document.getElementById(id)) return
        const el = document.createElement('style')
        el.id = id
        el.textContent = CSS
        document.head.appendChild(el)
        return () => { el.remove() }
      }, [])

      const revRef = React.useRef('')
      const stRef = React.useRef(null)

      React.useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          const s = await getState(revRef.current)
          if (!alive) return
          if (s && s.unchanged) {
            /* 数据没变：不重渲染，只继续等 */
            setLoadErr('')
          } else if (s) {
            if (s.rev) revRef.current = s.rev
            stRef.current = s
            setSt(s)
            setLoadErr('')
          } else {
            setLoadErr('连不上宿主路由 /dsh-yuketang/state')
          }
          if (!auto) return
          /* 有后台任务在跑时加快轮询：任务运行中 rev 不变（数据没变），所以要看上一次拿到的 jobs，
             不能只看本次响应里的 s.jobs。unchanged 时 st 里的 jobs 仍是最近一次真实状态。 */
          const lastJobs = (s && !s.unchanged && s.jobs) || (stRef.current && stRef.current.jobs) || []
          const runningNow = lastJobs.some((j) => j.status === 'running')
          timer = setTimeout(tick, runningNow ? 700 : 2500)
        }
        tick()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [auto])

      /* 二维码在那儿摆着时自动轮询：每 4 秒问一次，扫完自动登录，不用再点「轮询扫码」 */
      const pollingQr = React.useRef(false)
      React.useEffect(() => {
        const qr = st && st.qr
        const logged = st && st.loggedIn
        if (!qr || logged || !prefs.autoLogin || tab !== 'login') return
        if (Date.now() - Number(qr.at || 0) > 4 * 60 * 1000) return
        let alive = true
        const tick = async () => {
          if (pollingQr.current || !alive) return
          pollingQr.current = true
          try {
            const r = await act({ action: 'loginPoll' })
            if (r && r.poll && r.poll.done) {
              const s = await getState('')
              if (s && !s.unchanged && alive) {
                if (s.rev) revRef.current = s.rev
                stRef.current = s
                setSt(s)
              }
            }
          } catch {}
          pollingQr.current = false
        }
        const timer = setInterval(tick, 4000)
        return () => { alive = false; clearInterval(timer) }
      }, [st && st.qr && st.qr.at, st && st.loggedIn, prefs.autoLogin, tab])

      const coursesAll = (st && st.courses) || []
      const termInfo = (st && st.term) || null
      const courses = allTerms ? coursesAll : coursesAll.filter((c) => c.isCurrent !== false)
      const pendingMap = (st && st.pending) || {}
      const exercises = (st && st.exercises) || {}
      const logs = (st && st.log) || []
      const jobs = (st && st.jobs) || []
      const running = jobs.filter((j) => j.status === 'running')

      const curPending = pendingMap[String(courseId)]
      const items = (curPending && curPending.items) || []
      const exKey = `${courseId}-${leafId}`
      const ex = exercises[exKey]

      const queriedCourses = courses.filter((c) => pendingMap[String(c.classroomId)])
      const todoCourses = queriedCourses.filter((c) => (pendingMap[String(c.classroomId)].items || []).some((i) => i.pending > 0))
      const allTodo = []
      for (const c of queriedCourses) {
        const p = pendingMap[String(c.classroomId)]
        for (const it of (p.items || [])) {
          if (it.pending > 0) allTodo.push({ ...it, courseName: c.name, classroomId: c.classroomId })
        }
      }
      allTodo.sort(byDue)

      React.useEffect(() => {
        if (!ex) return
        const key = exKey + '|' + (ex.answersAt || ex.fetchedAt || '')
        if (loadedKey.current === key) return
        loadedKey.current = key
        const d = {}
        const ans = ex.answers || {}
        for (const p of ex.problems || []) {
          const v = ans[String(p.n)]
          if (v == null) continue
          d[String(p.n)] = Array.isArray(v) ? v.join(' | ') : String(v)
        }
        setDraft(d)
      }, [exKey, ex])

      /* 提交成功后自动切到下一份待做作业（fetch 后按 autoAns 自动 AI 作答） */
      const seenSubmitJobs = React.useRef(new Set())
      const doneKeys = React.useRef(new Set())
      React.useEffect(() => {
        const subs = jobs.filter((j) => j.kind === 'submit' && j.status === 'done' && j.result && j.result.dryRun === false)
        for (const j of subs) {
          if (seenSubmitJobs.current.has(j.id)) continue
          seenSubmitJobs.current.add(j.id)
          const m = /(\d+)\/(\d+)/.exec(String(j.label))
          if (m) doneKeys.current.add(m[1] + '-' + m[2])
        }
      }, [jobs])

      /* 当前作业真提交成功 → 若开了「自动切下一份」，延时切过去 */
      const advancedKey = React.useRef('')
      React.useEffect(() => {
        if (!autoNext || !courseId || !leafId) return
        const key = courseId + '-' + leafId
        if (advancedKey.current === key) return
        const hit = jobs.some(
          (j) =>
            j.kind === 'submit' &&
            j.status === 'done' &&
            j.result &&
            j.result.dryRun === false &&
            String(j.label).includes(`${courseId}/${leafId}`),
        )
        if (!hit) return
        const t = setTimeout(() => {
          advancedKey.current = key
          advanceToNext(Number(courseId), Number(leafId))
        }, 900)
        return () => clearTimeout(t)
      }, [jobs, courseId, leafId, autoNext])

      const advanceToNext = (cid, lid) => {
        const curKey = `${cid}-${lid}`
        const next = allTodo.find((it) => {
          const k = `${it.classroomId}-${it.leafId}`
          return k !== curKey && !doneKeys.current.has(k) && it.pending > 0
        })
        if (!next) {
          setMsg('🎉 待做清单已全部提交')
          return
        }
        doFetch(next.leafId, next.classroomId)
      }

      const run = async (label, body) => {
        setBusy(label)
        setMsg('')
        const r = await act(body)
        setBusy('')
        if (!r || r.ok === false) setMsg('失败：' + ((r && r.error) || '未知错误'))
        else if (r.job) setMsg(`已开始：${r.job.label}（后台执行，结果见「最近任务」）`)
        else setMsg(label + ' 完成')
        const s = await getState(revRef.current)
        if (s && !s.unchanged) {
          if (s.rev) revRef.current = s.rev
          stRef.current = s
          setSt(s)
        }
      }

      const doStatus = () => run('刷新状态', { action: 'status' })
      const doCourses = () => run('刷新课程', { action: 'courses' })
      const doPending = () => {
        if (!courseId) return setMsg('先选一门课')
        run('检查未完成', { action: 'pending', classroomId: Number(courseId) })
      }
      const doFetch = (lid, cid) => {
        const c = cid != null ? String(cid) : courseId
        setCourseId(c)
        setLeafId(String(lid))
        run('拉题', { action: 'fetch', classroomId: Number(c), leafId: Number(lid), autoAnswer: autoAns })
      }
      const uid = (cid, lid) => cid + '-' + lid
      const dropTodo = (cid, lid) => {
        // 提交成功后从本地待做清单里划掉，避免切下一份时又回到刚提交的那份
        doneKeys.current.add(uid(cid, lid))
      }
      const doManualNext = () => advanceToNext(Number(courseId), Number(leafId))
      const doPendingAll = () => run('查询全部课程', { action: 'pendingAll', allTerms })
      const doAutoRun = (dry) => {
        if (!dry && !window.confirm('确认对全部待做作业执行「拉题 → AI 作答 → 真提交」？提交后不可撤回。')) return
        run(dry ? '一键自动完成（演练）' : '一键自动完成（真提交）', { action: 'autoRun', dryRun: dry, limit: 50, allTerms })
      }
      const doVideos = (cid) => {
        const c = cid != null ? Number(cid) : Number(vidCid || courseId)
        if (!c) return setMsg('先选一门课')
        setVidCid(String(c))
        run('检查视频进度', { action: 'videos', classroomId: c })
      }
      const doWatchAll = (cid) => {
        const c = cid != null ? Number(cid) : vidCid ? Number(vidCid) : null
        const scopeText = c ? '这门课' : allTerms ? '全部学期课程' : `本学期（${termInfo ? termInfo.label : '当前学期'}）全部课程`
        if (!window.confirm(`确认一键刷完${scopeText}所有未看完的视频？（后台串行执行，可用页签里的进度查看）`)) return
        run('一键刷课', { action: 'watchAll', classroomId: c || undefined, allTerms })
      }
      const doWatchOne = (cid, lid) => {
        run('刷一个视频', { action: 'watchOne', classroomId: Number(cid), leafId: Number(lid) })
      }
      const videos = (st && st.videos) || {}
      const watchState = (st && st.watch) || null
      const vidC = vidCid || courseId
      const vidInfo = videos[String(vidC)]

      const normalizeAnswers = () => {
        const out = {}
        for (const p of (ex && ex.problems) || []) {
          const v = draft[String(p.n)]
          if (v == null || String(v).trim() === '') continue
          if (qKind(p) === 'fill') out[String(p.n)] = String(v).split(/[|｜]/).map((s) => s.trim())
          else out[String(p.n)] = String(v).trim()
        }
        return out
      }
      const curImages = () => (ex && ex.images) || {}
      const doSave = () => run('保存答案', { action: 'saveAnswers', classroomId: Number(courseId), leafId: Number(leafId), answers: normalizeAnswers(), images: curImages() })
      const doSubmit = (dry) => {
        if (!dry) {
          const title = (ex && ex.title) || `${courseId}/${leafId}`
          const n = (ex && ex.problems && ex.problems.length) || 0
          if (!window.confirm(`确认真的提交「${title}」的 ${n} 题？提交后不可撤回。`)) return
        }
        run(dry ? '演练提交' : '真提交', { action: 'submit', classroomId: Number(courseId), leafId: Number(leafId), answers: normalizeAnswers(), images: curImages(), dryRun: dry })
      }

      const setAns = (n, value) => setDraft({ ...draft, [String(n)]: value })

      const removeImage = (n, idx) => {
        const cur = { ...((ex && ex.images) || {}) }
        const list = [...(cur[String(n)] || [])]
        list.splice(idx, 1)
        if (list.length) cur[String(n)] = list
        else delete cur[String(n)]
        run('删除配图', { action: 'saveAnswers', classroomId: Number(courseId), leafId: Number(leafId), answers: normalizeAnswers(), images: cur })
      }

      const uploadImageFile = (n, file) => {
        const reader = new FileReader()
        reader.onload = () => {
          run('上传图片', { action: 'uploadImage', classroomId: Number(courseId), leafId: Number(leafId), n: String(n), dataUrl: String(reader.result) })
        }
        reader.onerror = () => setMsg('读图失败：' + (reader.error ? reader.error.message : '未知'))
        reader.readAsDataURL(file)
      }

      const doFindImage = (p) => {
        const kw = (ex && ex.imagesKeywords && ex.imagesKeywords[String(p.n)]) || String(p.body || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 40)
        const q = window.prompt(`第 ${p.n} 题找配图：输入搜索关键词`, kw || '')
        if (!q || !q.trim()) return
        run('找图', { action: 'searchImages', classroomId: Number(courseId), leafId: Number(leafId), n: String(p.n), query: q.trim() })
      }
      const toggleChoice = (p, key) => {
        const cur = String(draft[String(p.n)] || '')
        if (qKind(p) === 'multi') {
          const set = new Set(cur.toUpperCase().match(/[A-Z]/g) || [])
          if (set.has(key)) set.delete(key)
          else set.add(key)
          setAns(p.n, [...set].sort().join(''))
        } else {
          setAns(p.n, cur === key ? '' : key)
        }
      }

      const answerEditor = (p, kind, cur) => {
        if (kind === 'essay') {
          const pics = (ex && ex.images && ex.images[String(p.n)]) || []
          return h('div', null,
            h('textarea', {
              className: 'ykt-input ykt-area',
              rows: 4,
              value: cur,
              placeholder: '主观题答案（可写多行）',
              onChange: (e) => setAns(p.n, e.target.value),
            }),
            h('div', { className: 'ykt-row', style: { marginTop: 6, gap: 6, flexWrap: 'wrap' } },
              pics.map((pic, i) => h('span', { key: i, className: 'ykt-pic' },
                h('img', { src: pic.fileUrl, alt: pic.fileName || '配图', title: '点击放大查看' }),
                h('button', {
                  type: 'button',
                  className: 'ykt-pic-x',
                  title: '删除这张配图',
                  onClick: () => removeImage(p.n, i),
                }, '×'),
              )),
              h('label', { className: 'ykt-btn-lite', title: '上传本地图片' },
                '上传图片',
                h('input', {
                  type: 'file',
                  accept: 'image/*',
                  style: { display: 'none' },
                  onChange: (e) => {
                    const f = e.target.files && e.target.files[0]
                    if (f) uploadImageFile(p.n, f)
                    e.target.value = ''
                  },
                }),
              ),
              h(Btn, { onClick: () => doFindImage(p) }, '找图'),
            ),
          )
        }
        if (kind === 'fill') {
          return h('div', { className: 'ykt-row' },
            h('input', {
              className: 'ykt-input',
              value: cur,
              placeholder: '填空答案，多个空用 | 分隔',
              onChange: (e) => setAns(p.n, e.target.value),
            }),
          )
        }
        if (p.options && p.options.length) {
          return h('div', { className: 'ykt-opts' },
            p.options.map((o) => {
              const on = kind === 'multi'
                ? cur.toUpperCase().includes(String(o.key).toUpperCase())
                : cur === String(o.key)
              return h('button', {
                key: `${o.key}-${p.n}-${o.value ?? ''}`,
                type: 'button',
                className: 'ykt-opt' + (on ? ' on' : ''),
                onClick: () => toggleChoice(p, String(o.key)),
              },
                h('span', { className: 'k' }, o.key),
                h('span', { className: 'v' }, richNodes(o.value, 'o' + p.n + o.key)),
              )
            }),
          )
        }
        if (kind === 'judge') {
          return h('div', { className: 'ykt-row' },
            ['true', 'false'].map((v) => h(Btn, {
              key: v,
              primary: cur === v,
              onClick: () => setAns(p.n, cur === v ? '' : v),
            }, v === 'true' ? '对' : '错')),
          )
        }
        return h('div', { className: 'ykt-row' },
          h('input', {
            className: 'ykt-input',
            value: cur,
            placeholder: '答案（如 A 或 AB）',
            onChange: (e) => setAns(p.n, e.target.value),
          }),
        )
      }

      const account = st && st.account
      const loggedIn = st && st.loggedIn
      const siteInfo = st && st.site
      const disabled = !!busy || running.length > 0
      const problems = (ex && ex.problems) || []
      const answered = problems.filter((p) => String(draft[String(p.n)] || '').trim() !== '').length
      const submitted = jobs.some((j) => j.kind === 'submit' && j.status === 'done' && String(j.label).includes(`${courseId}/${leafId}`))

      const steps = [
        { label: '站点', done: !!(siteInfo && siteInfo.origin) },
        { label: '登录', done: !!loggedIn },
        { label: '选课', done: !!courseId },
        { label: '检查', done: !!curPending },
        { label: '拉题', done: !!ex },
        { label: '作答', done: answered > 0 },
        { label: '提交', done: submitted },
      ]
      const nowIdx = steps.findIndex((s) => !s.done)
      const kinds = ['all', ...new Set(logs.map((l) => l.kind))]
      const shownLogs = (logKind === 'all' ? logs : logs.filter((l) => l.kind === logKind)).slice().reverse().slice(0, 60)
      const shownCourses = onlyTodo ? todoCourses : queriedCourses

      return h('div', { className: 'ykt-root', ref: rootRef, 'data-theme': prefs.theme, 'data-tab': tab, onClick: onRootClick },
        h(Deco, { theme: prefs.theme }),
        h('div', { className: 'ykt-inner' },
        h(Emblem, { theme: prefs.theme }),
        h('div', { className: 'ykt-head' },
          h('div', null,
            h('div', { className: 'ykt-title' }, prefs.theme === 'yae' ? '八重樱 · 雨课堂' : prefs.theme === 'luna' ? '大月下 · 雨课堂' : '雨课堂 · 自动作业'),
            h('div', { className: 'ykt-sub' }, '① 选站点 → ② 扫码登录 → ③ 选课 → ④ 检查未完成 → ⑤ 拉题 → 作答 → 演练/提交'),
            THEME_ROLE[prefs.theme] ? h('div', { className: 'ykt-motto' }, THEME_ROLE[prefs.theme].motto) : null,
          ),
          h('div', { className: 'ykt-row' },
            h(Crest, { theme: prefs.theme }),
            h(Pill, { tone: st ? (loggedIn ? 'ok' : 'err') : 'dim' }, st ? (loggedIn ? '● 已登录' : '○ 未登录') : '连接中…'),
            loggedIn && account ? h(Pill, { tone: 'dim' }, `${account.name || ''} · ${account.school || ''}`) : null,
            st ? h(Pill, { tone: st.dryRun ? 'warn' : 'err' }, st.dryRun ? '默认演练' : '默认真提交') : null,
            termInfo ? h(Pill, { tone: termInfo.fallback ? 'warn' : 'dim' }, `本学期 ${termInfo.label} · ${termInfo.counted} 门`) : null,
            allTodo.length ? h(Pill, { tone: dueInfo(allTodo[0].deadline).tone }, `待做 ${allTodo.length} · 最近 ${dueInfo(allTodo[0].deadline).text}`) : null,
            h(UpdateBar),
          ),
        ),
        h('div', { className: 'ykt-row', style: { marginBottom: 12, justifyContent: 'space-between' } },
          h('div', { className: 'ykt-theme-row' },
            h('span', { className: 'ykt-dim' }, '主题'),
            THEMES.map((t) => h('button', {
              key: t.id,
              className: 'ykt-theme-btn' + (prefs.theme === t.id ? ' on' : ''),
              onClick: () => updPrefs({ theme: t.id }),
            }, t.label)),
          ),
          h('div', { className: 'ykt-theme-row' },
            h('label', { className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', { type: 'checkbox', checked: prefs.sound, onChange: (e) => updPrefs({ sound: e.target.checked }) }),
              '完成音效',
            ),
            h('label', { className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', {
                type: 'checkbox',
                checked: prefs.notify && notifyOk,
                onChange: async (e) => {
                  const want = e.target.checked
                  if (want) {
                    const ok = await ensureNotifyPermission()
                    setNotifyOk(ok)
                    updPrefs({ notify: ok })
                    if (!ok) setMsg('浏览器没给通知权限（地址栏通知图标里可以改）')
                  } else updPrefs({ notify: false })
                },
              }),
              '桌面通知',
            ),
            h(Btn, { onClick: () => playDoneSound() }, '试听'),
          ),
        ),
        loadErr ? h('div', { className: 'ykt-err', style: { marginBottom: 8 } }, loadErr) : null,

        h('div', { className: 'ykt-steps' },
          steps.map((s, i) => h('span', {
            key: s.label,
            className: 'ykt-step' + (s.done ? ' done' : i === nowIdx ? ' now' : ''),
          }, h('span', { className: 'n' }, s.done ? '✓' : String(i + 1)), s.label)),
        ),

        h('div', { className: 'ykt-tabs' },
          [
            { id: 'login', label: loggedIn ? '登录 ✓' : '登录', badge: loggedIn ? null : '!' },
            { id: 'auto', label: '作业', badge: allTodo.length },
            { id: 'video', label: '网课', badge: watchState && watchState.running ? '…' : null },
            { id: 'log', label: '日志', badge: null },
          ].map((t) => h('button', {
            key: t.id,
            type: 'button',
            className: 'ykt-tab' + (tab === t.id ? ' on' : ''),
            onClick: () => setTab(t.id),
          }, t.label, t.badge ? h('span', { className: 'badge' }, String(t.badge)) : null)),
        ),

        h('div', { className: 'sec sec-login' },

        h(Card, { title: '第一步 · 雨课堂模板（站点）' },
          h('div', { className: 'ykt-dim', style: { marginBottom: 6 } },
            '雨课堂有多个独立部署，接口一样但账号不通 —— 先选你现在要登录的那个站。',
          ),
          h('div', { className: 'ykt-site-row' },
            ((st && st.templates) || []).map((t) =>
              h('button', {
                key: t.id,
                type: 'button',
                className: 'ykt-site-btn' + (siteInfo && siteInfo.origin === t.origin ? ' on' : ''),
                title: t.note,
                onClick: () => run('切换站点', { action: 'siteSet', site: t.id }),
              },
                t.name,
                t.tag ? h('span', { className: 'ykt-site-tag' }, t.tag) : null,
              ),
            ),
            h(Btn, {
              onClick: () => {
                const v = window.prompt('自定义站点地址（只允许 https://*.yuketang.cn）', (siteInfo && siteInfo.origin) || '')
                if (v && v.trim()) run('切换站点', { action: 'siteSet', site: v.trim() })
              },
            }, '自定义…'),
          ),
          siteInfo
            ? h('div', { className: 'ykt-hint' },
                `当前：${siteInfo.name} · ${siteInfo.origin}`,
                siteInfo.note ? h('div', null, siteInfo.note) : null,
                siteInfo.custom ? h('div', null, '自定义站点，功能未逐一实测。') : null,
              )
            : null,
          h('div', { className: 'ykt-hint' },
            '长江雨课堂 = 高校分中心/专业版服务器（班级限本校师生，与公开版数据不互通）；',
            '雨课堂 = 学堂在线公共版（公开课、校外班级）。两个站的登录是两套账号，切站后需要重新扫码。',
          ),
        ),

        h(Card, {
          title: '第二步 · 微信扫码登录',
          extra: [
            h(Btn, { key: 's', onClick: doStatus, disabled }, busy === '刷新状态' ? '刷新中…' : '刷新状态'),
            h(Btn, { key: 'q', primary: true, onClick: () => run('生成二维码', { action: 'loginQr' }), disabled }, '获取登录二维码'),
            loggedIn ? h(Btn, { key: 'o', onClick: () => run('退出登录', { action: 'logout' }), disabled }, '退出登录') : null,
          ],
        },
          loggedIn
            ? h('div', null,
                h('div', { style: { fontWeight: 600, marginBottom: 4 } }, `已登录：${account?.name || ''}${account?.school ? '（' + account.school + '）' : ''}`),
                h('div', { className: 'ykt-hint' }, '已经登录，直接看「作业」页；要换账号就点退出登录再扫一次。'),
              )
            : h('div', { className: 'ykt-hint', style: { marginTop: 0 } },
                '点「获取登录二维码」，然后用微信扫一扫（或长按识别二维码）确认登录。登录成功后页面会自动刷新。',
              ),
          st && st.qr
            ? h('div', { className: 'ykt-qr-wrap' },
                h('img', { className: 'ykt-qr-big', src: `${B}/qr?t=${st.qr.at}`, alt: '登录二维码', title: '点击放大查看' }),
                h('div', { style: { flex: '1 1 220px', minWidth: 200 } },
                  h('div', { className: 'ykt-hint' }, `二维码生成于 ${fmtShort(st.qr.at)}，约 2 分钟内有效。`),
                  h('label', { className: 'ykt-row ykt-dim', style: { gap: 4, marginTop: 6 } },
                    h('input', { type: 'checkbox', checked: prefs.autoLogin, onChange: (e) => updPrefs({ autoLogin: e.target.checked }) }),
                    '生成后自动轮询（每 4 秒问一次，扫完自动登录）',
                  ),
                  !loggedIn
                    ? h(Btn, { style: { marginTop: 6 }, onClick: () => run('轮询扫码', { action: 'loginPoll' }), disabled }, '手动查一次')
                    : null,
                  h('div', { className: 'ykt-hint' }, '二维码过期 / 扫了没反应，就重新点「获取登录二维码」。'),
                ),
              )
            : null,
        ),

        h(Fold, {
          title: `第三步 · 选课（${courses.length}）`,
          defaultOpen: true,
          extra: [
            h('label', { key: 't', className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', { type: 'checkbox', checked: allTerms, onChange: (e) => setAllTerms(e.target.checked) }),
              '含往期',
            ),
            h(Btn, { key: 'r', onClick: doCourses, disabled: disabled || !loggedIn }, busy === '刷新课程' ? '刷新中…' : '刷新课程'),
          ],
        },
          termInfo
            ? h('div', { className: 'ykt-dim', style: { marginBottom: 8 } },
                `当前学期 ${termInfo.label}（按今天的日期推算）`
                + `，共 ${termInfo.total} 门课里本学期 ${termInfo.counted} 门`
                + (termInfo.fallback ? `；列表里没找到该学期，暂按最近的 ${termInfo.label} 处理` : '')
                + `。${allTerms ? '正在显示全部学期。' : '只显示本学期（勾「含往期」看全部）。'}`,
              )
            : null,
          courses.length
            ? h('div', { className: 'ykt-row' },
                h('select', {
                  className: 'ykt-select',
                  value: courseId,
                  onChange: (e) => { setCourseId(e.target.value); setLeafId('') },
                },
                  h('option', { value: '' }, '— 选择课程 —'),
                  courses.map((c) => h('option', { key: c.classroomId, value: String(c.classroomId) }, `${c.name}（${c.classroomId}）${c.termLabel ? ` · ${c.termLabel}` : ''}`)),
                ),
                h(Btn, { primary: true, onClick: doPending, disabled: disabled || !courseId }, '检查未完成作业'),
              )
            : h('div', { className: 'ykt-empty' }, loggedIn ? '还没有课程数据，点右上角「刷新课程」。' : '先扫码登录，登录后这里会出现课程。'),
        ),
        ),


        h('div', { className: 'sec sec-video' },
          h(Card, { title: '一键刷网课' },
            h('div', { className: 'ykt-dim', style: { marginBottom: 8 } },
              '按课程汇总未看完的视频，逐个提交心跳并等进度写满；只会动未完成的视频。'),
            h('div', { className: 'ykt-row', style: { marginBottom: 8 } },
              h('select', {
                className: 'ykt-select',
                value: vidCid || courseId,
                onChange: (e) => setVidCid(e.target.value),
              },
                h('option', { value: '' }, '— 选择课程 —'),
                courses.map((c) => h('option', { key: c.classroomId, value: String(c.classroomId) }, `${c.name}（${c.classroomId}）${c.termLabel ? ` · ${c.termLabel}` : ''}`)),
              ),
              h(Btn, { onClick: () => doVideos(), disabled: disabled || !(vidCid || courseId) }, '查看视频进度'),
              h(Btn, { primary: true, onClick: () => doWatchAll(vidCid || courseId || null), disabled: disabled }, '一键刷完本课'),
              h(Btn, { danger: true, onClick: () => doWatchAll(null), disabled: disabled }, `一键刷完全部课程${termInfo ? `（${termInfo.label}）` : ''}`),
            ),
            watchState
              ? h('div', null,
                  h('div', { className: 'ykt-row', style: { marginBottom: 6 } },
                    h(Pill, { tone: watchState.running ? 'warn' : watchState.failed ? 'err' : 'ok' },
                      watchState.running ? '刷课中…' : '上次刷课结果'),
                    h('span', { className: 'ykt-bigbar' },
                      h('i', { style: { width: (watchState.total ? Math.round((Math.min(watchState.total, watchState.done + watchState.skipped + watchState.failed) / watchState.total) * 100) : 0) + '%' } })),
                    h('span', { className: 'ykt-dim' }, `共 ${watchState.total} · 成功 ${watchState.done} · 跳过 ${watchState.skipped} · 失败 ${watchState.failed}`),
                  ),
                  watchState.current ? h('div', { className: 'ykt-dim', style: { marginBottom: 6 } }, `当前：${watchState.current}`) : null,
                  (watchState.errors || []).slice(0, 5).map((e, i) => h('div', { key: i, className: 'ykt-err' }, JSON.stringify(e))),
                )
              : null,
            vidInfo
              ? h('div', { style: { marginTop: 8 } },
                  h('div', { className: 'ykt-row', style: { marginBottom: 6 } },
                    h('span', { style: { fontWeight: 650 } }, `${vidInfo.name} · 视频 ${vidInfo.done}/${vidInfo.total}`),
                    h('span', { className: 'ykt-dim' }, `${fmtShort(vidInfo.at)} 检查`),
                  ),
                  (vidInfo.items || []).map((v) => h('div', { key: v.leafId, className: 'ykt-vid' + (v.done ? ' done' : '') },
                    h(Pill, { tone: v.done ? 'ok' : 'warn' }, v.done ? '看完' : `${Math.round((v.rate || 0) * 100)}%`),
                    h('span', { className: 'ykt-vid-t' }, `${v.n}. ${v.name}`),
                    h('span', { className: 'ykt-vid-n' }, `${Math.round(v.last || 0)}/${v.length || 0}s`),
                    v.done ? null : h(Btn, { onClick: () => doWatchOne(vidInfo.classroomId, v.leafId), disabled }, '刷这个'),
                  )),
                )
              : h('div', { className: 'ykt-empty', style: { marginTop: 8 } }, '选一门课点「查看视频进度」。'),
          ),
        ),

        h('div', { className: 'sec sec-auto' }, h(Card, { title: '一键自动完成' },
          h('div', { className: 'ykt-dim', style: { marginBottom: 8 } },
            '按截止时间从近到远：查全部课程未完成 → 拉题 → AI 生成答案（含配图）→ 提交。每一步都在「操作过程」里留痕。'),
          h('div', { className: 'ykt-row' },
            h(Btn, { primary: true, onClick: () => doAutoRun(true), disabled: disabled || !courses.length }, '一键自动完成（演练）'),
            h(Btn, { danger: true, onClick: () => doAutoRun(false), disabled: disabled || !courses.length }, '一键自动完成（真提交）'),
            h('span', { className: 'ykt-dim' }, '真提交前会二次确认；一次最多处理 50 份'),
          ),
        ),

        h(Fold, {
          title: `全部课程作业（已查 ${queriedCourses.length}/${courses.length} 门）`,
          extra: [
            h('label', { key: 'a', className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', { type: 'checkbox', checked: autoAns, onChange: (e) => setAutoAns(e.target.checked) }),
              '拉题后 AI 生成答案',
            ),
            h('label', { key: 't', className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', { type: 'checkbox', checked: onlyTodo, onChange: (e) => setOnlyTodo(e.target.checked) }),
              '只看有待做',
            ),
            h(Btn, { key: 'q', primary: true, onClick: doPendingAll, disabled: disabled || !courses.length },
              busy === '查询全部课程' ? '查询中…' : '一键查询全部课程'),
          ],
        },
          courses.length
            ? (queriedCourses.length
                ? (shownCourses.length
                    ? shownCourses.map((c, idx) => {
                        const p = pendingMap[String(c.classroomId)]
                        const list = p.items || []
                        const todo = list.filter((i) => i.pending > 0)
                        return h('details', { key: c.classroomId, className: 'ykt-details' },
                          h('summary', null,
                            h('span', { className: 'ykt-dot c' + (idx % 8) }),
                            h('span', { style: { fontWeight: 600 } }, c.name),
                            h(Pill, { tone: todo.length ? 'err' : 'ok' }, todo.length ? `待做 ${todo.length} 份` : '全部完成'),
                            h('span', { className: 'ykt-dim' }, `共 ${list.length} 份 · ${fmtShort(p.at)} 查`),
                          ),
                          h('div', { className: 'ykt-details-body' },
                            list.length
                              ? list.slice().sort(byDue).map((it) => {
                                  const d = dueInfo(it.deadline)
                                  const urgent = it.pending > 0 && d.ts !== Infinity && d.ts - Date.now() < 3 * 86400000
                                  return h('div', { key: it.leafId, className: 'ykt-item' + (urgent ? ' urgent' : '') },
                                    h('span', { className: 'ykt-item-t' }, it.title),
                                    h(Pill, { tone: d.tone }, d.text),
                                    h('span', { className: 'ykt-dim' }, `${it.done}/${it.total}`),
                                    it.pending > 0 ? h(Pill, { tone: 'err' }, `待做 ${it.pending} 题`) : h(Pill, { tone: 'ok' }, '已完成'),
                                    h(Btn, { onClick: () => doFetch(it.leafId, c.classroomId), disabled }, '拉题'),
                                  )
                                })
                              : h('div', { className: 'ykt-empty' }, '这门课没有作业。'),
                          ),
                        )
                      })
                    : h('div', { className: 'ykt-empty' }, '没有待做的课程。'))
                : h('div', { className: 'ykt-empty' }, '还没查询过，点「一键查询全部课程」。'))
            : h('div', { className: 'ykt-empty' }, '先刷新课程。'),
        ),

        h(Card, {
          title: `待做作业 · 最近截止优先（${allTodo.length}）`,
          extra: [
            allTodo.length ? h('span', { key: 's', className: 'ykt-dim' }, '按截止时间从近到远') : null,
            h('label', { key: 'n', className: 'ykt-row ykt-dim', style: { gap: 4 } },
              h('input', { type: 'checkbox', checked: autoNext, onChange: (e) => setAutoNext(e.target.checked) }),
              '提交后自动切下一份',
            ),
          ],
        },
          allTodo.length
            ? h('div', null,
                allTodo.slice(0, 30).map((it) => {
                  const d = dueInfo(it.deadline)
                  const pct = it.total ? Math.round((it.done / it.total) * 100) : 0
                  const urgent = d.ts !== Infinity && d.ts - Date.now() < 3 * 86400000
                  return h('div', { key: it.classroomId + '-' + it.leafId, className: 'ykt-item' + (urgent ? ' urgent' : '') },
                    h('span', { className: 'ykt-item-t' }, it.title),
                    h('span', { className: 'ykt-item-tag' }, it.courseName),
                    h(Pill, { tone: d.tone }, d.text),
                    h('span', { className: 'ykt-dim' }, `${it.done}/${it.total}`),
                    h('span', { className: 'ykt-bar' }, h('i', { style: { width: pct + '%' } })),
                    h(Btn, { onClick: () => doFetch(it.leafId, it.classroomId), disabled }, '拉题'),
                  )
                }),
                allTodo.length > 30 ? h('div', { className: 'ykt-empty' }, `还有 ${allTodo.length - 30} 项，见下方各课程。`) : null,
              )
            : h('div', { className: 'ykt-empty' }, queriedCourses.length ? '没有待做的作业。' : '先点「一键查询全部课程」。'),
        ),

        curPending
          ? h(Fold, {
              title: `作业 · ${curPending.name}`,
              extra: h('span', { className: 'ykt-dim' }, `${fmtShort(curPending.at)} 检查 · ${items.filter((i) => i.pending > 0).length}/${items.length} 份待做`),
            },
              items.length
                ? items.slice().sort(byDue).map((it) => {
                    const pct = it.total ? Math.round((it.done / it.total) * 100) : 0
                    const d = dueInfo(it.deadline)
                    const urgent = it.pending > 0 && d.ts !== Infinity && d.ts - Date.now() < 3 * 86400000
                    return h('div', { key: it.leafId, className: 'ykt-item' + (String(it.leafId) === leafId ? ' sel' : '') + (urgent ? ' urgent' : '') },
                      h('span', { className: 'ykt-item-t' }, it.title),
                      h(Pill, { tone: d.tone }, d.text),
                      h('span', { className: 'ykt-dim' }, `${it.done}/${it.total}`),
                      h('span', { className: 'ykt-bar' }, h('i', { style: { width: pct + '%' } })),
                      it.pending > 0
                        ? h(Pill, { tone: 'err' }, `待做 ${it.pending} 题`)
                        : h(Pill, { tone: 'ok' }, '已完成'),
                      h(Btn, { onClick: () => doFetch(it.leafId), disabled }, '拉题'),
                    )
                  })
                : h('div', { className: 'ykt-empty' }, '这门课没有作业。'),
            )
          : (courseId ? h('div', { className: 'ykt-empty' }, '这门课还没检查过，点「检查未完成作业」。') : null),

        ex
          ? h(Fold, {
              title: `题目 · ${ex.title}`,
              defaultOpen: true,
              extra: [
                h('label', { key: 'q', className: 'ykt-row ykt-dim', style: { gap: 4 } },
                  h('input', { type: 'checkbox', checked: showQ, onChange: (e) => setShowQ(e.target.checked) }),
                  '显示题目',
                ),
                h('span', { key: 'a', className: 'ykt-dim' }, `已填 ${answered}/${problems.length}`),
                h('span', { key: 'b', className: 'ykt-bar' }, h('i', { style: { width: (problems.length ? Math.round((answered / problems.length) * 100) : 0) + '%' } })),
              ],
            },
              ex.fontError ? h('div', { className: 'ykt-err', style: { marginBottom: 6 } }, `⚠ 字体还原失败：${ex.fontError}`) : null,
              problems.map((p) => {
                const kind = qKind(p)
                const cur = String(draft[String(p.n)] || '')
                return h('div', { key: p.n, className: 'ykt-q' },
                  h('div', { className: 'ykt-q-h' },
                    h('span', { className: 'ykt-q-n' }, p.n),
                    h('span', { className: 'ykt-dim' }, `${p.typeText || p.type || ''}${p.score != null ? ` · ${p.score} 分` : ''}`),
                    p.done ? h(Pill, { tone: 'ok' }, '已作答') : null,
                  ),
                  showQ ? h('div', { className: 'ykt-q-body' }, richNodes(p.body, 'b' + p.n)) : null,
                  answerEditor(p, kind, cur),
                )
              }),
              h('div', { className: 'ykt-row', style: { marginTop: 10 } },
                h(Btn, { onClick: () => run('AI 生成答案', { action: 'autoAnswer', classroomId: Number(courseId), leafId: Number(leafId) }), disabled }, 'AI 生成答案'),
                h(Btn, { onClick: () => run('AI 找配图', { action: 'autoImages', classroomId: Number(courseId), leafId: Number(leafId) }), disabled }, 'AI 找配图'),
                h(Btn, { onClick: doSave, disabled }, '保存答案'),
                h(Btn, { primary: true, onClick: () => doSubmit(true), disabled }, '演练提交'),
                h(Btn, { danger: true, onClick: () => doSubmit(false), disabled }, '真提交'),
                h(Btn, { onClick: doManualNext, disabled }, '下一份 →'),
              ),
            )
          : null,
        ),

        h('div', { className: 'sec sec-log' },
        h(Fold, {
          title: '最近任务',
          extra: h('label', { className: 'ykt-row ykt-dim', style: { gap: 4 } },
            h('input', { type: 'checkbox', checked: auto, onChange: (e) => setAuto(e.target.checked) }),
            '自动刷新',
          ),
        },
          jobs.length
            ? jobs.slice().reverse().slice(0, 5).map((j) => h('div', { key: j.id, style: { marginBottom: 8 } },
                h('div', { className: 'ykt-row' },
                  h(Pill, { tone: j.status === 'running' ? 'warn' : j.status === 'done' ? 'ok' : 'err' },
                    j.status === 'running' ? '运行中' : j.status === 'done' ? '完成' : '失败'),
                  h('span', { style: { fontWeight: 600 } }, j.label),
                  h('span', { className: 'ykt-dim' }, fmtShort(j.startedAt)),
                ),
                j.status === 'error' ? h('div', { className: 'ykt-err' }, j.error || '未知错误') : null,
                j.status === 'done' && j.result
                  ? h('div', { className: 'ykt-dim', style: { whiteSpace: 'pre-wrap', marginTop: 2 } },
                      typeof j.result === 'string' ? j.result : (j.result.text || JSON.stringify(j.result)),
                    )
                  : null,
              ))
            : h('div', { className: 'ykt-empty' }, '还没有后台任务。'),
        ),

        h(Fold, {
          title: '操作过程',
          extra: [
            h('select', {
              key: 'f',
              className: 'ykt-select',
              style: { flex: '0 0 auto', minWidth: 90, maxWidth: 130 },
              value: logKind,
              onChange: (e) => setLogKind(e.target.value),
            }, kinds.map((k) => h('option', { key: k, value: k }, k === 'all' ? '全部' : k))),
          ],
        },
          running.length
            ? h('div', { className: 'ykt-dim', style: { marginBottom: 6 } }, running.map((j) => `⏳ ${j.label}`).join('　'))
            : null,
          shownLogs.length
            ? h('div', { className: 'ykt-log' },
                shownLogs.map((l) => h('div', { key: l.seq, className: 'ln' },
                  h('span', { className: 'tm' }, new Date(l.at).toLocaleTimeString('zh-CN')),
                  h('span', { className: 'kd' }, `[${l.kind}]`),
                  h('span', { className: 'tx' }, l.text),
                )),
              )
            : h('div', { className: 'ykt-empty' }, '还没有操作记录。'),
        ),
        ),

        msg ? h('div', { className: 'ykt-dim', style: { marginTop: 4 } }, msg) : null,
        ),
        toast ? h('div', { className: 'ykt-toast' }, toast) : null,
        lightbox
          ? h('div', {
              className: 'ykt-lightbox',
              title: '点击空白处关闭',
              onClick: (e) => { e.stopPropagation(); setLightbox(null) },
            },
              h('img', { src: lightbox.src, alt: lightbox.alt || '图片', onClick: (e) => e.stopPropagation() }),
              h('button', {
                type: 'button',
                className: 'ykt-lightbox-x',
                title: '关闭（Esc）',
                onClick: (e) => { e.stopPropagation(); setLightbox(null) },
              }, '×'),
              h('div', { className: 'ykt-lightbox-hint' }, '点击空白处或按 Esc 关闭'),
            )
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () =>
          slots.register(
            { name: 'settings.section', id: 'yuketang', order: 54, label: '雨课堂' },
            Panel,
          ),
        )
      },
    }
  },
})
