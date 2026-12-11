# Design Audit — Google Stitch Export

Status: Phase 1 complete. Source: `stitch_fuw_central_laboratory_mis_ui.zip`.
Originals are preserved unmodified in `design-reference/`.

## 1. What was found

| Item | Count |
|---|---|
| Total files | 5 |
| HTML screens | 4 |
| Design-system document (Markdown) | 1 |
| Images, standalone CSS, standalone JS, fonts | 0 |

The design system document refers to a `components/` folder (badge, button, card, input-field, table sticker sheets). **That folder is not in the ZIP.** Component styling must be reconstructed from the four screens and the token tables in the Markdown file.

## 2. Screens supplied

| Stitch folder | Screen | Maps to required inventory |
|---|---|---|
| `login_fuw_clmis` | Sign in | #1 Login (layout only) |
| `administrator_dashboard` | Administrator Overview | #8 Administrator dashboard |
| `equipment_booking_calendar` | Weekly calendar + booking request panel with conflict state | #28 Booking calendar, #30 Weekly calendar, partly #32 Create booking |
| `sample_chain_of_custody` | Sample detail, progress stepper, results, custody timeline | partly #43 Sample details, #50 Tracking timeline, #51 Status history, #68 Released result |

Approximately 4 of 149 required screens are covered, and each only partially. The remaining ~145 are new.

## 3. Visual design language

- **Personality:** institutional, calm, accountable. Flat white surfaces on `#F5F7FA`, 1px `#E5EAF0` borders, no decorative gradients (none found in the code).
- **Colour tokens** (from the design-system file; they match the palette in the project brief): primary `#142B4A`, secondary `#203F65`, accent blue `#3478C8`, teal `#159A91`, plus container tints for success, warning, danger and info. Status colours are reserved for operational states only.
- **Type:** Inter for UI; JetBrains Mono for identifiers, timestamps and numeric columns. Scale: 28/22/18/15/14/13/12/11 px.
- **Spacing:** 4/8 grid; gutters 4/8/16/24/32; page margin 24.
- **Shape:** 8–12px for containers and controls, 4px for checkboxes/tags, pill for badges and avatars.
- **Shell:** 256px fixed sidebar (72px collapsed), 64px top bar, fluid content to 1440px. Mobile uses a drawer with backdrop.
- **Sidebar groups (identical on all screens):** Overview · Laboratory Operations · Resources · Administration · System.
- **Top bar:** breadcrumb, global search, notification bell with unread dot, user chip (initials, name, role), sign-out.
- **Motion:** 120ms state changes, 200ms surface entry, nothing decorative.
- **Voice:** specific verb-object actions ("Register Sample", "Approve Result"), sentence-case labels, Naira with thousands separators, `tabular-nums`.

## 4. Reusable elements to extract

App shell (sidebar, header, breadcrumb, drawer) · page header with action buttons · KPI card · data table with status badges · badge (dot variant) · primary / outline / icon / icon-with-label buttons · icon-prefixed text input · select · error banner · stepper · vertical timeline · week calendar grid with event blocks and status colours · conflict panel with alternative slots.

## 5. Problems in the export (do not carry into the final system)

1. **Tailwind via CDN script.** The mandated stack is plain HTML/CSS/vanilla JS. All Tailwind utility classes will be translated into hand-written CSS driven by custom properties (`tokens.css`).
2. **Material Symbols icon font from Google Fonts.** The brief requires Lucide or Lucide-style SVG. The ~45 icons used will be mapped to Lucide equivalents.
3. **Hard-coded data presented as live:** KPI numbers, chart values (CSS-height bars, not a chart), table rows, calendar events, custody timeline. All will be replaced by Firestore-driven rendering.
4. **Invented institutional details that must not ship as fact:** version label "v2.4", course code "INS 204", the email domain `fuwukari.edu.ng` and a pre-filled email, people's names, "verified within WHO tolerance", result values and units, equipment codes and counts. These are demonstration content only; they need confirmation by FUW staff or must be labelled fictional.
5. **Prototype-only controls:** "Test error state" link on login, a pre-filled password, "Keep me signed in on this workstation" checkbox (Firebase persistence will be wired properly or the option removed).
6. **Sample status vocabulary differs from the brief.** The custody screen uses New / In Analysis / Completed. The required 14 statuses (Submitted … Disposed) will replace these.
7. **Sidebar is not role-aware** and shows all groups to everyone. Final navigation will be generated from the permission matrix.
8. **Links are `href="#"`.** No navigation exists yet.
9. **Sidebar omits** Dashboard variants per role, Laboratory Setup, Notifications and Profile pages.

## 6. Missing screens

All modules in the brief other than the four above: authentication flows (5 of 7), 10 other dashboards, equipment (8), bookings (≈11 of 13), samples (≈11 of 14), test catalogue (8), results and approvals (≈8 of 9), reagent inventory (13), calibration (7), maintenance (6), billing (10), clients and users (12), appointments and safety (9), reports (15), settings and audit (7), plus the **Laboratory Setup and Configuration** onboarding section.

## 7. How the missing screens will follow the design

- Build one shared shell, rendered by `js/layouts/shell.js`, so every page gets identical sidebar, header and breadcrumb.
- Build a small component library (`js/components/`: table, badge, dialog, tabs, pagination, toast, empty/error/loading states, form fields) and use it for every module.
- Standard page patterns: **List** (filters + table + pagination), **Detail** (header + facts + tabs + timeline), **Form** (sectioned fields, inline validation), **Dashboard** (role-scoped KPIs from live queries), **Report** (filters + summary + table + chart + print + CSV).
- Charts will be drawn from real query results as inline SVG; when there are no records they show an empty state, not placeholder numbers.
- Identifiers use JetBrains Mono; status colours follow the semantic mapping in the design system.
