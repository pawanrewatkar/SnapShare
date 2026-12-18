/* Christmas theme: on automatically 1 Dec – 6 Jan. Adds class "xmas" to <html> and gentle snowfall. */
(function () {
  var d = new Date(), m = d.getMonth(), day = d.getDate();
  if (!(m === 11 || (m === 0 && day <= 6))) return;
  document.documentElement.classList.add('xmas');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var css = document.createElement('style');
  css.textContent =
    '.snow{position:fixed;inset:0;pointer-events:none;z-index:50;overflow:hidden}' +
    '.snow i{position:absolute;top:-10px;color:#fff;opacity:.8;animation:fall linear infinite}' +
    '@keyframes fall{to{transform:translate(var(--x),105vh) rotate(360deg)}}';
  document.head.appendChild(css);
  var box = document.createElement('div');
  box.className = 'snow';
  box.setAttribute('aria-hidden', 'true');
  for (var k = 0; k < 40; k++) {
    var f = document.createElement('i');
    f.textContent = '❄';
    f.style.left = Math.random() * 100 + 'vw';
    f.style.fontSize = 8 + Math.random() * 14 + 'px';
    f.style.animationDuration = 8 + Math.random() * 10 + 's';
    f.style.animationDelay = -Math.random() * 15 + 's';
    f.style.setProperty('--x', (Math.random() * 80 - 40) + 'px');
    box.appendChild(f);
  }
  document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(box); });
})();
