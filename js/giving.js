/* giving.js — giving-season appeal for the trails' nonprofit partners.
 *
 * Trail pages (body[data-trail]): a dismissible banner above the header,
 * naming that trail's organization and linking to its donation page.
 * Hub page (no data-trail): a "Give back to the trails" card above the
 * landing footer, linking every trail's organization.
 *
 * Shown from Thanksgiving (4th Thursday of November) through January 4,
 * inclusive, local time. Add ?giving=1 to any URL to preview it off-season.
 * Dismissing the banner hides it for the rest of that season only.
 *
 * Every link and name lives in GIVING_ORGS below; nothing else needs editing.
 */
(function () {
  "use strict";

  const SEASON_END_MONTH = 0; // January (0-based)
  const SEASON_END_DAY = 4;

  // Order matches the hub's trail grid.
  const GIVING_ORGS = {
    "appalachian-trail": {
      trail: "Appalachian Trail", org: "Appalachian Trail Conservancy", short: "ATC",
      url: "https://appalachiantrail.org/get-involved/ways-to-give/",
    },
    "arizona-trail": {
      trail: "Arizona Trail", org: "Arizona Trail Association", short: "ATA",
      url: "https://aztrail.org/get-involved/ways-to-give/",
    },
    "continental-divide-trail": {
      trail: "Continental Divide Trail", org: "Continental Divide Trail Coalition", short: "CDTC",
      url: "https://cdtcoalition.org/donate/",
    },
    "florida-trail": {
      trail: "Florida Trail", org: "Florida Trail Association", short: "FTA",
      url: "https://floridatrail.org/donate",
    },
    "ice-age-trail": {
      trail: "Ice Age Trail", org: "Ice Age Trail Alliance", short: "IATA",
      url: "https://iceagetrail.org/donate",
    },
    "natchez-trace-trail": {
      trail: "Natchez Trace Trail", org: "Partnership for the National Trails System", short: "PNTS",
      url: "https://pnts.org",
      message: "This giving season, please consider supporting the Partnership for the National Trails System, the nonprofit that champions the Natchez Trace Trail and all 11 National Scenic Trails.",
    },
    "new-england-trail": {
      trail: "New England Trail", org: "Connecticut Forest & Park Association and Appalachian Mountain Club", short: "New England Trail",
      label: "CFPA and AMC",
      url: "https://newenglandtrail.org/donate/",
      message: "This giving season, please consider supporting the Connecticut Forest & Park Association and the Appalachian Mountain Club, the nonprofits that keep the New England Trail open and safe for every hiker.",
    },
    "north-country-trail": {
      trail: "North Country Trail", org: "North Country Trail Association", short: "NCTA",
      url: "https://northcountrytrail.org/donate",
    },
    "pacific-crest-trail": {
      trail: "Pacific Crest Trail", org: "Pacific Crest Trail Association", short: "PCTA",
      url: "https://www.pcta.org/donate/",
    },
    "pacific-northwest-trail": {
      trail: "Pacific Northwest Trail", org: "Pacific Northwest Trail Association", short: "PNTA",
      url: "https://pnt.org/donate",
    },
    "potomac-heritage-trail": {
      trail: "Potomac Heritage Trail", org: "Potomac Heritage Trail Association", short: "PHTA",
      url: "https://www.potomactrail.org/phta-membership",
    },
  };

  // 4th Thursday of November in `year`.
  function thanksgiving(year) {
    const nov1 = new Date(year, 10, 1);
    const firstThu = 1 + ((4 - nov1.getDay() + 7) % 7);
    return new Date(year, 10, firstThu + 21);
  }

  // The year whose Thanksgiving opened the season containing `d`, or null.
  function seasonYear(d) {
    const y = d.getFullYear();
    if (d >= thanksgiving(y)) return y;
    const end = new Date(y, SEASON_END_MONTH, SEASON_END_DAY + 1); // exclusive
    if (d < end) return y - 1;
    return null;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function extLink(href, cls, text) {
    const a = el("a", cls, text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }

  function dismissKey(year) { return "tt_giving_dismissed_" + year; }

  function renderBanner(info, year) {
    try { if (localStorage.getItem(dismissKey(year))) return; } catch (e) { /* private mode */ }

    const bar = el("aside", "giving-banner");
    bar.setAttribute("aria-label", "Support " + info.trail);

    const msg = info.message ||
      "This giving season, please consider supporting the " + info.org +
      ", the nonprofit that keeps the " + info.trail + " open and safe for every hiker.";
    bar.appendChild(el("p", "giving-banner-text", msg));
    bar.appendChild(extLink(info.url, "giving-banner-btn", "Donate to the " + info.short));

    const close = el("button", "giving-banner-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", function () {
      bar.remove();
      try { localStorage.setItem(dismissKey(year), "1"); } catch (e) { /* ignore */ }
    });
    bar.appendChild(close);

    document.body.insertBefore(bar, document.body.firstChild);
  }

  function renderHubCard() {
    const anchor = document.querySelector(".landing-footer");
    if (!anchor) return;

    const card = el("section", "giving-card");
    card.setAttribute("aria-labelledby", "giving-card-title");
    const h = el("h2", "giving-card-title", "Give back to the trails");
    h.id = "giving-card-title";
    card.appendChild(h);
    card.appendChild(el("p", "giving-card-text",
      "Every one of these trails is kept open by a nonprofit and its volunteers: clearing blowdowns, " +
      "rebuilding tread, protecting land. If TrailTemps helped you plan a hike, a year-end gift to " +
      "your trail's organization is a wonderful way to say thanks."));

    const grid = el("div", "giving-card-grid");
    Object.keys(GIVING_ORGS).forEach(function (slug) {
      const info = GIVING_ORGS[slug];
      const a = extLink(info.url, "giving-chip");
      a.appendChild(el("span", "giving-chip-trail", info.trail));
      a.appendChild(el("span", "giving-chip-org", info.label || info.org));
      grid.appendChild(a);
    });
    card.appendChild(grid);

    anchor.parentNode.insertBefore(card, anchor);
  }

  function init() {
    const preview = /[?&]giving=1\b/.test(location.search);
    const now = new Date();
    let year = seasonYear(now);
    if (year === null) {
      if (!preview) return;
      year = now.getFullYear();
    }

    const slug = document.body.dataset.trail;
    if (slug) {
      const info = GIVING_ORGS[slug];
      if (info) renderBanner(info, preview ? "preview" : year);
    } else {
      renderHubCard();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
