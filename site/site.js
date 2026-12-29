// Swaps the still for the live overlay demo, scales it to the space there is, and lets a
// visitor stop it. Without JavaScript the still stays.
(function () {
  'use strict';
  const screen = document.getElementById('screen');
  const button = document.getElementById('pause');
  const still = screen.querySelector('img');
  const phone = matchMedia('(max-width: 640px)');
  let frame = null;

  function fit() {
    if (!frame) return;
    // A phone shows the part of the picture the cards are in, so they are big enough to see.
    const [x, y, w] = phone.matches ? [500, 24, 1340] : [0, 0, 1920];
    const s = screen.clientWidth / w;
    frame.style.transform = `scale(${s}) translate(${-x}px, ${-y}px)`;
  }
  function play() {
    frame = document.createElement('iframe');
    frame.src = 'demo/index.html?demo=1';
    frame.title = 'PopTruth overlay demo';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    screen.append(frame);
    screen.classList.add('live');
    still.classList.add('hide');
    button.textContent = 'Pause';
    fit();
  }
  function stop() {
    frame.remove();
    frame = null;
    screen.classList.remove('live');
    still.classList.remove('hide');
    button.textContent = 'Play';
  }

  button.hidden = false;
  button.addEventListener('click', () => (frame ? stop() : play()));
  new ResizeObserver(fit).observe(screen);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) button.textContent = 'Play';
  else play();
})();
