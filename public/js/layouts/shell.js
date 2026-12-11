import { navFor } from "../config/roles.js";
import { APP } from "../config/app-config.js";
import { icon } from "../components/icons.js";
import { esc, initials } from "../utils/dom.js";
import { logout } from "../auth/session.js";

// Renders sidebar + top bar into #app and returns the <main> element for page content.
export function mountShell(session, { pageId, title, crumbs = [] }) {
  const app = document.getElementById("app");
  const nav = navFor(session.role).map(g => `
    <div class="nav-group"><span class="nav-group__label">${esc(g.group)}</span>
      ${g.items.map(i => `<a class="nav-link" href="${i.href}" ${i.id === pageId ? 'aria-current="page"' : ""}>${icon(i.icon)}<span>${esc(i.label)}</span></a>`).join("")}
    </div>`).join("");
  const trail = [APP.name, ...crumbs, title].map((c, i, a) =>
    i === a.length - 1 ? `<span aria-current="page">${esc(c)}</span>` : `<span>${esc(c)}</span>${icon("chevron-right")}`).join("");

  app.className = "app";
  app.innerHTML = `
    <div class="backdrop" id="backdrop" hidden></div>
    <aside class="sidebar" id="sidebar" aria-label="Primary">
      <div class="sidebar__brand">
        <div class="sidebar__logo">${icon("flask-conical")}</div>
        <div><p class="sidebar__title">${esc(APP.labName.toUpperCase())}</p><p class="sidebar__sub">${esc(APP.name)}</p></div>
      </div>
      <nav class="sidebar__nav" aria-label="Primary navigation">${nav}</nav>
      <div class="sidebar__foot">${esc(APP.version)}</div>
    </aside>
    <div class="main-col">
      <header class="topbar">
        <button class="icon-btn menu-btn" id="open-nav" aria-label="Open navigation">${icon("menu")}</button>
        <nav class="crumbs" aria-label="Breadcrumb">${trail}</nav>
        <div class="spacer"></div>
        <div class="pos-rel">
          <button class="user-chip" id="user-btn" aria-haspopup="true" aria-expanded="false">
            <span class="avatar">${esc(initials(session.name))}</span>
            <span class="user-chip__meta"><span class="user-chip__name">${esc(session.name)}</span><span class="user-chip__role">${esc(session.roleLabel)}</span></span>
            ${icon("chevron-down")}
          </button>
          <div class="menu" id="user-menu" hidden>
            <a href="/pages/profile/index.html">${icon("user")}Profile and password</a>
            <button id="logout-btn">${icon("log-out")}Sign out</button>
          </div>
        </div>
      </header>
      <main class="page" id="page"></main>
    </div>`;

  const sidebar = document.getElementById("sidebar"), backdrop = document.getElementById("backdrop");
  const setNav = open => { sidebar.classList.toggle("is-open", open); backdrop.hidden = !open; };
  document.getElementById("open-nav").onclick = () => setNav(true);
  backdrop.onclick = () => setNav(false);
  const menu = document.getElementById("user-menu"), ubtn = document.getElementById("user-btn");
  ubtn.onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; ubtn.setAttribute("aria-expanded", String(!menu.hidden)); };
  document.addEventListener("click", () => { menu.hidden = true; ubtn.setAttribute("aria-expanded", "false"); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") { menu.hidden = true; setNav(false); } });
  document.getElementById("logout-btn").onclick = logout;
  document.title = `${title} — ${APP.name}`;
  return document.getElementById("page");
}
