/* sister-site.js — invites visitors to SectionsHiked, our sister site.
 *
 * Trail pages (body[data-trail]): a slim, dismissible banner above the header.
 * Hub page (no data-trail): a card below the trail grid.
 *
 * Dismissing the banner hides it on every trail page, for good, in that browser.
 * Replaces the giving-season appeal (js/giving.js), which is kept for the next
 * Thanksgiving and is not loaded by any page until then.
 */
(function () {
  "use strict";

  const SITE = "https://sectionshiked.com/";
  const LOGO = "/images/sectionshiked-logo.svg";
  const DISMISS_KEY = "tt_sister_site_dismissed";

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function logo(cls) {
    const img = el("img", cls);
    img.src = LOGO;
    img.alt = "SectionsHiked logo";
    return img;
  }

  function button(text) {
    const a = el("a", "sister-btn", text);
    a.href = SITE;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  // "ice-age-trail" → "Ice Age Trail"
  function trailName(slug) {
    return slug.split("-").map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
  }

  function renderBanner(slug) {
    try { if (localStorage.getItem(DISMISS_KEY)) return; } catch (e) { /* private mode */ }

    const bar = el("aside", "sister-banner");
    bar.setAttribute("aria-label", "Our sister site, SectionsHiked");
    bar.appendChild(logo("sister-banner-logo"));

    const text = el("p", "sister-banner-text");
    text.appendChild(el("strong", "", "Hiked part of the " + trailName(slug) + "?"));
    text.appendChild(document.createTextNode(
      " Log in on SectionsHiked.com, our new sister site. Because every section counts!"));
    bar.appendChild(text);
    bar.appendChild(button("Start tracking"));

    const close = el("button", "sister-banner-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", function () {
      bar.remove();
      try { localStorage.setItem(DISMISS_KEY, "1"); } catch (e) { /* ignore */ }
    });
    bar.appendChild(close);

    document.body.insertBefore(bar, document.body.firstChild);
  }

  function renderHubCard() {
    const grid = document.querySelector(".trail-grid");
    if (!grid) return;

    const card = el("section", "sister-card");
    card.setAttribute("aria-labelledby", "sister-card-title");
    card.appendChild(logo("sister-card-logo"));

    const body = el("div", "sister-card-body");
    const h = el("h2", "sister-card-title", "New: track the miles you've hiked");
    h.id = "sister-card-title";
    body.appendChild(h);
    body.appendChild(el("p", "sister-card-text",
      "TrailTemps helps you choose when to go. Our new sister site, SectionsHiked, keeps track of where " +
      "you've been: log your hikes on all 11 National Scenic Trails and watch your progress grow on the " +
      "map. It's free, because every section counts."));
    body.appendChild(button("Visit SectionsHiked"));
    card.appendChild(body);

    grid.parentNode.insertBefore(card, grid.nextSibling);
  }

  function init() {
    const slug = document.body.dataset.trail;
    if (slug) renderBanner(slug);
    else renderHubCard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
