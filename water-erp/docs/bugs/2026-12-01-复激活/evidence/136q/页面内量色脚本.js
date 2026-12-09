(() => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const toRGBA = (css) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = css; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (t, b) => { const a = t[3] + b[3] * (1 - t[3]); if (a === 0) return [0, 0, 0, 0]; return [(t[0] * t[3] + b[0] * b[3] * (1 - t[3])) / a, (t[1] * t[3] + b[1] * b[3] * (1 - t[3])) / a, (t[2] * t[3] + b[2] * b[3] * (1 - t[3])) / a, a]; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const clsOf = (n) => { const c = n.getAttribute('class'); return c ? c.split(/\s+/).slice(0, 4).join('.') : n.tagName.toLowerCase(); };
  const bgOf = (el) => {
    const layers = []; const grads = []; let node = el; let opaque = false;
    while (node && node.nodeType === 1) {
      const cs = getComputedStyle(node);
      const color = toRGBA(cs.backgroundColor);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') grads.push(clsOf(node) + ' { ' + cs.backgroundImage.slice(0, 160) + ' }');
      layers.push(color);
      if (color[3] >= 0.999) { opaque = true; break; }
      node = node.parentElement;
    }
    if (!opaque) layers.push([255, 255, 255, 1]);
    let acc = layers[layers.length - 1];
    for (let i = layers.length - 2; i >= 0; i--) acc = over(layers[i], acc);
    return { rgb: acc.map((v) => Math.round(v)), grads, opaque };
  };
  const measure = (el) => {
    const cs = getComputedStyle(el);
    const colorCss = cs.webkitTextFillColor && cs.webkitTextFillColor !== cs.color ? cs.webkitTextFillColor : cs.color;
    const fg = toRGBA(colorCss);
    const bg = bgOf(el);
    let op = 1; let n = el; while (n && n.nodeType === 1) { op *= parseFloat(getComputedStyle(n).opacity); n = n.parentElement; }
    const fgEff = over([fg[0], fg[1], fg[2], fg[3] * op], bg.rgb);
    const r = el.getBoundingClientRect();
    return {
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 36), tag: el.tagName.toLowerCase(), cls: clsOf(el),
      color: colorCss, size: cs.fontSize, weight: cs.fontWeight, bg: cs.backgroundColor, bgEff: 'rgb(' + bg.rgb.join(',') + ')', opacity: +op.toFixed(2),
      ratio: +ratio(fgEff, bg.rgb).toFixed(2), grads: bg.grads.slice(0, 3), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], visible: r.width > 0 && r.height > 0,
    };
  };
  window.__cm = { toRGBA, over, ratio, bgOf, measure };
})();
