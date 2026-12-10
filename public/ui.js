// Shared by the home page and the trivia page: numbers roll up and bars fill the first time they are seen,
// and the sticky section bar highlights where you are. Everything the pages render later is picked up as it is added.
(() => {
  const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NUM = '.stat b, .ctile b, .tile b, td.num:not(:first-child)';
  let typedAt = 0;
  // Rows redrawn while someone is typing in a filter box stay still, so the list does not dance on every keystroke.
  for (const ev of ['keydown', 'input']) addEventListener(ev, (e) => { if (e.target.matches && e.target.matches('input, select, textarea')) typedAt = Date.now(); }, true);
  const quiet = () => Date.now() - typedAt > 1500;

  const io = new IntersectionObserver((es) => {
    for (const e of es) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      reveal(e.target);
    }
  }, { threshold: .2, rootMargin: '-104px 0px 0px 0px' });

  function reveal(el) {
    if (el.classList.contains('rl-p')) roll(el);
    else if (el.classList.contains('bar')) el.style.width = el.dataset.w;
    else el.classList.add('go');
  }

  function roll(span) {
    const text = span.textContent, w = document.createElement('span');
    w.className = 'rl'; w.setAttribute('aria-hidden', 'true');
    // Whole-pixel row height: a fractional one (1.25em of 14px is 17.5px) leaves the digits resting half a pixel off the line.
    const rh = Math.round(parseFloat(getComputedStyle(span).fontSize) * 1.25);
    w.style.setProperty('--rh', rh + 'px');
    for (const ch of text) {
      const s = document.createElement('span');
      if (/\d/.test(ch)) {
        s.className = 'rd'; s.dataset.n = ch;
        s.innerHTML = '<span class="rs">' + [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<i>${n}</i>`).join('') + '</span>';
      } else { s.className = 'ch'; s.textContent = ch; }
      w.appendChild(s);
    }
    const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = text;
    span.replaceChildren(w, sr);
    span.classList.replace("rl-p", "rl-w");
    w.offsetWidth; // let the columns paint at 0 before they move
    let i = 0;
    w.querySelectorAll('.rd').forEach((d) => {
      d.firstChild.style.transitionDelay = (i++ * 90) + 'ms';
      d.firstChild.style.transform = `translateY(-${+d.dataset.n * rh}px)`;
    });
  }

  function textNodes(el) {
    const out = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) if (/\d/.test(n.nodeValue) && !n.parentNode.closest('.rl-p, .rl')) out.push(n);
    return out;
  }

  function scan(root) {
    if (RM) return;
    const q = (sel) => [...(root.matches && root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
    const animate = quiet();
    for (const el of q(NUM)) {
      if (el.dataset.rl) continue;
      el.dataset.rl = '1';
      if (!animate) continue;
      for (const n of textNodes(el)) {
        const s = document.createElement('span'); s.className = 'rl-p';
        n.replaceWith(s); s.appendChild(n); io.observe(s);
      }
    }
    for (const el of q('.bar')) {
      if (el.dataset.w || !el.style.width) continue;
      if (!animate) continue;
      el.dataset.w = el.style.width; el.style.width = '0px'; io.observe(el);
    }
    for (const el of q('.timeline')) { if (!el.dataset.rl) { el.dataset.rl = '1'; io.observe(el); } }
    const h = root.closest && root.closest('.hours');
    if (h) { h.classList.remove('go'); io.unobserve(h); io.observe(h); }
    for (const el of q('.hours')) if (!el.dataset.rl) { el.dataset.rl = '1'; io.observe(el); }
  }

  new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) scan(n);
  }).observe(document.body, { childList: true, subtree: true });
  scan(document.body);

  // Sticky section bar: highlight the section you are in, and show the links for whichever view is open.
  const secs = [...document.querySelectorAll('[data-sec]')], jumps = [...document.querySelectorAll('.jump')], groups = [...document.querySelectorAll('.grp')];
  const freight = document.getElementById('v-freight');
  function spy() {
    if (freight) { const v = freight.hidden ? 'passenger' : 'freight'; groups.forEach((g) => { g.hidden = g.dataset.view !== v; }); }
    const vis = secs.filter((s) => s.offsetParent !== null);
    if (!vis.length) return;
    let on = vis[0];
    for (const s of vis) if (s.getBoundingClientRect().top <= 140) on = s;
    if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) on = vis[vis.length - 1];
    jumps.forEach((j) => j.classList.toggle('on', j.getAttribute('href') === '#' + on.id));
  }
  addEventListener('scroll', spy, { passive: true });
  addEventListener('resize', spy);
  document.addEventListener('click', () => setTimeout(spy, 0));
  if (freight) new MutationObserver(spy).observe(freight, { attributes: true, attributeFilter: ['hidden'] });
  spy();
})();
