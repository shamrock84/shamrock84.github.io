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
