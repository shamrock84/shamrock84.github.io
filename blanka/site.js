// Opens a project picture full size over the page. Without this script the same
// links open the picture itself.
(() => {
  const links = [...document.querySelectorAll('a.zoom')];
  if (!links.length || !window.HTMLDialogElement) return;
  const box = document.createElement('dialog');
  box.className = 'viewer';
  box.innerHTML = '<img alt=""><button type="button" class="prev" aria-label="Previous picture">‹</button><button type="button" class="next" aria-label="Next picture">›</button><button type="button" class="close" aria-label="Close">×</button>';
  document.body.append(box);
  const img = box.querySelector('img');
  let at = 0;
  const show = (i) => {
    at = (i + links.length) % links.length;
    img.src = links[at].href;
    img.alt = links[at].querySelector('img').alt;
  };
  links.forEach((a, i) => a.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    show(i);
    box.showModal();
  }));
  box.addEventListener('click', (e) => {
    const b = e.target.className;
    if (b === 'prev') show(at - 1);
    else if (b === 'next') show(at + 1);
    else box.close();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') show(at - 1);
    if (e.key === 'ArrowRight') show(at + 1);
  });
})();

// "More projects": one row that slides a full set at a time. Without this
// script the row still scrolls sideways. An arrow hides when there is no more.
for (const strip of document.querySelectorAll('.more .strip')) {
  const box = document.createElement('div');
  box.className = 'slider';
  strip.replaceWith(box);
  box.append(strip);
  const arrow = (cls, label, path, dir) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `arrow ${cls}`;
    b.setAttribute('aria-label', label);
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
    b.onclick = () => {
      const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
      // One full set: the visible width plus the gap to the next picture.
      strip.scrollBy({ left: dir * (strip.clientWidth + 16), behavior: calm ? 'auto' : 'smooth' });
    };
    box.append(b);
    return b;
  };
  const prev = arrow('prev', 'Previous projects', 'M15 5l-7 7 7 7', -1);
  const next = arrow('next', 'More projects', 'M9 5l7 7-7 7', 1);
  const update = () => {
    prev.hidden = strip.scrollLeft < 8;
    next.hidden = strip.scrollLeft > strip.scrollWidth - strip.clientWidth - 8;
  };
  strip.addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  update();
}
