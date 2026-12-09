(function(){
  "use strict";
  var FORCE = /[?&]popup\b/.test(location.search);
  if (!FORCE && sessionStorage.getItem('trq_popup_seen')) return;

  var STYLE = ""
    + "#trq-pop-overlay{position:fixed;inset:0;background:rgba(7,7,7,.5);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:99998;display:none;align-items:center;justify-content:center;padding:18px;opacity:0;transition:opacity .5s ease}"
    + "#trq-pop-overlay.show{display:flex}#trq-pop-overlay.show.in{opacity:1}"
    + "#trq-pop{position:relative;background:#fefcfa;color:#0D3535;border:1px solid rgba(168,133,56,.35);border-radius:20px;max-width:380px;width:100%;overflow:hidden;text-align:center;box-shadow:0 40px 90px -30px rgba(7,7,7,.6);font-family:'Poppins',system-ui,sans-serif;opacity:0;transform:translateY(18px) scale(.97);transition:opacity .6s cubic-bezier(.2,.8,.2,1),transform .6s cubic-bezier(.2,.8,.2,1)}"
    + "#trq-pop-overlay.show.in #trq-pop{opacity:1;transform:none}"
    + "#trq-pop .trq-sub{margin:4px 0 8px;font-family:Poppins,sans-serif;font-size:1.1rem;line-height:1.3}#trq-pop .trq-sub em{font-style:italic;color:#A88538}"
    + "#trq-pop-photo{position:relative;width:100%;height:250px;background:url('/touch-reset-quiz-bw.jpg') 50% 24%/cover no-repeat}"
    + "#trq-pop-photo:after{content:'';position:absolute;inset:0;background:linear-gradient(180deg,rgba(254,252,250,0) 89%,#fefcfa 100%)}"
    + "#trq-pop-body{padding:14px 30px 30px;position:relative}"
    + "#trq-pop-close{position:absolute;top:12px;right:12px;z-index:2;background:rgba(254,252,250,.9);border:1px solid rgba(13,53,53,.25);font-size:17px;line-height:1;color:#0D3535;cursor:pointer;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center}"
    + "#trq-pop .trq-eyebrow{font-size:10px;letter-spacing:.34em;text-transform:uppercase;color:#7a6236;font-weight:600;margin:0 0 12px}"
    + "#trq-pop h3{font-family:'Poppins',system-ui,sans-serif;font-weight:600;font-size:2rem;color:#0D3535;margin:0 0 12px;line-height:1.12;letter-spacing:-.01em}"
    + "#trq-pop h3 em{font-style:italic;color:#A88538;font-weight:600}"
    + "#trq-pop p.trq-line{font-family:'Poppins',system-ui,sans-serif;font-weight:400;font-size:1rem;color:#1c1714;line-height:1.6;margin:0 0 24px}"
    + "#trq-pop a.trq-cta{display:inline-block;background:#0D3535;color:#fefcfa;text-decoration:none;font-weight:600;font-size:.72rem;letter-spacing:.3em;text-transform:uppercase;padding:14px 34px;border-radius:99px;font-family:'Poppins',system-ui,sans-serif;transition:background .25s,box-shadow .25s}"
    + "#trq-pop a.trq-cta:hover{background:#A88538;color:#fefcfa}"
    + "#trq-pop .trq-dismiss{display:block;margin:16px auto 0;background:none;border:none;color:#5d4a33;font-size:.66rem;letter-spacing:.22em;text-transform:uppercase;cursor:pointer;font-family:'Poppins',system-ui,sans-serif;font-weight:500}";

  var path = window.location.pathname.replace(/\/$/, '').replace(/\.html$/, '');
  if (!FORCE && path !== '' && path !== '/index') return;

  function T(n,o){try{if(typeof gtag==='function')gtag('event',n,o||{});}catch(e){}}
  function build(){
    var fl=document.createElement('link');fl.rel='stylesheet';fl.href='https://fonts.googleapis.com/css2?family=Poppins:ital,wght@0,400;0,500;0,600;1,600&display=swap';document.head.appendChild(fl);
    var styleEl = document.createElement('style');
    styleEl.textContent = STYLE;
    document.head.appendChild(styleEl);

    var overlay = document.createElement('div');
    overlay.id = 'trq-pop-overlay';
    overlay.innerHTML =
      '<div id="trq-pop" role="dialog" aria-label="The Touch Reset Quiz">'
      + '<button id="trq-pop-close" aria-label="Close">&times;</button>'
      + '<div id="trq-pop-photo"></div>'
      + '<div id="trq-pop-body">'
      + '<p class="trq-eyebrow">Free &middot; two minutes</p>'
      + '<h3>The Touch<br>Reset Quiz</h3>'
      + '<p class="trq-sub"><em>Where did the touch go?</em></p>'
      + '<p class="trq-line">Sixteen quick taps. Your body answers.</p>'
      + '<a class="trq-cta" href="https://feelfullyyou.com/touch-reset-quiz">Take the Touch Reset Quiz</a>'
      + '<button class="trq-dismiss">Not now</button>'
      + '</div>'
      + '</div>';
    document.body.appendChild(overlay);

    function close(){
      T('popup_close',{popup:'touch_reset_quiz'});
      overlay.classList.remove('in');
      sessionStorage.setItem('trq_popup_seen', '1');
      setTimeout(function(){ overlay.classList.remove('show'); }, 300);
    }
    overlay.addEventListener('click', function(e){ if (e.target === overlay) close(); });
    overlay.querySelector('#trq-pop-close').addEventListener('click', close);
    overlay.querySelector('.trq-dismiss').addEventListener('click', close);
    document.addEventListener('keydown', function(e){ if (e.key === 'Escape') close(); });

    overlay.querySelector('.trq-cta').addEventListener('click',function(){T('popup_click',{popup:'touch_reset_quiz'});});
    T('popup_shown',{popup:'touch_reset_quiz'});
    overlay.classList.add('show');
    setTimeout(function(){ overlay.classList.add('in'); }, 20);
    sessionStorage.setItem('trq_popup_seen', '1');
  }

  function armTriggers(){
    var fired = false;
    function fire(){ if (fired) return; fired = true; build(); }
    var t = setTimeout(fire, FORCE ? 800 : 12000);
    window.addEventListener('scroll', function onScroll(){
      var pct = (window.scrollY) / (document.body.scrollHeight - window.innerHeight);
      if (pct > 0.5) { clearTimeout(t); window.removeEventListener('scroll', onScroll); fire(); }
    }, { passive: true });
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    armTriggers();
  } else {
    document.addEventListener('DOMContentLoaded', armTriggers);
  }
})();
